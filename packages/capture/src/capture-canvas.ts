import { openDemoPage, screenshot, withBrowser } from "./browser.js";
import { DatasetWriter } from "./dataset.js";
import { openDemo } from "./demo-server.js";
import { createRng, pick, planSeeds, splitForSeed } from "./random.js";
import { CANVAS_ROLES, type CaptureOptions, type CaptureSummary, type PageGroundTruth, type Viewport } from "./types.js";

declare global {
  interface Window {
    __UILENS_CANVAS_GT__?: () => PageGroundTruth;
    __UILENS_CANVAS_HUD__?: (visible?: boolean, frozenMs?: number | null) => void;
  }
}

const VIEWPORTS: readonly Viewport[] = [
  { width: 960, height: 640 },
  { width: 1280, height: 720 },
];
const FRAMES_PER_SEED = 12;

export interface CanvasFramePlan {
  seed: number;
  viewport: Viewport;
  nodes: number;
  previsited: number;
  theme: number;
  /** Timer value to show in the HUD, or null to hide it. */
  hudMs: number | null;
}

export function planCanvasFrames(count: number, seedStart: number): CanvasFramePlan[] {
  return planSeeds(count, seedStart, FRAMES_PER_SEED).map(({ seed, variant }) => {
    const rng = createRng(seed, variant);
    // Twelve variants give each node count one fresh board and one in progress.
    // Without the fresh half, low node numbers would hardly ever appear unvisited.
    const nodes = 5 + ((variant + seed) % 6);
    const fresh = (variant + Math.floor(variant / 6)) % 2 === 0;
    return {
      seed,
      viewport: pick(rng, VIEWPORTS),
      nodes,
      previsited: fresh ? 0 : 1 + Math.floor(rng() * (nodes - 1)),
      theme: Math.floor(rng() * 4),
      hudMs: rng() < 0.4 ? Math.floor(rng() * 45_000) : null,
    };
  });
}

export async function captureCanvas(options: CaptureOptions): Promise<CaptureSummary> {
  const writer = await DatasetWriter.create(options.out, "canvas", CANVAS_ROLES, options.overwrite);
  const demo = await openDemo("canvas-bench", options.url);
  try {
    await withBrowser(async (browser) => {
      const { page, load } = await openDemoPage(browser);
      for (const { seed, viewport, nodes, previsited, theme, hudMs } of planCanvasFrames(options.count, options.seedStart)) {
        const url = new URL(demo.url);
        for (const [name, value] of Object.entries({ seed, nodes, previsited, theme })) url.searchParams.set(name, String(value));
        await load(url, viewport);
        const { screen_states, elements } = await page.evaluate((frozenMs) => {
          if (frozenMs !== null) window.__UILENS_CANVAS_HUD__!(true, frozenMs);
          return window.__UILENS_CANVAS_GT__!();
        }, hudMs);
        await writer.add({ screen_states, elements, split: splitForSeed(seed), viewport, png: await screenshot(page) });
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
