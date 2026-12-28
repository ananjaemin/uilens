#!/usr/bin/env node
/**
 * CPU vs CoreML on Apple Silicon: interleaved latency, cold start, break-even and agreement.
 *
 * Usage: node benchmarks/bench-coreml.mjs --lens runs/webapp-lens --dataset data/webapp
 *          [--size 384x640]  canvas HxW to time (default: the most common one)
 *          [--runs 100]      timed frames per execution, 0 to only compare detections
 *          [--gap-ms 0]      idle time before each timed frame, as between an agent's MCP calls
 *          [--cold 5]        fresh processes per execution
 *          [--out <path>]    write the results and both sets of detections as JSON
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { loadavg, release } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { UiLensEngine, computeDynamicCanvas } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const EXECUTIONS = ["cpu", "coreml"];
const { values } = parseArgs({
  options: {
    lens: { type: "string", default: "runs/webapp-lens" },
    dataset: { type: "string", default: "data/webapp" },
    size: { type: "string" },
    runs: { type: "string", default: "100" },
    "gap-ms": { type: "string", default: "0" },
    cold: { type: "string", default: "5" },
    out: { type: "string" },
    "cold-child": { type: "string" },
  },
});
const lens = resolve(values.lens);
const dataset = resolve(values.dataset);

if (values["cold-child"]) {
  const [execution, image] = values["cold-child"].split(/:(.*)/s);
  const png = readFileSync(image);
  const start = performance.now();
  const engine = await UiLensEngine.load(lens, { execution });
  await observe(engine, execution, png);
  console.log(performance.now() - start);
  await engine.close();
  process.exit();
}

/** Observes one frame and fails if CoreML handed it to the CPU, so no number is mislabeled. */
async function observe(engine, execution, png) {
  const obs = await engine.observe(png);
  if (obs.subLensError) throw new Error(`Sub-lens failed: ${obs.subLensError}`);
  for (const { lens, execution: ran, coremlError } of [obs, obs.subLensResult].filter(Boolean)) {
    if (ran !== execution) throw new Error(`${lens.name} ran on ${ran}, not ${execution}: ${coremlError}`);
  }
  return obs;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const percentile = (sorted, p) => sorted[Math.ceil(p * sorted.length) - 1];
const stats = (ms) => {
  const sorted = [...ms].sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), n: ms.length };
};

const rows = readFileSync(join(dataset, "dataset.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const frames = rows.filter((row) => row.split === "test").map((row) => ({ image: join(dataset, row.image), id: row.image }));
const engines = {};
for (const execution of EXECUTIONS) engines[execution] = await UiLensEngine.load(lens, { execution });

// 1. Agreement on every test frame.
const detections = { cpu: [], coreml: [] };
const agreement = { total: 0, within1px: 0, sameCount: 0, sameScreenStates: 0, maxScoreDiff: 0 };
const all = (obs) => [...obs.elements, ...obs.occludedElements];
for (const frame of frames) {
  const png = readFileSync(frame.image);
  const [cpu, coreml] = [await observe(engines.cpu, "cpu", png), await observe(engines.coreml, "coreml", png)];
  const { canvasH, canvasW } = computeDynamicCanvas(cpu.image.width, cpu.image.height, engines.cpu.manifest.maxSide, engines.cpu.manifest.inputStride);
  frame.size = `${canvasH}x${canvasW}`;
  agreement.total += Math.max(all(cpu).length, all(coreml).length);
  agreement.sameCount += all(cpu).length === all(coreml).length;
  agreement.sameScreenStates += cpu.activeScreenStates.join() === coreml.activeScreenStates.join();
  const unmatched = new Set(all(coreml));
  for (const el of all(cpu)) {
    const twin = [...unmatched].find((other) => other.role === el.role && Math.hypot(other.center[0] - el.center[0], other.center[1] - el.center[1]) <= 1);
    if (!twin) continue;
    unmatched.delete(twin);
    agreement.within1px++;
    agreement.maxScoreDiff = Math.max(agreement.maxScoreDiff, Math.abs(twin.score - el.score));
  }
  detections.cpu.push({ id: frame.id, ...cpu });
  detections.coreml.push({ id: frame.id, ...coreml });
}
const sizes = Object.entries(Object.groupBy(frames, (frame) => frame.size)).sort((a, b) => b[1].length - a[1].length);
const result = {
  lens: values.lens,
  environment: { cpu: cpuLabel(), darwin: release(), node: process.version, threads: 4 },
  frames: frames.length,
  sizes: Object.fromEntries(sizes.map(([size, list]) => [size, list.length])),
  agreement,
};

// 2. Latency, in random order per frame so both see the same machine load.
const runs = Number(values.runs);
if (runs > 0) {
  const size = values.size ?? sizes[0][0];
  const timed = frames.filter((frame) => frame.size === size).slice(0, 32).map((frame) => readFileSync(frame.image));
  const ort = { cpu: [], coreml: [] };
  const e2e = { cpu: [], coreml: [] };
  const load = [loadavg()[0]];
  const gap = Number(values["gap-ms"]);
  const warmup = gap > 0 ? 1 : 20;
  for (let i = -warmup; i < runs; i++) {
    for (const execution of Math.random() < 0.5 ? EXECUTIONS : EXECUTIONS.toReversed()) {
      if (gap > 0) await sleep(gap);
      const obs = await observe(engines[execution], execution, timed[(i + warmup) % timed.length]);
      if (i < 0) continue;
      ort[execution].push(obs.ortLatencyMs);
      e2e[execution].push(obs.totalLatencyMs);
    }
  }
  load.push(loadavg()[0]);
  const timing = { size, gapMs: gap, load1m: load };
  for (const execution of EXECUTIONS) timing[execution] = { ort: stats(ort[execution]), e2e: stats(e2e[execution]) };
  timing.ortSpeedup = timing.cpu.ort.p50 / timing.coreml.ort.p50;
  timing.e2eSpeedup = timing.cpu.e2e.p50 / timing.coreml.e2e.p50;

  // 3. Load plus first frame in a fresh process, and how many frames earn it back.
  const cold = { cpu: [], coreml: [] };
  const image = frames.find((frame) => frame.size === size).image;
  for (let i = 0; i < Number(values.cold); i++) {
    for (const execution of EXECUTIONS) {
      const args = [fileURLToPath(import.meta.url), "--lens", lens, "--cold-child", `${execution}:${image}`];
      cold[execution].push(Number(execFileSync(process.execPath, args, { encoding: "utf8" })));
    }
  }
  if (cold.cpu.length > 0) {
    timing.firstResultMs = { cpu: stats(cold.cpu).p50, coreml: stats(cold.coreml).p50 };
    const saved = timing.cpu.e2e.p50 - timing.coreml.e2e.p50;
    timing.breakEvenFrames = 1 + (timing.firstResultMs.coreml - timing.firstResultMs.cpu) / saved;
  }
  result.timing = timing;
}
for (const engine of Object.values(engines)) await engine.close();
console.log(JSON.stringify(result, (_, v) => (typeof v === "number" ? Number(v.toFixed(3)) : v), 1));
if (values.out) writeFileSync(values.out, JSON.stringify({ ...result, detections }));
