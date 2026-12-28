#!/usr/bin/env node
// Turn a Playwright flow you already have into a labelled dataset for your own lens.
// Run from anywhere in this repo: node examples/recipes/playwright-auto-capture.mjs [out-dir]
//
// In a @playwright/test file, capture every test without touching its body:
//   const collector = createPlaywrightCollector({ out: "data/my-app", overwrite: true });
//   test.beforeEach(({ page }) => { collector.attach(page); });
//   test.afterAll(() => collector.finish());
// Run that file with --workers=1 --retries=0, because each worker process would start the dataset
// again, and with `launchOptions: { slowMo: 400 }`, so each state stays up long enough to be captured.
import { createRequire } from "node:module";
// In your own project: import { chromium } from "playwright"; import { createPlaywrightCollector } from "@uilens/capture";
import { openDemo } from "../../packages/capture/dist/demo-server.js";
import { createPlaywrightCollector } from "../../packages/capture/dist/index.js";
const { chromium } = createRequire(new URL("../../packages/capture/package.json", import.meta.url))("playwright");

const demo = await openDemo("webapp-target"); // stands in for your app
let browser;
try {
  browser = await chromium.launch({ slowMo: 400 });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(5_000);

  const collector = createPlaywrightCollector({ out: process.argv[2] ?? "data/playwright", overwrite: true }); // 1. create
  // The demo keeps its view in the query. With one path per screen, `collector.attach(page)` is enough.
  collector.attach(page, { screenGroupOf: () => new URL(page.url()).searchParams.get("view") }); // 2. attach

  // Your existing test, unchanged. Page loads and clicks are captured in the background.
  await page.goto(`${demo.url}/?seed=7&view=board`);
  await page.getByRole("button", { name: "New task" }).click();
  await collector.capture(page, { screenGroup: "board" }); // optional: never miss a state that matters
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.goto(`${demo.url}/?seed=7&view=settings`);
  await page.getByRole("tab", { name: "Members" }).click();
  await page.goto(`${demo.url}/?seed=7&view=billing`);
  await page.getByRole("tab", { name: "Invoices" }).click();

  const { frames, splits, out } = await collector.finish(); // 3. finish
  console.log(`Wrote ${frames} frames to ${out} (train ${splits.train}, val ${splits.val}, test ${splits.test})`);
} finally {
  await Promise.allSettled([browser?.close(), demo.close()]);
}
