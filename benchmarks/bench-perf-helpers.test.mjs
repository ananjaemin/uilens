/**
 * Checks the fast helpers inside three benchmark scripts against the slow code they replaced.
 *
 * Usage: pnpm build && node --test benchmarks/bench-perf-helpers.test.mjs
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { findAmber, repaint } from "./bench-color-shift-fallback.mjs";
import { JpegFrameParser } from "./bench-mobile-stack.mjs";
import { countVisible } from "./compare-e2e.mjs";

const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");
const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");

function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Buffer.from({ length }, fn) ignores `fn` and returns zeros. */
const bytes = (length, fn) => Buffer.from(Uint8Array.from({ length }, fn));

// ------------------------------------------------------------------ JPEG stream

const SOI = Buffer.of(0xff, 0xd8);
const EOI = Buffer.of(0xff, 0xd9);
const CHUNK_SIZES = [1, 7, 1024, 4096, 65536, Infinity];

function parse(stream, chunkSize, options) {
  const frames = [];
  const parser = new JpegFrameParser((frame) => frames.push(frame), options);
  for (let i = 0; i < stream.length; i += chunkSize) parser.push(stream.subarray(i, i + chunkSize));
  return { frames, parser };
}

function assertFrames(actual, expected, message) {
  assert.equal(actual.length, expected.length, message);
  actual.forEach((frame, i) => assert.ok(frame.equals(expected[i]), `${message}: frame ${i} differs`));
}

/** Real JPEGs of noise, from a few KiB to over one 64 KiB chunk. */
async function makeJpegs() {
  const next = random(1);
  return Promise.all(
    [40, 90, 200, 320, 120].map((size) => {
      const pixels = bytes(size * size * 3, () => next() * 256);
      return sharp(pixels, { raw: { width: size, height: size, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
    }),
  );
}

test("frames match the source JPEGs at every chunk size", async () => {
  const jpegs = await makeJpegs();
  assert.ok(jpegs.some((jpeg) => jpeg.length > 65536) && jpegs.some((jpeg) => jpeg.length < 4096));
  const stream = Buffer.concat(jpegs);
  for (const size of CHUNK_SIZES) assertFrames(parse(stream, size).frames, jpegs, `${size} B chunks`);
});

test("markers split at any byte are found", () => {
  const a = Buffer.concat([SOI, Buffer.from("first"), EOI]);
  const b = Buffer.concat([SOI, Buffer.from("second"), EOI]);
  const stream = Buffer.concat([Buffer.from([1, 0xff]), a, Buffer.from([0xff, 0, 0xff]), b]);
  for (let cut = 0; cut <= stream.length; cut++) {
    const frames = [];
    const parser = new JpegFrameParser((frame) => frames.push(frame));
    for (const chunk of [stream.subarray(0, cut), Buffer.alloc(0), stream.subarray(cut)]) parser.push(chunk);
    assertFrames(frames, [a, b], `cut at ${cut}`);
  }
});

test("a 12 MiB frame without EOI is dropped, stays within the limit, and the next frame arrives", async () => {
  const [good] = await makeJpegs();
  const next = random(2);
  const garbage = bytes(12 * 1024 * 1024, () => next() * 255); // never 0xFF
  const stream = Buffer.concat([SOI, garbage, good, good]);
  for (const size of [1024, 4096, 65536, Infinity]) {
    const frames = [];
    const parser = new JpegFrameParser((frame) => frames.push(frame));
    for (let i = 0; i < stream.length; i += size) {
      parser.push(stream.subarray(i, i + size));
      assert.ok(parser.bytes <= parser.maxFrameBytes);
    }
    assertFrames(frames, [good, good], `${size} B chunks`);
  }
});

test("a cut-off frame is dropped when the next one starts", () => {
  const good = Buffer.concat([SOI, Buffer.from("good"), EOI]);
  const stream = Buffer.concat([SOI, Buffer.from("cut off"), good]);
  for (const size of [1, 2, 3, Infinity]) assertFrames(parse(stream, size).frames, [good], `${size} B chunks`);
});

test("maxFrameBytes is inclusive", () => {
  const frame = Buffer.concat([SOI, Buffer.alloc(16), EOI]);
  const stream = Buffer.concat([frame, frame]);
  for (const size of [1, 7, Infinity]) {
    assertFrames(parse(stream, size, { maxFrameBytes: 20 }).frames, [frame, frame], "at the limit");
    assertFrames(parse(stream, size, { maxFrameBytes: 19 }).frames, [], "over the limit");
  }
});

test("random marker soup gives the same frames as a byte-by-byte parser", () => {
  const reference = (stream) => {
    const frames = [];
    let start = -1;
    for (let i = 0; i + 1 < stream.length; i++) {
      if (stream[i] !== 0xff) continue;
      if (stream[i + 1] === 0xd8) start = i;
      else if (stream[i + 1] === 0xd9 && start >= 0) {
        frames.push(stream.subarray(start, i + 2));
        start = -1;
      }
    }
    return frames;
  };
  const next = random(3);
  const alphabet = [0xff, 0xff, 0xd8, 0xd9, 0x00];
  let found = 0;
  for (let round = 0; round < 3000; round++) {
    const stream = bytes(1 + Math.floor(next() * 60), () => alphabet[Math.floor(next() * alphabet.length)]);
    const size = 1 + Math.floor(next() * 9);
    const expected = reference(stream);
    found += expected.length;
    assertFrames(parse(stream, size).frames, expected, `round ${round}, ${size} B chunks`);
  }
  assert.ok(found > 1000, `only ${found} frames in the soup`);
});

// ------------------------------------------------------------------ color shift

test("repaint matches a full scan per color, including the tolerance edge", () => {
  const amber = [0xf5, 0x9e, 0x0b];
  const tolerance = 80;
  const next = random(4);
  // Half the pixels sit near amber, so both sides of the tolerance are hit often.
  const pixels = Buffer.alloc(120_000 * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      pixels[i + c] = i % 2 ? next() * 256 : Math.max(0, Math.min(255, amber[c] + (next() - 0.5) * 140));
    }
  }
  pixels.set([amber[0], amber[1] - 80, amber[2]], 0); // exactly at the tolerance: not repainted
  pixels.set([amber[0], amber[1] - 79, amber[2]], 3); // just inside
  const before = Buffer.from(pixels);

  const offsets = findAmber(pixels);
  assert.ok(!offsets.includes(0) && offsets.includes(3));
  for (const highlight of ["#F59E0B", "#0B9EF5", "#22C55E", "#D946EF", "#A0A0A0"]) {
    const to = [1, 3, 5].map((at) => Number.parseInt(highlight.slice(at, at + 2), 16));
    const expected = Buffer.from(pixels);
    let changed = 0;
    for (let i = 0; i < expected.length; i += 3) {
      const near = Math.hypot(expected[i] - amber[0], expected[i + 1] - amber[1], expected[i + 2] - amber[2]) < tolerance;
      if (!near) continue;
      for (let c = 0; c < 3; c++) expected[i + c] = Math.max(0, Math.min(255, expected[i + c] - amber[c] + to[c]));
      changed++;
    }
    assert.ok(repaint(pixels, offsets, highlight).equals(expected), highlight);
    assert.equal(offsets.length, changed);
  }
  assert.ok(pixels.equals(before), "the source frame must stay untouched");
});

// ------------------------------------------------------------------ visible controls

const skip = existsSync(chromium.executablePath()) ? false : "Playwright's Chromium is not installed";

async function countOneByOne(locator) {
  let visible = 0;
  for (const match of await locator.all()) if (await match.isVisible()) visible++;
  return visible;
}

test("countVisible matches isVisible() per element", { skip }, async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());

  await t.test("on hidden, empty, off-screen and shadow DOM elements", async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <button>shown</button>
      <button style="display:none">x</button>
      <button style="visibility:hidden">x</button>
      <button style="opacity:0">transparent</button>
      <button style="position:absolute;left:-9999px">off-screen</button>
      <button style="width:0;height:0;padding:0;border:0;overflow:hidden"></button>
      <button style="display:contents">contents</button>
      <button style="display:contents"></button>
      <div style="display:none"><button>x</button></div>
      <div style="visibility:hidden"><button style="visibility:visible">shown</button></div>
      <details><summary>s</summary><button>x</button></details>
      <div id="host"></div>
      <script>host.attachShadow({ mode: "open" }).innerHTML = "<button>s</button><button hidden>x</button>";</script>`);
    const buttons = page.locator("button");
    const expected = await countOneByOne(buttons);
    assert.ok(expected > 0 && expected < (await buttons.count()));
    assert.equal(await countVisible(buttons), expected);
    assert.equal(await countVisible(page.locator("select")), 0);
    await page.close();
  });

  await t.test("on 8 demo states at desktop and mobile size", async () => {
    const demo = await openDemo("webapp-target");
    try {
      const states = ["", "modal=1", "toast=success", "loading=inline", "loading=global", "error=1", "density=compact", "version=v2"];
      const viewports = [{ width: 1280, height: 720 }, { width: 390, height: 844 }];
      // Read-only pages, so the 16 states run side by side.
      await Promise.all(viewports.flatMap((viewport) => states.map(async (state) => {
        const page = await browser.newPage({ viewport });
        await page.goto(`${demo.url}/?seed=30000&view=board&${state}`);
        await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
        const controls = page.locator("#app").locator("button, a[href], input");
        assert.equal(await countVisible(controls), await countOneByOne(controls), `${viewport.width}px ${state}`);
        await page.close();
      })));
    } finally {
      await demo.close();
    }
  });
});
