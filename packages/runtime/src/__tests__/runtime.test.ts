import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UiLensEngine,
  compareToVlmScreenshot,
  computeDynamicCanvas,
  decodeDetections,
  estimateTokens,
  formatCompactSummary,
  formatJson,
  parseManifest,
  preprocessImage,
  readManifest,
  selectTarget,
  unmapBox,
  type EngineOptions,
  type LensSession,
  type ObserveOptions,
  type RawDetections,
  type RawImageInput,
  type ScreenObservation,
} from '../index.js';
import { TINY_LENS_MANIFEST, TINY_LENS_ONNX_BASE64 } from './tiny-lens.js';

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const normalize = (value: number, channel: number) => (value / 255 - MEAN[channel]) / STD[channel];

interface Rgb {
  r: number;
  g: number;
  b: number;
  alpha?: number;
}

const WEBAPP = {
  schemaVersion: 1,
  name: 'pulseboard-webapp',
  version: '0.1.0',
  roles: ['button', 'link', 'modal_close'],
  elemStates: ['disabled', 'active_selected', 'loading_inline', 'occluded_behind_modal'],
  screenStates: ['modal_dimmed', 'toast_visible', 'embedded_canvas', 'empty_state'],
};
const manifest = parseManifest(WEBAPP);

function solidPng(width: number, height: number, background: Rgb): Promise<Buffer> {
  return sharp({ create: { width, height, channels: background.alpha === undefined ? 3 : 4, background } })
    .png()
    .toBuffer();
}

/** Random pixels, so any shift, channel swap or blending shows. */
function noise(width: number, height: number, channels: 3 | 4): RawImageInput {
  let seed = 1;
  const data = Buffer.from(
    Array.from({ length: width * height * channels }, () => (seed = (seed * 48271) % 2147483647) >> 8 & 255),
  );
  return { data, width, height, channels };
}

/** Exact and, unlike `toEqual`, fast on whole tensors. */
const sameBytes = (a: ArrayBufferView, b: ArrayBufferView) =>
  Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));

const toPng = ({ data, ...raw }: RawImageInput) => sharp(data, { raw }).png().toBuffer();

interface Cell {
  role: string;
  gx: number;
  gy: number;
  score: number;
  /** Box size in stride-4 units. */
  size?: [number, number];
  states?: string[];
}

/** Builds raw outputs for a 640x352 canvas with the given heatmap cells. */
function rawOutputs(
  cells: Cell[],
  screenStates: string[] = [],
  lens: Pick<typeof WEBAPP, 'roles' | 'elemStates' | 'screenStates'> = WEBAPP,
): RawDetections {
  const featW = 160;
  const featH = 88;
  const area = featW * featH;
  const raw: RawDetections = {
    hm: new Float32Array(lens.roles.length * area),
    wh: new Float32Array(2 * area),
    reg: new Float32Array(2 * area).fill(0.5),
    elemState: new Float32Array(lens.elemStates.length * area),
    screenState: Float32Array.from(lens.screenStates, (s) => (screenStates.includes(s) ? 0.9 : 0.1)),
    featW,
    featH,
  };
  for (const { role, gx, gy, score, size = [10, 5], states = [] } of cells) {
    const cell = gy * featW + gx;
    raw.hm[lens.roles.indexOf(role) * area + cell] = score;
    raw.wh[cell] = size[0];
    raw.wh[area + cell] = size[1];
    for (const state of states) raw.elemState[lens.elemStates.indexOf(state) * area + cell] = 0.9;
  }
  return raw;
}

const SPEC = computeDynamicCanvas(1280, 704); // 640x352 canvas at exactly half size
const decode = (cells: Cell[], screenStates?: string[], opts?: Parameters<typeof decodeDetections>[3]) =>
  decodeDetections(rawOutputs(cells, screenStates), manifest, SPEC, opts);

describe('computeDynamicCanvas', () => {
  it.each([
    ['desktop 16:9', 1280, 720, { resizedW: 640, resizedH: 360, canvasW: 640, canvasH: 384 }],
    ['mobile', 390, 844, { resizedW: 296, resizedH: 640, canvasW: 320, canvasH: 640 }],
    ['square', 512, 512, { resizedW: 640, resizedH: 640, canvasW: 640, canvasH: 640 }],
    ['extreme strip', 5000, 2, { resizedW: 640, resizedH: 1, canvasW: 640, canvasH: 32 }],
  ])('%s', (_, origW, origH, expected) => {
    expect(computeDynamicCanvas(origW, origH)).toEqual({ origW, origH, ...expected });
  });
});

describe('unmapBox', () => {
  it('maps canvas pixels back to image pixels and clamps to the image', () => {
    const spec = computeDynamicCanvas(1280, 720);
    expect(unmapBox(320, 180, 100, 40, spec)).toEqual([540, 320, 740, 400]);
    expect(unmapBox(630, 5, 100, 40, spec)).toEqual([1160, 0, 1280, 50]);
  });

  it('adds the crop offset and clamps to the crop, not to its padding', () => {
    const spec = { ...computeDynamicCanvas(1280, 640), crop: [100, 200, 500, 400] as [number, number, number, number] };
    expect(unmapBox(50, 50, 20, 10, spec)).toEqual([180, 290, 220, 310]);
    expect(unmapBox(195, 95, 20, 20, spec)).toEqual([470, 370, 500, 400]);
    expect(unmapBox(400, 200, 20, 20, spec)).toEqual([500, 400, 500, 400]);
  });
});

describe('preprocessImage', () => {
  const pixel = (image: Awaited<ReturnType<typeof preprocessImage>>, x: number, y: number) => {
    const [, , h, w] = image.dims;
    return [0, 1, 2].map((c) => image.data[c * w * h + y * w + x]);
  };
  const expectPixel = (actual: number[], rgb: number[]) =>
    actual.forEach((value, c) => expect(value).toBeCloseTo(normalize(rgb[c], c), 5));

  it('resizes, pads bottom/right with gray 114 and normalizes RGB in NCHW order', async () => {
    const image = await preprocessImage(await solidPng(1280, 720, { r: 200, g: 100, b: 50 }));
    expect(image.dims).toEqual([1, 3, 384, 640]);
    expect(image.data).toHaveLength(3 * 384 * 640);
    expectPixel(pixel(image, 0, 0), [200, 100, 50]);
    expectPixel(pixel(image, 639, 359), [200, 100, 50]);
    expectPixel(pixel(image, 0, 360), [114, 114, 114]);
    expectPixel(pixel(image, 639, 383), [114, 114, 114]);
  });

  it('pads the right side of portrait images', async () => {
    const image = await preprocessImage(await solidPng(390, 844, { r: 0, g: 255, b: 0 }));
    expect(image.dims).toEqual([1, 3, 640, 320]);
    expectPixel(pixel(image, 295, 300), [0, 255, 0]);
    expectPixel(pixel(image, 296, 300), [114, 114, 114]);
  });

  it('keeps stored RGB under transparency, like PIL convert("RGB")', async () => {
    const image = await preprocessImage(await solidPng(1280, 640, { r: 200, g: 100, b: 50, alpha: 0.5 }));
    expectPixel(pixel(image, 300, 150), [200, 100, 50]);
  });

  it('upscales with pixel-center alignment, matching PIL BILINEAR', async () => {
    const row = Buffer.from([0, 100, 200, 40].flatMap((v) => [v, v, v]));
    const png = await sharp(row, { raw: { width: 4, height: 1, channels: 3 } }).png().toBuffer();
    const image = await preprocessImage(png, 8, 8);
    // Expected values are PIL's own output for this row.
    [0, 25, 75, 125, 175, 160, 80, 40].forEach((v, x) => expectPixel(pixel(image, x, 0), [v, v, v]));
  });

  describe('raw pixels', () => {
    it.each([
      ['RGB downscale', 900, 500, 3],
      ['RGBA downscale', 900, 500, 4],
      ['RGB upscale', 130, 211, 3],
      ['RGBA upscale', 130, 211, 4],
      ['RGB at 1:1', 640, 333, 3],
    ] as const)('matches the PNG bit for bit: %s', async (_, width, height, channels) => {
      const raw = noise(width, height, channels);
      const before = Buffer.from(raw.data);
      const actual = await preprocessImage(raw);
      const expected = await preprocessImage(await toPng(raw));
      expect(actual.spec).toEqual(expected.spec);
      expect(actual.dims).toEqual(expected.dims);
      expect(sameBytes(actual.data, expected.data)).toBe(true);
      expect(before.equals(raw.data)).toBe(true);
    });

    it.each([3, 4] as const)('reads a Uint8Array view at an offset, %i channels', async (channels) => {
      const raw = noise(40, 30, channels);
      const bytes = new Uint8Array(raw.data.length + 14).fill(255);
      bytes.set(raw.data, 7);
      const view = bytes.subarray(7, 7 + raw.data.length);
      const { data } = await preprocessImage({ ...raw, data: view });
      expect(sameBytes(data, (await preprocessImage(raw)).data)).toBe(true);
    });

    it.each([
      [{ width: 0 }, /positive integers, got 0x3/],
      [{ height: -3 }, /positive integers/],
      [{ width: 4.5 }, /positive integers/],
      [{ height: NaN }, /positive integers/],
      [{ channels: 1 }, /channels must be 3 or 4, got 1/],
      [{ channels: 4 }, /Expected 48 bytes for a 4x3 raw image with 4 channels, got 36/],
      [{ data: Buffer.alloc(37) }, /Expected 36 bytes/],
    ])('rejects %j', async (override, message) => {
      const raw = { ...noise(4, 3, 3), ...override } as RawImageInput;
      await expect(preprocessImage(raw)).rejects.toThrow(message);
    });
  });

  describe('roi', () => {
    const source = noise(1000, 800, 3);
    const sourcePixel = (x: number, y: number) => [...source.data.subarray((y * 1000 + x) * 3, (y * 1000 + x) * 3 + 3)];

    it('never enlarges a small crop by default', async () => {
      const image = await preprocessImage(source, 640, 32, { roi: [100, 200, 430, 420] });
      expect(image.dims).toEqual([1, 3, 640, 640]);
      expect(image.spec).toMatchObject({ resizedW: 640, origW: 640, crop: [100, 200, 430, 420] });
      expect(image.image).toEqual({ width: 1000, height: 800 });
      expectPixel(pixel(image, 0, 0), sourcePixel(100, 200));
      expectPixel(pixel(image, 329, 219), sourcePixel(429, 419));
      expectPixel(pixel(image, 330, 219), [114, 114, 114]);
      expectPixel(pixel(image, 329, 220), [114, 114, 114]);
    });

    it('pads to roiMinSize before scaling, to keep the training scale', async () => {
      const roi: [number, number, number, number] = [100, 200, 430, 420];
      const { spec } = await preprocessImage(source, 640, 32, { roi, roiMinSize: [960, 640] });
      expect(spec).toMatchObject({ origW: 960, origH: 640, resizedW: 640, resizedH: 427 });
      // A crop larger than the minimum is not padded, and an explicit small minimum may enlarge it.
      const small = await preprocessImage(source, 640, 32, { roi, roiMinSize: [320, 1] });
      expect(small.spec).toMatchObject({ origW: 330, origH: 220, resizedW: 640 });
    });

    it('gives the same tensor for PNG and raw input, and for the whole image', async () => {
      const png = await toPng(source);
      const roi: [number, number, number, number] = [33, 41, 900, 750];
      const [fromPng, fromRaw] = [await preprocessImage(png, 640, 32, { roi }), await preprocessImage(source, 640, 32, { roi })];
      expect(sameBytes(fromPng.data, fromRaw.data)).toBe(true);
      const whole = await preprocessImage(source, 640, 32, { roi: [0, 0, 1000, 800] });
      const plain = await preprocessImage(source);
      expect(sameBytes(whole.data, plain.data)).toBe(true);
    });

    it('clamps to the image and widens to whole pixels', async () => {
      const cropOf = async (roi: [number, number, number, number]) =>
        (await preprocessImage(source, 640, 32, { roi })).spec.crop;
      expect(await cropOf([-50, -10, 5000, 300])).toEqual([0, 0, 1000, 300]);
      expect(await cropOf([10.6, 20.2, 99.1, 40])).toEqual([10, 20, 100, 40]);
    });

    it.each([
      ['outside', [1000, 0, 1200, 100]],
      ['inverted', [200, 100, 100, 200]],
      ['empty', [10, 10, 10, 50]],
      ['NaN', [NaN, 0, 100, 100]],
    ])('rejects a roi that is %s', async (_, roi) => {
      const opts = { roi: roi as [number, number, number, number] };
      await expect(preprocessImage(source, 640, 32, opts)).rejects.toThrow(/has no area inside the 1000x800 image/);
    });

    it.each([[[30000, 30000]], [[1e300, 1e300]]] as [[number, number]][])(
      'refuses to allocate a crop padded to %j',
      async (roiMinSize) => {
        const opts = { roi: [0, 0, 9, 9] as [number, number, number, number], roiMinSize };
        await expect(preprocessImage(source, 640, 32, opts)).rejects.toThrow(/roi padded to .* exceeds/);
      },
    );

    it('rejects a bad roiMinSize, and ignores it without a roi', async () => {
      const roiMinSize: [number, number] = [640, 0];
      await expect(preprocessImage(source, 640, 32, { roi: [0, 0, 9, 9], roiMinSize })).rejects.toThrow(/roiMinSize/);
      expect((await preprocessImage(source, 640, 32, { roiMinSize })).spec).toEqual(computeDynamicCanvas(1000, 800));
    });
  });
});

describe('decodeDetections', () => {
  it('keeps only 3x3 local maxima and maps the box to image pixels', () => {
    const { elements } = decode([
      { role: 'button', gx: 80, gy: 40, score: 0.9 },
      { role: 'button', gx: 81, gy: 41, score: 0.8, size: [1, 1] },
      { role: 'link', gx: 20, gy: 10, score: 0.3 },
    ]);
    expect(elements).toHaveLength(1);
    // Center (80.5, 40.5) * 4 canvas px, box 40x20 canvas px, image is 2x the canvas.
    expect(elements[0]).toMatchObject({
      id: 'e1',
      role: 'button',
      states: [],
      bbox: [604, 304, 684, 344],
      center: [644, 324],
    });
    expect(elements[0].score).toBeCloseTo(0.9);
  });

  it('removes overlapping boxes across roles, keeping the best score', () => {
    const { elements } = decode([
      { role: 'link', gx: 82, gy: 40, score: 0.7 },
      { role: 'button', gx: 80, gy: 40, score: 0.9 },
      { role: 'link', gx: 120, gy: 40, score: 0.6 },
    ]);
    expect(elements.map((el) => [el.id, el.role, el.center[0]])).toEqual([
      ['e1', 'button', 644],
      ['e2', 'link', 964],
    ]);
  });

  it('limits candidates to the best maxDetections', () => {
    const cells = Array.from({ length: 5 }, (_, i) => ({
      role: 'button',
      gx: 10 + i * 25,
      gy: 20,
      score: 0.5 + i * 0.1,
    }));
    const { elements } = decode(cells, [], { maxDetections: 2 });
    expect(elements.map((el) => el.score.toFixed(1))).toEqual(['0.9', '0.8']);
  });

  it('drops boxes that lie entirely in the padding', () => {
    const spec = computeDynamicCanvas(1280, 640); // rows 320..351 are padding
    const raw = rawOutputs([{ role: 'button', gx: 40, gy: 86, score: 0.9, size: [4, 2] }]);
    expect(decodeDetections(raw, manifest, spec).elements).toEqual([]);
  });

  describe('padding', () => {
    it('drops a box whose center is in the padding, even when it reaches into the image', () => {
      const spec = computeDynamicCanvas(1280, 640); // content ends at canvas row 320
      const at = (gy: number) => {
        const raw = rawOutputs([{ role: 'button', gx: 40, gy, score: 0.9, size: [10, 20] }]);
        return decodeDetections(raw, manifest, spec).elements;
      };
      expect(at(80)).toEqual([]); // center row 322
      expect(at(79)).toHaveLength(1); // center row 318
      const raw = rawOutputs([{ role: 'button', gx: 0, gy: 40, score: 0.9 }]);
      raw.reg.fill(-0.1);
      expect(decodeDetections(raw, manifest, spec).elements).toEqual([]);
    });

    it('uses the edges of the crop, not of its padding, with a roi', () => {
      const crop: [number, number, number, number] = [900, 300, 1100, 400]; // 100x50 on the canvas
      const at = (gx: number, gy: number) => {
        const raw = rawOutputs([{ role: 'button', gx, gy, score: 0.9 }]);
        return decodeDetections(raw, manifest, { ...SPEC, crop }).elements;
      };
      expect(at(24, 5)).toMatchObject([{ bbox: [1056, 324, 1100, 364], center: [1078, 344] }]);
      expect(at(25, 5)).toEqual([]);
      expect(at(5, 12)).toEqual([]);
    });

    it('keeps click centers on the last pixel, also in the compact text', () => {
      const raw = rawOutputs([{ role: 'button', gx: 159, gy: 87, score: 0.9, size: [0.05, 0.05] }]);
      raw.reg.fill(0.999);
      const decoded = decodeDetections(raw, manifest, SPEC);
      expect(decoded.elements).toMatchObject([{ center: [1279, 703] }]);
      const text = formatCompactSummary({
        ...decoded,
        lens: manifest,
        image: { width: 1280, height: 704 },
        ortLatencyMs: 0,
        totalLatencyMs: 0,
      });
      expect(text).toContain('@(1279,703)');
    });

    it('handles a 1x1 image', () => {
      const spec = computeDynamicCanvas(1, 1, 640);
      const raw = rawOutputs([{ role: 'button', gx: 80, gy: 80, score: 0.9 }]);
      expect(decodeDetections(raw, manifest, spec).elements).toMatchObject([{ center: [0, 0] }]);
    });
  });

  describe('broken model output', () => {
    const cells: Cell[] = [
      { role: 'button', gx: 40, gy: 40, score: 0.9 },
      { role: 'link', gx: 100, gy: 40, score: 0.8 },
    ];
    const area = 160 * 88;
    const button = 40 * 160 + 40;

    it.each([
      ['hm', button, NaN],
      ['hm', button, Infinity],
      ['wh', button, NaN],
      ['wh', area + button, Infinity],
      ['reg', button, NaN],
      ['reg', area + button, -Infinity],
      ['elemState', 3 * area + button, NaN], // occluded_behind_modal
      ['elemState', 3 * area + button, -Infinity],
    ] as const)('leaves out the element and falls back: %s[%i] = %d', (output, index, value) => {
      const raw = rawOutputs(cells);
      raw[output][index] = value;
      const { elements, needsFallback, fallbackReasons } = decodeDetections(raw, manifest, SPEC);
      expect(elements.map((el) => el.role)).toEqual(['link']);
      expect({ needsFallback, fallbackReasons }).toEqual({
        needsFallback: true,
        fallbackReasons: ['non_finite_output'],
      });
    });

    it.each([NaN, Infinity])('does not activate a screen state of %d', (value) => {
      const raw = rawOutputs(cells);
      raw.screenState[2] = value;
      const result = decodeDetections(raw, manifest, SPEC);
      expect(result.activeScreenStates).toEqual([]);
      expect(result.fallbackReasons).toEqual(['non_finite_output']);
    });

    it.each([[[-10, -5]], [[-10, 5]], [[0, 5]]] as [[number, number]][])('drops a box of size %j', (size) => {
      expect(decode([{ ...cells[0], size }, cells[1]]).elements.map((el) => el.role)).toEqual(['link']);
    });
  });

  describe('truncation by maxDetections', () => {
    const first: Cell = { role: 'button', gx: 20, gy: 40, score: 0.95 };
    const second: Cell = { role: 'button', gx: 60, gy: 40, score: 0.9 };
    const link: Cell = { role: 'link', gx: 100, gy: 40, score: 0.8 };
    const unique = { maxDetections: 1, uniqueRoles: ['button'] };

    it('does not hide a duplicate of a unique role', () => {
      const result = decode([first, second], [], unique);
      expect(result.elements).toHaveLength(1);
      expect(result.truncated).toMatchObject([{ role: 'button', states: [] }]);
      expect(result.needsFallback).toBe(true);
      expect(result.fallbackReasons).toEqual(['truncated_role:button']);
      expect(selectTarget(result, { role: 'button' }).reason).toBe('truncated_role:button');
      expect(selectTarget(result, { role: 'button', allowMultiple: true }).confident).toBe(true);
      expect(selectTarget(result, { role: 'button', minScore: 0.92 }).confident).toBe(true);
      // Two visible ones are still reported as before.
      const three = decode([first, second, { ...second, gx: 140 }], [], { ...unique, maxDetections: 2 });
      expect(three.fallbackReasons).toEqual(['ambiguous_role:button']);
      expect(selectTarget(three, { role: 'button' }).reason).toBe('ambiguous_role:button');
    });

    it('matches states, also of a weaker cut-off element', () => {
      const states = ['active_selected'];
      const cells = [{ ...first, states }, second, { ...second, gx: 140, score: 0.7, states }];
      const result = decode(cells, [], { maxDetections: 1 });
      expect(selectTarget(result, { state: 'active_selected' }).reason).toBe('truncated_state:active_selected');
      const both = { role: 'button', state: 'active_selected' };
      expect(selectTarget(result, both).reason).toBe('truncated_role:button');
      expect(selectTarget(decode(cells.slice(0, 2), [], { maxDetections: 1 }), both).confident).toBe(true);
    });

    it.each<[string, Cell]>([
      ['another role', link],
      ['a box that overlaps the kept one', { ...second, gx: 22 }],
      ['an unconfident duplicate', { ...second, score: 0.45 }],
      ['an occluded duplicate', { ...second, states: ['occluded_behind_modal'] }],
    ])('ignores %s', (_, other) => {
      const result = decode([first, other], [], unique);
      expect(result.fallbackReasons).toEqual([]);
      expect(selectTarget(result, { role: 'button' }).confident).toBe(true);
    });

    it('is absent when nothing was cut off', () => {
      expect(decode([first, link])).not.toHaveProperty('truncated');
    });
  });

  describe('behind-modal suppression', () => {
    const cells: Cell[] = [
      { role: 'button', gx: 80, gy: 40, score: 0.9, states: ['loading_inline'] },
      { role: 'modal_close', gx: 110, gy: 20, score: 0.95 },
      { role: 'link', gx: 10, gy: 10, score: 0.8, states: ['occluded_behind_modal'] },
      { role: 'link', gx: 10, gy: 60, score: 0.7, states: ['occluded_behind_modal'] },
    ];

    it('hides occluded elements but keeps the modal itself interactive', () => {
      const result = decode(cells, ['modal_dimmed']);
      expect(result.activeScreenStates).toEqual(['modal_dimmed']);
      expect(result.elements.map((el) => el.role)).toEqual(['modal_close', 'button']);
      expect(result.elements[1].states).toEqual(['loading_inline']);
      expect(result.suppressedOccluded).toBe(2);
      expect(result.occludedElements.map((el) => el.id)).toEqual(['o1', 'o2']);
    });

    it('hides occluded elements even when modal_dimmed was missed', () => {
      expect(decode(cells).suppressedOccluded).toBe(2);
    });

    it('can be turned off', () => {
      const result = decode(cells, ['modal_dimmed'], { suppressOccluded: false });
      expect(result.elements).toHaveLength(4);
      expect(result.suppressedOccluded).toBe(0);
    });
  });

  describe('needsFallback', () => {
    it('is true when nothing was found, unless the screen is an empty state', () => {
      expect(decode([]).needsFallback).toBe(true);
      expect(decode([], ['empty_state']).needsFallback).toBe(false);
    });

    it('depends on the mean top confidence', () => {
      const weak: Cell[] = [{ role: 'button', gx: 80, gy: 40, score: 0.4 }];
      expect(decode(weak).needsFallback).toBe(true);
      expect(decode(weak, [], { fallbackThreshold: 0.38 }).needsFallback).toBe(false);
      expect(decode([{ ...weak[0], score: 0.9 }]).needsFallback).toBe(false);
    });

    it('says why', () => {
      const button: Cell = { role: 'button', gx: 80, gy: 40, score: 0.4 };
      expect(decode([]).fallbackReasons).toEqual(['no_detections']);
      expect(decode([], ['empty_state']).fallbackReasons).toEqual([]);
      expect(decode([button]).fallbackReasons).toEqual(['low_mean_confidence']);
      expect(decode([{ ...button, score: 0.9 }]).fallbackReasons).toEqual([]);
    });
  });

  describe('required targets', () => {
    const check = (cells: Cell[], opts: Parameters<typeof decode>[2], screenStates?: string[]) => {
      const { needsFallback, fallbackReasons } = decode(cells, screenStates, opts);
      expect(needsFallback).toBe(fallbackReasons.length > 0);
      return fallbackReasons;
    };
    const buttons = Array.from(
      { length: 10 },
      (_, i): Cell => ({ role: 'button', gx: 10 + 14 * i, gy: 40, score: 0.95 }),
    );
    const selected: Cell = {
      role: 'link', gx: 80, gy: 60, score: 0.8, states: ['active_selected'],
    };

    it('falls back when a required state is missing, however confident the other boxes are', () => {
      const requiredStates = ['active_selected'];
      expect(decode(buttons).elements).toHaveLength(10);
      expect(check(buttons, {})).toEqual([]);
      expect(check(buttons, { requiredStates })).toEqual(['missing_state:active_selected']);
      expect(check([...buttons, selected], { requiredStates })).toEqual([]);
    });

    it('checks required and unique roles', () => {
      const [button] = buttons;
      const opts = { requiredRoles: ['button', 'modal_close'], uniqueRoles: ['button'] };
      expect(check(buttons, opts)).toEqual(['missing_role:modal_close', 'ambiguous_role:button']);
      expect(check([button], { requiredRoles: ['button'], uniqueRoles: ['button'] })).toEqual([]);
      // Unique alone allows none.
      expect(check([button], { uniqueRoles: ['link'] })).toEqual([]);
    });

    it('ignores elements below minTargetScore, which defaults to fallbackThreshold', () => {
      const cells = [...buttons, { ...selected, score: 0.45 }];
      const requiredStates = ['active_selected'];
      const missing = ['missing_state:active_selected'];
      expect(check(cells, { requiredStates })).toEqual(missing);
      expect(check(cells, { requiredStates, fallbackThreshold: 0.4 })).toEqual([]);
      expect(check(cells, { requiredStates, minTargetScore: 0.4 })).toEqual([]);
      expect(check(cells, { requiredStates, fallbackThreshold: 0.4, minTargetScore: 0.6 })).toEqual(missing);
      const weakTwin = [buttons[0], { ...buttons[1], score: 0.45 }];
      expect(check(weakTwin, { uniqueRoles: ['button'] })).toEqual([]);
      expect(check(weakTwin, { uniqueRoles: ['button'], minTargetScore: 0.4 })).toEqual(['ambiguous_role:button']);
    });

    it('does not accept an occluded element or an empty screen', () => {
      const hidden = { ...selected, states: ['active_selected', 'occluded_behind_modal'] };
      const opts = { requiredRoles: ['link'], requiredStates: ['active_selected'] };
      const missing = ['missing_role:link', 'missing_state:active_selected'];
      expect(check([...buttons, hidden], opts)).toEqual(missing);
      expect(check([], opts, ['empty_state'])).toEqual(missing);
      expect(check([], opts)).toEqual(['no_detections', ...missing]);
    });
  });
});

describe('selectTarget', () => {
  const obs = decode([
    { role: 'button', gx: 30, gy: 20, score: 0.7 },
    { role: 'button', gx: 80, gy: 20, score: 0.95, states: ['active_selected'] },
    { role: 'link', gx: 30, gy: 60, score: 0.9, states: ['active_selected'] },
    { role: 'modal_close', gx: 80, gy: 60, score: 0.4 },
  ]);
  const refused = (reason: string) => ({ element: null, confident: false, reason });

  it('returns the only confident match', () => {
    const link = obs.elements.find((el) => el.role === 'link');
    expect(selectTarget(obs, { role: 'link' })).toEqual({ element: link, confident: true, reason: null });
    // One element must match both: two buttons and two selected elements still leave one target.
    const both = selectTarget(obs, { role: 'button', state: 'active_selected' });
    expect(both.element?.score).toBeCloseTo(0.95);
  });

  it('refuses a missing or unconfident target instead of substituting another element', () => {
    expect(selectTarget(obs, { role: 'modal_close' })).toEqual(refused('missing_role:modal_close'));
    expect(selectTarget(obs, { state: 'disabled' })).toEqual(refused('missing_state:disabled'));
    expect(selectTarget(obs, { role: 'link', state: 'disabled' })).toEqual(refused('missing_state:disabled'));
    expect(selectTarget(obs, {})).toEqual(refused('no_criteria'));
    expect(selectTarget(obs, { allowMultiple: true })).toEqual(refused('no_criteria'));
    expect(selectTarget(obs, { role: 'modal_close', minScore: 0.3 }).confident).toBe(true);
  });

  it('refuses an ambiguous target unless allowMultiple is set', () => {
    expect(selectTarget(obs, { role: 'button' })).toEqual(refused('ambiguous_role:button'));
    expect(selectTarget(obs, { state: 'active_selected' })).toEqual(refused('ambiguous_state:active_selected'));
    expect(selectTarget(obs, { role: 'button', allowMultiple: true }).element?.score).toBeCloseTo(0.95);
    expect(selectTarget(obs, { role: 'button', minScore: 0.8 }).confident).toBe(true);
  });

  it('refuses when a lower-score rival exists if rejectAmbiguousRivals is enabled', () => {
    // At minScore 0.8 only the 0.95 button qualifies, while the 0.7 button is a lower-score rival.
    expect(selectTarget(obs, { role: 'button', minScore: 0.8, rejectAmbiguousRivals: true })).toEqual(
      refused('ambiguous_role:button'),
    );
    // State criteria still narrow rivals: only one button has active_selected.
    expect(
      selectTarget(obs, {
        role: 'button',
        state: 'active_selected',
        minScore: 0.8,
        rejectAmbiguousRivals: true,
      }).confident,
    ).toBe(true);
    // allowMultiple overrides rejectAmbiguousRivals.
    expect(
      selectTarget(obs, {
        role: 'button',
        minScore: 0.8,
        allowMultiple: true,
        rejectAmbiguousRivals: true,
      }).element?.score,
    ).toBeCloseTo(0.95);
    // When nothing clears minScore, missing_* still wins over rival ambiguity.
    expect(selectTarget(obs, { role: 'modal_close', rejectAmbiguousRivals: true })).toEqual(
      refused('missing_role:modal_close'),
    );
    // Truncated lower-score rivals are also caught.
    const withTruncated = {
      elements: obs.elements.filter((el) => el.role === 'link'),
      truncated: [{ role: 'link', states: [], score: 0.4 }],
    };
    expect(selectTarget(withTruncated, { role: 'link' }).confident).toBe(true);
    expect(selectTarget(withTruncated, { role: 'link', rejectAmbiguousRivals: true })).toEqual(
      refused('truncated_role:link'),
    );
  });
});

describe('formatting', () => {
  const observation = (overrides: Partial<ScreenObservation> = {}): ScreenObservation => ({
    lens: { name: 'pulseboard-webapp', version: '0.1.0' },
    image: { width: 1280, height: 720 },
    ortLatencyMs: 21.23456,
    totalLatencyMs: 28.4123,
    activeScreenStates: ['modal_dimmed', 'toast_visible'],
    screenStateScores: {},
    elements: [
      { id: 'e1', role: 'button', states: ['loading_inline'], center: [640, 412], bbox: [580, 392, 700, 432], score: 0.94 },
      { id: 'e2', role: 'modal_close', states: [], center: [824, 210], bbox: [808, 194, 840, 226], score: 0.96 },
    ],
    occludedElements: [],
    suppressedOccluded: 6,
    needsFallback: false,
    fallbackReasons: [],
    ...overrides,
  });

  it('matches the example in docs/SPEC.md exactly', () => {
    const text = formatCompactSummary(observation());
    expect(text).toBe(`lens: pulseboard-webapp@0.1.0
latency_ms: 28.4
screen: [modal_dimmed, toast_visible]
suppressed_occluded: 6
elements:
  - e1 button [loading_inline] @(640,412) [580,392,700,432] 0.94
  - e2 modal_close @(824,210) [808,194,840,226] 0.96`);
    expect(estimateTokens(text)).toBeLessThan(100);
  });

  it('adds fallback and sub-lens sections only when they apply', () => {
    const sub = observation({
      lens: { name: 'canvas-nodetrail', version: '0.1.0' },
      elements: [{ id: 'e1', role: 'node_1', states: [], center: [50, 60], bbox: [40, 50, 60, 70], score: 0.9 }],
    });
    const text = formatCompactSummary(
      observation({ elements: [], needsFallback: true, subLensResult: sub }),
    );
    expect(text).toContain(`needs_fallback: true
elements: []
sub_lens:
  lens: canvas-nodetrail@0.1.0
  elements:
    - e1 node_1 @(50,60) [40,50,60,70] 0.90`);
    expect(formatCompactSummary(observation({ subLensError: 'no model' }))).toContain(
      'sub_lens_error: no model',
    );
  });

  it('says why a fallback is needed, for each lens on its own', () => {
    const weak = { needsFallback: true, fallbackReasons: ['low_mean_confidence', 'missing_role:tab'] };
    const strong = formatCompactSummary(observation({ subLensResult: observation(weak) }));
    expect(strong).toContain(`sub_lens:
  lens: pulseboard-webapp@0.1.0
  needs_fallback: true
  fallback_reasons: [low_mean_confidence, missing_role:tab]
  elements:
`);
    expect(strong.match(/fallback/g)).toHaveLength(2);
    expect(formatCompactSummary(observation(weak))).toContain(`suppressed_occluded: 6
needs_fallback: true
fallback_reasons: [low_mean_confidence, missing_role:tab]
elements:
`);
    const plain = formatCompactSummary(observation());
    expect(plain).not.toContain('fallback');
    expect(formatCompactSummary(observation({ fallbackReasons: ['ignored'] }))).toBe(plain);
  });

  it('stays small on a realistic 10-element screen', () => {
    const roles = ['button', 'icon_button', 'link', 'text_input', 'tab', 'tab', 'card', 'card', 'menu_item', 'badge_chip'];
    const elements = roles.map((role, i) => {
      const [x, y] = [180 + i * 90, 120 + i * 55];
      return { id: `e${i + 1}`, role, states: i === 4 ? ['active_selected'] : [], center: [x, y] as [number, number], bbox: [x - 60, y - 20, x + 60, y + 20] as [number, number, number, number], score: 0.93 };
    });
    const screen = observation({ activeScreenStates: [], suppressedOccluded: 0, elements });
    // With both center and box, as docs/SPEC.md shows, ten elements cannot fit in 120 tokens.
    expect(estimateTokens(formatCompactSummary(screen))).toBeLessThan(160);
    expect(estimateTokens(formatCompactSummary(screen, { boxes: false }))).toBeLessThan(120);
  });

  it('estimates tokens and savings', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcde')).toBe(2);
    expect(compareToVlmScreenshot('x'.repeat(400))).toEqual({
      tokens: 100,
      vlmTokens: 1500,
      savedTokens: 1400,
      ratio: 15,
    });
  });

  it('rounds numbers in JSON', () => {
    expect(JSON.parse(formatJson(observation())).ortLatencyMs).toBe(21.235);
  });
});

describe('parseManifest', () => {
  it('fills in documented defaults', () => {
    expect(manifest).toMatchObject({ maxSide: 640, outputStride: 4, defaultThreshold: 0.35, subLenses: [] });
  });

  it.each([undefined, 'int8', { mode: 'int8' }, { mode: 'int8', level: 'balanced', calibrationFrames: 64 }])(
    'accepts quantization %j',
    (quantization) => {
      expect(parseManifest({ ...WEBAPP, quantization }).quantization).toEqual(quantization);
    },
  );

  it.each([
    [{ schemaVersion: 2 }, /schemaVersion/],
    [{ roles: [] }, /roles/],
    [{ roles: ['button', 'link', 'button'] }, /"roles" must be unique, got "button" twice/],
    [{ elemStates: ['disabled', 'disabled'] }, /"elemStates" must be unique/],
    [{ screenStates: ['toast_visible', 'toast_visible'] }, /"screenStates" must be unique/],
    [{ defaultThreshold: 35 }, /defaultThreshold/],
    [{ subLenses: [{ triggerScreenState: 'typo', lensDir: '../x' }] }, /typo/],
    [{ subLenses: [{ triggerScreenState: 'toast_visible', lensDir: '../x', roiMinSize: [960] }] }, /roiMinSize/],
    [{ subLenses: [{ triggerScreenState: 'toast_visible', lensDir: '../x', roiMinSize: [960, 0] }] }, /roiMinSize/],
    [{ quantization: 8 }, /quantization/],
    [{ quantization: { level: 'balanced' } }, /quantization/],
    [{ quantization: { mode: 'int8', calibrationFrames: '64' } }, /quantization/],
  ])('rejects %j', (override, message) => {
    expect(() => parseManifest({ ...WEBAPP, ...override })).toThrow(message);
  });
});

describe('readManifest', () => {
  let dir: string;
  const file = () => path.join(dir, 'lens.json');

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'uilens-manifest-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('accepts a leading byte order mark', async () => {
    await writeFile(file(), `\uFEFF${JSON.stringify(WEBAPP)}`);
    expect(await readManifest(dir)).toEqual(manifest);
  });

  it.each(['', '{"name": ', `\uFEFF\uFEFF${JSON.stringify(WEBAPP)}`])(
    'names the file when it is not JSON: %j',
    async (text) => {
      await writeFile(file(), text);
      const error = await readManifest(dir).catch((reason: Error) => reason);
      expect(error).toMatchObject({ cause: expect.any(SyntaxError) });
      const { message } = error as Error;
      expect(message.startsWith(`Invalid lens manifest ${file()}: not valid JSON (`)).toBe(true);
    },
  );

  it('keeps the error of a missing file', async () => {
    await expect(readManifest(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('ONNX Runtime log level', () => {
  let dir: string;
  const initial = ort.env.logLevel;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'uilens-log-level-'));
    await writeFile(path.join(dir, 'lens.json'), JSON.stringify(TINY_LENS_MANIFEST));
    await writeFile(path.join(dir, 'model.onnx'), Buffer.from(TINY_LENS_ONNX_BASE64, 'base64'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    ort.env.logLevel = initial;
    await rm(dir, { recursive: true, force: true });
  });

  /** The level in effect when the engine creates its session, which is when ONNX Runtime reads it. */
  async function levelAtCreate(Engine: typeof UiLensEngine) {
    const create = ort.InferenceSession.create.bind(ort.InferenceSession) as (
      ...args: unknown[]
    ) => Promise<ort.InferenceSession>;
    let level: typeof ort.env.logLevel;
    vi.spyOn(ort.InferenceSession, 'create').mockImplementation((async (...args: unknown[]) => {
      level = ort.env.logLevel;
      return create(...args);
    }) as typeof ort.InferenceSession.create);
    await (await Engine.load(dir, { threads: 1 })).close();
    return level;
  }

  async function importFresh() {
    vi.resetModules();
    return (await import('../engine.js')).UiLensEngine;
  }

  it('raises the default to error before the first session', async () => {
    ort.env.logLevel = 'warning';
    expect(await levelAtCreate(await importFresh())).toBe('error');
  });

  it.each(['verbose', 'fatal'] as const)('keeps %s set before the import', async (level) => {
    ort.env.logLevel = level;
    expect(await levelAtCreate(await importFresh())).toBe(level);
  });

  it('keeps any level set after the import, even the default', async () => {
    const Engine = await importFresh();
    ort.env.logLevel = 'warning';
    expect(await levelAtCreate(Engine)).toBe('warning');
  });
});

describe('UiLensEngine', () => {
  let root: string;
  let screenshot: Buffer;
  const mainDir = () => path.join(root, 'main');

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'uilens-test-'));
    screenshot = await solidPng(1280, 704, { r: 255, g: 255, b: 255 });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function writeLens(name: string, lens: object): Promise<void> {
    await mkdir(path.join(root, name), { recursive: true });
    await writeFile(path.join(root, name, 'lens.json'), JSON.stringify(lens));
  }

  function mockSession(raw: RawDetections) {
    const area = raw.featW * raw.featH;
    const map = (data: Float32Array) => ({ data, dims: [1, data.length / area, raw.featH, raw.featW] });
    return {
      run: vi.fn<LensSession['run']>(async () => ({
        hm: map(raw.hm),
        wh: map(raw.wh),
        reg: map(raw.reg),
        elem_state: map(raw.elemState),
        screen_state: { data: raw.screenState, dims: [1, raw.screenState.length] },
      })),
      release: vi.fn(async () => {}),
    };
  }

  describe('sub-lens cascade', () => {
    const CANVAS = { ...WEBAPP, name: 'canvas-nodetrail', roles: ['node_1', 'node_2'] };
    // The canvas lens also points back at the main lens, to prove lenses cannot loop.
    const withSubLens = (lens: object, lensDir: string) => ({
      ...lens,
      subLenses: [{ triggerScreenState: 'embedded_canvas', lensDir }],
    });

    async function loadCascade(screenStates: string[], opts: EngineOptions = {}, rule: object = {}) {
      const { subLenses, ...lens } = withSubLens(WEBAPP, '../canvas');
      await writeLens('main', { ...lens, subLenses: [{ ...subLenses[0], ...rule }] });
      await writeLens('canvas', withSubLens(CANVAS, '../main'));
      const main = mockSession(rawOutputs([{ role: 'button', gx: 80, gy: 40, score: 0.9 }], screenStates));
      const canvas = mockSession(
        rawOutputs([{ role: 'node_2', gx: 30, gy: 30, score: 0.8 }], ['embedded_canvas'], CANVAS),
      );
      const createSession = vi.fn(async (modelPath: string) =>
        modelPath === path.join(root, 'canvas', 'model.onnx') ? canvas : main,
      );
      return { engine: await UiLensEngine.load(mainDir(), { ...opts, createSession }), createSession, main, canvas };
    }

    it('loads the sub-lens on first trigger, reuses it, and releases it', async () => {
      const { engine, createSession, main, canvas } = await loadCascade(['embedded_canvas']);
      expect(createSession).toHaveBeenCalledTimes(1);

      const observation = await engine.observe(screenshot);
      expect(observation.elements.map((el) => el.role)).toEqual(['button']);
      expect(observation.subLensResult?.lens.name).toBe('canvas-nodetrail');
      expect(observation.subLensResult?.elements.map((el) => el.role)).toEqual(['node_2']);
      expect(observation.subLensResult?.subLensResult).toBeUndefined();
      expect(observation.totalLatencyMs).toBeGreaterThan(observation.subLensResult!.totalLatencyMs);

      await engine.observe(screenshot);
      expect(createSession).toHaveBeenCalledTimes(2);
      expect(canvas.run).toHaveBeenCalledTimes(2);

      await engine.close();
      expect(main.release).toHaveBeenCalledTimes(1);
      expect(canvas.release).toHaveBeenCalledTimes(1);
    });

    it('does not load the sub-lens when its screen state is inactive', async () => {
      const { engine, createSession } = await loadCascade([]);
      expect((await engine.observe(screenshot)).subLensResult).toBeUndefined();
      expect(createSession).toHaveBeenCalledTimes(1);
    });

    it('reports a broken sub-lens and keeps the main result', async () => {
      const { engine } = await loadCascade(['embedded_canvas']);
      await rm(path.join(root, 'canvas', 'lens.json'));
      const observation = await engine.observe(screenshot);
      expect(observation.elements).toHaveLength(1);
      expect(observation.subLensError).toMatch(/ENOENT/);
    });

    // The mock outputs are for a 640x352 canvas, which 1280x704 maps to at half size.
    const roiMinSize: [number, number] = [1280, 704];

    it('gives a sub-lens with the same view the same tensor, and never decodes twice', async () => {
      const { engine, main, canvas } = await loadCascade(['embedded_canvas'], {}, { roiMinSize });
      const input = (session: typeof main) => session.run.mock.lastCall![0].image.data as Float32Array;
      const plain = await engine.observe(screenshot);
      expect(plain.subLensError).toBeUndefined();
      expect(input(canvas)).toBe(input(main));

      const encoded = Buffer.from(screenshot);
      const { run } = main;
      main.run = vi.fn<LensSession['run']>(async (feeds) => {
        encoded.fill(0);
        return run(feeds);
      });
      const subLensRoi: [number, number, number, number] = [600, 100, 930, 420];
      const observation = await engine.observe(encoded, { subLensRoi });
      expect(observation.subLensError).toBeUndefined();
      const crop = await preprocessImage(screenshot, 640, 32, { roi: subLensRoi, roiMinSize });
      expect(sameBytes(input(canvas), crop.data)).toBe(true);
    });

    it('sends subLensRoi to the sub-lens only', async () => {
      const { engine, main, canvas } = await loadCascade(['embedded_canvas']);
      const full = await engine.observe(screenshot);
      const { subLensResult: sub, ...rest } = await engine.observe(screenshot, {
        subLensRoi: [600, 100, 930, 360],
        subLensRoiMinSize: roiMinSize,
      });
      expect(rest.elements).toEqual(full.elements);
      const inputs = (session: typeof main) => session.run.mock.calls.map(([feeds]) => feeds.image.data as Float32Array);
      expect(sameBytes(inputs(main)[1], inputs(main)[0])).toBe(true);
      expect(sameBytes(inputs(canvas)[1], inputs(canvas)[0])).toBe(false);
      const [before] = full.subLensResult!.elements;
      expect(before).toMatchObject({ bbox: [204, 224, 284, 264], center: [244, 244] });
      // Same place on the crop, moved by its corner and cut off at its bottom edge.
      expect(sub!.elements[0]).toMatchObject({ bbox: [804, 324, 884, 360], center: [844, 342] });
      expect(sub!.image).toEqual({ width: 1280, height: 704 });
    });

    it('uses roiMinSize from the sub-lens rule, unless the caller sets one', async () => {
      const { engine, canvas } = await loadCascade(['embedded_canvas'], {}, { roiMinSize });
      const subLensRoi: [number, number, number, number] = [600, 100, 930, 420];
      const canvasDims = () => canvas.run.mock.lastCall![0].image.dims;
      expect((await engine.observe(screenshot, { subLensRoi })).subLensError).toBeUndefined();
      expect(canvasDims()).toEqual([1, 3, 352, 640]);
      await engine.observe(screenshot, { subLensRoi, subLensRoiMinSize: [640, 640] });
      expect(canvasDims()).toEqual([1, 3, 640, 640]);
    });

    it('gives the sub-lens the main roi, but not its roiMinSize', async () => {
      const { engine, canvas } = await loadCascade(['embedded_canvas']);
      await engine.observe(screenshot, { roi: [600, 100, 930, 420], roiMinSize });
      const { data, dims } = canvas.run.mock.lastCall![0].image;
      const crop = await preprocessImage(screenshot, 640, 32, { roi: [600, 100, 930, 420] });
      expect(dims).toEqual(crop.dims);
      expect(sameBytes(data as Float32Array, crop.data)).toBe(true);
    });

    it('keeps the main result when subLensRoi is outside the image', async () => {
      const { engine } = await loadCascade(['embedded_canvas']);
      const observation = await engine.observe(screenshot, { subLensRoi: [2000, 0, 2100, 100] });
      expect(observation.elements).toHaveLength(1);
      expect(observation.subLensError).toMatch(/has no area/);
    });

    it('shares a failed sub-lens with frames that waited for it, but not with later ones', async () => {
      const { engine, main, canvas } = await loadCascade(['embedded_canvas'], { skipIdentical: true });
      await rm(path.join(root, 'canvas', 'lens.json'));
      for (const o of await Promise.all([engine.observe(screenshot), engine.observe(screenshot)])) {
        expect(o.subLensError).toMatch(/ENOENT/);
        expect(o.elements).toHaveLength(1);
      }
      expect(main.run).toHaveBeenCalledTimes(1);
      await writeLens('canvas', CANVAS);
      const [first, second] = await Promise.all([engine.observe(screenshot), engine.observe(screenshot)]);
      expect(first.frameSkipped).toBeUndefined();
      expect(second).toMatchObject({ frameSkipped: true, subLensResult: { frameSkipped: true, ortLatencyMs: 0 } });
      expect(second.subLensResult!.elements).toEqual(first.subLensResult!.elements);
      expect([main.run, canvas.run].map((run) => run.mock.calls.length)).toEqual([2, 1]);
    });

    it('skips an identical frame with its sub-lens, but retries a failed sub-lens', async () => {
      const { engine, main, canvas } = await loadCascade(['embedded_canvas'], { skipIdentical: true });
      const manifestFile = path.join(root, 'canvas', 'lens.json');
      await rm(manifestFile);
      expect((await engine.observe(screenshot)).subLensError).toMatch(/ENOENT/);
      await writeLens('canvas', CANVAS);
      const first = await engine.observe(screenshot);
      expect(first.frameSkipped).toBeUndefined();
      expect(first.subLensResult?.elements).toHaveLength(1);
      const second = await engine.observe(screenshot);
      const skipped = { frameSkipped: true, ortLatencyMs: 0 };
      expect(second).toMatchObject({ ...skipped, subLensResult: { ...skipped, totalLatencyMs: 0 } });
      expect(second.subLensResult!.elements).toEqual(first.subLensResult!.elements);
      expect(main.run).toHaveBeenCalledTimes(2);
      expect(canvas.run).toHaveBeenCalledTimes(1);
    });
  });

  describe('skipIdentical', () => {
    async function loadMain(opts: EngineOptions = { skipIdentical: true }) {
      await writeLens('main', WEBAPP);
      const session = mockSession(rawOutputs([{ role: 'button', gx: 80, gy: 40, score: 0.9 }]));
      const engine = await UiLensEngine.load(mainDir(), { ...opts, createSession: async () => session });
      return { engine, run: session.run };
    }

    it('is off by default', async () => {
      const { engine, run } = await loadMain({});
      await engine.observe(screenshot);
      expect(await engine.observe(screenshot)).not.toHaveProperty('frameSkipped');
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('returns the earlier result for the same bytes, from a buffer or a file', async () => {
      const { engine, run } = await loadMain();
      const file = path.join(root, 'screen.png');
      await writeFile(file, screenshot);
      const first = await engine.observe(screenshot);
      expect(first).not.toHaveProperty('frameSkipped');
      for (const input of [Buffer.from(screenshot), file]) {
        const { totalLatencyMs, ...second } = await engine.observe(input, { threshold: undefined });
        const { totalLatencyMs: _, ...expected } = first;
        expect(second).toEqual({ ...expected, ortLatencyMs: 0, frameSkipped: true });
        expect(totalLatencyMs).toBeGreaterThan(0);
      }
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('runs again when a pixel or the raw image shape changes', async () => {
      const { engine, run } = await loadMain();
      const raw = { data: Buffer.alloc(1280 * 704 * 3), width: 1280, height: 704, channels: 3 as const };
      await engine.observe(raw);
      expect((await engine.observe({ ...raw })).frameSkipped).toBe(true);
      raw.data[12345] = 1;
      expect((await engine.observe(raw)).frameSkipped).toBeUndefined();
      expect(run).toHaveBeenCalledTimes(2);
      // Same bytes, read as 960x704 RGBA: a 640x480 canvas, which the mock does not fit.
      await expect(engine.observe({ ...raw, width: 960, channels: 4 })).rejects.toThrow(/"hm" has shape/);
    });

    it.each([
      { threshold: 0.2 },
      { threshold: Infinity },
      { fallbackThreshold: 0.95 },
      { maxDetections: 1 },
      { iouThreshold: 0.1 },
      { suppressOccluded: false },
      { requiredRoles: ['link'] },
      { requiredStates: ['disabled'] },
      { uniqueRoles: ['button'] },
      { minTargetScore: 0.95 },
      { roi: [0, 0, 1280, 700], roiMinSize: [1280, 704] },
      { roiMinSize: [1280, 704] },
      { subLensRoi: [0, 0, 10, 10] },
      { subLensRoiMinSize: [960, 640] },
    ] as ObserveOptions[])('runs again with %j', async (opts) => {
      const { engine, run } = await loadMain();
      await engine.observe(screenshot);
      expect((await engine.observe(screenshot, opts)).frameSkipped).toBeUndefined();
      expect((await engine.observe(screenshot, opts)).frameSkipped).toBe(true);
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('decides and caches by the options at the call, whatever the caller changes later', async () => {
      const { engine, run } = await loadMain();
      const options = (): Required<Pick<ObserveOptions, 'requiredRoles' | 'requiredStates' | 'uniqueRoles' | 'roi' | 'roiMinSize'>> => ({
        requiredRoles: ['link'],
        requiredStates: ['disabled'],
        uniqueRoles: ['button'],
        roi: [0, 0, 1280, 704],
        roiMinSize: [1280, 704],
      });
      const file = path.join(root, 'screen.png');
      await writeFile(file, screenshot);
      const opts: ObserveOptions & ReturnType<typeof options> = options();
      const pending = engine.observe(file, opts);
      opts.requiredRoles[0] = 'button';
      opts.requiredStates.length = 0;
      opts.uniqueRoles.push('link');
      opts.roi[2] = 10;
      opts.roiMinSize[0] = 1;
      opts.threshold = 0.99;
      const expected = { fallbackReasons: ['missing_role:link', 'missing_state:disabled'] };
      const first = await pending;
      expect(first).toMatchObject({ ...expected, elements: [{ role: 'button' }] });
      expect(await engine.observe(file, options())).toMatchObject({ ...expected, frameSkipped: true });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('is not affected by changes to a returned result', async () => {
      const { engine } = await loadMain();
      const first = await engine.observe(screenshot);
      const elements = structuredClone(first.elements);
      for (let i = 0; i < 2; i++) {
        first.elements[0].bbox[0] = -1;
        first.elements.push(first.elements[0]);
        const next = await engine.observe(screenshot);
        expect(next.elements).toEqual(elements);
        Object.assign(first, next);
      }
    });

    /** Observes 1280x704 RGB frames filled with these values and returns the ones still remembered. */
    async function remembered(maxRecentBytes: number, fills: number[]): Promise<number[]> {
      const { engine } = await loadMain({ skipIdentical: true, maxRecentBytes });
      const cache = engine as unknown as { recent: { bytes: Buffer }[]; recentBytes: number };
      for (const fill of fills) {
        const data = Buffer.alloc(1280 * 704 * 3, fill);
        await engine.observe({ data, width: 1280, height: 704, channels: 3 });
        expect(cache.recentBytes).toBe(cache.recent.length * data.length);
        expect(cache.recentBytes).toBeLessThanOrEqual(maxRecentBytes);
      }
      const kept = cache.recent.map(({ bytes }) => bytes[0]);
      await engine.close();
      expect(cache).toMatchObject({ recent: [], recentBytes: 0 });
      return kept;
    }

    it('keeps at most maxRecentBytes of input, dropping the oldest frames first', async () => {
      const frame = 1280 * 704 * 3;
      const see = (max: number) => remembered(max, [1, 2, 3, 2, 4, 5]);
      expect(await see(frame * 4)).toEqual([3, 2, 4, 5]);
      expect(await see(frame * 3 - 1)).toEqual([4, 5]);
      expect(await see(frame)).toEqual([5]);
      expect(await see(frame - 1)).toEqual([]);
      expect(await see(0)).toEqual([]);
      expect(await see(Infinity)).toEqual([3, 2, 4, 5]);
    });

    it('keeps at most 32 MiB by default', async () => {
      // 13.75 MiB each, so two fit.
      const data = (fill: number) => Buffer.alloc(2560 * 1408 * 4, fill);
      const { engine } = await loadMain();
      const see = async (fill: number) =>
        (await engine.observe({ data: data(fill), width: 2560, height: 1408, channels: 4 })).frameSkipped ?? false;
      for (const fill of [1, 2, 3]) expect(await see(fill)).toBe(false);
      expect([await see(2), await see(3), await see(1)]).toEqual([true, true, false]);
    });

    describe('concurrent frames', () => {
      const SKIPPED = { frameSkipped: true, ortLatencyMs: 0 };
      const rawFrame = (fill: number): RawImageInput & { data: Buffer } => ({
        data: Buffer.alloc(1280 * 704 * 4, fill), width: 1280, height: 704, channels: 4,
      });
      const inFlight = (engine: UiLensEngine) => (engine as unknown as { inFlight: { bytes: Buffer }[] }).inFlight;
      const burst = <T>(count: number, call: () => Promise<T>) => Promise.all(Array.from({ length: count }, call));

      it('runs the model once for 16 identical frames, with independent results', async () => {
        const { engine, run } = await loadMain();
        const file = path.join(root, 'screen.png');
        await writeFile(file, screenshot);
        const observations = await burst(16, () => engine.observe(Buffer.from(screenshot)));
        expect(run).toHaveBeenCalledTimes(1);
        const [first, ...others] = observations;
        expect(first).not.toHaveProperty('frameSkipped');
        expect(first.elements).toHaveLength(1);
        for (const other of others) {
          expect(other).toEqual({ ...first, ...SKIPPED, totalLatencyMs: other.totalLatencyMs });
          expect(other.totalLatencyMs).toBeGreaterThan(0);
        }
        expect(new Set(observations.map((o) => o.elements[0].bbox)).size).toBe(16);
        first.elements[0].bbox[0] = others[0].elements[0].bbox[0] = -1;
        expect((await engine.observe(file)).elements).toEqual(others[1].elements);
        expect(run).toHaveBeenCalledTimes(1);
        expect(inFlight(engine)).toEqual([]);
      });

      it('runs every frame when skipIdentical is off', async () => {
        const { engine, run } = await loadMain({});
        for (const o of await burst(4, () => engine.observe(screenshot))) expect(o).not.toHaveProperty('frameSkipped');
        expect(run).toHaveBeenCalledTimes(4);
      });

      it('runs frames with other bytes, options or raw shape on their own', async () => {
        const { engine, run } = await loadMain();
        const changed = rawFrame(9);
        changed.data[changed.data.length - 2] ^= 1;
        const observations = await Promise.all([
          engine.observe(rawFrame(9)),
          engine.observe(changed),
          engine.observe(rawFrame(9), { threshold: 0.95 }),
          engine.observe(rawFrame(9), { roi: [0, 0, 1280, 700], roiMinSize: [1280, 704] }),
          // The same bytes as a 640x352 canvas of another shape.
          engine.observe({ ...rawFrame(9), width: 2560, height: 352 }).catch((error: Error) => error.message),
          engine.observe(rawFrame(9)),
        ]);
        expect(observations.map((o) => (typeof o === 'string' ? 'error' : (o.frameSkipped ?? false)))).toEqual(
          [false, false, false, false, 'error', true],
        );
        expect(run).toHaveBeenCalledTimes(5);
        expect((observations[2] as ScreenObservation).elements).toEqual([]);
      });

      it('is not affected by a caller that overwrites its buffer right away', async () => {
        const { engine, run } = await loadMain();
        const reused = rawFrame(50);
        const first = engine.observe(reused);
        reused.data.fill(200);
        const second = engine.observe(reused);
        const twin = engine.observe(rawFrame(50));
        reused.data.fill(0);
        expect((await Promise.all([first, second, twin])).map((o) => o.frameSkipped ?? false)).toEqual([false, false, true]);
        expect(run).toHaveBeenCalledTimes(2);
        const tensors = run.mock.calls.map(([feeds]) => feeds.image.data as Float32Array);
        for (const [i, fill] of [50, 200].entries()) {
          expect(tensors.some((t) => sameBytes(t.subarray(0, 1), Float32Array.of(normalize(fill, 0))))).toBe(true);
          expect((await engine.observe(rawFrame(fill))).frameSkipped, `frame ${i}`).toBe(true);
        }
        expect((await engine.observe(rawFrame(0))).frameSkipped).toBeUndefined();
      });

      it('matches running frames by their options at the call', async () => {
        const { engine, run } = await loadMain();
        const opts = { uniqueRoles: ['button'], requiredRoles: ['link'] };
        const first = engine.observe(screenshot, opts);
        opts.requiredRoles[0] = 'button';
        const changed = engine.observe(screenshot, opts);
        opts.requiredRoles[0] = 'dialog';
        const twin = engine.observe(screenshot, { uniqueRoles: ['button'], requiredRoles: ['link'] });
        const observations = await Promise.all([first, changed, twin]);
        expect(observations.map((o) => o.fallbackReasons)).toEqual([['missing_role:link'], [], ['missing_role:link']]);
        expect(observations.map((o) => o.frameSkipped ?? false)).toEqual([false, false, true]);
        expect(run).toHaveBeenCalledTimes(2);
      });

      it('shares an error with the frames that waited, then runs again', async () => {
        const { engine, run } = await loadMain();
        run.mockRejectedValueOnce(new Error('out of memory'));
        const results = await Promise.allSettled(Array.from({ length: 4 }, () => engine.observe(screenshot)));
        expect(results.map((r) => r.status === 'rejected' && r.reason.message)).toEqual(Array(4).fill('out of memory'));
        expect(run).toHaveBeenCalledTimes(1);
        expect(inFlight(engine)).toEqual([]);
        expect((await engine.observe(screenshot)).frameSkipped).toBeUndefined();
        expect((await engine.observe(screenshot)).frameSkipped).toBe(true);
        expect(run).toHaveBeenCalledTimes(2);
      });

      it('holds at most maxRecentBytes of running frames, and none of a larger one', async () => {
        const { length } = rawFrame(0).data;
        const large = await loadMain({ skipIdentical: true, maxRecentBytes: length - 1 });
        const pair = burst(2, () => large.engine.observe(rawFrame(1)));
        expect(inFlight(large.engine)).toEqual([]);
        for (const o of await pair) expect(o).not.toHaveProperty('frameSkipped');
        expect(large.run).toHaveBeenCalledTimes(2);

        const { engine, run } = await loadMain({ skipIdentical: true, maxRecentBytes: 2 * length });
        // Only the two frames that finish last are remembered, so the third one must not finish first.
        const answer = run.getMockImplementation()!;
        let finishThird = () => {};
        const othersDone = new Promise<void>((resolve) => (finishThird = resolve));
        run.mockImplementation(async (feeds) => {
          if (feeds.image.data[0] === Math.fround(normalize(3, 0))) await othersDone;
          return answer(feeds);
        });
        const frames = [1, 2, 3, 3, 1].map((fill) => engine.observe(rawFrame(fill)));
        expect(inFlight(engine).map(({ bytes }) => bytes[0])).toEqual([1, 2]);
        await Promise.all(frames.slice(0, 2));
        finishThird();
        expect((await Promise.all(frames)).map((o) => o.frameSkipped ?? false)).toEqual([false, false, false, false, true]);
        expect(run).toHaveBeenCalledTimes(4);
        // A frame there was no room for is still remembered once it is done.
        expect((await engine.observe(rawFrame(3))).frameSkipped).toBe(true);
      });

      it('lets waiting frames finish before close releases the session', async () => {
        const { engine, run } = await loadMain();
        const frames = burst(3, () => engine.observe(screenshot));
        await engine.close();
        expect((await frames).map((o) => o.elements.length)).toEqual([1, 1, 1]);
        expect(run).toHaveBeenCalledTimes(1);
        expect(engine).toMatchObject({ inFlight: [], recent: [], recentBytes: 0 });
        await expect(engine.observe(screenshot)).rejects.toThrow(/closed/);
      });
    });

    it.each([-1, NaN])('rejects maxRecentBytes %d', async (maxRecentBytes) => {
      await expect(loadMain({ skipIdentical: true, maxRecentBytes })).rejects.toThrow(/maxRecentBytes/);
    });

    it('forgets the least recently seen of more than four frames, and errors', async () => {
      const { engine } = await loadMain();
      const see = async (threshold: number) =>
        (await engine.observe(screenshot, { threshold })).frameSkipped ?? false;
      for (const threshold of [0.1, 0.2, 0.3, 0.4]) expect(await see(threshold)).toBe(false);
      expect(await see(0.1)).toBe(true);
      expect(await see(0.5)).toBe(false);
      expect(await see(0.1)).toBe(true);
      expect(await see(0.2)).toBe(false);
      const bad = { roi: [0, 0, 0, 0] as [number, number, number, number] };
      for (let i = 0; i < 2; i++) await expect(engine.observe(screenshot, bad)).rejects.toThrow(/no area/);
      await engine.close();
      await expect(engine.observe(screenshot, { threshold: 0.1 })).rejects.toThrow(/closed/);
    });
  });

  it('maps boxes found in a roi back to the full screen', async () => {
    await writeLens('main', TINY_LENS_MANIFEST);
    await writeFile(path.join(mainDir(), 'model.onnx'), Buffer.from(TINY_LENS_ONNX_BASE64, 'base64'));
    const image = { data: Buffer.alloc(1600 * 1200 * 3), width: 1600, height: 1200, channels: 3 as const };
    const paint = (left: number, top: number, size: number, channel: number) => {
      for (let y = top; y < top + size; y++) {
        for (let x = left; x < left + size; x++) image.data[(y * 1600 + x) * 3 + channel] = 255;
      }
    };
    paint(1000, 700, 4, 0);
    paint(1200, 804, 4, 2);
    const engine = await UiLensEngine.load(mainDir(), { threads: 1 });
    const observation = await engine.observe(image, { roi: [900, 600, 1230, 820] });
    // At half size, an aligned 8 px square fills one 4 px cell and boxes come out twice as large.
    paint(996, 696, 8, 0);
    const half = await engine.observe(image, { roi: [900, 600, 1230, 820], roiMinSize: [1280, 640] });
    await engine.close();

    // Offsets as in the test below, except where the crop cuts the box off.
    const byRole = Object.fromEntries(observation.elements.map((el) => [el.role, el]));
    expect(byRole.button).toMatchObject({ bbox: [982, 692, 1022, 712], center: [1002, 702] });
    expect(byRole.link).toMatchObject({ bbox: [1182, 796, 1222, 816], center: [1202, 806] });
    expect(observation.image).toEqual({ width: 1600, height: 1200 });
    const button = half.elements.find((el) => el.role === 'button');
    expect(button?.bbox).toEqual([960, 680, 1040, 720]);
  });

  describe('command line', () => {
    let exitCode: typeof process.exitCode;
    beforeEach(() => {
      exitCode = process.exitCode;
      process.exitCode = undefined;
    });
    afterEach(() => {
      process.exitCode = exitCode;
      vi.restoreAllMocks();
    });

    /** Runs the real `cli.ts`, which starts on import, until it prints. */
    async function runCli(...args: string[]) {
      vi.resetModules();
      vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'uilens', ...args]);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await import('../cli.js');
      await vi.waitFor(() => expect(log.mock.calls.length + error.mock.calls.length).toBeGreaterThan(0), 5000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const text = (spy: typeof log) => spy.mock.calls.map(([line]) => line).join('\n');
      return { stdout: text(log), stderr: text(error), code: process.exitCode ?? 0 };
    }

    it('prints help and exits with 0', async () => {
      const { stdout, stderr, code } = await runCli('--help');
      expect(stdout).toMatch(/--roi .*--target-role/);
      expect([stderr, code]).toEqual(['', 0]);
    });

    it.each([
      ['--nope'],
      ['--roi', '1,2,3'],
      ['--roi', '1,,3,4'],
      ['--roi', '1,2,x,4'],
      ['--roi', '5,2,3,4'],
    ])('exits with 2 on %s %s', async (...flags) => {
      const { stdout, stderr, code } = await runCli('observe', 'a.png', '--lens', 'x', ...flags.filter(Boolean));
      expect([stdout, code]).toEqual(['', 2]);
      expect(stderr).toMatch(/--(roi must be|nope)/);
    });

    it('observes a roi and picks the target', async () => {
      await writeLens('main', TINY_LENS_MANIFEST);
      await writeFile(path.join(mainDir(), 'model.onnx'), Buffer.from(TINY_LENS_ONNX_BASE64, 'base64'));
      const file = path.join(root, 'screen.png');
      const red = await solidPng(4, 4, { r: 255, g: 0, b: 0 });
      await sharp({ create: { width: 640, height: 320, channels: 3, background: { r: 0, g: 0, b: 0 } } })
        .composite([{ input: red, left: 200, top: 100 }, { input: red, left: 400, top: 200 }])
        .png()
        .toFile(file);
      const observe = (...flags: string[]) => runCli('observe', file, '--lens', mainDir(), '--target-role', 'button', ...flags);

      expect((await observe()).stdout).toContain('target: none (ambiguous_role:button)');
      vi.restoreAllMocks();
      const { stdout, code } = await observe('--roi', '160,80,320,160');
      expect(stdout).toMatch(/target: e1 button @\(202,102\) \d\.\d\d$/);
      expect(code).toBe(0);
      vi.restoreAllMocks();
      const json = JSON.parse((await observe('--roi', '160,80,320,160', '--format', 'json')).stdout);
      expect(json.targetSelection).toMatchObject({ confident: true, element: { id: 'e1' } });
    });
  });

  it('rejects a model whose outputs do not match the manifest', async () => {
    await writeLens('main', { ...WEBAPP, roles: ['button'] });
    const engine = await UiLensEngine.load(mainDir(), {
      createSession: async () => mockSession(rawOutputs([])),
    });
    await expect(engine.observe(screenshot)).rejects.toThrow(
      /"hm" has shape \[1, 3, 88, 160\], expected float32 \[1, 1, 88, 160\]/,
    );
  });

  it('runs a real ONNX model from an image file', async () => {
    await writeLens('main', TINY_LENS_MANIFEST);
    await writeFile(path.join(mainDir(), 'model.onnx'), Buffer.from(TINY_LENS_ONNX_BASE64, 'base64'));
    const cell = (background: Rgb) => solidPng(4, 4, background);
    const file = path.join(root, 'screen.png');
    await sharp({ create: { width: 640, height: 300, channels: 3, background: { r: 0, g: 0, b: 0 } } })
      .composite([
        { input: await cell({ r: 255, g: 0, b: 0 }), left: 200, top: 100 },
        { input: await cell({ r: 0, g: 0, b: 255 }), left: 400, top: 200 },
      ])
      .png()
      .toFile(file);

    const engine = await UiLensEngine.load(mainDir(), { threads: 1 });
    const observation = await engine.observe(file);
    await engine.close();

    const byRole = Object.fromEntries(observation.elements.map((el) => [el.role, el]));
    expect(observation.elements).toHaveLength(2);
    expect(byRole.button).toMatchObject({ bbox: [182, 92, 222, 112], states: ['disabled'] });
    expect(byRole.link).toMatchObject({ bbox: [382, 192, 422, 212], states: ['disabled'] });
    expect(observation.image).toEqual({ width: 640, height: 300 });
    expect(observation.ortLatencyMs).toBeGreaterThan(0);
  });
});
