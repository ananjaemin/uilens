#!/usr/bin/env node
/**
 * How many tokens does an agent read when it plays Wayfare Clean through the MCP server?
 *
 * Plays live boards in Chromium. Every step sends a fresh canvas screenshot to the real `observe_screen`
 * tool (@uilens/mcp over an in-memory transport, default arguments, so compact text with boxes: false)
 * and counts the text the tool returns. selectTarget() picks the tap from that same observation.
 * The page is read only for the fixed task order and to check that each tap advanced the board.
 *
 *   clean    runs/map-booking-clean-lens, seeds 50001 and 50000, 7 steps each. Then the 45 stored test
 *            frames, when data/map-booking-clean exists (benchmarks/capture-map-booking.mjs --mode clean).
 *   guided   only with --guided: runs/map-booking-lens on the board that highlights the next control.
 *            For the live iOS version see bench-ios-wayfare-live.mjs.
 *
 * Tokens are exact o200k_base counts, so the trainer venv needs tiktoken:
 *   uv pip install --python trainer/.venv/bin/python tiktoken
 *
 * Usage: node benchmarks/bench-wayfare-mcp-tokens.mjs [--seeds 50001,50000] [--guided] [--threads 4]
 *          [--out runs/bench-wayfare-mcp-tokens.json]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { startMapBookingServer } from "../demos/map-booking/server.mjs";
import { createUiLensServer } from "../packages/mcp/dist/server.js";
import { UiLensEngine, selectTarget } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");
const requireFromMcp = createRequire(new URL("../packages/mcp/package.json", import.meta.url));
const importFromMcp = (name) => import(pathToFileURL(requireFromMcp.resolve(name)).href);

const VIEWPORT = { width: 390, height: 844 };
const TOTAL_STEPS = 7;
const DATASET = "data/map-booking-clean";
const MODES = {
  clean: { lens: "runs/map-booking-clean-lens", target: (state) => ({ role: state.taskSequence[state.step] }) },
  // The lens's own threshold, not selectTarget's stricter 0.5: the same rule as bench-vlm-map-booking.mjs.
  guided: { lens: "runs/map-booking-lens", target: () => ({ state: "active_selected", minScore: 0.35 }) },
};

const sum = (values) => values.reduce((total, value) => total + value, 0);
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { median, min: sorted[0], max: sorted.at(-1) };
}

function countTokens(texts) {
  const code = [
    "import json, sys, tiktoken",
    "enc = tiktoken.get_encoding('o200k_base')",
    "print(json.dumps([len(enc.encode(t, disallowed_special=())) for t in json.load(sys.stdin)]))",
  ].join("\n");
  const result = spawnSync(join(ROOT, "trainer/.venv/bin/python"), ["-c", code], { input: JSON.stringify(texts), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`tiktoken failed: ${result.error?.message ?? result.stderr}`);
  return JSON.parse(result.stdout);
}

/** An MCP client on the real server. `observe` returns the tool's text and the observation behind it. */
async function connectLens(lens, threads) {
  const { Client } = await importFromMcp("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await importFromMcp("@modelcontextprotocol/sdk/inMemory.js");
  let last;
  const server = createUiLensServer({
    lensDir: join(ROOT, lens),
    // The real engine. It only keeps the last observation, so the tap comes from the frame the text describes.
    loadEngine: async (dir) => {
      const engine = await UiLensEngine.load(dir, { threads });
      return {
        manifest: engine.manifest,
        observe: async (...args) => (last = await engine.observe(...args)),
        close: () => engine.close(),
      };
    },
  });
  const client = new Client({ name: "uilens-bench", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    async observe(png) {
      const { content, isError } = await client.callTool({ name: "observe_screen", arguments: { imageBase64: png.toString("base64") } });
      if (isError) throw new Error(`observe_screen failed: ${content[0]?.text}`);
      return { text: content[0].text, observation: last };
    },
    close: () => client.close(), // also closes the server and its engine
  };
}

async function playBoard({ page, url, lens, mode, seed }) {
  await page.goto(`${url}/?${new URLSearchParams({ seed, mode })}`);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
  const readState = () => page.evaluate(() => window.__MAP_BOOKING_STATE__());

  const steps = [];
  for (let step = 0; step < TOTAL_STEPS; step++) {
    const query = MODES[mode].target(await readState());
    const png = await page.locator("canvas").screenshot({ type: "png", scale: "css" });
    const { text, observation } = await lens.observe(png);
    const { element, reason } = selectTarget(observation, query);
    steps.push({ step: step + 1, target: query.role ?? query.state, elements: observation.elements.length, tokens: null, text });
    if (!element) {
      steps.at(-1).refused = reason;
      break;
    }
    await page.mouse.click(...element.center);
    const after = await readState();
    if (after.step !== step + 1 || after.wrongClicks) throw new Error(`${mode} seed ${seed}: the tap at step ${step + 1} did not advance the board`);
  }
  return { mode, lens: MODES[mode].lens, seed, completed: (await readState()).done, tokensPerStep: null, totalTokens: null, steps };
}

async function observeTestFrames(lens) {
  const dir = join(ROOT, DATASET);
  if (!existsSync(join(dir, "dataset.jsonl"))) return null;
  const records = readFileSync(join(dir, "dataset.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const frames = [];
  for (const { id, image } of records.filter(({ split }) => split === "test")) {
    frames.push({ id, tokens: null, text: (await lens.observe(readFileSync(join(dir, image)))).text });
  }
  return frames;
}

async function main() {
  const { values } = parseArgs({
    options: {
      seeds: { type: "string", default: "50001,50000" },
      guided: { type: "boolean", default: false },
      threads: { type: "string", default: "4" },
      out: { type: "string", default: join(ROOT, "runs/bench-wayfare-mcp-tokens.json") },
    },
  });
  const seeds = values.seeds.split(",").map(Number);
  if (!seeds.every((seed) => Number.isInteger(seed) && seed >= 0)) throw new Error(`Bad --seeds: ${values.seeds}`);
  const threads = Number(values.threads);

  const cleanups = [];
  const boards = [];
  let testFrames = null;
  try {
    const start = async (promise) => {
      const resource = await promise;
      cleanups.push(() => resource.close());
      return resource;
    };
    const { url } = await start(startMapBookingServer({ port: 0 }));
    const browser = await start(chromium.launch());
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    for (const mode of values.guided ? ["clean", "guided"] : ["clean"]) {
      const lens = await start(connectLens(MODES[mode].lens, threads));
      for (const seed of seeds) boards.push(await playBoard({ page, url: url.replace(/\/$/, ""), lens, mode, seed }));
      if (mode === "clean") testFrames = await observeTestFrames(lens);
    }
  } finally {
    await Promise.allSettled(cleanups.reverse().map((close) => close()));
  }

  const readings = [...boards.flatMap(({ steps }) => steps), ...(testFrames ?? [])];
  countTokens(readings.map(({ text }) => text)).forEach((tokens, i) => (readings[i].tokens = tokens));
  for (const board of boards) {
    const tokens = board.steps.map((step) => step.tokens);
    board.tokensPerStep = stats(tokens);
    board.totalTokens = sum(tokens);
  }

  const report = {
    benchmark: "wayfare-mcp-tokens",
    tokenizer: "o200k_base",
    source: "observe_screen from @uilens/mcp with default arguments (format: compact, boxes: false)",
    environment: { platform: process.platform, arch: process.arch, node: process.version, threads, viewport: VIEWPORT },
    notes: [
      "Counts only the tool result. The agent's own prompt, tool schema, history and reply come on top.",
      "The text has a latency_ms line. Its digits change from run to run, but any latency from 1.0 to 999.9 ms has the same token count.",
      "Code that calls selectTarget() through the SDK reads no text and spends 0 LLM tokens.",
    ],
    boards,
    testFrames: testFrames && {
      dataset: DATASET,
      split: "test",
      frames: testFrames.length,
      tokensPerFrame: stats(testFrames.map(({ tokens }) => tokens)),
      perFrame: testFrames.map(({ id, tokens }) => ({ id, tokens })),
    },
  };
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

  for (const { mode, seed, completed, steps, tokensPerStep: t, totalTokens } of boards) {
    console.log(`${mode} seed ${seed}: ${steps.map(({ tokens }) => tokens).join(" + ")} = ${totalTokens} tokens (median ${t.median}, ${t.min}-${t.max}), ${completed ? "ride completed" : `stopped at step ${steps.length}: ${steps.at(-1).refused}`}`);
  }
  if (testFrames) console.log(`clean test split, ${testFrames.length} frames: ${JSON.stringify(report.testFrames.tokensPerFrame)}`);
  else console.log(`${DATASET} is missing, so the stored test frames were skipped`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
