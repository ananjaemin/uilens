#!/usr/bin/env node
/**
 * Accessibility-tree snapshot vs uilens compact summary: tokens, latency and blind spots.
 *
 *   web     The 40 held-out test frames of the PulseBoard dataset, replayed live from their
 *           capture plan. Each replay is checked against the stored labels.
 *   canvas  5 unseen NodeTrail boards, where nothing on the board exists in the DOM.
 *
 * Page ground truth is read only to group and score screens. Tokens are exact o200k_base
 * counts, so the trainer venv needs tiktoken:
 *   uv pip install --python trainer/.venv/bin/python tiktoken
 *
 * Usage: node benchmarks/bench-a11y-tokens.mjs [--repeats 5] [--threads 4] [--out <path>]
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { planWebappFrames } from "../packages/capture/dist/capture-webapp.js";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { splitForSeed } from "../packages/capture/dist/random.js";
import { UiLensEngine, formatCompactSummary } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromCapture = createRequire(new URL("../packages/capture/package.json", import.meta.url));
const { chromium } = requireFromCapture("playwright");

const WEBAPP_LENS = "runs/webapp-lens";
const CANVAS_LENS = "runs/canvas-lens";
const DATASET = "data/webapp/dataset.jsonl";
const DATASET_SEED_START = 0;
const DENSE_ELEMENTS = 40;
const CANVAS_SEEDS = [30000, 30001, 30002, 30003, 30004];
const CANVAS_VIEWPORT = { width: 960, height: 640 };
const CANVAS_THRESHOLD = 0.3; // same as play-canvas.mjs
const NODES = 8;
const IOU_MATCH = 0.5; // same as trainer/uilens_trainer/metrics.py

/** Dataset role -> roles Playwright can print for it. Cards and chips are not controls. */
const ARIA_ROLES = {
  button: ["button"],
  icon_button: ["button"],
  link: ["link"],
  text_input: ["textbox", "searchbox"],
  checkbox_toggle: ["checkbox", "switch"],
  tab: ["tab"],
  menu_item: ["menuitem"],
};

const round = (value, digits = 2) => (value === null ? null : Number(value.toFixed(digits)));
const sum = (values) => values.reduce((total, value) => total + value, 0);

/** Linearly interpolated median. */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) / 2;
  const low = sorted[Math.floor(position)];
  return low + (sorted[Math.ceil(position)] - low) * (position % 1);
}
const stats = (values) => ({
  median: round(median(values)),
  mean: round(values.length ? sum(values) / values.length : null),
});

/** Median latency over several runs. The value comes from the last run. */
async function measure(repeats, run) {
  const times = [];
  let value;
  for (let i = 0; i < repeats; i++) {
    const start = performance.now();
    value = await run();
    times.push(performance.now() - start);
  }
  return { value, ms: round(median(times)) };
}

const screenshot = (page) =>
  page.screenshot({ type: "png", animations: "disabled", caret: "hide", scale: "css" });

async function open(page, url, viewport) {
  await page.setViewportSize(viewport);
  await page.goto(url);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
}

function iou(a, b) {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (width <= 0 || height <= 0) return 0;
  const area = ([x1, y1, x2, y2]) => (x2 - x1) * (y2 - y1);
  return (width * height) / (area(a) + area(b) - width * height);
}

/** Texts to tokenize; counts are filled in by one tiktoken process at the end. */
const pending = [];
const countLater = (target, key, text) => pending.push({ target, key, text });

function fillTokenCounts() {
  const code = [
    "import json, sys, tiktoken",
    "enc = tiktoken.get_encoding('o200k_base')",
    "print(json.dumps([len(enc.encode(t, disallowed_special=())) for t in json.load(sys.stdin)]))",
  ].join("\n");
  const result = spawnSync(join(ROOT, "trainer/.venv/bin/python"), ["-c", code], {
    input: JSON.stringify(pending.map(({ text }) => text)),
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  if (result.status !== 0) throw new Error(`tiktoken failed: ${result.error?.message ?? result.stderr}`);
  JSON.parse(result.stdout).forEach((count, i) => (pending[i].target[pending[i].key] = count));
}

async function measureAria(page, repeats) {
  const plain = await measure(repeats, () => page.locator("body").ariaSnapshot());
  const ai = await measure(repeats, () => page.locator("body").ariaSnapshot({ mode: "ai" }));
  const row = { ms: plain.ms, chars: plain.value.length, tokens: null, aiModeMs: ai.ms, aiModeTokens: null };
  countLater(row, "tokens", plain.value);
  countLater(row, "aiModeTokens", ai.value);
  return { row, text: plain.value, aiText: ai.value };
}

async function measureLens(page, engine, repeats, options) {
  const shot = await measure(repeats, () => screenshot(page));
  const look = await measure(repeats, () => engine.observe(shot.value, options));
  const text = formatCompactSummary(look.value, { boxes: false });
  const row = {
    screenshotMs: shot.ms,
    observeMs: look.ms,
    totalMs: round(shot.ms + look.ms),
    chars: text.length,
    tokens: null,
    elements: look.value.elements.length,
    needsFallback: look.value.needsFallback,
  };
  countLater(row, "tokens", text);
  return { row, obs: look.value };
}

// ------------------------------------------------------------------ web screens

/** The test frames of the dataset, rebuilt from the deterministic capture plan. */
function testFrames() {
  const records = readFileSync(join(ROOT, DATASET), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return planWebappFrames(records.length, DATASET_SEED_START)
    .map((plan, i) => ({ ...plan, record: records[i] }))
    .filter(({ seed }) => splitForSeed(seed) === "test");
}

/**
 * How many behind-modal controls a snapshot lists. A control the dialog also shows
 * (same role and name) is matched to the dialog first, so it is never blamed on the page behind.
 */
function countBehindModal(snapshot, truth) {
  const lines = snapshot.split("\n");
  const isBehind = (el) => el.states.includes("occluded_behind_modal");
  const controls = truth.elements.filter((el) => ARIA_ROLES[el.role] && el.text);
  const take = (el) => {
    const at = lines.findIndex((line) => {
      const role = /^\s*- '?([a-z]+)/.exec(line)?.[1];
      return ARIA_ROLES[el.role].includes(role) && line.includes(el.text);
    });
    if (at !== -1) lines.splice(at, 1);
    return at !== -1;
  };
  controls.filter((el) => !isBehind(el)).forEach(take);
  return controls.filter(isBehind).filter(take).length;
}

function scoreModal(aria, obs, truth) {
  const behind = truth.elements.filter((el) => el.states.includes("occluded_behind_modal"));
  const controls = behind.filter((el) => ARIA_ROLES[el.role] && el.text);
  const front = truth.elements.filter((el) => !behind.includes(el));
  return {
    behindModalElements: behind.length,
    behindModalControls: controls.length,
    // Plain substring test on names. Short names can also match dialog text.
    ariaRawNameMatches: controls.filter((el) => aria.text.includes(el.text)).length,
    ariaControlsListed: countBehindModal(aria.text, truth),
    ariaAiModeControlsListed: countBehindModal(aria.aiText, truth),
    uilensSuppressed: obs.suppressedOccluded,
    uilensReportedAsInteractive: obs.elements.filter((el) => {
      const best = (list) => Math.max(0, ...list.map((other) => iou(el.bbox, other.bbox)));
      return best(behind) >= IOU_MATCH && best(behind) > best(front);
    }).length,
  };
}

async function runWeb({ page, url, engine, repeats }) {
  const screens = [];
  for (const { seed, viewport, query, record } of testFrames()) {
    await open(page, `${url}/?${new URLSearchParams(query)}`, viewport);
    const truth = await page.evaluate(() => window.__UILENS_DOM_GT__());
    const matchesDataset = isDeepStrictEqual(truth, {
      screen_states: record.screen_states,
      elements: record.elements,
    });
    const aria = await measureAria(page, repeats);
    const { row: uilens, obs } = await measureLens(page, engine, repeats);
    screens.push({
      id: record.id,
      seed,
      viewport,
      query,
      matchesDataset,
      screenStates: truth.screen_states,
      elements: truth.elements.length,
      aria: aria.row,
      uilens,
      ...(query.modal === "1" && { modal: scoreModal(aria, obs, truth) }),
    });
  }
  return screens;
}

// ------------------------------------------------------------------ canvas boards

async function runCanvas({ page, url, engine, repeats }) {
  const boards = [];
  for (const [i, seed] of CANVAS_SEEDS.entries()) {
    await open(page, `${url}/?seed=${seed}&nodes=${NODES}&previsited=0&theme=${i % 4}`, CANVAS_VIEWPORT);
    const truth = await page.evaluate(() => window.__UILENS_CANVAS_GT__());
    const aria = await measureAria(page, repeats);
    const { row: uilens, obs } = await measureLens(page, engine, repeats, { threshold: CANVAS_THRESHOLD });
    const numbers = Array.from({ length: NODES }, (_, n) => n + 1);
    boards.push({
      seed,
      nodes: NODES,
      ariaText: aria.text,
      ariaNodesFound: numbers.filter((n) => new RegExp(`\\b${n}\\b`).test(aria.text)).length,
      uilensNodesFound: numbers.filter((n) => {
        const node = truth.elements.find((el) => el.role === `node_${n}`);
        return obs.elements.some((el) => el.role === node.role && iou(el.bbox, node.bbox) >= IOU_MATCH);
      }).length,
      aria: aria.row,
      uilens,
    });
  }
  return boards;
}

// ------------------------------------------------------------------ report

function summarize(rows) {
  const over = (read) => stats(rows.map(read));
  const aria = over((row) => row.aria.tokens);
  const ai = over((row) => row.aria.aiModeTokens);
  const uilens = over((row) => row.uilens.tokens);
  return {
    screens: rows.length,
    aria: { tokens: aria, chars: over((row) => row.aria.chars), ms: over((row) => row.aria.ms) },
    ariaAiMode: { tokens: ai, ms: over((row) => row.aria.aiModeMs) },
    uilens: {
      tokens: uilens,
      chars: over((row) => row.uilens.chars),
      observeMs: over((row) => row.uilens.observeMs),
      screenshotPlusObserveMs: over((row) => row.uilens.totalMs),
    },
    ariaToUilensMedianTokenRatio: round(aria.median / uilens.median),
    ariaAiModeToUilensMedianTokenRatio: round(ai.median / uilens.median),
    screensWhereUilensUsesFewerTokens: rows.filter((row) => row.uilens.tokens < row.aria.tokens).length,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      repeats: { type: "string", default: "5" },
      threads: { type: "string", default: "4" },
      out: { type: "string", default: join(ROOT, "runs/bench-a11y-tokens.json") },
    },
  });
  const repeats = Number(values.repeats);
  const threads = Number(values.threads);

  const cleanups = []; // filled as things start, so a failed launch still stops what came before it
  let screens;
  let boards;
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
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    page.setDefaultTimeout(10_000);

    // Warm-up, not recorded: first calls load scripts and allocate model memory.
    await open(page, webappDemo.url, { width: 1280, height: 720 });
    await page.locator("body").ariaSnapshot();
    await webappLens.observe(await screenshot(page));
    await canvasLens.observe(await screenshot(page));

    screens = await runWeb({ page, url: webappDemo.url, engine: webappLens, repeats });
    boards = await runCanvas({ page, url: canvasDemo.url, engine: canvasLens, repeats });
  } finally {
    await Promise.allSettled(cleanups.map((close) => close()));
  }
  fillTokenCounts();

  const modals = screens.filter((screen) => screen.modal);
  const totalModal = (key) => sum(modals.map((screen) => screen.modal[key]));
  const report = {
    benchmark: "a11y-tokens",
    tokenizer: "o200k_base",
    lenses: { webapp: WEBAPP_LENS, canvas: CANVAS_LENS },
    environment: {
      cpu: cpuLabel(),
      platform: process.platform,
      node: process.version,
      playwright: requireFromCapture("playwright/package.json").version,
      threads,
      latencyRepeats: repeats,
    },
    screenSet: {
      web: `Test split of ${DATASET} (seeds ending in 9, never used for training), replayed from the capture plan`,
      replaysMatchingStoredLabels: `${screens.filter((screen) => screen.matchesDataset).length} / ${screens.length}`,
      canvas: { seeds: CANVAS_SEEDS, viewport: CANVAS_VIEWPORT, nodes: NODES, threshold: CANVAS_THRESHOLD },
      denseMeans: `at least ${DENSE_ELEMENTS} labelled elements in the viewport`,
    },
    notes: [
      "The two outputs are not equivalent. The ARIA snapshot has names, text and off-screen content but no positions. The uilens summary has roles, states and click centers but no names or text.",
      "aria is locator('body').ariaSnapshot(). ariaAiMode is the same call with mode 'ai', which adds element refs.",
      "uilens observeMs starts from a finished PNG. screenshotPlusObserveMs also includes the screenshot.",
      "Both lenses were trained on other seeds of these same two demo apps, so this does not show how they do on other apps.",
    ],
    summary: {
      allWebScreens: summarize(screens),
      modalScreens: summarize(modals),
      denseScreens: summarize(screens.filter((screen) => screen.elements >= DENSE_ELEMENTS)),
      embeddedCanvasScreens: summarize(screens.filter((screen) => screen.query.view === "canvas")),
      canvasBoards: summarize(boards),
    },
    behindModal: {
      screens: modals.length,
      elements: totalModal("behindModalElements"),
      controls: totalModal("behindModalControls"),
      ariaRawNameMatches: totalModal("ariaRawNameMatches"),
      ariaControlsListed: totalModal("ariaControlsListed"),
      ariaAiModeControlsListed: totalModal("ariaAiModeControlsListed"),
      uilensSuppressed: totalModal("uilensSuppressed"),
      uilensReportedAsInteractive: totalModal("uilensReportedAsInteractive"),
    },
    canvasNodes: {
      total: boards.length * NODES,
      ariaFound: sum(boards.map((board) => board.ariaNodesFound)),
      uilensFound: sum(boards.map((board) => board.uilensNodesFound)),
      uilensLlmTokensToPlay: 0,
    },
    screens,
    boards,
  };
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

  // Per-screen rows stay in the file.
  console.log(JSON.stringify({ ...report, screens: undefined, boards: undefined }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
