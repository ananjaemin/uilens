#!/usr/bin/env node
/**
 * Live benchmark on Harborlight (demos/rive-demo), where every control is a Rive state machine.
 *
 *   screens  The 40 test frames of data/rive-demo. Scores detection for CPU and CoreML, and replays the
 *            same seeds live to count what Playwright's ariaSnapshot finds, with Rive's optional
 *            accessibility overlay off (its default) and on.
 *   tasks    Fresh screens from seeds no frame was captured from. Each step clicks where the lens says
 *            and then reads the Rive state machine to see whether the right input changed.
 *
 * The page hooks are read only to score. The player below gets a screenshot and the lens output.
 *
 *   node benchmarks/bench-rive-demo.mjs [--tasks 10] [--latency-runs 60] [--out runs/bench-rive-demo.json]
 *
 * The lens comes from:
 *   node benchmarks/capture-rive-demo.mjs
 *   uv run --project trainer python -m uilens_trainer.train --dataset data/rive-demo --out runs/rive-lens \
 *     --preset webapp --name uilens-rive-demo --no-rare-aug --steps 2000 --lr 1e-3
 *
 * Token counts are exact o200k_base counts, so the trainer venv needs tiktoken:
 *   uv pip install --python trainer/.venv/bin/python tiktoken
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startRiveDemoServer } from "../demos/rive-demo/server.mjs";
import { openDemoPage, screenshot } from "../packages/capture/dist/browser.js";
import { UiLensEngine, formatCompactSummary } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromCapture = createRequire(new URL("../packages/capture/package.json", import.meta.url));
const { chromium } = requireFromCapture("playwright");

const LENS = "runs/rive-lens";
const DATASET = "data/rive-demo";
const TASK_SEED_START = 90000; // capture-rive-demo.mjs stops at 50000 + the test share
const THRESHOLD = 0.2; // best F1 on the val split. The lens default is 0.35, which is scored too.
const VIEWPORTS = [[390, 844], [1280, 800], [430, 932], [1024, 768], [768, 1024]].map(([width, height]) => ({ width, height }));
const IOU_MATCH = 0.5; // same as trainer/uilens_trainer/metrics.py
const STEP_TIMEOUT_MS = 3000; // the slowest Rive transition takes 1.25 s
const ARIA_CONTROL = /^\s*- '?(button|checkbox|switch|radio|tab|slider|link|textbox|menuitem|option|combobox)\b/;
const EXECUTIONS = process.platform === "darwin" && process.arch === "arm64" ? ["cpu", "coreml"] : ["cpu"];

const round = (value, digits = 2) => Number(value.toFixed(digits));
const sum = (values) => values.reduce((total, value) => total + value, 0);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => round(sorted[Math.ceil(p * sorted.length) - 1]);
  return { p50: at(0.5), p95: at(0.95), n: sorted.length };
}
function countTokens(texts) {
  const code = "import json,sys,tiktoken; e=tiktoken.get_encoding('o200k_base'); print(json.dumps([len(e.encode(t, disallowed_special=())) for t in json.load(sys.stdin)]))";
  const result = spawnSync(join(ROOT, "trainer/.venv/bin/python"), ["-c", code], { input: JSON.stringify(texts), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`tiktoken failed: ${result.error?.message ?? result.stderr}`);
  return JSON.parse(result.stdout);
}

/** Runs one frame, and fails if CoreML handed it to the CPU, so no number is mislabeled. */
async function observe(engine, execution, png, threshold = THRESHOLD) {
  const obs = await engine.observe(png, { threshold });
  if (obs.execution !== execution) throw new Error(`ran on ${obs.execution}, not ${execution}: ${obs.coremlError}`);
  return obs;
}

// ---------------------------------------------------------------- detection

function iou(a, b) {
  const side = (i) => Math.max(0, Math.min(a[i + 2], b[i + 2]) - Math.max(a[i], b[i]));
  const area = ([x1, y1, x2, y2]) => (x2 - x1) * (y2 - y1);
  const both = side(0) * side(1);
  return both / (area(a) + area(b) - both);
}

/** One-to-one matches, best score first. Same rule as metrics.py. */
function match(detections, truth) {
  const free = new Set(truth);
  const pairs = [];
  for (const found of [...detections].sort((a, b) => b.score - a.score)) {
    const best = [...free].map((el) => [iou(found.bbox, el.bbox), el]).filter(([overlap]) => overlap >= IOU_MATCH).sort((a, b) => b[0] - a[0])[0];
    if (!best) continue;
    free.delete(best[1]);
    pairs.push([found, best[1]]);
  }
  return pairs;
}

const isBehind = (el) => el.states.includes("occluded_behind_modal");

async function scoreFrames(engine, execution, frames, threshold) {
  let [found, truth, matched, roleRight, stateRight, screenRight] = [0, 0, 0, 0, 0, 0];
  const texts = [];
  for (const { png, record } of frames) {
    const obs = await observe(engine, execution, png, threshold);
    const front = record.elements.filter((el) => !isBehind(el));
    const pairs = match(obs.elements, front);
    found += obs.elements.length;
    truth += front.length;
    matched += pairs.length;
    roleRight += pairs.filter(([a, b]) => a.role === b.role).length;
    stateRight += pairs.filter(([a, b]) => ["disabled", "active_selected"].every((s) => a.states.includes(s) === b.states.includes(s))).length;
    screenRight += [...obs.activeScreenStates].sort().join() === [...record.screen_states].sort().join();
    texts.push(formatCompactSummary(obs, { boxes: false })); // the MCP server's default output
  }
  return {
    frames: frames.length, controls: truth, detections: found, matched,
    precision: round(matched / found, 4), recall: round(matched / truth, 4), f1: round((2 * matched) / (found + truth), 4),
    roleAccuracy: round(roleRight / matched, 4), stateAccuracy: round(stateRight / matched, 4),
    screenStatesExact: `${screenRight} / ${frames.length}`, texts,
  };
}

// ---------------------------------------------------------------- ariaSnapshot

/** Accuracy only, so several pages work through the screens at once. */
async function scoreAria(browser, url, records, pages = 4) {
  const variants = { default: "", semanticsOverlay: "&semantics=1" };
  const rows = Object.fromEntries(Object.keys(variants).map((name) => [name, { found: 0, text: [] }]));
  let controls = 0;
  await Promise.all(Array.from({ length: pages }, async (_, worker) => {
    const { page, load } = await openDemoPage(browser);
    for (const { seed, width, height } of records.filter((_, i) => i % pages === worker)) {
      for (const [name, query] of Object.entries(variants)) {
        await load(new URL(`${url}/?seed=${seed}${query}`), { width, height });
        await sleep(300); // time for the overlay to be built and a seeded dialog to open
        const text = await page.locator("body").ariaSnapshot();
        rows[name].text.push(text);
        rows[name].found += text.split("\n").filter((line) => ARIA_CONTROL.test(line)).length;
        if (query) continue;
        const { elements } = await page.evaluate(() => window.__UILENS_CANVAS_GT__());
        controls += elements.filter((el) => !isBehind(el)).length;
      }
    }
    await page.close();
  }));
  return { controls, rows };
}

// ---------------------------------------------------------------- closed-loop tasks

/** The rating row: five icon buttons of one size at one height, left to right. */
function starRow({ elements }) {
  const icons = elements.filter((el) => el.role === "icon_button");
  const width = ([x1, , x2]) => x2 - x1;
  return icons
    .map((first) => icons.filter((el) => Math.abs(el.center[1] - first.center[1]) < 6 && Math.abs(width(el.bbox) - width(first.bbox)) < 8))
    .find((row) => row.length === 5)
    ?.sort((a, b) => a.center[0] - b.center[0]);
}
const isOn = (el) => el.states.includes("active_selected");
const byX = (a, b) => a.center[0] - b.center[0];
const player = (obs) => {
  const stars = starRow(obs) ?? [];
  const rest = obs.elements.filter((el) => el.role === "icon_button" && !stars.includes(el));
  return rest.length === 1 ? rest[0] : null;
};
const tabAt = (obs, i) => {
  const tabs = obs.elements.filter((el) => el.role === "tab").sort(byX);
  return tabs.length === 3 ? tabs[i] : null;
};
const toggles = (obs) => obs.elements.filter((el) => el.role === "checkbox_toggle" && !el.states.includes("disabled"));
/** The wide toggle is the night light, the square ones are checkboxes. */
const isWide = ({ bbox: [x1, y1, x2, y2] }) => x2 - x1 > 1.5 * (y2 - y1);
const dimmed = (obs) => obs.activeScreenStates.includes("modal_dimmed");
const buttons = (obs) => obs.elements.filter((el) => el.role === "button" && !el.states.includes("disabled")).sort(byX);
const checkboxesOn = ({ tiles }) => ["captions", "autoDim"].filter((name) => tiles[name].inputs.checked).length;

/**
 * Steps as { find, done, verify }. `find` and `done` see only lens output. `verify` compares the Rive
 * state machines before and after. There is no text in the output, so the step that opens the dialog
 * tries the buttons that are not pressed yet, left to right. Share is a plain toggle, so trying it does no harm.
 */
function steps(seed) {
  const stars = 1 + (seed % 5);
  const tab = 1 + (seed % 2);
  return [
    { name: "play", find: player, done: (obs) => player(obs) && isOn(player(obs)), verify: (_, now) => now.tiles.player.entered.includes("Open") },
    {
      name: `rate ${stars}`, find: (obs) => starRow(obs)?.[stars - 1],
      done: (obs) => starRow(obs)?.filter(isOn).length === stars, verify: (_, now) => now.tiles.rating.inputs.rating === stars,
    },
    {
      name: "night light on", find: (obs) => toggles(obs).find((el) => isWide(el) && !isOn(el)),
      done: (obs) => toggles(obs).some((el) => isWide(el) && isOn(el)), verify: (_, now) => now.tiles.night.entered.includes("Day to Night"),
    },
    { name: `tab ${tab + 1}`, find: (obs) => tabAt(obs, tab), done: (obs) => tabAt(obs, tab) && isOn(tabAt(obs, tab)), verify: (_, now) => now.tiles.tabs.inputs.tab === tab },
    {
      name: "tick a checkbox", find: (obs) => toggles(obs).find((el) => !isWide(el) && !isOn(el)),
      done: (obs) => toggles(obs).some((el) => !isWide(el) && isOn(el)), verify: (was, now) => checkboxesOn(now) === checkboxesOn(was) + 1,
    },
    { name: "open the save dialog", find: (obs) => buttons(obs).find((el) => !isOn(el)), done: dimmed, tries: 2, verify: (_, now) => now.dialog && now.tiles.save.inputs.pressed },
    {
      name: "confirm", find: (obs) => (dimmed(obs) && buttons(obs).length === 2 ? buttons(obs)[1] : null), // OK is right of Cancel
      done: (obs) => !dimmed(obs), verify: (_, now) => !now.dialog && now.tiles.save.inputs.pressed,
    },
  ];
}

async function runTask({ page, load }, url, engine, execution, seed, viewport) {
  await load(new URL(`${url}/?seed=${seed}&fresh=1`), viewport);
  const state = () => page.evaluate(() => window.__RIVE_DEMO_STATE__());
  const time = { screenshot: [], observe: [] };
  const look = async () => {
    const start = performance.now();
    const png = await screenshot(page);
    const taken = performance.now();
    const obs = await observe(engine, execution, png);
    time.screenshot.push(taken - start);
    time.observe.push(performance.now() - taken);
    return obs;
  };
  const results = [];
  const began = performance.now();
  for (const step of steps(seed)) {
    const before = await state();
    const start = performance.now();
    let clicks = 0;
    let done = false;
    for (let attempt = 0; attempt < (step.tries ?? 1) && !done; attempt++) {
      let target;
      while (!(target = step.find(await look())) && performance.now() - start < STEP_TIMEOUT_MS) await sleep(30);
      if (!target) break;
      await page.mouse.click(...target.center);
      clicks++;
      // Watch the animation until the lens sees the goal. A wrong button never gets there, so it is given 1.2 s.
      const limit = performance.now() + (step.tries ? 1200 : STEP_TIMEOUT_MS);
      while (!(done = Boolean(step.done(await look()))) && performance.now() < limit) await sleep(30);
    }
    const ms = round(performance.now() - start, 1);
    results.push({ step: step.name, clicks, seenByLens: done, riveStateChanged: Boolean(step.verify(before, await state())), ms });
  }
  return { seed, viewport, execution, wallMs: round(performance.now() - began, 1), steps: results, time };
}

// ---------------------------------------------------------------- latency

/** Alternates CPU and CoreML on the same frames so both see the same machine load. */
async function timeEngines(engines, frames, runs) {
  const times = Object.fromEntries(EXECUTIONS.map((name) => [name, { ort: [], total: [] }]));
  for (let i = -10; i < runs; i++) {
    const { png } = frames[(i + 10) % frames.length];
    for (const execution of i % 2 ? EXECUTIONS : EXECUTIONS.toReversed()) {
      const obs = await observe(engines[execution], execution, png);
      if (i < 0) continue;
      times[execution].ort.push(obs.ortLatencyMs);
      times[execution].total.push(obs.totalLatencyMs);
    }
  }
  return Object.fromEntries(EXECUTIONS.map((name) => [name, { onnxMs: stats(times[name].ort), decodeToElementsMs: stats(times[name].total) }]));
}

// ---------------------------------------------------------------- report

const { values } = parseArgs({
  options: {
    tasks: { type: "string", default: "10" },
    "latency-runs": { type: "string", default: "60" },
    out: { type: "string", default: join(ROOT, "runs/bench-rive-demo.json") },
  },
});
const taskCount = Number(values.tasks);

const records = readFileSync(join(ROOT, DATASET, "dataset.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter(({ split }) => split === "test");
const frames = records.map((record, i) => ({ record: { ...record, seed: 50000 + i }, png: readFileSync(join(ROOT, DATASET, record.image)) }));

const engines = {};
const cleanups = [];
let report;
try {
  const demo = await startRiveDemoServer();
  cleanups.push(() => demo.close());
  const browser = await chromium.launch({ channel: "chromium" });
  cleanups.push(() => browser.close());
  for (const execution of EXECUTIONS) {
    engines[execution] = await UiLensEngine.load(join(ROOT, LENS), { execution });
    cleanups.push(() => engines[execution].close());
  }
  const loadBefore = loadavg()[0];

  // Accuracy does not depend on speed, so these run together. Timed parts run alone, one at a time.
  const [aria, ...scores] = await Promise.all([
    scoreAria(browser, demo.url, frames.map(({ record }) => record)),
    ...EXECUTIONS.map((execution) => scoreFrames(engines[execution], execution, frames)),
  ]);
  const atDefault = await Promise.all(EXECUTIONS.map((execution) => scoreFrames(engines[execution], execution, frames, engines[execution].manifest.defaultThreshold)));
  const latency = await timeEngines(engines, frames, Number(values["latency-runs"]));
  const opened = await openDemoPage(browser);
  const tasks = [];
  for (let i = 0; i < taskCount; i++) {
    for (const execution of EXECUTIONS) {
      tasks.push(await runTask(opened, demo.url, engines[execution], execution, TASK_SEED_START + i, VIEWPORTS[i % VIEWPORTS.length]));
    }
  }

  const texts = [aria.rows.default.text, aria.rows.semanticsOverlay.text, ...scores.map((score) => score.texts)];
  const tokens = texts.map((list) => countTokens(list));
  const ariaRow = (name, i) => ({
    controlsFound: aria.rows[name].found, controlsOnScreen: aria.controls, tokens: stats(tokens[i]), example: aria.rows[name].text[0],
  });
  report = {
    benchmark: "rive-demo",
    app: "Harborlight (demos/rive-demo): every control is a real .riv state machine drawn by @rive-app/canvas",
    environment: {
      platform: `${process.platform}-${process.arch}`, node: process.version, threads: 4,
      riveRuntime: JSON.parse(readFileSync(join(ROOT, "demos/rive-demo/package.json"), "utf8")).dependencies["@rive-app/canvas"],
      playwright: requireFromCapture("playwright/package.json").version,
      loadAverage1m: { before: round(loadBefore), after: round(loadavg()[0]) },
    },
    lens: { dir: LENS, modelMB: round(statSync(join(ROOT, LENS, "model.onnx")).size / 1e6), trainedOn: `${DATASET} train split, seeds from 0` },
    screens: {
      seeds: "50000 up, the test split",
      ariaSnapshot: ariaRow("default", 0),
      ariaSnapshotWithRiveSemantics: ariaRow("semanticsOverlay", 1),
      uilens: Object.fromEntries(EXECUTIONS.map((execution, i) => {
        const { texts: _, ...score } = scores[i];
        const { f1, precision, recall } = atDefault[i];
        return [execution, { threshold: THRESHOLD, ...score, atDefaultThreshold: { f1, precision, recall }, latency: latency[execution], sdkTokens: 0, mcpTokens: stats(tokens[i + 2]) }];
      })),
    },
    tasks: {
      seeds: `${TASK_SEED_START} to ${TASK_SEED_START + taskCount - 1}, never captured`,
      byExecution: Object.fromEntries(EXECUTIONS.map((execution) => {
        const own = tasks.filter((task) => task.execution === execution);
        const all = own.flatMap((task) => task.steps);
        return [execution, {
          stepsVerifiedInRive: `${all.filter((step) => step.riveStateChanged).length} / ${all.length}`,
          stepsSeenByLens: `${all.filter((step) => step.seenByLens).length} / ${all.length}`,
          tasksCompleted: `${own.filter((task) => task.steps.every((step) => step.riveStateChanged)).length} / ${own.length}`,
          clicks: sum(all.map((step) => step.clicks)),
          taskWallMs: stats(own.map((task) => task.wallMs)),
          screenshotMs: stats(own.flatMap((task) => task.time.screenshot)),
          observeMs: stats(own.flatMap((task) => task.time.observe)),
          sdkTokens: 0,
        }];
      })),
      runs: tasks.map(({ time, ...task }) => task),
    },
    notes: [
      "The threshold was picked on the val split. Earlier trial runs used task seeds 60000 and 70000 up, so the seeds here were new when this ran.",
      "stepsVerifiedInRive reads the Rive state machine inputs and states after each step. The lens never sees them.",
      "Task time includes the Rive animations, up to 1.25 s for the night light.",
      "The lens was trained on other seeds of this same app, so this does not show how it does on other Rive files.",
      "The overlay finds nothing because none of these .riv files carry semantic data. A file authored with it would expose its controls.",
    ],
  };
} finally {
  await Promise.allSettled(cleanups.reverse().map((close) => close()));
}
writeFileSync(resolve(values.out), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ...report, tasks: { ...report.tasks, runs: undefined } }, null, 1));
