import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  UiLensEngine,
  formatCompactSummary,
  parseManifest,
  type ScreenObservation,
} from '@uilens/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUiLensServer, type UiLensServerOptions } from '../server.js';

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
  return { client, call, engine, loadEngine };
}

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
      lensDir: { type: 'string' },
    });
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
      const result = await call('observe_screen', { imagePath: 'a.png' });
      expect(load).toHaveBeenCalledWith('/lenses/main', { execution: 'coreml' });
      expect(result._meta).toMatchObject({
        'uilens/execution': 'coreml',
        'uilens/subLensExecution': 'cpu',
        'uilens/subLensCoremlError': coremlError,
      });
    } finally {
      load.mockRestore();
    }
  });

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

  it('lists the default lens manifest', async () => {
    const { call } = await connect();
    const { name, version, roles, screenStates, subLenses } = manifest;
    expect(JSON.parse((await call('list_lenses')).text)).toEqual({
      lenses: [{ name, version, roles, screenStates, subLenses }],
    });
  });

  it('releases loaded lenses when the connection closes', async () => {
    const { client, call, engine } = await connect();
    await call('list_lenses');
    await client.close();
    await vi.waitFor(() => expect(engine.close).toHaveBeenCalledTimes(1));
  });
});
