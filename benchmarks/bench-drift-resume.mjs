#!/usr/bin/env node
// Run from the repo root with node benchmarks/bench-drift-resume.mjs.
// Two continuations of the same checkpoint. Only the training records differ.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { openDemoPage, screenshot, withBrowser } from "../packages/capture/dist/browser.js";
import { planWebappFrames } from "../packages/capture/dist/capture-webapp.js";
import { DatasetWriter } from "../packages/capture/dist/dataset.js";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { WEBAPP_ROLES } from "../packages/capture/dist/types.js";
import { UiLensEngine } from "../packages/runtime/dist/index.js";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const require = createRequire(new URL("../packages/capture/package.json", import.meta.url));
const v1 = "data/webapp", test = "data/webapp-v2-test", adapt = "data/webapp-v2-adapt";
const mixed = "data/webapp-v2-replay", baseline = "runs/webapp-lens", resumed = "runs/webapp-v2-resumed";
const checkpoint = baseline + "/best.pt";
const extraSteps = 240, baseLR = 0.0015, threads = 4;
const python = ["run", "--project", "trainer", "python"];
const runPython = (...args) => JSON.parse(execFileSync("uv", [...python, ...args], { encoding: "utf8" }));
const records = dir => readFileSync(join(dir, "dataset.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
const sha = buf => createHash("sha256").update(buf).digest("hex");
const input = runPython("-c", `
import json, sys, torch, onnxruntime
from uilens_trainer.train import lr_at
ckpt = torch.load(sys.argv[1], map_location="cpu", weights_only=True)
start = ckpt["step"]
stop = start + int(sys.argv[2])
print(json.dumps(dict(start=start, stop=stop, inheritedBest=ckpt["best_score"],
    effectiveLR=[lr_at(i, stop, float(sys.argv[3])) for i in (start,stop-1)],
    torch=torch.__version__, ort=onnxruntime.__version__, mps=torch.backends.mps.is_available())))
`, checkpoint, String(extraSteps), String(baseLR));
assert(input.mps && process.arch === "arm64" && process.platform === "darwin", "Apple Silicon MPS required");
assert(existsSync("runs/canvas-lens/model.onnx") && existsSync(baseline + "/model.onnx"));

const hashes = new Set();
async function capture({ page, load }, url, dir, first, count) {
  // planWebappFrames interleaves ten seeds. Take all twelve variants of each requested seed.
  const plans = planWebappFrames(120, first).filter(p => p.seed < first + count);
  const writer = await DatasetWriter.create(dir, "v2", WEBAPP_ROLES, true);
  const frames = [];
  for (const { seed, viewport, query } of plans) {
    const params = new URLSearchParams({ ...query, version: "v2" });
    // Some scenarios repeat the same board. Preserve the seed and state, change only the theme.
    let png, hash;
    for (const theme of new Set([query.theme, "light", "slate", "indigo"])) {
      params.set("theme", theme);
      await load(new URL("/?" + params, url), viewport);
      await page.addStyleTag({ content: ".spinner i { animation: none !important }" });
      png = await screenshot(page);
      hash = sha(png);
      if (!hashes.has(hash)) break;
    }
    const truth = await page.evaluate(() => {
      if (document.documentElement.dataset.version !== "v2") throw Error("wrong design");
      return window.__UILENS_DOM_GT__();
    });
    assert(!hashes.has(hash), "duplicate image across v2 splits");
    hashes.add(hash);
    const split = dir === test ? "test" : seed === first + count - 1 ? "val" : "train";
    assert(await writer.add({ ...truth, split, viewport, png }));
    frames.push({ split, viewport, query: params.toString(), sha256: hash });
  }
  const { out, ...summary } = await writer.finish();
  assert.equal(summary.frames, count * 12);
  assert.equal(new Set(plans.map(p => p.query.view)).size, 5);
  assert(Object.values(summary.screenStates).every(n => n > 0));
  console.log(dir, summary.splits);
  return { path: dir, ...summary, plan: frames };
}

function replay() {
  const pool = records(v1).filter(r => r.split === "train");
  const slice = Array.from({ length: 24 }, (_, i) => pool[Math.floor(i * pool.length / 24)]);
  const refs = (dir, rows) => rows.map(r => ({ ...r, image: relative(mixed, join(dir, r.image)) }));
  const rows = [...refs(adapt, records(adapt)), ...refs(v1, slice)];
  mkdirSync(mixed, { recursive: true });
  writeFileSync(join(mixed, "dataset.jsonl"), rows.map(r => JSON.stringify(r) + "\n").join(""));
  return { path: mixed, v1TrainIds: slice.map(r => r.id), v2: adapt };
}

function train(dataset, out, subLens) {
  const args = [...python, "-m", "uilens_trainer.train", "--resume", checkpoint,
    "--dataset", dataset, "--out", out, "--steps", String(input.stop), "--lr", String(baseLR),
    "--device", "mps", "--workers", "2", "--batch-size", "8", "--eval-every", "60",
    "--seed", "0", "--sub-lens", "embedded_canvas=" + subLens];
  const busy = spawnSync("pgrep", ["-f", "uilens_trainer"], { encoding: "utf8" });
  assert.equal(busy.status, 1, "Check for another MPS trainer before starting: " + busy.stdout);
  // train.py exports last.pt if no validation beats the inherited v1 best.
  // A best.pt left over from another run would silently defeat that fallback.
  if (existsSync(out + "/best.pt")) unlinkSync(out + "/best.pt");
  console.log("uv", ...args);
  const start = performance.now();
  execFileSync("uv", args, { stdio: "inherit" });
  const wallSeconds = (performance.now() - start) / 1000;
  const m = JSON.parse(readFileSync(out + "/metrics.json"));
  const history = m.history.filter(h => h.step > input.start);
  assert.equal(history.at(-1).step, input.stop);
  assert.equal(m.selection_split, "val");
  const exportedStep = m.exported_checkpoint === "last.pt" ? input.stop :
    history.findLast(h => h.score === m.best_score).step;
  return { command: ["uv", ...args].join(" "), wallSeconds, trainSeconds: m.train_seconds,
    steps: m.steps, extraSteps, exportedStep, exportedCheckpoint: m.exported_checkpoint,
    validation: history.map(h => ({ step: h.step, score: h.score, f1: h.val.control_f1 })),
    export: m.export };
}

async function nodeLatency(lens, dir) {
  const engine = await UiLensEngine.load(lens, { threads, execution: "cpu" });
  const times = [], warmed = new Set();
  let subLensFrames = 0;
  try {
    for (const r of records(dir).filter(r => r.split === "test")) {
      const png = readFileSync(join(dir, r.image));
      const key = [r.width, r.height, r.screen_states.includes("embedded_canvas")].join("/");
      if (!warmed.has(key)) {
        await engine.observe(png);
        warmed.add(key);
      }
      const obs = await engine.observe(png);
      assert(!obs.subLensError && obs.execution === "cpu");
      times.push(obs.totalLatencyMs);
      if (obs.subLensResult) subLensFrames++;
    }
  } finally { await engine.close(); }
  times.sort((a, b) => a - b);
  const n = times.length;
  return { threads, frames: n, subLensFrames, medianMs: (times[(n-1)>>1] + times[n>>1]) / 2,
    p95Ms: times[Math.ceil(n * .95) - 1] };
}

async function evaluate(lens, training = null) {
  const result = { lens, training, onnxBytes: statSync(lens + "/model.onnx").size,
    onnxSha256: sha(readFileSync(lens + "/model.onnx")) };
  for (const [key, dir] of Object.entries({ v1, v2: test })) {
    const metrics = runPython("-m", "uilens_trainer.eval", "--lens", lens, "--dataset", dir,
      "--split", "test", "--threads", String(threads));
    const node = await nodeLatency(lens, dir);
    assert.equal(metrics.images, node.frames);
    console.log(lens, key, metrics.control_f1, metrics.screen_state_f1, node.medianMs);
    result[key] = { ...metrics, node };
  }
  return result;
}

const report = {
  benchmark: "drift-resume", hardware: "Apple Silicon", node: process.version,
  playwright: require("playwright/package.json").version, checkpoint, checkpointSha256: sha(readFileSync(checkpoint)),
  resume: { ...input, baseLR, extraSteps },
  notes: [
    "Both arms resume model, optimizer, step and best score. The cosine schedule uses the total step count.",
    "The replay arm is the designated output. Both arms validate on seed 8005 only. Neither selects on test scores.",
    "Python measures the primary ONNX model. Node measures observe from PNG bytes including any triggered canvas sub-lens.",
    "v1 and v2 use different held-out seed populations. The cross-version drop includes sampling variation.",
  ],
};
const demo = await openDemo("webapp-target");
try {
  await withBrowser(async browser => {
    const ctx = await openDemoPage(browser);
    report.datasets = { v1, test: await capture(ctx, demo.url, test, 9000, 4),
      adapt: await capture(ctx, demo.url, adapt, 8000, 6), replay: replay() };
  });
} finally { await demo.close(); }
report.baseline = await evaluate(baseline);
const only = resumed + "/v2-only";
report.v2Only = await evaluate(only, train(adapt, only, "../../canvas-lens"));
report.replay = await evaluate(resumed, train(mixed, resumed, "../canvas-lens"));
const f1 = (arm, key) => report[arm][key].control_f1;
report.deltas = { drop: f1("baseline", "v1") - f1("baseline", "v2") };
for (const arm of ["v2Only", "replay"]) report.deltas[arm] = {
  v2Recovery: f1(arm, "v2") - f1("baseline", "v2"),
  v1Change: f1(arm, "v1") - f1("baseline", "v1"),
};
writeFileSync("runs/bench-drift-resume.json", JSON.stringify(report, null, 2) + "\n");
console.log(report.deltas);
