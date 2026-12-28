#!/usr/bin/env node
/**
 * Closed-loop canvas benchmark: a vision LLM vs uilens on the same unseen NodeTrail boards.
 *
 * Every step takes a fresh screenshot, asks the player where node N is, and clicks there.
 * Both players get the same frames, the same N from the harness and the same stop rules.
 * Page ground truth is read only to score a click and to know the next N.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=... node benchmarks/bench-vlm-canvas.mjs --provider anthropic --model <id>
 *   OPENAI_API_KEY=...    node benchmarks/bench-vlm-canvas.mjs --provider openai --model <id>
 *   node benchmarks/bench-vlm-canvas.mjs --uilens-only
 *
 * Options: [--seeds 30000,30001,30002] [--effort low] [--max-output-tokens 1024]
 *          [--include-uilens true|false] [--threads 4] [--trace-seed 30000]
 *          [--trace-dir runs/vlm-traces] [--out runs/bench-vlm-canvas.json]
 *
 * ANTHROPIC_BASE_URL and OPENAI_BASE_URL select another endpoint. The report says whether one
 * was used, never which. Runs are merged into --out by player, so providers can run one by one.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const CANVAS_LENS = "runs/canvas-lens";
const VIEWPORT = { width: 960, height: 640 };
const NODES = 8;
const MAX_STEPS = 12;
const MAX_MISSES_IN_A_ROW = 3;
const THRESHOLD = 0.3; // same as play-canvas.mjs
const REQUEST_TIMEOUT_MS = 60_000;

const prompt = (n) =>
  `This screenshot is exactly ${VIEWPORT.width}x${VIEWPORT.height} pixels, with the origin (0,0) at the top left. ` +
  `Click the circular numbered node labeled ${n} on this ${VIEWPORT.width}x${VIEWPORT.height} canvas. ` +
  `Reply ONLY with compact JSON: {"x": <int>, "y": <int>}`;

const round = (value, digits = 1) => Number(value.toFixed(digits));
const sum = (values) => values.reduce((total, value) => total + value, 0);
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}
const relativePath = (path) => relative(ROOT, path).split(sep).join("/");

// ------------------------------------------------------------------ players

const PROVIDERS = {
  anthropic: {
    keyName: "ANTHROPIC_API_KEY",
    baseName: "ANTHROPIC_BASE_URL",
    defaultBase: "https://api.anthropic.com",
    path: "/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: ({ model, effort, maxTokens }, image, text) => ({
      model,
      max_tokens: maxTokens,
      // Some current models cannot turn thinking off, so low effort is the fast setting.
      ...(effort !== "default" && { output_config: { effort } }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
            { type: "text", text },
          ],
        },
      ],
    }),
    read: ({ content, usage, stop_reason }) => ({
      text: content.filter((block) => block.type === "text").map((block) => block.text).join(""),
      inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
      stopReason: stop_reason,
    }),
  },
  openai: {
    keyName: "OPENAI_API_KEY",
    baseName: "OPENAI_BASE_URL",
    defaultBase: "https://api.openai.com/v1",
    path: "/chat/completions",
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    body: ({ model, effort, maxTokens }, image, text) => ({
      model,
      max_completion_tokens: maxTokens,
      ...(effort !== "default" && { reasoning_effort: effort }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${image}`, detail: "high" } },
            { type: "text", text },
          ],
        },
      ],
    }),
    read: ({ choices, usage }) => ({
      text: choices[0].message.content ?? "",
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
      stopReason: choices[0].finish_reason,
    }),
  },
};

/** The first JSON object in the reply, if it is a point inside the image. */
function parsePoint(text) {
  try {
    const { x, y } = JSON.parse(/\{[^{}]*\}/.exec(text)[0]);
    const inside = Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < VIEWPORT.width && y < VIEWPORT.height;
    return inside ? { x, y } : null;
  } catch {
    return null;
  }
}

function vlmPlayer(providerName, settings) {
  const provider = PROVIDERS[providerName];
  const key = process.env[provider.keyName];
  if (!key) throw new Error(`Set ${provider.keyName} to run --provider ${providerName}.`);
  const base = (process.env[provider.baseName] || provider.defaultBase).replace(/\/+$/, "");
  return {
    id: `${providerName}-${settings.model}`.replace(/[^\w.-]+/g, "_"),
    info: {
      kind: "vlm",
      provider: providerName,
      model: settings.model,
      effort: settings.effort,
      maxOutputTokens: settings.maxTokens,
      customEndpoint: base !== provider.defaultBase,
    },
    // No retries: a failed request stops the run instead of hiding in the latency.
    async locate(png, n) {
      const response = await fetch(base + provider.path, {
        method: "POST",
        headers: { "content-type": "application/json", ...provider.headers(key) },
        body: JSON.stringify(provider.body(settings, png.toString("base64"), prompt(n))),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`${providerName} API returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
      const reply = provider.read(await response.json());
      return { ...reply, point: parsePoint(reply.text) };
    },
    close: async () => {},
  };
}

async function lensPlayer(threads) {
  const engine = await UiLensEngine.load(join(ROOT, CANVAS_LENS), { threads });
  return {
    id: "uilens",
    info: { kind: "uilens", model: CANVAS_LENS, threshold: THRESHOLD, threads },
    async locate(png, n) {
      const obs = await engine.observe(png, { threshold: THRESHOLD });
      const node = obs.elements.find((el) => el.role === `node_${n}`);
      return { point: node ? { x: node.center[0], y: node.center[1] } : null, inputTokens: 0, outputTokens: 0 };
    },
    close: () => engine.close(),
  };
}

// ------------------------------------------------------------------ game loop

const screenshot = (page) => page.screenshot({ type: "png", scale: "css" });
const readBoard = (page) => page.evaluate(() => window.__UILENS_CANVAS_GT__());

async function playBoard({ page, url, player, seed, theme, framesDir }) {
  await page.goto(`${url}/?seed=${seed}&nodes=${NODES}&previsited=0&theme=${theme}`);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");

  // The board clock stops while the harness scores clicks and saves frames.
  const started = performance.now();
  let paused = 0;
  const now = () => performance.now() - started - paused;
  const offClock = async (run) => {
    const start = performance.now();
    const value = await run();
    paused += performance.now() - start;
    return value;
  };
  const saveFrame = (step, moment, png) => {
    const path = join(framesDir, `${player.id}-seed${seed}-step${String(step).padStart(2, "0")}-${moment}.png`);
    writeFileSync(path, png);
    return relativePath(path);
  };

  const steps = [];
  let board = await offClock(() => readBoard(page));
  let missesInARow = 0;
  let cumTokens = 0;
  while (!board.completed && steps.length < MAX_STEPS && missesInARow < MAX_MISSES_IN_A_ROW) {
    const targetNode = board.nextExpected;
    const tStart = now();
    const png = await screenshot(page);
    const tShot = now();
    const { point, inputTokens, outputTokens, stopReason } = await player.locate(png, targetNode);
    const tClick = now();
    if (point) await page.mouse.click(point.x, point.y);
    const tEnd = now();

    const after = await offClock(() => readBoard(page));
    const hit = after.visitedCount === board.visitedCount + 1;
    cumTokens += inputTokens + outputTokens;
    const step = {
      stepIndex: steps.length,
      targetNode,
      hit,
      validReply: point !== null,
      clickX: point && round(point.x),
      clickY: point && round(point.y),
      tStartMs: round(tStart),
      tClickMs: round(tClick),
      tEndMs: round(tEnd),
      screenshotMs: round(tShot - tStart),
      inferenceMs: round(tClick - tShot),
      inputTokens,
      outputTokens,
      cumTokens,
      ...(stopReason && { stopReason }),
    };
    if (framesDir) {
      await offClock(async () => {
        step.beforeFramePath = saveFrame(step.stepIndex, "before", png);
        step.afterFramePath = saveFrame(step.stepIndex, "after", await screenshot(page));
      });
    }
    steps.push(step);
    missesInARow = hit ? 0 : missesInARow + 1;
    board = after;
  }

  const inputTokens = sum(steps.map((step) => step.inputTokens));
  const outputTokens = sum(steps.map((step) => step.outputTokens));
  return {
    result: {
      seed,
      theme,
      completed: board.completed,
      nodesCleared: board.visitedCount,
      wrongClicks: steps.filter((step) => step.validReply && !step.hit).length,
      invalidReplies: steps.filter((step) => !step.validReply).length,
      steps: steps.length,
      totalLatencyMs: round(now()),
      medianStepMs: median(steps.map((step) => step.tEndMs - step.tStartMs)),
      apiLatencyMs: player.info.kind === "vlm" ? round(sum(steps.map((step) => step.inferenceMs))) : 0,
      inferenceMs: round(sum(steps.map((step) => step.inferenceMs))),
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
    steps,
  };
}

async function playAll({ browser, url, player, seeds, traceSeed, traceDir }) {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  page.setDefaultTimeout(10_000);
  const boards = [];
  const stepMs = [];
  let trace;
  for (const [i, seed] of seeds.entries()) {
    const framesDir = seed === traceSeed ? join(traceDir, "frames") : null;
    if (framesDir) mkdirSync(framesDir, { recursive: true });
    const { result, steps } = await playBoard({ page, url, player, seed, theme: i % 4, framesDir });
    boards.push(result);
    stepMs.push(...steps.map((step) => step.tEndMs - step.tStartMs));
    console.error(`${player.id} seed ${seed}: ${result.nodesCleared}/${NODES} nodes, ${result.steps} steps, ${result.totalLatencyMs} ms, ${result.totalTokens} tokens`);
    if (framesDir) {
      const path = join(traceDir, `${player.id}-seed${seed}.json`);
      const content = {
        seed,
        viewport: VIEWPORT,
        player: player.id,
        model: player.info.model,
        boardTotalMs: result.totalLatencyMs,
        nodesCleared: result.nodesCleared,
        wrongClicks: result.wrongClicks,
        totalTokens: result.totalTokens,
        steps,
      };
      writeFileSync(path, JSON.stringify(content, null, 2) + "\n");
      trace = relativePath(path);
    }
  }
  await page.close();

  const total = (key) => sum(boards.map((board) => board[key]));
  return {
    id: player.id,
    ...player.info,
    ...(trace && { trace }),
    summary: {
      boardsCompleted: `${boards.filter((board) => board.completed).length} / ${boards.length}`,
      nodesCleared: `${total("nodesCleared")} / ${boards.length * NODES}`,
      wrongClicks: total("wrongClicks"),
      invalidReplies: total("invalidReplies"),
      steps: total("steps"),
      medianBoardMs: median(boards.map((board) => board.totalLatencyMs)),
      medianStepMs: median(stepMs),
      inputTokens: total("inputTokens"),
      outputTokens: total("outputTokens"),
      totalTokens: total("totalTokens"),
    },
    boards,
  };
}

// ------------------------------------------------------------------ main

async function main() {
  const { values } = parseArgs({
    options: {
      provider: { type: "string" },
      model: { type: "string" },
      seeds: { type: "string", default: "30000,30001,30002" },
      effort: { type: "string", default: "low" },
      "max-output-tokens": { type: "string", default: "1024" },
      "uilens-only": { type: "boolean", default: false },
      "include-uilens": { type: "string", default: "true" },
      threads: { type: "string", default: "4" },
      "trace-seed": { type: "string", default: "30000" },
      "trace-dir": { type: "string", default: join(ROOT, "runs/vlm-traces") },
      out: { type: "string", default: join(ROOT, "runs/bench-vlm-canvas.json") },
    },
  });
  const useVlm = !values["uilens-only"];
  if (useVlm && (!Object.hasOwn(PROVIDERS, values.provider ?? "") || !values.model)) {
    throw new Error("Pass --provider anthropic|openai and --model <id>, or --uilens-only.");
  }
  const seeds = values.seeds.split(",").map(Number);
  const out = resolve(values.out);

  const board = {
    app: "demos/canvas-bench",
    viewport: VIEWPORT,
    nodesPerBoard: NODES,
    seeds,
    maxStepsPerBoard: MAX_STEPS,
    stopAfterMissesInARow: MAX_MISSES_IN_A_ROW,
    prompt: prompt("N"),
  };
  const previous = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
  if (previous && !isDeepStrictEqual(previous.board, board)) {
    throw new Error("The report in --out used other seeds or rules. Choose another --out.");
  }

  const cleanups = [];
  const runs = [];
  try {
    const start = async (promise) => {
      const resource = await promise;
      cleanups.push(() => resource.close());
      return resource;
    };
    const players = [];
    if (useVlm) {
      const settings = { model: values.model, effort: values.effort, maxTokens: Number(values["max-output-tokens"]) };
      players.push(vlmPlayer(values.provider, settings));
    }
    if (!useVlm || values["include-uilens"] !== "false") players.push(await start(lensPlayer(Number(values.threads))));
    const demo = await start(openDemo("canvas-bench"));
    const browser = await start(chromium.launch());

    // Warm-up, not recorded: the first screenshot and the first local inference are slower.
    const page = await browser.newPage({ viewport: VIEWPORT });
    await page.goto(demo.url);
    const png = await screenshot(page);
    for (const player of players) if (player.info.kind === "uilens") await player.locate(png, 1);
    await page.close();

    for (const player of players) {
      runs.push(await playAll({
        browser,
        url: demo.url,
        player,
        seeds,
        traceSeed: Number(values["trace-seed"]),
        traceDir: resolve(values["trace-dir"]),
      }));
    }
  } finally {
    await Promise.allSettled(cleanups.map((close) => close()));
  }

  const kept = (previous?.runs ?? []).filter((old) => !runs.some((run) => run.id === old.id));
  const report = {
    benchmark: "vlm-canvas",
    board,
    environment: { cpu: cpuLabel(), platform: process.platform, node: process.version },
    notes: [
      "The harness tells every player which number is next. A miss keeps the same target.",
      "wrongClicks counts every click that did not clear the target, including clicks on empty canvas.",
      "Latency covers screenshot, inference and click. Scoring and frame saving are off the clock.",
      "VLM latency includes the network. customEndpoint means the requests did not go straight to the provider's public API.",
      "The uilens lens was trained on other seeds of this same board app. The VLMs saw it for the first time.",
    ],
    runs: [...kept, ...runs],
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report.runs.map(({ boards, ...run }) => run), null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
