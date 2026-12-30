import type { DetectedElement, ScreenObservation } from './types.js';

/** Typical token cost of sending one screenshot to a VLM. */
export const TYPICAL_VLM_SCREENSHOT_TOKENS = 1500;

export interface CompactFormatOptions {
  /** Include `[x1,y1,x2,y2]` on each element. Default true. Click centers are always included. */
  boxes?: boolean;
}

/** Compact YAML-like text for an LLM (docs/SPEC.md, Section 5). */
export function formatCompactSummary(
  obs: ScreenObservation,
  opts: CompactFormatOptions = {},
): string {
  const lines = [
    `lens: ${obs.lens.name}@${obs.lens.version}`,
    `latency_ms: ${obs.totalLatencyMs.toFixed(1)}`,
    `screen: [${obs.activeScreenStates.join(', ')}]`,
    `suppressed_occluded: ${obs.suppressedOccluded}`,
  ];
  lines.push(...formatFallback(obs));
  lines.push(...formatElements(obs.elements, opts));

  const sub = obs.subLensResult;
  if (sub) {
    lines.push('sub_lens:', `  lens: ${sub.lens.name}@${sub.lens.version}`);
    const body = [...formatFallback(sub), ...formatElements(sub.elements, opts)];
    lines.push(...body.map((line) => `  ${line}`));
  } else if (obs.subLensError) {
    lines.push(`sub_lens_error: ${obs.subLensError}`);
  }
  return lines.join('\n');
}

/** Full observation as JSON, with numbers rounded to 3 decimals. */
export function formatJson(obs: ScreenObservation): string {
  return JSON.stringify(
    obs,
    (_, value) => (typeof value === 'number' ? Number(value.toFixed(3)) : value),
    2,
  );
}

/** Rough estimate at 4 characters per token. Digit-heavy text really costs more. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface TokenComparison {
  tokens: number;
  vlmTokens: number;
  savedTokens: number;
  /** How many times cheaper the text is than the screenshot. */
  ratio: number;
}

export function compareToVlmScreenshot(
  text: string,
  vlmTokens = TYPICAL_VLM_SCREENSHOT_TOKENS,
): TokenComparison {
  const tokens = estimateTokens(text);
  return { tokens, vlmTokens, savedTokens: vlmTokens - tokens, ratio: vlmTokens / tokens };
}

function formatFallback({ needsFallback, fallbackReasons }: ScreenObservation): string[] {
  if (!needsFallback) return [];
  if (fallbackReasons.length === 0) return ['needs_fallback: true'];
  return ['needs_fallback: true', `fallback_reasons: [${fallbackReasons.join(', ')}]`];
}

function formatElements(elements: DetectedElement[], { boxes = true }: CompactFormatOptions) {
  if (elements.length === 0) return ['elements: []'];
  return ['elements:', ...elements.map(formatElement)];

  function formatElement(el: DetectedElement): string {
    const parts = [`  - ${el.id} ${el.role}`];
    if (el.states.length > 0) parts.push(`[${el.states.join(', ')}]`);
    parts.push(`@(${el.center.map(Math.round).join(',')})`);
    if (boxes) parts.push(`[${el.bbox.map(Math.round).join(',')}]`);
    parts.push(el.score.toFixed(2));
    return parts.join(' ');
  }
}
