import { openDemoPage, screenshot, withBrowser } from "./browser.js";
import { DatasetWriter } from "./dataset.js";
import { openDemo } from "./demo-server.js";
import { createRng, pick, planSeeds, splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type CaptureOptions, type CaptureSummary, type PageGroundTruth, type Viewport } from "./types.js";

declare global {
  interface Window {
    __UILENS_DOM_GT__?: () => PageGroundTruth;
  }
}

interface Scenario {
  view: "board" | "settings" | "billing" | "canvas" | "empty";
  modal?: 1;
  toast?: "success" | "error";
  loading?: "inline" | "global";
  error?: 1;
}

/**
 * The second half repeats the kinds of the first half in the same order, so any
 * twelve consecutive scenarios include all six global screen states.
 */
const SCENARIOS: readonly Scenario[] = [
  { view: "board" },
  { view: "board", modal: 1 },
  { view: "settings", toast: "success" },
  { view: "canvas" },
  { view: "billing", error: 1 },
  { view: "board", loading: "inline" },
  { view: "empty" },
  { view: "billing", loading: "global" },
  { view: "settings", modal: 1, loading: "inline" },
  { view: "board", toast: "error", error: 1 },
  { view: "billing" },
  { view: "settings" },

  { view: "billing", toast: "success" },
  { view: "settings", modal: 1, toast: "error" },
  { view: "board", toast: "success" },
  { view: "canvas", loading: "inline" },
  { view: "board", error: 1 },
  { view: "settings", loading: "inline" },
  { view: "empty", toast: "error" },
  { view: "board", loading: "global" },
  { view: "billing", modal: 1, error: 1 },
  { view: "billing", loading: "inline", toast: "error" },
  { view: "board" },
  { view: "canvas", modal: 1 },
];
const FRAMES_PER_SEED = 12;

const VIEWPORTS: readonly Viewport[] = [
  { width: 1280, height: 720 },
  { width: 1024, height: 640 },
  { width: 390, height: 844 },
];
const THEMES = ["light", "slate", "indigo"] as const;

export interface WebappFramePlan {
  seed: number;
  viewport: Viewport;
  query: Record<string, string>;
}

export function planWebappFrames(count: number, seedStart: number): WebappFramePlan[] {
  return planSeeds(count, seedStart, FRAMES_PER_SEED).map(({ seed, seedIndex, variant }) => {
    const block = Math.floor(seedIndex / 10);
    const scenario = SCENARIOS[(variant + block * FRAMES_PER_SEED + (seed % 10) * 5) % SCENARIOS.length]!;
    const rng = createRng(seed, variant);
    return {
      seed,
      viewport: pick(rng, VIEWPORTS),
      query: {
        seed: String(seed),
        view: scenario.view,
        modal: String(scenario.modal ?? 0),
        toast: scenario.toast ?? "0",
        loading: scenario.loading ?? "0",
        error: String(scenario.error ?? 0),
        theme: pick(rng, THEMES),
        density: rng() < 0.3 ? "compact" : "normal",
      },
    };
  });
}

export async function captureWebapp(options: CaptureOptions): Promise<CaptureSummary> {
  const writer = await DatasetWriter.create(options.out, "webapp", WEBAPP_ROLES, options.overwrite);
  const demo = await openDemo("webapp-target", options.url);
  try {
    await withBrowser(async (browser) => {
      const { page, load } = await openDemoPage(browser);
      for (const { seed, viewport, query } of planWebappFrames(options.count, options.seedStart)) {
        const url = new URL(demo.url);
        for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
        await load(url, viewport);
        const truth = await page.evaluate(() => window.__UILENS_DOM_GT__!());
        await writer.add({ ...truth, split: splitForSeed(seed), viewport, png: await screenshot(page) });
      }
    });
    return await writer.finish();
  } catch (error) {
    writer.abort();
    throw error;
  } finally {
    await demo.close();
  }
}
