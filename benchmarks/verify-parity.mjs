#!/usr/bin/env node
/**
 * Cross-language Python (PIL + ORT) <-> TypeScript (sharp + onnxruntime-node)
 * numerical and detection parity verification against parity_fixture.json.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { UiLensEngine, preprocessImage } from "../packages/runtime/dist/index.js";

const lensDir = resolve(process.argv[2] || "runs/webapp-lens");
const fixturePath = resolve(lensDir, "parity_fixture.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
const imagePath = resolve(dirname(fixturePath), fixture.image);

const prep = await preprocessImage(imagePath, 640, 32);

// 1. CanvasSpec exact match
for (const key of ["origW", "origH", "resizedW", "resizedH", "canvasW", "canvasH"]) {
  if (prep.spec[key] !== fixture.canvasSpec[key]) {
    throw new Error(`CanvasSpec mismatch on ${key}: TS=${prep.spec[key]} vs Py=${fixture.canvasSpec[key]}`);
  }
}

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
  const tsVal = obs.screenStateScores[k] ?? 0;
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
  if (bestIdx >= 0 && bestDist <= 4.0) {
    usedTs.add(bestIdx);
    matched++;
    maxCenterPxDiff = Math.max(maxCenterPxDiff, bestDist);
    maxScoreDiff = Math.max(maxScoreDiff, Math.abs(obs.elements[bestIdx].score - pyDet.score));
  }
}

const summary = {
  image: imagePath,
  canvasSpecMatch: true,
  maxTensorChannelMeanDiff: Number(maxMeanDiff.toFixed(6)),
  maxScreenScoreDiff: Number(maxScreenDiff.toFixed(6)),
  pyDetections: pyCount,
  tsDetections: tsCount,
  pySuppressed: fixture.suppressed.length,
  tsSuppressed: obs.suppressedOccluded,
  matchedWithin4px: matched,
  maxMatchedCenterPxDiff: Number(maxCenterPxDiff.toFixed(3)),
  maxMatchedScoreDiff: Number(maxScoreDiff.toFixed(5)),
  tsOrtLatencyMs: Number(obs.ortLatencyMs.toFixed(2)),
  tsTotalLatencyMs: Number(obs.totalLatencyMs.toFixed(2)),
};

console.log(JSON.stringify(summary, null, 2));

if (maxMeanDiff > 0.01) throw new Error(`Tensor mean diff too high: ${maxMeanDiff}`);
if (maxScreenDiff > 0.02) throw new Error(`Screen score diff too high: ${maxScreenDiff}`);
if (pyCount > 0 && matched / pyCount < 0.95) {
  throw new Error(`Matched ratio too low: ${matched}/${pyCount}`);
}
console.log("PARITY CHECK PASSED");
