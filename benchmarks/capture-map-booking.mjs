#!/usr/bin/env node
/**
 * Capture a labelled dataset from Wayfare (demos/map-booking).
 *
 * 450 frames by default: 360 train, 45 val, 45 test. Every frame has its own seed, so the lens sees
 * as many layouts as possible, and steps 0 to 7 take turns through the whole set.
 * Splits use separate seed ranges. Test seeds start at 50000 and are never trained on.
 *
 *   node benchmarks/capture-map-booking.mjs [--mode guided|clean] [--out <dir>] [--count 450] [--overwrite]
 *
 * --mode guided (default) writes data/map-booking: generic roles, and the next control is highlighted.
 * --mode clean writes data/map-booking-clean: one role per control and no highlight. Train it with
 * --preset wayfare_clean.
 *
 * Needs a built @uilens/capture: pnpm --filter @uilens/capture build
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startMapBookingServer } from "../demos/map-booking/server.mjs";
import { openDemoPage, screenshot, withBrowser } from "../packages/capture/dist/browser.js";
import { DatasetWriter } from "../packages/capture/dist/dataset.js";
import { WEBAPP_ROLES } from "../packages/capture/dist/types.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VIEWPORT = { width: 390, height: 844 };
/** Steps 0 to 6 each have one target; step 7 is the booked ride. */
const FRAMES_PER_CYCLE = 8;
const MODES = {
  guided: { out: "data/map-booking", roles: WEBAPP_ROLES },
  // Same order as WAYFARE_CLEAN_ROLES in trainer/uilens_trainer/presets.py.
  clean: {
    out: "data/map-booking-clean",
    roles: [
      "pin_pickup", "pin_dropoff", "pin_stop", "tier_wayfarex", "tier_comfort", "tier_black",
      "chip_curbside", "chip_quiet", "chip_bag", "toggle_priority", "btn_confirm",
    ],
  },
};
const SPLITS = [
  { split: "train", share: 0.8, seedStart: 0 },
  { split: "val", share: 0.1, seedStart: 40000 },
  { split: "test", share: 0.1, seedStart: 50000 },
];

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "guided" },
    out: { type: "string" },
    count: { type: "string", default: "450" },
    overwrite: { type: "boolean", default: false },
  },
});
const { mode } = values;
if (!Object.hasOwn(MODES, mode)) throw new Error(`--mode must be ${Object.keys(MODES).join(" or ")}, got ${mode}`);
const count = Number(values.count);
if (!Number.isInteger(count) || count < 80 || count % 10 || count > 45000) {
  throw new Error("--count must be a multiple of 10 from 80 to 45000, so every split has whole frames and covers all eight steps");
}

const writer = await DatasetWriter.create(values.out ?? resolve(ROOT, MODES[mode].out), "map", MODES[mode].roles, values.overwrite);
const demo = await startMapBookingServer();
try {
  await withBrowser(async (browser) => {
    const { page, load } = await openDemoPage(browser);
    await load(new URL(demo.url), VIEWPORT);
    for (const { split, share, seedStart } of SPLITS) {
      for (let i = 0; i < Math.round(count * share); i++) {
        // The step runs on across splits, so the 5 spare frames in val and in test cover different steps.
        const { screen_states, elements } = await page.evaluate(([seed, step, mode]) => {
          window.__MAP_BOOKING_SET_STATE__(seed, step, mode);
          return window.__MAP_BOOKING_GT__();
        }, [seedStart + i, writer.size % FRAMES_PER_CYCLE, mode]);
        const added = await writer.add({ screen_states, elements, split, viewport: VIEWPORT, png: await screenshot(page) });
        if (!added) throw new Error(`seed ${seedStart + i} repeats an earlier frame`);
      }
    }
  });
} finally {
  await demo.close();
}
console.log(JSON.stringify(await writer.finish(), null, 2));
