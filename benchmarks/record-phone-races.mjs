#!/usr/bin/env node
/**
 * Race four tools on four phones, side by side at 1x wall clock, into a silent 1080p MP4.
 *
 * Every time, token count, tap and box comes from the benchmark reports in runs/, or from a live run of
 * the lens on the frames being shown. Nothing is sped up or slowed down. Needs ffmpeg on PATH.
 *
 * Run with --help for the modes and options.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startMapBookingServer } from "../demos/map-booking/server.mjs";
import { startMobileCanvasServer } from "../demos/mobile-canvas/server.mjs";
import { UiLensEngine } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const USAGE = `Usage: node benchmarks/record-phone-races.mjs [--mode <mode>] [options]

Modes:
  stack (default)   Maestro, uiautomator, agent-device and uilens inspect 5 Android screens
                    reads runs/bench-mobile-stack.json, writes runs/race-android-stack-4phone.mp4
  android-vlm       Maestro, GPT, Claude and uilens on 5 Android Settings tasks
                    also reads runs/bench-android-race.json, writes runs/race-android-native-4phone.mp4
  mobile-canvas     Maestro, agent-device falling back to GPT or Claude, and uilens on 8 taps in
                    PulseFlow Mobile. Also reads runs/bench-vlm-mobile-canvas.json, its traces and
                    runs/bench-android-custom-live.json, writes runs/race-mobile-custom-4phone.mp4
  standard-vs-custom
                    two acts: the stack race cut at 4.6 s, then the mobile-canvas race.
                    Reads the files of both modes, writes runs/race-standard-vs-custom.mp4
  wayfare           the mobile-canvas race on 7 taps in Wayfare, a map and ride-booking app.
                    Reads runs/bench-vlm-map-booking.json, its traces, runs/bench-android-wayfare-live.json
                    and runs/bench-android-custom-live.json, writes runs/race-wayfare-4phone.mp4
  wayfare-standard-vs-custom
                    two acts: the stack race cut at 5.2 s, then the wayfare race.
                    Reads the files of both modes, writes runs/race-wayfare-standard-vs-custom.mp4

Options:
  --seed <n>           PulseFlow Mobile or Wayfare board to replay (default: 50001)
  --stack <file>       default: runs/bench-mobile-stack.json
  --race <file>        default: runs/bench-android-race.json
  --canvas <file>      default: runs/bench-vlm-mobile-canvas.json, or bench-vlm-map-booking.json for Wayfare
  --live <file>        default: runs/bench-android-custom-live.json, or bench-android-wayfare-live.json for Wayfare
  --traces-dir <dir>   default: runs/vlm-mobile-canvas-traces, or vlm-map-booking-traces for Wayfare
  --out <file>         default: see Modes
  --max-seconds <n>    stop the video here, even if a phone is still running
                       (default: 18.5, 26 for one canvas race, 31.5 for two acts)
  --fps <n>            default: 30
  --still <s>          write one PNG at this video time to --out instead of a video
  --help`;

const SIZE = { width: 1920, height: 1080 };
const SCREEN_HEIGHT = 660;
const LEAD_MS = 500;
const HOLD_MS = 2200;
const RESULT_MS = 420; // how long a finished screen stays up; never past 55% of the next step
const SETTLE_MS = 700; // every animation is over by then
const STUCK_AT_MS = 450; // when the empty-tree badge shows. A display delay, not a measurement.
const NOTICE_END_MS = 1400; // when the fallback notice clears. The VLM call under it starts right after the probe.

const ACT_1_MS = 4600;
const WAYFARE_ACT_1_MS = 5200;
const CARD_MS = 1500;
const ACT_2_HOLD_MS = 2000;

const COLORS = { stage: "#0A0B0E", ink: "#F4F4F0", amber: "#F59E0B", red: "#EF4444" };

/** Clean stock Settings frames from the lens's test split. No other frame may appear in these videos. */
const ANDROID_FRAMES = ["android_00034", "android_00006", "android_00008", "android_00045", "android_00035"];
const ANDROID_LENS = join(ROOT, "runs/android-lens");
const MODEL_NAMES = { "claude-opus-5-6": "Claude Opus 5.6", "gpt-6.3-astra": "GPT-6.3 Astra" };

const DEFAULT_OUT = {
  stack: "runs/race-android-stack-4phone.mp4",
  "android-vlm": "runs/race-android-native-4phone.mp4",
  "mobile-canvas": "runs/race-mobile-custom-4phone.mp4",
  "standard-vs-custom": "runs/race-standard-vs-custom.mp4",
  wayfare: "runs/race-wayfare-4phone.mp4",
  "wayfare-standard-vs-custom": "runs/race-wayfare-standard-vs-custom.mp4",
};
const DEFAULT_MAX_SECONDS = { stack: 18.5, "android-vlm": 18.5, "mobile-canvas": 26, "standard-vs-custom": 31.5, wayfare: 26, "wayfare-standard-vs-custom": 31.5 };

const sum = (values) => values.reduce((total, value) => total + value, 0);
const median = (values) => values.toSorted((a, b) => a - b)[values.length >> 1];
const count = (n) => n.toLocaleString("en-US");
const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
/** Rounds the slower time to the printed 10 ms first, so 1410.9 ms over 95.0 ms reads 14.8×, not 14.9×. */
const speedup = (slowMs, fastMs) => {
  const ratio = (Math.round(slowMs / 10) * 10) / fastMs;
  return `${ratio.toFixed(ratio < 100 ? 1 : 0)}×`;
};
/** Milliseconds here, so the two parts of a fallback time add up to the finish time printed above them. */
const exactSeconds = (ms) => `${(ms / 1000).toFixed(3)} s`;
const megabytes = (path) => `${(statSync(path).size / 1e6).toFixed(2)} MB`;
const escapeHtml = (text) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
const pngUrl = (png) => `data:image/png;base64,${png.toString("base64")}`;

function readJson(path, producer) {
  if (!existsSync(path)) throw new Error(`${relative(ROOT, path)} is missing. Record it with ${producer}.`);
  return JSON.parse(readFileSync(path, "utf8"));
}

// ------------------------------------------------------------------ races

/**
 * A race is { title, scope, specs, footer, unit, total, screen, frames, lanes, lowBars? }. `lowBars` is the height in px of
 * the overlays at the bottom edge, for apps with a tap target right above it. A lane is data only:
 *   views   [{ at, frame }]          which screenshot the phone shows from `at` on
 *   marks   [{ at, until, ... }]     detections (`boxes`) and taps (`tap`, `miss`), in screenshot pixels
 *   results [{ at, ok }]             finished steps, one progress segment each
 *   tokens  [{ at, text }]           payload readout from `at` on
 *   finishMs                         null when the tool never finishes; then `stuck` says why
 *   probe { at, until, ... }         a first look that ends at `at` and finds nothing; its notice stays up until `until`
 *   versus, alsoVersus               lane ids to compare with: beside the clock (default: the slowest), and on the done
 *                                    stamp, or also beside the clock when `lowBars` leaves no room there
 *   source                           where this phone's numbers were measured, when that differs between phones
 */

/** One screen after another. A finished screen stays up briefly while the next step is already running. */
function screenByScreen(durations, markFor = () => null) {
  const ends = durations.map((_, i) => Math.round(sum(durations.slice(0, i + 1)) * 100) / 100);
  const views = [{ at: -LEAD_MS, frame: 0 }];
  const marks = [];
  ends.forEach((at, i) => {
    const last = i === ends.length - 1;
    const until = last ? Infinity : at + Math.min(RESULT_MS, durations[i + 1] * 0.55);
    if (!last) views.push({ at: until, frame: i + 1 });
    const mark = markFor(i);
    if (mark) marks.push({ at, until, ...mark });
  });
  return { views, marks, results: ends.map((at) => ({ at, ok: true })), finishMs: ends.at(-1) };
}

const fixed = (text) => [{ at: -LEAD_MS, text }];
const androidFrames = () => ANDROID_FRAMES.map((id) => readFileSync(join(ROOT, "data/android/images", `${id}.png`)));

/** The benchmark ran on an emulator, and `ro.product.model` proves it. Say so on screen. */
function deviceSpecs({ device, environment }) {
  if (!device.model.startsWith("sdk_gphone")) throw new Error(`Unknown device ${device.model}: update the spec line`);
  return ["Pixel 9 Pro XL emulator", `Android ${device.android}`, `${environment.cpu} CPU`];
}

function maestroLane({ summary }, screens) {
  const { version, hierarchyCompactMs, hierarchyCompactTokens } = summary.maestro;
  return {
    id: "maestro",
    name: `Maestro ${version}`,
    short: "Maestro",
    sub: "hierarchy --compact · CLI",
    busy: "READING TREE",
    ...screenByScreen(Array(screens).fill(hierarchyCompactMs.median)),
    tokens: fixed(`${count(hierarchyCompactTokens)} tok/scr · has labels`),
  };
}

async function stackRace({ stackPath }) {
  const report = readJson(stackPath, "benchmarks/bench-mobile-stack.mjs");
  const { screens, summary, uilensStreamScreens: stream } = report;
  if (stream?.length !== screens.length) throw new Error(`${stackPath} has no full scrcpy run. Record it with benchmarks/bench-android-stream-live.mjs.`);
  if (screens.length !== ANDROID_FRAMES.length) throw new Error(`Expected ${ANDROID_FRAMES.length} measured screens, got ${screens.length}`);

  const frames = androidFrames();
  const engine = await UiLensEngine.load(ANDROID_LENS);
  const detections = [];
  try {
    for (const png of frames) detections.push((await engine.observe(png)).elements.map((el) => el.bbox));
  } finally {
    await engine.close();
  }

  const oneShot = screens.map((screen) => screen.uilens.screencapPlusObserveMs);
  const shared = stream.flatMap((live) => screens.filter((screen) => screen.id === live.id).map((screen) => [live.elements, screen.uilens.elements]));
  const boxes = [0, 1].map((side) => sum(shared.map((pair) => pair[side])));

  return {
    title: "Android UI inspection",
    scope: `${screens.length} screens · 1× real time`,
    specs: deviceSpecs(report),
    footer: [
      `Pixel 9 Pro XL emulator (Android ${report.device.android}), medians of ${report.environment.repeats}, bench-mobile-stack.json. uilens reads the newest decoded frame of a persistent scrcpy H.264 stream ` +
        `(${summary.uilensStream.totalMs.median} ms/scr); one-shot adb screencap + uilens is ${Math.round(summary.uilens.screencapPlusObserveMs.median)} ms/scr (${seconds(sum(oneShot))}).`,
      `The stream run shares ${shared.length} of ${screens.length} screens with the other tools and finds ${boxes[0]} boxes there, vs ${boxes[1]} from adb PNGs. agent-device keeps labels; uilens reads pixels only. ` +
        `Maestro: Settings-main median × ${screens.length}. Phones show test-split frames.`,
    ],
    unit: "screens",
    total: screens.length,
    screen: { width: 1080, height: 2424 },
    frames: frames.map(pngUrl),
    lanes: [
      maestroLane(report, screens.length),
      {
        id: "uiautomator",
        name: "adb uiautomator",
        short: "uiautomator",
        sub: "Appium · Mobile MCP baseline",
        busy: "DUMPING XML",
        ...screenByScreen(screens.map((screen) => screen.uiautomator.dumpMs)),
        tokens: fixed(`${count(summary.uiautomator.rawXmlTokens.median)} tok/scr · raw XML`),
      },
      {
        id: "agent-device",
        name: "agent-device 0.22.0",
        short: "agent-device",
        sub: "snapshot -i · persistent helper",
        busy: "SNAPSHOT",
        ...screenByScreen(screens.map((screen) => screen.agentDevice.snapshotMs)),
        tokens: fixed(`${count(summary.agentDevice.snapshotTokens.median)} tok/scr · has labels`),
      },
      {
        id: "uilens",
        name: "scrcpy + uilens",
        short: "uilens",
        sub: `${megabytes(join(ANDROID_LENS, "model.onnx"))} CPU ONNX · ${summary.uilensStream.totalMs.median} ms`,
        perk: "no UiAutomation",
        busy: "FRAME + ONNX",
        alsoVersus: "agent-device",
        ...screenByScreen(stream.map((screen) => screen.totalMs), (i) => ({ boxes: detections[i] })),
        tokens: fixed(`${median(stream.map((screen) => screen.elements))} boxes/scr · no labels`),
      },
    ],
  };
}

const vlmLane = ({ id, info }) => ({
  id,
  name: MODEL_NAMES[info.model] ?? info.model,
  short: MODEL_NAMES[info.model] ?? info.model,
  sub: `Vision API${info.effort === "default" ? "" : ` · ${info.effort} effort`}`,
  busy: "WAITING FOR API",
});

async function androidVlmRace({ stackPath, racePath }) {
  const stack = readJson(stackPath, "benchmarks/bench-mobile-stack.mjs");
  const race = readJson(racePath, "benchmarks/bench-android-vlm-race.mjs");
  if (race.screens.map((screen) => screen.id).join() !== ANDROID_FRAMES.join()) throw new Error(`${racePath} used other screens`);
  const adbMs = stack.summary.uilens.screencapMs.median;

  const visionLane = (playerId) => {
    const player = race.players[playerId];
    if (!player) throw new Error(`${racePath} has no ${playerId} run`);
    const isLens = player.info.kind === "uilens";
    const durations = player.steps.map((step) => adbMs + (isLens ? step.observeMs : step.ms));
    const lane = screenByScreen(durations, (i) => {
      const { point, hit, elements } = player.steps[i];
      return { tap: point && [point.x, point.y], miss: !hit, boxes: elements?.map((el) => el.bbox) };
    });
    lane.results.forEach((result, i) => (result.ok = player.steps[i].hit));
    const spent = player.steps.map((step) => step.inputTokens + step.outputTokens);
    const base = isLens
      ? { id: "uilens", name: "adb + uilens", short: "uilens", sub: `${(player.info.modelBytes / 1e6).toFixed(2)} MB CPU ONNX`, perk: "no UiAutomation", busy: "SCREENCAP + ONNX" }
      : vlmLane(player);
    return {
      ...base,
      ...lane,
      tokens: isLens
        ? fixed("0 LLM tokens")
        : [...fixed("0 LLM tokens"), ...lane.results.map(({ at }, i) => ({ at, text: `${count(sum(spent.slice(0, i + 1)))} LLM tokens` }))],
    };
  };
  const vlmIds = ["openai-gpt-6.3-astra", "anthropic-claude-opus-5-6"];
  const custom = vlmIds.some((id) => race.players[id]?.info.customEndpoint);

  return {
    title: "Android Settings, find the control",
    scope: `${race.screens.length} screens · 1× real time`,
    specs: deviceSpecs(stack),
    footer:
      `Vision players share test-split PNGs plus a ${Math.round(adbMs)} ms adb screencap median. VLMs zero-shot over ${custom ? "a custom endpoint" : "the network"}. ` +
      `Maestro: Settings-main median × ${race.screens.length}, picks no target. uilens: role rules, no OCR.`,
    unit: "screens",
    total: race.screens.length,
    screen: race.resolution,
    frames: androidFrames().map(pngUrl),
    lanes: [maestroLane(stack, race.screens.length), ...vlmIds.map(visionLane), visionLane("uilens")],
  };
}

/** Screenshot the app at every step of the board, at 2x. */
async function renderBoards(browser, app, seed, totalSteps, viewport) {
  const demo = await app.serve();
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
    await page.goto(demo.url);
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
    const boards = [];
    for (let step = 0; step <= totalSteps; step++) {
      await page.evaluate(([name, s, n]) => window[name](s, n), [app.setState, seed, step]);
      boards.push(pngUrl(await page.locator("canvas").screenshot({ type: "png" })));
    }
    await page.close();
    return boards;
  } finally {
    await demo.close();
  }
}

/** What the tools and the lens did on the PulseFlow APK, on an Android emulator. */
function readPulseFlowLive(livePath, totalSteps) {
  const { app, device, accessibilityBaselinesLive: trees, uilensStreamLive: lens } = readJson(livePath, "benchmarks/bench-android-custom-live.mjs, then bench-android-stream-live.mjs");
  if (Object.values(trees).some((tree) => tree.appControlsExposed !== 0)) throw new Error(`A tool in ${livePath} does see app controls`);
  if (!lens?.completedCleanly || lens.stepsAttempted !== totalSteps || lens.fallbacks) throw new Error(`The live uilens run in ${livePath} is not a clean ${totalSteps} / ${totalSteps}`);
  return { app, android: `Android ${device.android}`, maestro: trees.maestro, lens, score: `${lens.stepsAttempted}/${totalSteps}` };
}

/** Live Android 16 Wayfare APK run: uiautomator, agent-device, and Maestro all exposed 0/7; scrcpy + uilens tapped 7/7. */
function readWayfareLive(livePath, totalSteps) {
  const { app, device, a11yProbe: probe, accessibilityBaselinesLive: trees, uilensStreamLive: lens } = readJson(livePath, "benchmarks/bench-android-wayfare-live.mjs --a11y-probe");
  if (probe?.interactiveNodes !== 0) throw new Error(`uiautomator in ${livePath} does see app controls, or was not run`);
  if (!trees || Object.values(trees).some((tree) => tree.appControlsExposed !== 0)) throw new Error(`A tool in ${livePath} does see app controls`);
  if (!lens?.completedCleanly || lens.stepsAttempted !== totalSteps || lens.repeatedTargets) throw new Error(`The live uilens run in ${livePath} is not a clean ${totalSteps} / ${totalSteps}`);
  return { app, android: `Android ${device.android}`, maestro: trees.maestro, lens, score: `${lens.stepsAttempted}/${totalSteps}`, exposed: `${probe.interactiveNodes}/${totalSteps}` };
}

/** Apps drawn on one <canvas>. The page exposes `setState`, and `text` holds what differs on screen. */
const CANVAS_APPS = {
  pulseFlow: {
    producer: "benchmarks/bench-vlm-mobile-canvas.mjs",
    canvas: "runs/bench-vlm-mobile-canvas.json",
    live: "runs/bench-android-custom-live.json",
    traces: "runs/vlm-mobile-canvas-traces",
    serve: startMobileCanvasServer,
    setState: "__MOBILE_CANVAS_SET_STATE__",
    readLive: readPulseFlowLive,
    lowBars: 26,
    text: ({ app, android, lens, score, totalSteps, probeMs, seed, effort, endpoint }) => ({
      title: "Custom <canvas> mobile UI",
      maestroSource: `Verified live on ${android} APK`,
      footer: [
        `Live ${android} APK (${app.package}): Maestro & agent-device exposed 0/${totalSteps} controls; uilens tapped ${score} live in ${seconds(lens.totalWallMs)} (${lens.medianObserveMs} ms obs). ` +
          `uilens trained on other seeds of this app; VLMs zero-shot, ${effort} effort.`,
        `Fallback phones add ${seconds(probeMs)} measured agent-device snapshot + Chromium seed ${seed} VLM traces (conservative: no extra adb screenshot cost). ` +
          `Snapshot: Settings median.${endpoint && " VLMs via custom endpoint."}`,
      ],
    }),
  },
  wayfare: {
    producer: "benchmarks/bench-vlm-map-booking.mjs",
    canvas: "runs/bench-vlm-map-booking.json",
    live: "runs/bench-android-wayfare-live.json",
    traces: "runs/vlm-map-booking-traces",
    serve: startMapBookingServer,
    setState: "__MAP_BOOKING_SET_STATE__",
    readLive: readWayfareLive,
    lowBars: 22,
    text: ({ android, lens, score, exposed, probeMs, seed, effort, endpoint }) => ({
      title: "Interactive map & ride booking",
      maestroSource: `Live ${android} Wayfare APK`,
      footer: [
        `Unseen seed ${seed}. Fallback = ${exactSeconds(probeMs)} agent-device snapshot (${android} Settings median) + Chromium VLM trace (zero-shot, ${effort} effort${endpoint}; conservative: no adb screencap). ` +
          `uilens trained on other seeds of this app.`,
        `Live ${android} Wayfare APK: scrcpy + uilens tapped ${score} (${lens.medianObserveMs} ms med observe); ` +
          `agent-device, Maestro & uiautomator all exposed ${exposed} controls.`,
      ],
    }),
  },
};

/**
 * These apps have no accessible controls. Maestro stops there. agent-device takes its snapshot, sees nothing and
 * hands the board to a VLM, so those phones replay the VLM's own trace, started when the measured snapshot ends.
 */
async function canvasRace(id, { browser, stackPath, canvasPath, livePath, tracesDir, seed }) {
  const canvasApp = CANVAS_APPS[id];
  const { producer } = canvasApp;
  const reportPath = canvasPath ?? join(ROOT, canvasApp.canvas);
  const report = readJson(reportPath, producer);
  const load = (playerId) => {
    const trace = readJson(join(tracesDir ?? join(ROOT, canvasApp.traces), `${playerId}-seed-${seed}.json`), producer);
    const board = report.players[playerId]?.boards.find((entry) => entry.seed === seed);
    if (trace.seed !== seed || !board || board.boardTotalMs !== trace.boardTotalMs) {
      throw new Error(`The ${playerId} trace for seed ${seed} does not match ${relative(ROOT, reportPath)}`);
    }
    return trace;
  };
  const tree = load("a11y-tree");
  if (!tree.stuck || tree.controlsFound !== 0 || tree.ariaSnapshot.trim()) throw new Error("The accessibility tree is not empty on this board");
  const astra = load("openai-gpt-6.3-astra");
  const opus = load("anthropic-claude-opus-5-6");
  const uilens = load("uilens");
  const { totalSteps, viewport } = uilens;
  const live = canvasApp.readLive(livePath ?? join(ROOT, canvasApp.live), totalSteps);
  const { app, android, maestro, lens, score } = live;
  const maestroSaw = maestro.outputSummary.match(/class=[\w.]+$/)?.[0];
  if (!maestroSaw) throw new Error(`Unexpected output of ${maestro.command}: ${maestro.outputSummary}`);
  const probeMs = readJson(stackPath, "benchmarks/bench-mobile-stack.mjs").summary.agentDevice.snapshotMs.median;

  const player = (trace, startMs = 0) => {
    const hits = trace.steps.filter((step) => step.hit);
    const isLens = trace.kind === "uilens";
    const endMs = startMs + trace.boardTotalMs;
    // Once uilens is done, the boxes it tapped stay up as a record.
    const record = isLens && trace.completed ? [{ at: endMs, until: Infinity, boxes: hits.map((step) => step.bbox) }] : [];
    return {
      views: [{ at: -LEAD_MS, frame: 0 }, ...hits.map((step, i) => ({ at: startMs + step.tEndMs, frame: i + 1 }))],
      marks: trace.steps
        .filter((step) => step.validReply)
        .map((step) => {
          const at = startMs + step.tClickMs;
          return { at, until: at + RESULT_MS, tap: [step.clickX, step.clickY], miss: !step.hit, boxes: isLens ? [step.bbox] : undefined };
        })
        .concat(record),
      results: hits.map((step) => ({ at: startMs + step.tEndMs, ok: true })),
      finishMs: trace.completed ? endMs : null,
      stuck: trace.completed ? null : { at: endMs, title: `STOPPED AT ${hits.length} / ${totalSteps}`, verdict: "STUCK", detail: `${trace.wrongClicks} missed taps` },
      tokens: isLens
        ? fixed("0 LLM tokens")
        : [...fixed("0 LLM tokens"), ...trace.steps.map((step) => ({ at: startMs + step.tEndMs, text: `${count(step.cumTokens)} LLM tokens` }))],
    };
  };
  const fallbackLane = (laneId, short, trace) => ({
    id: laneId,
    name: `agent-device → ${MODEL_NAMES[trace.model] ?? trace.model}`,
    short: `${short} fallback`,
    sub: `snapshot 0/${totalSteps} → VLM fallback`,
    busy: "WAITING FOR VLM",
    probe: { at: probeMs, until: NOTICE_END_MS, busy: "SNAPSHOT -I", found: `0/${totalSteps} CONTROLS`, next: "VLM FALLBACK" },
    ...player(trace, probeMs),
    source: `snapshot ${exactSeconds(probeMs)} + VLM ${exactSeconds(trace.boardTotalMs)}`,
  });

  const { title, footer, maestroSource } = canvasApp.text({
    ...live, totalSteps, probeMs, seed,
    effort: astra.effort,
    endpoint: astra.customEndpoint || opus.customEndpoint ? ", custom endpoint" : "",
  });

  return {
    title,
    scope: `${totalSteps} taps · 1× real time`,
    specs: [app.name, `${viewport.width}×${viewport.height}`, "0 DOM / 0 ARIA", `${report.environment.cpu} CPU`],
    footer,
    unit: "taps",
    total: totalSteps,
    screen: viewport,
    lowBars: canvasApp.lowBars,
    frames: await renderBoards(browser, canvasApp, seed, totalSteps, viewport),
    lanes: [
      {
        id: "maestro",
        name: `Maestro ${maestro.version}`,
        sub: "Deterministic runner · no LLM",
        busy: "READING TREE",
        views: [{ at: -LEAD_MS, frame: 0 }],
        marks: [],
        results: [],
        finishMs: null,
        stuck: { at: STUCK_AT_MS, title: `0 / ${totalSteps} CONTROLS`, verdict: "NO TARGET", detail: maestroSaw },
        tokens: fixed("no VLM fallback"),
        source: maestroSource,
      },
      fallbackLane("agent-astra", "Astra", astra),
      fallbackLane("agent-opus", "Opus", opus),
      {
        id: "uilens",
        name: "uilens",
        short: "uilens",
        sub: `${(uilens.modelBytes / 1e6).toFixed(2)} MB CPU ONNX`,
        perk: "no fallback",
        busy: "SCREENSHOT + ONNX",
        natural: true, // the app's own amber stays on this phone only, as in record-studio-demo.mjs
        versus: "agent-astra",
        alsoVersus: "agent-opus",
        ...player(uilens),
        source: `Chromium · live on ${android}: ${score} in ${seconds(lens.totalWallMs)}`,
      },
    ],
  };
}

const mobileCanvasRace = (options) => canvasRace("pulseFlow", options);
const wayfareRace = (options) => canvasRace("wayfare", options);

/** Act 1 is the stack race, cut while the slow tools still crawl. Act 2 restarts the clocks in an app with no accessible controls. */
async function twoActs(options, { race, act1Ms, act2Title, card }) {
  const native = await stackRace(options);
  const custom = await race(options);

  return [
    {
      ...native,
      leadMs: 0,
      lengthMs: act1Ms,
      title: "ACT 1 · STANDARD NATIVE UI",
      scope: `Android Settings · ${native.scope}`,
      specs: native.specs.slice(0, 2),
      lanes: native.lanes.map((lane) => (lane.id === "uilens" ? { ...lane, versus: "agent-device", alsoVersus: undefined } : lane)),
    },
    { leadMs: 0, lengthMs: CARD_MS, card: card(native, custom) },
    {
      ...custom,
      leadMs: 0,
      holdMs: ACT_2_HOLD_MS,
      title: act2Title,
      scope: `${custom.specs[0]} · ${custom.scope}`,
      specs: ["0 DOM / 0 ARIA"],
    },
  ];
}

const standardVsCustom = (options) =>
  twoActs(options, {
    race: mobileCanvasRace,
    act1Ms: ACT_1_MS,
    act2Title: "ACT 2 · CUSTOM <CANVAS> UI",
    card: (native, custom) => ({
      eyebrow: `SAME ${native.specs.slice(0, 2).join(" · ").toUpperCase()}`,
      headline: "Now switch to a custom <canvas> app.",
      subline: `Accessibility sees 0/${custom.total} controls — agents fall back to Vision LLMs.`,
    }),
  });

const wayfareStandardVsCustom = (options) =>
  twoActs(options, {
    race: wayfareRace,
    act1Ms: WAYFARE_ACT_1_MS,
    act2Title: "ACT 2 · CUSTOM MAP UI",
    card: (native, custom) => ({
      headline: "Now open a custom map or canvas screen.",
      subline: `${custom.specs[0]} · Interactive Vector Map & Ride Booking (0/${custom.total} exposed to accessibility — ${native.specs[1]} emulator)`,
    }),
  });

// ------------------------------------------------------------------ page

/** Six-blade aperture with viewfinder ticks. */
const MARK = `<svg class="logo" viewBox="0 0 34 34" fill="none" stroke="${COLORS.ink}" stroke-width="1.6">
  <circle cx="17" cy="17" r="11.5"/><path d="M17 0V4M17 30V34M0 17H4M30 17H34"/>
  <path stroke-width="1.3" d="M22.4 17L15.8 28.44M19.7 21.68L6.49 21.68M14.3 21.68L7.7 10.24M11.6 17L18.2 5.56M14.3 12.32L27.51 12.32M19.7 12.32L26.3 23.76"/>
  <circle cx="17" cy="17" r="1.7" fill="${COLORS.amber}" stroke="none"/></svg>`;
const CHECK = `<svg class="check" viewBox="0 0 20 20" fill="none" stroke-width="2.6" stroke-linecap="square"><path d="M3.5 10.5L8 15L16.5 5.5"/></svg>`;

const CORNERS = [["24px auto auto 24px", 0], ["24px 24px auto auto", 90], ["auto 24px 24px auto", 180], ["auto auto 24px 24px", 270]]
  .map(([inset, turn]) => `<i class="corner" style="inset:${inset};transform:rotate(${turn}deg)"></i>`).join("");
const BRAND = `${MARK}<b class="brand">uilens</b>`;

const BASE_CSS = `
  :root {
    --stage: ${COLORS.stage}; --line: rgba(255,255,255,.12); --ink: ${COLORS.ink}; --soft: #A1A1AA; --quiet: #8B8B94;
    --amber: ${COLORS.amber}; --green: #34D399; --red: ${COLORS.red};
    --sans: "Helvetica Neue", "Inter", "SF Pro Text", sans-serif;
    --mono: "JetBrainsMono Nerd Font", "JetBrains Mono", "SF Mono", monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { width: ${SIZE.width}px; height: ${SIZE.height}px; overflow: hidden; background: var(--stage); color: var(--ink); white-space: nowrap;
    font-family: var(--sans); -webkit-font-smoothing: antialiased; font-variant-numeric: tabular-nums; }
  .corner { position: absolute; width: 22px; height: 22px; border: solid rgba(255,255,255,.34); border-width: 1px 0 0 1px; }
  .top { position: absolute; left: 72px; right: 72px; top: 18px; height: 66px; display: flex; align-items: center; }
  .logo { width: 46px; height: 46px; margin-right: 13px; }
  .brand { font-size: 38px; line-height: 48px; font-weight: 700; letter-spacing: -1.6px; }`;

/** The card between two acts. One amber light runs along the rule under the headline. */
const buildCardHtml = ({ eyebrow, headline, subline }) => `<!doctype html><html lang="en"><meta charset="utf-8"><style>${BASE_CSS}
  .card { position: absolute; left: 0; right: 0; top: 390px; text-align: center; }
  .eyebrow { font: 600 22px/30px var(--mono); letter-spacing: 1px; color: var(--amber); }
  .card h1 { margin-top: 20px; font-size: 68px; line-height: 82px; font-weight: 700; letter-spacing: -2.2px; }
  .rule { position: relative; width: 1160px; height: 2px; margin: 34px auto 30px; overflow: hidden; background: rgba(255,255,255,.14); }
  .beam { position: absolute; top: 0; width: 420px; height: 2px; background: linear-gradient(90deg, transparent, var(--amber) 88%, #FDE7C0); }
  .subline { font-size: 24px; line-height: 34px; color: var(--soft); }
</style><body>${CORNERS}<div class="top">${BRAND}</div>
  <div class="card">${eyebrow ? `<p class="eyebrow">${escapeHtml(eyebrow)}</p>` : ""}<h1>${escapeHtml(headline)}</h1><div class="rule"><i class="beam"></i></div><p class="subline">${escapeHtml(subline)}</p></div>
</body></html>`;

/** Runs in the page, like setup() below. */
function setupCard(lengthMs) {
  const beam = document.querySelector(".beam");
  window.setTime = (t) => (beam.style.left = `${-420 + (1160 + 420) * Math.min(Math.max(t / lengthMs, 0), 1)}px`);
  window.setTime(0);
}

function buildHtml({ title, scope, specs, footer, total, screen, lanes, lowBars }) {
  const width = Math.round((SCREEN_HEIGHT * screen.width) / screen.height);
  const finishers = lanes.filter((lane) => lane.finishMs !== null);
  const slowest = finishers.reduce((a, b) => (b.finishMs > a.finishMs ? b : a));
  const fastest = finishers.reduce((a, b) => (b.finishMs < a.finishMs ? b : a));

  const laneHtml = (lane) => {
    const { id, name, sub, perk, finishMs, stuck, probe, source } = lane;
    const rival = finishers.find((other) => other.id === lane.versus) ?? slowest;
    const also = finishers.find((other) => other.id === lane.alsoVersus);
    const lead = (other) => `<b>${speedup(other.finishMs, finishMs)} faster</b><span>than ${escapeHtml(other.short)}</span>`;
    const note = lane.cutAt !== undefined ? `<b>${finishMs === null ? "stops" : "finishes"} at</b><span>${seconds(finishMs ?? stuck.at)}</span>`
      : finishMs === null || lane === slowest ? ""
      : also && lowBars ? `<p>${lead(rival)}</p><p>${lead(also)}</p>` : lead(rival);
    return `
    <section class="lane${id === "uilens" ? " lens" : ""}" id="${id}">
      <header>
        <div><h2>${escapeHtml(name)}</h2><p>${escapeHtml(sub)}</p></div>
        ${perk ? `<div class="perk">${lane === fastest ? "<b>FASTEST</b>" : ""}<span>${perk}</span></div>` : ""}
      </header>
      <div class="phone"><div class="screen" style="width:${width}px">
        <canvas width="${width}" height="${SCREEN_HEIGHT}"></canvas>
        <div class="scan"></div>
        <div class="chip"><i></i><span></span></div>
        ${probe ? `<div class="notice"><span><b>${escapeHtml(probe.found)}</b> → ${escapeHtml(probe.next)}</span></div>` : ""}
        <div class="stamp"><div>${CHECK}<span>DONE · ${finishMs === null ? "" : seconds(finishMs)}</span></div>${also && !lowBars ? `<p>${speedup(also.finishMs, finishMs)} faster than ${escapeHtml(also.short)}</p>` : ""}</div>
        ${stuck ? `<div class="stuck"><div><b>${escapeHtml(stuck.title)}</b><strong>${escapeHtml(stuck.verdict)}</strong><span>${escapeHtml(stuck.detail)}</span></div></div>` : ""}
      </div></div>
      <div class="telemetry">
        <div class="clock"><span class="timer"></span><div class="note">${note}</div></div>
        <div class="segments">${"<i></i>".repeat(total)}</div>
        <div class="facts"><span class="progress"></span><span class="tokens"></span></div>
        ${source ? `<p class="source">${escapeHtml(source)}</p>` : ""}
      </div>
    </section>`;
  };

  return `<!doctype html><html lang="en"><meta charset="utf-8"><style>${BASE_CSS}
  .brand { margin-right: 26px; padding-right: 27px; border-right: 1px solid rgba(255,255,255,.22); }
  h1 { font-size: 34px; line-height: 44px; font-weight: 700; letter-spacing: -1px; }
  .scope { margin-left: 18px; font-size: 27px; line-height: 44px; letter-spacing: -.4px; color: var(--soft); }
  .specs { margin-left: auto; display: flex; border: 1px solid var(--line); padding: 7px 0; font-size: 19px; line-height: 24px; color: var(--soft); }
  .specs span { padding: 0 15px; } .specs span + span { border-left: 1px solid var(--line); }
  main { position: absolute; left: 72px; right: 72px; top: 98px; display: flex; justify-content: space-between; }
  .lane { width: 414px; }
  header { height: 74px; padding-top: 9px; display: flex; justify-content: space-between; border-top: 2px solid rgba(255,255,255,.16); }
  h2 { font-family: var(--mono); font-size: 26px; line-height: 34px; font-weight: 600; letter-spacing: -.8px; word-spacing: -.3em; }
  header p, .perk span { font-size: 19px; line-height: 27px; letter-spacing: -.2px; color: var(--soft); }
  .perk { display: flex; flex-direction: column; align-items: flex-end; justify-content: flex-end; height: 61px; }
  .perk b { margin-bottom: 4px; padding: 0 10px; font: 700 18px/26px var(--mono); background: var(--amber); color: var(--stage); }
  .lens header { border-color: var(--amber); }
  .lens .perk span { color: var(--amber); }
  .phone { position: relative; width: max-content; margin: 8px auto 0; padding: 9px; border-radius: 36px; background: #15161A;
    border: 1px solid rgba(255,255,255,.2); box-shadow: inset 0 0 0 1px #000, inset 0 0 0 2px rgba(255,255,255,.07); }
  .phone::before { content: ""; position: absolute; left: 50%; top: 4px; width: 46px; height: 3px; margin-left: -23px; border-radius: 2px; background: #3A3B41; }
  .phone::after { content: ""; position: absolute; right: -4px; top: 168px; width: 3px; height: 62px; border-radius: 0 2px 2px 0; background: #34353B; }
  .screen { position: relative; height: ${SCREEN_HEIGHT}px; border-radius: 27px; overflow: hidden; background: #000; }
  canvas { display: block; }
  .scan { position: absolute; left: 0; right: 0; height: 90px; border-bottom: 2px solid rgba(244,244,240,.62); background: linear-gradient(transparent, rgba(244,244,240,.10)); }
  .lens .scan { border-color: rgba(245,158,11,.85); background: linear-gradient(transparent, rgba(245,158,11,.13)); }
  .chip { position: absolute; left: 50%; bottom: var(--chip); transform: translateX(-50%); height: var(--chip-height); padding: 0 13px; display: flex; align-items: center; gap: 10px;
    background: var(--stage); border: 1px solid rgba(255,255,255,.2); font: 500 var(--chip-font)/1 var(--mono); word-spacing: -.25em; color: #D6D6D2; }
  .chip i { width: 8px; height: 8px; border-radius: 50%; background: var(--ink); }
  .lens .chip i { background: var(--amber); }
  .notice { position: absolute; left: 0; right: 0; top: 0; height: 40px; display: flex; align-items: center; justify-content: center;
    background: var(--stage); border-bottom: 2px solid var(--red); font: 600 17px/1 var(--mono); word-spacing: -.3em; color: var(--ink); }
  .notice b { font-weight: 700; color: var(--red); }
  .stamp { position: absolute; left: 0; right: 0; bottom: 0; height: var(--stamp); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px;
    background: var(--stage); border-top: 1px solid rgba(255,255,255,.18); font: 700 var(--stamp-font)/1 var(--mono); word-spacing: -.3em; color: var(--green); }
  .stamp div { display: flex; align-items: center; gap: 11px; }
  .stamp p { font: 500 18px/22px var(--sans); word-spacing: 0; color: var(--ink); }
  .check { width: .92em; height: .92em; stroke: currentColor; }
  .lens .stamp { color: var(--amber); }
  .stuck { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(10,11,14,.6); }
  .stuck div { width: 284px; padding: 24px 0 22px; display: flex; flex-direction: column; align-items: center;
    background: linear-gradient(var(--red) 0 0) 0 0 / 26px 3px, linear-gradient(var(--red) 0 0) 0 0 / 3px 26px,
      linear-gradient(var(--red) 0 0) 100% 0 / 26px 3px, linear-gradient(var(--red) 0 0) 100% 0 / 3px 26px,
      linear-gradient(var(--red) 0 0) 0 100% / 26px 3px, linear-gradient(var(--red) 0 0) 0 100% / 3px 26px,
      linear-gradient(var(--red) 0 0) 100% 100% / 26px 3px, linear-gradient(var(--red) 0 0) 100% 100% / 3px 26px, rgba(10,11,14,.94);
    background-repeat: no-repeat; }
  .stuck b { font: 600 20px/28px var(--mono); word-spacing: -.3em; }
  .stuck strong { font: 700 46px/56px var(--mono); letter-spacing: -1px; word-spacing: -.3em; color: var(--red); }
  .stuck span { font: 400 16px/24px var(--mono); word-spacing: -.3em; color: var(--soft); white-space: pre; text-align: center; }
  .telemetry { margin-top: 12px; }
  .clock { height: 54px; display: flex; align-items: center; justify-content: space-between; }
  .timer { font: 500 48px/54px var(--mono); letter-spacing: -1.8px; word-spacing: -.35em; color: var(--soft); }
  .done .timer { font-weight: 700; color: var(--ink); }
  .lens .timer { color: var(--amber); }
  .failed .timer { font-weight: 700; color: var(--red); }
  .note { text-align: right; }
  .note b { display: block; font-size: 23px; line-height: 27px; font-weight: 700; letter-spacing: -.4px; }
  .note span { font-size: 19px; line-height: 24px; color: var(--soft); }
  .note p { font-size: 18px; line-height: 26px; } .note p :is(b, span) { display: inline; font-size: inherit; line-height: inherit; } .note p span { margin-left: .3em; }
  .lens .note b { color: var(--amber); }
  .segments { display: flex; gap: 5px; margin-top: 7px; }
  .segments i { flex: 1; height: 9px; background: #26272C; }
  .segments .ok { background: #A1A1AA; } .lens .segments .ok { background: var(--amber); } .segments .bad { background: var(--red); }
  .facts { display: flex; justify-content: space-between; margin-top: 8px; font-size: 21px; line-height: 28px; }
  .tokens { color: var(--soft); }
  .source { margin-top: 1px; font-size: 18px; line-height: 24px; color: var(--soft); }
  footer { position: absolute; left: 0; right: 0; bottom: 14px; height: 46px; display: flex; flex-direction: column; justify-content: center; text-align: center; font-size: 17px; line-height: 23px; color: var(--quiet); }
</style><body>
  ${CORNERS}
  <div class="top">${BRAND}<h1>${escapeHtml(title)}</h1><span class="scope">${escapeHtml(scope)}</span>
    <div class="specs">${specs.map((spec) => `<span>${escapeHtml(spec)}</span>`).join("")}</div></div>
  <main style="${lowBars ? `--chip:2px;--chip-height:${lowBars - 2}px;--chip-font:15px;--stamp:${lowBars}px;--stamp-font:20px` : "--chip:48px;--chip-height:34px;--chip-font:17px;--stamp:66px;--stamp-font:24px"}">${lanes.map(laneHtml).join("")}</main>
  <footer>${[footer].flat().map((line) => `<p>${escapeHtml(line)}</p>`).join("")}</footer>
</body></html>`;
}

/** Runs in the page: decode the screenshots once, then expose setTime(tMs), a pure function of time. */
async function setup({ lanes, frames, screen, total, unit, colors, resultMs }) {
  const clamp01 = (value) => Math.min(Math.max(value, 0), 1);
  const latest = (list, t) => list.findLast((item) => t >= item.at);

  /** Scale to the phone in halving passes, so small UI text stays sharp, then apply DESIGN.md's screenshot tone. */
  async function prepare(src, width, height) {
    const image = new Image();
    image.src = src;
    await image.decode();
    let source = image;
    let [w, h] = [image.naturalWidth, image.naturalHeight];
    const resize = (nextW, nextH) => {
      const canvas = new OffscreenCanvas(nextW, nextH);
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(source, 0, 0, nextW, nextH);
      [source, w, h] = [canvas, nextW, nextH];
    };
    while (w / 2 > width) resize(Math.round(w / 2), Math.round(h / 2));
    resize(width, height);
    const mono = new OffscreenCanvas(width, height);
    const ctx = mono.getContext("2d");
    ctx.filter = "grayscale(1)";
    ctx.drawImage(source, 0, 0);
    const image2d = ctx.getImageData(0, 0, width, height);
    const { data } = image2d;
    let light = 0;
    for (let i = 0; i < data.length; i += 4) light += data[i];
    if (light / (data.length / 4) > 128) {
      for (let i = 0; i < data.length; i++) if (i % 4 !== 3) data[i] = data[i] * 1.08 - 0.3 * 255;
      ctx.putImageData(image2d, 0, 0);
    }
    return { natural: source, mono };
  }

  const [{ width, height }] = document.querySelectorAll("canvas");
  const images = await Promise.all(frames.map((src) => prepare(src, width, height)));
  const scale = width / screen.width;

  function strokeCased(ctx, path, color, lineWidth) {
    for (const [w, style] of [[lineWidth + 2.5, colors.stage], [lineWidth, color]]) {
      ctx.lineWidth = w;
      ctx.strokeStyle = style;
      ctx.stroke(path);
    }
  }

  /** Amber L-corners on a predicted box. They close in on it like a focus lock. */
  function drawBox(ctx, bbox, age) {
    const pull = 6 * (1 - clamp01(age / 90)) ** 2;
    const [x1, y1, x2, y2] = bbox.map((v, i) => {
      const limit = i % 2 ? height : width;
      return Math.min(Math.max(v * scale + (i < 2 ? -pull : pull), 3), limit - 3); // edge-to-edge rows keep visible corners
    });
    const arm = Math.min(15, (y2 - y1) * 0.34, (x2 - x1) * 0.34);
    const corners = new Path2D();
    for (const [x, y, sx, sy] of [[x1, y1, 1, 1], [x2, y1, -1, 1], [x1, y2, 1, -1], [x2, y2, -1, -1]]) {
      corners.moveTo(x + sx * arm, y);
      corners.lineTo(x, y);
      corners.lineTo(x, y + sy * arm);
    }
    strokeCased(ctx, corners, colors.amber, 2);
  }

  function drawTap(ctx, [px, py], color, age, miss) {
    const [x, y] = [px * scale, py * scale];
    const ripple = clamp01(age / resultMs);
    const ring = new Path2D();
    ring.arc(x, y, 13, 0, Math.PI * 2);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ring.moveTo(x + dx * 8, y + dy * 8);
      ring.lineTo(x + dx * 21, y + dy * 21);
    }
    strokeCased(ctx, ring, color, 2);
    if (miss) {
      ctx.font = `700 17px "JetBrainsMono Nerd Font", "SF Mono", monospace`;
      ctx.textAlign = x > width / 2 ? "right" : "left";
      ctx.textBaseline = "middle";
      ctx.lineWidth = 5;
      ctx.strokeStyle = colors.stage;
      const labelX = x + (x > width / 2 ? -28 : 28);
      ctx.strokeText("miss", labelX, y);
      ctx.fillStyle = color;
      ctx.fillText("miss", labelX, y);
    }
    ctx.globalAlpha *= 1 - ripple;
    const wave = new Path2D();
    wave.arc(x, y, 13 + 24 * ripple, 0, Math.PI * 2);
    strokeCased(ctx, wave, color, 1.5);
  }

  const phones = lanes.map((lane) => {
    const root = document.getElementById(lane.id);
    const $ = (selector) => root.querySelector(selector);
    return {
      lane, root, ctx: $("canvas").getContext("2d"), segments: [...root.querySelectorAll(".segments i")],
      phone: $(".phone"), scan: $(".scan"), chip: $(".chip"), chipText: $(".chip span"), dot: $(".chip i"), notice: $(".notice"), stamp: $(".stamp"),
      stuck: $(".stuck"), timer: $(".timer"), note: $(".note"), progress: $(".progress"), tokens: $(".tokens"),
    };
  });

  window.setTime = (t) => {
    for (const { lane, root, ctx, segments, ...el } of phones) {
      const done = lane.finishMs !== null && t >= lane.finishMs;
      const failed = Boolean(lane.stuck) && t >= lane.stuck.at;
      const busy = t >= 0 && !done && !failed;
      const results = lane.results.filter((result) => t >= result.at);

      ctx.drawImage(images[latest(lane.views, t).frame][lane.natural ? "natural" : "mono"], 0, 0);
      for (const mark of lane.marks) {
        if (t < mark.at || t >= mark.until) continue;
        const age = t - mark.at;
        ctx.save();
        if (Number.isFinite(mark.until)) ctx.globalAlpha = clamp01((mark.until - t) / 80);
        for (const bbox of mark.boxes ?? []) drawBox(ctx, bbox, age);
        if (mark.tap) drawTap(ctx, mark.tap, mark.miss ? colors.red : lane.id === "uilens" ? colors.amber : colors.ink, age, mark.miss);
        ctx.restore();
      }

      root.classList.toggle("done", done);
      root.classList.toggle("failed", failed);
      el.scan.style.display = el.chip.style.display = busy ? "" : "none";
      el.scan.style.top = `${((t % 1500) / 1500) * (height + 90) - 90}px`;
      el.chipText.textContent = lane.probe && t < lane.probe.at ? lane.probe.busy : lane.busy;
      if (el.notice) {
        el.notice.style.display = t >= lane.probe.at && t < lane.probe.until ? "" : "none";
        // It slides over the phone's status bar. A fade would mix the two lines of text.
        el.notice.style.transform = `translateY(${-100 * (1 - Math.min(clamp01((t - lane.probe.at) / 90), clamp01((lane.probe.until - t) / 120))) ** 2}%)`;
      }
      el.dot.style.opacity = 0.62 + 0.38 * Math.cos(t / 160);
      el.stamp.style.display = done ? "" : "none";
      if (el.stuck) el.stuck.style.display = failed ? "" : "none";
      // The rim blinks on every finished step. Only this 1 px line changes, so fast phones do not strobe.
      const flash = results.length ? 1 - clamp01((t - results.at(-1).at) / 200) : 0;
      const rim = lane.id === "uilens" ? [245, 158, 11] : [244, 244, 240];
      el.phone.style.borderColor = `rgba(${rim}, ${(lane.id === "uilens" ? 0.42 : 0.2) + 0.5 * flash})`;

      el.timer.textContent = failed ? "DNF" : `${(Math.min(Math.max(t, 0), lane.finishMs ?? Infinity) / 1000).toFixed(2)} s`;
      el.note.style.visibility = done || t >= lane.cutAt ? "" : "hidden";
      segments.forEach((segment, i) => (segment.className = i < results.length ? (results[i].ok ? "ok" : "bad") : ""));
      const misses = results.filter((result) => !result.ok).length;
      el.progress.textContent = `${results.length} / ${total} ${misses ? `· ${misses} missed` : unit}`;
      el.tokens.textContent = latest(lane.tokens, t).text;
    }
  };
  window.setTime(-1);
}

/** Text that is clipped, leaves its column or touches other text. The render fails instead of shipping it. */
function findLayoutProblems() {
  const boxes = [...document.querySelectorAll(".brand, h1, .scope, .specs span, h2, header p, .perk b, .perk span, .chip span, .notice span, .stamp span, .stamp p, .stuck b, .stuck strong, .stuck span, .timer, .note > b, .note > span, .note p, .facts span, .source, footer p, .eyebrow, .subline")]
    .filter((el) => el.textContent.trim() && el.checkVisibility({ visibilityProperty: true }))
    .map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return { text: el.textContent.trim(), box: range.getBoundingClientRect(), limit: (el.closest(".stuck div, .chip, .screen, .lane, .top") ?? document.body).getBoundingClientRect() };
    });
  const problems = boxes
    .filter(({ box, limit }) => box.left < Math.max(limit.left - 1, 40) || box.right > Math.min(limit.right + 1, innerWidth - 40) || box.bottom > innerHeight)
    .map(({ text }) => `outside: ${text}`);
  boxes.forEach((a, i) => {
    for (const b of boxes.slice(i + 1)) {
      const apartX = Math.max(a.box.left, b.box.left) - Math.min(a.box.right, b.box.right);
      const apartY = Math.max(a.box.top, b.box.top) - Math.min(a.box.bottom, b.box.bottom);
      if (apartX < 12 && apartY < -2) problems.push(`too close: ${a.text} | ${b.text}`);
    }
  });
  return problems;
}

// ------------------------------------------------------------------ encode

function startEncoder(path, fps) {
  const child = spawn(
    "ffmpeg",
    [
      "-y", "-loglevel", "error",
      "-f", "image2pipe", "-vcodec", "png", "-framerate", String(fps), "-i", "-",
      "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-preset", "medium",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
      "-movflags", "+faststart", path,
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const closed = new Promise((ok, fail) => {
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg exited with code ${code}`))));
  });
  closed.catch(() => {}); // reported by write() or finish()
  child.stdin.on("error", () => {}); // a dead encoder is reported through `closed`
  return {
    write: (png) => Promise.race([new Promise((ok) => child.stdin.write(png, (error) => !error && ok())), closed]),
    finish: () => (child.stdin.end(), closed),
    kill: () => child.kill(),
  };
}

// ------------------------------------------------------------------ main

/** Open a race or a card in its own page, check its layout, and work out how long it stays on screen. */
async function openScene(browser, scene, startMs, maxMs) {
  const { lanes = [], leadMs = LEAD_MS, holdMs = HOLD_MS } = scene;
  const endOf = (lane) => lane.finishMs ?? lane.stuck.at;
  const lastMs = Math.max(0, ...lanes.map(endOf));
  const lengthMs = Math.min(scene.lengthMs ?? leadMs + lastMs + holdMs, maxMs);
  for (const lane of lanes) {
    // A phone the video cannot wait for shows its real finish time near the end instead.
    if (endOf(lane) > lengthMs - leadMs) lane.cutAt = lengthMs - leadMs - holdMs;
  }

  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1 });
  if (scene.card) {
    await page.setContent(buildCardHtml(scene.card));
    await page.evaluate(setupCard, lengthMs);
  } else {
    await page.setContent(buildHtml(scene));
    await page.evaluate(setup, { lanes, frames: scene.frames, screen: scene.screen, total: scene.total, unit: scene.unit, colors: COLORS, resultMs: RESULT_MS });
  }
  const show = (t) => page.evaluate((ms) => void window.setTime(ms), t);
  const checkpoints = lanes.flatMap((lane) => [...lane.results.map((result) => result.at), lane.stuck?.at ?? 0, lane.probe ? (lane.probe.at + lane.probe.until) / 2 : 0]);
  for (const t of [-1, ...checkpoints, lastMs - 1, lastMs]) {
    await show(t);
    const problems = await page.evaluate(findLayoutProblems);
    if (problems.length) throw new Error(`${scene.title ?? "Card"}, layout at ${Math.round(t)} ms: ${problems.join("; ")}`);
  }
  return { ...scene, page, show, startMs, leadMs, lengthMs, settledMs: startMs + leadMs + lastMs + SETTLE_MS };
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      mode: { type: "string", default: "stack" },
      seed: { type: "string", default: "50001" },
      stack: { type: "string", default: join(ROOT, "runs/bench-mobile-stack.json") },
      race: { type: "string", default: join(ROOT, "runs/bench-android-race.json") },
      canvas: { type: "string" },
      live: { type: "string" },
      "traces-dir": { type: "string" },
      out: { type: "string" },
      "max-seconds": { type: "string" },
      fps: { type: "string", default: "30" },
      still: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (args.help) return console.log(USAGE);
  const build = {
    stack: stackRace,
    "android-vlm": androidVlmRace,
    "mobile-canvas": mobileCanvasRace,
    "standard-vs-custom": standardVsCustom,
    wayfare: wayfareRace,
    "wayfare-standard-vs-custom": wayfareStandardVsCustom,
  }[args.mode];
  if (!build) throw new Error(`Unknown --mode ${args.mode}. Use ${Object.keys(DEFAULT_OUT).join(", ")}.`);
  const fps = Number(args.fps);
  const maxSeconds = Number(args["max-seconds"] ?? DEFAULT_MAX_SECONDS[args.mode]);
  if (!Number.isInteger(fps) || fps < 1) throw new Error(`--fps must be a positive integer, got ${args.fps}`);
  if (!(maxSeconds > 0)) throw new Error(`--max-seconds must be a positive number, got ${args["max-seconds"]}`);
  if (args.still !== undefined && !(Number(args.still) >= 0 && args.out)) throw new Error("--still needs a video time in seconds and an --out PNG");
  const out = resolve(args.out ?? join(ROOT, DEFAULT_OUT[args.mode]));
  const partial = `${out}.partial.mp4`;
  mkdirSync(dirname(out), { recursive: true });

  const browser = await chromium.launch();
  let encoder;
  try {
    const built = await build({
      browser,
      stackPath: resolve(args.stack),
      racePath: resolve(args.race),
      canvasPath: args.canvas && resolve(args.canvas),
      livePath: args.live && resolve(args.live),
      tracesDir: args["traces-dir"] && resolve(args["traces-dir"]),
      seed: Number(args.seed),
    });
    const scenes = [];
    let videoMs = 0;
    for (const scene of [built].flat()) {
      scenes.push(await openScene(browser, scene, videoMs, maxSeconds * 1000 - videoMs));
      videoMs += scenes.at(-1).lengthMs;
    }
    const show = async (at) => {
      const scene = scenes.findLast(({ startMs }) => at >= startMs);
      await scene.show(at - scene.startMs - scene.leadMs);
      return scene;
    };

    if (args.still !== undefined) {
      const { page } = await show(Number(args.still) * 1000);
      writeFileSync(out, await page.screenshot({ type: "png" }));
      return console.log(relative(process.cwd(), out));
    }

    encoder = startEncoder(partial, fps);
    const startedAt = Date.now();
    const totalFrames = Math.round((videoMs / 1000) * fps);
    let png;
    for (let frame = 0, still = false; frame < totalFrames; frame++) {
      const at = (frame * 1000) / fps;
      if (!still) {
        const { page } = await show(at);
        png = await page.screenshot({ type: "png" });
        still = at >= scenes.at(-1).settledMs;
      }
      await encoder.write(png);
    }
    await encoder.finish();
    renameSync(partial, out);
    for (const { title, lanes = [], startMs, lengthMs } of scenes) {
      if (scenes.length > 1) console.log(`${seconds(startMs)} to ${seconds(startMs + lengthMs)}: ${title ?? "card"}`);
      for (const lane of lanes) console.log(`  ${lane.name}: ${lane.finishMs === null ? "did not finish" : seconds(lane.finishMs)}, ${lane.tokens.at(-1).text}`);
    }
    console.log(
      `${relative(process.cwd(), out)}: ${totalFrames} frames at ${fps} fps, ${(totalFrames / fps).toFixed(2)} s, ` +
        `${(statSync(out).size / 1e6).toFixed(2)} MB, rendered in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`,
    );
  } finally {
    encoder?.kill();
    rmSync(partial, { force: true });
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
