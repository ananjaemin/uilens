#!/usr/bin/env node
/**
 * Live Android 16 benchmark of persistent scrcpy-server H.264 stream + uilens CPU ONNX:
 *  Part A: Standard Android Settings (5 screens) -> updates runs/bench-mobile-stack.json with uilensStream
 *  Part B: Custom <canvas> Android App (com.uilens.pulseflow, 8 live taps) -> updates runs/bench-android-custom-live.json
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve, dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { UiLensEngine } from "../packages/runtime/dist/index.js";
import { AndroidScreenStream } from "./lib/android-stream.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");
const ADB = process.env.ADB_BIN || join(process.env.HOME || "", "Library/Android/sdk/platform-tools/adb");
const SERIAL = process.argv[2] || "emulator-5556";

const round = (v, d = 1) => Number(v.toFixed(d));
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
};
const adb = async (args) => (await execFileAsync(ADB, ["-s", SERIAL, ...args], { encoding: "utf8" })).stdout;

async function benchSettingsStream(stream) {
  console.log("=== Part A: Standard Android Settings (scrcpy-stream + android-lens) ===");
  const engine = await UiLensEngine.load(join(ROOT, "runs/android-lens"), { threads: 4 });
  const actions = [
    { id: "settings-main", intent: "android.settings.SETTINGS" },
    { id: "display", intent: "android.settings.DISPLAY_SETTINGS" },
    { id: "sound", intent: "android.settings.SOUND_SETTINGS" },
    { id: "accessibility", intent: "android.settings.ACCESSIBILITY_SETTINGS" },
    { id: "wireless", intent: "android.settings.WIRELESS_SETTINGS" },
  ];

  // Warmup on a different screen so actions[0] triggers a real screen transition
  await adb(["shell", "am", "start", "-W", "-a", "android.settings.INTERNAL_STORAGE_SETTINGS"]);
  await new Promise((r) => setTimeout(r, 700));
  await engine.observe(stream.getLatestFrame());

  const screens = [];
  for (const act of actions) {
    const seqBeforeNav = stream.frameSeq;
    await adb(["shell", "am", "start", "-W", "-a", act.intent]);
    const tFresh = performance.now();
    await stream.waitForNextFrame(1500, seqBeforeNav);
    const frameDeliveryMs = round(performance.now() - tFresh);
    await new Promise((r) => setTimeout(r, 900));

    const latestSamples = [];
    let elemCount = 0;
    for (let rep = 0; rep < 5; rep++) {
      const t0 = performance.now();
      const latest = stream.getLatestFrame();
      const res0 = await engine.observe(latest);
      latestSamples.push(round(performance.now() - t0));
      elemCount = res0.elements.length;
    }

    const row = {
      id: act.id,
      latestObserveMs: median(latestSamples),
      frameDeliveryMs,
      totalMs: round(median(latestSamples) + frameDeliveryMs),
      elements: elemCount,
    };
    screens.push(row);
    console.log(
      `  ${row.id}: stream-in-RAM observe=${row.latestObserveMs}ms (delivery=${row.frameDeliveryMs}ms, n=${row.elements})`
    );
  }
  await engine.close();
  return {
    capture: "persistent scrcpy-server H.264 stream (max_size=640, 30 fps) -> ffmpeg MJPEG",
    latestObserveMs: { median: median(screens.map((s) => s.latestObserveMs)) },
    frameDeliveryMs: { median: median(screens.map((s) => s.frameDeliveryMs)) },
    totalMs: { median: median(screens.map((s) => s.totalMs)) },
    screens,
  };
}

async function benchPulseFlowStream(stream, seed = 50001) {
  console.log("\n=== Part B: Custom <canvas> Android App (com.uilens.pulseflow, scrcpy-stream + mobile-canvas-lens) ===");
  const wmSize = (await adb(["shell", "wm", "size"])).trim();
  const m = /(\d+)x(\d+)/.exec(wmSize);
  const width = m ? Number(m[1]) : 1344;
  const height = m ? Number(m[2]) : 2992;

  await adb(["shell", "am", "force-stop", "com.uilens.pulseflow"]);
  await adb(["shell", "am", "start", "-W", "-n", "com.uilens.pulseflow/.MainActivity", "--es", "url", `http://127.0.0.1:4176/?seed=${seed}`]);
  await new Promise((r) => setTimeout(r, 1400));

  const engine = await UiLensEngine.load(join(ROOT, "runs/mobile-canvas-lens"), { threads: 4 });
  const warmNorm = await sharp(stream.getLatestFrame()).resize(390, 844, { fit: "fill" }).jpeg({ quality: 92 }).toBuffer();
  await engine.observe(warmNorm);

  const steps = [];
  const tRunStart = performance.now();
  let lastTappedCenter = null;
  let lastTappedRole = null;
  const sx = width / 390;
  const sy = height / 844;

  const observeLatest = async () => {
    const t0 = performance.now();
    const frame = stream.getLatestFrame();
    const norm = await sharp(frame).resize(390, 844, { fit: "fill" }).jpeg({ quality: 92 }).toBuffer();
    const { elements } = await engine.observe(norm);
    return { elements, observeMs: round(performance.now() - t0) };
  };

  for (let step = 0; step < 8; step++) {
    let waitMs = 0;
    let obs = await observeLatest();
    let polls = 1;

    if (lastTappedCenter) {
      const tw = performance.now();
      while (performance.now() - tw < 1500) {
        const cand = obs.elements.find((el) => el.states.includes("active_selected"));
        if (cand) {
          const cx = Math.round(cand.center[0] * sx);
          const cy = Math.round(cand.center[1] * sy);
          const dist = Math.hypot(cx - lastTappedCenter[0], cy - lastTappedCenter[1]);
          if (dist > 80 || cand.role !== lastTappedRole) break;
        }
        await new Promise((r) => setTimeout(r, 25));
        obs = await observeLatest();
        polls += 1;
      }
      waitMs = round(performance.now() - tw);
    }

    const active = obs.elements.find((el) => el.states.includes("active_selected"));
    const pick = active ?? obs.elements.find((el) => ["card", "checkbox_toggle", "button"].includes(el.role));
    if (!pick) throw new Error(`Step ${step + 1}: no element detected`);

    const tapX = Math.round(pick.center[0] * sx);
    const tapY = Math.round(pick.center[1] * sy);
    const repeated =
      lastTappedCenter != null &&
      Math.hypot(tapX - lastTappedCenter[0], tapY - lastTappedCenter[1]) <= 80 &&
      pick.role === lastTappedRole;

    const tTap = performance.now();
    await adb(["shell", "input", "tap", String(tapX), String(tapY)]);
    const tapMs = round(performance.now() - tTap);

    steps.push({
      step: step + 1,
      streamConfirmWaitMs: waitMs,
      polls,
      observeMs: obs.observeMs,
      tapMs,
      stepTotalMs: round(waitMs + obs.observeMs + tapMs),
      usedFallback: !active,
      repeatedTarget: repeated,
      target: {
        role: pick.role,
        states: pick.states,
        score: round(pick.score, 4),
        center: [tapX, tapY],
      },
      detectedCount: obs.elements.length,
    });
    lastTappedCenter = [tapX, tapY];
    lastTappedRole = pick.role;
    console.log(
      `  Step ${step + 1}/8: confirmWait=${waitMs}ms (${polls} polls) observe=${obs.observeMs}ms tap=${tapMs}ms | ` +
      `${pick.role}@(${tapX},${tapY}) [${pick.states.join(",")}] score=${pick.score.toFixed(2)} (n=${obs.elements.length})`
    );
  }

  // Wait for final DEPLOYED 8/8 state (0 active_selected left)
  const tf = performance.now();
  let finalActive = 1;
  while (performance.now() - tf < 1500) {
    const fObs = await observeLatest();
    finalActive = fObs.elements.filter((e) => e.states.includes("active_selected")).length;
    if (finalActive === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const totalWallMs = round(performance.now() - tRunStart);
  await engine.close();

  const repeated = steps.filter((s) => s.repeatedTarget).length;
  console.log(
    `  PulseFlow stream DONE: wall=${totalWallMs}ms, observe median=${median(steps.map((s) => s.observeMs))}ms ` +
    `(total ${round(steps.reduce((a, s) => a + s.observeMs, 0))}ms), finalActive=${finalActive}, repeated=${repeated}`
  );
  return {
    capture: "persistent scrcpy-server H.264 stream (max_size=640, 30 fps) -> ffmpeg MJPEG",
    stepsAttempted: steps.length,
    fallbacks: steps.filter((s) => s.usedFallback).length,
    repeatedTargets: repeated,
    medianStreamConfirmWaitMs: median(steps.slice(1).map((s) => s.streamConfirmWaitMs)),
    medianObserveMs: median(steps.map((s) => s.observeMs)),
    medianTapMs: median(steps.map((s) => s.tapMs)),
    totalObserveMs: round(steps.reduce((a, s) => a + s.observeMs, 0)),
    totalWallMs,
    finalActiveCount: finalActive,
    completedCleanly: finalActive === 0 && repeated === 0 && steps.every((s) => !s.usedFallback),
    steps,
  };
}

async function main() {
  const stream = new AndroidScreenStream({ serial: SERIAL, maxSize: 640, maxFps: 30, port: 27199, scid: "2b" });
  await stream.start();
  try {
    const settingsStream = await benchSettingsStream(stream);
    const pulseFlowStream = await benchPulseFlowStream(stream, 50001);

    const stackPath = join(ROOT, "runs/bench-mobile-stack.json");
    if (existsSync(stackPath)) {
      const stack = JSON.parse(readFileSync(stackPath, "utf8"));
      stack.summary.uilensStream = {
        latestObserveMs: settingsStream.latestObserveMs,
        frameDeliveryMs: settingsStream.frameDeliveryMs,
        totalMs: settingsStream.totalMs,
        note: "Persistent scrcpy-server H.264 stream (max_size=640, 30 fps) -> ffmpeg MJPEG + uilens CPU ONNX; eliminates ~224 ms one-shot adb screencap PNG overhead.",
      };
      stack.uilensStreamScreens = settingsStream.screens;
      writeFileSync(stackPath, JSON.stringify(stack, null, 2) + "\n");
      console.log(`\nUpdated ${stackPath}`);
    }

    const customPath = join(ROOT, "runs/bench-android-custom-live.json");
    if (existsSync(customPath)) {
      const custom = JSON.parse(readFileSync(customPath, "utf8"));
      custom.uilensStreamLive = pulseFlowStream;
      writeFileSync(customPath, JSON.stringify(custom, null, 2) + "\n");
      console.log(`Updated ${customPath}`);
    }
  } finally {
    await stream.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
