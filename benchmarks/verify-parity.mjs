#!/usr/bin/env node
/**
 * Cross-language Python (PIL + ORT) <-> TypeScript (sharp + onnxruntime-node)
 * numerical and detection parity verification against parity_fixture.json.
 *
 * Usage: node benchmarks/verify-parity.mjs [lensDir]
 * Prints the tolerance profile and the measurements, then exits 1 with every criterion that failed.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { UiLensEngine, preprocessImage, readManifest } from "../packages/runtime/dist/index.js";

const MAX_TENSOR_MEAN_DIFF = 0.01;
const MAX_CENTER_PX = 4;
const MIN_RECALL = 0.95;

/**
 * Largest score differences, by model format. INT8 activations move in coarse steps, so the small
 * pixel differences between PIL and libvips can shift a score far more than in FP32. Only the scores,
 * and so which extra detections count as near the threshold, get this slack: preprocessing, positions,
 * recall and screen states are held to the same limits.
 */
const FP32_TOLERANCE = { profile: "FP32", maxScreenScoreDiff: 0.02, maxMatchedScoreDiff: 0.02 };
const INT8_TOLERANCE = { profile: "INT8", maxScreenScoreDiff: 0.15, maxMatchedScoreDiff: 0.15 };

const lensDir = resolve(process.argv[2] || "runs/webapp-lens");
const manifest = await readManifest(lensDir);
// Other formats, such as "fp32", are held to the strict limits.
const quantMode = typeof manifest.quantization === "string" ? manifest.quantization : manifest.quantization?.mode;
const isInt8 = typeof quantMode === "string" && /int8/i.test(quantMode);
const tolerance = isInt8 ? INT8_TOLERANCE : FP32_TOLERANCE;
const fixturePath = resolve(lensDir, "parity_fixture.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
const imagePath = resolve(dirname(fixturePath), fixture.image);

const prep = await preprocessImage(imagePath, manifest.maxSide ?? 640, manifest.inputStride ?? 32);

// 1. CanvasSpec exact match
const specMismatches = ["origW", "origH", "resizedW", "resizedH", "canvasW", "canvasH"]
  .filter((key) => prep.spec[key] !== fixture.canvasSpec[key])
  .map((key) => `${key}: TS=${prep.spec[key]} vs Py=${fixture.canvasSpec[key]}`);
const tensorShapeMatch = prep.dims.join() === fixture.tensorShape.join();
if (!tensorShapeMatch) throw new Error(`Tensor shape mismatch: TS=${prep.dims} vs Py=${fixture.tensorShape}`);

// 2. Tensor channel means parity
const [, , h, w] = fixture.tensorShape;
const planeSize = h * w;
const tsMeans = [0, 1, 2].map((c) => {
  let sum = 0;
  const off = c * planeSize;
  for (let i = 0; i < planeSize; i++) sum += prep.data[off + i];
  return sum / planeSize;
});
const maxMeanDiff = Math.max(...tsMeans.map((v, i) => Math.abs(v - fixture.tensorChannelMeans[i])));

// 3. End-to-end inference & decode parity
const engine = await UiLensEngine.load(lensDir, { threads: 4 });
const obs = await engine.observe(imagePath, { threshold: fixture.threshold });
await engine.close();

const screenDiffs = Object.entries(fixture.screenScores).map(([k, pyVal]) => {
  const tsVal = obs.screenStateScores[k] ?? NaN; // a missing state must fail, not pass as 0
  return [k, Math.abs(tsVal - pyVal)];
});
const maxScreenDiff = Math.max(...screenDiffs.map(([, d]) => d));

const pyCount = fixture.detections.length;
const tsCount = obs.elements.length;

function detCenter(d) {
  if (Array.isArray(d.center)) return d.center;
  const [x1, y1, x2, y2] = d.bbox;
  return [(x1 + x2) / 2, (y1 + y2) / 2];
}

// 1:1 greedy matching of detections by role & center distance
let matched = 0;
let maxCenterPxDiff = 0;
let maxScoreDiff = 0;
const usedTs = new Set();
for (const pyDet of fixture.detections) {
  const pyC = detCenter(pyDet);
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let idx = 0; idx < obs.elements.length; idx++) {
    if (usedTs.has(idx)) continue;
    const tsDet = obs.elements[idx];
    if (tsDet.role !== pyDet.role) continue;
    const dx = tsDet.center[0] - pyC[0];
    const dy = tsDet.center[1] - pyC[1];
    const dist = Math.hypot(dx, dy);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
  }
  if (bestIdx >= 0 && bestDist <= MAX_CENTER_PX) {
    usedTs.add(bestIdx);
    matched++;
    maxCenterPxDiff = Math.max(maxCenterPxDiff, bestDist);
    maxScoreDiff = Math.max(maxScoreDiff, Math.abs(obs.elements[bestIdx].score - pyDet.score));
  }
}

// A detection only one side reports is tolerated just when its score is so close to the threshold
// that the allowed score difference explains it.
const nearThreshold = ({ score }) => score - fixture.threshold < tolerance.maxMatchedScoreDiff;
const tsUnmatched = obs.elements.filter((_, idx) => !usedTs.has(idx));
const pyUnmatchedCount = pyCount - matched;
const tsUnexplained = tsUnmatched.filter((det) => !nearThreshold(det));

const pyStates = [...fixture.screenStates].sort();
const tsStates = [...obs.activeScreenStates].sort();
const screenStatesMatch = pyStates.join() === tsStates.join();

const summary = {
  tolerance,
  image: imagePath,
  canvasSpecMatch: specMismatches.length === 0,
  maxTensorChannelMeanDiff: Number(maxMeanDiff.toFixed(6)),
  maxScreenScoreDiff: Number(maxScreenDiff.toFixed(6)),
  activeScreenStatesMatch: screenStatesMatch,
  pyActiveScreenStates: pyStates,
  tsActiveScreenStates: tsStates,
  pyDetections: pyCount,
  tsDetections: tsCount,
  pySuppressed: fixture.suppressed.length,
  tsSuppressed: obs.suppressedOccluded,
  matchedWithin4px: matched,
  pyUnmatched: pyUnmatchedCount,
  tsUnmatched: tsUnmatched.length,
  tsUnmatchedAwayFromThreshold: tsUnexplained.length,
  maxMatchedCenterPxDiff: Number(maxCenterPxDiff.toFixed(3)),
  maxMatchedScoreDiff: Number(maxScoreDiff.toFixed(5)),
  tsOrtLatencyMs: Number(obs.ortLatencyMs.toFixed(2)),
  tsTotalLatencyMs: Number(obs.totalLatencyMs.toFixed(2)),
};

console.log(JSON.stringify(summary, null, 2));

// Every check is written so that NaN fails.
const failures = [
  [specMismatches.length === 0, `CanvasSpec mismatch: ${specMismatches.join("; ")}`],
  [maxMeanDiff <= MAX_TENSOR_MEAN_DIFF, `Tensor mean diff too high: ${maxMeanDiff}`],
  [maxScreenDiff <= tolerance.maxScreenScoreDiff, `Screen score diff too high: ${maxScreenDiff}`],
  [screenStatesMatch, `Active screen states differ: TS=[${tsStates}] vs Py=[${pyStates}]`],
  [pyCount === 0 || matched / pyCount >= MIN_RECALL, `Matched ratio too low: ${matched}/${pyCount}`],
  [tsUnexplained.length === 0, `${tsUnexplained.length} extra TS detections: ${tsUnexplained.map(({ role, score }) => `${role} ${score.toFixed(3)}`).join(", ")}`],
  [Math.abs(tsCount - pyCount) <= Math.floor(pyCount * (1 - MIN_RECALL)), `Detection counts too far apart: TS=${tsCount} vs Py=${pyCount}`],
  [obs.suppressedOccluded === fixture.suppressed.length, `Suppressed counts differ: TS=${obs.suppressedOccluded} vs Py=${fixture.suppressed.length}`],
  [maxScoreDiff < tolerance.maxMatchedScoreDiff, `Matched score diff too high: ${maxScoreDiff}`],
].flatMap(([ok, message]) => (ok ? [] : [message]));

if (failures.length > 0) {
  console.error([`PARITY CHECK FAILED (${tolerance.profile} tolerance)`, ...failures].join("\n- "));
  process.exit(1);
}
console.log(`PARITY CHECK PASSED (${tolerance.profile} tolerance)`);
