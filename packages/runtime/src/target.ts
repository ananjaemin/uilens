import type {
  DetectedElement,
  ObserveOptions,
  ScreenObservation,
  TruncatedCandidate,
} from './types.js';

export const DEFAULT_FALLBACK_THRESHOLD = 0.5;

export interface TargetQuery {
  role?: string;
  /** With `role`, one element must match both. */
  state?: string;
  /** Minimum element score. Default 0.5. */
  minScore?: number;
  /** Return the best match when several qualify, instead of refusing. Default false. */
  allowMultiple?: boolean;
  /**
   * Refuse when another detected element below `minScore` also matches `role` (and `state`),
   * instead of treating the lone above-threshold match as unique. Ignored with `allowMultiple`.
   * Default false.
   */
  rejectAmbiguousRivals?: boolean;
}

export type TargetSelection =
  | { element: DetectedElement; confident: true; reason: null }
  | {
      element: null;
      confident: false;
      /**
       * `missing_role:x`, `missing_state:x`, `ambiguous_role:x`, `ambiguous_state:x` or
       * `no_criteria`. `truncated_role:x` or `truncated_state:x` when `maxDetections` cut off
       * another match.
       */
      reason: string;
    };

/**
 * Picks the element to act on, or refuses with a reason. It never substitutes another element.
 * Only `obs.elements` is searched: pass `obs.subLensResult` to pick from a sub-lens. It judges the
 * target alone, so also check `obs.needsFallback` for the requirements passed to `observe`.
 */
export function selectTarget(
  obs: Pick<ScreenObservation, 'elements' | 'truncated'>,
  {
    role,
    state,
    minScore = DEFAULT_FALLBACK_THRESHOLD,
    allowMultiple = false,
    rejectAmbiguousRivals = false,
  }: TargetQuery,
): TargetSelection {
  const refuse = (reason: string): TargetSelection => ({ element: null, confident: false, reason });
  // Without criteria every element matches, and the best one would be an arbitrary click.
  if (role === undefined && state === undefined) return refuse('no_criteria');

  const matchesRole = (el: TruncatedCandidate) => role === undefined || el.role === role;
  const hasRole = (el: TruncatedCandidate) => el.score >= minScore && matchesRole(el);
  const hasState = (el: TruncatedCandidate) => state === undefined || el.states.includes(state);
  const isRival = (el: TruncatedCandidate) => matchesRole(el) && hasState(el);
  const subject = role === undefined ? `state:${state}` : `role:${role}`;

  let element: DetectedElement | null = null;
  let roleFound = false;
  let rivalFound = false;
  for (const el of obs.elements) {
    const strongRole = hasRole(el);
    if (strongRole) roleFound = true;
    if (!hasState(el)) continue;
    if (strongRole) {
      if (element && !allowMultiple) return refuse(`ambiguous_${subject}`);
      // On equal scores the first element wins.
      if (!element || el.score > element.score) element = el;
    } else if (rejectAmbiguousRivals && !allowMultiple && matchesRole(el)) {
      rivalFound = true;
    }
  }
  if (element) {
    if (rivalFound) return refuse(`ambiguous_${subject}`);
    const isCutOff =
      !allowMultiple &&
      obs.truncated?.some((el) =>
        rejectAmbiguousRivals ? isRival(el) : hasRole(el) && hasState(el),
      );
    return isCutOff ? refuse(`truncated_${subject}`) : { element, confident: true, reason: null };
  }
  return refuse(role !== undefined && !roleFound ? `missing_role:${role}` : `missing_state:${state}`);
}

/** Reasons the caller's required targets cannot be trusted. Empty when nothing was required. */
export function targetFallbackReasons(
  elements: DetectedElement[],
  opts: ObserveOptions,
  truncated: TruncatedCandidate[] = [],
): string[] {
  const { requiredRoles, requiredStates, uniqueRoles } = opts;
  if (!requiredRoles?.length && !requiredStates?.length && !uniqueRoles?.length) return [];

  const minScore = opts.minTargetScore ?? opts.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD;
  const roleCounts = new Map<string, number>();
  const states = new Set<string>();
  for (const el of elements) {
    if (!(el.score >= minScore)) continue;
    roleCounts.set(el.role, (roleCounts.get(el.role) ?? 0) + 1);
    for (const state of el.states) states.add(state);
  }

  const cutOffRoles = new Set(truncated.filter((el) => el.score >= minScore).map((el) => el.role));

  // A set, because callers may list the same role twice.
  const reasons = new Set<string>();
  for (const role of requiredRoles ?? []) {
    if (!roleCounts.has(role)) reasons.add(`missing_role:${role}`);
  }
  for (const state of requiredStates ?? []) {
    if (!states.has(state)) reasons.add(`missing_state:${state}`);
  }
  for (const role of uniqueRoles ?? []) {
    if ((roleCounts.get(role) ?? 0) > 1) reasons.add(`ambiguous_role:${role}`);
    else if (cutOffRoles.has(role)) reasons.add(`truncated_role:${role}`);
  }
  return [...reasons];
}
