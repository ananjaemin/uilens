import { isDeepStrictEqual } from 'node:util';
import sharp from 'sharp';
import { isSize } from './manifest.js';
import type { BBox, CanvasSpec, ImageInput, ObserveOptions, RawImageInput } from './types.js';

const PAD = 114;
/** Largest padded `roi` crop, about 200 MB of RGB. */
const MAX_ROI_PIXELS = 2 ** 26;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/** Normalized float for every possible uint8 value, per RGB channel. */
const NORMALIZED = MEAN.map((mean, c) =>
  Float32Array.from({ length: 256 }, (_, v) => (v / 255 - mean) / STD[c]),
);

export interface PreprocessedImage {
  /** Normalized RGB, NCHW. */
  data: Float32Array;
  dims: [1, 3, number, number];
  spec: CanvasSpec;
  /** Size of the whole input image, whatever the `roi`. */
  image: { width: number; height: number };
}

/** Stored pixels, 3 (RGB) or 4 (RGB and an ignored alpha) bytes each. */
interface Pixels {
  data: Buffer;
  width: number;
  height: number;
  channels: 3 | 4;
}

type PreprocessOptions = Pick<ObserveOptions, 'roi' | 'roiMinSize'>;

export function computeDynamicCanvas(
  origW: number,
  origH: number,
  maxSide = 640,
  stride = 32,
): CanvasSpec {
  const scale = maxSide / Math.max(origW, origH);
  const resizedW = Math.max(1, Math.round(origW * scale));
  const resizedH = Math.max(1, Math.round(origH * scale));
  return {
    origW,
    origH,
    resizedW,
    resizedH,
    canvasW: Math.max(stride, Math.ceil(resizedW / stride) * stride),
    canvasH: Math.max(stride, Math.ceil(resizedH / stride) * stride),
  };
}

export async function preprocessImage(
  input: ImageInput,
  maxSide = 640,
  stride = 32,
  opts: PreprocessOptions = {},
): Promise<PreprocessedImage> {
  const image = await readPixels(input);
  return toTensor(image, planCanvas(image, maxSide, stride, opts));
}

/**
 * `preprocessImage` for several lenses looking at one image: decodes it only once, and returns the
 * previous result again when it would be the same.
 */
export function sharedPreprocessor(input: ImageInput) {
  let pixels: Promise<Pixels> | undefined;
  let previous: PreprocessedImage | undefined;
  return async (
    maxSide: number,
    stride: number,
    opts: PreprocessOptions,
  ): Promise<PreprocessedImage> => {
    pixels ??= readPixels(input);
    const image = await pixels;
    const spec = planCanvas(image, maxSide, stride, opts);
    // The canvas spec is all that `toTensor` depends on besides the pixels.
    if (!previous || !isDeepStrictEqual(previous.spec, spec)) previous = await toTensor(image, spec);
    return previous;
  };
}

function planCanvas(
  image: Pixels,
  maxSide: number,
  stride: number,
  { roi, roiMinSize = [maxSide, maxSide] }: PreprocessOptions,
): CanvasSpec {
  if (!roi) return computeDynamicCanvas(image.width, image.height, maxSide, stride);
  const crop = toPixelBox(roi, image);
  if (!isSize(roiMinSize)) throw new Error('roiMinSize must be two positive integers');
  const width = Math.max(crop[2] - crop[0], roiMinSize[0]);
  const height = Math.max(crop[3] - crop[1], roiMinSize[1]);
  if (width * height > MAX_ROI_PIXELS) {
    throw new Error(
      `roi padded to ${width}x${height} exceeds ${MAX_ROI_PIXELS} pixels, use a smaller roi or roiMinSize`,
    );
  }
  return { ...computeDynamicCanvas(width, height, maxSide, stride), crop };
}

async function toTensor(image: Pixels, spec: CanvasSpec): Promise<PreprocessedImage> {
  const { origW, origH, resizedW, resizedH, canvasW, canvasH } = spec;
  let data: Float32Array;
  if (origW === resizedW && origH === resizedH) {
    data = normalizeUnscaled(image, spec);
  } else {
    const source = spec.crop ? cropAndPad(image, spec.crop, origW, origH) : await dropAlpha(image);
    const upscaling = resizedW > origW || resizedH > origH;
    data = normalize(upscaling ? upscaleAndPad(source, spec) : await downscaleAndPad(source, spec), spec);
  }
  const { width, height } = image;
  return { data, dims: [1, 3, canvasH, canvasW], spec, image: { width, height } };
}

function normalize(rgb: Buffer, { canvasW, canvasH }: CanvasSpec): Float32Array {
  const area = canvasW * canvasH;
  if (rgb.length !== area * 3) {
    throw new Error(`Expected ${area * 3} RGB bytes for ${canvasW}x${canvasH}, got ${rgb.length}`);
  }
  const data = new Float32Array(area * 3);
  const [red, green, blue] = NORMALIZED;
  for (let i = 0, p = 0; i < area; i++, p += 3) {
    data[i] = red[rgb[p]];
    data[area + i] = green[rgb[p + 1]];
    data[2 * area + i] = blue[rgb[p + 2]];
  }
  return data;
}

/** Reads only the pixels in view, straight into the padded tensor. For a canvas at 1:1 scale. */
function normalizeUnscaled(image: Pixels, { canvasW, canvasH, crop }: CanvasSpec): Float32Array {
  const { data: source, width, height, channels } = image;
  const [x1, y1, x2, y2] = crop ?? [0, 0, width, height];
  const area = canvasW * canvasH;
  const data = new Float32Array(area * 3);
  const [red, green, blue] = NORMALIZED;
  NORMALIZED.forEach((channel, c) => data.fill(channel[PAD], c * area, (c + 1) * area));
  for (let y = y1; y < y2; y++) {
    let from = (y * width + x1) * channels;
    const row = (y - y1) * canvasW;
    for (let to = row; to < row + x2 - x1; to++, from += channels) {
      data[to] = red[source[from]];
      data[area + to] = green[source[from + 1]];
      data[2 * area + to] = blue[source[from + 2]];
    }
  }
  return data;
}

export function isRawImage(input: ImageInput): input is RawImageInput {
  return typeof input !== 'string' && 'data' in input;
}

async function readPixels(input: ImageInput): Promise<Pixels> {
  if (isRawImage(input)) return readRawImage(input);
  // Match PIL's `convert("RGB")`, which uses stored pixel values as they are:
  // - ignore the ICC profile (macOS screenshots embed Display P3)
  // - drop alpha before resizing, because sharp premultiplies when it resizes RGBA
  const { data, info } = await sharp(input, { ignoreIcc: true })
    .removeAlpha()
    .toColorspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: 3 };
}

function readRawImage({ data, width, height, channels }: RawImageInput): Pixels {
  if (!isSize([width, height])) {
    throw new Error(`Raw image width and height must be positive integers, got ${width}x${height}`);
  }
  if (channels !== 3 && channels !== 4) {
    throw new Error(`Raw image channels must be 3 or 4, got ${channels}`);
  }
  const expected = width * height * channels;
  if (data.byteLength !== expected) {
    throw new Error(
      `Expected ${expected} bytes for a ${width}x${height} raw image with ${channels} channels, ` +
        `got ${data.byteLength}`,
    );
  }
  return { data: Buffer.from(data.buffer, data.byteOffset, data.byteLength), width, height, channels };
}

/**
 * Must stay a separate step before resizing: in one pipeline, sharp resizes first and blends the
 * colors of translucent pixels with their alpha.
 */
async function dropAlpha({ data, ...raw }: Pixels): Promise<Buffer> {
  return raw.channels === 3 ? data : sharp(data, { raw }).removeAlpha().raw().toBuffer();
}

/** The whole pixels that `roi` touches inside the image. */
function toPixelBox(roi: BBox, { width, height }: Pixels): BBox {
  const [x1, y1] = [Math.max(roi[0], 0), Math.max(roi[1], 0)];
  const [x2, y2] = [Math.min(roi[2], width), Math.min(roi[3], height)];
  // Written so that NaN fails too.
  if (!(x2 > x1 && y2 > y1)) {
    throw new Error(`roi [${roi.join(', ')}] has no area inside the ${width}x${height} image`);
  }
  return [Math.floor(x1), Math.floor(y1), Math.ceil(x2), Math.ceil(y2)];
}

/** The RGB pixels of `crop` in the top left corner of a `width` x `height` image. */
function cropAndPad(image: Pixels, [x1, y1, x2, y2]: BBox, width: number, height: number): Buffer {
  const { data: source, channels } = image;
  const out = Buffer.alloc(width * height * 3, PAD);
  for (let y = y1; y < y2; y++) {
    let from = (y * image.width + x1) * channels;
    let to = (y - y1) * width * 3;
    if (channels === 3) {
      source.copy(out, to, from, from + (x2 - x1) * 3);
      continue;
    }
    for (const end = to + (x2 - x1) * 3; to < end; to += 3, from += 4) {
      out[to] = source[from];
      out[to + 1] = source[from + 1];
      out[to + 2] = source[from + 2];
    }
  }
  return out;
}

function downscaleAndPad(source: Buffer, spec: CanvasSpec): Promise<Buffer> {
  const { origW, origH, resizedW, resizedH, canvasW, canvasH } = spec;
  return sharp(source, { raw: { width: origW, height: origH, channels: 3 } })
    .resize(resizedW, resizedH, { fit: 'fill', kernel: sharp.kernel.linear })
    .extend({
      top: 0,
      left: 0,
      bottom: canvasH - resizedH,
      right: canvasW - resizedW,
      background: { r: PAD, g: PAD, b: PAD },
    })
    .raw()
    .toBuffer();
}

/**
 * Bilinear upscale with PIL's pixel-center alignment. libvips aligns to pixel corners when
 * enlarging, which would shift every image smaller than `maxSide` relative to training.
 */
function upscaleAndPad(source: Buffer, spec: CanvasSpec): Buffer {
  const { origW, origH, resizedW, resizedH, canvasW, canvasH } = spec;
  const out = Buffer.alloc(canvasW * canvasH * 3, PAD);
  const xs = Array.from({ length: resizedW }, (_, x) => samplePoint(x, resizedW, origW));
  // Neighboring output rows blend the same source rows, so each is stretched sideways only once.
  let [top, bottom] = [stretchedRow(), stretchedRow()];
  for (let y = 0; y < resizedH; y++) {
    const { lo, hi, t } = samplePoint(y, resizedH, origH);
    if (bottom.y === lo) [top, bottom] = [bottom, top];
    if (top.y !== lo) stretch(top, lo);
    if (hi !== lo && bottom.y !== hi) stretch(bottom, hi);
    const [above, below] = [top.values, hi === lo ? top.values : bottom.values];
    for (let i = 0, to = y * canvasW * 3; i < above.length; i++, to++) {
      out[to] = Math.round(above[i] + (below[i] - above[i]) * t);
    }
  }
  return out;

  function stretchedRow() {
    return { y: -1, values: new Float64Array(resizedW * 3) };
  }

  function stretch(row: ReturnType<typeof stretchedRow>, y: number): void {
    row.y = y;
    const start = y * origW * 3;
    for (let x = 0, to = 0; x < resizedW; x++) {
      const { lo, hi, t } = xs[x];
      for (let c = 0; c < 3; c++, to++) {
        const left = source[start + lo * 3 + c];
        row.values[to] = left + (source[start + hi * 3 + c] - left) * t;
      }
    }
  }
}

/** The two source pixels around output pixel `i`, and the weight of the second one. */
function samplePoint(i: number, outSize: number, inSize: number) {
  const pos = Math.min(Math.max(((i + 0.5) * inSize) / outSize - 0.5, 0), inSize - 1);
  const lo = Math.floor(pos);
  return { lo, hi: Math.min(lo + 1, inSize - 1), t: pos - lo };
}

/** The part of the original image that the canvas shows, without any padding. */
export function contentBox({ origW, origH, crop }: CanvasSpec): BBox {
  return crop ?? [0, 0, origW, origH];
}

/**
 * Maps a box from canvas pixels (center + size) to original image pixels, clamped to the image or to
 * the part of it that was cropped out.
 */
export function unmapBox(cx: number, cy: number, bw: number, bh: number, spec: CanvasSpec): BBox {
  const [left, top, right, bottom] = contentBox(spec);
  const scaleX = spec.resizedW / spec.origW;
  const scaleY = spec.resizedH / spec.origH;
  const toX = (x: number) => Math.min(Math.max(left + x / scaleX, left), right);
  const toY = (y: number) => Math.min(Math.max(top + y / scaleY, top), bottom);
  return [toX(cx - bw / 2), toY(cy - bh / 2), toX(cx + bw / 2), toY(cy + bh / 2)];
}
