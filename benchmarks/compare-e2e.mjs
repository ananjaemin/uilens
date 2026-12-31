#!/usr/bin/env node
/**
 * Playwright DOM selectors vs uilens, on the same pages and the same unseen seeds.
 *
 *   A  Plain button click          The DOM has a clean selector.
 *   B  Controls behind a modal     The DOM still lists them. What does each tool report?
 *   C  HTML5 <canvas> board        There is no DOM for the nodes.
 *
 * Page ground truth is read only to score results, never to pick a target. The lenses
 * trained on seeds 0-39, so the default seeds are unseen.
 *
 * Usage: node benchmarks/compare-e2e.mjs [--seeds 10] [--seed-start 30000] [--threads 4] [--out <path>]
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const WEBAPP_LENS = "runs/webapp-lens";
const CANVAS_LENS = "runs/canvas-lens";
const NODES = 8;
// Threshold and first size as in play-canvas.mjs. The second shows how far the result depends on size.
const CANVAS_THRESHOLD = 0.3;
const CANVAS_VIEWPORT = { width: 960, height: 640 };
const LARGE_VIEWPORT = { width: 1280, height: 720 };
const IOU_MATCH = 0.5; // same as trainer/uilens_trainer/metrics.py

const sum = (values) => values.reduce((total, value) => total + value, 0);

/** Median, averaging the middle two for even counts. */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(value.toFixed(2));
}

async function timed(run) {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}

async function open(page, url) {
  await page.goto(url);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
}

const screenshot = (page) => page.screenshot({ type: "png", scale: "css" });

// ------------------------------------------------------------------ A: plain button click

/** `.first()` alone would wait forever on seeds where the first button is disabled. */
const FIRST_BUTTON = '[data-uilens-role="button"]:not([disabled])';

async function clickWithDom(page) {
  const click = await timed(() => page.locator(FIRST_BUTTON).first().click());
  return { totalMs: click.ms };
}

async function clickWithLens(page, engine) {
  const shot = await timed(() => screenshot(page));
  const look = await timed(() => engine.observe(shot.value));
  // Same target as the selector: the leftmost enabled button in the top row.
  const buttons = look.value.elements.filter((el) => el.role === "button" && !el.states.includes("disabled"));
  const top = Math.min(...buttons.map((el) => el.center[1]));
  const [target] = buttons.filter((el) => el.center[1] - top < 12).sort((a, b) => a.center[0] - b.center[0]);
  const click = await timed(async () => target && page.mouse.click(...target.center));
  return {
    totalMs: shot.ms + look.ms + click.ms,
    screenshotMs: shot.ms,
    observeMs: look.ms,
    clickMs: click.ms,
  };
}

async function scenarioA({ page, url, engine, seeds }) {
  const runs = { dom: [], uilens: [] };
  const arms = [["dom", clickWithDom], ["uilens", clickWithLens]];
  // One unmeasured round first, then swap the order each seed so neither arm always runs warm.
  for (const [i, seed] of [seeds[0] - 1, ...seeds].entries()) {
    for (const [arm, act] of i % 2 ? arms : [...arms].reverse()) {
      await open(page, `${url}/?seed=${seed}&view=board`);
      const expected = await page.evaluate((selector) => {
        addEventListener("click", (event) => (window.clicked = event.target.closest("[data-action]")?.dataset.action), true);
        return document.querySelector(selector).dataset.action;
      }, FIRST_BUTTON);
      const result = await act(page, engine);
      const landed = (await page.evaluate(() => window.clicked)) === expected;
      if (i > 0) runs[arm].push({ ...result, landed });
    }
  }
  const pick = (arm, key) => median(runs[arm].map((run) => run[key]));
  const hits = (arm) => `${runs[arm].filter((run) => run.landed).length} / ${seeds.length}`;
  const domMs = pick("dom", "totalMs");
  const uilensMs = pick("uilens", "totalMs");
  return {
    playwrightDom: { medianMs: domMs, correctClicks: hits("dom") },
    uilens: {
      medianMs: uilensMs,
      correctClicks: hits("uilens"),
      medianBreakdownMs: {
        screenshot: pick("uilens", "screenshotMs"),
        observe: pick("uilens", "observeMs"),
        click: pick("uilens", "clickMs"),
      },
    },
    faster: domMs <= uilensMs ? "playwrightDom" : "uilens",
  };
}

// ------------------------------------------------------------------ B: behind-modal occlusion

function iou(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const area = (box) => (box[2] - box[0]) * (box[3] - box[1]);
  return (w * h) / (area(a) + area(b) - w * h);
}

/** Mirrors MetricAccumulator in trainer/uilens_trainer/metrics.py, so counts match the README's. */
function scoreModalFrame(detections, truth) {
  const isBehind = (el) => el.states.includes("occluded_behind_modal");
  const behind = truth.filter(isBehind);
  const free = truth.filter((el) => !isBehind(el));
  const foreground = free.length;
  const strays = [];
  for (const det of [...detections].sort((a, b) => b.score - a.score)) {
    const best = free.map((el) => iou(det.bbox, el.bbox)).reduce((b, v, i, all) => (v > (all[b] ?? 0) ? i : b), -1);
    if (best >= 0 && iou(det.bbox, free[best].bbox) >= IOU_MATCH) free.splice(best, 1);
    else strays.push(det);
  }
  const touches = ({ bbox, center: [x, y] }, el) =>
    iou(bbox, el.bbox) >= IOU_MATCH || (x >= el.bbox[0] && x <= el.bbox[2] && y >= el.bbox[1] && y <= el.bbox[3]);
  return {
    labelledBehindModal: behind.length,
    behindModalFalsePositives: strays.filter((det) => behind.some((el) => touches(det, el))).length,
    foreground,
    foregroundFound: foreground - free.length,
  };
}

/** Same check as `isVisible()` on every match, in one round trip instead of one per element. */
export const countVisible = (locator) => locator.filter({ visible: true }).count();

async function scenarioB({ page, url, engine, seeds }) {
  const frames = [];
  for (const seed of seeds) {
    await open(page, `${url}/?seed=${seed}&view=board&modal=1`);
    const obs = await engine.observe(await screenshot(page));

    // In this app everything outside the dialog lives in #app.
    const controls = page.locator("#app").locator("button, a[href], input");
    const domControls = await controls.count();
    const domIsVisible = await countVisible(controls);
    // Counter-check: isVisible() ignores the backdrop, but click() hit-tests and refuses.
    // A trial click does every check without clicking.
    const behindButton = page.locator("#app button:not([disabled])").first();
    const clickRefused = await behindButton.click({ trial: true, timeout: 500 }).then(() => false, (error) => {
      if (error.name !== "TimeoutError") throw error;
      return true;
    });

    const truth = await page.evaluate(() => window.__UILENS_DOM_GT__().elements);
    frames.push({
      seed,
      domControls,
      domIsVisible,
      domClickRefused: clickRefused,
      uilensSuppressed: obs.suppressedOccluded,
      ...scoreModalFrame(obs.elements, truth),
    });
  }
  const total = (key) => sum(frames.map((frame) => Number(frame[key])));
  return {
    playwrightDom: {
      behindModalControls: total("domControls"),
      reportedVisible: total("domIsVisible"),
      framesWhereTrialClickRefused: `${total("domClickRefused")} / ${frames.length}`,
    },
    uilens: {
      suppressedOccluded: total("uilensSuppressed"),
      behindModalFalsePositives: total("behindModalFalsePositives"),
      labelledBehindModal: total("labelledBehindModal"),
      foregroundFound: `${total("foregroundFound")} / ${total("foreground")}`,
    },
    notes: [
      "The two counts cover different sets: DOM counts button/a/input anywhere in the page, uilens counts all 12 roles (also cards and chips) visible in the viewport.",
      "The DOM result is about queries such as isVisible(). Playwright's click() has its own hit test, see framesWhereTrialClickRefused.",
    ],
    frames,
  };
}

// ------------------------------------------------------------------ C: DOM-less canvas

async function playBoards({ page, url, engine, seeds }, viewport) {
  await page.setViewportSize(viewport);
  const boards = [];
  for (const [i, seed] of seeds.entries()) {
    await open(page, `${url}/?seed=${seed}&nodes=${NODES}&previsited=0&theme=${i % 4}`);

    const domInteractive = await page.locator("canvas *, a, button, input, select, textarea, [role], [tabindex]").count();
    let domNodesFound = 0;
    for (let n = 1; n <= NODES; n++) {
      const name = String(n);
      const byText = page.getByText(name, { exact: true });
      const byRole = page.getByRole("button", { name, exact: true });
      if ((await byText.or(byRole).count()) > 0) domNodesFound++;
    }

    // Closed loop: a fresh screenshot before every click.
    const play = await timed(async () => {
      for (let n = 1; n <= NODES; n++) {
        const obs = await engine.observe(await screenshot(page), { threshold: CANVAS_THRESHOLD });
        const target = obs.elements.find((el) => el.role === `node_${n}`);
        if (!target) return;
        await page.mouse.click(...target.center);
      }
    });
    const truth = await page.evaluate(() => window.__UILENS_CANVAS_GT__());
    boards.push({
      seed,
      domInteractive,
      domNodesFound,
      completed: truth.completed,
      wrongClicks: truth.wrongClicks,
      boardMs: Number(play.ms.toFixed(1)),
    });
  }
  return boards;
}

async function scenarioC(context) {
  const boards = await playBoards(context, CANVAS_VIEWPORT);
  const largeBoards = await playBoards(context, LARGE_VIEWPORT);
  const count = (list, test) => `${list.filter(test).length} / ${list.length}`;
  const won = (board) => board.completed && board.wrongClicks === 0;
  return {
    nodesPerBoard: NODES,
    viewport: CANVAS_VIEWPORT,
    threshold: CANVAS_THRESHOLD,
    playwrightDom: {
      interactiveElements: sum(boards.map((board) => board.domInteractive)),
      boardsSolvableBySelector: count(boards, (board) => board.domNodesFound === NODES),
    },
    uilens: {
      boardsCompleted: count(boards, won),
      wrongClicks: sum(boards.map((board) => board.wrongClicks)),
      medianBoardMs: median(boards.map((board) => board.boardMs)),
      llmTokensUsed: 0,
    },
    uilensAtLargerViewport: {
      viewport: LARGE_VIEWPORT,
      boardsCompleted: count(largeBoards, won),
      wrongClicks: sum(largeBoards.map((board) => board.wrongClicks)),
    },
    boards,
    largeBoards,
  };
}

// ------------------------------------------------------------------ main

async function main() {
  const { values } = parseArgs({
    options: {
      seeds: { type: "string", default: "10" },
      "seed-start": { type: "string", default: "30000" },
      threads: { type: "string", default: "4" },
      out: { type: "string", default: join(ROOT, "runs/bench-e2e-comparison.json") },
    },
  });
  const threads = Number(values.threads);
  const seeds = Array.from({ length: Number(values.seeds) }, (_, i) => Number(values["seed-start"]) + i);

  const cleanups = []; // filled as things start, so a failed launch still stops what came before it
  let scenarios;
  try {
    const start = async (promise) => {
      const resource = await promise;
      cleanups.push(() => resource.close());
      return resource;
    };
    const webappDemo = await start(openDemo("webapp-target"));
    const canvasDemo = await start(openDemo("canvas-bench"));
    const webappLens = await start(UiLensEngine.load(join(ROOT, WEBAPP_LENS), { threads }));
    const canvasLens = await start(UiLensEngine.load(join(ROOT, CANVAS_LENS), { threads }));
    const browser = await start(chromium.launch());
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.setDefaultTimeout(10_000);

    const webapp = { page, url: webappDemo.url, engine: webappLens, seeds };
    scenarios = {
      A_standardDomClick: await scenarioA(webapp),
      B_behindModalOcclusion: await scenarioB(webapp),
      C_domlessCanvas: await scenarioC({ page, url: canvasDemo.url, engine: canvasLens, seeds }),
    };
  } finally {
    await Promise.allSettled(cleanups.map((close) => close()));
  }

  const report = {
    lenses: { webapp: WEBAPP_LENS, canvas: CANVAS_LENS },
    seeds,
    environment: { cpu: cpuLabel(), platform: process.platform, node: process.version, threads },
    scenarios,
  };
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

  // Per-seed rows stay in the file.
  console.log(JSON.stringify(report, (key, value) => (["frames", "boards", "largeBoards"].includes(key) ? undefined : value), 2));
}

// Importing this file for its helpers must not start the benchmark.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
