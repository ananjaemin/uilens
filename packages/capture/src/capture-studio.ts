import { openDemoPage, screenshot, withBrowser } from "./browser.js";
import { DatasetWriter } from "./dataset.js";
import { openDemo } from "./demo-server.js";
import { planSeeds, splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type CaptureOptions, type CaptureSummary } from "./types.js";

declare global {
  interface Window {
    __STUDIO_SET_STATE__?: (seed: number, step: number) => void;
  }
}

/** The studio is a fixed-size canvas. */
const VIEWPORT = { width: 960, height: 640 };
/** Steps 0 to 7 each have one target; step 8 is the finished pipeline. */
const FRAMES_PER_SEED = 9;

/** The studio uses the webapp roles, so its dataset trains with the `webapp` preset. */
export async function captureStudio(options: CaptureOptions): Promise<CaptureSummary> {
  const writer = await DatasetWriter.create(options.out, "studio", WEBAPP_ROLES, options.overwrite);
  const demo = await openDemo("canvas-studio", options.url);
  try {
    await withBrowser(async (browser) => {
      const { page, load } = await openDemoPage(browser);
      await load(new URL(demo.url), VIEWPORT);
      for (const { seed, variant: step } of planSeeds(options.count, options.seedStart, FRAMES_PER_SEED)) {
        const { screen_states, elements } = await page.evaluate(([nextSeed, nextStep]) => {
          window.__STUDIO_SET_STATE__!(nextSeed, nextStep);
          return window.__UILENS_CANVAS_GT__!();
        }, [seed, step] as const);
        await writer.add({ screen_states, elements, split: splitForSeed(seed), viewport: VIEWPORT, png: await screenshot(page) });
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
