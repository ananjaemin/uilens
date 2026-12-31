import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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

/** Wait for every operation in a batch before returning an error or starting the next batch. */
async function inBatches<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  const size = 16;
  for (let i = 0; i < items.length; i += size) {
    const results = await Promise.allSettled(items.slice(i, i + size).map(run));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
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

/**
 * Writes images as they arrive and `dataset.jsonl` once, when the run is complete.
 * With `overwrite`, new images wait in a staging folder until then, so a run that
 * fails leaves the previous dataset as it was.
 */
export class DatasetWriter {
  private readonly frames: DatasetFrame[] = [];
  private readonly hashes = new Set<string>();
  /** Folder with the new images of an `overwrite` run. Created with the first frame. */
  private staging?: string;

  private constructor(
    readonly out: string,
    private readonly prefix: string,
    private readonly roles: ReadonlySet<string>,
    private readonly overwrite: boolean,
  ) {}

  static async create(out: string, prefix: string, roles: readonly string[], overwrite = false): Promise<DatasetWriter> {
    validatePrefix(prefix);
    const root = resolve(out);
    const manifest = join(root, "dataset.jsonl");
    if (!overwrite && existsSync(manifest)) throw new Error(`${manifest} already exists. Pass --overwrite to replace it, or choose another --out.`);
    await mkdir(join(root, "images"), { recursive: true });
    return new DatasetWriter(root, prefix, new Set(roles), overwrite);
  }

  get size(): number {
    return this.frames.length;
  }

  /** Returns false when an identical image is already in the dataset. */
  async add({ split, viewport, png, screen_states, elements, meta }: FrameInput): Promise<boolean> {
    const hash = createHash("sha256").update(png).digest("hex");
    if (this.hashes.has(hash)) return false;

    const id = `${this.prefix}_${String(this.frames.length).padStart(5, "0")}`;
    const frame: DatasetFrame = { id, split, image: `images/${id}.png`, ...viewport, screen_states, elements, ...(meta && { meta }) };
    this.validate(frame, png);
    await writeFile(join(this.overwrite ? await this.stage() : join(this.out, "images"), `${id}.png`), png);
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

  /** Delete the staged images of an `overwrite` run that will not finish. */
  abort(): void {
    process.off("exit", this.discard);
    this.discard();
  }

  async finish(): Promise<CaptureSummary> {
    const target = join(this.out, "dataset.jsonl");
    if (this.overwrite && !this.frames.length && existsSync(target)) throw new Error(`No frames were captured. ${target} was left as it was`);
    await writeFile(`${target}.tmp`, this.frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
    if (this.overwrite) await this.replaceImages(target);
    await rename(`${target}.tmp`, target);
    if (this.overwrite) await this.removeStaleImages();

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
    if (this.staging) rmSync(this.staging, { recursive: true, force: true });
    this.staging = undefined;
  };

  private async stage(): Promise<string> {
    if (!this.staging) {
      // Next to the final images, so that moving them never crosses a file system.
      this.staging = await mkdtemp(join(this.out, "images", ".uilens-staging-"));
      // Playwright exits the process on Ctrl+C, before any other cleanup can run.
      process.once("exit", this.discard);
    }
    return this.staging;
  }

  private async replaceImages(manifest: string): Promise<void> {
    const { staging } = this;
    if (!staging) return;
    // From here on the staged images are the dataset, so a failure must not delete them.
    process.off("exit", this.discard);
    this.staging = undefined;
    // Old labels must never point at new images, not even after a crash halfway.
    await rm(manifest, { force: true });
    await inBatches(this.frames, ({ id }) => rename(join(staging, `${id}.png`), join(this.out, "images", `${id}.png`)));
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }

  /** Only files this writer names itself; anything else in the folder is left alone. */
  private async removeStaleImages(): Promise<void> {
    const images = join(this.out, "images");
    const generated = new RegExp(`^${this.prefix}_\\d{5}\\.png$`);
    const current = new Set(this.frames.map(({ id }) => `${id}.png`));
    const stale = (await readdir(images)).filter((name) => generated.test(name) && !current.has(name));
    await inBatches(stale, (name) => unlink(join(images, name)));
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
