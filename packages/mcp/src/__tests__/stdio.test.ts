import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough, type Transform } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { parseManifest } from '@uilens/runtime';
import { describe, expect, it, vi } from 'vitest';
import { createUiLensServer } from '../server.js';
import { createLineCoalescingStream, createStdioTransport } from '../stdio.js';

const { version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

/** For tests that push megabytes through streams, which is slow while other suites run. */
const HEAVY_TEST_TIMEOUT_MS = 15_000;

const ping = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });

function writeChunks(stream: PassThrough | Transform, data: Buffer, size: number) {
  for (let offset = 0; offset < data.length; offset += size) {
    stream.write(data.subarray(offset, offset + size));
  }
}

describe('stdio line coalescing', () => {
  it('emits each complete block and forwards only the unfinished bytes at EOF', async () => {
    const input = createLineCoalescingStream();
    const blocks: string[] = [];
    input.on('data', (chunk: Buffer) => blocks.push(chunk.toString()));
    const closed = once(input, 'close');

    input.write('a');
    expect(blocks).toEqual([]);
    input.write('bc\r\n\nnext\npart');
    expect(blocks).toEqual(['abc\r\n\nnext\n']);
    input.end('ial');
    await closed;
    expect(blocks).toEqual(['abc\r\n\nnext\n', 'partial']);
  });

  it('bounds queued chunk references and copies O(N) bytes for 50,000 tiny fragments', async () => {
    const input = createLineCoalescingStream();
    const onData = vi.fn();
    input.on('data', onData);
    const chunk = Buffer.alloc(16, 0x61);
    const totalBytes = 50_000 * chunk.length;
    const copy = Buffer.prototype.copy;
    let copies = 0;
    let copied = 0;
    const spy = vi.spyOn(Buffer.prototype, 'copy').mockImplementation(function (
      this: Buffer, ...args: Parameters<typeof copy>
    ) {
      const bytes = copy.apply(this, args);
      copies++;
      copied += bytes;
      return bytes;
    });
    try {
      for (let index = 0; index < 4097; index++) input.write(chunk);
      // The first compaction has already copied every fragment into one buffer.
      expect(copies).toBe(4097);
      for (let index = 4097; index < 50_000; index++) input.write(chunk);
      expect(onData).not.toHaveBeenCalled();
      expect(copied).toBeLessThan(totalBytes * 3);
    } finally {
      spy.mockRestore();
      input.end('\n');
      await once(input, 'close');
    }
    expect(onData.mock.calls).toEqual([[Buffer.from(`${'a'.repeat(totalBytes)}\n`)]]);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('allows a custom pending-byte limit', async () => {
    const input = createLineCoalescingStream({ maxBufferBytes: 4 });
    const error = once(input, 'error');
    input.write('1234');
    input.write('\n');
    await expect(error).resolves.toEqual([new Error('ReadBuffer exceeded maximum size of 4 bytes')]);
  });
});

describe('coalescing stdio transport', () => {
  it.each([1, 7, 4096, 65536])('preserves framing with %i-byte input chunks', async (size) => {
    const source = new PassThrough();
    const initialListeners = source.eventNames();
    const transport = createStdioTransport(source, new PassThrough());
    const messages = vi.fn();
    const errors = vi.fn();
    transport.onmessage = messages;
    transport.onerror = errors;
    await transport.start();

    const unicode = JSON.stringify({ jsonrpc: '2.0', method: 'test', params: { text: '한글🙂' } });
    const unicodeOffset = unicode.indexOf('한');
    const padding = ' '.repeat((size - 1 - (unicodeOffset % size) + size) % size);
    const data = Buffer.from(`${padding}${unicode}\r\n\ninvalid json\n${ping(1)}\n${ping(2)}\r\n${ping(3)}`);
    writeChunks(source, data, size);
    source.end();
    await once(source, 'close');

    expect(messages.mock.calls.map(([message]) => message)).toEqual([
      JSON.parse(unicode), JSON.parse(ping(1)), JSON.parse(ping(2)),
    ]);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(source.eventNames()).toEqual(initialListeners);
    await transport.close();
  });

  it.each([
    { extra: '', accepted: true },
    { extra: ' ', accepted: false },
    { extra: `${ping(2)}\n`, accepted: false },
  ])('matches the SDK byte limit with extra input $extra', async ({ extra, accepted }) => {
    const line = `${ping(1)}\n`;
    const bytes = Buffer.from(`${' '.repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE - line.length)}${line}${extra}`);
    for (const makeTransport of [
      (source: PassThrough) => new StdioServerTransport(source, new PassThrough()),
      (source: PassThrough) => createStdioTransport(source, new PassThrough()),
    ]) {
      const source = new PassThrough();
      const initialListeners = source.eventNames();
      const transport = makeTransport(source);
      const messages = vi.fn();
      const errors = vi.fn();
      transport.onmessage = messages;
      transport.onerror = errors;
      const disconnected = new Promise<void>((resolve) => { transport.onclose = resolve; });
      await transport.start();
      const finalChunk = STDIO_DEFAULT_MAX_BUFFER_SIZE - 65536;
      writeChunks(source, bytes.subarray(0, finalChunk), 65536);
      source.write(bytes.subarray(finalChunk));
      if (accepted) {
        expect(messages.mock.calls).toEqual([[JSON.parse(ping(1))]]);
        expect(errors).not.toHaveBeenCalled();
        await transport.close();
      } else {
        await disconnected;
        expect(messages).not.toHaveBeenCalled();
        expect(errors.mock.calls).toEqual([[new Error(
          `ReadBuffer exceeded maximum size of ${STDIO_DEFAULT_MAX_BUFFER_SIZE} bytes`,
        )]]);
      }
      expect(source.eventNames()).toEqual(initialListeners);
      source.destroy();
    }
  }, HEAVY_TEST_TIMEOUT_MS);

  it.each(['source close', 'source error', 'server close', 'server close during source error'] as const)(
    'releases pending buffers and listeners on %s', async (mode) => {
      const source = new PassThrough();
      const initialListeners = source.eventNames();
      const pipe = vi.spyOn(source, 'pipe');
      const transport = createStdioTransport(source, new PassThrough());
      const onClose = vi.fn();
      const onError = vi.fn();
      const disconnected = new Promise<void>((resolve) => {
        transport.onclose = () => { onClose(); resolve(); };
      });
      transport.onerror = onError;
      await transport.start();
      const input = pipe.mock.calls[0][0] as Transform;
      pipe.mockRestore();
      source.write(Buffer.alloc(64 * 1024, 0x61));
      const failure = new Error('input disconnected');
      if (mode === 'source close') source.destroy();
      if (mode === 'source error') source.destroy(failure);
      if (mode === 'server close during source error') {
        source.emit('error', failure);
        await transport.close();
      }
      if (mode === 'server close') await transport.close();
      await disconnected;
      expect(input.destroyed).toBe(true);
      expect(input.readableLength).toBe(0);
      expect(input.writableLength).toBe(0);
      expect(input.listenerCount('error')).toBe(0);
      expect(input.listenerCount('data')).toBe(0);
      expect(source.eventNames()).toEqual(initialListeners);
      expect(onError.mock.calls).toEqual(mode.includes('error') ? [[failure]] : []);
      await transport.close();
      expect(onClose).toHaveBeenCalledTimes(1);
      source.destroy();
    },
  );

  it('answers observe_screen through the SDK after stdin ends and releases the lens on close', async () => {
    const manifest = parseManifest({
      schemaVersion: 1, name: 'stdio-fixture', version: '0.1.0',
      roles: ['button'], elemStates: [], screenStates: [],
    });
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=', 'base64');
    const observe = vi.fn(async () => ({
      lens: { name: manifest.name, version: manifest.version },
      image: { width: 1, height: 1 },
      activeScreenStates: [], screenStateScores: {}, elements: [], occludedElements: [],
      suppressedOccluded: 0, needsFallback: false, fallbackReasons: [], ortLatencyMs: 1, totalLatencyMs: 2,
    }));
    const close = vi.fn(async () => {});
    const server = createUiLensServer({ lensDir: '/stdio-fixture', loadEngine: async () => ({ manifest, observe, close }) });
    const source = new PassThrough();
    const initialListeners = source.eventNames();
    const stdout = new PassThrough();
    await server.connect(createStdioTransport(source, stdout));

    try {
      const initialize = JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' } },
      });
      const call = JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'observe_screen', arguments: { imageBase64: image.toString('base64'), format: 'json' } },
      });
      const initialized = once(stdout, 'data');
      writeChunks(source, Buffer.from(`${initialize}\n`), 7);
      const [reply] = await initialized;
      expect(JSON.parse(reply.toString())).toMatchObject({ id: 1, result: { serverInfo: { name: 'uilens', version } } });

      const observed = once(stdout, 'data');
      writeChunks(source, Buffer.from(`{"jsonrpc":"2.0","method":"notifications/initialized"}\n${call}\n`), 7);
      source.end('{"incomplete":');
      const [result] = await observed;
      const response = JSON.parse(result.toString());
      expect(response).toMatchObject({ id: 2, result: { content: [{ type: 'text' }] } });
      expect(JSON.parse(response.result.content[0].text)).toMatchObject({ lens: { name: manifest.name } });
      expect(observe.mock.calls).toHaveLength(1);
      expect(observe).toHaveBeenCalledWith(image, expect.any(Object));
      expect(source.eventNames()).toEqual(initialListeners);
    } finally {
      await server.close();
      stdout.destroy();
      source.destroy();
    }
    expect(close).toHaveBeenCalledTimes(1);
  });
});
