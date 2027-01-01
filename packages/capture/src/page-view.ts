import type { Page, Request } from "playwright";
import { pngSize } from "./android-device.js";
import { overlap } from "./android-xml.js";
import { screenshot } from "./browser.js";
import { labelPage } from "./label-page.js";
import type { DatasetElement, PageGroundTruth, Viewport } from "./types.js";
import { redactUrl } from "./url.js";

/** Largest shift, in pixels, between the labels before and after a screenshot. */
const MAX_SHIFT = 4;
const ATTEMPTS = 3;
/** Two boxes that overlap by more than this describe one control. The HTML labeller uses the same limit. */
const SAME_BOX = 0.85;

/** What a page shows at one moment. */
export interface View extends PageGroundTruth {
  href: string;
  viewport: Viewport;
}

/**
 * What to do with `window.__UILENS_CANVAS_GT__()`: use it instead of the HTML on pages that have it,
 * fail on pages without it, or leave it alone. `merge` keeps the labels from the HTML next to it.
 */
export interface HookOptions {
  hook: "prefer" | "require" | "ignore";
  merge?: boolean;
}

/** Labels from the HTML and from the canvas hook. A control that both describe is kept once, with the role from the hook. */
export function mergeTruth(dom: PageGroundTruth | null, hook: PageGroundTruth | null): PageGroundTruth {
  const fromHook = [...(hook?.elements ?? [])];
  const fromDom = (dom?.elements ?? []).filter((element) => {
    const at = fromHook.findIndex(({ bbox }) => overlap(bbox, element.bbox) > SAME_BOX);
    if (at < 0) return true;
    const twin: DatasetElement = fromHook[at]!;
    fromHook[at] = { ...twin, states: [...new Set([...twin.states, ...element.states])], text: twin.text || element.text };
    return false;
  });
  return {
    screen_states: [...new Set([...(dom?.screen_states ?? []), ...(hook?.screen_states ?? [])])],
    elements: [...fromDom, ...fromHook],
  };
}

/** Whether a picture taken between two views matches the labels of both. */
export function sameView(a: View, b: View): boolean {
  const fixed = ({ href, viewport, screen_states, elements }: View) =>
    JSON.stringify([href, viewport, screen_states, elements.map(({ role, states, text }) => [role, states, text])]);
  return fixed(a) === fixed(b) && a.elements.every(({ role, bbox }, index) =>
    // A spinner turns in place, which changes its bounding box all the time.
    role === "spinner" || bbox.every((value, side) => Math.abs(value - b.elements[index]!.bbox[side]!) <= MAX_SHIFT));
}

async function look(page: Page, { hook: mode, merge = false }: HookOptions): Promise<View> {
  const { hook, ...view } = await page.evaluate((ignore) => {
    const read = window.__UILENS_CANVAS_GT__;
    const hook = typeof read === "function" && !ignore ? read() : null;
    return { href: location.href, viewport: { width: innerWidth, height: innerHeight }, hook };
  }, mode === "ignore");
  if (!hook && mode === "require") throw new Error(`${redactUrl(view.href)} does not define window.__UILENS_CANVAS_GT__()`);
  const dom = hook && !merge ? null : await page.evaluate(labelPage);
  return { ...view, ...mergeTruth(dom, hook) };
}

/** A picture and labels that belong together, or null when the page keeps moving or is zoomed. */
export async function readStable(page: Page, options: HookOptions): Promise<(View & { png: Buffer }) | null> {
  let navigated = false;
  const onRequest = (request: Request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigated = true;
  };
  page.on("request", onRequest);
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) await page.waitForTimeout(100);
      navigated = false;
      const before = await look(page, options);
      if (navigated) continue;
      const png = await screenshot(page);
      if (navigated) continue;
      const { width, height } = pngSize(png);
      if (width === before.viewport.width && height === before.viewport.height && sameView(before, await look(page, options)) && !navigated) return { ...before, png };
    }
    return null;
  } finally {
    page.off("request", onRequest);
  }
}

/** Why `readStable` gave up on a page. */
export const unstable = (page: Page) => `${redactUrl(page.url())} kept changing or is zoomed, so its labels would not match the picture`;
