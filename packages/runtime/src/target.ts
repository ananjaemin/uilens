import type { DetectedElement, ObserveOptions, ScreenObservation } from './types.js';

export const DEFAULT_FALLBACK_THRESHOLD = 0.5;

export interface TargetQuery {
  role?: string;
  /** With `role`, one element must match both. */
  state?: string;
  /** Minimum element score. Default 0.5. */
  minScore?: number;
  /** Return the best match when several qualify, instead of refusing. Default false. */
  allowMultiple?: boolean;
}

export type TargetSelection =
  | { element: DetectedElement; confident: true; reason: null }
  | {
      element: null;
      confident: false;
      /** `missing_role:x`, `missing_state:x`, `ambiguous_role:x`, `ambiguous_state:x` or `no_criteria`. */
      reason: string;
    };

/**
 * Picks the element to act on, or refuses with a reason. It never substitutes another element.
 * Only `obs.elements` is searched: pass `obs.subLensResult` to pick from a sub-lens. It judges the
 * target alone, so also check `obs.needsFallback` for the requirements passed to `observe`.
 */
export function selectTarget(
  obs: Pick<ScreenObservation, 'elements'>,
  { role, state, minScore = DEFAULT_FALLBACK_THRESHOLD, allowMultiple = false }: TargetQuery,
): TargetSelection {
  const refuse = (reason: string): TargetSelection => ({ element: null, confident: false, reason });
  // Without criteria every element matches, and the best one would be an arbitrary click.
  if (role === undefined && state === undefined) return refuse('no_criteria');

  const withRole = obs.elements.filter(
    (el) => el.score >= minScore && (role === undefined || el.role === role),
  );
  if (role !== undefined && withRole.length === 0) return refuse(`missing_role:${role}`);
  const matches = withRole.filter((el) => state === undefined || el.states.includes(state));
  if (matches.length === 0) return refuse(`missing_state:${state}`);
  if (matches.length > 1 && !allowMultiple) {
    return refuse(role === undefined ? `ambiguous_state:${state}` : `ambiguous_role:${role}`);
  }
  const element = matches.reduce((best, el) => (el.score > best.score ? el : best));
  return { element, confident: true, reason: null };
}

/** Reasons the caller's required targets cannot be trusted. Empty when nothing was required. */
export function targetFallbackReasons(elements: DetectedElement[], opts: ObserveOptions): string[] {
  const minScore = opts.minTargetScore ?? opts.fallbackThreshold ?? DEFAULT_FALLBACK_THRESHOLD;
  const confident = elements.filter((el) => el.score >= minScore);
  const countRole = (role: string) => confident.filter((el) => el.role === role).length;
  const reasons = [
    ...(opts.requiredRoles ?? [])
      .filter((role) => countRole(role) === 0)
      .map((role) => `missing_role:${role}`),
    ...(opts.requiredStates ?? [])
      .filter((state) => !confident.some((el) => el.states.includes(state)))
      .map((state) => `missing_state:${state}`),
    ...(opts.uniqueRoles ?? [])
      .filter((role) => countRole(role) > 1)
      .map((role) => `ambiguous_role:${role}`),
  ];
  return [...new Set(reasons)];
}
