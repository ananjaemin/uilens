import { readFile } from 'node:fs/promises';
import * as ort from 'onnxruntime-node';
import { fixInputSize } from './fixed-shape.js';

/** Canvas sizes one lens may compile for CoreML. Further sizes run on the CPU. */
export const MAX_COREML_SIZES = 4;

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
  ) {}

  /** Rejects when CoreML cannot run this size. The caller then uses the CPU. */
  async get(height: number, width: number): Promise<ort.InferenceSession> {
    const size = `${height}x${width}`;
    let session = this.sessions.get(size);
    if (!session) {
      if (this.sessions.size >= MAX_COREML_SIZES) {
        throw new Error(`CoreML is limited to ${MAX_COREML_SIZES} canvas sizes per lens`);
      }
      session = createCoreMlSession(this.modelPath, this.threads, height, width);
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
  height: number,
  width: number,
): Promise<ort.InferenceSession> {
  const session = await ort.InferenceSession.create(
    fixInputSize(await readFile(modelPath), height, width),
    {
      // Listing 'cpu' too would let ONNX Runtime drop an unavailable CoreML without an error.
      // Operators CoreML does not support run on the CPU either way.
      executionProviders: ['coreml'],
      intraOpNumThreads: threads,
      graphOptimizationLevel: 'all',
      // Hides the warning that a few operators stay on the CPU.
      logSeverityLevel: 3,
    },
  );
  if (liveSessions.size === 0) process.on('exit', releaseLiveSessions);
  liveSessions.add(session);
  return session;
}

/**
 * CoreML keeps a compiled copy of each session's model in the temp directory and deletes it only on
 * release, so sessions still open when the process exits are released then.
 */
const liveSessions = new Set<ort.InferenceSession>();

function releaseLiveSessions(): void {
  // `release` frees the native session before it returns, so this works in an exit handler.
  for (const session of liveSessions) void session.release();
}

async function releaseSession(session: ort.InferenceSession): Promise<void> {
  liveSessions.delete(session);
  if (liveSessions.size === 0) process.off('exit', releaseLiveSessions);
  await session.release();
}
