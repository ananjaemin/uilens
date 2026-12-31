import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_COREML_SIZES } from '../coreml.js';
import { fixInputSize } from '../fixed-shape.js';
import { UiLensEngine, type EngineOptions, type LensSession } from '../index.js';
import { TINY_LENS_MANIFEST, TINY_LENS_ONNX_BASE64 } from './tiny-lens.js';

const TINY_LENS_ONNX = Buffer.from(TINY_LENS_ONNX_BASE64, 'base64');
const CPU: ort.InferenceSession.SessionOptions = { executionProviders: ['cpu'], intraOpNumThreads: 1 };
const create = ort.InferenceSession.create.bind(ort.InferenceSession) as (
  model: string | Uint8Array,
  options: ort.InferenceSession.SessionOptions,
) => Promise<ort.InferenceSession>;

const values = (tensor: ort.Tensor) => tensor.data as Float32Array;

describe('fixInputSize', () => {
  it('pins the input shape and changes nothing else', async () => {
    const fixed = await create(fixInputSize(TINY_LENS_ONNX, 64, 160), CPU);
    const dynamic = await create(TINY_LENS_ONNX, CPU);
    const shape = (session: ort.InferenceSession) => {
      const [input] = session.inputMetadata;
      return input.isTensor && input.shape;
    };
    expect(shape(dynamic)).toEqual([1, 3, 'height', 'width']);
    expect(shape(fixed)).toEqual([1, 3, 64, 160]);

    const data = Float32Array.from({ length: 3 * 64 * 160 }, (_, i) => Math.sin(i));
    const image = new ort.Tensor('float32', data, [1, 3, 64, 160]);
    const [actual, expected] = [await fixed.run({ image }), await dynamic.run({ image })];
    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    for (const name of Object.keys(expected)) {
      expect(actual[name].dims).toEqual(expected[name].dims);
      expect(actual[name].data).toEqual(expected[name].data);
    }
    await Promise.all([fixed.release(), dynamic.release()]);
  });

  it('rejects a truncated model', () => {
    expect(() => fixInputSize(TINY_LENS_ONNX.subarray(0, 900), 64, 160)).toThrow('Truncated');
  });
});

describe('CoreML execution', () => {
  let root: string;
  const open: UiLensEngine[] = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'uilens-coreml-test-'));
    await writeLens('main', TINY_LENS_MANIFEST);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(open.splice(0).map((engine) => engine.close()));
    await rm(root, { recursive: true, force: true });
  });

  async function writeLens(name: string, manifest: object): Promise<void> {
    await mkdir(path.join(root, name), { recursive: true });
    await writeFile(path.join(root, name, 'lens.json'), JSON.stringify(manifest));
    await writeFile(path.join(root, name, 'model.onnx'), TINY_LENS_ONNX);
  }

  async function load(opts: EngineOptions = {}): Promise<UiLensEngine> {
    const engine = await UiLensEngine.load(path.join(root, 'main'), {
      threads: 1,
      execution: 'coreml',
      ...opts,
    });
    open.push(engine);
    return engine;
  }

  /** A white screen, which activates every screen state of the tiny lens. */
  const screen = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: '#fff' } }).png().toBuffer();

  interface FakeCoreMl {
    beforeCreate?: () => Promise<void> | void;
    /** Changes the outputs of a session's nth run, as a broken CoreML would. Run 0 is its check and first frame. */
    distort?: (outputs: Record<string, ort.Tensor>, run: number) => void;
    /** Whether CoreML takes any operator. Default true. */
    assigned?: boolean;
    /** How many operators CoreML leaves to the CPU. Default 0. */
    cpuOperators?: number;
  }

  /** Runs "CoreML" sessions on the CPU, so these tests behave the same on every platform. */
  function fakeCoreMl({
    beforeCreate = () => {},
    distort = () => {},
    assigned = true,
    cpuOperators = 0,
  }: FakeCoreMl = {}) {
    const sessions: { shape: unknown; run: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }[] = [];
    let attempts = 0;
    vi.spyOn(ort.InferenceSession, 'create').mockImplementation((async (
      model: string | Uint8Array,
      options: ort.InferenceSession.SessionOptions,
    ) => {
      if (options.executionProviders?.[0] !== 'coreml') return create(model, options);
      attempts++;
      await beforeCreate();
      const session = await create(model, { ...options, ...CPU });
      const { run, endProfiling } = session;
      let runs = 0;
      session.run = (async (...args: Parameters<typeof run>) => {
        const outputs = { ...(await run.apply(session, args)) };
        distort(outputs as Record<string, ort.Tensor>, runs++);
        return outputs;
      }) as typeof run;
      session.endProfiling = () => {
        endProfiling.call(session);
        const [profile] = readdirSync(path.dirname(options.profileFilePrefix!));
        const file = path.join(path.dirname(options.profileFilePrefix!), profile);
        const text = readFileSync(file, 'utf8');
        expect(text).toContain('CPUExecutionProvider');
        if (!assigned) return;
        const events = JSON.parse(text.replaceAll('CPUExecutionProvider', 'CoreMLExecutionProvider'));
        const onCpu = { args: { provider: 'CPUExecutionProvider' } };
        writeFileSync(file, JSON.stringify([...events, ...Array(cpuOperators).fill(onCpu)]));
      };
      const [input] = session.inputMetadata;
      sessions.push({
        shape: input.isTensor && input.shape,
        run: vi.spyOn(session, 'run') as never,
        release: vi.spyOn(session, 'release') as never,
      });
      return session;
    }) as never);
    return { sessions, attempts: () => attempts };
  }

  it('uses the CPU unless asked', async () => {
    const coreml = fakeCoreMl();
    const observation = await (await load({ execution: undefined })).observe(await screen(640, 320));
    expect(observation.execution).toBe('cpu');
    expect(observation).not.toHaveProperty('coremlError');
    expect(coreml.attempts()).toBe(0);
    await expect(load({ execution: 'gpu' as never })).rejects.toThrow(/Unknown execution "gpu"/);
  });

  it('compiles each canvas size once, even for concurrent frames', async () => {
    const coreml = fakeCoreMl();
    const engine = await load();
    expect(coreml.attempts()).toBe(0);
    const [wide, tall] = [await screen(640, 320), await screen(320, 640)];
    const observations = await Promise.all([wide, tall, wide, tall].map((image) => engine.observe(image)));
    expect(observations.map((o) => o.execution)).toEqual(Array(4).fill('coreml'));
    expect(coreml.sessions.map((s) => s.shape)).toEqual(
      expect.arrayContaining([[1, 3, 320, 640], [1, 3, 640, 320]]),
    );
    expect(coreml.attempts()).toBe(2);
  });

  it('uses the run that checked a session as the result of its first frame', async () => {
    const coreml = fakeCoreMl();
    const engine = await load();
    const [image, other] = [await screen(640, 320), await sharp(await screen(640, 320)).negate().png().toBuffer()];
    const cpu = await load({ execution: 'cpu' });
    // The second frame waits for the same session but must not get the first frame's result.
    const [first, second] = await Promise.all([engine.observe(image), engine.observe(other)]);
    expect(coreml.sessions[0].run).toHaveBeenCalledTimes(2);
    expect(first.ortLatencyMs).toBeGreaterThan(0);
    expect(first.ortLatencyMs).toBeLessThan(first.totalLatencyMs);
    expect(first.screenStateScores).toEqual((await cpu.observe(image)).screenStateScores);
    expect(second.screenStateScores).toEqual((await cpu.observe(other)).screenStateScores);
    expect(first.screenStateScores).not.toEqual(second.screenStateScores);
    await engine.observe(image);
    expect(coreml.sessions[0].run).toHaveBeenCalledTimes(3);
  });

  it('accepts a few operators on the CPU, as with every FP32 lens', async () => {
    fakeCoreMl({ cpuOperators: 32 });
    expect((await (await load()).observe(await screen(640, 320))).execution).toBe('coreml');
  });

  it('runs further sizes on the CPU once the limit is reached', async () => {
    const coreml = fakeCoreMl();
    const engine = await load();
    const observe = async (i: number) => engine.observe(await screen(640, 32 * (i + 1)));
    for (let i = 0; i < MAX_COREML_SIZES; i++) expect((await observe(i)).execution).toBe('coreml');
    expect(await observe(MAX_COREML_SIZES)).toMatchObject({
      execution: 'cpu',
      coremlError: expect.stringContaining('limited to'),
    });
    expect((await observe(0)).execution).toBe('coreml');
    expect(coreml.attempts()).toBe(MAX_COREML_SIZES);
  });

  it('falls back to the CPU without retrying when a session cannot be created', async () => {
    const coreml = fakeCoreMl({
      beforeCreate: () => {
        throw new Error('no CoreML here');
      },
    });
    const engine = await load();
    const image = await screen(640, 320);
    const expected = await (await load({ execution: 'cpu' })).observe(image);
    for (let i = 0; i < 2; i++) {
      const observation = await engine.observe(image);
      expect(observation).toMatchObject({ execution: 'cpu', coremlError: 'no CoreML here' });
      expect(observation.screenStateScores).toEqual(expected.screenStateScores);
    }
    expect(coreml.attempts()).toBe(1);
  });

  it.each<[string, FakeCoreMl, string]>([
    ['takes none of the operators', { assigned: false }, 'CoreML supports none of the operators in this model'],
    ['leaves an INT8 model to the CPU', { cpuOperators: 115 }, 'CoreML leaves 115 operators of this model to the CPU'],
    ['returns wrong values', { distort: ({ hm }) => (values(hm)[7] += 0.5) }, 'CoreML output "hm" does not match the CPU'],
    ['returns NaN', { distort: ({ hm }) => (values(hm)[7] = NaN) }, 'CoreML output "hm" does not match the CPU'],
  ])('uses the CPU when CoreML silently %s', async (_, fake, coremlError) => {
    const coreml = fakeCoreMl(fake);
    const engine = await load();
    const image = await screen(640, 320);
    for (let i = 0; i < 2; i++) {
      expect(await engine.observe(image)).toMatchObject({ execution: 'cpu', coremlError });
    }
    expect(coreml.attempts()).toBe(1);
    expect(coreml.sessions[0].release).toHaveBeenCalledTimes(1);
  });

  it('falls back to the CPU for a frame CoreML fails to run', async () => {
    const coreml = fakeCoreMl();
    const engine = await load();
    const image = await screen(640, 320);
    await engine.observe(image);
    coreml.sessions[0].run.mockRejectedValueOnce(new Error('prediction failed'));
    expect(await engine.observe(image)).toMatchObject({ execution: 'cpu', coremlError: 'prediction failed' });
    expect((await engine.observe(image)).execution).toBe('coreml');
  });

  it.each<[string, (outputs: Record<string, ort.Tensor>) => void, RegExp]>([
    ['NaN', ({ hm }) => (values(hm)[7] = NaN), /NaN or infinite/],
    ['infinity', ({ wh }) => (values(wh)[7] = -Infinity), /NaN or infinite/],
    ['another shape', (outputs) => (outputs.hm = outputs.elem_state), /"hm" has shape/],
  ])('falls back to the CPU for a later frame that comes back with %s', async (_, distort, message) => {
    fakeCoreMl({ distort: (outputs, run) => run === 1 && distort(outputs) });
    const engine = await load();
    const image = await screen(640, 320);
    expect((await engine.observe(image)).execution).toBe('coreml');
    const expected = await (await load({ execution: 'cpu' })).observe(image);
    const observation = await engine.observe(image);
    expect(observation).toMatchObject({ execution: 'cpu', coremlError: expect.stringMatching(message) });
    expect(observation.screenStateScores).toEqual(expected.screenStateScores);
    expect((await engine.observe(image)).execution).toBe('coreml');
  });

  it('removes the profile of a session that is still compiling when the process exits', async () => {
    let finishCreate = () => {};
    const blocked = new Promise<void>((resolve) => (finishCreate = resolve));
    const before = process.listeners('exit');
    const coreml = fakeCoreMl({ beforeCreate: () => blocked });
    const engine = await load();
    const frame = engine.observe(await screen(640, 320));
    await vi.waitFor(() => expect(coreml.attempts()).toBe(1));

    const { profileFilePrefix } = vi.mocked(ort.InferenceSession.create).mock.lastCall![1] as {
      profileFilePrefix: string;
    };
    const profileDir = path.dirname(profileFilePrefix);
    expect(existsSync(profileDir)).toBe(true);
    for (const listener of process.listeners('exit')) if (!before.includes(listener)) listener(0);
    expect(existsSync(profileDir)).toBe(false);

    finishCreate();
    // The profile is gone, so this frame falls back; nothing may be left behind.
    await frame;
    await engine.close();
    expect(process.listeners('exit')).toEqual(before);
  });

  it('lets a frame that is still compiling finish before close releases everything', async () => {
    let finishCreate = () => {};
    const blocked = new Promise<void>((resolve) => (finishCreate = resolve));
    const coreml = fakeCoreMl({ beforeCreate: () => blocked });
    const engine = await load();
    const frame = engine.observe(await screen(640, 320));
    await vi.waitFor(() => expect(coreml.attempts()).toBe(1));

    const closed = Promise.all([engine.close(), engine.close()]);
    await expect(engine.observe(await screen(640, 320))).rejects.toThrow('Lens "tiny" is closed');
    finishCreate();
    expect((await frame).execution).toBe('coreml');
    await closed;
    expect(coreml.sessions).toHaveLength(1);
    expect(coreml.sessions[0].release).toHaveBeenCalledTimes(1);
  });

  it('runs sub-lenses the same way and releases one that loads during close', async () => {
    await writeLens('sub', { ...TINY_LENS_MANIFEST, name: 'sub' });
    await writeLens('main', {
      ...TINY_LENS_MANIFEST,
      subLenses: [{ triggerScreenState: 'reddish', lensDir: '../sub' }],
    });
    const coreml = fakeCoreMl();
    const engine = await load();
    const frame = engine.observe(await screen(640, 320));
    await engine.close();
    const observation = await frame;
    expect(observation.execution).toBe('coreml');
    expect(observation.subLensResult).toMatchObject({ lens: { name: 'sub' }, execution: 'coreml' });
    expect(coreml.sessions).toHaveLength(2);
    for (const session of coreml.sessions) expect(session.release).toHaveBeenCalledTimes(1);
  });

  it('releases open sessions when the process exits', async () => {
    const before = process.listeners('exit');
    const coreml = fakeCoreMl();
    const engine = await load();
    await engine.observe(await screen(640, 320));
    const added = process.listeners('exit').filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    coreml.sessions[0].release.mockResolvedValue(undefined);
    added[0](0);
    expect(coreml.sessions[0].release).toHaveBeenCalledTimes(1);
    coreml.sessions[0].release.mockRestore();
    await engine.close();
    expect(process.listeners('exit')).toEqual(before);
  });

  it('leaves a custom createSession in charge', async () => {
    const coreml = fakeCoreMl();
    const session = await create(TINY_LENS_ONNX, CPU);
    const createSession = vi.fn(async (_modelPath: string, _threads: number): Promise<LensSession> => session);
    const engine = await load({ createSession, threads: 3 });
    expect(await engine.observe(await screen(640, 320))).not.toHaveProperty('execution');
    expect(createSession.mock.calls).toEqual([[path.join(root, 'main', 'model.onnx'), 3]]);
    expect(coreml.attempts()).toBe(0);
  });

  it('really runs on CoreML on Apple Silicon and on the CPU elsewhere', async () => {
    const image = await sharp(await screen(640, 320))
      .composite([{ input: { create: { width: 4, height: 4, channels: 3, background: '#f00' } }, left: 200, top: 100 }])
      .png()
      .toBuffer();
    const observation = await (await load()).observe(image);
    const isAppleSilicon = process.platform === 'darwin' && process.arch === 'arm64';
    expect(observation.execution).toBe(isAppleSilicon ? 'coreml' : 'cpu');
    expect(observation.coremlError === undefined).toBe(isAppleSilicon);
    const expected = await (await load({ execution: 'cpu' })).observe(image);
    expect(expected.elements.length).toBeGreaterThan(0);
    expect(observation.elements.map((el) => [el.role, el.states, el.bbox.map(Math.round)])).toEqual(
      expected.elements.map((el) => [el.role, el.states, el.bbox.map(Math.round)]),
    );
  });
});
