#!/usr/bin/env node
/**
 * Live Android benchmark on Wayfare (demos/map-booking), shown by the com.uilens.pulseflow WebView app:
 * uilens reads frames from a persistent scrcpy stream and taps the active target until none is left.
 *
 * A clean run is 7 taps, no repeated target, and no active target on a final adb screenshot. The run
 * exits with 1 otherwise. Everything in the report is measured in this run.
 *
 * Run with --help for the options and the setup.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { UiLensEngine } from "../packages/runtime/dist/index.js";
import { AndroidScreenStream } from "./lib/android-stream.mjs";

const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");
const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADB = process.env.ADB_BIN || join(process.env.HOME || "", "Library/Android/sdk/platform-tools/adb");

const USAGE = `Usage:
  node demos/map-booking/server.mjs &                 # serves Wayfare on port 4177
  adb -s emulator-5556 reverse tcp:4177 tcp:4177
  node benchmarks/bench-android-wayfare-live.mjs --serial emulator-5556

Needs the com.uilens.pulseflow app on the emulator (demos/android-pulseflow), scrcpy and ffmpeg.

Options:
  --serial <id>              default: emulator-5556
  --url <url>                default: http://127.0.0.1:4177/?seed=50001
  --seed <n>                 replaces the seed in --url (default: 50001)
  --model-dir <dir>          default: runs/map-booking-lens
  --threads <n>              CPU threads for uilens (default: 4)
  --max-steps <n>            most taps before giving up (default: 10)
  --a11y-probe               also run \`uiautomator dump\` on the opening screen and report what it returns
  --save-initial-png <path>  full-size screenshot before the first tap
  --save-final-png <path>    full-size screenshot after the last tap
  --out <file>               default: runs/bench-android-wayfare-live.json
  --help

Environment:
  ADB_BIN, SCRCPY_SERVER_PATH    optional paths, when the tools are not in their usual places`;

const APP = "com.uilens.pulseflow";
const LENS_W = 390;
const LENS_H = 844;
const EXPECTED_TAPS = 7;
const DEFAULT_SEED = "50001";
const LAUNCH_SETTLE_MS = 1500;
const POLL_MS = 25;
const NEXT_TARGET_TIMEOUT_MS = 1500;
const DONE_HOLD_MS = 300; // the screen counts as finished once no target has shown for this long
const SAME_TARGET_PX = 80;
const DUMP_PATH = "/sdcard/uilens-wayfare-dump.xml";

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

function positiveInt(name, value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`--${name} must be a positive integer, got ${value}`);
  return number;
}

// ------------------------------------------------------------------ device

function openDevice(serial) {
  const adb = async (args, encoding = "utf8") =>
    (await execFileAsync(ADB, ["-s", serial, ...args], { encoding, maxBuffer: 32 * 1024 * 1024 })).stdout;
  const shell = async (...args) => (await adb(["shell", ...args])).trim();
  return {
    shell,
    screencap: () => adb(["exec-out", "screencap", "-p"], "buffer"),
    tap: (x, y) => shell("input", "tap", String(x), String(y)),
    async info() {
      const size = [...(await shell("wm", "size")).matchAll(/(\d+)x(\d+)/g)].at(-1); // an override size comes last
      if (!size) throw new Error("Could not read the screen size from `wm size`.");
      return {
        model: await shell("getprop", "ro.product.model"),
        android: await shell("getprop", "ro.build.version.release"),
        apiLevel: Number(await shell("getprop", "ro.build.version.sdk")),
        resolution: { width: Number(size[1]), height: Number(size[2]) },
      };
    },
    async launch(url) {
      await shell("am", "force-stop", APP);
      // The device shell parses this line again, so the URL needs its own quotes.
      await shell("am", "start", "-W", "-n", `${APP}/.MainActivity`, "--es", "url", `'${url.replaceAll("'", "%27")}'`);
      await sleep(LAUNCH_SETTLE_MS);
    },
  };
}

/** What `uiautomator dump` returns for the screen right now. It reports nodes as they are and draws no conclusion. */
async function probeA11y(device) {
  const { parseAndroidXml } = await import("../packages/capture/dist/android-xml.js");
  const started = performance.now();
  // A failed dump keeps the old file and still exits with 0, so remove it first.
  await device.shell("rm", "-f", DUMP_PATH);
  await device.shell("uiautomator", "dump", DUMP_PATH);
  const xml = await device.shell("cat", DUMP_PATH);
  const dumpMs = round(performance.now() - started);
  await device.shell("rm", "-f", DUMP_PATH);

  const flatten = (nodes) => nodes.flatMap(({ children, ...node }) => [node, ...flatten(children)]);
  const nodes = flatten(parseAndroidXml(xml)).filter((node) => node.pkg === APP);
  if (!nodes.length) throw new Error(`uiautomator returned no ${APP} nodes. Is the app in the foreground?`);
  return {
    command: "adb shell uiautomator dump",
    dumpMs,
    appNodes: nodes.length,
    // The WebView itself is the page, not a control on it.
    interactiveNodes: nodes.filter((node) => (node.clickable || node.checkable) && node.cls !== "WebView").length,
    nodes: nodes.map(({ cls, id, text, desc, bounds, clickable, checkable }) => ({ cls, id, text, desc, bounds, clickable, checkable })),
  };
}

// ------------------------------------------------------------------ tap loop

async function observe(engine, image) {
  const started = performance.now();
  const frame = await sharp(image).resize(LENS_W, LENS_H, { fit: "fill" }).png().toBuffer();
  const { elements } = await engine.observe(frame);
  const endedAt = performance.now();
  // Elements arrive sorted by score, so the first active one is the most confident.
  const active = elements.filter((el) => el.states.includes("active_selected"));
  return { elements, active, started, endedAt, observeMs: round(endedAt - started) };
}

async function playRide({ device, stream, engine, resolution, maxSteps }) {
  const sx = resolution.width / LENS_W;
  const sy = resolution.height / LENS_H;
  const toScreen = (el) => ({
    role: el.role,
    states: el.states,
    score: round(el.score, 4),
    center: [Math.round(el.center[0] * sx), Math.round(el.center[1] * sy)],
    bbox: el.bbox.map((v, i) => Math.round(v * (i % 2 ? sy : sx))),
  });
  const isSame = (a, b) => a.role === b.role && Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) <= SAME_TARGET_PX;

  /** Polls the stream until it shows a target other than `last`, no target, or `last` for too long. */
  async function nextTarget(last) {
    const started = performance.now();
    let emptySince = null;
    for (let polls = 1; ; polls++) {
      const seen = await observe(engine, stream.getLatestFrame());
      const waitMs = round(seen.started - started);
      if (seen.active.length) {
        emptySince = null;
        const target = toScreen(seen.active[0]);
        const repeated = last !== null && isSame(target, last);
        if (!repeated || performance.now() - started > NEXT_TARGET_TIMEOUT_MS) return { target, repeated, seen, waitMs, polls };
      } else {
        emptySince ??= seen.endedAt;
        if (performance.now() - emptySince >= DONE_HOLD_MS) return { target: null, finishedAt: emptySince };
      }
      await sleep(POLL_MS);
    }
  }

  const steps = [];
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
    const { target, repeated, seen, waitMs, polls } = next;

    const tapStarted = performance.now();
    await device.tap(...target.center);
    const tapMs = round(performance.now() - tapStarted);
    steps.push({
      step: steps.length + 1,
      streamConfirmWaitMs: waitMs,
      polls,
      observeMs: seen.observeMs,
      tapMs,
      stepTotalMs: round(waitMs + seen.observeMs + tapMs),
      repeatedTarget: repeated,
      target,
      detectedCount: seen.elements.length,
      elements: seen.elements.map(toScreen),
    });
    last = target;
    console.log(
      `Step ${steps.length}/${EXPECTED_TAPS}: confirmWait=${waitMs}ms (${polls} polls) observe=${seen.observeMs}ms tap=${tapMs}ms | ` +
        `${target.role}@(${target.center}) score=${target.score.toFixed(2)} (n=${seen.elements.length})${repeated ? " REPEATED" : ""}`,
    );
  }
  return { steps, streamFinished: finishedAt !== null, totalWallMs: round((finishedAt ?? performance.now()) - runStarted) };
}

// ------------------------------------------------------------------ main

async function main() {
  const { values } = parseArgs({
    options: {
      serial: { type: "string", default: "emulator-5556" },
      url: { type: "string", default: `http://127.0.0.1:4177/?seed=${DEFAULT_SEED}` },
      seed: { type: "string" },
      "model-dir": { type: "string", default: join(ROOT, "runs/map-booking-lens") },
      threads: { type: "string", default: "4" },
      "max-steps": { type: "string", default: "10" },
      "a11y-probe": { type: "boolean", default: false },
      "save-initial-png": { type: "string" },
      "save-final-png": { type: "string" },
      out: { type: "string", default: join(ROOT, "runs/bench-android-wayfare-live.json") },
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
  const out = resolve(values.out);
  const save = (path, data) => {
    mkdirSync(dirname(resolve(path)), { recursive: true });
    writeFileSync(resolve(path), data);
  };

  const device = openDevice(values.serial);
  const deviceInfo = await device.info();
  const { resolution } = deviceInfo;

  await device.launch(url.href);
  let a11yProbe = null;
  if (values["a11y-probe"]) {
    a11yProbe = await probeA11y(device);
    console.log(`a11y probe: ${a11yProbe.appNodes} app nodes, ${a11yProbe.interactiveNodes} interactive`);
    await device.launch(url.href); // a fresh app, so the probe cannot slow the timed run
  }

  const engine = await UiLensEngine.load(modelDir, { threads });
  const stream = new AndroidScreenStream({ serial: values.serial, maxSize: 640, maxFps: 30, port: 27199, scid: "2b" });
  let ride;
  let finalActive;
  try {
    await stream.start();
    // Off the clock: warm up on the opening screen, and stop early if Wayfare is not on it.
    const opening = await observe(engine, stream.getLatestFrame());
    if (values["save-initial-png"]) save(values["save-initial-png"], await device.screencap());
    if (!opening.active.length) {
      throw new Error("uilens found no active target on the opening screen. Check that the demo server and `adb reverse` are running (see --help).");
    }

    ride = await playRide({ device, stream, engine, resolution, maxSteps });

    // A second look at the end state that does not depend on the stream.
    const finalPng = await device.screencap();
    if (values["save-final-png"]) save(values["save-final-png"], finalPng);
    finalActive = (await observe(engine, finalPng)).active.length;
  } finally {
    await stream.close();
    await engine.close();
  }

  const { steps, streamFinished, totalWallMs } = ride;
  const repeatedTargets = steps.filter((step) => step.repeatedTarget).length;
  const column = (key) => steps.map((step) => step[key]);
  const report = {
    benchmark: "android-wayfare-live",
    app: {
      package: APP,
      name: "Wayfare",
      seed,
      uiType: "Android fullscreen WebView showing one <canvas>",
    },
    device: deviceInfo,
    environment: { cpu: cpus()[0]?.model ?? "unknown", platform: process.platform, node: process.version, threads },
    notes: [
      "streamConfirmWaitMs is the time from the end of one tap until the start of the observation that showed a new target. observeMs is resize plus inference on that frame.",
      "totalWallMs runs from the first observation to the first one with no active target.",
      "finalActiveCount is what uilens finds on a separate adb screenshot after the last tap.",
      "completedCleanly needs exactly the expected taps, no repeated target, and no active target on both the stream and the final screenshot.",
    ],
    ...(a11yProbe && { a11yProbe }),
    uilensStreamLive: {
      capture: "persistent scrcpy-server H.264 stream (max_size=640, 30 fps) -> ffmpeg MJPEG",
      model: publicPath(modelDir),
      modelBytes: statSync(join(modelDir, "model.onnx")).size,
      expectedTaps: EXPECTED_TAPS,
      maxSteps,
      stepsAttempted: steps.length,
      repeatedTargets,
      medianStreamConfirmWaitMs: median(column("streamConfirmWaitMs").slice(1)),
      medianObserveMs: median(column("observeMs")),
      medianTapMs: median(column("tapMs")),
      medianStepMs: median(column("stepTotalMs")),
      totalObserveMs: round(sum(column("observeMs"))),
      totalTapMs: round(sum(column("tapMs"))),
      totalWallMs,
      streamFinished,
      finalActiveCount: finalActive,
      completedCleanly: streamFinished && finalActive === 0 && repeatedTargets === 0 && steps.length === EXPECTED_TAPS,
      steps,
    },
  };
  save(out, JSON.stringify(report, null, 2) + "\n");

  const { completedCleanly, medianObserveMs } = report.uilensStreamLive;
  console.log(`\nSaved ${out}`);
  console.log(
    `${completedCleanly ? "COMPLETED" : "NOT COMPLETED"}: ${steps.length} taps (expected ${EXPECTED_TAPS}), wall=${totalWallMs}ms, ` +
      `observe median=${medianObserveMs}ms, repeated=${repeatedTargets}, finalActive=${finalActive}`,
  );
  if (!completedCleanly) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
