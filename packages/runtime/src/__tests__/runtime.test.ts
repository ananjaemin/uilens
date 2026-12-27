import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  selectTarget,
  unmapBox,
  type LensSession,
  type RawDetections,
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

  it.each([
    [{ schemaVersion: 2 }, /schemaVersion/],
    [{ roles: [] }, /roles/],
    [{ defaultThreshold: 35 }, /defaultThreshold/],
    [{ subLenses: [{ triggerScreenState: 'typo', lensDir: '../x' }] }, /typo/],
  ])('rejects %j', (override, message) => {
    expect(() => parseManifest({ ...WEBAPP, ...override })).toThrow(message);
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

    async function loadCascade(screenStates: string[]) {
      await writeLens('main', withSubLens(WEBAPP, '../canvas'));
      await writeLens('canvas', withSubLens(CANVAS, '../main'));
      const main = mockSession(rawOutputs([{ role: 'button', gx: 80, gy: 40, score: 0.9 }], screenStates));
      const canvas = mockSession(
        rawOutputs([{ role: 'node_2', gx: 30, gy: 30, score: 0.8 }], ['embedded_canvas'], CANVAS),
      );
      const createSession = vi.fn(async (modelPath: string) =>
        modelPath === path.join(root, 'canvas', 'model.onnx') ? canvas : main,
      );
      return { engine: await UiLensEngine.load(mainDir(), { createSession }), createSession, main, canvas };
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
