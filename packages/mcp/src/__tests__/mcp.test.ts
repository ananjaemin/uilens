import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import {
  UiLensEngine,
  formatCompactSummary,
  parseManifest,
  type LensSession,
  type ScreenObservation,
} from '@uilens/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUiLensServer, type UiLensServerOptions } from '../server.js';

const fsHooks = vi.hoisted(() => {
  type Hook = (file: string) => void | Promise<void>;
  return { stat: undefined as Hook | undefined, readFile: undefined as Hook | undefined };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async stat(file: string) {
      if (fsHooks.stat) await fsHooks.stat(file);
      return fs.stat(file);
    },
    async readFile(file: string, encoding?: BufferEncoding) {
      if (fsHooks.readFile) await fsHooks.readFile(file);
      return fs.readFile(file, encoding);
    },
  };
});

const manifest = parseManifest({
  schemaVersion: 1,
  name: 'pulseboard-webapp',
  version: '0.1.0',
  roles: ['button', 'link'],
  elemStates: ['disabled'],
  screenStates: ['embedded_canvas'],
  subLenses: [{ triggerScreenState: 'embedded_canvas', lensDir: '../canvas-nodetrail' }],
});

const observation: ScreenObservation = {
  lens: { name: manifest.name, version: manifest.version },
  image: { width: 1280, height: 720 },
  ortLatencyMs: 20,
  totalLatencyMs: 28.4,
  activeScreenStates: [],
  screenStateScores: {},
  elements: [
    { id: 'e1', role: 'button', states: [], bbox: [10, 20, 30, 40], center: [20, 30], score: 0.9 },
  ],
  occludedElements: [],
  suppressedOccluded: 0,
  needsFallback: false,
  fallbackReasons: [],
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  fsHooks.stat = fsHooks.readFile = undefined;
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function connect(options: UiLensServerOptions = { lensDir: '/lenses/main' }) {
  const engine = {
    manifest,
    observe: vi.fn(async () => observation),
    close: vi.fn(async () => {}),
  };
  const loadEngine = vi.fn(async () => engine);
  const server = createUiLensServer({ loadEngine, ...options });
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const [block] = result.content;
    return { ...result, text: block.type === 'text' ? block.text : '' };
  };
  return { client, server, call, engine, loadEngine };
}

// Two 2×2 RGB PNGs.
const redPng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==';
const bluePng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNgYPgPRmAKABf2A/38FIMyAAAAAElFTkSuQmCC';

describe('uilens MCP server', () => {
  it('registers both tools with their input schemas', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['observe_screen', 'list_lenses']);
    expect(tools[0].inputSchema.properties).toMatchObject({
      imagePath: { type: 'string' },
      imageBase64: { type: 'string' },
      format: { enum: ['compact', 'json'] },
      boxes: { type: 'boolean' },
      threshold: { type: 'number', minimum: 0, maximum: 1 },
      roi: { type: 'array', minItems: 4, maxItems: 4 },
      subLensRoi: { type: 'array', minItems: 4, maxItems: 4 },
      lensDir: { type: 'string' },
    });
    const properties = tools[0].inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(properties).not.toHaveProperty('roiMinSize');
    expect(properties).not.toHaveProperty('subLensRoiMinSize');
    // JSON Schema 2020-12 rejects tuple-style array `items`.
    for (const prop of Object.values(properties)) {
      expect(Array.isArray(prop.items)).toBe(false);
    }
  });

  it('reports the package version', async () => {
    const { client } = await connect();
    const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(client.getServerVersion()).toMatchObject({ name: 'uilens', version: pkg.version });
  });

  it('publishes a schema that lets clients catch unknown keys too', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const validate = new AjvJsonSchemaValidator().getValidator(tools[0].inputSchema as never);
    const target = { role: 'button', minScore: 0.9 };
    expect(validate({ imagePath: 'a.png', roi: [0, 0, 9, 9], target }).valid).toBe(true);
    expect(validate({ imagePath: 'a.png', treshold: 0.4 }).valid).toBe(false);
    expect(validate({ imagePath: 'a.png', target: { role: 'x', minscore: 1 } }).valid).toBe(false);
  });

  it('returns the compact summary (boxes omitted by default), with latency and savings in _meta', async () => {
    const { call, engine } = await connect();
    const result = await call('observe_screen', { imagePath: '/tmp/a.png', threshold: 0.4 });
    expect(result.text).toBe(formatCompactSummary(observation, { boxes: false }));
    const withBoxes = await call('observe_screen', { imagePath: '/tmp/a.png', boxes: true });
    expect(withBoxes.text).toBe(formatCompactSummary(observation, { boxes: true }));
    expect(engine.observe).toHaveBeenCalledWith('/tmp/a.png', { threshold: 0.4 });
    const tokens = Math.ceil(result.text.length / 4);
    expect(result._meta).toMatchObject({
      'uilens/ortLatencyMs': 20,
      'uilens/totalLatencyMs': 28.4,
      'uilens/estimatedTokens': tokens,
      'uilens/estimatedTokensSaved': 1500 - tokens,
    });
  });

  it('returns JSON on request and decodes base64 with a data URL prefix', async () => {
    const { call, engine } = await connect();
    const imageBase64 = `data:image/png;base64,${Buffer.from('pixels').toString('base64')}`;
    const result = await call('observe_screen', { imageBase64, format: 'json' });
    expect(JSON.parse(result.text)).toMatchObject({ elements: [{ role: 'button' }] });
    expect(engine.observe).toHaveBeenCalledWith(Buffer.from('pixels'), { threshold: undefined });
  });

  it.each([
    ['no image', {}, /exactly one/],
    ['two images', { imagePath: 'a.png', imageBase64: 'AAAA' }, /exactly one/],
    ['an unknown format', { imagePath: 'a.png', format: 'xml' }, /format/],
    ['an out-of-range threshold', { imagePath: 'a.png', threshold: 2 }, /threshold/],
    ['an unknown key', { imagePath: 'a.png', requiredRole: ['button'] }, /requiredRole/],
    ['an unknown target key', { imagePath: 'a.png', target: { role: 'button', minscore: 0.9 } }, /minscore/],
  ])('rejects %s', async (_, args, message) => {
    const { call, engine } = await connect();
    const result = await call('observe_screen', args);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
    expect(engine.observe).not.toHaveBeenCalled();
  });

  it('loads each lens once and supports a per-call lensDir', async () => {
    const { call, loadEngine } = await connect();
    await call('observe_screen', { imagePath: 'a.png' });
    await call('observe_screen', { imagePath: 'b.png' });
    await call('observe_screen', { imagePath: 'c.png', lensDir: '/lenses/other' });
    expect(loadEngine.mock.calls).toEqual([['/lenses/main'], ['/lenses/other']]);
  });

  it('passes the execution option to the lens and reports what ran in _meta', async () => {
    const coremlError = 'no available backend found';
    const load = vi.spyOn(UiLensEngine, 'load').mockResolvedValue({
      manifest,
      observe: async () => ({
        ...observation,
        execution: 'coreml',
        subLensResult: { ...observation, execution: 'cpu', coremlError },
      }),
      close: async () => {},
    } as unknown as UiLensEngine);
    try {
      const { call } = await connect({ lensDir: '/lenses/main', execution: 'coreml', loadEngine: undefined });
      const result = await call('observe_screen', { imageBase64: redPng });
      expect(load).toHaveBeenCalledWith('/lenses/main', expect.objectContaining({ execution: 'coreml' }));
      expect(result._meta).toMatchObject({
        'uilens/execution': 'coreml',
        'uilens/subLensExecution': 'cpu',
        'uilens/subLensCoremlError': coremlError,
      });
    } finally {
      load.mockRestore();
    }
  });

  it('passes the target checks to the lens only when they are set', async () => {
    const { call, engine } = await connect();
    const checks = {
      requiredRoles: ['button'],
      requiredStates: ['disabled'],
      uniqueRoles: ['link'],
      minTargetScore: 0.6,
      fallbackThreshold: 0.3,
    };
    await call('observe_screen', { imagePath: 'a.png', ...checks, target: { role: 'button' } });
    await call('observe_screen', { imagePath: 'a.png', uniqueRoles: ['link'] });
    await call('observe_screen', { imagePath: 'a.png' });
    expect(engine.observe.mock.calls.map((args: unknown[]) => args[1])).toStrictEqual([
      { threshold: undefined, ...checks },
      { threshold: undefined, uniqueRoles: ['link'] },
      { threshold: undefined },
    ]);
    const invalid = await call('observe_screen', { imagePath: 'a.png', requiredRoles: [''] });
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toMatch(/requiredRoles/);
  });

  it('adds the selected target, or the reason for refusing, to the result', async () => {
    const { call } = await connect();
    const summary = formatCompactSummary(observation, { boxes: false });
    const found = await call('observe_screen', { imagePath: 'a.png', target: { role: 'button' } });
    expect(found.text).toBe(`${summary}\ntarget: e1 button @(20,30) 0.90`);
    expect(found._meta).toMatchObject({
      'uilens/targetConfident': true,
      'uilens/targetReason': null,
    });

    const missing = await call('observe_screen', {
      imagePath: 'a.png',
      target: { role: 'button', minScore: 0.95 },
    });
    expect(missing.text).toBe(`${summary}\ntarget: none (missing_role:button)`);
    expect(missing._meta).toMatchObject({
      'uilens/targetConfident': false,
      'uilens/targetReason': 'missing_role:button',
    });

    const json = { imagePath: 'a.png', format: 'json' };
    const selected = await call('observe_screen', { ...json, target: { role: 'button' } });
    expect(JSON.parse(selected.text)).toMatchObject({
      elements: [{ id: 'e1' }],
      targetSelection: { element: { id: 'e1' }, confident: true, reason: null },
    });
    const plain = await call('observe_screen', json);
    expect(JSON.parse(plain.text)).not.toHaveProperty('targetSelection');
    expect(plain._meta).not.toHaveProperty('uilens/targetConfident');
  });

  it('selects from the sub-lens on request and never falls back to the main lens', async () => {
    const { call, engine } = await connect();
    const target = { role: 'node_1', source: 'sub_lens' };
    const node = { ...observation.elements[0], role: 'node_1', center: [7, 8] as [number, number] };
    engine.observe.mockResolvedValueOnce({
      ...observation,
      subLensResult: { ...observation, elements: [node, { ...node, id: 'e2', score: 0.8 }] },
    });
    const best = await call('observe_screen', {
      imagePath: 'a.png',
      target: { ...target, allowMultiple: true },
    });
    expect(best.text).toMatch(/\ntarget: e1 node_1 @\(7,8\) 0\.90$/);
    engine.observe.mockResolvedValueOnce({
      ...observation,
      subLensResult: { ...observation, elements: [node] },
    });
    const absent = await call('observe_screen', {
      imagePath: 'a.png',
      target: { ...target, role: 'button' },
    });
    expect(absent.text).toMatch(/\ntarget: none \(missing_role:button\)$/);
    engine.observe.mockResolvedValueOnce({
      ...observation,
      elements: [
        { ...observation.elements[0], id: 'e1', role: 'button', score: 0.9 },
        { ...observation.elements[0], id: 'e2', role: 'button', score: 0.42 },
      ],
    });
    const rivalRefused = await call('observe_screen', {
      imagePath: 'a.png',
      target: { role: 'button', rejectAmbiguousRivals: true },
    });
    expect(rivalRefused.text).toMatch(/\ntarget: none \(ambiguous_role:button\)$/);
  });

  describe('with role checks and a sub-lens target', () => {
    const args = {
      imagePath: 'a.png',
      format: 'json',
      requiredRoles: ['node'],
      target: { role: 'node', source: 'sub_lens' },
    };
    const missing = { needsFallback: true, fallbackReasons: ['missing_role:node'] };
    const node = { ...observation.elements[0], role: 'node', score: 0.98 };

    async function observeWith(result: Partial<ScreenObservation>, extra = {}) {
      const { call, engine } = await connect();
      engine.observe.mockResolvedValueOnce({ ...observation, ...result });
      return JSON.parse((await call('observe_screen', { ...args, ...extra })).text);
    }

    it('does not blame the main lens for a role that only the sub-lens knows', async () => {
      const subLensResult = { ...observation, elements: [node] };
      expect(await observeWith({ ...missing, subLensResult })).toMatchObject({
        needsFallback: false,
        fallbackReasons: [],
        subLensResult: { needsFallback: false },
        targetSelection: { confident: true, element: { role: 'node', score: 0.98 } },
      });
    });

    it('drops every kind of check from the main lens', async () => {
      const checks = { requiredStates: ['done'], uniqueRoles: ['node', 'edge'] };
      const fallbackReasons = [
        'missing_role:node',
        'missing_state:done',
        'ambiguous_role:node',
        'truncated_role:edge',
      ];
      const subLensResult = { ...observation, elements: [node] };
      const result = await observeWith({ needsFallback: true, fallbackReasons, subLensResult }, checks);
      expect(result).toMatchObject({ needsFallback: false, fallbackReasons: [] });
    });

    it('keeps other reasons of the main lens and the checks of the sub-lens', async () => {
      const result = await observeWith({
        needsFallback: true,
        fallbackReasons: ['low_mean_confidence', 'missing_role:node'],
        subLensResult: { ...observation, ...missing },
      });
      expect(result).toMatchObject({
        needsFallback: true,
        fallbackReasons: ['low_mean_confidence'],
        subLensResult: missing,
        targetSelection: { confident: false, reason: 'missing_role:node' },
      });
    });

    it.each([
      ['was not triggered', {}, 'sub_lens_not_triggered'],
      ['failed', { subLensError: 'no such file' }, 'sub_lens_error'],
    ])('needs a fallback when the sub-lens %s', async (_, result, reason) => {
      expect(await observeWith({ ...missing, ...result })).toMatchObject({
        needsFallback: true,
        fallbackReasons: [reason],
        targetSelection: { element: null, confident: false, reason },
      });
      // Without checks only the target is refused.
      expect(await observeWith(result, { requiredRoles: undefined })).toMatchObject({
        needsFallback: false,
        targetSelection: { reason },
      });
    });

    it('still checks the main lens for a main target', async () => {
      const subLensResult = { ...observation, elements: [node] };
      const target = { role: 'node' };
      expect(await observeWith({ ...missing, subLensResult }, { target })).toMatchObject(missing);
    });
  });

  describe('with lens files on disk', () => {
    let lensDir: string;
    beforeEach(async () => {
      lensDir = await mkdtemp(path.join(tmpdir(), 'uilens-mcp-'));
      await writeFile(path.join(lensDir, 'model.onnx'), 'first');
      await writeFile(path.join(lensDir, 'lens.json'), '{}');
    });
    afterEach(() => rm(lensDir, { recursive: true, force: true }));

    /** Like a real engine, it refuses to observe once it is closed. */
    function fakeEngine(version: string) {
      const close = vi.fn(async () => {});
      const observe = async () => {
        if (close.mock.calls.length > 0) throw new Error('closed');
        return { ...observation, lens: { name: 'lens', version } };
      };
      return { manifest: { ...manifest, version }, observe, close };
    }

    it.each([
      ['model.onnx', 'second model'],
      ['lens.json', '{ "version": 2 }'],
    ])('reloads once after %s changed and closes the old lens', async (file, content) => {
      const engines = [fakeEngine('1'), fakeEngine('2')];
      const loadEngine = vi.fn(async () => engines[loadEngine.mock.calls.length - 1]);
      const { call } = await connect({ lensDir, loadEngine });
      const observe = async () => (await call('observe_screen', { imagePath: 'a.png' })).text;
      expect(await observe()).toContain('lens: lens@1');
      expect(await observe()).toContain('lens: lens@1');
      expect(loadEngine).toHaveBeenCalledTimes(1);

      await writeFile(path.join(lensDir, file), content);
      for (const text of await Promise.all([observe(), observe(), observe()])) {
        expect(text).toContain('lens: lens@2');
      }
      expect(loadEngine).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(engines[0].close).toHaveBeenCalledTimes(1));
      expect(engines[1].close).not.toHaveBeenCalled();
      expect(JSON.parse((await call('list_lenses')).text).lenses).toMatchObject([{ version: '2' }]);
    });

    it.each([false, true])('preserves a newer lens when an earlier load finishes (failed=%s)', async (fail) => {
      const engines = [fakeEngine('1'), fakeEngine('2')];
      let loaded = () => {};
      const loading = new Promise<void>((resolve) => (loaded = resolve));
      const loadEngine = vi.fn(async () => {
        const engine = engines[loadEngine.mock.calls.length - 1];
        if (engine === engines[0]) {
          await loading;
          if (fail) throw new Error('initial load failed');
        }
        return engine;
      });
      const { call } = await connect({ lensDir, loadEngine });
      const waiting = call('observe_screen', { imagePath: 'a.png' });
      await vi.waitFor(() => expect(loadEngine).toHaveBeenCalledTimes(1));
      await writeFile(path.join(lensDir, 'model.onnx'), 'second model');
      const later = call('observe_screen', { imagePath: 'a.png' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(loadEngine).toHaveBeenCalledTimes(1); // One load at a time.
      loaded();
      expect((await waiting).text).toContain(fail ? 'initial load failed' : 'lens@1');
      expect((await later).text).toContain('lens@2');
      if (!fail) await vi.waitFor(() => expect(engines[0].close).toHaveBeenCalledTimes(1));
      expect((await call('observe_screen', { imagePath: 'a.png' })).text).toContain('lens@2');
      expect(loadEngine).toHaveBeenCalledTimes(2);
    });

    it('keeps the loaded lens when its files are gone', async () => {
      const { call, engine, loadEngine } = await connect({ lensDir });
      await call('observe_screen', { imagePath: 'a.png' });
      await rm(path.join(lensDir, 'model.onnx'));
      expect((await call('observe_screen', { imagePath: 'a.png' })).isError).toBeFalsy();
      expect(loadEngine).toHaveBeenCalledTimes(1);
      expect(engine.close).not.toHaveBeenCalled();
    });

    it('keeps the previous lens open if a reload fails and retries cleanly', async () => {
      const first = fakeEngine('1');
      const second = fakeEngine('2');
      const loadEngine = vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new Error('half-written export'))
        .mockResolvedValueOnce(second);
      const { call } = await connect({ lensDir, loadEngine });
      expect((await call('observe_screen', { imagePath: 'a.png' })).text).toContain('lens@1');
      await writeFile(path.join(lensDir, 'model.onnx'), 'broken');
      expect((await call('observe_screen', { imagePath: 'a.png' })).isError).toBe(true);
      expect(first.close).not.toHaveBeenCalled();
      expect((await call('observe_screen', { imagePath: 'a.png' })).text).toContain('lens@2');
      await vi.waitFor(() => expect(first.close).toHaveBeenCalledTimes(1));
      expect(loadEngine).toHaveBeenCalledTimes(3);
    });

    it('checks four sub-lenses in parallel and shares checks across both tools', async () => {
      const subLenses = Array.from({ length: 4 }, (_, index) => ({ lensDir: `sub-${index}` }));
      await writeFile(path.join(lensDir, 'lens.json'), JSON.stringify({ subLenses }));
      await Promise.all(subLenses.map(async (rule) => {
        const subDir = path.join(lensDir, rule.lensDir);
        await mkdir(subDir);
        await Promise.all(['model.onnx', 'lens.json'].map((file) => writeFile(path.join(subDir, file), 'first')));
      }));
      const stats: string[] = [];
      let reading = 0;
      let parallelSubStats = 0;
      let manifestReads = 0;
      fsHooks.stat = async (file) => {
        stats.push(file);
        const sub = path.dirname(file) !== lensDir;
        if (sub) parallelSubStats = Math.max(parallelSubStats, ++reading);
        await delay(5);
        if (sub) reading--;
      };
      fsHooks.readFile = async () => {
        manifestReads++;
        await delay(5);
      };
      let version = 0;
      const loadEngine = vi.fn(async (dir: string) => fakeEngine(dir === lensDir ? String(++version) : 'probe'));
      const { call } = await connect({ lensDir, loadEngine });
      await call('list_lenses');
      expect(manifestReads).toBe(1);
      expect(parallelSubStats).toBe(8);

      stats.length = 0;
      const results = await Promise.all([
        ...Array.from({ length: 10 }, () => call('observe_screen', { imagePath: 'a.png' })),
        ...Array.from({ length: 4 }, () => call('list_lenses')),
      ]);
      expect(results.every((result) => !result.isError)).toBe(true);
      expect(stats).toHaveLength(10);
      expect(new Set(stats).size).toBe(10);
      expect(manifestReads).toBe(1);
      expect(loadEngine).toHaveBeenCalledTimes(1);

      await writeFile(path.join(lensDir, 'sub-3', 'lens.json'), '{"changed":true}');
      expect((await call('observe_screen', { imagePath: 'a.png' })).text).toContain('lens@2');
      expect(manifestReads).toBe(1);
      // Only the changed sub-lens is probed before the swap.
      expect(loadEngine.mock.calls).toEqual([[lensDir], [path.join(lensDir, 'sub-3')], [lensDir]]);

      stats.length = 0;
      await writeFile(path.join(lensDir, 'lens.json'), '{}');
      await call('list_lenses');
      expect(stats).toHaveLength(2);
      expect(manifestReads).toBe(2);
    });

    it.each(['model.onnx', 'lens.json'])('shares one failed %s reload across both tools and recovers', async (file) => {
      const first = fakeEngine('1');
      const second = fakeEngine('2');
      const model = path.join(lensDir, 'model.onnx');
      const lens = path.join(lensDir, 'lens.json');
      const loadEngine = vi.fn(async () => {
        await delay(10);
        const version = await readFile(model, 'utf8');
        const { fixed } = JSON.parse(await readFile(lens, 'utf8'));
        if (version === 'broken') throw new Error('half-written model');
        return fixed || version === 'fixed model' ? second : first;
      });
      const { call } = await connect({ lensDir, loadEngine });
      const observe = () => call('observe_screen', { imagePath: 'a.png' });
      const list = () => call('list_lenses');
      const callAll = () => Promise.all([
        ...Array.from({ length: 10 }, observe),
        ...Array.from({ length: 4 }, list),
      ]);
      const burst = async (version: string) => {
        const results = await callAll();
        expect(results.every((result) => !result.isError)).toBe(true);
        for (const result of results.slice(0, 10)) expect(result.text).toContain(`lens@${version}`);
        for (const result of results.slice(10)) {
          expect(JSON.parse(result.text).lenses).toMatchObject([{ version }]);
        }
      };
      expect((await observe()).text).toContain('lens@1');
      await writeFile(path.join(lensDir, file), file === 'lens.json' ? '{broken' : 'broken');
      // Every waiting call learns that the lens is outdated, but the reload runs once.
      for (const { isError, text } of await callAll()) {
        expect(isError).toBe(true);
        expect(text).toMatch(file === 'lens.json' ? /JSON/ : /half-written model/);
      }
      expect(loadEngine).toHaveBeenCalledTimes(2);
      expect(first.close).not.toHaveBeenCalled();
      await writeFile(path.join(lensDir, file), file === 'lens.json' ? '{"fixed":true}' : 'fixed model');
      await burst('2');
      await vi.waitFor(() => expect(first.close).toHaveBeenCalledTimes(1));
      expect(loadEngine).toHaveBeenCalledTimes(3);
    });

    it('releases both engines when the connection closes mid-reload', async () => {
      const first = fakeEngine('1');
      const second = fakeEngine('2');
      let finish = () => {};
      const pending = new Promise<void>((resolve) => (finish = resolve));
      const loadEngine = vi.fn().mockResolvedValueOnce(first).mockImplementationOnce(async () => {
        await pending;
        return second;
      });
      const { call, server } = await connect({ lensDir, loadEngine });
      await call('list_lenses');
      await writeFile(path.join(lensDir, 'model.onnx'), 'new model');
      const burst = Promise.allSettled([
        call('observe_screen', { imagePath: 'a.png' }),
        call('list_lenses'),
      ]);
      try {
        await vi.waitFor(() => expect(loadEngine).toHaveBeenCalledTimes(2));
        await server.close();
        for (const result of await burst) expect(result.status).toBe('rejected');
        await vi.waitFor(() => expect(first.close).toHaveBeenCalledTimes(1));
      } finally {
        finish();
      }
      await vi.waitFor(() => expect(second.close).toHaveBeenCalledTimes(1));
      expect(first.close).toHaveBeenCalledTimes(1);
    });

    it('skips exact and alternating frames, preserving data and metadata', async () => {
      await writeFile(path.join(lensDir, 'lens.json'), JSON.stringify({ ...manifest, maxSide: 32, subLenses: [] }));
      const realLoad = UiLensEngine.load.bind(UiLensEngine);
      const run = vi.fn<LensSession['run']>(async ({ image }) => {
        const tensor = (dims: number[], value: number) => ({
          data: new Float32Array(dims.reduce((a, b) => a * b)).fill(value),
          dims,
        });
        const isRed = (image.data[0] as number) > 0;
        return {
          hm: tensor([1, 2, 8, 8], 0.1),
          wh: tensor([1, 2, 8, 8], 0),
          reg: tensor([1, 2, 8, 8], 0),
          elem_state: tensor([1, 1, 8, 8], 0),
          screen_state: tensor([1, 1], isRed ? 0.9 : 0.1),
        };
      });
      vi.spyOn(UiLensEngine, 'load').mockImplementation((dir, options) => realLoad(dir, {
        execution: options?.execution,
        get skipIdentical() { return options?.skipIdentical; },
        createSession: async () => ({ run, release: async () => {} }),
      }));
      const cached = await connect({ lensDir, loadEngine: undefined });
      const uncached = await connect({ lensDir, skipIdentical: false, loadEngine: undefined });
      const args = { format: 'json', requiredRoles: ['button'], target: { role: 'button' } };
      const observe = (imageBase64: string, client = cached) => client.call('observe_screen', { ...args, imageBase64 });
      const payload = (result: Awaited<ReturnType<typeof observe>>) => {
        expect(result.isError).toBeFalsy();
        const { ortLatencyMs, totalLatencyMs, frameSkipped, ...data } = JSON.parse(result.text);
        expect(result._meta?.['uilens/estimatedTokens']).toBe(Math.ceil(result.text.length / 4));
        expect(result._meta?.['uilens/estimatedTokensSaved']).toBe(1500 - Math.ceil(result.text.length / 4));
        const {
          'uilens/ortLatencyMs': ort,
          'uilens/totalLatencyMs': total,
          'uilens/estimatedTokens': tokens,
          'uilens/estimatedTokensSaved': savings,
          ...meta
        } = result._meta ?? {};
        return { data, meta, frameSkipped };
      };
      const baseline = await Promise.all([observe(redPng, uncached), observe(bluePng, uncached)]);
      expect(payload(baseline[0]).data).not.toEqual(payload(baseline[1]).data);
      for (const [index, skipped] of [[0, false], [0, true], [1, false], [0, true], [1, true]] as const) {
        const result = await observe(index === 0 ? redPng : bluePng);
        const { frameSkipped, ...actual } = payload(result);
        const { frameSkipped: baselineSkip, ...expected } = payload(baseline[index]);
        expect(baselineSkip).toBeUndefined();
        expect(actual).toEqual(expected);
        expect(frameSkipped).toBe(skipped ? true : undefined);
        if (frameSkipped) expect(result._meta?.['uilens/ortLatencyMs']).toBe(0);
      }
      expect(run).toHaveBeenCalledTimes(4);
      await observe(redPng, uncached);
      expect(run).toHaveBeenCalledTimes(5);

      const imagePath = path.join(lensDir, 'frame.png');
      const redBytes = Buffer.from(redPng, 'base64');
      await writeFile(imagePath, redBytes);
      expect(payload(await cached.call('observe_screen', { ...args, imagePath })).frameSkipped).toBe(true);
      const bigFrame = Buffer.alloc(9 * 1024 * 1024);
      redBytes.copy(bigFrame);
      await writeFile(imagePath, bigFrame);
      const bigBase64 = bigFrame.toString('base64');
      const huge = await Promise.all([
        observe(bigBase64),
        cached.call('observe_screen', { ...args, imagePath }),
        observe(redPng),
      ]);
      expect(huge.map((result) => payload(result).frameSkipped)).toEqual([undefined, undefined, true]);
      expect(payload(await observe(bigBase64)).frameSkipped).toBeUndefined();
      expect(payload(await cached.call('observe_screen', { ...args, imagePath })).frameSkipped).toBeUndefined();
      expect(run).toHaveBeenCalledTimes(9);

      await writeFile(imagePath, Buffer.from(bluePng, 'base64'));
      const changed = payload(await cached.call('observe_screen', { ...args, imagePath }));
      expect(changed.frameSkipped).toBe(true);
      expect(changed.data).toEqual(payload(baseline[1]).data);

      // The target is not part of the cache key, so scoping the checks must not change the cached result.
      const subLensTarget = { ...args, imagePath, target: { role: 'button', source: 'sub_lens' } };
      const scoped = payload(await cached.call('observe_screen', subLensTarget));
      expect(scoped.frameSkipped).toBe(true);
      expect(scoped.data.fallbackReasons).toContain('sub_lens_not_triggered');
      expect(scoped.data.fallbackReasons).not.toContain('missing_role:button');
      expect(payload(await cached.call('observe_screen', { ...args, imagePath })).data).toEqual(changed.data);
      expect(changed.data.fallbackReasons).toContain('missing_role:button');

      const differentOptions = await cached.call('observe_screen', { ...args, imagePath, threshold: 0.9 });
      expect(payload(differentOptions).frameSkipped).toBeUndefined();
    });

    /** Writes a file with a fixed time, so that writing it again restores the same signature. */
    async function writeAt(file: string, content: string, seconds: number) {
      await writeFile(file, content);
      await utimes(file, seconds, seconds);
    }

    it('survives overlapping reloads that all fail', async () => {
      const model = path.join(lensDir, 'model.onnx');
      await writeAt(model, 'A', 1000);
      const healthy = fakeEngine('A');
      const failures: ((error: Error) => void)[] = [];
      const loadEngine = vi
        .fn()
        .mockResolvedValueOnce(healthy)
        .mockImplementation(() => new Promise((_, reject) => failures.push(reject)));
      const { client, call } = await connect({ lensDir, loadEngine });
      const observe = () => call('observe_screen', { imagePath: 'a.png' });
      expect((await observe()).text).toContain('lens@A');

      await writeAt(model, 'B', 2000);
      const b = observe();
      await vi.waitFor(() => expect(failures).toHaveLength(1));
      await writeAt(model, 'C', 3000);
      const c = observe();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(failures).toHaveLength(1);
      failures[0](new Error('B is broken'));
      expect(await b).toMatchObject({ isError: true, text: 'B is broken' });
      await vi.waitFor(() => expect(failures).toHaveLength(2));
      failures[1](new Error('C is broken'));
      expect(await c).toMatchObject({ isError: true, text: 'C is broken' });

      await writeAt(model, 'A', 1000);
      expect((await observe()).text).toContain('lens@A');
      expect(loadEngine).toHaveBeenCalledTimes(3);
      expect(healthy.close).not.toHaveBeenCalled();
      await client.close();
      await vi.waitFor(() => expect(healthy.close).toHaveBeenCalledTimes(1));
    });

    it('closes the active engine and one that finishes loading after the server closed', async () => {
      const engines = [fakeEngine('1'), fakeEngine('2')];
      let loaded = () => {};
      const loading = new Promise<void>((resolve) => (loaded = resolve));
      const loadEngine = vi.fn(async () => {
        const engine = engines[loadEngine.mock.calls.length - 1];
        if (engine === engines[1]) await loading;
        return engine;
      });
      const { client, call } = await connect({ lensDir, loadEngine });
      await call('observe_screen', { imagePath: 'a.png' });
      await writeFile(path.join(lensDir, 'model.onnx'), 'second model');
      const abandoned = call('observe_screen', { imagePath: 'a.png' }).catch(() => {});
      await vi.waitFor(() => expect(loadEngine).toHaveBeenCalledTimes(2));
      await client.close();
      await abandoned;
      await vi.waitFor(() => expect(engines[0].close).toHaveBeenCalledTimes(1));
      expect(engines[1].close).not.toHaveBeenCalled();
      loaded();
      await vi.waitFor(() => expect(engines[1].close).toHaveBeenCalledTimes(1));
    });

    describe('and a sub-lens', () => {
      let subDir: string;
      beforeEach(async () => {
        subDir = path.join(lensDir, 'canvas');
        await mkdir(subDir);
        await writeAt(path.join(subDir, 'model.onnx'), 'good', 1000);
        await writeFile(path.join(subDir, 'lens.json'), '{}');
        await writeFile(
          path.join(lensDir, 'lens.json'),
          JSON.stringify({ subLenses: [{ triggerScreenState: 'x', lensDir: 'canvas' }] }),
        );
      });

      /** Sub-lens probes fail to load, or to read a frame, depending on what the model file says. */
      async function connectWithSubLens() {
        const mains: ReturnType<typeof fakeEngine>[] = [];
        const probes: ReturnType<typeof fakeEngine>[] = [];
        const loadEngine = vi.fn(async (dir: string) => {
          const isMain = dir === lensDir;
          const engine = fakeEngine(String(mains.length + 1));
          if (!isMain) {
            const model = await readFile(path.join(dir, 'model.onnx'), 'utf8');
            if (model === 'corrupt') throw new Error('invalid protobuf');
            if (model === 'mismatch') {
              engine.observe = async () => {
                throw new Error('wrong output shape');
              };
            }
          }
          (isMain ? mains : probes).push(engine);
          return engine;
        });
        const { call } = await connect({ lensDir, loadEngine });
        const observe = () => call('observe_screen', { imagePath: 'a.png' });
        expect((await observe()).text).toContain('lens@1');
        return { observe, mains, probes };
      }

      it.each([
        ['corrupt', 'invalid protobuf'],
        ['mismatch', 'wrong output shape'],
      ])('keeps the healthy lens when the new sub-lens model is %s', async (content, message) => {
        const { observe, mains, probes } = await connectWithSubLens();
        const model = path.join(subDir, 'model.onnx');
        await writeAt(model, content, 2000);
        const failed = await observe();
        expect(failed.isError).toBe(true);
        expect(failed.text).toContain(subDir);
        expect(failed.text).toContain(message);
        expect(mains).toHaveLength(1);
        expect(mains[0].close).not.toHaveBeenCalled();

        await writeAt(model, 'good', 1000);
        expect((await observe()).text).toContain('lens@1');
        await writeAt(model, 'better', 3000);
        expect((await observe()).text).toContain('lens@2');
        await vi.waitFor(() => expect(mains[0].close).toHaveBeenCalledTimes(1));
        for (const probe of probes) expect(probe.close).toHaveBeenCalledTimes(1);
      });

      it('keeps the healthy lens while a sub-lens file is missing', async () => {
        const { observe, mains } = await connectWithSubLens();
        await rm(path.join(subDir, 'model.onnx'));
        expect(await observe()).toMatchObject({ isError: true });
        expect(mains).toHaveLength(1);
        expect(mains[0].close).not.toHaveBeenCalled();
      });

      it('does not let a sub-lens that was never installed block a reload', async () => {
        await rm(subDir, { recursive: true });
        const { observe, probes } = await connectWithSubLens();
        await writeFile(path.join(lensDir, 'model.onnx'), 'second model');
        expect((await observe()).text).toContain('lens@2');
        expect(probes).toHaveLength(0);
      });
    });
  });

  it.each([[3, ''], [7, 'data:image/png;base64,']] as const)(
    'passes through every byte of a %i MiB Base64 input',
    async (size, prefix) => {
      const { call, engine } = await connect();
      const bytes = Buffer.alloc(size * 1024 * 1024, 135);
      const result = await call('observe_screen', { imageBase64: prefix + bytes.toString('base64') });
      expect(result.isError).toBeFalsy();
      const [image] = engine.observe.mock.calls[0] as unknown as [Buffer];
      expect(image.equals(bytes)).toBe(true);
    },
  );

  it('explains how to configure a lens when none is set', async () => {
    const { call } = await connect({});
    const result = await call('observe_screen', { imagePath: 'a.png' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('UILENS_LENS_DIR');
  });

  it('retries a lens that failed to load', async () => {
    const loadEngine = vi
      .fn()
      .mockRejectedValueOnce(new Error('missing model'))
      .mockResolvedValue({ manifest, observe: async () => observation, close: async () => {} });
    const { call } = await connect({ lensDir: '/lenses/main', loadEngine });
    expect((await call('observe_screen', { imagePath: 'a.png' })).text).toContain('missing model');
    expect((await call('observe_screen', { imagePath: 'a.png' })).isError).toBeFalsy();
  });

  it('lists each lens with its path and marks the default one', async () => {
    const { call } = await connect();
    await call('observe_screen', { imagePath: 'a.png', lensDir: '/lenses/other' });
    const { name, version, roles, elemStates, screenStates, subLenses } = manifest;
    const listed = { name, version, roles, elemStates, screenStates, subLenses };
    const { lenses } = JSON.parse((await call('list_lenses')).text);
    expect(lenses).toHaveLength(2);
    expect(lenses).toContainEqual({ ...listed, path: '/lenses/main', default: true });
    expect(lenses).toContainEqual({ ...listed, path: '/lenses/other', default: false });
  });

  it('releases loaded lenses when the connection closes', async () => {
    const { client, call, engine } = await connect();
    await call('list_lenses');
    await client.close();
    await vi.waitFor(() => expect(engine.close).toHaveBeenCalledTimes(1));
  });
});

describe('uilens-mcp command line', () => {
  const { argv, exitCode } = process;
  afterEach(() => {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  async function run(...args: string[]) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.argv = ['node', 'uilens-mcp', ...args];
    process.exitCode = 0;
    vi.resetModules();
    await import('../index.js');
    return { code: process.exitCode, out: log.mock.calls.join(), err: error.mock.calls.join() };
  }

  it.each(['--help', '-h'])('prints the usage and succeeds for %s', async (flag) => {
    expect(await run(flag)).toMatchObject({
      code: 0,
      out: expect.stringContaining('Usage: uilens-mcp'),
      err: '',
    });
  });

  it('fails for an unknown flag', async () => {
    const { code, out, err } = await run('--lense', 'x');
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('--lense');
  });
});
