import { Transform, type Readable, type Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

// Allows a full 10 MiB frame in 4 KiB reads to use the single-concat path.
const MAX_PENDING_CHUNKS = 4096;
const LF = 0x0a;

export function createLineCoalescingStream({ maxBufferBytes = STDIO_DEFAULT_MAX_BUFFER_SIZE } = {}): Transform {
  const chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let compacted: Buffer | undefined;

  function clear() {
    chunks.length = 0;
    bufferedBytes = 0;
    compacted = undefined;
  }

  function take(end?: Buffer): Buffer | undefined {
    let block = end;
    if (bufferedBytes) {
      if (compacted) chunks.push(compacted.subarray(0, bufferedBytes));
      if (end) chunks.push(end);
      block = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes + (end?.length ?? 0));
    }
    clear();
    return block;
  }

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      // ReadBuffer checks the pending bytes plus the entire incoming chunk before parsing.
      const size = bufferedBytes + chunk.length;
      if (size > maxBufferBytes) {
        callback(new Error(`ReadBuffer exceeded maximum size of ${maxBufferBytes} bytes`));
        return;
      }

      const lastLf = chunk.lastIndexOf(LF);
      if (lastLf !== -1) {
        const block = take(chunk.subarray(0, lastLf + 1));
        const tail = chunk.subarray(lastLf + 1);
        if (tail.length) chunks.push(tail);
        bufferedBytes = tail.length;
        callback(null, block);
        return;
      }

      if (chunk.length) {
        if (!compacted && chunks.length < MAX_PENDING_CHUNKS) {
          chunks.push(chunk);
        } else {
          // Once a line reaches the chunk cap, grow a contiguous buffer geometrically.
          // Copying the entire prefix at every cap would become quadratic again.
          if (!compacted || size > compacted.length) {
            const grown = Buffer.allocUnsafe(Math.min(maxBufferBytes, Math.max(size, bufferedBytes * 2)));
            if (compacted) {
              compacted.copy(grown, 0, 0, bufferedBytes);
            } else {
              let offset = 0;
              for (const part of chunks) offset += part.copy(grown, offset);
              chunks.length = 0;
            }
            compacted = grown;
          }
          chunk.copy(compacted, bufferedBytes);
        }
        bufferedBytes = size;
      }
      callback();
    },
    flush(callback) {
      callback(null, take());
    },
    destroy(error, callback) {
      clear();
      callback(error);
    },
  });
}

export function createStdioTransport(source: Readable, stdout: Writable): Transport {
  const input = createLineCoalescingStream();
  const sdk = new StdioServerTransport(input, stdout);
  let inputClosing: Promise<void> | undefined;
  let closed = false;

  const onSourceError = (error: Error) => input.destroy(error);
  const onSourceClose = () => {
    if (!source.readableEnded) input.destroy();
  };
  const inputDone = new Promise<void>((resolve) => {
    input.once('close', () => {
      resolve();
      // Clean stdin EOF can precede a response. Keep the protocol open for
      // accepted requests while releasing the reader.
      if (input.readableEnded) void closeInput();
      else void transport.close();
    });
  });

  function closeInput() {
    return inputClosing ??= releaseInput();
  }

  async function releaseInput() {
    source.unpipe(input);
    source.off('error', onSourceError);
    source.off('close', onSourceClose);
    input.destroy();
    // Keep the SDK error listener attached until any queued stream error lands.
    await inputDone;
    await sdk.close();
  }

  const transport: Transport = {
    async start() {
      await sdk.start();
      if (inputClosing) return;
      if (source.destroyed && !source.readableEnded) {
        input.destroy(source.errored ?? undefined);
        return;
      }
      source.on('error', onSourceError);
      source.once('close', onSourceClose);
      source.pipe(input);
    },
    async close() {
      if (closed) return;
      closed = true;
      await closeInput();
      transport.onclose?.();
    },
    send: (message) => sdk.send(message),
  };
  sdk.onmessage = (message) => transport.onmessage?.(message);
  sdk.onerror = (error) => transport.onerror?.(error);
  sdk.onclose = () => {
    if (!inputClosing) void transport.close();
  };
  return transport;
}
