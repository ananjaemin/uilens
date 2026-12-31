import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AndroidScreenStream, MjpegFrameParser } from "./android-stream.mjs";

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
// An 8x8 JPEG encoded by sharp. Add legal comment segments to vary frame length.
const jpeg = Buffer.from(
  "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAB//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKcAMk1//9k=",
  "base64",
);

function jpegWithComments(bytes, count, fill) {
  const comment = Buffer.alloc(bytes + 4, fill);
  comment.writeUInt16BE(0xfffe, 0);
  comment.writeUInt16BE(bytes + 2, 2);
  return Buffer.concat([SOI, ...Array(count).fill(comment), jpeg.subarray(2)]);
}

function* chunks(buffer, size) {
  for (let offset = 0; offset < buffer.length; offset += size) {
    yield buffer.subarray(offset, offset + size);
  }
}

function legacyFrames(input) {
  const frames = [];
  let buf = Buffer.alloc(0);
  for (const chunk of input) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (true) {
      const start = buf.indexOf(SOI);
      if (start === -1) {
        if (buf.length > 1024 * 1024) buf = Buffer.alloc(0);
        break;
      }
      const end = buf.indexOf(EOI, start + 2);
      if (end === -1) {
        if (start > 0) buf = buf.subarray(start);
        break;
      }
      frames.push(Buffer.from(buf.subarray(start, end + 2)));
      buf = buf.subarray(end + 2);
    }
  }
  return frames;
}

const expected = [jpeg, jpegWithComments(33_000, 2, 0x41), jpegWithComments(4096, 1, 0x42), jpeg];
const mjpeg = Buffer.concat([Buffer.from([0, 0xff, 0, 0xff]), ...expected]);

for (const size of [1, 7, 256, 4096, 64 * 1024, mjpeg.length]) {
  test(`JPEGs match the legacy parser byte for byte with ${size}-byte chunks`, () => {
    const parser = new MjpegFrameParser();
    const frames = [];
    for (const chunk of chunks(mjpeg, size)) parser.push(chunk, (frame) => frames.push(frame));
    assert.deepEqual(frames, expected);
    assert.deepEqual(frames, legacyFrames(chunks(mjpeg, size)));
    assert.equal(parser._frameBytes, 0);
  });
}

test("an unterminated 12 MiB frame stays bounded and recovers a split SOI", () => {
  const parser = new MjpegFrameParser();
  const frames = [];
  const collect = (frame) => frames.push(frame);
  const garbage = Buffer.alloc(64 * 1024, 0x31);
  SOI.copy(garbage);
  parser.push(garbage, collect);
  // The parser must stop holding candidate chunks as soon as the cap is exceeded.
  const continuation = Buffer.alloc(64 * 1024, 0x32);
  for (let i = 1; i < 192; i += 1) {
    parser.push(continuation, collect);
    assert.equal(parser._frameBytes, i < 64 ? (i + 1) * continuation.length : 0);
  }
  assert.deepEqual(frames, []);
  assert.equal(parser._parts.length, 0);

  parser.push(jpeg.subarray(0, 1), collect);
  parser.push(Buffer.alloc(0), collect);
  parser.push(jpeg.subarray(1, -1), collect);
  parser.push(jpeg.subarray(-1), collect);
  assert.deepEqual(frames, [jpeg]);
});

test("drops oversized or superseded frames and accepts a frame at the exact cap", () => {
  const parser = new MjpegFrameParser({ maxFrameBytes: jpeg.length });
  const frames = [];
  const collect = (frame) => frames.push(frame);
  const oversized = Buffer.concat([SOI, Buffer.alloc(jpeg.length), EOI]);
  parser.push(Buffer.concat([oversized, SOI, Buffer.from([0x42, 0xff])]), collect);
  parser.push(Buffer.concat([jpeg.subarray(1), SOI, SOI, jpeg, oversized, jpeg]), collect);
  assert.deepEqual(frames, [jpeg, jpeg, jpeg]);
});

test("many SOIs in one chunk are skipped and a short candidate does not retain the backing buffer", () => {
  const oversized = Buffer.alloc(128 * 1024, SOI);
  const parser = new MjpegFrameParser({ maxFrameBytes: jpeg.length });
  const frames = [];
  const collect = (frame) => frames.push(frame);
  parser.push(oversized, collect);
  assert.equal(parser._frameBytes, SOI.length);
  assert.notEqual(parser._parts[0].buffer, oversized.buffer);
  parser.push(jpeg.subarray(SOI.length), collect);
  assert.deepEqual(frames, [jpeg]);
});

const closed = { message: "AndroidScreenStream closed" };

test("a stalled stream times out and close rejects all pending waits in the next microtask", async () => {
  const stream = new AndroidScreenStream({ serial: "mock" });
  await assert.rejects(stream.waitForNextFrame(5), { message: "Timed out waiting for Android stream frame (5 ms)" });
  assert.equal(stream._waiters.length, 0);

  const reasons = [];
  const waits = [0, 1, 2].map((seq) => stream.waitForNextFrame(2000, seq).catch((error) => reasons.push(error.message)));
  const cleanup = stream.close();
  await Promise.resolve();
  assert.deepEqual(reasons, Array(3).fill(closed.message));
  assert.equal(stream._waiters.length, 0);
  await Promise.all([cleanup, ...waits]);
  await assert.rejects(stream.waitForNextFrame(), closed);
});

function mockTransport(t) {
  const oldServerPath = process.env.SCRCPY_SERVER_PATH;
  process.env.SCRCPY_SERVER_PATH = fileURLToPath(import.meta.url);
  t.after(() => {
    if (oldServerPath === undefined) delete process.env.SCRCPY_SERVER_PATH;
    else process.env.SCRCPY_SERVER_PATH = oldServerPath;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const ff = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill() { this.killed = true; },
  });
  const socket = Object.assign(new EventEmitter(), {
    destroy() { queueMicrotask(() => this.emit("close")); },
  });
  let connect;
  const dialing = new Promise((resolve) => { connect = resolve; });
  t.mock.method(net, "createConnection", () => { connect(); return socket; });
  t.mock.method(childProcess, "execFileSync", () => {});
  const removals = [];
  t.mock.method(childProcess, "execFile", (_command, args, callback) => { removals.push({ args, callback }); });
  t.mock.method(childProcess, "spawn", (command) => command === "ffmpeg" ? ff : Object.assign(new EventEmitter(), { kill() {} }));
  syncBuiltinESMExports();

  return { ff, socket, dialing, removals };
}

for (const [source, event] of [["socket", "error"], ["socket", "close"], ["ff", "error"], ["ff", "close"], ["stdin", "error"], ["stream", "close"]]) {
  test(`${source} ${event} stops waiting and clears the scheduled AUD flush`, async (t) => {
    const { ff, socket, dialing, removals } = mockTransport(t);
    const stream = new AndroidScreenStream({ adbBin: "mock-adb", serial: "mock" });
    const startup = stream.start();
    await dialing;
    socket.emit("connect");
    await Promise.resolve();
    ff.stdout.write(jpeg);
    assert.equal(await startup, stream);

    const h264 = Buffer.from([1, 2, 3]);
    socket.emit("data", h264);
    assert.deepEqual(ff.stdin.read(), h264);
    assert.ok(stream._flushTimer);

    // A future-sequence waiter remains queued through a successfully decoded frame.
    const reasons = [];
    const pending = stream.waitForNextFrame(2000, 2).catch((error) => reasons.push(error.message));
    const next = stream.waitForNextFrame();
    ff.stdout.write(jpegWithComments(7, 1, 0x42));
    assert.equal((await next).seq, 2);
    assert.equal(stream._waiters.length, 1);
    assert.deepEqual(await stream.waitForNextFrame(2000, 1), await next);

    const transport = { ff, socket, stdin: ff.stdin }[source];
    if (transport) transport.emit(event, new Error("lost transport"));
    const cleanup = transport ? null : stream.close();
    await Promise.resolve();
    assert.deepEqual(reasons, [closed.message]);
    assert.equal(stream._waiters.length, 0);
    assert.equal(stream._flushTimer, null);
    assert.ok(ff.killed);
    await new Promise(setImmediate);
    assert.equal(removals.length, 1);
    assert.deepEqual(removals[0].args, ["-s", "mock", "forward", "--remove", "tcp:27199"]);
    removals[0].callback();
    await Promise.all([cleanup ?? stream.close(), pending]);
    assert.deepEqual(stream.getLatestFrame(), (await next).frame);
  });
}

test("ffmpeg failure during socket connection rejects startup", async (t) => {
  const { ff, dialing, removals } = mockTransport(t);
  const stream = new AndroidScreenStream({ adbBin: "mock-adb", serial: "mock" });
  const startup = assert.rejects(stream.start(), closed);
  await dialing;
  ff.emit("error", new Error("spawn ffmpeg ENOENT"));
  await startup;
  await new Promise(setImmediate);
  assert.equal(removals.length, 1);
  removals[0].callback();
  await stream.close();
});
