#!/usr/bin/env node
/**
 * Pure-vision end-to-end Canvas benchmark for uilens.
 *
 * Plays unseen NodeTrail boards using ONLY raw PNG screenshots fed into
 * @uilens/runtime (ONNX CPU). window.__UILENS_CANVAS_GT__ is NEVER used for
 * targeting; it is read only after each board to verify ground-truth completion
 * and wrong-click count.
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { UiLensEngine } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromCapture = createRequire(
  new URL("../packages/capture/package.json", import.meta.url),
);
const { chromium } = requireFromCapture("playwright");

function parseArgs(argv) {
  const opts = {
    lens: resolve(ROOT, "runs/canvas-lens"),
    boards: 20,
    seedStart: 10000,
    nodes: 8,
    threads: 4,
    threshold: 0.3,
    mode: "step", // "step" (observe every move) | "plan" (observe once, click all)
    out: null,
    recordDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--lens") opts.lens = resolve(argv[++i]);
    else if (a === "--boards") opts.boards = Number(argv[++i]);
    else if (a === "--seed-start") opts.seedStart = Number(argv[++i]);
    else if (a === "--nodes") opts.nodes = Number(argv[++i]);
    else if (a === "--threads") opts.threads = Number(argv[++i]);
    else if (a === "--threshold") opts.threshold = Number(argv[++i]);
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--out") opts.out = resolve(argv[++i]);
    else if (a === "--record-dir") opts.recordDir = resolve(argv[++i]);
  }
  return opts;
}

function percentile(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function startCanvasServer() {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [resolve(ROOT, "demos/canvas-bench/server.mjs")], {
      env: { ...process.env, PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const m = chunk.match(/listening on (http:\/\/[^\s]+)/);
      if (m) resolveStart({ url: m[1], child });
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.once("exit", (code) => {
      rejectStart(new Error(`Canvas server exited early (${code}): ${stderr}`));
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const engine = await UiLensEngine.load(opts.lens, { threads: opts.threads });
  const { url, child } = await startCanvasServer();
  let browser = null;

  const ortMs = [];
  const e2eMs = [];
  const stepMs = [];
  const boardMs = [];
  let completedBoards = 0;
  let totalWrongClicks = 0;
  let totalMoves = 0;
  const boardResults = [];

  try {
    browser = await chromium.launch({ headless: true });
    const contextOpts = { viewport: { width: 960, height: 640 } };
    if (opts.recordDir) {
      mkdirSync(opts.recordDir, { recursive: true });
      contextOpts.recordVideo = { dir: opts.recordDir, size: { width: 960, height: 640 } };
    }
    const context = await browser.newContext(contextOpts);
    const page = await context.newPage();

    for (let b = 0; b < opts.boards; b++) {
      const seed = opts.seedStart + b;
      const theme = b % 4;
      const nodes = opts.nodes;
      await page.goto(`${url}/?seed=${seed}&nodes=${nodes}&previsited=0&theme=${theme}&hud=1`, {
        waitUntil: "networkidle",
      });

      const tBoardStart = performance.now();
      let failed = false;

      if (opts.mode === "plan") {
        // Single pure-vision observation, then click 1..N deterministically
        const png = await page.screenshot({ type: "png" });
        const obs = await engine.observe(png, { threshold: opts.threshold });
        ortMs.push(obs.ortLatencyMs);
        e2eMs.push(obs.totalLatencyMs);

        for (let k = 1; k <= nodes; k++) {
          const targetRole = `node_${k}`;
          const hit = obs.elements.find((e) => e.role === targetRole);
          if (!hit) {
            failed = true;
            break;
          }
          const tStep = performance.now();
          await page.mouse.click(hit.center[0], hit.center[1]);
          stepMs.push(performance.now() - tStep);
          totalMoves++;
        }
      } else {
        // Closed-loop step-by-step pure vision: screenshot -> ONNX -> click per node
        for (let k = 1; k <= nodes; k++) {
          const tStep = performance.now();
          const png = await page.screenshot({ type: "png" });
          const obs = await engine.observe(png, { threshold: opts.threshold });
          ortMs.push(obs.ortLatencyMs);
          e2eMs.push(obs.totalLatencyMs);

          const targetRole = `node_${k}`;
          const hit = obs.elements.find((e) => e.role === targetRole);
          if (!hit) {
            failed = true;
            break;
          }
          await page.mouse.click(hit.center[0], hit.center[1]);
          stepMs.push(performance.now() - tStep);
          totalMoves++;
        }
      }

      const elapsedBoard = performance.now() - tBoardStart;
      boardMs.push(elapsedBoard);

      // Verify ground truth ONLY after board play finishes
      const gt = await page.evaluate(() => window.__UILENS_CANVAS_GT__());
      const ok = !failed && Boolean(gt.completed) && gt.wrongClicks === 0;
      if (ok) completedBoards++;
      totalWrongClicks += gt.wrongClicks || 0;
      boardResults.push({
        seed,
        theme,
        nodes,
        completed: Boolean(gt.completed),
        wrongClicks: gt.wrongClicks,
        boardMs: Number(elapsedBoard.toFixed(1)),
      });
    }

    await context.close();
  } finally {
    if (browser) await browser.close();
    await engine.close();
    child.kill("SIGTERM");
  }

  const report = {
    lens: relative(ROOT, opts.lens),
    mode: opts.mode,
    boards: opts.boards,
    nodesPerBoard: opts.nodes,
    completedBoards,
    completionRate: Number((completedBoards / opts.boards).toFixed(4)),
    totalMoves,
    totalWrongClicks,
    llmTokensUsed: 0,
    ortLatencyMs: {
      median: Number(percentile(ortMs, 0.5).toFixed(2)),
      p95: Number(percentile(ortMs, 0.95).toFixed(2)),
    },
    e2eObserveMs: {
      median: Number(percentile(e2eMs, 0.5).toFixed(2)),
      p95: Number(percentile(e2eMs, 0.95).toFixed(2)),
    },
    stepTotalMs: {
      median: Number(percentile(stepMs, 0.5).toFixed(2)),
      p95: Number(percentile(stepMs, 0.95).toFixed(2)),
    },
    boardTotalMs: {
      median: Number(percentile(boardMs, 0.5).toFixed(1)),
      p95: Number(percentile(boardMs, 0.95).toFixed(1)),
    },
    boardResults,
  };

  console.log(JSON.stringify(report, null, 2));
  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, JSON.stringify(report, null, 2) + "\n");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
