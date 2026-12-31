import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as ort from 'onnxruntime-node';
import type { LensSession } from './engine.js';
import { fixInputSize } from './fixed-shape.js';

/** Canvas sizes one lens may compile for CoreML. Further sizes run on the CPU. */
export const MAX_COREML_SIZES = 4;

/**
 * Largest difference from the CPU a new session may show, relative to values above 1. Our lenses
 * stay below 0.02 over all their test frames.
 */
const MAX_DIFFERENCE = 0.1;

/**
 * CoreML does not take INT8 operators and is then no faster than the CPU alone. Of our lenses, FP32
 * ones leave 3 operators to the CPU and INT8 ones about 115.
 */
const MAX_CPU_OPERATORS = 32;

export interface TimedRun {
  outputs: Awaited<ReturnType<LensSession['run']>>;
  /** `session.run` time only. */
  ortLatencyMs: number;
}

export async function timedRun(session: LensSession, image: ort.Tensor): Promise<TimedRun> {
  const start = performance.now();
  const outputs = await session.run({ image });
  return { outputs, ortLatencyMs: performance.now() - start };
}

/**
 * The CoreML sessions of one lens, one per canvas size, because CoreML is only fast on static
 * shapes. A size is compiled the first time it is seen, which blocks the event loop for about 0.5 s.
 *
 * Nothing is evicted or retried: one compile costs as much as dozens of CPU frames, so cycling
 * through many sizes, or a machine without CoreML, must not pay for it again and again.
 */
export class CoreMlSessions {
  private readonly sessions = new Map<string, Promise<ort.InferenceSession>>();

  constructor(
    private readonly modelPath: string,
    private readonly threads: number,
    /** The same lens on the CPU, to check new sessions against. */
    private readonly cpu: LensSession,
  ) {}

  /** Runs the session for the size of `image`. Rejects when the caller must use the CPU instead. */
  async run(image: ort.Tensor): Promise<TimedRun> {
    const size = image.dims.join('x');
    const existing = this.sessions.get(size);
    if (existing) return timedRun(await existing, image);
    if (this.sessions.size >= MAX_COREML_SIZES) {
      throw new Error(`CoreML is limited to ${MAX_COREML_SIZES} canvas sizes per lens`);
    }
    const created = createCoreMlSession(this.modelPath, this.threads, this.cpu, image);
    const session = created.then((result) => result.session);
    this.sessions.set(size, session);
    await session;
    // The run that checked the session was on this very image.
    return (await created).firstRun;
  }

  /** Waits for sessions still being created, then releases them all. */
  async release(): Promise<void> {
    const created = await Promise.allSettled(this.sessions.values());
    this.sessions.clear();
    await Promise.all(
      created.map((result) => (result.status === 'fulfilled' ? releaseSession(result.value) : null)),
    );
  }
}

async function createCoreMlSession(
  modelPath: string,
  threads: number,
  cpu: LensSession,
  image: ort.Tensor,
): Promise<{ session: ort.InferenceSession; firstRun: TimedRun }> {
  const [, , height, width] = image.dims;
  const model = fixInputSize(await readFile(modelPath), height, width);
  const profileDir = mkdtempSync(path.join(tmpdir(), 'uilens-coreml-'));
  const removeProfile = () => {
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // A leftover temporary file is no reason to give up a working session.
    }
  };
  process.once('exit', removeProfile);
  let session: ort.InferenceSession | undefined;
  try {
    session = await ort.InferenceSession.create(model, {
      // Listing 'cpu' too would let ONNX Runtime drop an unavailable CoreML without an error.
      // Operators CoreML does not support run on the CPU either way.
      executionProviders: ['coreml'],
      intraOpNumThreads: threads,
      graphOptimizationLevel: 'all',
      // Hides the warning that a few operators stay on the CPU.
      logSeverityLevel: 3,
      enableProfiling: true,
      profileFilePrefix: path.join(profileDir, 'first-run'),
    });
    keepUntilExit(session);
    const firstRun = await checkFirstRun(session, cpu, image, profileDir);
    return { session, firstRun };
  } catch (error) {
    if (session) await releaseSession(session);
    throw error;
  } finally {
    process.off('exit', removeProfile);
    removeProfile();
  }
}

/**
 * CoreML can fail without an error. It may take none of the operators, leaving all of them to the
 * CPU, and some macOS versions compute wrong values (microsoft/onnxruntime#34688). Resolves to the
 * run on `image` once it has passed.
 */
async function checkFirstRun(
  session: ort.InferenceSession,
  cpu: LensSession,
  image: ort.Tensor,
  profileDir: string,
): Promise<TimedRun> {
  const firstRun = await timedRun(session, image);
  session.endProfiling();
  const [profile] = await readdir(profileDir);
  const events: { args?: { provider?: string } }[] = JSON.parse(
    await readFile(path.join(profileDir, profile), 'utf8'),
  );
  const operatorsOn = (provider: string) =>
    events.filter((event) => event.args?.provider === provider).length;
  if (operatorsOn('CoreMLExecutionProvider') === 0) {
    throw new Error('CoreML supports none of the operators in this model');
  }
  const cpuOperators = operatorsOn('CPUExecutionProvider');
  if (cpuOperators > MAX_CPU_OPERATORS) {
    throw new Error(`CoreML leaves ${cpuOperators} operators of this model to the CPU`);
  }

  for (const [name, { data }] of Object.entries(await cpu.run({ image }))) {
    if (!isClose(firstRun.outputs[name].data as Float32Array, data as Float32Array)) {
      throw new Error(`CoreML output "${name}" does not match the CPU`);
    }
  }
  return firstRun;
}

function isClose(actual: Float32Array, expected: Float32Array): boolean {
  for (let i = 0; i < expected.length; i++) {
    const tolerance = MAX_DIFFERENCE * Math.max(1, Math.abs(expected[i]));
    // Written so that NaN, or a missing value, fails too.
    if (!(Math.abs(actual[i] - expected[i]) <= tolerance)) return false;
  }
  return true;
}

/**
 * CoreML keeps a compiled copy of each session's model in the temp directory and deletes it only on
 * release, so sessions still open when the process exits are released then.
 */
const liveSessions = new Set<ort.InferenceSession>();

function keepUntilExit(session: ort.InferenceSession): void {
  if (liveSessions.size === 0) process.on('exit', releaseLiveSessions);
  liveSessions.add(session);
}

function releaseLiveSessions(): void {
  // `release` frees the native session before it returns, so this works in an exit handler.
  for (const session of liveSessions) void session.release();
}

async function releaseSession(session: ort.InferenceSession): Promise<void> {
  liveSessions.delete(session);
  if (liveSessions.size === 0) process.off('exit', releaseLiveSessions);
  await session.release();
}
