#!/usr/bin/env node
/**
 * Closed-loop benchmark on Wayfare (demos/map-booking, 390×844): vision LLMs vs uilens
 * on unseen boards, plus what an accessibility/DOM tree tool finds on the same boards.
 *
 * Every step takes a fresh screenshot of the canvas, asks the player where the highlighted control
 * is, and taps there. All vision players get the same frames and the same stop rules. Page state is
 * read only after a tap, to score it. It never reaches a player.
 *
 * Run with --help for the options.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { startMapBookingServer } from "../demos/map-booking/server.mjs";
import { UiLensEngine } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const USAGE = `Usage:
  node benchmarks/bench-vlm-map-booking.mjs --uilens-only
  ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-map-booking.mjs

Players are merged into --out by id, so backends can run one by one.

Options:
  --backends <list>          any of a11y, uilens, claude, openai (default: all four)
  --uilens-only              same as --backends a11y,uilens: make no API calls
  --a11y-only                same as --backends a11y: no API calls and no lens needed
  --providers <list>         anthropic, openai or both, next to a11y and uilens
  --anthropic-model <id>     default: claude-opus-5-6
  --openai-model <id>        default: gpt-6.3-astra
  --effort <level>           reasoning effort, or "default" to leave it unset (default: low)
  --max-output-tokens <n>    default: 1024
  --model-dir <dir>          uilens model (default: runs/map-booking-lens). --lens also works
  --threads <n>              CPU threads for uilens (default: 4)
  --seeds <list>             default: 50000,50001,50002
  --url <url>                use a running demo instead of starting one
  --traces-dir <dir>         one JSON per player and seed (default: runs/vlm-map-booking-traces)
  --out <file>               default: runs/bench-vlm-map-booking.json
  --help

Environment:
  ANTHROPIC_API_KEY, OPENAI_API_KEY      needed for the claude and openai backends
  ANTHROPIC_BASE_URL, OPENAI_BASE_URL    optional endpoints. The report says whether one was used, never which.`;

const VIEWPORT = { width: 390, height: 844 };
const BACKENDS = ["a11y", "uilens", "claude", "openai"];
const TARGETS = ["Pickup pin", "Dropoff pin", "Stop pin", "Ride tier card", "Preference or tip chip", "Priority Pickup", "Confirm Ride"];
const TOTAL_STEPS = TARGETS.length;
const FALLBACK_ROLES = ["badge_chip", "card", "checkbox_toggle", "button"];
const WARMUP_SEED = 49999; // in no train (0..359), val (40000..40044) or test (50000..50044) split
const MAX_STEPS = 12;
const MAX_MISSES_IN_A_ROW = 3;
const REQUEST_TIMEOUT_MS = 60_000;
const DOM_CONTROLS = "button,a,input,select,textarea,[role],[tabindex]";

// Confirm Ride has no ring and no TAP badge in the app: it turns solid amber. The prompt has to say so.
const PROMPT =
  "This is a 390×844 screenshot of `Wayfare`, a dark-mode ride-booking app drawn on one canvas. " +
  "The top half is a vector map of San Francisco with 3 labelled pins (pickup, dropoff and a stop). " +
  "The bottom sheet has 3 ride tier cards (WayfareX, Comfort, Black), 3 preference or tip chips, " +
  "a Priority Pickup toggle row and a Confirm Ride button. " +
  "Exactly ONE control is the active target. It has a glowing amber border and a small amber `TAP` pill badge on its top edge. " +
  "The Confirm Ride button is the exception: when it is the active target, the whole button is solid amber, with no badge. " +
  "Find the active target and give the center of that control, not of its badge. " +
  'Respond ONLY with raw JSON: {"x": <integer 0..389>, "y": <integer 0..843>}.';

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
    backend: "claude",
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
    backend: "openai",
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
  if (!key) throw new Error(`Set ${provider.keyName}, or drop ${provider.backend} from --backends.`);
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
  if (!existsSync(join(lensDir, "lens.json"))) throw new Error(`No lens in ${lensDir}. Train one first or pass --model-dir.`);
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
          // Everything the lens saw in this frame, so a replay can draw the real detections.
          elements: elements.map((el) => ({
            role: el.role,
            states: el.states,
            bbox: el.bbox.map((v) => round(v)),
            center: el.center.map((v) => round(v)),
            score: round(el.score, 4),
          })),
        },
      };
    },
    close: () => engine.close(),
  };
}

// ------------------------------------------------------------------ game loop

const screenshot = (page) => page.locator("canvas").screenshot({ type: "png", scale: "css" });
const readState = (page) => page.evaluate(() => window.__MAP_BOOKING_STATE__());

async function openBoard(page, url, seed) {
  await page.goto(new URL(`?seed=${seed}`, url).href);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
}

async function openFreshBoard(page, url, seed) {
  await openBoard(page, url, seed);
  const state = await readState(page);
  if (state.seed !== seed || state.step !== 0 || state.totalSteps !== TOTAL_STEPS) {
    throw new Error(`The demo did not open a fresh ${TOTAL_STEPS}-step board for seed ${seed}.`);
  }
  return state;
}

async function newPage(browser) {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  page.setDefaultTimeout(10_000);
  return page;
}

function writeTrace(tracesDir, id, seed, trace) {
  const path = join(tracesDir, `${id}-seed-${seed}.json`);
  writeFileSync(path, JSON.stringify(trace, null, 2) + "\n");
  return publicPath(path);
}

async function playBoard({ page, url, player, seed }) {
  let state = await openFreshBoard(page, url, seed);

  // The board clock stops while the harness scores a tap.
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
      targetLabel: state.activeTargetLabel,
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
  const page = await newPage(browser);

  // Warm-up, not recorded: the first screenshot and the first local inference are slower.
  await openBoard(page, url, WARMUP_SEED);
  const png = await screenshot(page);
  if (player.info.kind === "uilens") await player.locate(png);

  const boards = [];
  const allSteps = [];
  for (const seed of seeds) {
    const { result, steps } = await playBoard({ page, url, player, seed });
    const trace = { player: player.id, ...player.info, viewport: VIEWPORT, totalSteps: TOTAL_STEPS, ...result, steps };
    boards.push({ ...result, trace: writeTrace(tracesDir, player.id, seed, trace) });
    allSteps.push(...steps);
    console.error(
      `${player.id} seed ${seed}: ${result.stepsCleared}/${TOTAL_STEPS} steps, ${result.wrongClicks} wrong, ` +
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
      stepsCleared: `${total("stepsCleared")} / ${boards.length * TOTAL_STEPS}`,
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

// ------------------------------------------------------------------ accessibility tree baseline

/**
 * What a tool that drives the page through its accessibility or DOM tree has to work with.
 * Such a tool can only act on a node it finds. An empty tree and no DOM controls means no first
 * move, so the board stays where it opened. Everything recorded here is measured, and the run
 * fails if either tree ever holds something, because then "stuck" would need a real player.
 */
async function measureA11yTree({ browser, url, seeds, tracesDir }) {
  const id = "a11y-tree";
  const info = {
    kind: "a11y-tree",
    method: "page.locator('body').ariaSnapshot({ mode: 'ai' }) + document.querySelectorAll(domSelector).length",
    domSelector: DOM_CONTROLS,
  };
  const page = await newPage(browser);
  await openBoard(page, url, WARMUP_SEED);
  await page.locator("body").ariaSnapshot({ mode: "ai" });

  const boards = [];
  for (const seed of seeds) {
    await openFreshBoard(page, url, seed);
    const started = performance.now();
    const ariaSnapshot = await page.locator("body").ariaSnapshot({ mode: "ai" });
    const domControls = await page.evaluate((selector) => document.querySelectorAll(selector).length, DOM_CONTROLS);
    const inspectMs = round(performance.now() - started);

    const ariaNodes = ariaSnapshot.split("\n").filter((line) => line.trim()).length;
    if (ariaNodes || domControls) {
      throw new Error(`seed ${seed}: found ${ariaNodes} ARIA nodes and ${domControls} DOM controls, so the a11y-tree baseline is not stuck.`);
    }
    const state = await readState(page);
    const result = {
      seed,
      completed: state.done,
      stepsCleared: state.step,
      wrongClicks: state.wrongClicks,
      attempts: 0,
      ariaNodes,
      domControls,
      controlsFound: ariaNodes + domControls,
      stuck: !state.done,
      verdict: `${ariaNodes + domControls} controls found — STUCK`,
      inspectMs,
    };
    const trace = { player: id, ...info, viewport: VIEWPORT, totalSteps: TOTAL_STEPS, ...result, ariaSnapshot, steps: [] };
    boards.push({ ...result, trace: writeTrace(tracesDir, id, seed, trace) });
    console.error(`${id} seed ${seed}: ${result.verdict}, ${result.stepsCleared}/${TOTAL_STEPS} steps`);
  }
  await page.close();

  const total = (key) => sum(boards.map((board) => board[key]));
  return {
    id,
    ...info,
    summary: {
      boardsCompleted: `${boards.filter((board) => board.completed).length} / ${boards.length}`,
      stepsCleared: `${total("stepsCleared")} / ${boards.length * TOTAL_STEPS}`,
      wrongClicks: total("wrongClicks"),
      attempts: total("attempts"),
      ariaNodes: total("ariaNodes"),
      domControls: total("domControls"),
      controlsFound: total("controlsFound"),
      boardsStuck: `${boards.filter((board) => board.stuck).length} / ${boards.length}`,
      verdict: `${total("controlsFound")} controls found — STUCK`,
      medianInspectMs: median(boards.map((board) => board.inspectMs)),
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

/** --backends, or one of the flags that stand for a fixed set. */
function chooseBackends(values) {
  const flags = ["backends", "uilens-only", "a11y-only", "providers"].filter((name) => values[name]);
  if (flags.length > 1) throw new Error(`Use only one of ${flags.map((name) => `--${name}`).join(", ")}.`);
  if (values["a11y-only"]) return ["a11y"];
  if (values["uilens-only"]) return ["a11y", "uilens"];
  if (values.providers !== undefined) {
    const providers = list(values.providers);
    const unknown = providers.filter((name) => !Object.hasOwn(PROVIDERS, name));
    if (unknown.length || !providers.length) throw new Error(`Bad --providers: ${values.providers}. Use anthropic, openai or both.`);
    return ["a11y", "uilens", ...providers.map((name) => PROVIDERS[name].backend)];
  }
  const backends = values.backends === undefined ? BACKENDS : list(values.backends);
  const unknown = backends.filter((name) => !BACKENDS.includes(name));
  if (unknown.length || !backends.length) throw new Error(`Bad --backends: ${values.backends}. Use any of ${BACKENDS.join(", ")}.`);
  return backends;
}

async function main() {
  const { values } = parseArgs({
    options: {
      backends: { type: "string" },
      "uilens-only": { type: "boolean", default: false },
      "a11y-only": { type: "boolean", default: false },
      providers: { type: "string" },
      "anthropic-model": { type: "string", default: "claude-opus-5-6" },
      "openai-model": { type: "string", default: "gpt-6.3-astra" },
      effort: { type: "string", default: "low" },
      "max-output-tokens": { type: "string", default: "1024" },
      "model-dir": { type: "string" },
      lens: { type: "string" },
      threads: { type: "string", default: "4" },
      seeds: { type: "string", default: "50000,50001,50002" },
      url: { type: "string" },
      "traces-dir": { type: "string", default: join(ROOT, "runs/vlm-map-booking-traces") },
      out: { type: "string", default: join(ROOT, "runs/bench-vlm-map-booking.json") },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(USAGE);

  const seeds = list(values.seeds).map(Number);
  if (!seeds.length || seeds.some((seed) => !Number.isInteger(seed) || seed < 0)) throw new Error(`Bad --seeds: ${values.seeds}`);
  const threads = positiveInt("threads", values.threads);
  const maxTokens = positiveInt("max-output-tokens", values["max-output-tokens"]);
  const backends = chooseBackends(values);
  const providers = Object.keys(PROVIDERS).filter((name) => backends.includes(PROVIDERS[name].backend));
  const lensDir = resolve(values["model-dir"] ?? values.lens ?? join(ROOT, "runs/map-booking-lens"));

  const board = {
    app: "demos/map-booking",
    viewport: VIEWPORT,
    stepsPerBoard: TOTAL_STEPS,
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

  const players = { ...previous?.players };
  const saveReport = () => {
    const report = {
      benchmark: "vlm-map-booking",
      board,
      environment: { cpu: cpuLabel(), platform: process.platform, node: process.version },
      notes: [
        "Every vision player sees only the canvas PNG. The VLMs also get the prompt above. uilens taps the element it detects as active_selected.",
        "fallbackSteps counts uilens steps with no active_selected element, where it tapped its most confident chip, card, toggle or button, or nothing.",
        "wrongClicks comes from the page: every tap that did not advance the board. Taps are sent as mouse clicks, because the app listens for click.",
        "Latency covers screenshot, inference and tap. Scoring is off the clock.",
        "VLM latency includes the network. customEndpoint means the requests did not go straight to the provider's public API.",
        "The uilens lens was trained on other seeds of this same app. The VLMs saw it for the first time.",
        "a11y-tree reads the accessibility snapshot and counts DOM controls on each fresh board. It makes no taps, because there is nothing to target.",
      ],
      summary: Object.fromEntries(Object.values(players).map(({ id, summary }) => [id, summary])),
      players,
    };
    writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  };

  const finished = [];
  const cleanups = [];
  try {
    const start = async (promise) => {
      const resource = await promise;
      cleanups.push(() => resource.close());
      return resource;
    };
    // Built first, so a missing key or lens fails before any paid request.
    const vlms = providers.map((name) => vlmPlayer(name, { model: values[`${name}-model`], effort: values.effort, maxTokens }));
    const vision = [...(backends.includes("uilens") ? [await start(lensPlayer(lensDir, threads))] : []), ...vlms];
    const url = values.url ?? (await start(startMapBookingServer({ port: 0 }))).url;
    const browser = await start(chromium.launch());

    mkdirSync(tracesDir, { recursive: true });
    mkdirSync(dirname(out), { recursive: true });
    const finish = (player) => {
      players[player.id] = player;
      finished.push(player);
      saveReport(); // after every player, so a later API error keeps the finished ones
    };
    if (backends.includes("a11y")) finish(await measureA11yTree({ browser, url, seeds, tracesDir }));
    for (const player of vision) finish(await playAll({ browser, url, player, seeds, tracesDir }));
  } finally {
    await Promise.allSettled(cleanups.reverse().map((close) => close()));
  }
  console.log(JSON.stringify(finished.map(({ boards, ...player }) => player), null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
