#!/usr/bin/env node
/**
 * Hybrid QA loop: how uilens fits next to the tools you already run.
 *
 *   I/O          Playwright          loads pages, takes screenshots, clicks
 *   Perception   uilens              screenshot -> elements + screen states, local CPU
 *   Harness      this file           plain rules decide the next action
 *   Fallback     vlmFallbackStub()   a placeholder for your VLM, for frames the lens is unsure about
 *   Flywheel     runs/hard-negatives those frames become training data once a person or your VLM labels them
 *
 * Page ground truth is read only to check a result, never to choose a click.
 *
 * Usage: node examples/hybrid-qa-loop/run.mjs [--out runs/hybrid-qa-report.json]
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openDemo } from "../../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { chromium } = createRequire(new URL("../../packages/capture/package.json", import.meta.url))("playwright");

// The flags each lens was compiled with, so a re-compile continues the same setup.
const LENSES = {
  webapp: { dir: "runs/webapp-lens", data: "data/webapp", flags: "--preset webapp --rare-aug --sub-lens embedded_canvas=../canvas-lens" },
  canvas: { dir: "runs/canvas-lens", data: "data/canvas", flags: "--preset canvas-nodetrail --no-rare-aug" },
};
const HARD_NEGATIVES = "runs/hard-negatives";
const DESKTOP = { width: 1280, height: 720 };

const round = (ms) => Number(ms.toFixed(1));
const ready = (page) => page.waitForFunction(() => document.documentElement.dataset.ready === "true");

/** The perception layer: one raw screenshot in, one structured observation out. */
async function look(page, engine, options) {
  const start = performance.now();
  const png = await page.screenshot({ type: "png", scale: "css" }); // css scale: image pixels == click coordinates
  const screenshotMs = performance.now() - start;
  const obs = await engine.observe(png, options);
  return { png, obs, screenshotMs, observeMs: obs.totalLatencyMs };
}

/** Step 1. Where the DOM has a good selector, use it. A lens adds nothing here. */
async function domFastPath({ page, urls, check }) {
  await page.goto(`${urls.webapp}/?seed=901&view=board`);
  await ready(page);
  const start = performance.now();
  await page.getByRole("button", { name: "New task" }).click();
  const clickMs = performance.now() - start;
  check("dialog opened from a DOM selector", await page.getByRole("dialog").isVisible());
  return { detail: `getByRole click in ${round(clickMs)} ms`, clickMs: round(clickMs) };
}

/** Step 2. The lens sees what a user sees: a dimmed page, a toast, and only the dialog's controls. */
async function visualStateGuard({ page, urls, webapp, check }) {
  await page.goto(`${urls.webapp}/?seed=901&view=board&modal=1&toast=success`);
  await ready(page);
  const { obs, screenshotMs, observeMs } = await look(page, webapp);
  check("modal_dimmed detected", obs.activeScreenStates.includes("modal_dimmed"));
  check("toast_visible detected", obs.activeScreenStates.includes("toast_visible"));
  check("behind-modal controls suppressed", obs.suppressedOccluded > 0);

  const close = obs.elements.find((el) => el.role === "modal_close");
  check("modal_close located", close !== undefined);
  await page.mouse.click(...close.center);
  check("DOM confirms the dialog is gone", (await page.getByRole("dialog").count()) === 0);
  const after = await look(page, webapp);
  check("lens confirms the page is no longer dimmed", !after.obs.activeScreenStates.includes("modal_dimmed"));
  return {
    detail: `${obs.suppressedOccluded} occluded controls suppressed, ${obs.elements.length} actionable`,
    activeScreenStates: obs.activeScreenStates,
    suppressedOccluded: obs.suppressedOccluded,
    actionableElements: obs.elements.length,
    modalCloseClickedAt: close.center.map(Math.round),
    screenshotMs: round(screenshotMs),
    observeMs: round(observeMs),
  };
}

/** Step 3. No DOM to query, so the lens is the eye and a for-loop is the hand. */
async function canvasHandoff({ page, urls, canvas, check }) {
  const nodes = 8;
  // Same settings as benchmarks/play-canvas.mjs. This lens is less reliable on larger boards.
  await page.setViewportSize({ width: 960, height: 640 });
  await page.goto(`${urls.canvas}/?seed=20001&nodes=${nodes}&previsited=0&theme=0`);
  await ready(page);
  const start = performance.now();
  for (let n = 1; n <= nodes; n++) {
    const { obs } = await look(page, canvas, { threshold: 0.3 });
    const target = obs.elements.find((el) => el.role === `node_${n}`);
    check(`node_${n} located`, target !== undefined);
    await page.mouse.click(...target.center);
  }
  const boardMs = round(performance.now() - start);
  const truth = await page.evaluate(() => window.__UILENS_CANVAS_GT__());
  check("board completed", truth.completed === true);
  check("no wrong clicks", truth.wrongClicks === 0);
  return {
    detail: `${truth.visitedCount}/${nodes} nodes in ${boardMs} ms, ${truth.wrongClicks} wrong clicks`,
    completed: truth.completed,
    wrongClicks: truth.wrongClicks,
    boardMs,
    llmTokensUsed: 0, // nothing in this loop can call a model API
  };
}

/**
 * Step 4. STUB, NOT A VLM INTEGRATION. uilens ships no VLM client and labels nothing by itself.
 * This placeholder only logs what would be sent and always returns null. Replace the body with your
 * own client. Its answer is not used below either: labeling the saved frame is up to you.
 */
async function vlmFallbackStub({ image, reason }) {
  console.log(`  [vlm stub] ${reason}\n  [vlm stub] placeholder: ${image} was NOT sent, no model is called`);
  return null;
}

/** Saves an unsure frame with what the lens predicted. Content-hashed, so re-runs do not pile up. */
function saveHardNegative({ png, obs, weak, lensKey, source, reason }) {
  const id = `${source.id}-${createHash("sha256").update(png).digest("hex").slice(0, 8)}`;
  const image = join(HARD_NEGATIVES, `${id}.png`);
  const metadata = join(HARD_NEGATIVES, `${id}.json`);
  const record = {
    capturedAt: new Date().toISOString(),
    lens: { ...weak.lens, dir: LENSES[lensKey].dir },
    source: source.query ?? source.id,
    reason,
    fallbackReasons: weak.fallbackReasons,
    image,
    screenStateScores: obs.screenStateScores,
    predictions: weak.elements, // a starting point for whoever labels the frame
    // A dataset.jsonl row (docs/SPEC.md, Section 2). `elements` stays null until someone labels it:
    // the trainer rejects null, while an empty list would teach the lens that nothing is there.
    datasetRow: { id, split: "train", image: `images/${id}.png`, ...obs.image, screen_states: null, elements: null },
  };
  mkdirSync(join(ROOT, HARD_NEGATIVES), { recursive: true });
  writeFileSync(join(ROOT, image), png);
  writeFileSync(join(ROOT, metadata), JSON.stringify(record, null, 2) + "\n");
  return { image, metadata };
}

/** `--steps` counts from zero and must exceed the step in last.pt. `-next` keeps the working lens intact. */
function recompileCommand({ dir, data, flags }) {
  return `cd trainer && uv run uilens-train --resume ../${dir}/last.pt --steps 1800 --lr 8e-4 --dataset ../${data} --out ../${dir}-next ${flags}`;
}

async function flywheel({ page, urls, webapp, check }) {
  await page.setViewportSize(DESKTOP);
  // The first frame is a known gap: canvas-lens never trained on canvases inside PulseBoard.
  // Once a re-compile closes it, the second (a page unlike either app) still shows the loop.
  const sources = [
    { id: "pulseboard-embedded-canvas", query: "?seed=901&view=canvas" },
    { id: "unknown-page", html: '<body style="margin:0;background:#0b1020"></body>' },
  ];
  for (const source of sources) {
    if (source.html) {
      await page.goto("about:blank");
      await page.setContent(source.html);
    } else {
      await page.goto(`${urls.webapp}/${source.query}`);
      await ready(page);
    }
    const { png, obs } = await look(page, webapp);
    const weak = [obs, obs.subLensResult].find((result) => result?.needsFallback);
    if (!weak) continue;

    const lensKey = weak === obs ? "webapp" : "canvas";
    const reason = `${weak.lens.name} is unsure: ${weak.fallbackReasons.join(", ")} (${weak.elements.length} element(s))`;
    const saved = saveHardNegative({ png, obs, weak, lensKey, source, reason });
    await vlmFallbackStub({ image: saved.image, reason });

    const command = recompileCommand(LENSES[lensKey]);
    console.log(`  [flywheel] saved ${saved.metadata}`);
    console.log(`  [flywheel] nothing is labeled yet: fill in datasetRow yourself, add it and the image to ${LENSES[lensKey].data}, then:\n    ${command}`);
    check("hard negative captured", true);
    return { detail: `${weak.lens.name} -> ${saved.image}`, reason, fallbackReasons: weak.fallbackReasons, ...saved, vlmHandoffs: 1, vlmCalls: 0, recompileCommand: command };
  }
  check("a frame triggered needsFallback", false);
}

const STEPS = [
  ["DOM fast path", "Playwright", domFastPath],
  ["Visual state + modal guard", "uilens", visualStateGuard],
  ["DOM-less canvas", "uilens + rules", canvasHandoff],
  ["Fallback + flywheel", "VLM stub", flywheel],
];

/** Runs one step. A failed check stops that step only, so the report always covers all four. */
async function runStep([name, layer, step], context) {
  const checks = [];
  const check = (label, ok) => {
    checks.push({ label, ok });
    if (!ok) throw new Error(`check failed: ${label}`);
  };
  const start = performance.now();
  let result;
  try {
    result = { ok: true, ...(await step({ ...context, check })) };
  } catch (error) {
    result = { ok: false, detail: error.message.split("\n")[0] };
  }
  return { name, layer, ...result, stepMs: round(performance.now() - start), checks };
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string", default: join(ROOT, "runs/hybrid-qa-report.json") } } });
  const cleanups = []; // filled as things start, so a failed launch still stops what came before it
  const steps = [];
  try {
    const start = async (promise) => {
      const resource = await promise;
      cleanups.push(() => resource.close());
      return resource;
    };
    const webappDemo = await start(openDemo("webapp-target"));
    const canvasDemo = await start(openDemo("canvas-bench"));
    const webapp = await start(UiLensEngine.load(join(ROOT, LENSES.webapp.dir)));
    const canvas = await start(UiLensEngine.load(join(ROOT, LENSES.canvas.dir)));
    const browser = await start(chromium.launch());
    const page = await browser.newPage({ viewport: DESKTOP });
    page.setDefaultTimeout(10_000);

    const urls = { webapp: webappDemo.url, canvas: canvasDemo.url };
    for (const step of STEPS) {
      console.log(`> ${step[0]}`);
      steps.push(await runStep(step, { page, urls, webapp, canvas }));
    }
  } finally {
    await Promise.allSettled(cleanups.map((close) => close()));
  }

  const report = { ok: steps.every((step) => step.ok), llmTokensUsed: 0, steps };
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

  console.log(`\n${"Step".padEnd(28)}${"Layer".padEnd(16)}${"Result".padEnd(8)}${"ms".padStart(6)}  Detail`);
  for (const { name, layer, ok, stepMs, detail } of steps) {
    console.log(`${name.padEnd(28)}${layer.padEnd(16)}${(ok ? "PASS" : "FAIL").padEnd(8)}${stepMs.toFixed(0).padStart(6)}  ${detail}`);
  }
  console.log(`\nLLM tokens used: 0. Report: ${relative(ROOT, out)}`);
  if (!report.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
