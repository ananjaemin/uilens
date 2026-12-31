import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  ELEMENT_STATES,
  SCREEN_STATES,
  type CaptureSummary,
  type DatasetFrame,
  type FrameMeta,
  type PageGroundTruth,
  type Split,
  type Viewport,
} from "./types.js";

/** Try `run` on every item, a bounded number at a time. A failure stops neither its batch nor the next ones. */
async function inBatches<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  const size = 16;
  for (let i = 0; i < items.length; i += size) await Promise.allSettled(items.slice(i, i + size).map(run));
}

export interface FrameInput extends PageGroundTruth {
  split: Split;
  viewport: Viewport;
  png: Buffer;
  meta?: FrameMeta;
}

/** Validate before creating or replacing any dataset files. */
export function validatePrefix(prefix: string): void {
  if (!/^\w[\w-]*$/.test(prefix)) throw new Error(`prefix "${prefix}" may only contain letters, digits, "_" and "-"`);
}

/** The rules of the trainer's `--roles`, so that every dataset can be trained with the roles it was captured with. */
export function validateRoles(roles: readonly string[]): void {
  for (const role of roles) {
    if (!role.trim()) throw new Error("roles must not be empty");
    if (role !== role.trim() || role.includes(",")) throw new Error(`role "${role}" must not contain commas or start or end with a space`);
  }
  const repeated = roles.find((role, index) => roles.indexOf(role) !== index);
  if (repeated !== undefined) throw new Error(`roles must be unique, but "${repeated}" is listed twice`);
}

const alreadyExists = (manifest: string) => new Error(`${manifest} already exists. Pass --overwrite to replace it, or choose another --out.`);

/**
 * Writes images as they arrive and `dataset.jsonl` once, when the run is complete.
 * With `overwrite`, every run puts its images in a folder of its own below `images/`.
 * Replacing `dataset.jsonl` is then the only step that touches the previous dataset,
 * so a run that fails at any point leaves it as it was.
 *
 * Runs that overwrite the same dataset at once need no lock: the last one to finish wins. Each has its
 * own folder and temporary file, and a folder is published at most once. So a folder that was read from
 * `dataset.jsonl` and then replaced is never used again and is safe to delete.
 * If two processes switch within the same instant, the folder of the first can stay behind unused.
 */
export class DatasetWriter {
  private readonly frames: DatasetFrame[] = [];
  private readonly hashes = new Set<string>();
  /** Unique to this run. Folder name for the images of an `overwrite` run. */
  private readonly generation: string;
  private readonly target: string;
  /** Becomes `target`. Has a name of its own, or a run that finishes at the same time would publish or delete it. */
  private readonly temporary: string;
  /** The folder of this run, while `dataset.jsonl` does not point at it yet. Created with the first frame. */
  private unpublished?: string;

  private constructor(
    readonly out: string,
    private readonly prefix: string,
    private readonly roles: ReadonlySet<string>,
    private readonly overwrite: boolean,
  ) {
    this.generation = `${prefix}-gen-${randomUUID().slice(0, 8)}`;
    this.target = join(out, "dataset.jsonl");
    this.temporary = `${this.target}.${this.generation}.tmp`;
  }

  static async create(out: string, prefix: string, roles: readonly string[], overwrite = false): Promise<DatasetWriter> {
    validatePrefix(prefix);
    validateRoles(roles);
    const root = resolve(out);
    const manifest = join(root, "dataset.jsonl");
    if (!overwrite && existsSync(manifest)) throw alreadyExists(manifest);
    await mkdir(join(root, "images"), { recursive: true });
    return new DatasetWriter(root, prefix, new Set(roles), overwrite);
  }

  get size(): number {
    return this.frames.length;
  }

  /** Returns false when an identical image is already in the dataset. */
  async add({ split, viewport, png, screen_states, elements, meta }: FrameInput): Promise<boolean> {
    const id = `${this.prefix}_${String(this.frames.length).padStart(5, "0")}`;
    const image = `images/${this.overwrite ? `${this.generation}/` : ""}${id}.png`;
    const frame: DatasetFrame = { id, split, image, ...viewport, screen_states, elements, ...(meta && { meta }) };
    // Before the duplicate check, or a known picture would hide a broken label.
    this.validate(frame, png);
    const hash = createHash("sha256").update(png).digest("hex");
    if (this.hashes.has(hash)) return false;

    if (this.overwrite) await this.openGeneration();
    // Flushed when it replaces something, so a power cut cannot leave new labels with half-written images.
    await writeFile(join(this.out, image), png, { flush: this.overwrite });
    this.hashes.add(hash);
    this.frames.push(frame);
    return true;
  }

  groups(): string[] {
    return this.frames.flatMap(({ meta }) => (meta ? [meta.screenGroup] : []));
  }

  /** Set splits once every frame is known. Call before `finish`. */
  assignSplits(splitOf: (frame: DatasetFrame) => Split): void {
    for (const frame of this.frames) frame.split = splitOf(frame);
  }

  /** Delete the new images of an `overwrite` run that will not finish. Does nothing after `finish`. */
  abort(): void {
    process.off("exit", this.discard);
    this.discard();
  }

  /**
   * Write `dataset.jsonl`. When this fails, or `signal` aborts before the last step, the previous
   * dataset is untouched and nothing of an `overwrite` run is left behind.
   */
  async finish(signal?: AbortSignal): Promise<CaptureSummary> {
    const { target, temporary } = this;
    let previous: string[];
    try {
      await writeFile(temporary, this.frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""), { flush: true });
      signal?.throwIfAborted();
      // Synchronous from here on, so that no abort, exit handler or other writer in this process can come
      // between looking at the old dataset, replacing it and forgetting that ours was unpublished.
      if (existsSync(target)) {
        // Another run can have finished since `create`, and may have deleted images this one shares with it.
        if (!this.overwrite) throw alreadyExists(target);
        if (!this.frames.length) throw new Error(`No frames were captured. ${target} was left as it was`);
      }
      previous = this.overwrite ? this.previousImages() : [];
      renameSync(temporary, target);
      process.off("exit", this.discard);
      this.unpublished = undefined;
    } catch (error) {
      this.abort();
      throw error;
    }
    // The new dataset is complete by now, so leftovers of the old one are no reason to fail.
    if (this.overwrite) await this.removeImages(previous).catch(() => {});

    const summary: CaptureSummary = {
      out: this.out,
      frames: this.frames.length,
      splits: { train: 0, val: 0, test: 0 },
      roles: Object.fromEntries([...this.roles].map((role) => [role, 0])),
      elementStates: Object.fromEntries(ELEMENT_STATES.map((state) => [state, 0])),
      screenStates: Object.fromEntries(SCREEN_STATES.map((state) => [state, 0])),
    };
    const bump = (counts: Record<string, number>, key: string) => (counts[key] = (counts[key] ?? 0) + 1);
    for (const frame of this.frames) {
      bump(summary.splits, frame.split);
      for (const state of frame.screen_states) bump(summary.screenStates, state);
      for (const element of frame.elements) {
        bump(summary.roles, element.role);
        for (const state of element.states) bump(summary.elementStates, state);
      }
    }
    return summary;
  }

  private readonly discard = () => {
    if (this.unpublished) rmSync(this.unpublished, { recursive: true, force: true });
    this.unpublished = undefined;
    rmSync(this.temporary, { force: true });
  };

  private async openGeneration(): Promise<void> {
    if (this.unpublished) return;
    const folder = join(this.out, "images", this.generation);
    await mkdir(folder);
    this.unpublished = folder;
    // Playwright exits the process on Ctrl+C, before any other cleanup can run.
    process.once("exit", this.discard);
  }

  /**
   * Images of the dataset that is about to be replaced. Only files this writer names itself;
   * anything else in the folder is left alone.
   */
  private previousImages(): string[] {
    const plain = new RegExp(`^${this.prefix}_\\d{5}\\.png$`);
    const generated = new RegExp(`^images/${this.prefix}-gen-[\\da-f]{8}/${this.prefix}_\\d{5}\\.png$`);
    const listed = (existsSync(this.target) ? readFileSync(this.target, "utf8") : "").split("\n").flatMap((line) => {
      try {
        return [(JSON.parse(line) as DatasetFrame).image];
      } catch {
        return [];
      }
    });
    return [
      ...readdirSync(join(this.out, "images")).filter((name) => plain.test(name)).map((name) => `images/${name}`),
      ...listed.filter((image) => generated.test(image)),
    ];
  }

  private async removeImages(images: readonly string[]): Promise<void> {
    await inBatches(images, (image) => unlink(join(this.out, image)));
    const folders = new Set(images.map((image) => dirname(image)).filter((folder) => folder !== "images"));
    // Fails on purpose when someone else's file is still in there.
    for (const folder of folders) await rmdir(join(this.out, folder)).catch(() => {});
  }

  /** The contract is checked here so a labelling bug stops the run instead of reaching the trainer. */
  private validate(frame: DatasetFrame, png: Buffer): void {
    const fail = (message: string): never => {
      throw new Error(`Invalid frame ${frame.id}: ${message}`);
    };
    // PNG stores width and height as big-endian integers at bytes 16 and 20.
    const actual = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
    if (actual !== `${frame.width}x${frame.height}`) fail(`image is ${actual}, expected ${frame.width}x${frame.height}`);

    for (const state of frame.screen_states) if (!SCREEN_STATES.includes(state)) fail(`unknown screen state "${state}"`);
    for (const { bbox, role, states } of frame.elements) {
      const [x1, y1, x2, y2] = bbox;
      if (!this.roles.has(role)) fail(`unknown role "${role}"`);
      for (const state of states) if (!ELEMENT_STATES.includes(state)) fail(`unknown element state "${state}"`);
      if (!bbox.every(Number.isInteger) || !(0 <= x1 && x1 < x2 && x2 <= frame.width && 0 <= y1 && y1 < y2 && y2 <= frame.height)) {
        fail(`bad bbox [${bbox.join(", ")}] for ${role}`);
      }
    }
  }
}
