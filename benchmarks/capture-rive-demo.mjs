#!/usr/bin/env node
/**
 * Capture a labelled dataset from Harborlight (demos/rive-demo), whose controls are all drawn by Rive.
 *
 * 400 frames by default: 320 train, 40 val, 40 test. Every frame has its own seed, and each split has
 * its own seed range. Test seeds start at 50000 and are never trained on. Labels come from the page's
 * __UILENS_CANVAS_GT__ hook, so nothing is labelled by hand.
 *
 *   npm install --prefix demos/rive-demo
 *   node benchmarks/capture-rive-demo.mjs [--out data/rive-demo] [--count 400] [--jobs 4] [--overwrite]
 *
 * Animations run on a fake clock: a frame is taken at a seeded moment without waiting for it.
 * Needs a built @uilens/capture (pnpm --filter @uilens/capture build) and Playwright's Chromium.
 */
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startRiveDemoServer } from "../demos/rive-demo/server.mjs";
import { openDemoPage, screenshot } from "../packages/capture/dist/browser.js";
import { DatasetWriter } from "../packages/capture/dist/dataset.js";
import { WEBAPP_ROLES } from "../packages/capture/dist/types.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const VIEWPORTS = [[390, 844], [1280, 800], [430, 932], [1024, 768], [768, 1024]].map(([width, height]) => ({ width, height }));
const SPLITS = [
  { split: "train", share: 0.8, seedStart: 0 },
  { split: "val", share: 0.1, seedStart: 40000 },
  { split: "test", share: 0.1, seedStart: 50000 },
];
/** Long enough for the slowest toggle in the .riv files, the 1.25 s day to night change. */
const SETTLE_MS = 1500;

const { values } = parseArgs({
  options: {
    out: { type: "string", default: resolve(ROOT, "data/rive-demo") },
    count: { type: "string", default: "400" },
    jobs: { type: "string", default: "4" },
    overwrite: { type: "boolean", default: false },
  },
});
const count = Number(values.count);
const jobs = Number(values.jobs);
if (!Number.isInteger(count) || count < 50 || count % 10) throw new Error("--count must be a multiple of 10, at least 50");
if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs must be a positive integer");

async function capture({ page, load }, url, { split, seed, viewport }) {
  await load(new URL(`${url}/?seed=${seed}`), viewport);
  // A real session has the pointer resting on the last control it clicked, so half the frames hover one.
  const { elements: controls } = await page.evaluate(() => window.__UILENS_CANVAS_GT__());
  const hovered = seed % 2 ? controls[seed % controls.length] : null;
  await page.mouse.move(...(hovered ? [(hovered.bbox[0] + hovered.bbox[2]) / 2, (hovered.bbox[1] + hovered.bbox[3]) / 2] : [1, 1]));
  await page.clock.runFor(SETTLE_MS + ((seed * 137) % 1000));
  const { screen_states, elements } = await page.evaluate(() => window.__UILENS_CANVAS_GT__());
  return { screen_states, elements, split, viewport, png: await screenshot(page) };
}

const plan = SPLITS.flatMap(({ split, share, seedStart }) =>
  Array.from({ length: Math.round(count * share) }, (_, i) => ({ split, seed: seedStart + i, viewport: VIEWPORTS[i % VIEWPORTS.length] })));
const writer = await DatasetWriter.create(values.out, "rive", WEBAPP_ROLES, values.overwrite);
const demo = await startRiveDemoServer();
try {
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const pages = await Promise.all(Array.from({ length: jobs }, async () => {
      const opened = await openDemoPage(browser);
      await opened.page.clock.install({ time: 0 });
      await opened.page.clock.pauseAt(1000); // from here time only moves with runFor
      return opened;
    }));
    // Pages work side by side, but frames are written in seed order so file names stay the same.
    for (let i = 0; i < plan.length; i += jobs) {
      const batch = plan.slice(i, i + jobs);
      const shots = await Promise.all(batch.map((item, j) => capture(pages[j], demo.url, item)));
      for (const [j, frame] of shots.entries()) {
        if (!(await writer.add(frame))) throw new Error(`seed ${batch[j].seed} repeats an earlier frame`);
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await demo.close();
}
console.log(JSON.stringify(await writer.finish(), null, 2));
