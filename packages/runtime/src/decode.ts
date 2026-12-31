import { unmapBox } from './preprocess.js';
import { DEFAULT_FALLBACK_THRESHOLD, targetFallbackReasons } from './target.js';
import type {
  BBox,
  CanvasSpec,
  DetectedElement,
  LensManifest,
  ObserveOptions,
  ScreenObservation,
} from './types.js';

const DEFAULT_MAX_DETECTIONS = 64;
const DEFAULT_IOU_THRESHOLD = 0.45;
/** How many of the best elements the fallback confidence averages over. */
const FALLBACK_TOP_N = 5;
const OCCLUDED_STATE = 'occluded_behind_modal';

/** Raw model outputs with the batch dimension dropped, each `[channels, featH, featW]`. */
export interface RawDetections {
  hm: Float32Array;
  wh: Float32Array;
  reg: Float32Array;
  elemState: Float32Array;
  /** `[numScreenStates]` */
  screenState: Float32Array;
  featW: number;
  featH: number;
}

export type DecodedScreen = Pick<
  ScreenObservation,
  | 'activeScreenStates'
  | 'screenStateScores'
  | 'elements'
  | 'occludedElements'
  | 'suppressedOccluded'
  | 'needsFallback'
  | 'fallbackReasons'
>;

interface Peak {
  role: number;
  gx: number;
  gy: number;
  score: number;
}

/** Peaks `findPeaks` collects before it starts dropping weak ones. Normal screens stay below it. */
const MIN_PEAK_BUFFER = 256;

/**
 * Cells that equal the maximum of their 3x3 neighborhood within the same role, in scan order.
 *
 * With a `limit`, a crowded heatmap may return fewer peaks in another order. Sorting them by score
 * still gives the same first `limit` peaks, including the order of equal scores.
 */
export function findPeaks(
  hm: Float32Array,
  numRoles: number,
  featW: number,
  featH: number,
  threshold: number,
  limit = Infinity,
): Peak[] {
  // `slice` gives limits below 1 other meanings, so those keep every peak.
  const bufferSize = limit >= 1 ? Math.max(MIN_PEAK_BUFFER, 2 * Math.ceil(limit)) : Infinity;
  /** Scores up to this cannot make the limit: on a tie the earlier peak wins. NaN skips nothing. */
  let cutoff = NaN;
  let peaks: Peak[] = [];
  const area = featW * featH;
  for (let role = 0; role < numRoles; role++) {
    for (let gy = 0; gy < featH; gy++) {
      for (let gx = 0; gx < featW; gx++) {
        const score = hm[role * area + gy * featW + gx];
        if (!(score >= threshold) || score <= cutoff) continue;
        if (!isLocalMax(role * area, gx, gy, score)) continue;
        peaks.push({ role, gx, gy, score });
        if (peaks.length >= bufferSize) {
          peaks = peaks.sort(byScore).slice(0, Math.ceil(limit));
          cutoff = peaks[peaks.length - 1].score;
        }
      }
    }
  }
  return peaks;

  function isLocalMax(offset: number, gx: number, gy: number, score: number): boolean {
    for (let y = Math.max(0, gy - 1); y <= Math.min(featH - 1, gy + 1); y++) {
      for (let x = Math.max(0, gx - 1); x <= Math.min(featW - 1, gx + 1); x++) {
        if (hm[offset + y * featW + x] > score) return false;
      }
    }
    return true;
  }
}

/** Highest first. Sorting is stable, so equal scores stay in scan order. */
function byScore(a: Peak, b: Peak): number {
  return b.score - a.score;
}

export function iou(a: BBox, b: BBox): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const intersection = w * h;
  return intersection / (boxArea(a) + boxArea(b) - intersection);
}

export function decodeDetections(
  raw: RawDetections,
  manifest: LensManifest,
  spec: CanvasSpec,
  opts: ObserveOptions = {},
): DecodedScreen {
  const { featW, featH } = raw;
  const area = featW * featH;
  const stride = manifest.outputStride;
  const threshold = opts.threshold ?? manifest.defaultThreshold;
  const iouThreshold = opts.iouThreshold ?? DEFAULT_IOU_THRESHOLD;

  const activeScreenStates = manifest.screenStates.filter(
    (_, i) => raw.screenState[i] >= manifest.screenStateThreshold,
  );
  const screenStateScores = Object.fromEntries(
    manifest.screenStates.map((name, i) => [name, raw.screenState[i]]),
  );

  const limit = opts.maxDetections ?? DEFAULT_MAX_DETECTIONS;
  const candidates = findPeaks(raw.hm, manifest.roles.length, featW, featH, threshold, limit)
    .sort(byScore)
    .slice(0, limit);

  const kept: Omit<DetectedElement, 'id'>[] = [];
  for (const { role, gx, gy, score } of candidates) {
    const cell = gy * featW + gx;
    const bbox = unmapBox(
      (gx + raw.reg[cell]) * stride,
      (gy + raw.reg[area + cell]) * stride,
      raw.wh[cell] * stride,
      raw.wh[area + cell] * stride,
      spec,
    );
    // A box that lies entirely in the padding collapses to zero area once clamped.
    if (!(boxArea(bbox) > 0)) continue;
    if (kept.some((other) => iou(other.bbox, bbox) > iouThreshold)) continue;
    kept.push({
      role: manifest.roles[role],
      states: manifest.elemStates.filter(
        (_, s) => raw.elemState[s * area + cell] >= manifest.elemStateThreshold,
      ),
      bbox,
      center: [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2],
      score,
    });
  }

  // `modal_dimmed` alone must not hide anything: the modal's own buttons are on that screen too.
  // The per-element state is what tells the two layers apart.
  const suppress = opts.suppressOccluded ?? manifest.suppressOccluded;
  const isHidden = (el: { states: string[] }) => suppress && el.states.includes(OCCLUDED_STATE);
  const elements = kept.filter((el) => !isHidden(el)).map((el, i) => ({ id: `e${i + 1}`, ...el }));
  const occludedElements = kept.filter(isHidden).map((el, i) => ({ id: `o${i + 1}`, ...el }));
  const fallbackReasons = [
    ...weaknessReasons(
      elements,
      activeScreenStates,
      opts.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD,
    ),
    ...targetFallbackReasons(elements, opts),
  ];

  return {
    activeScreenStates,
    screenStateScores,
    elements,
    occludedElements,
    suppressedOccluded: occludedElements.length,
    needsFallback: fallbackReasons.length > 0,
    fallbackReasons,
  };
}

function weaknessReasons(
  elements: DetectedElement[],
  activeScreenStates: string[],
  fallbackThreshold: number,
): string[] {
  if (elements.length === 0) {
    return activeScreenStates.includes('empty_state') ? [] : ['no_detections'];
  }
  const top = elements.slice(0, FALLBACK_TOP_N);
  const mean = top.reduce((sum, el) => sum + el.score, 0) / top.length;
  return mean < fallbackThreshold ? ['low_mean_confidence'] : [];
}

function boxArea(box: BBox): number {
  return (box[2] - box[0]) * (box[3] - box[1]);
}
