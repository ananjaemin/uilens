#!/usr/bin/env node
/**
 * Closed-loop benchmark on Wayfare Clean (demos/map-booking with ?mode=clean, 390×844): nothing on
 * the screen says which control is next, so a player has to know what each control is.
 *
 * Five backends on the same unseen boards: a color filter, the accessibility/DOM tree, uilens and
 * two vision LLMs. Every step takes a fresh screenshot of the canvas, gives the player the next task
 * (a role name for uilens, one sentence for the VLMs, nothing for the color filter) and taps where it
 * points. A player that refuses to pick ends its board: no tap is ever a guess made by this harness.
 * Page state is read only to open a board and, after a tap, to score it. It never reaches a player.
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
import { UiLensEngine, selectTarget } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");
const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");

const USAGE = `Usage:
  node benchmarks/bench-vlm-map-booking-clean.mjs --uilens-only
  ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-map-booking-clean.mjs

Players are merged into --out by id, so backends can run one by one.

Options:
  --backends <list>          any of color, a11y, uilens, claude, openai (default: all five)
  --uilens-only              same as --backends color,a11y,uilens: make no API calls
  --a11y-only                same as --backends a11y: no API calls and no lens needed
  --providers <list>         anthropic, openai or both, next to color, a11y and uilens
  --anthropic-model <id>     default: claude-opus-5-6
  --openai-model <id>        default: gpt-6.3-astra
  --effort <level>           reasoning effort, or "default" to leave it unset (default: low)
  --max-output-tokens <n>    default: 1024
  --timeout-ms <n>           per-request VLM timeout in ms (default: 60000)
  --model-dir <dir>          uilens model (default: runs/map-booking-clean-lens). --lens also works
  --threads <n>              CPU threads for uilens (default: 4)
  --seeds <list>             default: 50000,50001,50002
  --guided-data <dir>        guided dataset for the color filter's control check (default: data/map-booking)
  --url <url>                use a running demo instead of starting one
  --traces-dir <dir>         one JSON per player and seed (default: runs/vlm-map-booking-clean-traces)
  --out <file>               default: runs/bench-vlm-map-booking-clean.json
  --help

Environment:
  ANTHROPIC_API_KEY, OPENAI_API_KEY      needed for the claude and openai backends
  ANTHROPIC_BASE_URL, OPENAI_BASE_URL    optional endpoints. The report says whether one was used, never which.`;

const VIEWPORT = { width: 390, height: 844 };
const BACKENDS = ["color", "a11y", "uilens", "claude", "openai"];
/** The fixed order in clean mode. uilens gets `role`, the VLMs get `ask`, and both get nothing else about the step. */
const TASKS = [
  { role: "pin_pickup", target: "Pickup pin", ask: "Tap the pickup map pin on the San Francisco map (the pill with the small circle ○ icon on the left)." },
  { role: "pin_dropoff", target: "Dropoff pin", ask: "Tap the dropoff map pin on the San Francisco map (the pill with the small square □ icon on the left)." },
  { role: "pin_stop", target: "Stop pin", ask: "Tap the waypoint/stop map pin on the San Francisco map (the pill with the + icon on the left)." },
  { role: "tier_black", target: "Black ride tier", ask: "Tap the 'Black' ride tier card in the bottom sheet (SUV silhouette, column order is randomized)." },
  { role: "chip_quiet", target: "Quiet Ride chip", ask: "Tap the 'Quiet Ride' preference chip in the bottom sheet (moon icon, order is randomized)." },
  { role: "toggle_priority", target: "Priority Pickup", ask: "Tap the 'Priority Pickup' toggle row in the bottom sheet." },
  { role: "btn_confirm", target: "Confirm Ride", ask: "Tap the 'Confirm Ride' primary button at the bottom of the sheet." },
];
const TOTAL_STEPS = TASKS.length;
const AMBER = { hex: "#F59E0B", rgb: [245, 158, 11], tolerance: 30 }; // Euclidean RGB distance, inclusive
const WARMUP_SEED = 49999; // in no train (0..359), val (40000..40044) or test (50000..50044) split
const MAX_STEPS = 12;
const MAX_MISSES_IN_A_ROW = 3;
const REQUEST_TIMEOUT_MS = 60_000;
const DOM_CONTROLS = "button,a,input,select,textarea,[role],[tabindex]";

const promptFor = (ask) =>
  "This is a 390×844 screenshot of `Wayfare`, a dark-mode ride-booking app drawn on one canvas. " +
  "The top half is a vector map of San Francisco with 3 labelled pins (pickup, dropoff and a stop). " +
  "The bottom sheet has 3 ride tier cards, 3 preference chips, a Priority Pickup toggle row and a Confirm Ride button. " +
  `Your task: ${ask} ` +
  "Give the center of that control. " +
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
    body: ({ model, effort, maxTokens }, image, prompt) => ({
      model,
      max_tokens: maxTokens,
      // Some current models cannot turn thinking off, so low effort is the fast setting.
      ...(effort !== "default" && { output_config: { effort } }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
            { type: "text", text: prompt },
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
    body: ({ model, effort, maxTokens }, image, prompt) => ({
      model,
      max_completion_tokens: maxTokens,
      ...(effort !== "default" && { reasoning_effort: effort }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${image}`, detail: "high" } },
            { type: "text", text: prompt },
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
    async locate(png, task) {
      const response = await fetch(base + provider.path, {
        method: "POST",
        headers: { "content-type": "application/json", ...provider.headers(key) },
        body: JSON.stringify(provider.body(settings, png.toString("base64"), promptFor(task.ask))),
        signal: AbortSignal.timeout(settings.timeoutMs ?? REQUEST_TIMEOUT_MS),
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
  const unknown = TASKS.filter(({ role }) => !engine.manifest.roles.includes(role)).map(({ role }) => role);
  if (unknown.length) {
    await engine.close();
    throw new Error(`The lens in ${publicPath(lensDir)} does not know ${unknown.join(", ")}. Train it on --mode clean data.`);
  }
  return {
    id: "uilens",
    info: {
      kind: "uilens",
      model: publicPath(lensDir),
      modelBytes: statSync(join(lensDir, "model.onnx")).size,
      threshold: engine.manifest.defaultThreshold,
      threads,
    },
    // selectTarget returns the one confident element with this role, or a reason and no element.
    async locate(png, { role }) {
      const obs = await engine.observe(png, { requiredRoles: [role], uniqueRoles: [role] });
      const { element, confident, reason } = selectTarget(obs, { role });
      return {
        point: confident ? { x: element.center[0], y: element.center[1] } : null,
        refusal: reason,
        inputTokens: 0,
        outputTokens: 0,
        details: {
          fallback: !confident,
          needsFallback: obs.needsFallback,
          fallbackReasons: obs.fallbackReasons,
          ...(confident && { role: element.role, states: element.states, confidence: round(element.score, 4), bbox: element.bbox.map((v) => round(v)) }),
          // Everything the lens saw in this frame, so a replay can draw the real detections.
          elements: obs.elements.map((el) => ({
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

/** How many pixels are close to the highlight amber, and their centroid. */
async function findAmber(image) {
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const [r, g, b] = AMBER.rgb;
  let [count, sumX, sumY] = [0, 0, 0];
  for (let i = 0; i < data.length; i += info.channels) {
    if ((data[i] - r) ** 2 + (data[i + 1] - g) ** 2 + (data[i + 2] - b) ** 2 > AMBER.tolerance ** 2) continue;
    const pixel = i / info.channels;
    count += 1;
    sumX += pixel % info.width;
    sumY += Math.floor(pixel / info.width);
  }
  return { count, point: count ? { x: sumX / count, y: sumY / count } : null };
}

/** Taps the middle of whatever is amber. It has no use for the task, so it ignores it. */
const colorPlayer = () => ({
  id: "color",
  info: { kind: "color", method: "centroid of all pixels near the highlight color", color: AMBER.hex, rgbTolerance: AMBER.tolerance },
  async locate(png) {
    const { count, point } = await findAmber(png);
    return { point, refusal: point ? null : "no_amber_pixels", inputTokens: 0, outputTokens: 0, details: { amberPixelsFound: count } };
  },
});

/**
 * The same filter on the guided test frames, where the next control is amber. This shows the filter
 * works, so its clean score is about the missing highlight. Null when the dataset is not there.
 */
async function checkGuidedFrames(dataDir) {
  const file = join(dataDir, "dataset.jsonl");
  if (!existsSync(file)) return null;
  const records = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter(({ split }) => split === "test");
  let [frames, hits] = [0, 0];
  for (const { image, elements } of records) {
    const active = elements.find(({ states }) => states.includes("active_selected"));
    if (!active) continue; // the booked ride at the end has no next control
    const { point } = await findAmber(join(dataDir, image));
    const [x1, y1, x2, y2] = active.bbox;
    frames += 1;
    if (point && point.x >= x1 && point.x < x2 && point.y >= y1 && point.y < y2) hits += 1;
  }
  return { dataset: publicPath(dataDir), split: "test", frames, hits, framesWithoutTarget: records.length - frames };
}

// ------------------------------------------------------------------ game loop

const screenshot = (page) => page.locator("canvas").screenshot({ type: "png", scale: "css" });
const readState = (page) => page.evaluate(() => window.__MAP_BOOKING_STATE__());

async function openBoard(page, url, seed) {
  await page.goto(new URL(`?seed=${seed}&mode=clean`, url).href);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
}

async function openFreshBoard(page, url, seed) {
  await openBoard(page, url, seed);
  const state = await readState(page);
  if (state.seed !== seed || state.step !== 0 || state.mode !== "clean") {
    throw new Error(`The demo did not open a fresh clean board for seed ${seed}.`);
  }
  if (!isDeepStrictEqual(state.taskSequence, TASKS.map(({ role }) => role))) {
    throw new Error(`seed ${seed}: the demo asks for ${state.taskSequence}, which is not the order in TASKS.`);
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
  const { kind } = player.info;
  const locateKey = { vlm: "apiMs", uilens: "observeMs", color: "scanMs" }[kind];

  const steps = [];
  let missesInARow = 0;
  let cumTokens = 0;
  let refused = null; // the same frame would get the same refusal, so one ends the board
  while (!state.done && !refused && steps.length < MAX_STEPS && missesInARow < MAX_MISSES_IN_A_ROW) {
    const task = TASKS[state.step];
    const tStart = now();
    const png = await screenshot(page);
    const tShot = now();
    const { point, refusal = null, inputTokens, outputTokens, details } = await player.locate(png, task);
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
      target: task.target,
      targetRole: task.role,
      targetLabel: state.activeTargetLabel,
      hit,
      ...(kind === "vlm" ? { validReply: point !== null } : { refusal }),
      x: point && round(point.x),
      y: point && round(point.y),
      clickX: point && round(point.x), // the names the other traces and their renderers use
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
    refused = refusal;
    state = after;
  }

  const total = (key) => sum(steps.map((step) => step[key]));
  return {
    result: {
      seed,
      completed: state.done,
      stepsCleared: state.step,
      endReason: state.done ? "completed" : (refused ?? (missesInARow >= MAX_MISSES_IN_A_ROW ? "misses_in_a_row" : "max_attempts")),
      wrongClicks: state.wrongClicks,
      invalidReplies: steps.filter((step) => step.validReply === false).length,
      ...(kind === "uilens" && { fallbackSteps: steps.filter((step) => step.fallback).length }),
      ...(kind === "color" && {
        amberPixelsFound: total("amberPixelsFound"),
        stuck: refused !== null,
        verdict: refused ? "0 amber pixels found — STUCK" : `${total("amberPixelsFound")} amber pixels found`,
      }),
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
  if (player.info.kind !== "vlm") await player.locate(png, TASKS[0]);

  const boards = [];
  const allSteps = [];
  for (const seed of seeds) {
    const { result, steps } = await playBoard({ page, url, player, seed });
    const trace = { player: player.id, ...player.info, viewport: VIEWPORT, totalSteps: TOTAL_STEPS, ...result, steps };
    boards.push({ ...result, trace: writeTrace(tracesDir, player.id, seed, trace) });
    allSteps.push(...steps);
    console.error(
      `${player.id} seed ${seed}: ${result.stepsCleared}/${TOTAL_STEPS} steps, ${result.wrongClicks} wrong, ` +
        `${result.boardTotalMs} ms, ${result.totalTokens} tokens${result.completed ? "" : `, ended by ${result.endReason}`}`,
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
      ...(player.info.kind === "color" && {
        amberPixelsFound: total("amberPixelsFound"),
        boardsStuck: `${boards.filter((board) => board.stuck).length} / ${boards.length}`,
      }),
      attempts: total("attempts"),
      medianBoardMs: median(boards.map((board) => board.boardTotalMs)),
      // Null when no board was completed.
      medianCompletedBoardMs: median(boards.filter((board) => board.completed).map((board) => board.boardTotalMs)),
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
  if (values["uilens-only"]) return ["color", "a11y", "uilens"];
  if (values.providers !== undefined) {
    const providers = list(values.providers);
    const unknown = providers.filter((name) => !Object.hasOwn(PROVIDERS, name));
    if (unknown.length || !providers.length) throw new Error(`Bad --providers: ${values.providers}. Use anthropic, openai or both.`);
    return ["color", "a11y", "uilens", ...providers.map((name) => PROVIDERS[name].backend)];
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
      "timeout-ms": { type: "string", default: String(REQUEST_TIMEOUT_MS) },
      "model-dir": { type: "string" },
      lens: { type: "string" },
      threads: { type: "string", default: "4" },
      seeds: { type: "string", default: "50000,50001,50002" },
      "guided-data": { type: "string", default: join(ROOT, "data/map-booking") },
      url: { type: "string" },
      "traces-dir": { type: "string", default: join(ROOT, "runs/vlm-map-booking-clean-traces") },
      out: { type: "string", default: join(ROOT, "runs/bench-vlm-map-booking-clean.json") },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(USAGE);

  const seeds = list(values.seeds).map(Number);
  if (!seeds.length || seeds.some((seed) => !Number.isInteger(seed) || seed < 0)) throw new Error(`Bad --seeds: ${values.seeds}`);
  const threads = positiveInt("threads", values.threads);
  const maxTokens = positiveInt("max-output-tokens", values["max-output-tokens"]);
  const timeoutMs = positiveInt("timeout-ms", values["timeout-ms"]);
  const backends = chooseBackends(values);
  const providers = Object.keys(PROVIDERS).filter((name) => backends.includes(PROVIDERS[name].backend));
  const lensDir = resolve(values["model-dir"] ?? values.lens ?? join(ROOT, "runs/map-booking-clean-lens"));

  const board = {
    app: "demos/map-booking",
    mode: "clean",
    viewport: VIEWPORT,
    stepsPerBoard: TOTAL_STEPS,
    seeds,
    maxAttemptsPerBoard: MAX_STEPS,
    stopAfterMissesInARow: MAX_MISSES_IN_A_ROW,
    stopOnRefusal: true,
    tasks: TASKS,
    prompt: promptFor("<ask>"),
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
      benchmark: "vlm-map-booking-clean",
      board,
      environment: { cpu: cpuLabel(), platform: process.platform, node: process.version },
      notes: [
        "Nothing on a clean board marks the next control. Each player gets the same canvas PNG. uilens also gets the role of the next task, and the VLMs get the prompt above with that task's ask. The color filter gets nothing else.",
        "The harness moves to the next task only when the page says the tap was right. After a wrong tap the same task is asked again.",
        "uilens taps only the element that selectTarget returns. fallbackSteps counts steps where it refused, which ends the board with no tap. endReason holds the reason.",
        "The color filter also ends its board when it finds no amber pixel. guidedStaticControlHit runs the same filter on stored guided test frames, one tap per frame and no live board: a hit is a centroid inside the highlighted control.",
        "wrongClicks comes from the page: every tap that did not advance the board. Taps are sent as mouse clicks, because the app listens for click.",
        "Latency covers screenshot, inference and tap. Scoring is off the clock. medianBoardMs includes boards that ended early, so read it with boardsCompleted. medianCompletedBoardMs covers completed boards only and is null when there are none.",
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
    const vlms = providers.map((name) => vlmPlayer(name, { model: values[`${name}-model`], effort: values.effort, maxTokens, timeoutMs }));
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
    if (backends.includes("color")) {
      const player = await playAll({ browser, url, player: colorPlayer(), seeds, tracesDir });
      const guided = await checkGuidedFrames(resolve(values["guided-data"]));
      if (!guided) console.error("color: no guided dataset, so its control check was skipped");
      player.summary.guidedStaticControlHit = guided && `${guided.hits} / ${guided.frames}`;
      player.summary.cleanLiveCleared = player.summary.stepsCleared;
      finish({ ...player, guidedStaticControl: guided });
    }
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
