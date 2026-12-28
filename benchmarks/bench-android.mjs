#!/usr/bin/env node
/**
 * Native Android screens: `uiautomator dump` vs uilens, and optionally vs a vision LLM.
 *
 *   live       5 Settings screens on a running emulator: dump, screencap and observe latency,
 *              and the tokens of what each one would hand to an LLM.
 *   offline    The held-out test split of the Android dataset: accuracy, latency and tokens.
 *   grounding  A few test screens with one labelled control each. A vision LLM is asked to tap
 *              it. uilens cannot read labels, so for it only the box of that control is checked.
 *
 * Tokens are exact o200k_base counts, so the trainer venv needs tiktoken:
 *   uv pip install --python trainer/.venv/bin/python tiktoken
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { AndroidDevice, execAdb, pngSize, selectDevice } from "../packages/capture/dist/android-device.js";
import { parseAndroidHierarchy } from "../packages/capture/dist/android-xml.js";
import { UiLensEngine, formatCompactSummary } from "../packages/runtime/dist/index.js";
import { cpuLabel } from "./lib/cpu-label.mjs";

const USAGE = `Usage: node benchmarks/bench-android.mjs [options]

  --dataset <dir>            Android dataset with a test split (default data/android)
  --lens <dir>               Compiled lens (default runs/android-lens)
  --serial <id>              adb device for the live part (default: the running emulator)
  --no-device                Skip the live part
  --provider <name>          anthropic or openai: also ask a vision LLM. Needs --model
  --model <id>               Model id for --provider
  --vlm-samples <n>          Test screens in the grounding part (default 5)
  --effort <level>           Reasoning effort, or "default" to send none (default low)
  --max-output-tokens <n>    Output limit per request (default 1024)
  --repeats <n>              Latency runs per screen (default 5)
  --threads <n>              CPU threads for uilens (default 4)
  --out <path>               Report (default runs/bench-android.json)
  --help                     Show this text

The key comes from ANTHROPIC_API_KEY or OPENAI_API_KEY. ANTHROPIC_BASE_URL and OPENAI_BASE_URL
select another endpoint. The report says whether one was used, never which.

The live part opens Settings pages and scrolls, but changes no setting. Do not run it while
something else drives the same device. Each run rewrites --out; only LLM runs on the same
screens are kept, so providers can run one by one.`;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PYTHON = join(ROOT, "trainer/.venv/bin/python");
const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");

const SETTINGS = "com.android.settings";
const LIVE_SCREENS = [
  { id: "settings-main", action: "android.settings.SETTINGS" },
  { id: "settings-main-scrolled", action: "android.settings.SETTINGS", scroll: true },
  { id: "display", action: "android.settings.DISPLAY_SETTINGS" },
  { id: "sound", action: "android.settings.SOUND_SETTINGS" },
  { id: "accessibility", action: "android.settings.ACCESSIBILITY_SETTINGS" },
];
const DUMP_PATH = "/sdcard/uilens-bench-dump.xml";
const DUMP_ATTEMPTS = 3;
const SETTLE_MS = 1000;
const IOU_MATCH = 0.5; // same as trainer/uilens_trainer/metrics.py
/** Larger images are scaled down by the APIs, which would shift the coordinates they reply with. */
const VLM_MAX_SIDE = 1568;
const REQUEST_TIMEOUT_MS = 60_000;

/** Roles whose dataset label is normally text on the screen. Icon labels are often invisible. */
const LABELLED_ROLES = ["menu_item", "button", "link", "tab", "card"];
const MAX_LABEL = 60; // the dataset cuts labels at 80 characters
/** Lower rows may be cut off by the edge of a list, with their label out of view. */
const MIN_TARGET_HEIGHT = 0.055;

const prompt = (label, width, height) =>
  `This Android screenshot is exactly ${width}x${height} pixels, with the origin (0,0) at the top left. ` +
  `Tap the item labeled "${label}". ` +
  `Reply ONLY with compact JSON: {"x": <int>, "y": <int>}`;

const round = (value, digits = 2) => (value === null ? null : Number(value.toFixed(digits)));
const sum = (values) => values.reduce((total, value) => total + value, 0);

/** Linearly interpolated median. */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) / 2;
  const low = sorted[Math.floor(position)];
  return low + (sorted[Math.ceil(position)] - low) * (position % 1);
}
function stats(values) {
  if (!values.every(Number.isFinite)) throw new Error("A measurement is missing");
  return { median: round(median(values)), mean: round(values.length ? sum(values) / values.length : null) };
}
const ratio = (a, b) => (a && b ? round(a / b) : null);

async function timed(run) {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}

/** Repo-relative, or only the name for a path outside the repo, which could be personal. */
function publicPath(path) {
  const local = relative(ROOT, path).split(sep).join("/");
  return local.startsWith("..") || resolve(local) === local ? basename(path) : local;
}

function iou(a, b) {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (width <= 0 || height <= 0) return 0;
  const area = ([x1, y1, x2, y2]) => (x2 - x1) * (y2 - y1);
  return (width * height) / (area(a) + area(b) - width * height);
}
const contains = ([x1, y1, x2, y2], x, y) => x >= x1 && x < x2 && y >= y1 && y < y2;

function python(args, options) {
  const result = spawnSync(PYTHON, args, { encoding: "utf8", maxBuffer: 1 << 26, ...options });
  if (result.status !== 0) throw new Error(`python ${args.slice(0, 2).join(" ")} failed: ${result.error?.message ?? result.stderr}`);
  return JSON.parse(result.stdout);
}

function countTokens(texts) {
  const code = [
    "import json, sys, tiktoken",
    "enc = tiktoken.get_encoding('o200k_base')",
    "print(json.dumps([len(enc.encode(t, disallowed_special=())) for t in json.load(sys.stdin)]))",
  ].join("\n");
  return python(["-c", code], { input: JSON.stringify(texts) });
}

/** Texts to tokenize; counts are filled in by one tiktoken process at the end. */
const pending = [];
const countLater = (target, key, text) => pending.push({ target, key, text });
function fillTokenCounts() {
  countTokens(pending.map(({ text }) => text)).forEach((count, i) => (pending[i].target[pending[i].key] = count));
}

// ------------------------------------------------------------------ offline test split

function readTestFrames(dataset) {
  return readFileSync(join(dataset, "dataset.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ split }) => split === "test");
}

/** Accuracy from the trainer's own evaluator. Its saved report is reused while it is up to date. */
function readAccuracy({ lens, dataset, manifest, images, threads }) {
  const saved = join(lens, "eval_test.json");
  const modified = (path) => statSync(path).mtimeMs;
  const fits = (report) =>
    report.split === "test" &&
    report.images === images &&
    report.lens === `${manifest.name}@${manifest.version}` &&
    report.threshold === manifest.defaultThreshold &&
    modified(saved) >= Math.max(modified(join(lens, "model.onnx")), modified(join(dataset, "dataset.jsonl")));

  let report = existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : null;
  let source = publicPath(saved);
  if (!report || !fits(report)) {
    if (report) console.error("eval_test.json does not match this lens and dataset; evaluating again");
    source = "uilens_trainer.eval, run by this benchmark";
    const args = ["-m", "uilens_trainer.eval", "--lens", lens, "--dataset", dataset, "--split", "test", "--threads", String(threads)];
    report = python(args, { cwd: join(ROOT, "trainer") });
  }
  return {
    source,
    images: report.images,
    threshold: report.threshold,
    iouThreshold: report.iou_threshold,
    controlF1: round(report.control_f1, 4),
    precision: round(report.precision, 4),
    recall: round(report.recall, 4),
    centerHitF1: round(report.center_hit.f1, 4),
    roleAccuracy: round(report.role_accuracy, 4),
  };
}

/** `extra` is merged here, because the token count is written to this very object later. */
function lensRow(obs, ms, extra) {
  const row = { ...extra, observeMs: round(ms), tokens: null, elements: obs.elements.length, needsFallback: obs.needsFallback };
  countLater(row, "tokens", formatCompactSummary(obs, { boxes: false }));
  return row;
}

/** Not recorded: the first inferences on a new image size are slower. */
async function warmUp(engine, png) {
  for (let i = 0; i < 3; i++) await engine.observe(png);
}

async function observeFrames({ engine, dataset, frames, repeats }) {
  const rows = new Map();
  const warmed = new Set();
  for (const frame of frames) {
    const png = readFileSync(join(dataset, frame.image));
    const size = `${frame.width}x${frame.height}`;
    if (!warmed.has(size)) await warmUp(engine, png);
    warmed.add(size);
    const runs = [];
    for (let i = 0; i < repeats; i++) runs.push(await timed(() => engine.observe(png)));
    const obs = runs.at(-1).value;
    rows.set(frame.id, { obs, row: lensRow(obs, median(runs.map(({ ms }) => ms)), { id: frame.id, labelled: frame.elements.length }) });
  }
  return rows;
}

// ------------------------------------------------------------------ grounding

/** One clearly labelled control per screen. The choice depends only on the dataset. */
function pickTasks(frames, count) {
  const candidates = ({ elements, height }) =>
    elements.filter(({ role, states, text, bbox }) => {
      const label = text.toLowerCase();
      return (
        LABELLED_ROLES.includes(role) &&
        states.length === 0 &&
        label.length > 2 && label.length <= MAX_LABEL &&
        bbox[3] - bbox[1] >= height * MIN_TARGET_HEIGHT &&
        elements.filter((other) => other.text.toLowerCase().includes(label)).length === 1
      );
    });

  const tasks = [];
  const groups = new Set();
  // First one screen per group, then more screens from the same groups.
  for (const newGroupsOnly of [true, false]) {
    for (const frame of frames) {
      if (tasks.length === count) return tasks;
      const group = frame.meta?.screenGroup ?? frame.id;
      if (tasks.some(({ id }) => id === frame.id) || (newGroupsOnly && groups.has(group))) continue;
      const free = candidates(frame).filter(({ text }) => tasks.every(({ label }) => label !== text));
      if (!free.length) continue;
      const { text, role, bbox } = free[createHash("sha256").update(frame.id).digest().readUInt32BE(0) % free.length];
      tasks.push({ id: frame.id, screenGroup: group, label: text, role, bbox });
      groups.add(group);
    }
  }
  return tasks;
}

const PROVIDERS = {
  anthropic: {
    keyName: "ANTHROPIC_API_KEY",
    baseName: "ANTHROPIC_BASE_URL",
    defaultBase: "https://api.anthropic.com",
    path: "/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: ({ model, effort, maxTokens }, image, text) => ({
      model,
      max_tokens: maxTokens,
      // Some current models cannot turn thinking off, so low effort is the fast setting.
      ...(effort !== "default" && { output_config: { effort } }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
            { type: "text", text },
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
    body: ({ model, effort, maxTokens }, image, text) => ({
      model,
      max_completion_tokens: maxTokens,
      ...(effort !== "default" && { reasoning_effort: effort }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${image}`, detail: "high" } },
            { type: "text", text },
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
function parsePoint(text, width, height) {
  try {
    const { x, y } = JSON.parse(/\{[^{}]*\}/.exec(text)[0]);
    return Number.isFinite(x) && Number.isFinite(y) && contains([0, 0, width, height], x, y) ? { x, y } : null;
  } catch {
    return null;
  }
}

function openVlm(name, settings) {
  const provider = PROVIDERS[name];
  const key = process.env[provider.keyName];
  if (!key) throw new Error(`Set ${provider.keyName} to run --provider ${name}.`);
  const base = (process.env[provider.baseName] || provider.defaultBase).replace(/\/+$/, "");
  return {
    info: {
      id: `${name}-${settings.model}`.replace(/[^\w.-]+/g, "_"),
      provider: name,
      model: settings.model,
      effort: settings.effort,
      maxOutputTokens: settings.maxTokens,
      customEndpoint: base !== provider.defaultBase,
    },
    // No retries: a failed request stops the run instead of hiding in the latency.
    async ask(png, text) {
      const body = JSON.stringify(provider.body(settings, png.toString("base64"), text));
      const { value, ms } = await timed(async () => {
        const response = await fetch(base + provider.path, {
          method: "POST",
          headers: { "content-type": "application/json", ...provider.headers(key) },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`${name} API returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
        return response.json();
      });
      return { ...provider.read(value), ms };
    },
  };
}

async function runVlm({ vlm, dataset, frames, tasks }) {
  const steps = [];
  for (const { id, label, bbox } of tasks) {
    const frame = frames.find((item) => item.id === id);
    const { data: png, info } = await sharp(join(dataset, frame.image))
      .resize({ width: VLM_MAX_SIDE, height: VLM_MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer({ resolveWithObject: true });
    const { text, ms, inputTokens, outputTokens, stopReason } = await vlm.ask(png, prompt(label, info.width, info.height));
    const point = parsePoint(text, info.width, info.height);
    const x = point && (point.x * frame.width) / info.width;
    const y = point && (point.y * frame.height) / info.height;
    const hit = point !== null && contains(bbox, x, y);
    steps.push({
      id, label, hit, validReply: point !== null, clickX: round(x, 1), clickY: round(y, 1),
      sentWidth: info.width, sentHeight: info.height, apiMs: round(ms), inputTokens, outputTokens, stopReason,
    });
    console.error(`${vlm.info.id} ${id}: ${hit ? "hit" : "miss"}, ${Math.round(ms)} ms, ${inputTokens}+${outputTokens} tokens`);
  }
  const over = (key) => stats(steps.map((step) => step[key]));
  return {
    ...vlm.info,
    summary: {
      hits: `${steps.filter(({ hit }) => hit).length} / ${steps.length}`,
      invalidReplies: steps.filter(({ validReply }) => !validReply).length,
      apiMs: over("apiMs"),
      inputTokens: over("inputTokens"),
      outputTokens: over("outputTokens"),
    },
    steps,
  };
}

function checkLensOnTasks(tasks, observed) {
  const steps = tasks.map(({ id, label, bbox }) => {
    const { obs, row } = observed.get(id);
    const targetBoxFound = obs.elements.some((el) => iou(el.bbox, bbox) >= IOU_MATCH && contains(bbox, ...el.center));
    return { id, label, targetBoxFound, observeMs: row.observeMs };
  });
  return {
    summary: {
      targetBoxesFound: `${steps.filter(({ targetBoxFound }) => targetBoxFound).length} / ${steps.length}`,
      observeMs: stats(steps.map(({ observeMs }) => observeMs)),
    },
    steps,
  };
}

// ------------------------------------------------------------------ live device

const NODE_TAG = /<node((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/g;

/** A flat list of the nodes that can be used or read, without empty and false attributes. */
function compactXml(xml) {
  const lines = [];
  for (const [, attributes] of xml.matchAll(NODE_TAG)) {
    const attrs = new Map([...attributes.matchAll(/([\w:.-]+)\s*=\s*("[^"]*"|'[^']*')/g)].map(([, name, value]) => [name, value]));
    const flags = ["clickable", "long-clickable", "checkable", "scrollable"].filter((name) => attrs.get(name)?.slice(1, -1) === "true");
    const labels = ["text", "content-desc"].filter((name) => (attrs.get(name)?.length ?? 0) > 2);
    if (!flags.length && !labels.length) continue;
    const states = ["checked", "selected"].filter((name) => attrs.get(name)?.slice(1, -1) === "true");
    if (attrs.get("enabled")?.slice(1, -1) === "false") states.push("enabled");
    const kept = [...labels, ...flags, ...states, "bounds"].map((name) => `${name}=${attrs.get(name)}`);
    lines.push(`<node class="${(attrs.get("class") ?? "").slice(1, -1).split(".").at(-1)}" ${kept.join(" ")}/>`);
  }
  return lines.join("\n");
}

/** The dump in the shape of the uilens summary, plus the labels that uilens does not have. */
const controlList = (screen) =>
  screen.elements.map(({ role, states, text, bbox: [x1, y1, x2, y2] }, i) =>
    [`- e${i + 1} ${role}`, states.length && `[${states.join(", ")}]`, `@(${Math.round((x1 + x2) / 2)},${Math.round((y1 + y2) / 2)})`, text && JSON.stringify(text)]
      .filter(Boolean).join(" "),
  ).join("\n");

/** One adb call, so the dump is not charged for extra round trips. */
async function dump(device) {
  for (let failures = 0; failures < DUMP_ATTEMPTS; failures++) {
    // A failed dump exits with 0 and leaves an old file in place, so the file is removed first.
    const { value, ms } = await timed(() =>
      device.shell(`rm -f ${DUMP_PATH}; uiautomator dump ${DUMP_PATH} >/dev/null 2>&1; cat ${DUMP_PATH} 2>/dev/null || true`),
    );
    if (value.includes("</hierarchy>")) return { xml: value, ms, failures };
    await device.settle();
  }
  throw new Error("uiautomator dump failed several times. The screen may never go idle, or another client may be using UiAutomation");
}

/** Model and Android version. Never the serial, and no emulator name a user made up. */
async function describeDevice(device, serial) {
  const prop = async (name) => (await device.shell("getprop", name)).trim();
  const avd = (await prop("ro.boot.qemu.avd_name")).replaceAll("_", " ");
  const known = /^Pixel(?: \d+a?)?(?: (?:Pro|XL|Fold|Tablet|C)\b)*/.exec(avd)?.[0];
  const emulator = serial.startsWith("emulator-") || avd !== "";
  return {
    model: `${known ?? (await prop("ro.product.model"))}${emulator ? " emulator" : ""}`,
    emulator,
    android: await prop("ro.build.version.release"),
    apiLevel: Number(await prop("ro.build.version.sdk")),
    abi: await prop("ro.product.cpu.abi"),
  };
}

async function openScreen(device, { id, action, scroll }) {
  // A new, cleared task, so every screen starts at the top.
  await device.shell("am", "start", "-a", action, "-f", "0x10008000");
  await device.settle(2);
  const read = async () => parseAndroidHierarchy((await dump(device)).xml, pngSize(await device.screenshot()));
  const screen = await read();
  if (screen.package !== SETTINGS) throw new Error(`${id}: Settings did not come to the front. Unlock the device and close any dialog`);
  if (!scroll) return;
  if (!screen.scrollArea) throw new Error(`${id}: nothing to scroll`);
  await device.scroll(screen.scrollArea);
  if (isDeepStrictEqual((await read()).elements, screen.elements)) throw new Error(`${id}: the page did not scroll`);
}

async function runLive({ serial, engine, repeats }) {
  const device = new AndroidDevice(execAdb, serial, SETTLE_MS);
  const onSignal = () => device.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const screens = [];
  let info;
  let resolution;
  try {
    info = await describeDevice(device, serial);
    for (const target of LIVE_SCREENS) {
      await openScreen(device, target);
      const first = await device.screenshot(); // also not recorded
      resolution ??= pngSize(first);
      await warmUp(engine, first);

      const runs = [];
      for (let i = 0; i < repeats; i++) {
        const shot = await timed(() => device.screenshot());
        const look = await timed(() => engine.observe(shot.value));
        runs.push({ shot, look, tree: await dump(device) });
      }
      const { shot, look, tree } = runs.at(-1);
      const screen = parseAndroidHierarchy(tree.xml, pngSize(shot.value));
      if (screen.package !== SETTINGS) throw new Error(`${target.id}: Settings left the front during the run`);
      const over = (read) => median(runs.map(read));
      const uiautomator = {
        dumpMs: round(over((run) => run.tree.ms)),
        failedDumps: sum(runs.map((run) => run.tree.failures)),
        nodes: [...tree.xml.matchAll(NODE_TAG)].length,
        controls: screen.elements.length,
        rawXmlTokens: null,
        compactXmlTokens: null,
        controlListTokens: null,
      };
      countLater(uiautomator, "rawXmlTokens", tree.xml);
      countLater(uiautomator, "compactXmlTokens", compactXml(tree.xml));
      countLater(uiautomator, "controlListTokens", controlList(screen));
      screens.push({
        id: target.id,
        uiautomator,
        uilens: lensRow(look.value, over((run) => run.look.ms), {
          screencapMs: round(over((run) => run.shot.ms)),
          screencapPlusObserveMs: round(over((run) => run.shot.ms + run.look.ms)),
        }),
      });
      console.error(`${target.id}: dump ${uiautomator.dumpMs} ms, screencap + observe ${screens.at(-1).uilens.screencapPlusObserveMs} ms`);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    // Straight through adb, because an aborted device refuses commands.
    for (const args of [["rm", "-f", DUMP_PATH], ["input", "keyevent", "KEYCODE_HOME"]]) {
      await execAdb(["-s", serial, "shell", ...args]).catch((error) => console.error(`Clean-up failed: ${error.message}`));
    }
  }
  return { device: { ...info, resolution }, screens };
}

function summarizeLive(screens) {
  const over = (part, key) => stats(screens.map((screen) => screen[part][key]));
  const pick = (part, keys) => Object.fromEntries(keys.map((key) => [key, over(part, key)]));
  const uiautomator = pick("uiautomator", ["dumpMs", "rawXmlTokens", "compactXmlTokens", "controlListTokens"]);
  const uilens = pick("uilens", ["screencapMs", "observeMs", "screencapPlusObserveMs", "tokens"]);
  return {
    screens: screens.length,
    uiautomator,
    uilens,
    medianRatios: {
      dumpToScreencapPlusObserveMs: ratio(uiautomator.dumpMs.median, uilens.screencapPlusObserveMs.median),
      rawXmlToUilensTokens: ratio(uiautomator.rawXmlTokens.median, uilens.tokens.median),
      compactXmlToUilensTokens: ratio(uiautomator.compactXmlTokens.median, uilens.tokens.median),
      controlListToUilensTokens: ratio(uiautomator.controlListTokens.median, uilens.tokens.median),
    },
  };
}

// ------------------------------------------------------------------ main

function positiveInt(values, name) {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a whole number of at least 1`);
  return value;
}

async function main() {
  const { values } = parseArgs({
    options: {
      dataset: { type: "string", default: join(ROOT, "data/android") },
      lens: { type: "string", default: join(ROOT, "runs/android-lens") },
      serial: { type: "string" },
      "no-device": { type: "boolean", default: false },
      provider: { type: "string" },
      model: { type: "string" },
      "vlm-samples": { type: "string", default: "5" },
      effort: { type: "string", default: "low" },
      "max-output-tokens": { type: "string", default: "1024" },
      repeats: { type: "string", default: "5" },
      threads: { type: "string", default: "4" },
      out: { type: "string", default: join(ROOT, "runs/bench-android.json") },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }

  // Everything that can be wrong with the setup is checked before the first measurement.
  const repeats = positiveInt(values, "repeats");
  const threads = positiveInt(values, "threads");
  const samples = positiveInt(values, "vlm-samples");
  const [dataset, lens, out] = [values.dataset, values.lens, values.out].map((path) => resolve(path));
  if (values.serial && values["no-device"]) throw new Error("Pass --serial or --no-device, not both.");
  if ((values.provider || values.model) && (!Object.hasOwn(PROVIDERS, values.provider ?? "") || !values.model)) {
    throw new Error("Pass both --provider anthropic|openai and --model <id>, or neither.");
  }
  const vlm = values.provider
    ? openVlm(values.provider, { model: values.model, effort: values.effort, maxTokens: positiveInt(values, "max-output-tokens") })
    : null;
  for (const path of [join(dataset, "dataset.jsonl"), join(lens, "model.onnx"), join(lens, "lens.json")]) {
    if (!existsSync(path)) throw new Error(`${path} is missing. Capture the dataset and train the lens first, or pass --dataset and --lens.`);
  }
  const frames = readTestFrames(dataset);
  if (!frames.length) throw new Error("The dataset has no test frames.");
  const tasks = pickTasks(frames, samples);
  if (tasks.length < samples) console.error(`Only ${tasks.length} of ${samples} grounding screens have a clearly labelled control`);
  if (vlm && !tasks.length) throw new Error("No test screen has a clearly labelled control to ask for.");
  const setup = { prompt: prompt("LABEL", "W", "H"), maxImageSide: VLM_MAX_SIDE, tasks };
  const previous = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")).grounding : null;
  if (previous?.vlmRuns.length && !isDeepStrictEqual(previous.setup, setup)) {
    throw new Error("The LLM runs in --out used other screens or another prompt. Choose another --out.");
  }
  countTokens(["ready"]);
  const serial = values["no-device"] ? null : selectDevice((await execAdb(["devices"])).toString("utf8"), values.serial);

  const engine = await UiLensEngine.load(lens, { threads });
  const { manifest } = engine;
  let observed;
  let vlmRun;
  let live;
  try {
    observed = await observeFrames({ engine, dataset, frames, repeats });
    vlmRun = vlm && (await runVlm({ vlm, dataset, frames, tasks }));
    live = serial && (await runLive({ serial, engine, repeats }));
  } finally {
    await engine.close();
  }
  const accuracy = readAccuracy({ lens, dataset, manifest, images: frames.length, threads });
  fillTokenCounts();

  const rows = [...observed.values()].map(({ row }) => row);
  const report = {
    benchmark: "android",
    tokenizer: "o200k_base",
    lens: {
      path: publicPath(lens),
      name: `${manifest.name}@${manifest.version}`,
      onnxSizeMb: round(statSync(join(lens, "model.onnx")).size / 1e6),
    },
    dataset: { path: publicPath(dataset), split: "test", frames: frames.length },
    environment: { cpu: cpuLabel(), platform: process.platform, node: process.version, threads, latencyRepeats: repeats },
    notes: [
      "The outputs are not equivalent. A dump has the real labels of every control. uilens has roles, states and click centers, but no text.",
      "Dataset labels come from uiautomator dump, so accuracy measures how well uilens reproduces the dump from pixels. It cannot show uilens beating the dump.",
      "dumpMs is one adb call that starts uiautomator, waits for the screen to go idle, dumps and prints the file. A long-running accessibility client would be faster.",
      "compactXml is a flat list of usable or labelled nodes. controlList is the dump in the format of the uilens summary, with labels, so it is the closest token comparison.",
      "Live screens measure latency and tokens only. The lens may have been trained on these same Settings pages.",
      "Test screens are from screen groups that were not used for training, but from the same app and device as the training screens.",
      "observeMs starts from a finished PNG in memory. Warm-up runs are not recorded.",
      "Grounding is not the same task for both. The LLM finds a control by its label. uilens cannot read labels, so targetBoxFound only says that it detected that control at IoU 0.5 with its center inside; something else must still choose it.",
      "apiMs includes the network, not the image resize. customEndpoint means the requests did not go straight to the provider's public API.",
    ],
    live: live
      ? { ...live, summary: summarizeLive(live.screens) }
      : { skipped: true, reason: "--no-device was passed, so adb and uiautomator were not measured" },
    offline: {
      accuracy,
      observeMs: stats(rows.map((row) => row.observeMs)),
      tokens: stats(rows.map((row) => row.tokens)),
      frames: rows,
    },
    grounding: {
      setup,
      uilens: checkLensOnTasks(tasks, observed),
      vlmRuns: [...(previous?.vlmRuns ?? []).filter(({ id }) => id !== vlmRun?.id), ...(vlmRun ? [vlmRun] : [])],
    },
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

  // Per-screen rows stay in the file.
  console.log(JSON.stringify({
    ...report,
    live: { ...report.live, screens: undefined },
    offline: { ...report.offline, frames: undefined },
    grounding: {
      uilens: report.grounding.uilens.summary,
      vlmRuns: report.grounding.vlmRuns.map(({ steps, ...run }) => run),
    },
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
