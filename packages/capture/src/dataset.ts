import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, unlink, writeFile } from "node:fs/promises";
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

/** Writes images as they arrive and `dataset.jsonl` once, when the run is complete. */
export class DatasetWriter {
  private readonly frames: DatasetFrame[] = [];
  private readonly hashes = new Set<string>();

  private constructor(
    readonly out: string,
    private readonly prefix: string,
    private readonly roles: ReadonlySet<string>,
  ) {}

  static async create(out: string, prefix: string, roles: readonly string[], overwrite = false): Promise<DatasetWriter> {
    validatePrefix(prefix);
    const root = resolve(out);
    const images = join(root, "images");
    const manifest = join(root, "dataset.jsonl");
    if (existsSync(manifest)) {
      if (!overwrite) throw new Error(`${manifest} already exists. Pass --overwrite to replace it, or choose another --out.`);
      await unlink(manifest);
    }
    await mkdir(images, { recursive: true });
    if (overwrite) {
      // Only files this writer names itself; anything else in the folder is left alone.
      const generated = new RegExp(`^${prefix}_\\d{5}\\.png$`);
      for (const name of await readdir(images)) if (generated.test(name)) await unlink(join(images, name));
    }
    return new DatasetWriter(root, prefix, new Set(roles));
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
    await writeFile(join(this.out, frame.image), png);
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

  async finish(): Promise<CaptureSummary> {
    const target = join(this.out, "dataset.jsonl");
    await writeFile(`${target}.tmp`, this.frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
    await rename(`${target}.tmp`, target);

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
