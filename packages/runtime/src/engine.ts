import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as ort from 'onnxruntime-node';
import { CoreMlSessions, timedRun, type TimedRun } from './coreml.js';
import { decodeDetections, isFiniteOutput, type RawDetections } from './decode.js';
import { readManifest } from './manifest.js';
import {
  isRawImage,
  preprocessImage,
  sharedPreprocessor,
  type PreprocessedImage,
} from './preprocess.js';
import type {
  CanvasSpec,
  Execution,
  ImageInput,
  LensManifest,
  ObserveOptions,
  RawImageInput,
  ScreenObservation,
  SubLensRule,
} from './types.js';

// ONNX Runtime reads this once, when the process creates its first session, and then warns on stderr
// about harmless things, such as a GPU without a PCI bus ID on Linux. 'warning' is its default. Set
// on import, not on load, so that any level an application sets afterwards wins, even 'warning'.
if (ort.env.logLevel === 'warning') ort.env.logLevel = 'error';

/** How many observations `skipIdentical` remembers. */
const MAX_RECENT = 4;
const DEFAULT_MAX_RECENT_BYTES = 32 * 1024 * 1024;

/** The part of `ort.InferenceSession` the engine uses. */
export interface LensSession {
  run(feeds: Record<string, ort.Tensor>): Promise<Record<string, Pick<ort.Tensor, 'data' | 'dims'>>>;
  release(): Promise<void>;
}

export interface EngineOptions {
  /** CPU threads per session. Default 4. */
  threads?: number;
  /**
   * `cpu` (default) or `coreml`, which is faster on Apple Silicon only after dozens of frames of the
   * same canvas size and can shift scores slightly. When CoreML is missing, reports an error or fails
   * a check against the CPU, frames run on the CPU; `ScreenObservation.execution` says what ran.
   */
  execution?: Execution;
  /**
   * Returns the earlier result, marked `frameSkipped`, when a frame has exactly the same bytes and
   * options as one of the last few. Such a frame that arrives while the first is still running waits
   * for its result, or its error. Default false.
   */
  skipIdentical?: boolean;
  /**
   * Most input bytes `skipIdentical` keeps for comparison, counted separately for finished and for
   * running frames. The oldest finished frames are forgotten first, and a frame larger than this
   * always runs. Default 32 MiB, which fits one raw 4K RGBA frame.
   */
  maxRecentBytes?: number;
  /** Replaces ONNX session creation, e.g. with a mock in tests. `execution` is then ignored. */
  createSession?: (modelPath: string, threads: number) => Promise<LensSession>;
}

export class UiLensEngine {
  /** Sub-lenses by directory, loaded the first time their screen state fires. */
  private readonly subLenses = new Map<string, Promise<UiLensEngine>>();
  /** Frames being observed, which `close` waits for. */
  private readonly frames = new Set<Promise<ScreenObservation>>();
  /** Latest observations, oldest first. Only used with `skipIdentical`. */
  private readonly recent: RecentFrame[] = [];
  private recentBytes = 0;
  /** Observations still running that identical frames can wait for. Only used with `skipIdentical`. */
  private readonly inFlight: RunningFrame[] = [];
  private closing?: Promise<void>;

  private constructor(
    readonly lensDir: string,
    readonly manifest: LensManifest,
    private readonly session: LensSession,
    private readonly coreml: CoreMlSessions | null,
    private readonly opts: EngineOptions,
  ) {}

  static async load(lensDir: string, opts: EngineOptions = {}): Promise<UiLensEngine> {
    const dir = path.resolve(lensDir);
    const manifest = await readManifest(dir);
    const { threads = 4, execution = 'cpu', createSession = createOrtSession } = opts;
    if (execution !== 'cpu' && execution !== 'coreml') {
      throw new Error(`Unknown execution "${execution}", expected cpu or coreml`);
    }
    // Written so that NaN fails too.
    if (opts.maxRecentBytes !== undefined && !(opts.maxRecentBytes >= 0)) {
      throw new Error(`maxRecentBytes must not be negative, got ${opts.maxRecentBytes}`);
    }
    const modelPath = path.join(dir, 'model.onnx');
    const session = await createSession(modelPath, threads);
    const useCoreMl = execution === 'coreml' && !opts.createSession;
    const coreml = useCoreMl ? new CoreMlSessions(modelPath, threads, session) : null;
    return new UiLensEngine(dir, manifest, session, coreml, opts);
  }

  /** Detects elements and screen states. A string input is an image file path. */
  async observe(imageInput: ImageInput, opts: ObserveOptions = {}): Promise<ScreenObservation> {
    if (this.closing) throw new Error(`Lens "${this.manifest.name}" is closed`);
    const frame = this.observeFrame(imageInput, opts);
    this.frames.add(frame);
    try {
      return await frame;
    } finally {
      this.frames.delete(frame);
    }
  }

  /** Lets frames in progress finish, then releases this lens and any loaded sub-lenses. */
  close(): Promise<void> {
    this.closing ??= this.release();
    return this.closing;
  }

  private async release(): Promise<void> {
    await Promise.allSettled(this.frames);
    this.recent.length = 0;
    this.recentBytes = 0;
    const subLenses = await Promise.allSettled(this.subLenses.values());
    await Promise.all([
      this.session.release(),
      this.coreml?.release(),
      ...subLenses.map((result) => (result.status === 'fulfilled' ? result.value.close() : null)),
    ]);
  }

  private async observeFrame(
    imageInput: ImageInput,
    callerOpts: ObserveOptions,
  ): Promise<ScreenObservation> {
    const start = performance.now();
    // Before the first await: the caller may change its options while the model runs.
    const opts = snapshotOptions(callerOpts);
    const image = typeof imageInput === 'string' ? await readFile(imageInput) : imageInput;
    const observation = this.opts.skipIdentical
      ? await this.observeUnlessKnown(image, opts)
      : await this.observeWithSubLens(image, opts);
    observation.totalLatencyMs = performance.now() - start;
    return observation;
  }

  private async observeUnlessKnown(
    image: Buffer | RawImageInput,
    opts: ObserveOptions,
  ): Promise<ScreenObservation> {
    const { maxRecentBytes = DEFAULT_MAX_RECENT_BYTES } = this.opts;
    const probe = frameProbe(image, opts);
    const recent = this.findRecent(probe);
    if (recent) return skippedFrame(recent.observation);
    const twin = this.inFlight.find((frame) => isSameFrame(frame, probe));
    if (twin) return skippedFrame(await twin.observation);

    const { header } = probe;
    const size = probe.bytes.byteLength;
    if (size > maxRecentBytes) return this.observeWithSubLens(image, opts);
    const running = this.inFlight.reduce((sum, { bytes }) => sum + bytes.byteLength, 0);
    if (running + size > maxRecentBytes) {
      const observation = await this.observeWithSubLens(image, opts);
      this.remember({ header, bytes: Buffer.from(probe.bytes), observation });
      return structuredClone(observation);
    }

    // The model gets the copy too, so a caller that reuses its buffer too early cannot attach the
    // result of other pixels to these bytes.
    const bytes = Buffer.from(probe.bytes);
    const copy = isRawImage(image) ? { ...image, data: bytes } : bytes;
    const frame = { header, bytes, observation: this.observeWithSubLens(copy, opts) };
    this.inFlight.push(frame);
    try {
      const observation = await frame.observation;
      this.remember({ header, bytes, observation });
      return structuredClone(observation);
    } finally {
      this.inFlight.splice(this.inFlight.indexOf(frame), 1);
    }
  }

  private findRecent(probe: FrameProbe): RecentFrame | null {
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const entry = this.recent[i];
      if (isSameFrame(entry, probe)) {
        if (i !== this.recent.length - 1) {
          this.recent.splice(i, 1);
          this.recent.push(entry);
        }
        return entry;
      }
    }
    return null;
  }

  /** Takes over `entry`, which must fit in `maxRecentBytes` and not be changed afterwards. */
  private remember(entry: RecentFrame): void {
    // A failed sub-lens may work on the next try.
    if (entry.observation.subLensError !== undefined) return;
    const { maxRecentBytes = DEFAULT_MAX_RECENT_BYTES } = this.opts;
    const size = entry.bytes.byteLength;
    while (this.recent.length >= MAX_RECENT || this.recentBytes + size > maxRecentBytes) {
      this.recentBytes -= this.recent.shift()!.bytes.byteLength;
    }
    this.recent.push(entry);
    this.recentBytes += size;
  }

  private async observeWithSubLens(
    image: Buffer | RawImageInput,
    opts: ObserveOptions,
  ): Promise<ScreenObservation> {
    // Keeps the decoded image until the end of the frame, so only for lenses that may need it again.
    const preprocess: Preprocess =
      this.manifest.subLenses.length > 0
        ? sharedPreprocessor(image)
        : (...args) => preprocessImage(image, ...args);
    const observation = await this.observeSelf(preprocess, opts);

    // One level only: a sub-lens never triggers its own sub-lenses, so lenses cannot loop.
    const rule = this.manifest.subLenses.find((candidate) =>
      observation.activeScreenStates.includes(candidate.triggerScreenState),
    );
    if (rule) {
      try {
        const subLens = await this.loadSubLens(rule);
        observation.subLensResult = await subLens.observeSelf(preprocess, {
          ...opts,
          roi: opts.subLensRoi ?? opts.roi,
          // Not `opts.roiMinSize`, which suits the main lens's training size.
          roiMinSize: opts.subLensRoiMinSize ?? rule.roiMinSize,
        });
      } catch (error) {
        observation.subLensError = error instanceof Error ? error.message : String(error);
      }
    }
    return observation;
  }

  private async observeSelf(
    preprocess: Preprocess,
    opts: ObserveOptions,
  ): Promise<ScreenObservation> {
    const { manifest } = this;
    const start = performance.now();
    const { data, dims, spec, image } = await preprocess(manifest.maxSide, manifest.inputStride, opts);
    const { raw, ...run } = await this.infer(new ort.Tensor('float32', data, dims), spec);
    const decoded = decodeDetections(raw, manifest, spec, opts);
    return {
      lens: { name: manifest.name, version: manifest.version },
      image,
      ...run,
      totalLatencyMs: performance.now() - start,
      ...decoded,
    };
  }

  private async infer(input: ort.Tensor, spec: CanvasSpec): Promise<Inference> {
    let coremlError: string | undefined;
    if (this.coreml) {
      try {
        const result = this.readRun(await this.coreml.run(input), spec);
        if (!isFiniteOutput(result.raw)) throw new Error('CoreML returned NaN or infinite values');
        return { ...result, execution: 'coreml' };
      } catch (error) {
        coremlError = error instanceof Error ? error.message : String(error);
      }
    }
    const result = this.readRun(await timedRun(this.session, input), spec);
    // Only the caller knows what a custom session runs on.
    if (this.opts.createSession) return result;
    return { ...result, execution: 'cpu', ...(coremlError !== undefined && { coremlError }) };
  }

  private readRun({ outputs, ortLatencyMs }: TimedRun, spec: CanvasSpec): Inference {
    const { manifest } = this;
    const featW = spec.canvasW / manifest.outputStride;
    const featH = spec.canvasH / manifest.outputStride;
    return { raw: readOutputs(outputs, manifest, featW, featH), ortLatencyMs };
  }

  private loadSubLens(rule: SubLensRule): Promise<UiLensEngine> {
    const dir = path.resolve(this.lensDir, rule.lensDir);
    let subLens = this.subLenses.get(dir);
    if (!subLens) {
      subLens = UiLensEngine.load(dir, this.opts);
      this.subLenses.set(dir, subLens);
      // Forget a failed load so a later frame can retry it.
      subLens.catch(() => this.subLenses.delete(dir));
    }
    return subLens;
  }
}

type Preprocess = (
  maxSide: number,
  stride: number,
  opts: ObserveOptions,
) => Promise<PreprocessedImage>;

type Inference = Pick<ScreenObservation, 'ortLatencyMs' | 'execution' | 'coremlError'> & {
  raw: RawDetections;
};

interface FrameProbe {
  header: string;
  bytes: Buffer;
}

interface RecentFrame extends FrameProbe {
  observation: ScreenObservation;
}

interface RunningFrame extends FrameProbe {
  observation: Promise<ScreenObservation>;
}

function isSameFrame(a: FrameProbe, b: FrameProbe): boolean {
  return a.header === b.header && a.bytes.equals(b.bytes);
}

/** A copy that shares no array with `opts`. */
function snapshotOptions(opts: ObserveOptions): ObserveOptions {
  return Object.fromEntries(
    Object.entries(opts).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]),
  );
}

/** Exact byte view + options signature for `skipIdentical` matching via fast SIMD `Buffer.equals`. */
function frameProbe(image: Buffer | RawImageInput, opts: ObserveOptions): FrameProbe {
  const raw = isRawImage(image) ? image : null;
  // JSON leaves out undefined options, but would write every non-finite number as null.
  const header = JSON.stringify(
    [raw && [raw.width, raw.height, raw.channels], opts],
    (_, value) => (typeof value === 'number' ? String(value) : value),
  );
  const bytes = raw
    ? Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength)
    : (image as Buffer);
  return { header, bytes };
}

function skippedFrame(earlier: ScreenObservation): ScreenObservation {
  const observation = structuredClone(earlier);
  const skipped = { ortLatencyMs: 0, totalLatencyMs: 0, frameSkipped: true };
  if (observation.subLensResult) Object.assign(observation.subLensResult, skipped);
  return Object.assign(observation, skipped);
}

async function createOrtSession(modelPath: string, threads: number): Promise<LensSession> {
  return ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    intraOpNumThreads: threads,
    graphOptimizationLevel: 'all',
  });
}

/** Checks each output against the manifest, so a mismatched model fails instead of misreading. */
function readOutputs(
  outputs: Awaited<ReturnType<LensSession['run']>>,
  manifest: LensManifest,
  featW: number,
  featH: number,
): RawDetections {
  const read = (name: string, expected: number[]): Float32Array => {
    const tensor = outputs[name];
    if (!tensor) throw new Error(`Lens "${manifest.name}": model has no "${name}" output`);
    if (tensor.dims.join() !== expected.join() || !(tensor.data instanceof Float32Array)) {
      throw new Error(
        `Lens "${manifest.name}": output "${name}" has shape [${tensor.dims.join(', ')}], ` +
          `expected float32 [${expected.join(', ')}]`,
      );
    }
    return tensor.data;
  };
  return {
    hm: read('hm', [1, manifest.roles.length, featH, featW]),
    wh: read('wh', [1, 2, featH, featW]),
    reg: read('reg', [1, 2, featH, featW]),
    elemState: read('elem_state', [1, manifest.elemStates.length, featH, featW]),
    screenState: read('screen_state', [1, manifest.screenStates.length]),
    featW,
    featH,
  };
}
