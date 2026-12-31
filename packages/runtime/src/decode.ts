import { contentBox, unmapBox } from './preprocess.js';
import { DEFAULT_FALLBACK_THRESHOLD, targetFallbackReasons } from './target.js';
import type {
  BBox,
  CanvasSpec,
  DetectedElement,
  LensManifest,
  ObserveOptions,
  ScreenObservation,
  TruncatedCandidate,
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
  | 'truncated'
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
        if (!isLocalMax(hm, role * area, gx, gy, featW, featH)) continue;
        peaks.push({ role, gx, gy, score });
        if (peaks.length >= bufferSize) {
          peaks = peaks.sort(byScore).slice(0, Math.ceil(limit));
          cutoff = peaks[peaks.length - 1].score;
        }
      }
    }
  }
  return peaks;
}

function isLocalMax(
  hm: Float32Array,
  offset: number,
  gx: number,
  gy: number,
  featW: number,
  featH: number,
): boolean {
  const score = hm[offset + gy * featW + gx];
  for (let y = Math.max(0, gy - 1); y <= Math.min(featH - 1, gy + 1); y++) {
    for (let x = Math.max(0, gx - 1); x <= Math.min(featW - 1, gx + 1); x++) {
      if (hm[offset + y * featW + x] > score) return false;
    }
  }
  return true;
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

/** Comparisons would silently drop NaN scores. NaN and infinity times zero are NaN. */
export function isFiniteOutput({ hm, wh, reg, elemState, screenState }: RawDetections): boolean {
  let sum = 0;
  for (const data of [hm, wh, reg, elemState, screenState]) {
    for (let i = 0; i < data.length; i++) sum += data[i] * 0;
  }
  return sum === 0;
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
    (_, i) =>
      Number.isFinite(raw.screenState[i]) && raw.screenState[i] >= manifest.screenStateThreshold,
  );
  const screenStateScores = Object.fromEntries(
    manifest.screenStates.map((name, i) => [name, raw.screenState[i]]),
  );

  const [left, top, right, bottom] = contentBox(spec);
  const contentW = (right - left) * (spec.resizedW / spec.origW);
  const contentH = (bottom - top) * (spec.resizedH / spec.origH);

  const kept: Omit<DetectedElement, 'id'>[] = [];
  /** Null when a score is broken: a NaN state must not pass for "not occluded". */
  const statesAt = (cell: number): string[] | null => {
    const states: string[] = [];
    for (let s = 0; s < manifest.elemStates.length; s++) {
      const score = raw.elemState[s * area + cell];
      if (!Number.isFinite(score)) return null;
      if (score >= manifest.elemStateThreshold) states.push(manifest.elemStates[s]);
    }
    return states;
  };
  /** Null when there is no real box at the cell or it overlaps a better one in `kept`. */
  const boxAt = (cell: number): BBox | null => {
    const cx = ((cell % featW) + raw.reg[cell]) * stride;
    const cy = (Math.floor(cell / featW) + raw.reg[area + cell]) * stride;
    const w = raw.wh[cell] * stride;
    const h = raw.wh[area + cell] * stride;
    // Written so that a NaN center fails too. A center in the padding is not on the screen.
    if (!(cx >= 0 && cx < contentW && cy >= 0 && cy < contentH)) return null;
    if (!(w > 0 && w < Infinity && h > 0 && h < Infinity)) return null;
    const bbox = unmapBox(cx, cy, w, h, spec);
    if (!(boxArea(bbox) > 0)) return null;
    return kept.some((other) => iou(other.bbox, bbox) > iouThreshold) ? null : bbox;
  };

  const limit = opts.maxDetections ?? DEFAULT_MAX_DETECTIONS;
  const peaks = findPeaks(raw.hm, manifest.roles.length, featW, featH, threshold, limit).sort(byScore);
  const candidates = peaks.slice(0, limit);
  for (const { role, gx, gy, score } of candidates) {
    const states = statesAt(gy * featW + gx);
    const bbox = boxAt(gy * featW + gx);
    if (!states || !bbox || !Number.isFinite(score)) continue;
    kept.push({
      role: manifest.roles[role],
      states,
      bbox,
      // The right and bottom edges of a box are one past the last pixel, which cannot be clicked.
      center: [
        Math.min((bbox[0] + bbox[2]) / 2, right - 1),
        Math.min((bbox[1] + bbox[3]) / 2, bottom - 1),
      ],
      score,
    });
  }

  // `modal_dimmed` alone must not hide anything: the modal's own buttons are on that screen too.
  // The per-element state is what tells the two layers apart.
  const suppress = opts.suppressOccluded ?? manifest.suppressOccluded;
  const isHidden = (el: { states: string[] }) => suppress && el.states.includes(OCCLUDED_STATE);
  const elements = kept.filter((el) => !isHidden(el)).map((el, i) => ({ id: `e${i + 1}`, ...el }));
  const occludedElements = kept.filter(isHidden).map((el, i) => ({ id: `o${i + 1}`, ...el }));
  // `findPeaks` drops peaks only once it has found more than the limit.
  const truncated = peaks.length < limit ? [] : findTruncated(candidates.at(-1));

  const fallbackReasons = [
    ...(isFiniteOutput(raw) ? [] : ['non_finite_output']),
    ...weaknessReasons(
      elements,
      activeScreenStates,
      opts.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD,
    ),
    ...targetFallbackReasons(elements, opts, truncated),
  ];

  return {
    activeScreenStates,
    screenStateScores,
    elements,
    occludedElements,
    suppressedOccluded: occludedElements.length,
    ...(truncated.length > 0 && { truncated }),
    needsFallback: fallbackReasons.length > 0,
    fallbackReasons,
  };

  /**
   * Of the peaks that rank after `last`, the best of each role and states: enough to tell that a
   * target may not be the only one. A second scan, so that a crowded heatmap needs neither a list of
   * all its peaks nor a sort. The cheap checks come first, and what does not depend on the role is
   * worked out once per cell.
   */
  function findTruncated(last: Peak | undefined): TruncatedCandidate[] {
    const { hm } = raw;
    const lastIndex = last ? (last.role * featH + last.gy) * featW + last.gx : -1;
    const lastScore = last?.score ?? Infinity;
    /** Per cell: 0 when not looked at yet, -1 when unusable, else 1 + index in `stateSets`. */
    const cells = new Int32Array(area);
    const hasBox = new Uint8Array(area);
    const stateSets: string[][] = [];
    const stateSetIds = new Map<string, number>();
    const found: { index: number; candidate: TruncatedCandidate }[] = [];
    for (let role = 0; role < manifest.roles.length; role++) {
      /** By index in `stateSets`. */
      const best: typeof found = [];
      const bestScores: number[] = [];
      for (let cell = 0; cell < area; cell++) {
        const index = role * area + cell;
        const score = hm[index];
        if (!(score >= threshold) || score > lastScore || !Number.isFinite(score)) continue;
        if (score === lastScore && index <= lastIndex) continue;
        if (cells[cell] === 0) cells[cell] = stateSetId(cell);
        if (cells[cell] < 0) continue;
        const id = cells[cell] - 1;
        if (score <= bestScores[id]) continue;
        if (!isLocalMax(hm, role * area, cell % featW, Math.floor(cell / featW), featW, featH)) continue;
        if (!hasBox[cell]) {
          if (!boxAt(cell)) {
            cells[cell] = -1;
            continue;
          }
          hasBox[cell] = 1;
        }
        bestScores[id] = score;
        best[id] = { index, candidate: { role: manifest.roles[role], states: stateSets[id], score } };
      }
      // `filter` skips the holes.
      found.push(...best.filter(() => true));
    }
    return found
      .sort((a, b) => b.candidate.score - a.candidate.score || a.index - b.index)
      .map(({ candidate }) => candidate);

    /** What `cells` holds for the cell, before its box is checked. */
    function stateSetId(cell: number): number {
      const states = statesAt(cell);
      if (!states || isHidden({ states })) return -1;
      const key = states.join('\n');
      let id = stateSetIds.get(key);
      if (id === undefined) {
        id = stateSets.push(states);
        stateSetIds.set(key, id);
      }
      return id;
    }
  }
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
