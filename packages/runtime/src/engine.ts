import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as ort from 'onnxruntime-node';
import { CoreMlSessions } from './coreml.js';
import { decodeDetections, type RawDetections } from './decode.js';
import { readManifest } from './manifest.js';
import { preprocessImage } from './preprocess.js';
import type {
  CanvasSpec,
  Execution,
  LensManifest,
  ObserveOptions,
  ScreenObservation,
  SubLensRule,
} from './types.js';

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
   * same canvas size and can shift scores slightly. When CoreML cannot run, the frame uses the CPU;
   * `ScreenObservation.execution` says what ran.
   */
  execution?: Execution;
  /** Replaces ONNX session creation, e.g. with a mock in tests. `execution` is then ignored. */
  createSession?: (modelPath: string, threads: number) => Promise<LensSession>;
}

export class UiLensEngine {
  /** Sub-lenses by directory, loaded the first time their screen state fires. */
  private readonly subLenses = new Map<string, Promise<UiLensEngine>>();
  /** Frames being observed, which `close` waits for. */
  private readonly frames = new Set<Promise<ScreenObservation>>();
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
    const modelPath = path.join(dir, 'model.onnx');
    const session = await createSession(modelPath, threads);
    const useCoreMl = execution === 'coreml' && !opts.createSession;
    const coreml = useCoreMl ? new CoreMlSessions(modelPath, threads) : null;
    return new UiLensEngine(dir, manifest, session, coreml, opts);
  }

  /** Detects elements and screen states. A string input is an image file path. */
  async observe(
    imageInput: Buffer | string,
    opts: ObserveOptions = {},
  ): Promise<ScreenObservation> {
    if (this.closing) throw new Error(`Lens "${this.manifest.name}" is closed`);
    const frame = this.observeWithSubLens(imageInput, opts);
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
    const subLenses = await Promise.allSettled(this.subLenses.values());
    await Promise.all([
      this.session.release(),
      this.coreml?.release(),
      ...subLenses.map((result) => (result.status === 'fulfilled' ? result.value.close() : null)),
    ]);
  }

  private async observeWithSubLens(
    imageInput: Buffer | string,
    opts: ObserveOptions,
  ): Promise<ScreenObservation> {
    const start = performance.now();
    const image = typeof imageInput === 'string' ? await readFile(imageInput) : imageInput;
    const observation = await this.observeSelf(image, opts);

    // One level only: a sub-lens never triggers its own sub-lenses, so lenses cannot loop.
    const rule = this.manifest.subLenses.find((candidate) =>
      observation.activeScreenStates.includes(candidate.triggerScreenState),
    );
    if (rule) {
      try {
        const subLens = await this.loadSubLens(rule);
        observation.subLensResult = await subLens.observeSelf(image, opts);
      } catch (error) {
        observation.subLensError = error instanceof Error ? error.message : String(error);
      }
    }
    observation.totalLatencyMs = performance.now() - start;
    return observation;
  }

  private async observeSelf(image: Buffer, opts: ObserveOptions): Promise<ScreenObservation> {
    const { manifest } = this;
    const start = performance.now();
    const { data, dims, spec } = await preprocessImage(
      image,
      manifest.maxSide,
      manifest.inputStride,
    );
    const input = new ort.Tensor('float32', data, dims);
    const { outputs, ...run } = await this.infer(input, spec);

    const featW = spec.canvasW / manifest.outputStride;
    const featH = spec.canvasH / manifest.outputStride;
    const decoded = decodeDetections(
      readOutputs(outputs, manifest, featW, featH),
      manifest,
      spec,
      opts,
    );
    return {
      lens: { name: manifest.name, version: manifest.version },
      image: { width: spec.origW, height: spec.origH },
      ...run,
      totalLatencyMs: performance.now() - start,
      ...decoded,
    };
  }

  private async infer(input: ort.Tensor, { canvasH, canvasW }: CanvasSpec): Promise<Inference> {
    let coremlError: string | undefined;
    if (this.coreml) {
      try {
        const session = await this.coreml.get(canvasH, canvasW);
        return { ...(await timedRun(session, input)), execution: 'coreml' };
      } catch (error) {
        coremlError = error instanceof Error ? error.message : String(error);
      }
    }
    const result = await timedRun(this.session, input);
    // Only the caller knows what a custom session runs on.
    if (this.opts.createSession) return result;
    return { ...result, execution: 'cpu', ...(coremlError !== undefined && { coremlError }) };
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

type Inference = Pick<ScreenObservation, 'ortLatencyMs' | 'execution' | 'coremlError'> & {
  outputs: Awaited<ReturnType<LensSession['run']>>;
};

async function timedRun(session: LensSession, input: ort.Tensor): Promise<Inference> {
  const start = performance.now();
  const outputs = await session.run({ image: input });
  return { outputs, ortLatencyMs: performance.now() - start };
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
