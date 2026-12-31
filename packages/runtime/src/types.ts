/**
 * Decoded pixels, row by row without padding, so no PNG or JPEG has to be decoded. Alpha is ignored.
 * Do not change `data` until `observe` resolves: it is read in place.
 */
export interface RawImageInput {
  data: Buffer | Uint8Array;
  width: number;
  height: number;
  channels: 3 | 4;
}

/** Encoded image bytes, an image file path, or raw pixels. */
export type ImageInput = Buffer | string | RawImageInput;

/** Routes a frame to a second lens when a screen state is active on the main lens. */
export interface SubLensRule {
  triggerScreenState: string;
  /** Directory of the sub-lens, resolved relative to the parent lens directory. */
  lensDir: string;
  /** Default `subLensRoiMinSize` for this sub-lens, normally the image size it was trained on. */
  roiMinSize?: [width: number, height: number];
}

/** Contents of `lens.json` (docs/SPEC.md, Section 4). */
export interface LensManifest {
  schemaVersion: 1;
  name: string;
  version: string;
  maxSide: number;
  inputStride: number;
  outputStride: number;
  defaultThreshold: number;
  screenStateThreshold: number;
  elemStateThreshold: number;
  suppressOccluded: boolean;
  roles: string[];
  elemStates: string[];
  screenStates: string[];
  subLenses: SubLensRule[];
  /** How the model was quantized. Absent for FP32. Informational: the runtime does not use it. */
  quantization?: string | { mode: string; level?: string; calibrationFrames?: number };
}

/**
 * Geometry linking the original image, the resized image and the padded model canvas. With a `roi`,
 * `origW` and `origH` are the size of the padded crop instead.
 */
export interface CanvasSpec {
  origW: number;
  origH: number;
  resizedW: number;
  resizedH: number;
  canvasW: number;
  canvasH: number;
  /** The part of the original image that was cropped out. Absent when all of it was used. */
  crop?: BBox;
}

/** `[x1, y1, x2, y2]` in original image pixels. */
export type BBox = [x1: number, y1: number, x2: number, y2: number];

export interface DetectedElement {
  /** `e1`, `e2`, ... for interactive elements; `o1`, `o2`, ... for occluded ones. */
  id: string;
  role: string;
  states: string[];
  bbox: BBox;
  /** Where to click: always a pixel inside the image. */
  center: [x: number, y: number];
  score: number;
}

/** An interactive element that `maxDetections` cut off. */
export type TruncatedCandidate = Pick<DetectedElement, 'role' | 'states' | 'score'>;

/** What runs the model. */
export type Execution = 'cpu' | 'coreml';

export interface ScreenObservation {
  lens: { name: string; version: string };
  image: { width: number; height: number };
  /** Main lens `session.run` time only. */
  ortLatencyMs: number;
  /**
   * What ran the main lens on this frame. With `coreml`, operators it does not support still run on
   * the CPU. Absent with a custom `createSession`.
   */
  execution?: Execution;
  /** Set when CoreML was requested but this frame ran on the CPU instead. */
  coremlError?: string;
  /** Decode, preprocessing, inference, postprocessing and any sub-lens. */
  totalLatencyMs: number;
  activeScreenStates: string[];
  screenStateScores: Record<string, number>;
  /** Interactive elements, highest score first. */
  elements: DetectedElement[];
  /** Elements hidden behind a modal, kept for inspection. */
  occludedElements: DetectedElement[];
  suppressedOccluded: number;
  /**
   * What `maxDetections` cut off: the best candidate of each combination of role and states that
   * overlaps none of the elements above. Absent when nothing was.
   */
  truncated?: TruncatedCandidate[];
  /** True when this result is too weak to act on and a VLM should look instead. */
  needsFallback: boolean;
  /**
   * Why `needsFallback` is set, empty when it is not: `no_detections`, `low_mean_confidence`,
   * `missing_role:x`, `missing_state:x`, `ambiguous_role:x`, `truncated_role:x` (`maxDetections`
   * cut off an element of a unique role) or `non_finite_output` (the model returned NaN or
   * infinite values; elements they affect are left out).
   */
  fallbackReasons: string[];
  subLensResult?: ScreenObservation;
  /** Set when a sub-lens was triggered but failed; the main result is still valid. */
  subLensError?: string;
  /** Set when `skipIdentical` returned the result of an identical frame. No model ran for this one. */
  frameSkipped?: boolean;
}

export interface ObserveOptions {
  /** Minimum heatmap score. Defaults to the lens's `defaultThreshold`. */
  threshold?: number;
  /** Mean top confidence below this sets `needsFallback`. Default 0.5. */
  fallbackThreshold?: number;
  /** Default 64. */
  maxDetections?: number;
  /** Default 0.45. */
  iouThreshold?: number;
  /** Defaults to the lens's `suppressOccluded`. */
  suppressOccluded?: boolean;
  // The options below set `needsFallback` when a target you are about to act on is missing or
  // ambiguous, which the mean confidence cannot see. Only interactive `elements` count. Each lens
  // is checked on its own, so with a sub-lens read the result you will act on.
  /** Roles that must each have at least one element. */
  requiredRoles?: string[];
  /** Element states that must each be on at least one element. */
  requiredStates?: string[];
  /** Roles that must not match more than one element. Add to `requiredRoles` to demand exactly one. */
  uniqueRoles?: string[];
  /** Minimum element score for the three checks above. Defaults to `fallbackThreshold`. */
  minTargetScore?: number;
  /**
   * Looks only at this part of the image, clamped to it and widened to whole pixels. Results stay in
   * full image pixels. A sub-lens uses the same region unless `subLensRoi` is set.
   */
  roi?: BBox;
  /**
   * Pads the `roi` crop to at least this size before it is scaled to the lens's `maxSide`. Pass the
   * image size the lens was trained on to keep elements at their training scale. Defaults to
   * `maxSide` on both sides, which never enlarges the crop.
   */
  roiMinSize?: [width: number, height: number];
  /** The `roi` of the sub-lens only, in full image pixels. */
  subLensRoi?: BBox;
  /** The `roiMinSize` of the sub-lens only. Defaults to `roiMinSize` of its rule in `lens.json`. */
  subLensRoiMinSize?: [width: number, height: number];
}
