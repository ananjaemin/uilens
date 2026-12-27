import sharp from 'sharp';
import type { BBox, CanvasSpec } from './types.js';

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
  input: Buffer | string,
  maxSide = 640,
  stride = 32,
): Promise<PreprocessedImage> {
  // Match PIL's `convert("RGB")`, which uses stored pixel values as they are:
  // - ignore the ICC profile (macOS screenshots embed Display P3)
  // - drop alpha before resizing, because sharp premultiplies when it resizes RGBA
  const { data: source, info } = await sharp(input, { ignoreIcc: true })
    .removeAlpha()
    .toColorspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const spec = computeDynamicCanvas(info.width, info.height, maxSide, stride);
  const { canvasW, canvasH } = spec;
  const upscaling = maxSide > Math.max(spec.origW, spec.origH);
  const rgb = upscaling ? upscaleAndPad(source, spec) : await downscaleAndPad(source, spec);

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
  return { data, dims: [1, 3, canvasH, canvasW], spec };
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

/** Maps a box from canvas pixels (center + size) to original image pixels, clamped to the image. */
export function unmapBox(cx: number, cy: number, bw: number, bh: number, spec: CanvasSpec): BBox {
  const { origW, origH } = spec;
  const scaleX = spec.resizedW / origW;
  const scaleY = spec.resizedH / origH;
  const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
  return [
    clamp((cx - bw / 2) / scaleX, origW),
    clamp((cy - bh / 2) / scaleY, origH),
    clamp((cx + bw / 2) / scaleX, origW),
    clamp((cy + bh / 2) / scaleY, origH),
  ];
}
