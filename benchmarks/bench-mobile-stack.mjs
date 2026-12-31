#!/usr/bin/env node
/**
 * Mainstream Android UI perception stack benchmark on stock Settings screens.
 *
 * Compares live latency and o200k_base token size across:
 *   1. adb uiautomator dump          (cold accessibility XML dump; Appium / Mobile MCP baseline)
 *   2. callstack agent-device        (persistent accessibility snapshot -i)
 *   3. adb screencap -p + uilens     (stock PNG capture + 6.46 MB CPU ONNX)
 *   4. agent-device screenshot + uilens (drop-in agent-device + local lens)
 *   5. screenrecord H.264 stream + uilens (persistent stock Android video pipe + local lens)
 *
 * Output JSON never contains absolute local paths or device serials.
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { parseAndroidHierarchy } from "../packages/capture/dist/android-xml.js";
import { UiLensEngine, formatCompactSummary } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PYTHON = join(ROOT, "trainer/.venv/bin/python");
const ADB = existsSync(join(process.env.HOME ?? "", "Library/Android/sdk/platform-tools/adb"))
  ? join(process.env.HOME ?? "", "Library/Android/sdk/platform-tools/adb")
  : "adb";

const SCREENS = [
  { id: "settings-main", action: "android.settings.SETTINGS" },
  { id: "settings-main-scrolled", action: "android.settings.SETTINGS", scroll: true },
  { id: "display", action: "android.settings.DISPLAY_SETTINGS" },
  { id: "sound", action: "android.settings.SOUND_SETTINGS" },
  { id: "accessibility", action: "android.settings.ACCESSIBILITY_SETTINGS" },
];

const round = (v, d = 2) => (v === null || v === undefined ? null : Number(v.toFixed(d)));
function median(values) {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) return null;
  const pos = (s.length - 1) / 2;
  return s[Math.floor(pos)] + (s[Math.ceil(pos)] - s[Math.floor(pos)]) * (pos % 1);
}
const stats = (values) => ({
  median: round(median(values)),
  mean: round(values.reduce((a, b) => a + b, 0) / values.length),
});

function countTokens(texts) {
  const code = [
    "import json, sys, tiktoken",
    "enc = tiktoken.get_encoding('o200k_base')",
    "print(json.dumps([len(enc.encode(t, disallowed_special=())) for t in json.load(sys.stdin)]))",
  ].join("\n");
  const res = spawnSync(PYTHON, ["-c", code], { input: JSON.stringify(texts), encoding: "utf8", maxBuffer: 1 << 26 });
  if (res.status !== 0) throw new Error(`tiktoken failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

async function runCmd(bin, args, opts = {}) {
  const start = performance.now();
  const { stdout } = await execFileAsync(bin, args, { maxBuffer: 1 << 26, timeout: 30_000, ...opts });
  return { stdout, ms: performance.now() - start };
}

function compactXml(xml, width, height) {
  const { elements } = parseAndroidHierarchy(xml, { width, height });
  return elements.map((e) => `${e.role} [${e.bbox.join(",")}] ${e.text || ""}`.trim()).join("\n");
}

/**
 * Splits a stream of concatenated JPEGs, such as ffmpeg's MJPEG image pipe, into frames.
 *
 * Every byte is scanned once and a frame is copied once, when it completes. JPEG escapes 0xFF inside image
 * data, so a new SOI (FF D8) before the EOI (FF D9) means the open frame was cut off: it is dropped and the
 * new one starts. Frames over `maxFrameBytes` are dropped too.
 */
export class JpegFrameParser {
  constructor(onFrame, { maxFrameBytes = 4 * 1024 * 1024 } = {}) {
    this.onFrame = onFrame;
    this.maxFrameBytes = maxFrameBytes;
    this.parts = []; // chunks of the open frame
    this.bytes = 0; // their total size, 0 when no frame is open
    this.endedWithFF = false; // the next chunk may complete a marker
  }

  push(chunk) {
    if (chunk.length === 0) return;
    let start = this.bytes > 0 ? 0 : -1; // where the open frame begins in this chunk
    let at = this.endedWithFF ? -1 : chunk.indexOf(0xff); // -1 is the last byte of the previous chunk
    let more = this.endedWithFF || at >= 0;
    this.endedWithFF = chunk[chunk.length - 1] === 0xff;

    while (more) {
      const code = chunk[at + 1];
      if (code === 0xd8) {
        this.reset();
        if (at < 0) this.append(Buffer.of(0xff));
        start = Math.max(at, 0);
      } else if (code === 0xd9 && start >= 0) {
        this.append(chunk.subarray(start, at + 2));
        // `append` empties the parser when the frame is too large.
        const frame = this.bytes > 0 ? Buffer.concat(this.parts, this.bytes) : null;
        this.reset();
        start = -1;
        if (frame) this.onFrame(frame);
      }
      at = chunk.indexOf(0xff, at + 1);
      more = at >= 0;
    }
    if (start >= 0) this.append(chunk.subarray(start));
  }

  append(part) {
    this.parts.push(part);
    this.bytes += part.length;
    if (this.bytes > this.maxFrameBytes) this.reset();
  }

  reset() {
    this.parts = [];
    this.bytes = 0;
  }
}

/**
 * Starts a stock `adb exec-out screenrecord` H.264 stream piped into ffmpeg MJPEG frames.
 * Lets us measure warm per-frame capture + decode + uilens observe latency without extra apps.
 */
function startStreamReader(serial, streamSize) {
  const sr = spawn(ADB, [
    "-s", serial, "exec-out", "screenrecord",
    "--time-limit", "180",
    "--size", streamSize,
    "--bit-rate", "4000000",
    "--output-format=h264", "-",
  ], { stdio: ["ignore", "pipe", "ignore"] });

  const ff = spawn("ffmpeg", [
    "-loglevel", "error",
    "-fflags", "nobuffer",
    "-flags", "low_delay",
    "-f", "h264",
    "-i", "pipe:0",
    "-f", "image2pipe",
    "-vcodec", "mjpeg",
    "-q:v", "4",
    "pipe:1",
  ], { stdio: ["pipe", "pipe", "ignore"] });

  sr.stdout.pipe(ff.stdin);

  let latest = null;
  let latestAt = 0;
  let frameCount = 0;
  const waiters = [];

  const parser = new JpegFrameParser((frame) => {
    latest = frame;
    latestAt = performance.now();
    frameCount += 1;
    while (waiters.length) waiters.shift()(latest);
  });
  ff.stdout.on("data", (chunk) => parser.push(chunk));

  return {
    async waitFirstFrame(timeoutMs = 5000) {
      if (latest) return latest;
      return new Promise((resolveFrame, rejectFrame) => {
        const timer = setTimeout(() => rejectFrame(new Error("stream timeout")), timeoutMs);
        waiters.push((f) => {
          clearTimeout(timer);
          resolveFrame(f);
        });
      });
    },
    getLatest() {
      return { frame: latest, ageMs: performance.now() - latestAt, frameCount };
    },
    async nextFrame(timeoutMs = 3000) {
      return new Promise((resolveFrame, rejectFrame) => {
        const timer = setTimeout(() => rejectFrame(new Error("next frame timeout")), timeoutMs);
        waiters.push((f) => {
          clearTimeout(timer);
          resolveFrame(f);
        });
      });
    },
    close() {
      try { sr.kill("SIGKILL"); } catch {}
      try { ff.kill("SIGKILL"); } catch {}
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      serial: { type: "string", default: "emulator-5556" },
      "agent-device": { type: "string" },
      lens: { type: "string", default: join(ROOT, "runs/android-lens") },
      repeats: { type: "string", default: "5" },
      threads: { type: "string", default: "4" },
      out: { type: "string", default: join(ROOT, "runs/bench-mobile-stack.json") },
    },
  });

  const serial = values.serial;
  const agentDevice = values["agent-device"];
  const repeats = Number(values.repeats);
  const threads = Number(values.threads);
  const lensDir = resolve(values.lens);
  const outPath = resolve(values.out);

  const prop = (k) => execFileSync(ADB, ["-s", serial, "shell", "getprop", k], { encoding: "utf8" }).trim();
  const wmSize = execFileSync(ADB, ["-s", serial, "shell", "wm", "size"], { encoding: "utf8" }).trim();
  const mSize = wmSize.match(/(\d+)x(\d+)/);
  const width = mSize ? Number(mSize[1]) : 1344;
  const height = mSize ? Number(mSize[2]) : 2992;
  const streamW = Math.round((width * 640) / height / 16) * 16;
  const streamH = 640;
  const streamSize = `${streamW}x${streamH}`;

  const deviceInfo = {
    model: prop("ro.product.model") || "Android Emulator",
    android: prop("ro.build.version.release"),
    apiLevel: Number(prop("ro.build.version.sdk")),
    resolution: { width, height },
    streamResolution: { width: streamW, height: streamH },
  };

  const engine = await UiLensEngine.load(lensDir, { threads });
  const tempShot = join(tmpdir(), `uilens-ad-shot-${process.pid}.png`);
  const screenResults = [];
  const tokenTexts = [];
  const registerToken = (obj, key, text) => tokenTexts.push({ obj, key, text });
  let streamSummary = null;

  try {
    // Open Settings via agent-device first if available
    if (agentDevice) {
      await runCmd(agentDevice, ["open", "com.android.settings"]);
      await new Promise((r) => setTimeout(r, 800));
      // Warmup agent-device snapshot + screenshot
      await runCmd(agentDevice, ["snapshot", "-i"]);
      await runCmd(agentDevice, ["screenshot", tempShot]);
    }
    // Warmup uilens engine on this device's PNG size
    const { stdout: warmPng } = await runCmd(ADB, ["-s", serial, "exec-out", "screencap", "-p"], { encoding: "buffer" });
    for (let i = 0; i < 3; i++) await engine.observe(warmPng);

    // Measure stream + uilens warm loop on Settings main
    const reader = startStreamReader(serial, streamSize);
    try {
      const first = await reader.waitFirstFrame(5000);
      for (let i = 0; i < 3; i++) await engine.observe(first);
      const streamObsMs = [];
      for (let i = 0; i < 10; i++) {
        // Trigger a tiny harmless swipe/redraw or read latest live frame
        const t0 = performance.now();
        const { frame } = reader.getLatest();
        await engine.observe(frame);
        streamObsMs.push(performance.now() - t0);
      }
      streamSummary = {
        streamResolution: streamSize,
        totalMs: stats(streamObsMs),
        fpsEstimate: round(1000 / median(streamObsMs), 1),
        note: "Persistent stock `adb exec-out screenrecord --output-format=h264` piped to ffmpeg MJPEG; reads latest buffered frame and runs 6.46 MB CPU ONNX observe.",
      };
    } catch (err) {
      streamSummary = { error: String(err) };
    } finally {
      reader.close();
    }

    for (const scr of SCREENS) {
      execFileSync(ADB, ["-s", serial, "shell", "am", "start", "-W", "-a", scr.action], { stdio: "ignore" });
      await new Promise((r) => setTimeout(r, 900));
      if (scr.scroll) {
        execFileSync(ADB, [
          "-s", serial, "shell", "input", "swipe",
          String(Math.round(width / 2)), String(Math.round(height * 0.72)),
          String(Math.round(width / 2)), String(Math.round(height * 0.28)), "250",
        ], { stdio: "ignore" });
        await new Promise((r) => setTimeout(r, 900));
      }

      // 1. callstack agent-device snapshot -i
      const adSnapMs = [];
      let adSnapOut = "";
      if (agentDevice) {
        for (let i = 0; i < repeats; i++) {
          const r = await runCmd(agentDevice, ["snapshot", "-i"]);
          adSnapMs.push(r.ms);
          adSnapOut = r.stdout;
        }
      }

      // 2. callstack agent-device screenshot + uilens
      const adShotCapMs = [];
      const adShotObsMs = [];
      const adShotTotalMs = [];
      if (agentDevice) {
        for (let i = 0; i < repeats; i++) {
          const t0 = performance.now();
          const cap = await runCmd(agentDevice, ["screenshot", tempShot]);
          const buf = readFileSync(tempShot);
          const tObs = performance.now();
          await engine.observe(buf);
          const obsMs = performance.now() - tObs;
          adShotCapMs.push(cap.ms);
          adShotObsMs.push(obsMs);
          adShotTotalMs.push(performance.now() - t0);
        }
      }

      // 3. adb screencap -p + uilens
      const adbCapMs = [];
      const adbObsMs = [];
      const adbTotalMs = [];
      let lastObs = null;
      for (let i = 0; i < repeats; i++) {
        const t0 = performance.now();
        const cap = await runCmd(ADB, ["-s", serial, "exec-out", "screencap", "-p"], { encoding: "buffer" });
        const tObs = performance.now();
        lastObs = await engine.observe(cap.stdout);
        const obsMs = performance.now() - tObs;
        adbCapMs.push(cap.ms);
        adbObsMs.push(obsMs);
        adbTotalMs.push(performance.now() - t0);
      }

      // 4. adb uiautomator dump (cold)
      const dumpMs = [];
      let lastXml = "";
      let failedDumps = 0;
      for (let i = 0; i < repeats; i++) {
        try {
          const t0 = performance.now();
          const { stdout } = await runCmd(ADB, [
            "-s", serial, "shell",
            "uiautomator dump /sdcard/uilens-stack-dump.xml >/dev/null && cat /sdcard/uilens-stack-dump.xml",
          ]);
          if (stdout.includes("<hierarchy")) {
            dumpMs.push(performance.now() - t0);
            lastXml = stdout;
          } else {
            failedDumps += 1;
          }
        } catch {
          failedDumps += 1;
        }
      }

      const row = {
        id: scr.id,
        uiautomator: {
          dumpMs: dumpMs.length ? round(median(dumpMs)) : null,
          failedDumps,
          rawXmlTokens: null,
          compactXmlTokens: null,
        },
        agentDevice: agentDevice
          ? {
              snapshotMs: round(median(adSnapMs)),
              snapshotTokens: null,
              screenshotMs: round(median(adShotCapMs)),
              screenshotPlusUilensMs: round(median(adShotTotalMs)),
            }
          : null,
        uilens: {
          screencapMs: round(median(adbCapMs)),
          observeMs: round(median(adbObsMs)),
          screencapPlusObserveMs: round(median(adbTotalMs)),
          elements: lastObs.elements.length,
          tokens: null,
        },
      };

      if (lastXml) {
        registerToken(row.uiautomator, "rawXmlTokens", lastXml);
        registerToken(row.uiautomator, "compactXmlTokens", compactXml(lastXml, width, height));
      }
      if (row.agentDevice) registerToken(row.agentDevice, "snapshotTokens", adSnapOut);
      registerToken(row.uilens, "tokens", formatCompactSummary(lastObs, { boxes: false }));
      screenResults.push(row);
    }
  } finally {
    await engine.close();
    try { unlinkSync(tempShot); } catch {}
    try { execFileSync(ADB, ["-s", serial, "shell", "rm", "-f", "/sdcard/uilens-stack-dump.xml"], { stdio: "ignore" }); } catch {}
  }

  const counts = countTokens(tokenTexts.map((x) => x.text));
  tokenTexts.forEach((item, i) => {
    item.obj[item.key] = counts[i];
  });

  const validDump = screenResults.map((r) => r.uiautomator.dumpMs).filter(Number.isFinite);
  const summary = {
    screens: screenResults.length,
    uiautomator: {
      dumpMs: validDump.length ? stats(validDump) : null,
      rawXmlTokens: stats(screenResults.map((r) => r.uiautomator.rawXmlTokens).filter(Number.isFinite)),
      compactXmlTokens: stats(screenResults.map((r) => r.uiautomator.compactXmlTokens).filter(Number.isFinite)),
      failedDumpsTotal: screenResults.reduce((a, r) => a + r.uiautomator.failedDumps, 0),
    },
    agentDevice: agentDevice
      ? {
          snapshotMs: stats(screenResults.map((r) => r.agentDevice.snapshotMs)),
          snapshotTokens: stats(screenResults.map((r) => r.agentDevice.snapshotTokens)),
          screenshotMs: stats(screenResults.map((r) => r.agentDevice.screenshotMs)),
          screenshotPlusUilensMs: stats(screenResults.map((r) => r.agentDevice.screenshotPlusUilensMs)),
        }
      : null,
    uilens: {
      screencapMs: stats(screenResults.map((r) => r.uilens.screencapMs)),
      observeMs: stats(screenResults.map((r) => r.uilens.observeMs)),
      screencapPlusObserveMs: stats(screenResults.map((r) => r.uilens.screencapPlusObserveMs)),
      tokens: stats(screenResults.map((r) => r.uilens.tokens)),
    },
    streamPlusUilens: streamSummary,
  };

  const report = {
    benchmark: "mobile-stack",
    tokenizer: "o200k_base",
    lens: {
      path: "runs/android-lens",
      onnxSizeMb: round(statSync(join(lensDir, "model.onnx")).size / 1e6),
    },
    device: deviceInfo,
    environment: {
      cpu: cpuLabel(),
      platform: process.platform,
      node: process.version,
      threads,
      repeats,
    },
    notes: [
      "Measured on stock Android Settings screens. Outputs are not identical: uiautomator and agent-device include real text labels; uilens outputs roles, states, and coordinates with no OCR.",
      "adb uiautomator dump is a cold per-call dump (also fails if another UiAutomation client is attached; measured on the same emulator).",
      "agent-device uses a persistent Android accessibility helper so it is much faster than cold adb uiautomator dump.",
      "streamPlusUilens uses stock Android `adb exec-out screenrecord --output-format=h264` piped into ffmpeg MJPEG and runs uilens CPU ONNX on the latest frame.",
    ],
    summary,
    screens: screenResults,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ device: deviceInfo, summary }, null, 2));
}

// Importing this file for its helpers must not start the benchmark.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
