#!/usr/bin/env node
/**
 * Closed-loop benchmark on OpticFlow (demos/canvas-studio): vision LLMs vs uilens on unseen boards.
 *
 * Every step takes a fresh screenshot of the canvas, asks the player where the highlighted control
 * is, and clicks there. All players get the same frames and the same stop rules. Page state is read
 * only after a click, to score it. It never reaches a player.
 *
 * Run with --help for the options.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const USAGE = `Usage:
  node benchmarks/bench-vlm-studio.mjs --uilens-only
  ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-studio.mjs

uilens plays in every run. Runs are merged into --out by player, so providers can run one by one.

Options:
  --uilens-only              make no API calls
  --providers <list>         anthropic, openai or both (default: anthropic,openai)
  --anthropic-model <id>     default: claude-sonnet-5-6
  --openai-model <id>        default: gpt-6.2-sol
  --effort <level>           reasoning effort, or "default" to leave it unset (default: low)
  --max-output-tokens <n>    default: 1024
  --lens <dir>               default: runs/studio-lens
  --threads <n>              CPU threads for uilens (default: 4)
  --seeds <list>             default: 40000,40001,40002
  --url <url>                use a running demo instead of starting one
  --traces-dir <dir>         one JSON per player and seed (default: runs/vlm-studio-traces)
  --out <file>               default: runs/bench-vlm-studio.json
  --help

Environment:
  ANTHROPIC_API_KEY, OPENAI_API_KEY      needed for the chosen providers
  ANTHROPIC_BASE_URL, OPENAI_BASE_URL    optional endpoints. The report says whether one was used, never which.`;

const VIEWPORT = { width: 960, height: 640 };
const TARGETS = ["Node 1", "Node 2", "Node 3", "Node 4", "Node 5", "Node 6", "Auto-Verify", "Deploy Build"];
const FALLBACK_ROLES = ["card", "checkbox_toggle", "button"];
const WARMUP_SEED = 39999; // not a benchmark or training seed
const MAX_STEPS = 12;
const MAX_MISSES_IN_A_ROW = 3;
const REQUEST_TIMEOUT_MS = 60_000;

const PROMPT =
  "This is a 960×640 dark node-graph studio canvas (`OpticFlow`). Click the ONE highlighted active/ready target control " +
  "(lit with an amber border/ring: either the next READY pipeline node, the highlighted Auto-Verify toggle in the right inspector, " +
  "or the lit Deploy Build button in the top-right) to advance the workflow. " +
  'Reply with JSON only: {"x": <int>, "y": <int>}.';

const round = (value, digits = 1) => Number(value.toFixed(digits));
const sum = (values) => values.reduce((total, value) => total + value, 0);
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}
/** Repo-relative, or only the name for a path outside the repo, so reports hold no personal paths. */
function publicPath(path) {
  const inside = relative(ROOT, path).split(sep).join("/");
  return inside.startsWith("..") || resolve(inside) === inside ? basename(path) : inside;
}

// ------------------------------------------------------------------ players

const PROVIDERS = {
  anthropic: {
    keyName: "ANTHROPIC_API_KEY",
    baseName: "ANTHROPIC_BASE_URL",
    defaultBase: "https://api.anthropic.com",
    path: "/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: ({ model, effort, maxTokens }, image) => ({
      model,
      max_tokens: maxTokens,
      // Some current models cannot turn thinking off, so low effort is the fast setting.
      ...(effort !== "default" && { output_config: { effort } }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
            { type: "text", text: PROMPT },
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
    body: ({ model, effort, maxTokens }, image) => ({
      model,
      max_completion_tokens: maxTokens,
      ...(effort !== "default" && { reasoning_effort: effort }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${image}`, detail: "high" } },
            { type: "text", text: PROMPT },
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
  if (!key) throw new Error(`Set ${provider.keyName}, drop ${providerName} from --providers, or pass --uilens-only.`);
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
    async locate(png) {
      const response = await fetch(base + provider.path, {
        method: "POST",
        headers: { "content-type": "application/json", ...provider.headers(key) },
        body: JSON.stringify(provider.body(settings, png.toString("base64"))),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`${providerName} API returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
      const { text, inputTokens, outputTokens, stopReason } = provider.read(await response.json());
      return { point: parsePoint(text), inputTokens, outputTokens, details: { stopReason } };
    },
  };
}

async function lensPlayer(lensDir, threads) {
  if (!existsSync(join(lensDir, "lens.json"))) throw new Error(`No lens in ${lensDir}. Train one first or pass --lens.`);
  const engine = await UiLensEngine.load(lensDir, { threads });
  return {
    id: "uilens",
    info: {
      kind: "uilens",
      model: publicPath(lensDir),
      modelBytes: statSync(join(lensDir, "model.onnx")).size,
      threshold: engine.manifest.defaultThreshold,
      threads,
    },
    // Elements arrive sorted by score, so the first match is the most confident one.
    async locate(png) {
      const { elements } = await engine.observe(png);
      const active = elements.find((el) => el.states.includes("active_selected"));
      const pick = active ?? elements.find((el) => FALLBACK_ROLES.includes(el.role));
      return {
        point: pick ? { x: pick.center[0], y: pick.center[1] } : null,
        inputTokens: 0,
        outputTokens: 0,
        details: {
          fallback: !active,
          ...(pick && { role: pick.role, states: pick.states, confidence: round(pick.score, 4), bbox: pick.bbox.map((v) => round(v)) }),
        },
      };
    },
    close: () => engine.close(),
  };
}

// ------------------------------------------------------------------ game loop

const screenshot = (page) => page.locator("#studio").screenshot({ type: "png", scale: "css" });
const readState = (page) => page.evaluate(() => window.__STUDIO_STATE__());

async function openBoard(page, url, seed) {
  await page.goto(new URL(`?seed=${seed}`, url).href);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
}

async function playBoard({ page, url, player, seed }) {
  await openBoard(page, url, seed);
  let state = await readState(page);
  if (state.seed !== seed || state.step !== 0 || state.totalSteps !== TARGETS.length) {
    throw new Error(`The demo did not open a fresh ${TARGETS.length}-step board for seed ${seed}.`);
  }

  // The board clock stops while the harness scores a click.
  const started = performance.now();
  let paused = 0;
  const now = () => performance.now() - started - paused;
  const locateKey = player.info.kind === "vlm" ? "apiMs" : "observeMs";

  const steps = [];
  let missesInARow = 0;
  let cumTokens = 0;
  while (!state.done && steps.length < MAX_STEPS && missesInARow < MAX_MISSES_IN_A_ROW) {
    const tStart = now();
    const png = await screenshot(page);
    const tShot = now();
    const { point, inputTokens, outputTokens, details } = await player.locate(png);
    const tClick = now();
    if (point) await page.mouse.click(point.x, point.y);
    const tEnd = now();

    const scoring = performance.now();
    const after = await readState(page);
    paused += performance.now() - scoring;

    const hit = after.step === state.step + 1;
    cumTokens += inputTokens + outputTokens;
    steps.push({
      stepIndex: steps.length,
      boardStep: state.step,
      target: TARGETS[state.step],
      hit,
      validReply: point !== null,
      clickX: point && round(point.x),
      clickY: point && round(point.y),
      ...details,
      tStartMs: round(tStart),
      tClickMs: round(tClick),
      tEndMs: round(tEnd),
      stepMs: round(tEnd - tStart),
      screenshotMs: round(tShot - tStart),
      [locateKey]: round(tClick - tShot),
      inputTokens,
      outputTokens,
      cumTokens,
      wrongClicks: after.wrongClicks,
    });
    missesInARow = hit ? 0 : missesInARow + 1;
    state = after;
  }

  const total = (key) => sum(steps.map((step) => step[key]));
  return {
    result: {
      seed,
      completed: state.done,
      stepsCleared: state.step,
      wrongClicks: state.wrongClicks,
      invalidReplies: steps.filter((step) => !step.validReply).length,
      ...(player.info.kind === "uilens" && { fallbackSteps: steps.filter((step) => step.fallback).length }),
      attempts: steps.length,
      boardTotalMs: steps.at(-1).tEndMs,
      medianStepMs: median(steps.map((step) => step.stepMs)),
      [locateKey]: round(total(locateKey)),
      inputTokens: total("inputTokens"),
      outputTokens: total("outputTokens"),
      totalTokens: cumTokens,
    },
    steps,
  };
}

async function playAll({ browser, url, player, seeds, tracesDir }) {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  page.setDefaultTimeout(10_000);

  // Warm-up, not recorded: the first screenshot and the first local inference are slower.
  await openBoard(page, url, WARMUP_SEED);
  const png = await screenshot(page);
  if (player.info.kind === "uilens") await player.locate(png);

  const boards = [];
  const allSteps = [];
  for (const seed of seeds) {
    const { result, steps } = await playBoard({ page, url, player, seed });
    const tracePath = join(tracesDir, `${player.id}-seed-${seed}.json`);
    const trace = { player: player.id, ...player.info, viewport: VIEWPORT, totalSteps: TARGETS.length, ...result, steps };
    writeFileSync(tracePath, JSON.stringify(trace, null, 2) + "\n");
    boards.push({ ...result, trace: publicPath(tracePath) });
    allSteps.push(...steps);
    console.error(
      `${player.id} seed ${seed}: ${result.stepsCleared}/${TARGETS.length} steps, ${result.wrongClicks} wrong, ` +
        `${result.boardTotalMs} ms, ${result.totalTokens} tokens${result.fallbackSteps ? `, ${result.fallbackSteps} fallback` : ""}`,
    );
  }
  await page.close();

  const total = (key) => sum(boards.map((board) => board[key]));
  return {
    id: player.id,
    ...player.info,
    summary: {
      boardsCompleted: `${boards.filter((board) => board.completed).length} / ${boards.length}`,
      stepsCleared: `${total("stepsCleared")} / ${boards.length * TARGETS.length}`,
      wrongClicks: total("wrongClicks"),
      invalidReplies: total("invalidReplies"),
      ...(player.info.kind === "uilens" && { fallbackSteps: total("fallbackSteps") }),
      attempts: total("attempts"),
      medianBoardMs: median(boards.map((board) => board.boardTotalMs)),
      medianStepMs: median(allSteps.map((step) => step.stepMs)),
      inputTokens: total("inputTokens"),
      outputTokens: total("outputTokens"),
      totalTokens: total("totalTokens"),
    },
    boards,
  };
}

// ------------------------------------------------------------------ main

const list = (value) => [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];

function positiveInt(name, value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`--${name} must be a positive integer, got ${value}`);
  return number;
}

async function main() {
  const { values } = parseArgs({
    options: {
      "uilens-only": { type: "boolean", default: false },
      providers: { type: "string", default: "anthropic,openai" },
      "anthropic-model": { type: "string", default: "claude-sonnet-5-6" },
      "openai-model": { type: "string", default: "gpt-6.2-sol" },
      effort: { type: "string", default: "low" },
      "max-output-tokens": { type: "string", default: "1024" },
      lens: { type: "string", default: join(ROOT, "runs/studio-lens") },
      threads: { type: "string", default: "4" },
      seeds: { type: "string", default: "40000,40001,40002" },
      url: { type: "string" },
      "traces-dir": { type: "string", default: join(ROOT, "runs/vlm-studio-traces") },
      out: { type: "string", default: join(ROOT, "runs/bench-vlm-studio.json") },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(USAGE);

  const seeds = list(values.seeds).map(Number);
  if (!seeds.length || seeds.some((seed) => !Number.isInteger(seed) || seed < 0)) throw new Error(`Bad --seeds: ${values.seeds}`);
  const threads = positiveInt("threads", values.threads);
  const maxTokens = positiveInt("max-output-tokens", values["max-output-tokens"]);
  const providers = values["uilens-only"] ? [] : list(values.providers);
  if (!values["uilens-only"] && !providers.length) throw new Error("--providers is empty. Use --uilens-only to skip the VLMs.");
  const unknown = providers.filter((name) => !Object.hasOwn(PROVIDERS, name));
  if (unknown.length) throw new Error(`Unknown provider: ${unknown.join(", ")}. Use anthropic or openai.`);

  const board = {
    app: "demos/canvas-studio",
    viewport: VIEWPORT,
    stepsPerBoard: TARGETS.length,
    seeds,
    maxAttemptsPerBoard: MAX_STEPS,
    stopAfterMissesInARow: MAX_MISSES_IN_A_ROW,
    prompt: PROMPT,
  };
  const out = resolve(values.out);
  const previous = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
  if (previous && !isDeepStrictEqual(previous.board, board)) {
    throw new Error("The report in --out used other seeds or rules. Choose another --out.");
  }
  const tracesDir = resolve(values["traces-dir"]);

  const runs = [];
  const buildReport = () => ({
    benchmark: "vlm-studio",
    board,
    environment: { cpu: cpuLabel(), platform: process.platform, node: process.version },
    notes: [
      "Every player sees only the canvas PNG. The VLMs also get the prompt above. uilens clicks the element it detects as active_selected.",
      "fallbackSteps counts uilens steps with no active_selected element, where it clicked its most confident card, toggle or button, or nothing.",
      "wrongClicks comes from the page: every click that did not advance the board.",
      "Latency covers screenshot, inference and click. Scoring is off the clock.",
      "VLM latency includes the network. customEndpoint means the requests did not go straight to the provider's public API.",
      "The uilens lens was trained on other seeds of this same app. The VLMs saw it for the first time.",
    ],
    runs: [...(previous?.runs ?? []).filter((old) => !runs.some((run) => run.id === old.id)), ...runs],
  });

  const cleanups = [];
  try {
    const start = async (promise) => {
      const resource = await promise;
      cleanups.push(() => resource.close());
      return resource;
    };
    // Built first, so a missing key or lens fails before any paid request.
    const vlms = providers.map((name) => vlmPlayer(name, { model: values[`${name}-model`], effort: values.effort, maxTokens }));
    const players = [await start(lensPlayer(resolve(values.lens), threads)), ...vlms];
    const demo = await start(openDemo("canvas-studio", values.url));
    const browser = await start(chromium.launch());

    mkdirSync(tracesDir, { recursive: true });
    mkdirSync(dirname(out), { recursive: true });
    for (const player of players) {
      runs.push(await playAll({ browser, url: demo.url, player, seeds, tracesDir }));
      writeFileSync(out, JSON.stringify(buildReport(), null, 2) + "\n"); // a later API error keeps finished players
    }
  } finally {
    await Promise.allSettled(cleanups.reverse().map((close) => close()));
  }
  console.log(JSON.stringify(runs.map(({ boards, ...run }) => run), null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
