/** Routes a frame to a second lens when a screen state is active on the main lens. */
export interface SubLensRule {
  triggerScreenState: string;
  /** Directory of the sub-lens, resolved relative to the parent lens directory. */
  lensDir: string;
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
}

/** Geometry linking the original image, the resized image and the padded model canvas. */
export interface CanvasSpec {
  origW: number;
  origH: number;
  resizedW: number;
  resizedH: number;
  canvasW: number;
  canvasH: number;
}

/** `[x1, y1, x2, y2]` in original image pixels. */
export type BBox = [x1: number, y1: number, x2: number, y2: number];

export interface DetectedElement {
  /** `e1`, `e2`, ... for interactive elements; `o1`, `o2`, ... for occluded ones. */
  id: string;
  role: string;
  states: string[];
  bbox: BBox;
  center: [x: number, y: number];
  score: number;
}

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
  /** True when this result is too weak to act on and a VLM should look instead. */
  needsFallback: boolean;
  /**
   * Why `needsFallback` is set, empty when it is not: `no_detections`, `low_mean_confidence`,
   * `missing_role:x`, `missing_state:x` or `ambiguous_role:x`.
   */
  fallbackReasons: string[];
  subLensResult?: ScreenObservation;
  /** Set when a sub-lens was triggered but failed; the main result is still valid. */
  subLensError?: string;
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
}
