import sharp from 'sharp';
import { isSize } from './manifest.js';
import type { BBox, CanvasSpec, ImageInput, ObserveOptions, RawImageInput } from './types.js';

const PAD = 114;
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

/** RGB pixels, 3 bytes each. */
interface RgbImage {
  data: Buffer;
  width: number;
  height: number;
}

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
  { roi, roiMinSize = [maxSide, maxSide] }: Pick<ObserveOptions, 'roi' | 'roiMinSize'> = {},
): Promise<PreprocessedImage> {
  const image = isRawImage(input) ? readRawImage(input) : await decodeImage(input);
  const crop = roi && toPixelBox(roi, image);
  const source = crop ? cropAndPad(image, crop, roiMinSize) : image;
  const spec = computeDynamicCanvas(source.width, source.height, maxSide, stride);
  if (crop) spec.crop = crop;
  const { canvasW, canvasH } = spec;
  const upscaling = maxSide > Math.max(spec.origW, spec.origH);
  const rgb = upscaling
    ? upscaleAndPad(source.data, spec)
    : await downscaleAndPad(source.data, spec);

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
  const { width, height } = image;
  return { data, dims: [1, 3, canvasH, canvasW], spec, image: { width, height } };
}

export function isRawImage(input: ImageInput): input is RawImageInput {
  return typeof input !== 'string' && 'data' in input;
}

async function decodeImage(input: Buffer | string): Promise<RgbImage> {
  // Match PIL's `convert("RGB")`, which uses stored pixel values as they are:
  // - ignore the ICC profile (macOS screenshots embed Display P3)
  // - drop alpha before resizing, because sharp premultiplies when it resizes RGBA
  const { data, info } = await sharp(input, { ignoreIcc: true })
    .removeAlpha()
    .toColorspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function readRawImage({ data, width, height, channels }: RawImageInput): RgbImage {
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
  if (channels === 3) {
    return { data: Buffer.from(data.buffer, data.byteOffset, data.byteLength), width, height };
  }
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let from = 0, to = 0; to < rgb.length; from += 4, to += 3) {
    rgb[to] = data[from];
    rgb[to + 1] = data[from + 1];
    rgb[to + 2] = data[from + 2];
  }
  return { data: rgb, width, height };
}

/** The whole pixels that `roi` touches inside the image. */
function toPixelBox(roi: BBox, { width, height }: RgbImage): BBox {
  const [x1, y1] = [Math.max(roi[0], 0), Math.max(roi[1], 0)];
  const [x2, y2] = [Math.min(roi[2], width), Math.min(roi[3], height)];
  // Written so that NaN fails too.
  if (!(x2 > x1 && y2 > y1)) {
    throw new Error(`roi [${roi.join(', ')}] has no area inside the ${width}x${height} image`);
  }
  return [Math.floor(x1), Math.floor(y1), Math.ceil(x2), Math.ceil(y2)];
}

function cropAndPad(image: RgbImage, crop: BBox, minSize: [number, number]): RgbImage {
  if (!isSize(minSize)) throw new Error('roiMinSize must be two positive integers');
  const [x1, y1, x2, y2] = crop;
  const width = Math.max(x2 - x1, minSize[0]);
  const height = Math.max(y2 - y1, minSize[1]);
  const data = Buffer.alloc(width * height * 3, PAD);
  for (let y = y1; y < y2; y++) {
    const row = y * image.width;
    image.data.copy(data, (y - y1) * width * 3, (row + x1) * 3, (row + x2) * 3);
  }
  return { data, width, height };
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
  for (let y = 0; y < resizedH; y++) {
    const { lo: y0, hi: y1, t: ty } = samplePoint(y, resizedH, origH);
    for (let x = 0; x < resizedW; x++) {
      const { lo: x0, hi: x1, t: tx } = xs[x];
      for (let c = 0; c < 3; c++) {
        const topLeft = source[(y0 * origW + x0) * 3 + c];
        const topRight = source[(y0 * origW + x1) * 3 + c];
        const bottomLeft = source[(y1 * origW + x0) * 3 + c];
        const bottomRight = source[(y1 * origW + x1) * 3 + c];
        const top = topLeft + (topRight - topLeft) * tx;
        const bottom = bottomLeft + (bottomRight - bottomLeft) * tx;
        out[(y * canvasW + x) * 3 + c] = Math.round(top + (bottom - top) * ty);
      }
    }
  }
  return out;
}

/** The two source pixels around output pixel `i`, and the weight of the second one. */
function samplePoint(i: number, outSize: number, inSize: number) {
  const pos = Math.min(Math.max(((i + 0.5) * inSize) / outSize - 0.5, 0), inSize - 1);
  const lo = Math.floor(pos);
  return { lo, hi: Math.min(lo + 1, inSize - 1), t: pos - lo };
}

/**
 * Maps a box from canvas pixels (center + size) to original image pixels, clamped to the image or to
 * the part of it that was cropped out.
 */
export function unmapBox(cx: number, cy: number, bw: number, bh: number, spec: CanvasSpec): BBox {
  const { origW, origH, crop: [left, top, right, bottom] = [0, 0, origW, origH] } = spec;
  const scaleX = spec.resizedW / origW;
  const scaleY = spec.resizedH / origH;
  const toX = (x: number) => Math.min(Math.max(left + x / scaleX, left), right);
  const toY = (y: number) => Math.min(Math.max(top + y / scaleY, top), bottom);
  return [toX(cx - bw / 2), toY(cy - bh / 2), toX(cx + bw / 2), toY(cy + bh / 2)];
}
