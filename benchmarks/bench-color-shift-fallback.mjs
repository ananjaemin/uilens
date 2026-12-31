#!/usr/bin/env node
/**
 * What happens when the highlight turns a color the lens never trained on?
 *
 * Guided Wayfare (demos/map-booking) paints the next control amber, #F59E0B. This repaints that amber
 * in the stored test frames to blue, green, magenta or gray, runs the lens on the result, and compares
 * two ways to pick the control to tap:
 *
 *   naive     Trust `needsFallback` from average confidence alone. Tap the `active_selected` element,
 *             or the top-scoring control when there is none.
 *   guarded   observe({ requiredStates: ["active_selected"] }), then selectTarget(). It taps that
 *             element or nothing.
 *
 * Labels are read only to score a tap. No browser and no API calls.
 *
 * Needs runs/map-booking-lens (Release v0.1.0 or trained locally) and the guided dataset:
 *   node benchmarks/capture-map-booking.mjs
 *
 * Exits with 1 when the numbers differ from docs/BENCHMARKS.md#needs-fallback. A retrained lens can differ.
 *
 * Usage: node benchmarks/bench-color-shift-fallback.mjs [--threads 4] [--out runs/bench-color-shift-fallback.json]
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { UiLensEngine, selectTarget } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");

const LENS = "runs/map-booking-lens";
const DATASET = "data/map-booking";
const TARGET_STATE = "active_selected";
/** Roles the naive player may tap when nothing is highlighted. Same rule as bench-vlm-map-booking.mjs. */
const CONTROL_ROLES = ["badge_chip", "card", "checkbox_toggle", "button"];

const AMBER = "#F59E0B";
/** Pixels closer to amber than this (Euclidean RGB) are repainted. The faint glow around a pin is farther. */
const RGB_TOLERANCE = 80;
const HIGHLIGHTS = { amber: AMBER, blue: "#0B9EF5", green: "#22C55E", magenta: "#D946EF", gray: "#A0A0A0" };

/** docs/BENCHMARKS.md#needs-fallback, over the 39 frames that have a target. */
const DOCUMENTED = {
  blueNaive: { hits: 27, wrongTaps: 12, fallbacks: 0 },
  blueGuarded: { hits: 27, wrongTaps: 0, fallbacks: 12 },
  guardedWrongTaps: 0, // every color
};

const rgb = (hex) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
const newTally = () => ({ hits: 0, wrongTaps: 0, fallbacks: 0 });
const isActive = (el) => el.states.includes(TARGET_STATE);
const inside = ([x, y], [x1, y1, x2, y2]) => x >= x1 && x <= x2 && y >= y1 && y <= y2;

/** Byte offsets of the amber pixels. They do not depend on the new color, so one scan serves every highlight. */
export function findAmber(pixels) {
  const [r, g, b] = rgb(AMBER);
  const offsets = [];
  for (let i = 0; i < pixels.length; i += 3) {
    if ((pixels[i] - r) ** 2 + (pixels[i + 1] - g) ** 2 + (pixels[i + 2] - b) ** 2 < RGB_TOLERANCE ** 2) offsets.push(i);
  }
  return Uint32Array.from(offsets);
}

/** Shifts every amber pixel by (highlight - amber), so antialiased edges keep their shading. */
export function repaint(pixels, amberOffsets, highlight) {
  const from = rgb(AMBER);
  const shift = rgb(highlight).map((value, c) => value - from[c]);
  const out = Buffer.from(pixels);
  for (const i of amberOffsets) {
    for (let c = 0; c < 3; c++) out[i + c] = Math.max(0, Math.min(255, pixels[i + c] + shift[c]));
  }
  return out;
}

/** Elements arrive sorted by score, so the first match is the most confident one. */
function pickNaive(obs) {
  if (obs.needsFallback) return null;
  return obs.elements.find(isActive) ?? obs.elements.find((el) => CONTROL_ROLES.includes(el.role)) ?? null;
}
const pickGuarded = (obs) => (obs.needsFallback ? null : selectTarget(obs, { state: TARGET_STATE }).element);

function score(tally, pick, target) {
  if (!pick) tally.fallbacks++;
  else if (target && inside(pick.center, target.bbox)) tally.hits++;
  else tally.wrongTaps++;
}

async function runHighlight(engine, frames, highlight) {
  const result = {
    highlight,
    repaintedPixels: 0,
    withTarget: { frames: 0, naive: newTally(), guarded: newTally() },
    // The booked ride: nothing is left to tap, so any tap is wrong and only a fallback is right.
    withoutTarget: { frames: 0, naive: newTally(), guarded: newTally() },
    fallbackReasons: {},
    frames: [],
  };
  for (const { id, target, pixels, amberOffsets, width, height } of frames) {
    const image = { data: repaint(pixels, amberOffsets, highlight), width, height, channels: 3 };
    const plain = await engine.observe(image);
    const checked = await engine.observe(image, { requiredStates: [TARGET_STATE] });
    const naive = pickNaive(plain);
    const guarded = pickGuarded(checked);

    const group = target ? result.withTarget : result.withoutTarget;
    group.frames++;
    score(group.naive, naive, target);
    score(group.guarded, guarded, target);
    result.repaintedPixels += amberOffsets.length;
    for (const reason of checked.fallbackReasons) result.fallbackReasons[reason] = (result.fallbackReasons[reason] ?? 0) + 1;
    result.frames.push({
      id,
      target: target?.text ?? null,
      naiveTap: naive?.center.map(Math.round) ?? null,
      guardedTap: guarded?.center.map(Math.round) ?? null,
      fallbackReasons: checked.fallbackReasons,
    });
  }
  return result;
}

async function loadFrames() {
  const dir = join(ROOT, DATASET);
  if (!existsSync(join(dir, "dataset.jsonl"))) throw new Error(`${DATASET} is missing. Run: node benchmarks/capture-map-booking.mjs`);
  const records = readFileSync(join(dir, "dataset.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return Promise.all(
    records.filter(({ split }) => split === "test").map(async ({ id, image, elements }) => {
      const { data, info } = await sharp(join(dir, image)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const target = elements.find(isActive) ?? null;
      return { id, target, pixels: data, amberOffsets: findAmber(data), width: info.width, height: info.height };
    }),
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      threads: { type: "string", default: "4" },
      out: { type: "string", default: join(ROOT, "runs/bench-color-shift-fallback.json") },
    },
  });
  const threads = Number(values.threads);
  const frames = await loadFrames();

  const engine = await UiLensEngine.load(join(ROOT, LENS), { threads });
  const highlights = {};
  try {
    for (const [name, hex] of Object.entries(HIGHLIGHTS)) highlights[name] = await runHighlight(engine, frames, hex);
  } finally {
    await engine.close();
  }

  const { blue } = highlights;
  const matchesDocumented =
    isDeepStrictEqual(blue.withTarget.naive, DOCUMENTED.blueNaive) &&
    isDeepStrictEqual(blue.withTarget.guarded, DOCUMENTED.blueGuarded) &&
    Object.values(highlights).every(({ withTarget }) => withTarget.guarded.wrongTaps === DOCUMENTED.guardedWrongTaps);

  const report = {
    benchmark: "color-shift-fallback",
    lens: LENS,
    dataset: { path: DATASET, split: "test", frames: frames.length, withTarget: blue.withTarget.frames, withoutTarget: blue.withoutTarget.frames },
    repaint: { from: AMBER, rgbTolerance: RGB_TOLERANCE, highlights: HIGHLIGHTS },
    environment: { platform: process.platform, arch: process.arch, node: process.version, threads },
    notes: [
      "amber is the unchanged control: #F59E0B is shifted onto itself.",
      "Only solid amber is repainted. The faint translucent glow and route tint around a pin keep their amber tint.",
      "The guard does not read new colors better. It turns wrong taps into fallbacks, and on green, magenta and gray it also gives up a few hits whose score is under 0.5.",
      "requiredStates only checks that some element carries the state. If the lens put it on the wrong element, the guard would accept it. That happened 0 times here.",
      "The lens was trained on other seeds of this same app.",
    ],
    documented: DOCUMENTED,
    matchesDocumented,
    highlights,
  };
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

  console.table(
    Object.entries(highlights).flatMap(([name, { highlight, withTarget, withoutTarget }]) =>
      ["naive", "guarded"].map((player) => ({
        highlight: `${name} ${highlight}`,
        player,
        ...withTarget[player],
        frames: withTarget.frames,
        "wrong taps, no target": `${withoutTarget[player].wrongTaps}/${withoutTarget.frames}`,
      })),
    ),
  );
  console.log(`matches docs/BENCHMARKS.md: ${matchesDocumented}`);
  if (!matchesDocumented) process.exitCode = 1;
}

// Importing this file for its helpers must not start the benchmark.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
