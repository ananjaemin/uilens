import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as ort from 'onnxruntime-node';
import { decodeDetections, type RawDetections } from './decode.js';
import { readManifest } from './manifest.js';
import { preprocessImage } from './preprocess.js';
import type { LensManifest, ObserveOptions, ScreenObservation, SubLensRule } from './types.js';

/** The part of `ort.InferenceSession` the engine uses. */
export interface LensSession {
  run(feeds: Record<string, ort.Tensor>): Promise<Record<string, Pick<ort.Tensor, 'data' | 'dims'>>>;
  release(): Promise<void>;
}

export interface EngineOptions {
  /** CPU threads per session. Default 4. */
  threads?: number;
  /** Replaces ONNX session creation, e.g. with a mock in tests. */
  createSession?: (modelPath: string, threads: number) => Promise<LensSession>;
}

export class UiLensEngine {
  /** Sub-lenses by directory, loaded the first time their screen state fires. */
  private readonly subLenses = new Map<string, Promise<UiLensEngine>>();

  private constructor(
    readonly lensDir: string,
    readonly manifest: LensManifest,
    private readonly session: LensSession,
    private readonly opts: EngineOptions,
  ) {}

  static async load(lensDir: string, opts: EngineOptions = {}): Promise<UiLensEngine> {
    const dir = path.resolve(lensDir);
    const manifest = await readManifest(dir);
    const createSession = opts.createSession ?? createOrtSession;
    const session = await createSession(path.join(dir, 'model.onnx'), opts.threads ?? 4);
    return new UiLensEngine(dir, manifest, session, opts);
  }

  /** Detects elements and screen states. A string input is an image file path. */
  async observe(
    imageInput: Buffer | string,
    opts: ObserveOptions = {},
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

  /** Releases this lens's session and those of any loaded sub-lenses. */
  async close(): Promise<void> {
    const loading = [...this.subLenses.values()];
    this.subLenses.clear();
    const subLenses = await Promise.allSettled(loading);
    await Promise.all([
      this.session.release(),
      ...subLenses.map((result) => (result.status === 'fulfilled' ? result.value.close() : null)),
    ]);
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

    const ortStart = performance.now();
    const outputs = await this.session.run({ image: input });
    const ortLatencyMs = performance.now() - ortStart;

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
      ortLatencyMs,
      totalLatencyMs: performance.now() - start,
      ...decoded,
    };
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
