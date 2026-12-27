#!/usr/bin/env node
/**
 * Capture a labelled dataset from PulseFlow Mobile (demos/mobile-canvas).
 *
 * 450 frames by default: 360 train, 45 val, 45 test. Every frame has its own seed, so the lens sees
 * as many layouts as possible, and each split holds the same number of frames for steps 0 to 8.
 * Splits use separate seed ranges. Test seeds start at 50000 and are never trained on.
 *
 *   node benchmarks/capture-mobile-canvas.mjs [--out data/mobile-canvas] [--count 450] [--overwrite]
 *
 * Needs a built @uilens/capture: pnpm --filter @uilens/capture build
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startMobileCanvasServer } from "../demos/mobile-canvas/server.mjs";
import { openDemoPage, screenshot, withBrowser } from "../packages/capture/dist/browser.js";
import { DatasetWriter } from "../packages/capture/dist/dataset.js";
import { WEBAPP_ROLES } from "../packages/capture/dist/types.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VIEWPORT = { width: 390, height: 844 };
/** Steps 0 to 7 each have one target; step 8 is the deployed release. */
const FRAMES_PER_CYCLE = 9;
const SPLITS = [
  { split: "train", share: 0.8, seedStart: 0 },
  { split: "val", share: 0.1, seedStart: 40000 },
  { split: "test", share: 0.1, seedStart: 50000 },
];

const { values } = parseArgs({
  options: {
    out: { type: "string", default: resolve(ROOT, "data/mobile-canvas") },
    count: { type: "string", default: "450" },
    overwrite: { type: "boolean", default: false },
  },
});
const count = Number(values.count);
if (!Number.isInteger(count) || count < 90 || count % 90 || count > 45000) {
  throw new Error("--count must be a multiple of 90 up to 45000, so every split covers all nine steps equally");
}

const writer = await DatasetWriter.create(values.out, "mobile", WEBAPP_ROLES, values.overwrite);
const demo = await startMobileCanvasServer();
try {
  await withBrowser(async (browser) => {
    const { page, load } = await openDemoPage(browser);
    await load(new URL(demo.url), VIEWPORT);
    for (const { split, share, seedStart } of SPLITS) {
      for (let i = 0; i < Math.round(count * share); i++) {
        const { screen_states, elements } = await page.evaluate(([seed, step]) => {
          window.__MOBILE_CANVAS_SET_STATE__(seed, step);
          return window.__UILENS_CANVAS_GT__();
        }, [seedStart + i, i % FRAMES_PER_CYCLE]);
        const added = await writer.add({ screen_states, elements, split, viewport: VIEWPORT, png: await screenshot(page) });
        if (!added) throw new Error(`seed ${seedStart + i} repeats an earlier frame`);
      }
    }
  });
} finally {
  await demo.close();
}
console.log(JSON.stringify(await writer.finish(), null, 2));
