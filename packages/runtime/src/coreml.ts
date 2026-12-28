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

  /** The session for the size of `input`. Rejects when the caller must use the CPU instead. */
  async get(input: ort.Tensor): Promise<ort.InferenceSession> {
    const size = input.dims.join('x');
    let session = this.sessions.get(size);
    if (!session) {
      if (this.sessions.size >= MAX_COREML_SIZES) {
        throw new Error(`CoreML is limited to ${MAX_COREML_SIZES} canvas sizes per lens`);
      }
      session = createCoreMlSession(this.modelPath, this.threads, this.cpu, input);
      this.sessions.set(size, session);
    }
    return session;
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
  input: ort.Tensor,
): Promise<ort.InferenceSession> {
  const [, , height, width] = input.dims;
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
    await checkFirstRun(session, cpu, input, profileDir);
    return session;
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
 * CPU, and some macOS versions compute wrong values (microsoft/onnxruntime#34688).
 */
async function checkFirstRun(
  session: ort.InferenceSession,
  cpu: LensSession,
  image: ort.Tensor,
  profileDir: string,
): Promise<void> {
  const actual = await session.run({ image });
  session.endProfiling();
  const [profile] = await readdir(profileDir);
  const events: { args?: { provider?: string } }[] = JSON.parse(
    await readFile(path.join(profileDir, profile), 'utf8'),
  );
  if (!events.some((event) => event.args?.provider === 'CoreMLExecutionProvider')) {
    throw new Error('CoreML supports none of the operators in this model');
  }

  for (const [name, { data }] of Object.entries(await cpu.run({ image }))) {
    const expected = data as Float32Array;
    const values = actual[name].data as Float32Array;
    const isClose = (value: number, i: number) =>
      Math.abs(values[i] - value) <= MAX_DIFFERENCE * Math.max(1, Math.abs(value));
    // `every` with `<=` also rejects NaN.
    if (!expected.every(isClose)) throw new Error(`CoreML output "${name}" does not match the CPU`);
  }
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
