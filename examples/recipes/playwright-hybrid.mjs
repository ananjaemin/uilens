#!/usr/bin/env node
// Playwright locators for actions, uilens for what the user actually sees.
// Run from anywhere in this repo: node examples/recipes/playwright-hybrid.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
// In your own project: import { chromium } from "playwright"; import { UiLensEngine } from "@uilens/runtime";
import { openDemo } from "../../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../../packages/runtime/dist/index.js";
const { chromium } = createRequire(new URL("../../packages/capture/package.json", import.meta.url))("playwright");

const demo = await openDemo("webapp-target"); // stands in for your app
let engine, browser;
try {
  engine = await UiLensEngine.load(fileURLToPath(new URL("../../runs/webapp-lens", import.meta.url))); // load once per run
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const see = async () => engine.observe(await page.screenshot({ scale: "css" })); // css pixels == click coordinates

  // 1. Act through the DOM. The success toast is up when the dialog opens.
  await page.goto(`${demo.url}/?seed=901&view=board&toast=success`);
  await page.getByRole("button", { name: "New task" }).click();

  // 2. Assert on pixels: is the page dimmed, is the toast visible, is the background blocked?
  const open = await see();
  assert.equal(open.needsFallback, false, "The lens is unsure. Send this frame to a VLM or a person.");
  assert.ok(open.activeScreenStates.includes("modal_dimmed"), "page should be dimmed");
  assert.ok(open.activeScreenStates.includes("toast_visible"), "toast should be visible");
  assert.ok(open.suppressedOccluded > 0, "controls behind the dialog should be suppressed");

  // 3. Back to the DOM, then confirm that the page looks usable again.
  await page.getByRole("button", { name: "Close dialog" }).click();
  const closed = await see();
  assert.ok(!closed.activeScreenStates.includes("modal_dimmed"), "page should no longer be dimmed");

  console.log(`PASS: [${open.activeScreenStates}], ${open.suppressedOccluded} controls suppressed behind the dialog, ` +
    `observed in ${open.totalLatencyMs.toFixed(1)} ms`);
} finally {
  await Promise.allSettled([browser?.close(), engine?.close(), demo.close()]);
}
