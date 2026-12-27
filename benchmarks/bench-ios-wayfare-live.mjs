#!/usr/bin/env node
/**
 * Live iOS benchmark on Wayfare (demos/map-booking) in Safari on a simulator: uilens reads simctl
 * screenshots, and agent-device taps the active target until none is left.
 *
 * A clean run is 7 taps, no repeated target, and no active target on a final screenshot that still shows
 * the app. The run exits with 1 otherwise. Everything in the report is measured in this run.
 *
 * Run with --help for the options and the setup.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { UiLensEngine, formatCompactSummary } from "../packages/runtime/dist/index.js";
import { agentDeviceSession, centerOf, countTokens, cpuLabel, findSimulator, positiveInt, resolveAgentDevice, runCmd } from "./lib/ios-simulator.mjs";

const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage:
  node demos/map-booking/server.mjs &                 # serves Wayfare on port 4177
  node benchmarks/bench-ios-wayfare-live.mjs [--udid <id>]

Needs a booted iOS Simulator that no other agent-device session is using. Safari is restarted.

Options:
  --udid <id>            default: the first booted simulator
  --url <url>            default: http://127.0.0.1:4177/?seed=50001
  --seed <n>             replaces the seed in --url (default: 50001)
  --direct               open --url itself instead of framing it (see below)
  --model-dir <dir>      default: runs/map-booking-lens
  --threads <n>          CPU threads for uilens (default: 4)
  --max-steps <n>        most taps before giving up (default: 10)
  --agent-device <bin>   default: agent-device on PATH, else the 0.22.0 executable in the npx cache
  --out <file>           default: runs/bench-ios-wayfare-live.json
  --help

Wayfare's canvas is 100vh tall. In iOS Safari that reaches behind the bottom toolbar, which cuts off the
Confirm button. So the page is shown in a full-screen iframe that is only as tall as the visible area.`;

const SAFARI = "com.apple.mobilesafari";
const LENS_W = 390;
const LENS_H = 844;
const EXPECTED_TAPS = 7;
const DEFAULT_SEED = "50001";
const PAGE_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const NEXT_TARGET_TIMEOUT_MS = 3000;
const DONE_HOLD_MS = 300; // the screen counts as finished once no target has shown for this long
const SAME_TARGET_PT = 24;
// Words that appear on Wayfare's canvas controls and not in Safari's own interface.
const CONTROL_TEXT = /\b(pickup|drop-?off|ride|confirm|priority|wayfarex|comfort|curbside|extra bag|fast lane|ferry bldg|caltrain|sfo|tip \$\d)\b/i;

const round = (value, digits = 1) => Number(value.toFixed(digits));
const sum = (values) => values.reduce((total, value) => total + value, 0);
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}
function publicPath(path) {
  const inside = relative(ROOT, path);
  return inside.startsWith("..") ? basename(path) : inside;
}

// ------------------------------------------------------------------ page

/** Serves one page that frames `url` in the visible viewport. Inside the frame, 100vh is the frame's height. */
export async function startFrameServer(url) {
  const src = url.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Wayfare</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>html,body{margin:0;height:100%;overflow:hidden;background:#000}iframe{position:fixed;top:0;left:0;width:100vw;height:100dvh;border:0}</style>
</head><body><iframe src="${src}"></iframe></body></html>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/**
 * The web page's rectangle in PNG pixels. Safari paints the areas behind the status bar and the toolbar in one flat
 * color, so in a strip along the left edge, clear of the clock and the toolbar buttons, the page is
 * everything between the two flat bands. Returns null when that does not leave a plausible page.
 */
export async function findPageRect(png) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const [from, to] = [Math.round(width * 0.005), Math.round(width * 0.07)];
  const flatLike = (y, color) => {
    for (let x = from; x < to; x++) {
      for (let c = 0; c < 3; c++) if (Math.abs(data[(y * width + x) * channels + c] - color[c]) > 1) return false;
    }
    return true;
  };
  const colorAt = (y) => [0, 1, 2].map((c) => data[(y * width + from) * channels + c]);
  // Start a little inside the screen, past any rounded corner.
  const inset = Math.round(height * 0.03);
  const [topColor, bottomColor] = [colorAt(inset), colorAt(height - 1 - inset)];
  let top = inset;
  while (top < height && flatLike(top, topColor)) top++;
  let bottom = height - 1 - inset;
  while (bottom > top && flatLike(bottom, bottomColor)) bottom--;
  const rect = { left: 0, top, width, height: bottom + 1 - top };
  const plausible = top > inset && top < height * 0.2 && rect.height > height * 0.6 && bottom < height - 1 - inset;
  return plausible ? rect : null;
}

/** Fallback: the web view in the accessibility tree. It can reach behind Safari's bars. */
function pageRectFromNodes(nodes, scale, png) {
  const view = nodes.find((node) => /^WebView$/i.test(node.type ?? "") && node.rect?.width > 0 && node.rect?.height > 0)?.rect;
  if (!view) return null;
  const left = Math.max(0, Math.round(view.x * scale.x));
  const top = Math.max(0, Math.round(view.y * scale.y));
  const width = Math.min(png.width - left, Math.round(view.width * scale.x));
  const height = Math.min(png.height - top, Math.round(view.height * scale.y));
  return width > 0 && height > 0 ? { left, top, width, height } : null;
}

/** Crops to the page and scales it to the size the lens was trained on. */
export async function observePage(engine, png, rect) {
  const started = performance.now();
  const frame = await sharp(png).extract(rect).resize(LENS_W, LENS_H, { fit: "fill" }).png().toBuffer();
  const obs = await engine.observe(frame);
  const endedAt = performance.now();
  // Elements arrive sorted by score, so the first active one is the most confident.
  const active = obs.elements.filter((el) => el.states.includes("active_selected"));
  return { obs, elements: obs.elements, active, endedAt, observeMs: round(endedAt - started) };
}

/** Maps lens coordinates back to full-screen logical points, which is what agent-device taps. */
export function toPoints(el, rect, scale) {
  const x = (v) => round((rect.left + (v * rect.width) / LENS_W) / scale.x);
  const y = (v) => round((rect.top + (v * rect.height) / LENS_H) / scale.y);
  return {
    role: el.role,
    states: el.states,
    score: round(el.score, 4),
    center: [Math.round(x(el.center[0])), Math.round(y(el.center[1]))],
    bbox: el.bbox.map((v, i) => (i % 2 ? y(v) : x(v))),
  };
}

/** Safari can show a one-time tip over the page. Closes it when the tree has a small close button. */
async function dismissSafariTip(device) {
  const { nodes } = await device.nodes();
  const close = nodes.find(
    ({ type, label, identifier, rect }) =>
      type === "Button" && rect && rect.width <= 60 && rect.height <= 60 && (/^(close|dismiss|닫기)$/i.test(label ?? "") || /^(xmark|close|dismiss)$/i.test(identifier ?? "")),
  );
  if (!close) return false;
  await device.run(["press", ...centerOf(close.rect).map(String)]);
  await sleep(600);
  return true;
}

async function probeA11y(device) {
  const { stdout, ms } = await device.run(["snapshot", "-i"]);
  const { nodes } = await device.nodes();
  const texts = nodes.map((node) => [node.label, node.value, node.identifier].filter((text) => typeof text === "string").join(" "));
  const matchedText = texts.filter((text) => CONTROL_TEXT.test(text));
  return {
    probe: { command: "agent-device snapshot -i", snapshotMs: round(ms), totalNodes: nodes.length, canvasControlMatches: matchedText.length, matchedText, rawTextTokens: null },
    text: stdout,
    nodes,
  };
}

// ------------------------------------------------------------------ tap loop

async function playRide({ device, capture, engine, rect, scale, maxSteps }) {
  const isSame = (a, b) => a.role === b.role && Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) <= SAME_TARGET_PT;

  /** Takes screenshots until one shows a target other than `last`, no target, or `last` for too long. */
  async function nextTarget(last) {
    const started = performance.now();
    let emptySince = null;
    for (let polls = 1; ; polls++) {
      const shotStarted = performance.now();
      const { png, ms } = await capture();
      const seen = await observePage(engine, png, rect);
      if (seen.active.length) {
        emptySince = null;
        const target = toPoints(seen.active[0], rect, scale);
        const repeated = last !== null && isSame(target, last);
        if (!repeated || performance.now() - started > NEXT_TARGET_TIMEOUT_MS) {
          return { target, repeated, seen, polls, screenshotMs: round(ms), waitMs: round(shotStarted - started) };
        }
      } else if (emptySince === null) {
        emptySince = seen.endedAt;
      } else if (seen.endedAt - emptySince >= DONE_HOLD_MS) {
        return { target: null, finishedAt: emptySince };
      }
      await sleep(POLL_MS);
    }
  }

  const steps = [];
  const summaries = [];
  const runStarted = performance.now();
  let finishedAt = null;
  let last = null;
  for (;;) {
    const next = await nextTarget(last);
    if (!next.target) {
      finishedAt = next.finishedAt;
      break;
    }
    if (steps.length === maxSteps) break;
    const { target, repeated, seen, polls, screenshotMs, waitMs } = next;
    const { ms } = await device.run(["press", ...target.center.map(String)]);
    const tapMs = round(ms);
    summaries.push(formatCompactSummary(seen.obs, { boxes: false }));
    steps.push({
      step: steps.length + 1,
      confirmWaitMs: waitMs,
      polls,
      screenshotMs,
      observeMs: seen.observeMs,
      tapMs,
      stepTotalMs: round(waitMs + screenshotMs + seen.observeMs + tapMs),
      repeatedTarget: repeated,
      target,
      detectedCount: seen.elements.length,
      mcpTokens: null,
      elements: seen.elements.map((el) => toPoints(el, rect, scale)),
    });
    last = target;
    console.log(
      `Step ${steps.length}/${EXPECTED_TAPS}: wait=${waitMs}ms (${polls} polls) screenshot=${screenshotMs}ms observe=${seen.observeMs}ms tap=${tapMs}ms | ` +
        `${target.role}@(${target.center}) score=${target.score.toFixed(2)} (n=${seen.elements.length})${repeated ? " REPEATED" : ""}`,
    );
  }
  return { steps, summaries, finished: finishedAt !== null, totalWallMs: round((finishedAt ?? performance.now()) - runStarted) };
}

// ------------------------------------------------------------------ main

async function main() {
  const { values } = parseArgs({
    options: {
      udid: { type: "string" },
      url: { type: "string", default: `http://127.0.0.1:4177/?seed=${DEFAULT_SEED}` },
      seed: { type: "string" },
      direct: { type: "boolean", default: false },
      "model-dir": { type: "string", default: join(ROOT, "runs/map-booking-lens") },
      threads: { type: "string", default: "4" },
      "max-steps": { type: "string", default: "10" },
      "agent-device": { type: "string" },
      out: { type: "string", default: join(ROOT, "runs/bench-ios-wayfare-live.json") },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(USAGE);

  const url = new URL(values.url);
  const seed = Number(values.seed ?? url.searchParams.get("seed") ?? DEFAULT_SEED);
  if (!Number.isInteger(seed) || seed < 0) throw new Error("The seed must be a whole number, 0 or more.");
  url.searchParams.set("seed", String(seed));
  const threads = positiveInt("threads", values.threads);
  const maxSteps = positiveInt("max-steps", values["max-steps"]);
  const modelDir = resolve(values["model-dir"]);
  if (!existsSync(join(modelDir, "lens.json"))) throw new Error(`No lens in ${modelDir}. Train one first or pass --model-dir.`);
  const page = await fetch(url).catch(() => null);
  if (!page?.ok) throw new Error(`Nothing answers at ${url.origin}. Start the demo server first (see --help).`);

  const { udid, info } = findSimulator(values.udid);
  const agent = resolveAgentDevice(values["agent-device"]);
  console.log(`agent-device ${agent.version}: ${agent.strategy}`);
  const device = agentDeviceSession(agent.bin, udid, `uilens-ios-wayfare-${process.pid}`);
  const tempDir = mkdtempSync(join(tmpdir(), "uilens-ios-wayfare-"));
  const shot = join(tempDir, "shot.png");
  const capture = async () => {
    const { ms } = await runCmd("xcrun", ["simctl", "io", udid, "screenshot", shot]);
    return { png: readFileSync(shot), ms };
  };

  let frame;
  let engine;
  let resolution;
  let scale;
  let rect;
  let viewportSource;
  let a11y;
  let ride;
  let final;
  try {
    if (!values.direct) frame = await startFrameServer(url.href);
    engine = await UiLensEngine.load(modelDir, { threads });
    await device.run(["open", SAFARI, "--relaunch", "--no-snapshot"], { timeout: 300_000 });
    await runCmd("xcrun", ["simctl", "openurl", udid, frame?.url ?? url.href]);
    await sleep(1500);
    await device.run(["open", SAFARI, "--no-snapshot"]); // attach to what Safari shows now

    a11y = await probeA11y(device);
    console.log(`a11y probe: ${a11y.probe.totalNodes} nodes, ${a11y.probe.canvasControlMatches} canvas controls`);
    if (await dismissSafariTip(device)) console.log("Closed a Safari tip.");

    // agent-device screenshots are one pixel per logical point, which gives the scale of the simctl ones.
    await device.run(["screenshot", shot]);
    const points = await sharp(readFileSync(shot)).metadata();

    // Off the clock: wait for the page and warm the lens up on it.
    const deadline = performance.now() + PAGE_TIMEOUT_MS;
    for (let warm = 0; warm < 3; ) {
      const { png } = await capture();
      const { width, height } = await sharp(png).metadata();
      resolution = { width, height };
      scale = { x: width / points.width, y: height / points.height };
      rect = await findPageRect(png);
      viewportSource = "pixel scan";
      if (!rect) {
        rect = pageRectFromNodes(a11y.nodes, scale, resolution);
        viewportSource = "accessibility WebView bounds";
      }
      if (rect && (await observePage(engine, png, rect)).active.length) warm += 1;
      else if (performance.now() > deadline) {
        throw new Error("uilens found no active target on the opening screen. Check that Safari shows Wayfare with nothing over it.");
      } else await sleep(250);
    }

    ride = await playRide({ device, capture, engine, rect, scale, maxSteps });
    final = await observePage(engine, (await capture()).png, rect);
  } finally {
    await device.close();
    await engine?.close();
    frame?.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  const { steps, summaries, finished, totalWallMs } = ride;
  const [probeTokens, ...mcpTokensPerStep] = countTokens([a11y.text, ...summaries]);
  a11y.probe.rawTextTokens = probeTokens;
  steps.forEach((step, i) => {
    step.mcpTokens = mcpTokensPerStep[i];
  });

  const repeatedTargets = steps.filter((step) => step.repeatedTarget).length;
  const column = (key) => steps.map((step) => step[key]);
  const report = {
    benchmark: "ios-wayfare-live",
    tokenizer: "o200k_base",
    app: { package: SAFARI, name: "Wayfare", seed, uiType: "iOS Safari page showing one <canvas>" },
    device: { ...info, resolution, pointScale: round(scale.x, 2) },
    environment: { cpu: cpuLabel(), platform: process.platform, node: process.version, threads },
    notes: [
      values.direct
        ? "Safari opened the demo page itself. Its 100vh canvas can reach behind Safari's bottom toolbar."
        : "The unmodified demo page was shown in a full-screen iframe of 100dvh, because its 100vh canvas otherwise reaches behind Safari's bottom toolbar.",
      "Coordinates are full-screen logical points. observeMs is crop, resize and inference on one screenshot.",
      "confirmWaitMs is the time from the end of one tap until the start of the screenshot that showed a new target.",
      "totalWallMs runs from the first screenshot to the first observation with no active target.",
      "completedCleanly needs exactly the expected taps, no repeated target, and no active target on a separate final screenshot where uilens still finds the app's elements.",
      `agent-device ${agent.version} binary: ${agent.strategy}. Times include its own CLI startup, not npx startup.`,
    ],
    a11yProbe: a11y.probe,
    uilensLive: {
      capture: "xcrun simctl io screenshot (PNG)",
      tap: "agent-device press <x> <y>",
      model: publicPath(modelDir),
      modelBytes: statSync(join(modelDir, "model.onnx")).size,
      webViewport: {
        source: viewportSource,
        pixels: rect,
        points: { x: round(rect.left / scale.x), y: round(rect.top / scale.y), width: round(rect.width / scale.x), height: round(rect.height / scale.y) },
      },
      expectedTaps: EXPECTED_TAPS,
      maxSteps,
      stepsAttempted: steps.length,
      repeatedTargets,
      medianConfirmWaitMs: median(column("confirmWaitMs").slice(1)),
      medianScreenshotMs: median(column("screenshotMs")),
      medianObserveMs: median(column("observeMs")),
      medianTapMs: median(column("tapMs")),
      medianStepMs: median(column("stepTotalMs")),
      totalObserveMs: round(sum(column("observeMs"))),
      totalTapMs: round(sum(column("tapMs"))),
      totalWallMs,
      mcpTokensPerStep,
      mcpTokensTotal: sum(mcpTokensPerStep),
      finished,
      finalActiveCount: final.active.length,
      finalDetectedCount: final.elements.length,
      completedCleanly:
        finished && final.active.length === 0 && final.elements.length > 0 && repeatedTargets === 0 && steps.length === EXPECTED_TAPS,
      steps,
    },
  };
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

  const { completedCleanly, medianObserveMs } = report.uilensLive;
  console.log(`\nSaved ${out}`);
  console.log(
    `${completedCleanly ? "COMPLETED" : "NOT COMPLETED"}: ${steps.length} taps (expected ${EXPECTED_TAPS}), wall=${totalWallMs}ms, ` +
      `observe median=${medianObserveMs}ms, repeated=${repeatedTargets}, finalActive=${final.active.length}`,
  );
  if (!completedCleanly) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
