#!/usr/bin/env node
/**
 * iOS UI perception stack benchmark on five stock Settings screens of a live simulator.
 *
 * Compares latency and o200k_base token size across:
 *   1. agent-device snapshot -i          (accessibility tree)
 *   2. simctl screenshot + uilens        (stock PNG capture + CPU ONNX)
 *   3. agent-device screenshot + uilens  (drop-in agent-device + local lens)
 *   4. maestro hierarchy                 (only with --maestro)
 *
 * Output JSON never contains UDIDs, absolute local paths or the exact chip. Run with --help for the options.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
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
  node benchmarks/bench-ios-stack.mjs [--udid <id>]

Needs a booted iOS Simulator that no other agent-device session is using.

Options:
  --udid <id>            default: the first booted simulator
  --lens <dir>           default: runs/ios-lens
  --repeats <n>          runs per stack and screen (default: 5)
  --threads <n>          CPU threads for uilens (default: 4)
  --agent-device <bin>   default: agent-device on PATH, else the 0.22.0 executable in the npx cache
  --maestro              also time \`maestro hierarchy\` (~/.maestro/bin/maestro)
  --out <file>           default: runs/bench-ios-stack.json
  --help`;

const SETTINGS = "com.apple.Preferences";
const CHANGE_TIMEOUT_MS = 6000;
// Rows are found by identifier first, so this works in any language. Labels are a fallback for older iOS versions.
const ROWS = {
  general: { ids: ["com.apple.settings.general"], labels: ["General", "일반"], url: "App-Prefs:General" },
  accessibility: { ids: ["com.apple.settings.accessibility"], labels: ["Accessibility", "손쉬운 사용"], url: "App-Prefs:ACCESSIBILITY" },
  camera: { ids: ["com.apple.settings.camera"], labels: ["Camera", "카메라"], url: "App-Prefs:CAMERA" },
  siri: { ids: ["com.apple.settings.siri"], labels: ["Siri"], url: "App-Prefs:SIRI" },
  display: { ids: ["com.apple.settings.displayAndBrightness"], labels: ["Display & Brightness", "디스플레이 및 밝기"], url: "App-Prefs:DISPLAY" },
};
const SCREENS = [
  { id: "settings-main" },
  { id: "settings-main-scrolled", scroll: true },
  { id: "general", rows: ["general"] },
  { id: "accessibility", rows: ["accessibility"] },
  { id: "display-or-camera", rows: ["camera", "display", "siri"] },
];

const round = (v, d = 2) => (v === null || v === undefined ? null : Number(v.toFixed(d)));
function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
const stats = (values) => {
  const valid = values.filter(Number.isFinite);
  return valid.length ? { median: round(median(valid)), mean: round(valid.reduce((a, b) => a + b, 0) / valid.length) } : null;
};

function publicPath(path) {
  const inside = relative(ROOT, path);
  return inside.startsWith("..") ? basename(path) : inside;
}

function findJavaHome() {
  const hasJava = (home) => Boolean(home) && existsSync(join(home, "bin/java"));
  if (hasJava(process.env.JAVA_HOME)) return process.env.JAVA_HOME;
  try {
    const home = execFileSync("/usr/libexec/java_home", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (hasJava(home)) return home;
  } catch {}
  const asdf = join(homedir(), ".asdf/installs/java");
  return [
    ...(existsSync(asdf) ? readdirSync(asdf).sort().reverse().map((name) => join(asdf, name)) : []),
    "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home",
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
  ].find(hasJava);
}

// ------------------------------------------------------------------ navigation

/** Identifies a screen by its visible nodes and where they are. The status bar clock is not in the tree. */
const signature = (nodes) =>
  nodes
    .filter((node) => node.rect && node.type !== "Image")
    .map((node) => [node.type, node.identifier ?? "", node.label ?? "", Math.round(node.rect.x), Math.round(node.rect.y)].join("|"))
    .join("\n");
const content = (nodes) => nodes.map((node) => node.identifier || node.label).filter(Boolean).sort().join("\n");

/** Waits until two snapshots in a row agree and differ from `before`. Returns null when nothing changed. */
async function settled(device, before) {
  const deadline = performance.now() + CHANGE_TIMEOUT_MS;
  let last = null;
  while (performance.now() < deadline) {
    const { nodes } = await device.nodes();
    const current = signature(nodes);
    if (nodes.length && current === last && current !== before) return nodes;
    last = current;
    await sleep(200);
  }
  return null;
}

async function openRow(device, udid, key, main) {
  const { ids, labels, url } = ROWS[key];
  const row = main.find((node) => ids.includes(node.identifier) && node.rect) ?? main.find((node) => labels.includes(node.label) && node.rect);
  const attempts = [
    ...(row?.identifier ? [() => device.run(["press", `id="${row.identifier}"`])] : []),
    ...(row ? [() => device.run(["press", ...centerOf(row.rect).map(String)])] : []),
    // Last, because recent iOS versions open the main screen for these links.
    () => runCmd("xcrun", ["simctl", "openurl", udid, url]),
  ];
  const errors = [];
  for (const attempt of attempts) {
    try {
      await attempt();
    } catch (error) {
      errors.push(error.message);
      continue;
    }
    const nodes = await settled(device, signature(main));
    if (nodes) return nodes;
    errors.push(`the screen did not change within ${CHANGE_TIMEOUT_MS} ms`);
  }
  throw new Error(`Could not open the "${key}" Settings screen:\n- ${errors.join("\n- ")}`);
}

/** Every screen starts from a fresh Settings launch, so none depends on the one before. */
async function goTo(device, udid, screen, seen) {
  await device.run(["open", SETTINGS, "--relaunch", "--no-snapshot"]);
  const main = await settled(device, null);
  if (!main) throw new Error("The main Settings screen did not settle.");
  const isNew = (nodes) => !seen.has(content(nodes));
  if (screen.scroll) {
    await device.run(["scroll", "down", "--settle"]);
    const nodes = await settled(device, signature(main));
    if (!nodes || !isNew(nodes)) throw new Error("Settings did not scroll to new content.");
    return { nodes, opened: "main, scrolled down" };
  }
  if (!screen.rows) {
    // Settings restores its last page on some versions. The General row is only on the main screen.
    if (!main.some((node) => ROWS.general.ids.includes(node.identifier) || ROWS.general.labels.includes(node.label))) {
      throw new Error("Settings did not open on its main screen.");
    }
    return { nodes: main, opened: "main" };
  }
  const errors = [];
  for (const key of screen.rows) {
    try {
      const nodes = await openRow(device, udid, key, main);
      if (isNew(nodes)) return { nodes, opened: key };
      errors.push(`"${key}" showed a screen that was already measured`);
    } catch (error) {
      errors.push(error.message);
    }
    await device.run(["open", SETTINGS, "--relaunch", "--no-snapshot"]);
    await settled(device, null);
  }
  throw new Error(errors.join("\n"));
}

// ------------------------------------------------------------------ main

async function main() {
  const { values } = parseArgs({
    options: {
      udid: { type: "string" },
      lens: { type: "string", default: join(ROOT, "runs/ios-lens") },
      repeats: { type: "string", default: "5" },
      threads: { type: "string", default: "4" },
      "agent-device": { type: "string" },
      maestro: { type: "boolean", default: false },
      out: { type: "string", default: join(ROOT, "runs/bench-ios-stack.json") },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(USAGE);

  const repeats = positiveInt("repeats", values.repeats);
  const threads = positiveInt("threads", values.threads);
  const lensDir = resolve(values.lens);
  if (!existsSync(join(lensDir, "lens.json"))) throw new Error(`No lens in ${lensDir}. Train one first or pass --lens.`);
  const outPath = resolve(values.out);
  const { udid, info } = findSimulator(values.udid);
  const agent = resolveAgentDevice(values["agent-device"]);
  console.log(`agent-device ${agent.version}: ${agent.strategy}`);

  const maestroBin = join(homedir(), ".maestro/bin/maestro");
  const javaHome = values.maestro ? findJavaHome() : null;
  if (values.maestro && !existsSync(maestroBin)) throw new Error("--maestro needs ~/.maestro/bin/maestro.");
  if (values.maestro && !javaHome) throw new Error("--maestro needs Java. Set JAVA_HOME.");
  const maestroOpts = { timeout: 180_000, env: { ...process.env, JAVA_HOME: javaHome ?? "", MAESTRO_CLI_NO_ANALYTICS: "1" } };
  const hierarchy = () => runCmd(maestroBin, ["--device", udid, "hierarchy"], maestroOpts);

  const device = agentDeviceSession(agent.bin, udid, `uilens-ios-bench-${process.pid}`);
  const tempDir = mkdtempSync(join(tmpdir(), "uilens-ios-bench-"));
  const shot = join(tempDir, "shot.png");
  const simctlShot = () => runCmd("xcrun", ["simctl", "io", udid, "screenshot", shot]);
  const agentShot = () => device.run(["screenshot", shot]);

  const screens = [];
  const tokenTexts = [];
  const seen = new Set();
  const resolutions = {};
  let engine;

  /** Capture to a file, read it, observe it. */
  async function timeShots(capture) {
    const runs = [];
    let obs;
    for (let i = 0; i < repeats; i++) {
      const start = performance.now();
      const { ms: captureMs } = await capture();
      const png = readFileSync(shot);
      const observeStart = performance.now();
      obs = await engine.observe(png);
      const end = performance.now();
      runs.push({ captureMs, observeMs: end - observeStart, totalMs: end - start });
    }
    const mid = (key) => round(median(runs.map((run) => run[key])));
    return { obs, captureMs: mid("captureMs"), observeMs: mid("observeMs"), totalMs: mid("totalMs") };
  }

  try {
    engine = await UiLensEngine.load(lensDir, { threads });
    // Off the clock: start the agent-device daemon and warm the lens up on both PNG sizes.
    await device.run(["open", SETTINGS, "--relaunch"], { timeout: 300_000 });
    await device.run(["snapshot", "-i"]);
    for (const [name, capture] of [["simctl", simctlShot], ["agentDevice", agentShot]]) {
      await capture();
      const png = readFileSync(shot);
      const { width, height } = await sharp(png).metadata();
      resolutions[name] = { width, height };
      for (let i = 0; i < 3; i++) await engine.observe(png);
    }
    if (values.maestro) await hierarchy();

    for (const screen of SCREENS) {
      const { nodes, opened } = await goTo(device, udid, screen, seen);
      seen.add(content(nodes));

      const snapshotMs = [];
      let snapshotText = "";
      for (let i = 0; i < repeats; i++) {
        const { stdout, ms } = await device.run(["snapshot", "-i"]);
        snapshotMs.push(ms);
        snapshotText ||= stdout;
      }
      const viaSimctl = await timeShots(simctlShot);
      const viaAgent = await timeShots(agentShot);

      const row = {
        id: screen.id,
        opened,
        agentDevice: { snapshotMs: round(median(snapshotMs)), snapshotTokens: null },
        simctlPlusUilens: {
          simctlMs: viaSimctl.captureMs,
          observeMs: viaSimctl.observeMs,
          totalMs: viaSimctl.totalMs,
          elements: viaSimctl.obs.elements.length,
          tokens: null,
        },
        agentDevicePlusUilens: { screenshotMs: viaAgent.captureMs, observeMs: viaAgent.observeMs, totalMs: viaAgent.totalMs },
      };
      tokenTexts.push({ obj: row.agentDevice, key: "snapshotTokens", text: snapshotText });
      tokenTexts.push({ obj: row.simctlPlusUilens, key: "tokens", text: formatCompactSummary(viaSimctl.obs, { boxes: false }) });

      if (values.maestro) {
        const hierarchyMs = [];
        let text = "";
        let failed = 0;
        for (let i = 0; i < repeats; i++) {
          try {
            const { stdout, ms } = await hierarchy();
            hierarchyMs.push(ms);
            text = stdout;
          } catch (error) {
            failed += 1;
            console.error(error.message);
          }
        }
        row.maestro = { hierarchyMs: round(median(hierarchyMs)), tokens: null, failed };
        if (text) tokenTexts.push({ obj: row.maestro, key: "tokens", text });
      }
      screens.push(row);
      console.log(`${screen.id} (${opened}): snapshot=${row.agentDevice.snapshotMs}ms simctl+uilens=${viaSimctl.totalMs}ms agent-device+uilens=${viaAgent.totalMs}ms n=${row.simctlPlusUilens.elements}`);
    }
  } finally {
    await device.close();
    await engine?.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  const counts = countTokens(tokenTexts.map((item) => item.text));
  tokenTexts.forEach(({ obj, key }, i) => {
    obj[key] = counts[i];
  });

  const across = (stack, keys) => Object.fromEntries(keys.map((key) => [key, stats(screens.map((row) => row[stack][key]))]));
  const summary = {
    screens: screens.length,
    agentDevice: across("agentDevice", ["snapshotMs", "snapshotTokens"]),
    simctlPlusUilens: across("simctlPlusUilens", ["simctlMs", "observeMs", "totalMs", "elements", "tokens"]),
    agentDevicePlusUilens: across("agentDevicePlusUilens", ["screenshotMs", "observeMs", "totalMs"]),
    ...(values.maestro && {
      maestro: { ...across("maestro", ["hierarchyMs", "tokens"]), failedTotal: screens.reduce((total, row) => total + row.maestro.failed, 0) },
    }),
  };

  const deviceInfo = { ...info, resolution: resolutions.simctl };
  const report = {
    benchmark: "ios-stack",
    tokenizer: "o200k_base",
    lens: { path: publicPath(lensDir), onnxSizeMb: round(statSync(join(lensDir, "model.onnx")).size / 1e6) },
    device: deviceInfo,
    environment: { cpu: cpuLabel(), platform: process.platform, node: process.version, threads, repeats },
    notes: [
      "Measured on stock iOS Settings screens. Outputs are not identical: agent-device and maestro include real text labels; uilens outputs roles, states and coordinates with no OCR.",
      "Each screen reports the median of its repeats. The summary is the median and mean of those values across screens. Screens were checked to be distinct.",
      `agent-device ${agent.version} binary: ${agent.strategy}. Times include its own CLI startup, not npx startup.`,
      `agent-device screenshots use its default size (${resolutions.agentDevice.width}x${resolutions.agentDevice.height}, logical points); simctl screenshots are full resolution.`,
      ...(values.maestro ? ["maestro times include its JVM startup and any driver setup it does on each call."] : []),
    ],
    summary,
    screens,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ device: deviceInfo, summary }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
