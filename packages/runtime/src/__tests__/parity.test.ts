import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { findPeaks, iou } from '../decode.js';
import {
  computeDynamicCanvas,
  decodeDetections,
  parseManifest,
  preprocessImage,
  type BBox,
  type ObserveOptions,
  type RawDetections,
  type RawImageInput,
} from '../index.js';
import { sharedPreprocessor, unmapBox } from '../preprocess.js';

/**
 * The plain pipeline the fast paths must reproduce bit for bit: strip alpha from the whole image,
 * crop into a padded copy, resize, pad, normalize.
 */
async function referenceTensor(
  { data, width, height, channels }: RawImageInput,
  maxSide: number,
  { roi, roiMinSize = [maxSide, maxSide] }: ObserveOptions,
): Promise<Float32Array> {
  const [x1, y1, x2, y2] = roi
    ? [
        Math.floor(Math.max(roi[0], 0)),
        Math.floor(Math.max(roi[1], 0)),
        Math.ceil(Math.min(roi[2], width)),
        Math.ceil(Math.min(roi[3], height)),
      ]
    : [0, 0, width, height];
  const w = roi ? Math.max(x2 - x1, roiMinSize[0]) : width;
  const h = roi ? Math.max(y2 - y1, roiMinSize[1]) : height;
  const rgb = Buffer.alloc(w * h * 3, 114);
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      for (let c = 0; c < 3; c++) {
        rgb[((y - y1) * w + x - x1) * 3 + c] = data[(y * width + x) * channels + c];
      }
    }
  }
  const { resizedW, resizedH, canvasW, canvasH } = computeDynamicCanvas(w, h, maxSide);
  const canvas = Buffer.alloc(canvasW * canvasH * 3, 114);
  if (maxSide > Math.max(w, h)) {
    const sample = (i: number, out: number, size: number) => {
      const pos = Math.min(Math.max(((i + 0.5) * size) / out - 0.5, 0), size - 1);
      const lo = Math.floor(pos);
      return [lo, Math.min(lo + 1, size - 1), pos - lo];
    };
    const columns = Array.from({ length: resizedW }, (_, x) => sample(x, resizedW, w));
    for (let y = 0; y < resizedH; y++) {
      const [top, bottom, ty] = sample(y, resizedH, h);
      for (let x = 0; x < resizedW; x++) {
        const [left, right, tx] = columns[x];
        for (let c = 0; c < 3; c++) {
          const topLeft = rgb[(top * w + left) * 3 + c];
          const bottomLeft = rgb[(bottom * w + left) * 3 + c];
          const above = topLeft + (rgb[(top * w + right) * 3 + c] - topLeft) * tx;
          const below = bottomLeft + (rgb[(bottom * w + right) * 3 + c] - bottomLeft) * tx;
          canvas[(y * canvasW + x) * 3 + c] = Math.round(above + (below - above) * ty);
        }
      }
    }
  } else {
    const resized = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } })
      .resize(resizedW, resizedH, { fit: 'fill', kernel: 'linear' })
      .raw()
      .toBuffer();
    for (let y = 0; y < resizedH; y++) {
      resized.copy(canvas, y * canvasW * 3, y * resizedW * 3, (y + 1) * resizedW * 3);
    }
  }
  const [mean, std] = [
    [0.485, 0.456, 0.406],
    [0.229, 0.224, 0.225],
  ];
  const area = canvasW * canvasH;
  const tensor = new Float32Array(area * 3);
  for (let i = 0; i < area; i++) {
    for (let c = 0; c < 3; c++) tensor[c * area + i] = (canvas[i * 3 + c] / 255 - mean[c]) / std[c];
  }
  return tensor;
}

function random(seed: number): () => number {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

/** `alpha` cycles through the pixels. */
function noise(width: number, height: number, channels: 3 | 4, alpha = [0, 128, 255]): RawImageInput {
  const data = Buffer.alloc(width * height * channels);
  let seed = width * height;
  for (let i = 0; i < data.length; i++) data[i] = (seed = (seed * 48271) % 2147483647) >> 8;
  if (channels === 4) for (let i = 0; i < width * height; i++) data[i * 4 + 3] = alpha[i % alpha.length];
  return { data, width, height, channels };
}

const sameBytes = (a: Float32Array, b: Float32Array) =>
  Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));

describe('preprocessing matches the plain pipeline bit for bit', () => {
  const cases: [string, [number, number], ObserveOptions?][] = [
    ['small roi at 1:1', [900, 700], { roi: [40, 60, 300, 220] }],
    ['roi exactly as large as the canvas', [900, 700], { roi: [10, 20, 650, 660] }],
    ['roi reaching past every edge', [300, 200], { roi: [-50.5, -9, 5000, 900] }],
    ['roi in the last pixel', [301, 203], { roi: [300, 202, 301, 203] }],
    ['fractional roi inside one pixel', [301, 203], { roi: [7.2, 9.4, 7.3, 9.5] }],
    ['downscaled roi', [1100, 800], { roi: [100.4, 50, 1000, 780.2] }],
    ['roi padded, then downscaled', [900, 700], { roi: [40, 60, 300, 220], roiMinSize: [960, 640] }],
    ['roi padded, then upscaled', [900, 700], { roi: [40, 60, 90, 101], roiMinSize: [200, 131] }],
    ['1x1 roi upscaled', [50, 40], { roi: [7, 9, 8, 10], roiMinSize: [1, 1] }],
    ['whole image at 1:1', [640, 333]],
    ['whole image downscaled', [1033, 717]],
    ['whole image upscaled', [131, 87]],
    ['one row', [1500, 1]],
    ['one column, upscaled', [1, 77]],
  ];
  it.each(cases)('%s', async (_, [width, height], opts = {}) => {
    for (const channels of [3, 4] as const) {
      const image = noise(width, height, channels);
      const { data } = await preprocessImage(image, 640, 32, opts);
      expect(sameBytes(data, await referenceTensor(image, 640, opts))).toBe(true);
    }
  });

  it.each([[[0]], [[128]], [[255]], [[0, 1, 128, 254, 255]]])('ignores alpha %j', async (alpha) => {
    const image = noise(1033, 717, 4, alpha);
    for (const roi of [undefined, [40, 60, 300, 220], [0, 0, 900, 700]] as (BBox | undefined)[]) {
      const { data } = await preprocessImage(image, 640, 32, { roi });
      expect(sameBytes(data, await referenceTensor(image, 640, { roi }))).toBe(true);
    }
  });

  it('reads an RGBA view at an odd offset', async () => {
    const image = noise(700, 500, 4);
    const bytes = new Uint8Array(image.data.length + 9).fill(255);
    bytes.set(image.data, 5);
    const view = { ...image, data: bytes.subarray(5, 5 + image.data.length) };
    for (const roi of [undefined, [3, 4, 99, 88]] as (BBox | undefined)[]) {
      const { data } = await preprocessImage(view, 640, 32, { roi });
      expect(sameBytes(data, await referenceTensor(image, 640, { roi }))).toBe(true);
    }
  });

  it('rejects bad input the same way with four channels', async () => {
    const image = noise(90, 70, 4);
    const run = (opts: ObserveOptions, override = {}) =>
      preprocessImage({ ...image, ...override }, 640, 32, opts);
    await expect(run({ roi: [NaN, 0, 9, 9] })).rejects.toThrow(/no area/);
    await expect(run({ roi: [90, 0, 99, 9] })).rejects.toThrow(/no area/);
    await expect(run({ roi: [0, 0, 9, 9], roiMinSize: [NaN, 9] })).rejects.toThrow(/roiMinSize/);
    await expect(run({ roi: [0, 0, 9, 9] }, { data: image.data.subarray(1) })).rejects.toThrow(/Expected 25200 bytes/);
    await expect(preprocessImage(Buffer.from('not an image'))).rejects.toThrow();
  });
});

describe('sharedPreprocessor', () => {
  it('repeats no work for the same view, and shares only the pixels otherwise', async () => {
    const png = await sharp(noise(800, 600, 3).data, { raw: { width: 800, height: 600, channels: 3 } })
      .png()
      .toBuffer();
    const preprocess = sharedPreprocessor(png);
    const roi: BBox = [10, 10, 200, 150];
    const whole = await preprocess(640, 32, {});
    // Overwriting the encoded bytes proves that nothing below decodes them again.
    const original = Buffer.from(png);
    png.fill(0);
    expect(await preprocess(640, 32, { roiMinSize: [9, 9] })).toBe(whole);
    const crop = await preprocess(640, 32, { roi });
    expect(await preprocess(640, 32, { roi: [10.5, 10.5, 199.5, 149.5], roiMinSize: [640, 640] })).toBe(crop);
    for (const [maxSide, stride, opts] of [
      [640, 32, { roi }],
      [320, 32, { roi }],
      [320, 64, { roi }],
      [320, 64, { roi, roiMinSize: [400, 300] }],
      [320, 64, {}],
    ] as [number, number, ObserveOptions][]) {
      const actual = await preprocess(maxSide, stride, opts);
      const expected = await preprocessImage(original, maxSide, stride, opts);
      expect({ ...actual, data: null }).toEqual({ ...expected, data: null });
      expect(sameBytes(actual.data, expected.data)).toBe(true);
    }
  });

  it('still works after a view that fails', async () => {
    const preprocess = sharedPreprocessor(noise(80, 60, 4));
    await expect(preprocess(640, 32, { roi: [100, 0, 200, 9] })).rejects.toThrow(/no area/);
    expect((await preprocess(640, 32, {})).image).toEqual({ width: 80, height: 60 });
  });
});

describe('bounded peak selection', () => {
  const [ROLES, W, H] = [4, 60, 50];

  /** `levels` controls how many scores are equal. */
  function heatmap(levels: number, seed = 7): Float32Array {
    const next = random(seed);
    return Float32Array.from({ length: ROLES * W * H }, () => Math.floor(next() * levels) / levels);
  }

  const best = (peaks: ReturnType<typeof findPeaks>, limit: number) =>
    peaks.sort((a, b) => b.score - a.score).slice(0, limit);

  it.each([1, 2, 64, 127, 128, 129, 400, 2.5, 0, -3, NaN, Infinity])('keeps the same best %d peaks', (limit) => {
    // From all scores equal, where only scan order decides, to all different.
    for (const levels of [1, 3, 20, 1e6]) {
      const hm = heatmap(levels);
      const all = best(findPeaks(hm, ROLES, W, H, 0), limit);
      expect(best(findPeaks(hm, ROLES, W, H, 0, limit), limit)).toEqual(all);
    }
  });

  it('keeps the last peaks when scores rise in scan order', () => {
    const hm = Float32Array.from({ length: ROLES * W * H }, (_, i) => {
      const isolated = i % 2 === 0 && Math.floor(i / W) % 2 === 0;
      return isolated ? 0.1 + i / 1e5 : 0;
    });
    const all = findPeaks(hm, ROLES, W, H, 0.05);
    expect(all).toHaveLength((ROLES * W * H) / 4);
    expect(best(findPeaks(hm, ROLES, W, H, 0.05, 64), 64)).toEqual(all.reverse().slice(0, 64));
  });

  it('skips NaN and orders infinite scores', () => {
    const hm = heatmap(1e6);
    for (let i = 0; i < hm.length; i += 97) hm[i] = [NaN, Infinity, -Infinity][i % 3];
    for (const threshold of [0, -Infinity]) {
      const all = best(findPeaks(hm, ROLES, W, H, threshold), 64);
      expect(best(findPeaks(hm, ROLES, W, H, threshold, 64), 64)).toEqual(all);
    }
  });

  it('bounds what a crowded heatmap keeps, and leaves a normal one alone', () => {
    const sort = vi.spyOn(Array.prototype, 'sort');
    const crowded = findPeaks(heatmap(1e6), ROLES, W, H, 0, 64);
    const sorts = sort.mock.calls.length;
    const sparse = new Float32Array(ROLES * W * H);
    for (let i = 0; i < 55; i++) sparse[i * 200] = 0.9;
    const normal = findPeaks(sparse, ROLES, W, H, 0.35, 64);
    const sortsAfter = sort.mock.calls.length;
    sort.mockRestore();
    expect(crowded.length).toBeLessThan(256);
    expect(sorts).toBeGreaterThan(0);
    expect(normal).toHaveLength(55);
    expect(sortsAfter).toBe(sorts);
  });

  it('decodes a crowded screen to the same elements as its best peaks alone', () => {
    const roles = ['a', 'b', 'c', 'd'];
    const manifest = parseManifest({
      schemaVersion: 1, name: 'x', version: '1', roles, elemStates: ['on'], screenStates: ['s'],
    });
    const hm = heatmap(50);
    const alone = new Float32Array(hm.length);
    const top = best(findPeaks(hm, ROLES, W, H, 0.05), 64);
    for (const { role, gx, gy, score } of top) alone[(role * H + gy) * W + gx] = score;
    const next = random(3);
    const maps = (channels: number) => Float32Array.from({ length: channels * W * H }, () => next() * 5);
    const raw: RawDetections = {
      hm, wh: maps(2), reg: maps(2), elemState: maps(1), screenState: new Float32Array(1), featW: W, featH: H,
    };
    const spec = computeDynamicCanvas(W * 4, H * 4, W * 4, 4);
    const decode = (heat: Float32Array) => decodeDetections({ ...raw, hm: heat }, manifest, spec, { threshold: 0.05 });
    // Only the crowded one has peaks beyond the limit.
    expect(decode(hm).truncated).not.toHaveLength(0);
    expect({ ...decode(hm), truncated: undefined }).toEqual(decode(alone));
    expect(decode(hm).elements.length).toBeGreaterThan(5);
  });

  it.each([1, 5, 64, 300, 2.5, 0, -3, NaN, Infinity])('finds what a limit of %d cut off', (maxDetections) => {
    const roles = ['a', 'b', 'c', 'd'];
    const elemStates = ['on', 'off', 'occluded_behind_modal'];
    const manifest = parseManifest({
      schemaVersion: 1, name: 'x', version: '1', roles, elemStates, screenStates: ['s'],
    });
    const area = W * H;
    // The last rows and columns of cells are padding.
    const spec = { ...computeDynamicCanvas(220, 180, 220, 4), canvasW: W * 4, canvasH: H * 4 };
    let cutOff = 0;
    for (const [seed, levels] of [[1, 1], [2, 3], [3, 20], [4, 1e6], [5, 1e6]]) {
      const next = random(seed + 50);
      const maps = (channels: number, scale: number) =>
        Float32Array.from({ length: channels * area }, () => (next() - 0.05) * scale);
      const raw: RawDetections = {
        hm: heatmap(levels, seed), wh: maps(2, 9), reg: maps(2, 1), elemState: maps(3, 0.7),
        screenState: new Float32Array(1), featW: W, featH: H,
      };
      if (seed === 5) for (const map of [raw.hm, raw.wh, raw.reg, raw.elemState]) {
        for (let i = 0; i < map.length; i += 89) map[i] = [NaN, Infinity, -Infinity][i % 3];
      }
      const threshold = levels === 1 ? 0 : 0.3;
      const result = decodeDetections(raw, manifest, spec, { threshold, maxDetections });

      // Slow but obvious: list and sort every peak, then decode each one past the limit.
      const kept = [...result.elements, ...result.occludedElements];
      const expected = new Map<string, object>();
      const all = findPeaks(raw.hm, ROLES, W, H, threshold).sort((a, b) => b.score - a.score);
      for (const { role, gx, gy, score } of all.slice(maxDetections)) {
        const cell = gy * W + gx;
        const [cx, cy] = [(gx + raw.reg[cell]) * 4, (gy + raw.reg[area + cell]) * 4];
        const [w, h] = [raw.wh[cell] * 4, raw.wh[area + cell] * 4];
        const scores = elemStates.map((_, s) => raw.elemState[s * area + cell]);
        if (![score, cx, cy, w, h, ...scores].every(Number.isFinite)) continue;
        if (cx < 0 || cy < 0 || cx >= 220 || cy >= 180 || w <= 0 || h <= 0) continue;
        const states = elemStates.filter((_, s) => scores[s] >= 0.5);
        if (states.includes('occluded_behind_modal')) continue;
        if (kept.some(({ bbox }) => iou(bbox, unmapBox(cx, cy, w, h, spec)) > 0.45)) continue;
        const key = [role, ...states].join();
        if (!expected.has(key)) expected.set(key, { role: roles[role], states, score });
      }
      expect(result.truncated ?? []).toEqual([...expected.values()]);
      cutOff += expected.size;
    }
    expect(cutOff > 0).toBe(maxDetections !== Infinity);
  });
});
