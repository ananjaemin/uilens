#!/usr/bin/env node
/**
 * Measures four v0.2.1 features against what they replace, on the same frames:
 *
 *   canvas  `subLensRoi` against a full-screen sub-lens, on PulseBoard's embedded <canvas>
 *   input   PNG against raw pixels, `skipIdentical` hits and 8 identical frames at once
 *   int8    INT8 `balanced` and `accurate` against FP32: size, test accuracy, Node CPU latency
 *   resume  `--adapt-schedule local --reset-optimizer` against the `global` schedule, PulseBoard v1 → v2
 *
 * Usage: pnpm build && node benchmarks/bench-v021-upgrades.mjs [--sections canvas,input,int8,resume]
 *
 * Needs runs/{webapp,canvas,rive}-lens with best.pt, data/webapp and data/rive-demo. `resume` also
 * needs an Apple Silicon GPU and the output of bench-drift-resume.mjs. Sections are merged into
 * runs/bench-v021-upgrades.json, so they can run one by one.
 *
 * All four take about 12 minutes, 9 of them for `resume`: 3 arms with 3 training seeds each. Keep the
 * machine quiet, since `canvas`, `input` and `int8` measure latency.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { loadavg } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { openDemoPage, screenshot, withBrowser } from "../packages/capture/dist/browser.js";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const runtimeRequire = createRequire(new URL("../packages/runtime/package.json", import.meta.url));
const sharp = runtimeRequire("sharp");

const OUT = "runs/bench-v021-upgrades.json";
const THREADS = 4;
const WEBAPP_LENS = "runs/webapp-lens";

const round = (value, digits = 2) => Number(value.toFixed(digits));
const sum = (values) => values.reduce((total, value) => total + value, 0);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const records = (dir, split) =>
  readFileSync(join(dir, "dataset.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((rec) => rec.split === split);

/** Linear interpolation between ranks, like numpy.percentile. */
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (sorted.length - 1) * p;
  const low = Math.floor(rank);
  return sorted[low] + (sorted[Math.min(low + 1, sorted.length - 1)] - sorted[low]) * (rank - low);
}
const latency = (values) => ({ p50Ms: round(percentile(values, 0.5)), p95Ms: round(percentile(values, 0.95)), samples: values.length });

async function timed(run) {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}

async function withEngines(options, run) {
  const engines = [];
  try {
    for (const [lensDir, extra] of options) engines.push(await UiLensEngine.load(lensDir, { threads: THREADS, ...extra }));
    return await run(...engines);
  } finally {
    await Promise.all(engines.map((engine) => engine.close()));
  }
}

const python = ["run", "--project", "trainer", "python"];
const execFileAsync = promisify(execFile);
const runPython = async (...args) => JSON.parse((await execFileAsync("uv", [...python, ...args], { encoding: "utf8", maxBuffer: 2 ** 26 })).stdout);

/**
 * The scores this report quotes, from the trainer's own evaluator on the test split. Evaluations may
 * run side by side, which does not change a score, so the evaluator's own latency is left out.
 */
async function evaluate(lens, dataset) {
  const m = await runPython("-m", "uilens_trainer.eval", "--lens", lens, "--dataset", dataset, "--split", "test", "--threads", String(THREADS));
  return {
    images: m.images,
    controlF1: round(m.control_f1, 4),
    precision: round(m.precision, 4),
    recall: round(m.recall, 4),
    roleAccuracy: round(m.role_accuracy, 4),
    screenStateF1: round(m.screen_state_f1, 4),
    behindModalFp: `${m.behind_modal_fp}/${m.behind_modal_gt}`,
  };
}

// ------------------------------------------------------------------ 1. embedded canvas

/** The same journey step as bench-multiflow-qa.mjs, where the full-screen sub-lens found 2 of 30 nodes. */
const JOURNEY_SEED = 9009;
/** Never captured for training, validation or test. One frame each. */
const CANVAS_SEEDS = Array.from({ length: 24 }, (_, i) => 9100 + i);
const VIEWPORTS = [{ width: 1280, height: 720 }, { width: 1024, height: 640 }, { width: 390, height: 844 }];
const THEMES = ["light", "slate", "indigo"];
const CANVAS_REPEATS = 5;

/** Records the painted circles and numbers, for scoring only. The app and its DOM stay as they are. */
function recordPaint() {
  const proto = CanvasRenderingContext2D.prototype;
  const { arc, fillText } = proto;
  proto.arc = function (x, y, r, ...rest) {
    this.lastCircle = { x, y, r };
    return arc.call(this, x, y, r, ...rest);
  };
  proto.fillText = function (text, ...rest) {
    if (this.lastCircle && /^\d+$/.test(text)) (this.canvas.painted ??= []).push({ ...this.lastCircle, number: Number(text) });
    return fillText.call(this, text, ...rest);
  };
}

/** The canvas box, which is all a caller passes as `subLensRoi`, and the nodes that are really in view. */
function readCanvas() {
  const canvas = document.querySelector("canvas");
  const { left, top, right, bottom } = canvas.getBoundingClientRect();
  const [visited, , total] = document.querySelector(".flow .num").textContent.split(" ").map(Number);
  const nodes = canvas.painted.map(({ x, y, r, number }) => ({ role: number <= visited ? "node_visited" : `node_${number}`, x: x + left, y: y + top, r }));
  if (nodes.length !== total) throw Error("incomplete canvas ground truth");
  const inView = ({ x, y, r }) =>
    x - r >= 0 && y - r >= 0 && x + r <= innerWidth && y + r <= innerHeight && document.elementFromPoint(x, y) === canvas;
  return { roi: [left, top, right, bottom], nodes: nodes.filter(inView), nodesOutOfView: nodes.filter((node) => !inView(node)).length };
}

async function captureCanvasFrames() {
  const journey = [];
  const seeds = [];
  const demo = await openDemo("webapp-target");
  try {
    await withBrowser(async (browser) => {
      const { page, load } = await openDemoPage(browser);
      await page.addInitScript(recordPaint);
      const open = async (query, viewport) => {
        await load(new URL("/?" + new URLSearchParams(query), demo.url), viewport);
        await page.addStyleTag({ content: ".spinner i { animation: none !important }" });
      };
      const shoot = async (list, name) => {
        const truth = await page.evaluate(readCanvas);
        const png = await screenshot(page);
        list.push({ name, viewport: page.viewportSize(), ...truth, png, pngSha256: sha256(png) });
      };
      const click = (action) => page.locator(`[data-action="${action}"]:visible`).first().click();

      await open({ seed: JOURNEY_SEED, view: "billing", error: 1 }, VIEWPORTS[0]);
      await click("error-retry");
      await page.locator(".toast.success").waitFor();
      await click("toast-close");
      await click("view:canvas");
      await shoot(journey, "Release flow");
      await click("flow-clear");
      await shoot(journey, "Progress cleared");
      await click("switch:digest");
      await shoot(journey, "Flow notifications toggled");
      await click("flow-run");
      await page.locator(".toast.success").waitFor();
      await shoot(journey, "Flow finished");
      await click("toast-close");
      await shoot(journey, "Completed trail");

      for (const [i, seed] of CANVAS_SEEDS.entries()) {
        const viewport = VIEWPORTS[i % 3];
        const theme = THEMES[Math.floor(i / 3) % 3];
        await open({ seed, view: "canvas", theme }, viewport);
        await shoot(seeds, `seed ${seed}, ${viewport.width}x${viewport.height}, ${theme}`);
      }
    });
  } finally {
    await demo.close();
  }
  const frames = [...journey, ...seeds];
  assert.equal(new Set(frames.map((frame) => frame.pngSha256)).size, frames.length, "duplicate frames");
  return { journey, seeds };
}

/** One-to-one: a node is found when a free detection has its role and its center inside the circle. */
function scoreNodes(observation, nodes) {
  const detections = observation.subLensResult?.elements ?? [];
  const used = new Set();
  const errors = [];
  let locatedAnyRole = 0;
  for (const node of nodes) {
    const distance = ({ center }) => Math.hypot(center[0] - node.x, center[1] - node.y);
    const inside = detections.filter((det) => distance(det) <= node.r);
    if (inside.length > 0) locatedAnyRole++;
    const best = inside.filter((det) => det.role === node.role && !used.has(det)).sort((a, b) => distance(a) - distance(b))[0];
    if (!best) continue;
    used.add(best);
    errors.push(distance(best));
  }
  return { errors, locatedAnyRole, detections: detections.length, extra: detections.length - used.size };
}

/** Observes every frame in every arm, interleaved, and returns one row per frame. */
async function measureCanvasFrames(engine, frames, arms) {
  const names = Object.keys(arms);
  const rows = [];
  for (const frame of frames) {
    const row = { frame, arms: {} };
    for (let repeat = 0; repeat <= CANVAS_REPEATS; repeat++) {
      for (let j = 0; j < names.length; j++) {
        const name = names[(j + repeat) % names.length];
        const { value: observation, ms } = await timed(() => engine.observe(frame.png, arms[name](frame)));
        assert(!observation.subLensError, observation.subLensError);
        // Repeat 0 warms up this canvas shape. The output is the same every time, so it is scored once.
        if (repeat === 0) row.arms[name] = { ...scoreNodes(observation, frame.nodes), triggered: Boolean(observation.subLensResult), times: [] };
        else row.arms[name].times.push(ms);
      }
    }
    rows.push(row);
  }
  return rows;
}

function summarizeCanvas(rows, { perFrame = false } = {}) {
  const names = Object.keys(rows[0].arms);
  const nodes = sum(rows.map(({ frame }) => frame.nodes.length));
  const arm = (name) => {
    const results = rows.map((row) => row.arms[name]);
    const errors = results.flatMap((result) => result.errors);
    const total = (key) => sum(results.map((result) => Number(result[key])));
    const detections = total("detections");
    return {
      nodesFound: `${errors.length}/${nodes}`,
      recall: round(errors.length / nodes, 4),
      precision: detections ? round((detections - total("extra")) / detections, 4) : null,
      extraDetections: total("extra"),
      nodesLocatedWithAnyRole: `${total("locatedAnyRole")}/${nodes}`,
      centerErrorPx: errors.length ? { median: round(percentile(errors, 0.5)), max: round(Math.max(...errors)) } : null,
      subLensTriggered: `${total("triggered")}/${rows.length}`,
      observe: latency(results.flatMap((result) => result.times)),
    };
  };
  return {
    frames: rows.length,
    nodes,
    nodesOutOfView: sum(rows.map(({ frame }) => frame.nodesOutOfView)),
    ...Object.fromEntries(names.map((name) => [name, arm(name)])),
    ...(perFrame && {
      perFrame: rows.map(({ frame, arms }) => ({
        name: frame.name,
        pngSha256: frame.pngSha256,
        subLensRoi: frame.roi.map((value) => round(value)),
        nodes: frame.nodes.length,
        ...Object.fromEntries(names.map((name) => [name, arms[name].errors.length])),
      })),
    }),
  };
}

/** Node diameter in model pixels, which is what these options change. */
function nodeScale({ viewport, roi, nodes }, maxSide, matchedSide) {
  const inModel = (side) => round((nodes[0].r * 2 * maxSide) / side, 1);
  const roiSide = Math.max(Math.ceil(roi[2]) - Math.floor(roi[0]), Math.ceil(roi[3]) - Math.floor(roi[1]));
  return {
    fullScreen: inModel(Math.max(viewport.width, viewport.height)),
    subLensRoi: inModel(Math.max(roiSide, maxSide)),
    subLensRoiAtTrainedScale: inModel(Math.max(roiSide, matchedSide)),
  };
}

async function benchCanvas() {
  const { journey, seeds } = await captureCanvasFrames();
  const rule = readJson(join(WEBAPP_LENS, "lens.json")).subLenses[0];
  assert.equal(rule.roiMinSize, undefined, "the lens sets roiMinSize, which changes what this measures");

  // Proof that these are the screens of the published 2/30, when that report is there.
  const published = existsSync("runs/bench-multiflow-qa.json") ? readJson("runs/bench-multiflow-qa.json").steps.filter((step) => step.canvasNodes > 0) : null;
  const samePixels = published && journey.filter((frame, i) => frame.pngSha256 === published[i].pngSha256).length;

  const canvasLens = readJson("runs/canvas-lens/lens.json");
  const trained = records("data/canvas", "train").flatMap(({ width, height, elements }) =>
    elements.filter(({ role }) => role.startsWith("node_")).map(({ bbox }) => ((bbox[2] - bbox[0]) * canvasLens.maxSide) / Math.max(width, height)));
  // From sizes alone, not from any score: pad the crop until this app's nodes are as large to the
  // model as the median node the sub-lens trained on.
  const trainedMedian = percentile(trained, 0.5);
  const matchedSide = Math.round((journey[0].nodes[0].r * 2 * canvasLens.maxSide) / trainedMedian);
  const arms = {
    fullScreen: () => ({}),
    subLensRoi: ({ roi }) => ({ subLensRoi: roi }),
    subLensRoiAtTrainedScale: ({ roi }) => ({ subLensRoi: roi, subLensRoiMinSize: [matchedSide, matchedSide] }),
  };
  const [journeyRows, seedRows] = await withEngines([[WEBAPP_LENS]], async (engine) => [
    await measureCanvasFrames(engine, journey, arms),
    await measureCanvasFrames(engine, seeds, arms),
  ]);
  return {
    lens: WEBAPP_LENS,
    subLens: "runs/canvas-lens",
    rule: "found = same role and center inside the painted circle (radius 23 px), one detection per node",
    arms: {
      fullScreen: "no options: the sub-lens sees the whole screenshot",
      subLensRoi: "subLensRoi = canvas.getBoundingClientRect()",
      subLensRoiAtTrainedScale: `the same, with subLensRoiMinSize [${matchedSide}, ${matchedSide}]`,
    },
    journey: {
      seed: JOURNEY_SEED,
      framesIdenticalToMultiflowReport: published ? `${samePixels}/${journey.length}` : null,
      ...summarizeCanvas(journeyRows, { perFrame: true }),
    },
    unseenSeeds: { seeds: `${CANVAS_SEEDS[0]}-${CANVAS_SEEDS.at(-1)}`, ...summarizeCanvas(seedRows, { perFrame: true }) },
    unseenSeedsByViewport: Object.fromEntries(VIEWPORTS.map(({ width, height }) =>
      [`${width}x${height}`, summarizeCanvas(seedRows.filter(({ frame }) => frame.viewport.width === width))])),
    nodeDiameterInModelPx: {
      trainedMedian: round(trainedMedian, 1),
      trainedRange: [round(Math.min(...trained), 1), round(Math.max(...trained), 1)],
      ...Object.fromEntries(seeds.slice(0, 3).map((frame) =>
        [`${frame.viewport.width}x${frame.viewport.height}`, nodeScale(frame, canvasLens.maxSide, matchedSide)])),
    },
  };
}

// ------------------------------------------------------------------ 2. raw pixels and skipIdentical

const CONCURRENT = 8;
const SMALL_FRAME_ID = "webapp_00008";

function smallFramePath() {
  const manifest = join("data/webapp", "dataset.jsonl");
  if (existsSync(manifest)) {
    const rows = readFileSync(manifest, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const match = rows.find((rec) => rec.id === SMALL_FRAME_ID) ?? rows.find((rec) => rec.split === "test") ?? rows[0];
    if (match?.image) return join("data/webapp", match.image);
  }
  return "data/webapp/images/webapp_00008.png";
}

/** A real 3840x2160 screenshot: a 1920x1080 page at 2x. */
async function capture4k() {
  const demo = await openDemo("webapp-target");
  try {
    return await withBrowser(async (browser) => {
      const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 });
      await page.goto(new URL("/?seed=9200&view=board", demo.url).href);
      await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
      return page.screenshot({ type: "png", animations: "disabled", caret: "hide", scale: "device" });
    });
  } finally {
    await demo.close();
  }
}

const withoutTimings = ({ elements, occludedElements, screenStateScores, activeScreenStates }) => ({ elements, occludedElements, screenStateScores, activeScreenStates });

async function measureInputs(png, { samples, batches }) {
  const decode = async (pipeline) => {
    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, channels: info.channels };
  };
  const inputs = { png, rawRgb: await decode(sharp(png).removeAlpha()), rawRgba: await decode(sharp(png).ensureAlpha()) };
  assert.equal(inputs.rawRgb.channels, 3);
  assert.equal(inputs.rawRgba.channels, 4);
  const names = Object.keys(inputs);

  return withEngines([[WEBAPP_LENS], [WEBAPP_LENS, { skipIdentical: true }]], async (engine, cached) => {
    const expected = withoutTimings(await engine.observe(png));
    for (let i = 0; i < 5; i++) {
      for (const name of names) {
        const observation = await engine.observe(inputs[name]);
        assert(!observation.subLensResult, "this frame must not call the sub-lens");
        assert.deepEqual(withoutTimings(observation), expected, `${name} gives another result than the PNG`);
      }
    }

    // Interleaved, so background load hits every input alike.
    const times = Object.fromEntries(names.map((name) => [name, []]));
    const ort = [];
    for (let i = 0; i < samples; i++) {
      for (let j = 0; j < names.length; j++) {
        const name = names[(i + j) % names.length];
        const { value, ms } = await timed(() => engine.observe(inputs[name]));
        times[name].push(ms);
        ort.push(value.ortLatencyMs);
      }
    }

    const hits = {};
    for (const name of names) {
      const first = await cached.observe(inputs[name]);
      assert(!first.frameSkipped);
      hits[name] = [];
      for (let i = 0; i < samples; i++) {
        const { value, ms } = await timed(() => cached.observe(inputs[name]));
        assert(value.frameSkipped);
        hits[name].push(ms);
      }
    }

    // Every batch is a new frame (one changed pixel), or the cache would answer it without waiting.
    const batchTimes = { withoutSkipIdentical: [], skipIdentical: [] };
    await Promise.all(Array.from({ length: CONCURRENT }, () => engine.observe(inputs.rawRgba)));
    for (let i = 0; i < batches; i++) {
      const data = Buffer.from(inputs.rawRgba.data);
      data.writeUInt16LE(i, 0);
      const frame = { ...inputs.rawRgba, data };
      const order = [["withoutSkipIdentical", engine], ["skipIdentical", cached]];
      for (const [name, target] of i % 2 ? order : order.reverse()) {
        const { value, ms } = await timed(() => Promise.all(Array.from({ length: CONCURRENT }, () => target.observe(frame))));
        assert.equal(value.filter((observation) => observation.frameSkipped).length, target === cached ? CONCURRENT - 1 : 0);
        batchTimes[name].push(ms);
      }
    }

    const summarize = (group) => Object.fromEntries(Object.entries(group).map(([name, values]) => [name, latency(values)]));
    const [fresh, hit, concurrent] = [times, hits, batchTimes].map(summarize);
    return {
      width: inputs.rawRgb.width,
      height: inputs.rawRgb.height,
      bytes: { png: png.length, rawRgb: inputs.rawRgb.data.length, rawRgba: inputs.rawRgba.data.length },
      sameResultForEveryInput: true,
      observe: fresh,
      ortOnly: latency(ort),
      skipIdenticalHit: hit,
      [`concurrent${CONCURRENT}IdenticalRawRgba`]: { modelRuns: { withoutSkipIdentical: CONCURRENT, skipIdentical: 1 }, wholeBatch: concurrent },
      speedup: {
        rawRgbVsPng: round(fresh.png.p50Ms / fresh.rawRgb.p50Ms),
        rawRgbaVsPng: round(fresh.png.p50Ms / fresh.rawRgba.p50Ms),
        concurrentBatch: round(concurrent.withoutSkipIdentical.p50Ms / concurrent.skipIdentical.p50Ms),
      },
    };
  });
}

async function benchInput() {
  return {
    lens: WEBAPP_LENS,
    note: "Wall time of `await engine.observe(input)` in Node. Raw pixels only save time when they come from a source that never encoded them. Decoding a PNG yourself first saves nothing.",
    webapp_00008: await measureInputs(readFileSync(smallFramePath()), { samples: 200, batches: 40 }),
    pulseboard4k: await measureInputs(await capture4k(), { samples: 100, batches: 20 }),
  };
}

// ------------------------------------------------------------------ 3. INT8

const LEVELS = ["balanced", "accurate"];
const INT8_LENSES = {
  // The sub-lens path is relative to the exported lens, which sits one directory deeper.
  webapp: { lens: WEBAPP_LENS, dataset: "data/webapp", extra: ["--sub-lens", "embedded_canvas=../../canvas-lens"] },
  rive: { lens: "runs/rive-lens", dataset: "data/rive-demo", extra: [] },
};
const INT8_REPEATS = 5;

/** Interleaves the lenses on each frame. ORT time is the main lens only. */
async function measureLenses(lenses, dataset) {
  const names = Object.keys(lenses);
  return withEngines(names.map((name) => [lenses[name]]), async (...engines) => {
    const samples = names.map(() => ({ ort: [], observe: [], subLensFrames: 0 }));
    const warmed = new Set();
    for (const rec of records(dataset, "test")) {
      const png = readFileSync(join(dataset, rec.image));
      const shape = `${rec.width}x${rec.height}/${rec.screen_states.includes("embedded_canvas")}`;
      for (const engine of warmed.has(shape) ? [] : [...engines, ...engines]) await engine.observe(png);
      warmed.add(shape);
      for (let repeat = 0; repeat < INT8_REPEATS; repeat++) {
        for (let j = 0; j < engines.length; j++) {
          const i = (j + repeat) % engines.length;
          const observation = await engines[i].observe(png);
          assert(!observation.subLensError && observation.execution === "cpu", observation.subLensError);
          samples[i].ort.push(observation.ortLatencyMs);
          samples[i].observe.push(observation.totalLatencyMs);
          if (repeat === 0 && observation.subLensResult) samples[i].subLensFrames++;
        }
      }
    }
    return Object.fromEntries(names.map((name, i) => [name, { ort: latency(samples[i].ort), observe: latency(samples[i].observe), subLensFrames: samples[i].subLensFrames }]));
  });
}

async function benchInt8() {
  // Both lenses at once per level. Nothing is timed until every export and evaluation is done.
  const exports = {};
  for (const level of LEVELS) {
    await Promise.all(Object.entries(INT8_LENSES).map(async ([name, { lens, dataset, extra }]) => {
      const out = `runs/bench-v021-int8/${name}-${level}`;
      const args = ["-m", "uilens_trainer.export_onnx", "--checkpoint", join(lens, "best.pt"), "--out", out,
        "--quantize", "int8", "--quantize-level", level, "--calib-dataset", dataset, ...extra];
      const report = await runPython(...args);
      // The checkpoint and the FP32 lens it is compared with must be the same model.
      assert.equal(round(report.fp32_size_mb, 3), round(statSync(join(lens, "model.onnx")).size / 1e6, 3));
      exports[`${name}-${level}`] = { command: ["uv", ...python, ...args].join(" "), calibrationFrames: report.calib_samples,
        sensitiveBackboneConvs: report.sensitive_backbone_convs, validation: report.validation };
    }));
  }
  const result = {};
  for (const [name, { lens, dataset }] of Object.entries(INT8_LENSES)) {
    const lenses = { fp32: lens, ...Object.fromEntries(LEVELS.map((level) => [level, `runs/bench-v021-int8/${name}-${level}`])) };
    const arms = Object.entries(lenses);
    const scores = await Promise.all(arms.map(([, dir]) => evaluate(dir, dataset)));
    const node = await measureLenses(lenses, dataset);
    result[name] = Object.fromEntries(arms.map(([arm, dir], i) => [arm, {
      lens: dir, sizeMb: round(statSync(join(dir, "model.onnx")).size / 1e6), test: scores[i], node: node[arm], export: exports[`${name}-${arm}`],
    }]));
  }
  return result;
}

// ------------------------------------------------------------------ 4. resume

const V1 = "data/webapp", V2_TEST = "data/webapp-v2-test", V2_REPLAY = "data/webapp-v2-replay";
const V020_LENS = "runs/webapp-v2-resumed";
const EXTRA_STEPS = 240;
const RESUME_SEEDS = [0, 1, 2];
const LOCAL = ["--adapt-schedule", "local", "--reset-optimizer"];
/**
 * `localBaseLr` changes only the two flags of the published v0.2.0 command. `localDefaultLr` also uses
 * the trainer's default rate, because `local` really reaches the base rate and `global` never did.
 * The one with the better mean validation score is the headline. Test scores play no part in that.
 */
const RESUME_ARMS = {
  globalControl: { lr: 0.0015, flags: [] },
  localBaseLr: { lr: 0.0015, flags: LOCAL },
  localDefaultLr: { lr: 0.0003, flags: LOCAL },
};

async function resume(arm, seed, startStep) {
  const { lr, flags } = RESUME_ARMS[arm];
  const out = `runs/bench-v021-resume-${arm}-seed${seed}`;
  const busy = spawnSync("pgrep", ["-f", "uilens_trainer.train"], { encoding: "utf8" });
  assert.equal(busy.status, 1, "another training run is using the GPU: " + busy.stdout);
  // The trainer keeps a better best.pt that is already in --out, so an earlier run must not leak in.
  for (const file of ["best.pt", "last.pt", "metrics.json", "model.onnx"]) rmSync(join(out, file), { force: true });
  const args = [...python, "-m", "uilens_trainer.train", "--resume", join(WEBAPP_LENS, "best.pt"), "--dataset", V2_REPLAY,
    "--out", out, "--steps", String(startStep + EXTRA_STEPS), "--lr", String(lr), "--device", "mps", "--workers", "2",
    "--batch-size", "8", "--eval-every", "60", "--seed", String(seed), "--sub-lens", "embedded_canvas=../canvas-lens", ...flags];
  const start = performance.now();
  execFileSync("uv", args, { stdio: ["ignore", "ignore", "inherit"] });
  const wallSeconds = (performance.now() - start) / 1000;
  const metrics = readJson(join(out, "metrics.json"));
  assert.equal(metrics.selection_split, "val");
  const [v2, v1] = await Promise.all([evaluate(out, V2_TEST), evaluate(out, V1)]);
  const run = {
    seed, lens: out, command: ["uv", ...args].join(" "), wallSeconds: round(wallSeconds, 1), trainSeconds: round(metrics.train_seconds, 1),
    resumeBaselineValScore: round(metrics.resume_baseline.score, 4), bestValScore: round(metrics.best_score, 4),
    exportedCheckpoint: metrics.exported_checkpoint, exportedStep: metrics.exported_step, sizeMb: round(metrics.export.onnx_size_mb),
    v2, v1,
  };
  console.log(arm, "seed", seed, "v2", run.v2.controlF1, "v1", run.v1.controlF1, run.wallSeconds, "s");
  return run;
}

async function benchResume() {
  const { start, mps } = await runPython("-c", `
import json, sys, torch
print(json.dumps(dict(start=torch.load(sys.argv[1], map_location="cpu", weights_only=True)["step"], mps=torch.backends.mps.is_available())))
`, join(WEBAPP_LENS, "best.pt"));
  assert(mps, "an Apple Silicon GPU is required");
  const drift = readJson("runs/bench-drift-resume.json");
  assert.equal(sha256(readFileSync(join(V020_LENS, "model.onnx"))), drift.replay.onnxSha256, "this is not the lens of the published v0.2.0 run");

  const [baseline, v020Global] = await Promise.all([WEBAPP_LENS, V020_LENS].map(async (lens) => {
    const [v2, v1] = await Promise.all([evaluate(lens, V2_TEST), evaluate(lens, V1)]);
    return { lens, v2, v1 };
  }));
  v020Global.wallSeconds = round(drift.replay.training.wallSeconds, 1);
  const mean = (runs, read) => round(sum(runs.map(read)) / runs.length, 4);
  const arms = {};
  for (const [arm, settings] of Object.entries(RESUME_ARMS)) {
    const runs = [];
    for (const seed of RESUME_SEEDS) runs.push(await resume(arm, seed, start)); // one GPU, one run at a time
    arms[arm] = {
      ...settings,
      mean: {
        bestValScore: mean(runs, (run) => run.bestValScore), wallSeconds: mean(runs, (run) => run.wallSeconds),
        v2ControlF1: mean(runs, (run) => run.v2.controlF1), v1ControlF1: mean(runs, (run) => run.v1.controlF1),
      },
      runs,
    };
  }
  const headlineArm = arms.localBaseLr.mean.bestValScore >= arms.localDefaultLr.mean.bestValScore ? "localBaseLr" : "localDefaultLr";
  return {
    checkpoint: join(WEBAPP_LENS, "best.pt"), startStep: start, extraSteps: EXTRA_STEPS, trainingData: V2_REPLAY,
    test: { v2: V2_TEST, v1: `${V1} (test split)` },
    selection: "The headline arm has the better mean validation score of the two local arms. It is the seed 0 run.",
    baseline, v020Global, headlineArm, headline: arms[headlineArm].runs[0], arms,
  };
}

// ------------------------------------------------------------------ main

const SECTIONS = { canvas: benchCanvas, input: benchInput, int8: benchInt8, resume: benchResume };
const { values } = parseArgs({ options: { sections: { type: "string", default: Object.keys(SECTIONS).join() } } });
const chosen = values.sections.split(",");
const unknown = chosen.filter((name) => !Object.hasOwn(SECTIONS, name));
if (unknown.length > 0) throw new Error(`Unknown --sections ${unknown.join()}, expected ${Object.keys(SECTIONS).join()}`);

mkdirSync("runs", { recursive: true });
for (const name of chosen) {
  console.log(`\n== ${name}`);
  const environment = {
    measuredAt: new Date().toISOString(), cpu: cpuLabel(), threads: THREADS, node: process.version,
    onnxruntimeNode: runtimeRequire("onnxruntime-node/package.json").version, sharp: sharp.versions.sharp,
    loadAverageBefore: loadavg().map((value) => round(value, 1)),
  };
  const result = await SECTIONS[name]();
  // Read again: another section may have been written while this one ran.
  const report = existsSync(OUT) ? readJson(OUT) : { benchmark: "v0.2.1-upgrades" };
  report[name] = { environment, ...result };
  writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(result, (key, value) => (["perFrame", "command", "validation"].includes(key) ? undefined : value), 2));
}
console.log(`\nWrote ${OUT}`);
