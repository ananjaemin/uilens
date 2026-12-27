#!/usr/bin/env node
/**
 * Render the 26-second launch film: 1920×1080, 30 fps, H.264 + AAC stereo. The look is DESIGN.md.
 *
 *   Act 1   0.0 –  3.5 s   what uilens is, then its name, see --opening
 *   Act 2   3.5 –  8.0 s   web modal: unseen frame webapp_00179, live runs/webapp-lens output
 *   Act 3   8.0 – 12.5 s   native Android: unseen frame android_00045, live runs/android-lens output
 *   Act 4  12.5 – 22.0 s   <canvas> race: two recorded traces of one board at 1×, then every model
 *   Act 5  22.0 – 26.0 s   four hits, closing slate, cut to black
 *
 * Openings a and b are one second longer, so everything after them runs one second later.
 * A rival's number never opens the film: alone on screen it reads as the cost of uilens.
 *
 * Everything sits on a 120 BPM grid. Picture and sound share one cue sheet (CUE). The race starts
 * off the grid on purpose, so that the last step of the uilens trace ends on the downbeat at 14.0 s.
 * Its clicks keep the times the trace recorded.
 *
 * Numbers come from runs/*.json and the trace files. Boxes come from a lens run made now, except the
 * dashed ones, which are the stored DOM labels. The page is a pure function of time. Fast frames are
 * averaged over a 180° shutter in linear light. The music is synthesized here. No external request,
 * no external asset. Needs ffmpeg and ffprobe on PATH.
 *
 * Usage: node benchmarks/record-launch-promo.mjs [--out runs/uilens-launch-promo.mp4] [--workers 4]
 *          [--opening c|a|b]                       c: the product and its numbers over the page of act 2, etched and laser-scanned
 *                                                  a: the same page behind a VLM readout and a uilens readout; needs --out
 *                                                  b: those readouts alone, then through the aperture; needs --out
 *          [--draft]                               one 1× sample per frame, for checking the timing
 *          [--stills 1.0,6.0 --stills-dir <dir>]   only write PNG frames, no film
 *          [--sound <file.wav>]                    only write the soundtrack
 *          [--span 12,16 --out <file.mp4>]         only render these seconds, without sound
 *          [--span 0,8.5 --audio --out <file.mp4>] the same with its stretch of the soundtrack
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { planWebappFrames } from "../packages/capture/dist/capture-webapp.js";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNS = join(ROOT, "runs");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");
const sharp = createRequire(new URL("../packages/runtime/package.json", import.meta.url))("sharp");

const SIZE = { width: 1920, height: 1080 };
const FPS = 30;
const LENGTH = 26; // seconds from bar 1 to the end
const SHUTTER = 0.5 / FPS; // 180°
const MIN_FONT_PX = 20;
const RACE_SEED = 40001;

const AMBER = "#F59E0B"; // uilens output only
const AMBER_HI = "#FBBF24";
const [CANVAS, SURFACE, INK, INK2, QUIET, BASE] = ["#09090A", "#111113", "#F4F4F0", "#A1A1AA", "#787880", "#52525B"];
const HAIR = "rgba(255,255,255,.09)";
const MONO = "'JetBrainsMono Nerd Font','JetBrainsMono NF','SF Mono',monospace";
const [LEFT, RIGHT] = [120, 1800]; // the live area inside the viewfinder

/** The models in the film, slowest first. The race runs the third one. */
const RIVALS = [["openai-gpt-6.3-astra", "GPT-6.3 Astra"], ["openai-gpt-6.2-sol", "GPT-6.2 Sol"], ["anthropic-claude-opus-5-6", "Claude Opus 5.6"], ["anthropic-claude-sonnet-5-6", "Claude Sonnet 5.6"]];
const RACER = RIVALS[2];

/**
 * Act 1. `zero` is where bar 1 starts: a and b open on a two-beat pickup. `hits` are the cuts between the
 * readouts, the last one brings the name, and `lock` is the reticle that closes on it. In c the beam crosses
 * the page between the times `scan`, over the share `over` of its width, and the name is gone by act 2 from `clear` on.
 */
const OPENINGS = {
  a: { zero: 1, hits: [0, 1.75, 3.5], lock: 3.625 },
  b: { zero: 1, hits: [0, 1.5, 3], lock: 3.25 },
  c: { zero: 0, hits: [0, 2], lock: 2, scan: [0, 1.75], over: [0.02, 0.86], clear: 3.25 },
};
const OPENING = "c";

// ------------------------------------------------------------------ data

const readJson = (file) => JSON.parse(readFileSync(join(RUNS, file), "utf8"));
const count = (value) => Math.round(value).toLocaleString("en-US");
const dataUri = (png) => `data:image/png;base64,${png.toString("base64")}`;

/** Fail loudly on a renamed field, so "undefined" or NaN never reaches the film. */
function field(source, path) {
  const value = path.split(".").reduce((at, key) => at?.[key], source);
  if (value === undefined || value === null) throw new Error(`missing field "${path}"`);
  return value;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const iou = (a, b) => {
  const area = ([x1, y1, x2, y2]) => Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const both = area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
  return both / (area(a) + area(b) - both);
};
const only = (items, what) => {
  if (items.length !== 1) throw new Error(`expected exactly one ${what}, got ${items.length}`);
  return items[0];
};

function loadTrace(player, kind) {
  const trace = readJson(`vlm-studio-traces/${player}-seed-${RACE_SEED}.json`);
  if (trace.kind !== kind || trace.seed !== RACE_SEED || !trace.completed) throw new Error(`${player}: not a completed ${kind} trace of seed ${RACE_SEED}`);
  if (trace.steps.filter((step) => step.hit).length !== trace.totalSteps || trace.steps.at(-1).cumTokens !== trace.totalTokens) throw new Error(`${player}: the steps do not add up to the board totals`);
  return trace;
}

function loadNumbers() {
  const [a11y, android, studio, nodetrail] = ["a11y-tokens", "android", "vlm-studio", "vlm-canvas"].map((name) => readJson(`bench-${name}.json`));
  const [vlm, own] = [loadTrace(RACER[0], "vlm"), loadTrace("uilens", "uilens")];
  const summary = (bench, id) => field(only(bench.runs.filter((run) => run.id === id), id), "summary");
  const boards = field(studio, "board.seeds").length;
  const steps = boards * field(studio, "board.stepsPerBoard");
  const ownMs = field(summary(studio, "uilens"), "medianBoardMs");
  const models = [...RIVALS, ["uilens", "uilens"]].map(([id, name]) => {
    const s = summary(studio, id);
    if (s.stepsCleared !== `${steps} / ${steps}` || s.wrongClicks !== 0) throw new Error(`${id}: the film says ${steps}/${steps} with 0 misses`);
    return { id, name, ms: s.medianBoardMs, tokens: s.totalTokens / boards, times: (s.medianBoardMs / ownMs).toFixed(1) };
  });
  if (!models.every((model, i) => i === 0 || model.ms < models[i - 1].ms)) throw new Error("RIVALS must run from slowest to fastest");
  const trail = field(summary(nodetrail, "uilens"), "medianBoardMs");
  const trailTimes = nodetrail.runs.filter((run) => run.kind === "vlm").map((run) => Math.round(field(run, "summary.medianBoardMs") / trail));
  const live = (path) => field(android, `live.summary.${path}.median`);
  const modal = (tool) => field(a11y, `summary.modalScreens.${tool}.tokens.median`);
  return {
    vlm, own, models, boards, steps,
    sizeMb: (own.modelBytes / 1e6).toFixed(2),
    cpu: field(studio, "environment.cpu").replace("Apple ", "").toUpperCase(),
    threads: own.threads,
    tokens: Math.round(modal("uilens")), ariaTokens: Math.round(modal("ariaAiMode")),
    smaller: field(a11y, "summary.modalScreens.ariaAiModeToUilensMedianTokenRatio").toFixed(1),
    hidden: field(a11y, "behindModal.controls"),
    leaked: field(a11y, "behindModal.uilensReportedAsInteractive"), ariaLeaked: field(a11y, "behindModal.ariaAiModeControlsListed"),
    // Full pipeline per frame in Node. Not ort_latency_ms, which is session.run only.
    frameMs: median(field(readJson("test-summaries.json"), "e2eTimes")).toFixed(1),
    dumpMs: live("uiautomator.dumpMs"), androidMs: live("uilens.screencapPlusObserveMs"),
    liveScreens: field(android, "live.summary.screens"),
    f1: (field(android, "offline.accuracy.controlF1") * 100).toFixed(1), precision: (field(android, "offline.accuracy.precision") * 100).toFixed(1),
    testScreens: field(android, "offline.accuracy.images"), androidThreads: field(android, "environment.threads"),
    trailRange: `${Math.min(...trailTimes)}–${Math.max(...trailTimes)}×`, trailSeconds: (trail / 1000).toFixed(2),
  };
}

const findRecord = (set, id) => {
  const records = readFileSync(join(ROOT, `data/${set}/dataset.jsonl`), "utf8").trim().split("\n").map((row) => JSON.parse(row));
  const index = records.findIndex((record) => record.id === id);
  if (records[index]?.split !== "test") throw new Error(`${id} is not a test frame`);
  return { record: records[index], index, total: records.length, png: readFileSync(join(ROOT, `data/${set}`, records[index].image)) };
};

async function observe(lens, threads, png) {
  const engine = await UiLensEngine.load(join(RUNS, lens), { threads });
  try {
    return await engine.observe(png);
  } finally {
    await engine.close();
  }
}

/** The lens sees the stored frame. The picture is the same frame replayed at a higher pixel density. */
async function loadModal(browser, threads) {
  const { record, index, total, png } = findRecord("webapp", "webapp_00179");
  const { elements } = await observe("webapp-lens", threads, png);
  const isBehind = (el) => el.states.includes("occluded_behind_modal");
  const [behind, front] = [record.elements.filter(isBehind), record.elements.filter((el) => !isBehind(el))];
  // Center hits, not IoU: a 17 px checkbox is one click target even when its box is a few pixels off.
  const hits = (el, { role, bbox: [x1, y1, x2, y2] }) => el.role === role && el.center[0] >= x1 && el.center[0] <= x2 && el.center[1] >= y1 && el.center[1] <= y2;
  if (elements.length !== front.length || !front.every((label) => elements.filter((el) => hits(el, label)).length === 1)) throw new Error("webapp_00179: the lens no longer returns exactly the modal's controls");

  const { query, viewport } = planWebappFrames(total, 0)[index];
  const demo = await openDemo("webapp-target");
  const page = await browser.newPage({ viewport, deviceScaleFactor: 4 });
  try {
    await page.goto(`${demo.url}/?${new URLSearchParams(query)}`);
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
    const truth = await page.evaluate(() => window.__UILENS_DOM_GT__());
    if (!isDeepStrictEqual(truth, { screen_states: record.screen_states, elements: record.elements })) throw new Error("webapp_00179: the replayed frame does not match the dataset");
    const image = dataUri(await page.screenshot({ type: "png", animations: "disabled", caret: "hide" }));
    const modal = await page.evaluate(() => {
      const dialog = document.querySelector("[data-uilens-dialog]");
      const { left, top, right, bottom } = dialog.getBoundingClientRect();
      return { box: [left, top, right, bottom], radius: parseFloat(getComputedStyle(dialog).borderTopLeftRadius) };
    });
    const label = only(front.filter((el) => el.text === "Create task"), "Create task button");
    const target = elements.reduce((best, el) => (iou(el.bbox, label.bbox) > iou(best.bbox, label.bbox) ? el : best));
    return { image, size: record, elements, behind, modal, target };
  } finally {
    await page.close();
    await demo.close();
  }
}

async function loadAndroid(threads) {
  const { record, png } = findRecord("android", "android_00045");
  const { elements } = await observe("android-lens", threads, png);
  if (!elements.every((el) => record.elements.some((label) => iou(el.bbox, label.bbox) >= 0.5))) throw new Error("android_00045: the lens drew a box that matches no label");
  const by = (role) => elements.filter((el) => el.role === role);
  const [icon, target] = [only(by("icon_button"), "icon_button"), only(by("checkbox_toggle"), "checkbox_toggle")];
  const rows = by("menu_item").sort((a, b) => a.center[1] - b.center[1]);
  if (rows.length + 2 !== elements.length) throw new Error("android_00045: a detected role has no callout");
  return { image: dataUri(png), size: record, elements, icon, target, rows };
}

/** The demo canvas at every step of the race board. */
async function loadBoards(browser, { totalSteps, viewport }) {
  const demo = await openDemo("canvas-studio");
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  try {
    await page.goto(demo.url);
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
    const images = [];
    for (let step = 0; step <= totalSteps; step++) {
      await page.evaluate(([seed, n]) => window.__STUDIO_SET_STATE__(seed, n), [RACE_SEED, step]);
      images.push(dataUri(await page.locator("#studio").screenshot({ type: "png" })));
    }
    return images;
  } finally {
    await page.close();
    await demo.close();
  }
}

// ------------------------------------------------------------------ cue sheet

/** CSS cubic-bezier(). Also runs in the page. */
function bezier(x1, y1, x2, y2) {
  const curve = (a, b, s) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  return (x) => {
    if (x <= 0 || x >= 1) return x <= 0 ? 0 : 1;
    let [low, high] = [0, 1];
    for (let i = 0; i < 24; i++) curve(x1, x2, (low + high) / 2) < x ? (low = (low + high) / 2) : (high = (low + high) / 2);
    return curve(y1, y2, low);
  };
}
const SCAN_EASE = [0.4, 0.1, 0.5, 0.95];

/** Seconds. A cue is the moment of impact: things move before it and are at rest on it. */
function cueSheet(n, opening) {
  const open = OPENINGS[opening];
  const { zero } = open;
  const on = (...times) => times.map((t) => zero + t);
  const drop = zero + 14; // the downbeat of bar 8
  return {
    opening, open, barZero: zero, duration: zero + LENGTH,
    web: { cut: zero + 3.5, scan: on(4, 4.75), loupe: zero + 5, stats: on(5.5, 6, 6.5) },
    phone: { cut: zero + 8, scan: on(8.5, 9.25), loupe: zero + 9.75, bars: zero + 10.5 - n.dumpMs / 1000, slam: zero + 10.5, f1: zero + 11 },
    hush: zero + 12, // the bar goes silent
    race: { cut: zero + 12.5, start: drop - n.own.boardTotalMs / 1000, drop, left: zero + 15, right: zero + 16.5, wide: zero + 18 },
    board: { cut: zero + 19, line: zero + 19.25, rows: on(19.5, 19.75, 20, 20.25, 20.5) },
    flash: on(22, 22.5, 23, 23.25),
    slate: { cut: zero + 23.5, line: zero + 24, strip: zero + 24.25, black: zero + 25.5 },
  };
}

/** Every kick drum, [time, weight]. The picture breathes with it. Weight 1 is a slam and also shakes the camera. */
function kickList(cue) {
  const { open, web, phone, race, board, flash, slate } = cue;
  const slams = [...open.hits, web.cut, ...web.stats, phone.cut, phone.slam, phone.f1, race.cut, race.drop, board.cut, board.rows.at(-1), ...flash, slate.cut];
  const act1 = Array.from({ length: web.cut * 2 }, (_, i) => i / 2);
  const pulse = [...act1, ...[4, 5, 7, 7.75, 9, 10, 11.5, 14.5, 15, 15.5, 16, 16.5, 17, 17.5, 18, 18.5, 19.5, 20, 21, 21.5, 21.75].map((t) => cue.barZero + t)];
  return [...slams.map((t) => [t, 1]), ...pulse.filter((t) => !slams.includes(t)).map((t) => [t, 0.55])].sort((a, b) => a[0] - b[0]);
}

/** When a scan line that eases from `from` to `to` reaches `position`. */
function scanTime([start, end], from, to, position) {
  const ease = bezier(...SCAN_EASE);
  let [low, high] = [0, 1];
  for (let i = 0; i < 24; i++) from + (to - from) * ease((low + high) / 2) < position ? (low = (low + high) / 2) : (high = (low + high) / 2);
  return start + (end - start) * low;
}

// ------------------------------------------------------------------ drawing helpers

const attrs = (values) => Object.entries(values).map(([key, value]) => (key === "id" ? `id="${value}"` : `data-${key}='${JSON.stringify(value)}'`)).join(" ");
const T = (x, y, cls, html, { align = "left", css = "", ...motion } = {}) => {
  const place = align === "left" ? `left:${x}px` : align === "right" ? `right:${SIZE.width - x}px;transform-origin:100% 60%` : `left:${x - 960}px;width:1920px;text-align:center;transform-origin:50% 60%`;
  return `<div class="t ${cls}" style="${place};top:${y}px;${css}" ${attrs(motion)}>${html}</div>`;
};
const rule = (x, y, w, h = 1, color = HAIR, motion = {}) => `<i style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:${color}" ${attrs(motion)}></i>`;
const dots = (parts) => parts.join(`<span class="dot">·</span>`);
const layer = (body, extra = "") => `<svg class="art" width="1920" height="1080" viewBox="0 0 1920 1080" fill="none" ${extra}>${body}</svg>`;
const tick = (x1, y1, x2, y2, opacity) => `<path d="M${x1} ${y1}L${x2} ${y2}" stroke="#fff" opacity="${opacity}"/>`;

/** Edges of a six-blade iris: from the inner hexagon of radius r out to the rim R. Also runs in the page. */
function irisEdges(cx, cy, R, r, turn = 0) {
  const point = (i) => [r * Math.cos(((i * 60 + turn) * Math.PI) / 180), r * Math.sin(((i * 60 + turn) * Math.PI) / 180)];
  return Array.from({ length: 6 }, (_, i) => {
    const [[ax, ay], [bx, by]] = [point(i), point(i + 1)];
    const [ux, uy] = [(bx - ax) / r, (by - ay) / r]; // a hexagon's side equals its radius
    const along = ax * ux + ay * uy;
    const reach = Math.sqrt(along ** 2 - (r * r - R * R)) - along;
    return [[cx + ax, cy + ay], [cx + ax + ux * reach, cy + ay + uy * reach]];
  });
}

/** A reticle the page animates: L-corners that close in on `box` at time `t`. */
const lock = (box, t, { arm = 11, w = 2, under = 1.6, o = 1 } = {}) => `<g data-lock='${JSON.stringify({ box, t, arm, w, under, o })}'>${under ? `<path stroke="${CANVAS}" stroke-linecap="square"/>` : ""}<path stroke="${AMBER}"/></g>`;
const appear = (at, body, dur = 0.12) => `<g data-in='${JSON.stringify([at - dur, dur, "fade"])}'>${body}</g>`;
const leader = (d, x, y) => `<path d="${d}" stroke="${AMBER}" stroke-width="1.6" opacity=".9"/><circle cx="${x}" cy="${y}" r="3.2" fill="${AMBER}"/>`;

/** Round magnifier. The page draws the picture into its canvas, turns the focus ring and pulls focus at `t`. */
function loupe({ id, x, y, r, k, t, target, gap = 4 }) {
  const c = r + 32;
  const [w, h] = [(target.bbox[2] - target.bbox[0]) * k, (target.bbox[3] - target.bbox[1]) * k];
  const ring = Array.from({ length: 120 }, (_, i) => {
    const [a, major] = [(i * 3 * Math.PI) / 180, i % 10 === 0];
    const [from, to] = [r + 9, r + (major ? 26 : 16)];
    return tick(c + from * Math.cos(a), c + from * Math.sin(a), c + to * Math.cos(a), c + to * Math.sin(a), major ? 0.75 : 0.36);
  }).join("");
  const box = [c - w / 2 - gap, c - h / 2 - gap, c + w / 2 + gap, c + h / 2 + gap];
  const sight = `<path d="M${c} ${box[1] - 13}V${box[1]}M${c} ${box[3]}V${box[3] + 13}M${box[0] - 13} ${c}H${box[0]}M${box[2]} ${c}H${box[2] + 13}" stroke="${AMBER}" stroke-width="2"/>`;
  return `<div class="loupe" id="${id}" data-loupe='${JSON.stringify({ t, r, k })}' data-keepout style="left:${x - c}px;top:${y - c}px;width:${c * 2}px;height:${c * 2}px">
    <div class="glass" style="inset:32px"><canvas></canvas></div>
    <svg class="ring" width="${c * 2}" height="${c * 2}" fill="none" stroke-width="1.4">${ring}</svg>
    <svg width="${c * 2}" height="${c * 2}" fill="none"><circle cx="${c}" cy="${c}" r="${r}" stroke="#fff" stroke-opacity=".6" stroke-width="1.6"/>${lock(box, t, { arm: 26, w: 3 })}${appear(t, sight)}</svg></div>`;
}

const mark = (size, id = "") => {
  const blades = irisEdges(17, 17, 11.5, 5.4, 60).map(([a, b]) => `M${a}L${b}`).join("");
  return `<svg ${id && `id="${id}"`} class="mark" width="${size}" height="${size}" viewBox="0 0 34 34" fill="none" stroke="${INK}"><circle cx="17" cy="17" r="11.5" stroke-width="1.6"/><path class="iris" d="${blades}" stroke-width="1.3"/>
    <path d="M17 0V4M17 30V34M0 17H4M30 17H34" stroke-width="1.6"/><circle cx="17" cy="17" r="1.7" fill="${AMBER}" stroke="none"/></svg>`;
};
const lockup = (id, y, size) => `<div class="lockup" id="${id}" style="top:${y - size * 0.6}px;height:${size * 1.2}px;font-size:${size}px;gap:${size * 0.17}px">${mark(size * 0.8, `${id}-mark`)}<span>uilens</span></div>`;

const CSS = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body, main { width: 1920px; height: 1080px; overflow: hidden; position: relative; }
  body { background: ${CANVAS}; color: ${INK}; font-family: 'Helvetica Neue','Avenir Next',sans-serif; font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; }
  section, .art, .fill { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; }
  i { position: absolute; display: block; transform-origin: 0 50%; }
  .t { position: absolute; white-space: nowrap; line-height: 1; transform-origin: 0 60%; }
  .m { font-family: ${MONO}; font-size: 20px; letter-spacing: .02em; }
  .tag { font-family: ${MONO}; font-size: 24px; letter-spacing: -.01em; }
  .cap { letter-spacing: .07em; }
  #opening .t { text-shadow: 0 0 10px ${CANVAS}, 0 0 34px ${CANVAS}; }
  .giant { font-weight: 700; letter-spacing: -.024em; } .dash { margin: 0 .04em 0 .035em; }
  .shade { background: linear-gradient(90deg, rgba(9,9,10,.62) 45%, transparent 88%); }
  .shade.mid { position: absolute; left: 60px; top: 120px; width: 1800px; height: 860px; background: radial-gradient(closest-side, rgba(9,9,10,.68) 35%, transparent); }
  #shade-hero { background: linear-gradient(90deg, rgba(9,9,10,.6) 50%, rgba(9,9,10,.22) 80%, rgba(9,9,10,.1)), linear-gradient(0deg, rgba(9,9,10,.6) 12%, transparent 30%); }
  #shade-name { background: radial-gradient(1240px 620px at 50% 50%, rgba(9,9,10,.86) 45%, rgba(9,9,10,.3)); }
  .lit .dot { color: ${INK2}; }
  #slash { position: absolute; left: 0; top: 0; width: 0; height: 1080px; transform-origin: 0 0; } #slash i { height: 1080px; background: ${AMBER_HI}; }
  #slash div { position: absolute; left: -150px; width: 300px; height: 1080px; background: linear-gradient(90deg, ${[0, 0.03, 0.09, 0.2, 0.34, 0.62, 0.34, 0.2, 0.09, 0.03, 0].map((o, i) => `rgba(245,158,11,${o}) ${[0, 17, 30, 40, 45, 50, 55, 60, 70, 83, 100][i]}%`).join(", ")}); }
  .eyebrow { font-family: ${MONO}; font-size: 40px; letter-spacing: .06em; }
  .mega { font-size: 640px; font-weight: 700; letter-spacing: -.07em; }
  .huge { font-size: 290px; font-weight: 300; letter-spacing: -.055em; }
  .word { font-size: 104px; font-weight: 700; letter-spacing: -.045em; }
  .stat { font-size: 196px; font-weight: 300; letter-spacing: -.06em; }
  .num { font-weight: 300; letter-spacing: -.045em; }
  .unit { font-size: 40px; font-weight: 700; letter-spacing: -.03em; }
  .name { font-size: 62px; font-weight: 700; letter-spacing: -.045em; }
  .q { color: ${QUIET}; } .s { color: ${INK2}; } .a { color: ${AMBER}; }
  .dot { color: ${BASE}; margin: 0 .55em; }
  .world { perspective: 1400px; }
  .plane { transform-style: preserve-3d; }
  .plate { position: absolute; overflow: hidden; }
  .plate canvas { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
  .slab { position: absolute; }
  .loupe { position: absolute; border-radius: 50%; background: ${CANVAS}; }
  .loupe svg { position: absolute; left: 0; top: 0; }
  .glass { position: absolute; border-radius: 50%; overflow: hidden; background: ${CANVAS}; }
  .glass canvas { position: absolute; left: 50%; top: 50%; }
  .glass::after { content: ""; position: absolute; inset: 0; border-radius: 50%; background: radial-gradient(closest-side, transparent 74%, rgba(9,9,10,.5)); }
  #ruler { position: absolute; left: ${LEFT}px; top: 34px; width: ${RIGHT - LEFT}px; height: 15px; overflow: hidden; }
  #ruler svg { position: absolute; left: -120px; top: 0; }
  .lockup { position: absolute; left: 0; width: 1920px; display: flex; justify-content: center; align-items: center; font-weight: 700; letter-spacing: -.055em; line-height: 1; white-space: nowrap; }
  .lockup .mark { overflow: visible; } .lockup span { margin-top: -.06em; }
  .strip { position: absolute; left: 0; width: 1920px; display: flex; justify-content: center; white-space: nowrap; }
  .strip span { padding: 0 38px; font-family: ${MONO}; font-size: 28px; line-height: 44px; color: ${INK2}; }
  .strip span + span { border-left: 1px solid rgba(255,255,255,.22); }
  .glow { position: absolute; background: radial-gradient(closest-side, rgba(245,158,11,.34), rgba(245,158,11,.1) 45%, transparent); }
`;

// ------------------------------------------------------------------ scenes

const heading = (parts) => `<div class="t" style="left:${LEFT}px;top:76px;display:flex;align-items:center;gap:12px;font-size:36px;font-weight:700;letter-spacing:-.05em">${mark(38)}<span>uilens</span></div>${T(RIGHT, 86, "m cap s", dots(parts), { align: "right" })}`;
const telemetry = (parts, y = 1000, motion = {}) => T(LEFT, y, "m q", dots(parts), motion);

const SLASH = `<div id="slash"><div></div><i></i></div>`;
/** `lines` are [text, font size, y of the baseline]. */
const giants = (lines) => lines.map(([html, size, base]) => T(LEFT - size * 0.05, base - size * 0.857, "giant", html, { css: `font-size:${size}px` })).join("");
const nameRead = (focus, line, size) => `<div class="fill" id="name-read">${lockup("intro", 450, 300)}${layer(`<g id="intro-lock">${lock([0, 0, 1, 1], focus)}</g>`)}${T(960, 790 - size / 2, "", line, { align: "center", id: "intro-line", css: `font-size:${size}px;font-weight:700;letter-spacing:-.045em` })}</div>`;

/** Act 1, cut C. What the product does and what it costs, held still over the scanned page, then the name. No rival in sight. */
function productScene(n, cue) {
  const proof = [[`${n.sizeMb} MB`, "ONNX"], [`${n.frameMs} ms`, "CPU"], [n.own.totalTokens, "LLM tokens"]];
  // The shades lie over the beam, so it burns beside the type and only glows behind it.
  return `<section id="opening" class="lit" data-span="[0,${cue.web.cut}]">${SLASH}<div class="fill" id="shade-hero"></div><div class="fill" id="shade-name"></div>
    <div class="fill" id="hero-read">${T(LEFT, 112, "eyebrow", dots(["LOCAL UI PERCEPTION", "NO GPU", "APACHE-2.0"]))}${giants([[`<span style="margin-left:.055em">Your UI,</span>`, 290, 446], ["compiled.", 290, 728]])}
      ${T(LEFT, 872, "", dots(proof.map(([value, label]) => `<span class="a">${value}</span> ${label}`)), { css: "font-size:70px;font-weight:700;letter-spacing:-.03em" })}</div>
    ${nameRead(cue.open.lock, dots(["Web", "&lt;canvas&gt;", "Android", "MCP"]), 76)}</section>`;
}

/** Act 1, cuts A and B. Two readouts in one frame, held still, then the name. */
function openScene(n, cue) {
  if (cue.opening === "c") return productScene(n, cue);
  const { hits, lock: focus } = cue.open;
  const [astra, , opus] = n.models;
  const seconds = (model) => (model.ms / 1000).toFixed(2);
  const amber = (value) => `<span class="a">${value}</span>`;
  const readout = (id, eyebrow, lines, foot) => `<div class="fill" id="${id}">${T(LEFT, 108, "eyebrow", eyebrow)}
    ${giants(lines)}${T(LEFT, 926, "eyebrow", foot, { css: "letter-spacing:-.01em" })}</div>`;
  const steps = n.vlm.totalSteps;
  const vlm = [[`${Math.floor(opus.ms / 1000)}<span class="dash">–</span>${Math.ceil(astra.ms / 1000)} s`, 470, 566], [`${count(Math.round(opus.tokens / 1000) * 1000)} TOKENS`, 250, 822]];
  const names = dots([opus, astra].map((model) => `<span class="s">${model.name}</span> ${seconds(model)} s`));
  const own = cue.opening === "a"
    ? readout("own-read", dots(["LOCAL LENS", "PER SCREEN"]), [[`${amber(n.sizeMb)} MB ${amber("·")} ${amber(n.own.totalTokens)} TOKENS`, 182, 424], [`${amber(n.frameMs)} ms<span style="font-size:138px;margin-left:.22em">ON CPU</span>`, 330, 752]], dots(["Local ONNX", "Web", "&lt;canvas&gt;", "Android"]))
    : readout("own-read", dots(["LOCAL LENS", `SAME ${steps} CLICKS`]), [[`${amber(seconds(n.models.at(-1)))} s`, 470, 566], [`${amber(n.own.totalTokens)} TOKENS`, 250, 822]], `${n.sizeMb} MB CPU ONNX`);
  // Cut A: two shades that quiet the page behind the type, and the beam, which stays bright on top of them.
  const light = cue.opening === "a" ? `<div class="fill shade" id="shade-left"></div><div class="shade mid" id="shade-mid"></div>${SLASH}` : "";
  return `<section id="opening" data-span="[0,${cue.web.cut + 0.1}]">${light}
    ${readout("vlm-read", dots(["FRONTIER VLMS", `${steps} CANVAS CLICKS`]), vlm, names)}${own}
    ${nameRead(focus, "Compile your UI into a local lens.", 92)}</section>`;
}

/** Act 2. The page splits in depth: the hidden controls fall back, the modal comes forward. */
function modalScene(n, { size, elements, behind, modal, target }, cue) {
  const { cut, scan, loupe: focus, stats } = cue.web;
  const [w, x, y] = [1130, 88, 150];
  const k = w / size.width;
  const h = size.height * k;
  const box = ([x1, y1, x2, y2]) => [x + x1 * k, y + y1 * k, x + x2 * k, y + y2 * k];
  const pass = (at) => scanTime(scan, x, x + w, at);
  const L = { id: "modal-loupe", x: 1066, y: 742, r: 146, k: 2, t: focus, target };
  const locks = elements.map((el) => ({ box: box(el.bbox).map((v, i) => v + (i < 2 ? -1 : 1)), t: pass(box(el.bbox)[2]) }));
  // Cut C: the same boxes, already found while the beam of act 1 crosses the engraving.
  const { scan: glide, over } = cue.open;
  const early = glide ? locks.map(({ box }) => ({ box, t: scanTime(glide, x + w * over[0], x + w * over[1], box[2]) })) : [];
  const hook = glide ? layer(early.map((l) => lock(l.box, l.t, { arm: 17, w: 3 })).join(""), 'id="hook" style="transform:translateZ(3px)"') : "";
  const dashed = behind.map((el) => {
    const [x1, y1, x2, y2] = box(el.bbox);
    return `<g data-in='${JSON.stringify([pass((x1 + x2) / 2), 0.2, "fade"])}'><path d="M${x1} ${y1}H${x2}V${y2}H${x1}Z"/></g>`;
  }).join("");
  const [mx1, my1, mx2, my2] = box(modal.box);
  const [, ty1, tx2, ty2] = box(target.bbox);
  const my = (ty1 + ty2) / 2;
  const rim = L.x - Math.sqrt((L.r + 26) ** 2 - (L.y - my) ** 2);
  const [cx, rows] = [1316, [150, 412, 674, 936]];
  const row = (i, value, unit, note, before) => `${before ? T(cx - 6, rows[i] + 94, "num q", before, { css: "font-size:124px", show: [cut, stats[i] - 0.07] }) + T(cx, rows[i] + 222, "tag q", "Playwright ARIA AI mode", { show: [cut, stats[i] - 0.07] }) : ""}
    ${T(cx - 8, rows[i] + 38, "stat", value, { in: [stats[i], 0.12, "slam", 1.7], show: [stats[i] - 0.12, 99] })}
    ${T(cx, rows[i] + 18, "unit", unit, before ? {} : { show: [stats[i], 99] })}
    ${T(cx, rows[i] + 222, "tag a", note, { show: [stats[i], 99] })}`;
  const plate = `left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:8px`;
  const html = `<section class="world" id="web" style="perspective-origin:${x + w / 2}px ${y + h / 2}px" data-span="[${cue.opening === "b" ? cut - 0.2 : 0},${cue.phone.cut}]">
    <div class="fill plane" id="web-plane" style="transform-origin:${x + w / 2}px ${y + h / 2}px">
      <div class="fill plane" id="web-back" style="transform-origin:inherit">
        <div class="slab" style="${plate};background:#1b1b1e;box-shadow:0 0 0 1px rgba(255,255,255,.3);transform:translateZ(-16px)"></div><div class="slab" style="${plate};background:#0c0c0e;transform:translateZ(-8px)"></div>
        <div class="plate" id="web-plate" style="${plate};box-shadow:0 0 0 1px rgba(255,255,255,.24)"><canvas id="raw"></canvas><canvas id="scanned"></canvas><canvas id="etched"></canvas><canvas id="lit"></canvas></div>
        ${layer(`<clipPath id="behind"><path clip-rule="evenodd" d="M${x} ${y}h${w}v${h}h${-w}ZM${mx1} ${my1}H${mx2}V${my2}H${mx1}Z"/></clipPath><g clip-path="url(#behind)" stroke="#C4C4CC" stroke-opacity=".62" stroke-width="1.4" stroke-dasharray="6 5">${dashed}</g>`, 'style="transform:translateZ(1px)"')}
      </div>
      <div class="fill plane" id="web-front" style="transform-origin:inherit">
        <div class="plate" id="dialog" style="left:${mx1}px;top:${my1}px;width:${mx2 - mx1}px;height:${my2 - my1}px;border-radius:${modal.radius * k}px"><canvas></canvas></div>
        ${layer(`${locks.map((l) => lock(l.box, l.t, { arm: 13, w: 2.6 })).join("")}${appear(L.t, leader(`M${tx2 + 5} ${my}H${rim}`, tx2 + 5, my))}`, 'style="transform:translateZ(1px)"')}
        ${loupe(L)}
      </div>${hook}
      <div class="fill" id="beam" style="transform-origin:0 0"><div class="glow" style="left:-110px;top:${y - 110}px;width:220px;height:${h + 220}px"></div><i style="left:-1.5px;top:${y - 26}px;width:3px;height:${h + 52}px;background:${AMBER_HI}"></i>
        <i style="left:-14px;top:${y - 26}px;width:28px;height:3px;background:${AMBER_HI}"></i><i style="left:-14px;top:${y + h + 23}px;width:28px;height:3px;background:${AMBER_HI}"></i></div>
    </div>
    <div class="fill" id="web-side">
      ${heading(["WEB MODAL", `${behind.length} CONTROLS TRAPPED BEHIND IT`])}
      ${rows.map((ry, i) => rule(cx, ry, RIGHT - cx, 2, "rgba(255,255,255,.16)", { in: [cut + i * 0.05, 0.4, "draw"] })).join("")}
      ${row(0, n.tokens, "tokens", `${n.smaller}× smaller than ARIA AI`, count(n.ariaTokens))}
      ${row(1, `${n.leaked}/${n.hidden}`, "leaked", `ARIA AI mode lists ${n.ariaLeaked}`, `${n.ariaLeaked}/${n.hidden}`)}
      ${row(2, n.frameMs, "ms on CPU", `${n.sizeMb} MB ONNX, no GPU`)}
      ${T(LEFT, y + h + 56, "tag", `<span class="a">${elements.length}</span> clickable`, { css: "font-size:28px", in: [scan[1], 0.25, "rise"] })}
      ${T(LEFT + 230, y + h + 56, "tag s", `${behind.length} occluded_behind_modal`, { css: "font-size:28px", in: [scan[1] + 0.05, 0.25, "rise"] })}
      ${T(L.x + 22, L.y + L.r + 74, "tag", `${target.role} <span class="a">· ${target.score.toFixed(2)}</span>`, { align: "center", css: "font-size:28px", in: [L.t, 0.2, "rise"] })}
      ${telemetry(["UNSEEN SCREENS, MEDIANS", `CPU ${n.threads}T ${n.cpu}`, "NO OCR", "AMBER: LIVE LENS OUTPUT", "DASHED: DOM LABELS"])}
    </div></section>`;
  return { html, x, locks: locks.map((l) => l.t), hook: early.map((l) => l.t), plate: { w, h }, dialog: { box: modal.box, w: mx2 - mx1, h: my2 - my1 }, loupe: { ...L, target: target.bbox } };
}

/** Act 3. A phone with real thickness turns to face the camera. */
function androidScene(n, { size, icon, target, rows }, cue) {
  const { cut, scan, loupe: focus, slam, f1 } = cue.phone;
  const [h, x, y] = [790, 176, 152];
  const k = h / size.height;
  const w = size.width * k;
  const box = ([x1, y1, x2, y2]) => [x + x1 * k, y + y1 * k, x + x2 * k, y + y2 * k];
  const mid = (el) => y + ((el.bbox[1] + el.bbox[3]) / 2) * k;
  const locks = [[icon, 10, 0, 1], [target, 10, -2, 1], ...rows.map((el) => [el, 11, 4, 0.8])].map(([el, arm, inset, o]) => {
    const [x1, y1, x2, y2] = box(el.bbox);
    return { box: [Math.max(x1, x) + inset, y1 + inset, Math.min(x2, x + w) - inset, y2 - inset], arm, o, t: scanTime(scan, y, y + h, y2) };
  });
  const L = { id: "phone-loupe", x: 846, y: 468, r: 184, k: 1.35, t: focus, target };
  const [ib, tb] = [box(icon.bbox), box(target.bbox)];
  const [labelX, spine, menuY, cx] = [622, x + w + 28, 812, 1124];
  const score = (el) => el.score.toFixed(2);
  const scores = rows.map((el) => el.score);
  const [c, bezel] = [`${x + w / 2}px ${y + h / 2}px`, `left:${x - 12}px;top:${y - 12}px;width:${w + 24}px;height:${h + 24}px;border-radius:46px`];
  const slabs = Array.from({ length: 13 }, (_, i) => `<div class="slab" style="${bezel};transform:translateZ(${-26 + i * 2}px);background:${i === 0 || i === 12 ? "#0B0B0D" : i % 6 === 0 ? "#4A4A50" : "#232326"};${i === 12 ? "box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.34)" : ""}"></div>`).join("");
  const bar = (id, by, name, own) => T(cx, by, `tag ${own ? "" : "s"}`, name, { css: "font-size:26px" }) + T(RIGHT, by - 16, `num ${own ? "a" : "s"}`, "", { align: "right", id: `${id}-ms`, css: "font-size:52px;font-weight:500" })
    + rule(cx, by + 50, RIGHT - cx, 14, "rgba(255,255,255,.07)") + rule(cx, by + 50, RIGHT - cx, 14, own ? AMBER : BASE, { id: `${id}-bar` }) + rule(cx, by + 43, 3, 28, own ? AMBER_HI : INK, { id: `${id}-tick` });
  const html = `<section class="world" id="android" style="perspective-origin:${c}" data-span="[${cut},${cue.hush}]">
    <div class="fill plane" id="phone" style="transform-origin:${c}">${slabs}
      <div class="plate" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:34px;transform:translateZ(.5px)"><canvas id="screen"></canvas></div>
      ${layer(locks.map((l) => lock(l.box, l.t, { arm: l.arm, w: 2.2, under: 0, o: l.o })).join(""), 'id="phone-locks" style="transform-origin:inherit"')}
      <div class="fill" id="sweep" style="transform-origin:0 0"><div class="glow" style="left:${x - 90}px;top:-80px;width:${w + 180}px;height:160px"></div><i style="left:${x - 28}px;top:-1.5px;width:${w + 56}px;height:3px;background:${AMBER_HI}"></i>
        <i style="left:${x - 28}px;top:-13px;width:3px;height:26px;background:${AMBER_HI}"></i><i style="left:${x + w + 25}px;top:-13px;width:3px;height:26px;background:${AMBER_HI}"></i></div></div>
    <div class="fill" id="phone-side">
      ${layer(appear(locks[0].t + 0.15, leader(`M${ib[2] + 6} ${mid(icon)}H${labelX - 14}`, ib[2] + 6, mid(icon)))
        + appear(L.t, leader(`M${tb[2] + 2} ${tb[1] - 2}L${tb[2] + 40} ${L.y}H${L.x - L.r - 30}`, tb[2] + 2, tb[1] - 2))
        + appear(scan[1] + 0.05, leader(`M${spine} ${mid(rows[0])}V${mid(rows.at(-1))}${rows.map((el) => `M${spine - 8} ${mid(el)}H${spine}`).join("")}M${spine} ${menuY}H${labelX - 14}`, spine, menuY)))}
      ${loupe({ ...L, gap: 0 })}
      ${T(labelX, mid(icon) - 14, "tag", `icon_button <span class="a">· ${score(icon)}</span>`, { css: "font-size:28px", in: [locks[0].t + 0.15, 0.2, "rise"] })}
      ${T(L.x, L.y + L.r + 52, "tag", `${target.role} <span class="a">· ${score(target)}</span>`, { align: "center", css: "font-size:28px", in: [L.t, 0.2, "rise"] })}
      ${T(labelX, menuY - 14, "tag", `menu_item <span class="a">· ${rows.length}×</span>`, { css: "font-size:28px", in: [scan[1] + 0.05, 0.2, "rise"] })}${T(labelX, menuY + 24, "m q", `${Math.min(...scores).toFixed(2)}–${Math.max(...scores).toFixed(2)}`, { in: [scan[1] + 0.1, 0.2, "rise"] })}
      ${heading(["NATIVE ANDROID", "ADB ONLY, NO SDK"])}
      ${T(cx - 16, 138, "huge s", "", { id: "dump-clock", show: [cut, slam - 0.07] })}${T(cx - 4, 424, "word q", "ms, and counting", { css: "font-size:62px", show: [cut, slam - 0.07] })}
      ${T(cx - 16, 138, "huge", `${(n.dumpMs / n.androidMs).toFixed(1)}<span class="a">×</span>`, { in: [slam, 0.12, "slam", 1.55], show: [slam - 0.12, 99] })}
      ${T(cx - 4, 408, "word", "FASTER", { show: [slam, 99] })}${T(RIGHT, 464, "tag s", "vs uiautomator", { align: "right", css: "font-size:28px", show: [slam, 99] })}
      ${bar("dump", 560, "adb uiautomator dump", false)}${bar("adb", 668, "adb screencap + uilens", true)}
      ${rule(cx, 780, RIGHT - cx, 2, "rgba(255,255,255,.16)")}
      ${T(cx - 8, 804, "num", `${n.f1}%`, { css: "font-size:150px;letter-spacing:-.06em", in: [f1, 0.12, "slam", 1.7], show: [f1 - 0.12, 99] })}
      ${T(RIGHT, 830, "unit", "F1 unseen", { align: "right", css: "font-size:52px", show: [f1, 99] })}${T(RIGHT, 902, "m s", `${n.testScreens} unseen screens`, { align: "right", show: [f1, 99] })}${T(RIGHT, 930, "m q", `${n.precision}% precision`, { align: "right", show: [f1, 99] })}
      ${telemetry([`LATENCY: MEDIAN OF ${n.liveScreens} LIVE SCREENS, PIXEL 9 EMULATOR`, `CPU ${n.androidThreads}T ${n.cpu}`, "NO OCR", "BARS RUN AT 1×"])}
    </div></section>`;
  return { html, locks: locks.map((l) => l.t), plate: { w, h }, loupe: { ...L, target: target.bbox }, scan: [y, y + h], barWidth: RIGHT - cx };
}

/** Act 4, first half. Two halves, two clocks. */
function raceScene(n, cue) {
  const { cut, start } = cue.race;
  const [w, y] = [852, 208];
  const k = w / n.own.viewport.width;
  const h = n.own.viewport.height * k;
  const X = { vlm: 72, own: 996 };
  const at = (side, v, axis) => (axis % 2 ? y : X[side]) + v * k;
  const locks = n.own.steps.map((step) => ({ t: start + step.tClickMs / 1000, step }));
  const reticles = locks.map(({ t, step }, i) => {
    const gone = Math.min(t + 0.4, (locks[i + 1]?.t ?? Infinity) - 0.03); // one tag at a time
    const box = step.bbox.map((v, axis) => at("own", v, axis));
    const text = `${step.role} · ${step.confidence.toFixed(2)}`;
    const width = text.length * 13.8 + 14;
    const tx = Math.min(Math.max(box[0] - 1, X.own + 2), X.own + w - width - 2);
    const ty = box[1] - 36 > y ? box[1] - 36 : box[3] + 7;
    const [px, py] = [at("own", step.clickX, 0), at("own", step.clickY, 1)];
    return `${lock(box, t, { arm: 24, w: 3.4, under: 3, o: 0.85 })}<circle data-ping="${t}" cx="${px}" cy="${py}" stroke="${AMBER_HI}"/>
      <g data-show="[${t},${gone}]"><rect x="${tx}" y="${ty}" width="${width}" height="30" fill="${CANVAS}"/><text x="${tx + 7}" y="${ty + 22}" fill="${AMBER}" font-family="${MONO.replaceAll("'", "")}" font-size="23" font-weight="600">${text}</text></g>`;
  }).join("");
  const taps = n.vlm.steps.map((step) => ({ ...step, t: start + step.tClickMs / 1000 })).filter((step) => step.t < cue.board.cut).map((step) => {
    const [cx, cy] = [at("vlm", step.clickX, 0), at("vlm", step.clickY, 1)];
    const d = `M${cx - 30} ${cy}a30 30 0 1 0 60 0a30 30 0 1 0 -60 0M${cx - 46} ${cy}H${cx - 20}M${cx + 20} ${cy}H${cx + 46}M${cx} ${cy - 46}V${cy - 20}M${cx} ${cy + 20}V${cy + 46}`;
    return `<g data-in='${JSON.stringify([step.t, 0.02, "fade"])}' data-out='${JSON.stringify([step.t + 0.25, 0.3])}'><path d="${d}" stroke="${CANVAS}" stroke-width="8"/><path d="${d}" stroke="${INK}" stroke-width="3.2"/></g>`;
  }).join("");
  const cell = (w + 8) / n.own.totalSteps;
  const half = (id, title, art) => {
    const [x, own] = [X[id], id === "own"];
    return `<div class="fill world" id="${id}-half" style="perspective-origin:960px 480px"><div style="position:absolute;left:${own ? 960 : -960}px;top:-540px;width:1920px;height:2160px;background:${CANVAS}"></div>
      ${T(x - 4, 74, "name", title)}${T(x, 138, "tag", "", { id: `${id}-state`, css: "font-size:26px" })}${T(x + w, 66, "num", "", { align: "right", id: `${id}-steps`, css: "font-size:92px" })}
      ${Array.from({ length: n.own.totalSteps }, (_, i) => rule(x + i * cell, 176, cell - 8, 7, "rgba(255,255,255,.12)") + rule(x + i * cell, 176, cell - 8, 7, own ? AMBER : INK2, { id: `${id}-pip-${i}` })).join("")}
      <div class="fill plane" id="${id}-tilt" style="transform-origin:${x + w / 2}px ${y + h / 2}px"><div class="plate" id="${id}-board" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;box-shadow:0 0 0 1px rgba(255,255,255,.2)"><canvas></canvas></div>${layer(art)}</div>
      ${T(x - 12, 786, `num ${own ? "a" : ""}`, `<span id="${id}-clock"></span><span class="q" style="font-size:.4em;font-weight:500;margin-left:.16em">s</span>`, { css: "font-size:212px;letter-spacing:-.065em" })}
      ${T(x + w, 822, "num", "", { align: "right", id: `${id}-tokens`, css: "font-size:76px" })}${T(x + w, 912, "tag", "", { align: "right", id: `${id}-note`, css: "font-size:28px" })}</div>`;
  };
  if (n.vlm.model !== "claude-opus-5-6") throw new Error("the race pane names the wrong model");
  const done = X.own + w / 2;
  const html = `<section data-span="[${cut - 0.14},${cue.board.cut}]" id="race"><div class="fill" id="race-cam">
    ${half("vlm", RACER[1], taps)}${half("own", "uilens", reticles)}
    <div class="fill" id="done" style="transform-origin:${done}px 486px">${T(done, 224, "num a", `${n.own.stepsCleared}/${n.own.totalSteps}`, { align: "center", css: "font-size:270px;letter-spacing:-.06em" })}${T(done, 484, "a", "DONE", { align: "center", css: "font-size:270px;font-weight:700;letter-spacing:-.06em" })}</div>
    <i id="race-seam" style="left:959px;top:72px;width:2px;height:910px;background:rgba(255,255,255,.2)"></i>
    ${T(LEFT, 1000, "m q", dots(["SAME UNSEEN BOARD, 1× CLOCK", `UILENS TRAINED ON OTHER SEEDS, CPU ${n.threads}T ${n.cpu}`, "VLM ZERO-SHOT, NETWORK + GATEWAY INCLUDED"]), { id: "race-notes" })}</div></section>`;
  return { html, board: { w, h } };
}

/** Act 4, second half. Every model against uilens on one zero-based scale. */
function boardScene(n, cue) {
  const { cut, line, rows } = cue.board;
  const [astra, , opus] = n.models;
  const [barX, barW, y, step] = [560, 640, 500, 82];
  const lane = (model, i) => {
    const [own, by, t] = [model.id === "uilens", y + i * step, rows[i]];
    const width = (barW * model.ms) / astra.ms;
    const value = (x, text, css = "") => T(x, by + 18, `num ${own ? "a" : ""}`, text, { align: "right", css: `font-size:46px;font-weight:${own ? 600 : 400};${css}` });
    return `<div class="fill" data-in='${JSON.stringify([t, 0.13, "lane"])}'>${own ? rule(LEFT - 24, by, RIGHT - LEFT + 48, step, SURFACE) : ""}
      ${T(LEFT, by + 20, own ? "a" : "", own ? `uilens<span class="tag a" style="margin-left:18px;font-weight:400;letter-spacing:0">${n.sizeMb} MB CPU</span>` : model.name, { css: "font-size:42px;font-weight:700;letter-spacing:-.04em" })}
      ${rule(barX, by + step / 2 - 1, barW, 2, "rgba(255,255,255,.1)")}${rule(barX, by + step / 2 - 9, width, 18, own ? AMBER : BASE, { in: [own ? t - 0.12 : t - 0.06, own ? 0.12 : 0.24, "draw"] })}${rule(barX + width - 3, by + step / 2 - 17, 4, 34, own ? AMBER_HI : INK2)}
      ${value(1400, `${(model.ms / 1000).toFixed(2)} s`)}${value(1610, `${count(model.tokens)}<span style="font-size:.6em;margin-left:.25em" class="${own ? "a" : "q"}">tok</span>`)}${own ? value(RIGHT, "1×") : value(RIGHT, `${model.times}×`, "font-weight:600")}</div>`;
  };
  return `<section data-span="[${cut - 0.14},${cue.flash[0]}]" id="board"><div class="fill" id="board-cam">
    ${T(960, 58, "num", `${opus.times}<span class="a">×</span><span class="q" style="margin:0 .06em">–</span>${astra.times}<span class="a">×</span>`, { align: "center", css: "font-size:338px;letter-spacing:-.065em", id: "board-hero" })}
    ${T(LEFT, 392, "", `faster than Opus 5.6 and GPT-6.3 Astra`, { css: "font-size:56px;font-weight:700;letter-spacing:-.04em", in: [line, 0.1, "slam", 1.25], show: [line - 0.1, 99] })}
    ${T(RIGHT, 392, "a", `${n.own.totalTokens} tokens`, { align: "right", css: "font-size:56px;font-weight:700;letter-spacing:-.04em", in: [line, 0.1, "slam", 1.25], show: [line - 0.1, 99] })}
    ${n.models.map(lane).join("")}
    ${T(LEFT, 932, "tag s", `NodeTrail &lt;canvas&gt;: ${n.trailSeconds} s <span class="a">(${n.trailRange})</span>`, { css: "font-size:28px", show: [rows.at(-1), 99] })}
    ${T(RIGHT, 934, "tag s", `Unseen seeds<span class="dot">·</span>CPU ${n.threads}T ${n.cpu.replace("MAX", "Max")}<span class="dot">·</span>no OCR`, { align: "right", css: "font-size:26px", show: [rows.at(-1), 99] })}
    ${telemetry([`${n.boards}-BOARD MEDIANS, MEAN TOKENS`, `ALL ${n.steps}/${n.steps}, 0 MISSES`, "LENS TRAINED ON OTHER SEEDS", "VLMS ZERO-SHOT, LOW EFFORT, VIA GATEWAY"], 990, { show: [line, 99] })}</div></section>`;
}

/** Act 5. Four numbers, then the name. */
function flashScene(n, cue) {
  const [astra, , opus] = n.models;
  const hits = [["WEB", n.smaller, "smaller than ARIA AI"], ["ANDROID", (n.dumpMs / n.androidMs).toFixed(1), "faster than uiautomator"], ["vs OPUS 5.6", opus.times, "faster on canvas"], ["vs GPT-6.3", astra.times, "faster on canvas"]];
  return `<section data-span="[${cue.flash[0] - 0.14},${cue.slate.cut}]">${hits.map(([name, value, claim], i) => `<div class="fill" id="flash-${i}">
    ${T(LEFT, 104, "word", name, { css: "font-size:128px" })}${T(RIGHT, 158, "", claim, { align: "right", css: "font-size:58px;font-weight:700;letter-spacing:-.04em" })}
    ${T(960, 266, "mega", `${value}<span class="a">×</span>`, { align: "center" })}</div>`).join("")}</section>`;
}

function slateScene(n, cue) {
  const { cut, line, strip } = cue.slate;
  return `<section data-span="[${cut},${cue.duration + 1}]" id="slate"><div class="fill" id="slate-cam">
    ${lockup("outro", 408, 330)}${layer(`<g id="outro-lock">${lock([0, 0, 1, 1], cut)}</g>`)}
    ${T(960, 706, "", `Compile your UI into a ${n.sizeMb} MB lens.`, { align: "center", css: "font-size:84px;font-weight:700;letter-spacing:-.045em", in: [line, 0.12, "slam", 1.3], show: [line - 0.12, 99] })}
    <div class="strip" style="top:872px" data-show="[${strip},99]">${["Apache-2.0", "Web", "&lt;canvas&gt;", "Android", "MCP"].map((text) => `<span>${text}</span>`).join("")}</div></div></section>`;
}

function buildHtml(opening, scenes, cue) {
  const ruler = Array.from({ length: 171 }, (_, i) => tick(i * 12 + 0.5, 0, i * 12 + 0.5, i % 10 === 0 ? 14 : i % 5 === 0 ? 9 : 5, i % 10 === 0 ? 0.55 : 0.3)).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><style>${CSS}</style><body><main>
    <div class="fill" id="stage">${layer("", 'id="tunnel" stroke="#fff"')}
      ${scenes.join("")}
      <section data-span="[${cue.hush},${cue.race.cut}]" id="hush">${T(960, 440, "", "Same board. Real time.", { align: "center", css: "font-size:150px;font-weight:700;letter-spacing:-.05em" })}</section></div>
    ${layer(Array.from({ length: 6 }, (_, i) => `<path fill="${["#0B0B0C", "#0F0F11", "#131315", "#0D0D0F", "#111113", "#0A0A0B"][i]}" stroke="#fff" stroke-opacity=".3" stroke-width="1.6"/>`).join(""), 'id="blades"')}
    ${opening}
    <div class="fill" id="exposure" style="background:${INK}"></div>
    ${layer(`<path id="frame" stroke="#fff" stroke-width="1.6" opacity=".6"/><path d="M960 55l-6 11h12z" fill="${AMBER}"/>`, 'id="finder"')}
    <div id="ruler"><svg width="2052" height="15">${ruler}</svg></div>
    <div class="fill" id="black" style="background:#000"></div>
  </main></body></html>`;
}

// ------------------------------------------------------------------ the film (runs in the page)

/**
 * Decodes the pictures once, then exposes seek(t, frame). Motion follows t. Cuts and digits follow the
 * start of the frame, so averaging several values of t blurs movement but never two shots or two numbers.
 */
async function film({ cue, kicks, media, shots, race, scanEase, colors, density }) {
  const $ = (id) => document.getElementById(id);
  const clamp01 = (v) => Math.min(Math.max(v, 0), 1);
  const lerp = (a, b, p) => a + (b - a) * p;
  const [OUT, BURST, INOUT, IN, SCAN] = [bezier(0.16, 1, 0.3, 1), bezier(0.3, 0.6, 0.4, 1), bezier(0.7, 0, 0.2, 1), bezier(0.7, 0, 0.95, 0.5), bezier(...scanEase)];
  const span = (t, start, duration, ease = OUT) => ease(clamp01((t - start) / duration));
  /** 0 → 1, speeding up, at rest exactly on the beat. */
  const land = (t, at, lead = 0.12, power = 2.2) => clamp01((t - at + lead) / lead) ** power;
  /** What is left of an impact: 1 on the beat, then gone in a few frames. */
  const ring = (t, at, decay = 0.07) => (t < at ? 0 : Math.exp(-(t - at) / decay));
  const slam = (t, at, from, lead = 0.12) => (t < at ? lerp(from, 0.978, land(t, at, lead)) : 1 - 0.022 * ring(t, at, 0.06));
  const count = (n) => Math.round(n).toLocaleString("en-US");
  const text = (id, value) => $(id).textContent !== value && ($(id).textContent = value);
  const set = (id, style) => Object.assign($(id).style, style);
  const EPS = 1e-6;

  const decode = async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  };
  /** Draw a crop into a canvas in neutral grey, with DESIGN.md's tone curve for bright screens. */
  function bake(canvas, image, [sx, sy, sw, sh], width, height, slope = 1, offset = 0) {
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < pixels.data.length; i += 4) {
      const grey = 0.2126 * pixels.data[i] + 0.7152 * pixels.data[i + 1] + 0.0722 * pixels.data[i + 2];
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = grey * slope + offset * 255;
    }
    ctx.putImageData(pixels, 0, 0);
  }
  /** The page as an engraving: its ink and outlines on dark metal, and the same lines in laser light. */
  function etch(metal, light, source) {
    const { width, height } = source;
    const read = (filter) => {
      const ctx = new OffscreenCanvas(width, height).getContext("2d");
      ctx.filter = filter;
      ctx.drawImage(source, 0, 0);
      return ctx.getImageData(0, 0, width, height).data;
    };
    const [sharp, soft] = [read("none"), read("blur(7px)")];
    const [lines, glow] = [new ImageData(width, height), new ImageData(width, height)];
    const laser = [1, 3, 5].map((i) => parseInt(colors.amberHi.slice(i, i + 2), 16));
    for (let i = 0; i < sharp.length; i += 4) {
      const ink = Math.min(1, Math.max(0, Math.abs(sharp[i] - soft[i]) - 3) / 60);
      lines.data.set([0, 0, 0].fill(11 + sharp[i] * 0.045 + ink * 58), i), (lines.data[i + 3] = 255);
      glow.data.set(laser, i), (glow.data[i + 3] = 255 * Math.min(1, 0.05 + ink));
    }
    for (const [canvas, image] of [[metal, lines], [light, glow]]) {
      [canvas.width, canvas.height] = [width, height];
      canvas.getContext("2d").putImageData(image, 0, 0);
    }
  }
  function bakeLoupe({ id, r, k, target }, image, scale, slope, offset) {
    const half = (r / k) * 1.75; // room for the wide end of the zoom
    const [cx, cy] = [(target[0] + target[2]) / 2, (target[1] + target[3]) / 2];
    const canvas = $(id).querySelector("canvas");
    bake(canvas, image, [(cx - half) * scale, (cy - half) * scale, half * 2 * scale, half * 2 * scale], half * 2 * k, half * 2 * k, slope, offset);
    canvas.style.cssText = `width:${half * 2 * k}px;height:${half * 2 * k}px;margin:${-half * k}px`;
  }
  const [modal, phone] = await Promise.all([decode(media.modal), decode(media.phone)]);
  const { plate, dialog } = shots.modal;
  const dense = modal.width / media.modalWidth;
  bake($("raw"), modal, [0, 0, modal.width, modal.height], plate.w, plate.h, 0.94, 0);
  bake($("scanned"), modal, [0, 0, modal.width, modal.height], plate.w, plate.h, 1.08, -0.3);
  const [dx1, dy1, dx2, dy2] = dialog.box.map((v) => v * dense);
  bake($("dialog").firstElementChild, modal, [dx1, dy1, dx2 - dx1, dy2 - dy1], dialog.w, dialog.h, 1.08, -0.2);
  bakeLoupe(shots.modal.loupe, modal, dense, 1.08, -0.2);
  const [etched, product] = [cue.opening !== "b", cue.opening === "c"];
  if (etched) etch($("etched"), $("lit"), $("raw"));
  bake($("screen"), phone, [0, 0, phone.width, phone.height], shots.phone.plate.w, shots.phone.plate.h, 1.12, 0);
  bakeLoupe(shots.phone.loupe, phone, 1, 1.12, 0);

  // Race boards: the uilens side keeps the app's own amber, the VLM side is neutral.
  const boards = await Promise.all(media.boards.map(decode));
  const panes = [["vlm", race.vlm, "grayscale(1) brightness(1.35)"], ["own", race.own, "brightness(1.12)"]].map(([id, trace, filter]) => {
    const canvas = $(`${id}-board`).querySelector("canvas");
    [canvas.width, canvas.height] = [race.board.w * density, race.board.h * density];
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.filter = filter;
    return { id, trace, ctx, shown: -1 };
  });

  const cornersPath = ([x1, y1, x2, y2], arm) => {
    const c = Math.min(arm, (x2 - x1) / 3, (y2 - y1) / 3);
    return `M${x1} ${y1 + c}V${y1}H${x1 + c}M${x2 - c} ${y1}H${x2}V${y1 + c}M${x2} ${y2 - c}V${y2}H${x2 - c}M${x1 + c} ${y2}H${x1}V${y2 - c}`;
  };
  const all = (selector) => [...document.querySelectorAll(selector)];
  const data = (el, key) => JSON.parse(el.dataset[key] ?? "null");
  const scenes = all("[data-span]").map((el) => ({ el, span: data(el, "span") }));
  const locks = all("[data-lock]").filter((el) => !el.closest("#intro-lock, #outro-lock")).map((el) => ({ el, ...data(el, "lock") }));
  const loupes = all("[data-loupe]").map((el) => ({ el, ...data(el, "loupe") }));
  const pings = all("[data-ping]").map((el) => ({ el, at: Number(el.dataset.ping) }));
  const moving = all("[data-in], [data-out]").map((el) => ({ el, enter: data(el, "in"), leave: data(el, "out") }));
  const shown = all("[data-show]").map((el) => ({ el, show: data(el, "show") }));

  function drawLock({ el, box, t: at, arm, w, under, o }, t) {
    const lead = 0.07;
    const p = land(t, at, lead, 1.6);
    const hot = t < at ? 1 : 1 - span(t, at + 0.04, 0.3, INOUT);
    el.style.display = t < at - lead ? "none" : "";
    const pull = 26 * (1 - p) - 3 * ring(t, at, 0.04); // corners close in on the box like a focus lock
    const d = cornersPath(box.map((v, i) => v + (i < 2 ? -pull : pull)), arm);
    const width = w * (1 + 0.8 * hot);
    for (const path of el.children) {
      const casing = path.getAttribute("stroke") === colors.canvas;
      path.setAttribute("d", d);
      path.setAttribute("stroke-width", casing ? width + under : width);
      if (!casing) path.setAttribute("stroke", hot > 0.5 ? colors.amberHi : colors.amber);
    }
    el.style.opacity = lerp(o, 1, hot) * clamp01(p * 3);
  }

  function drawMoving({ el, enter, leave }, t) {
    let [opacity, transform] = [1, ""];
    if (enter) {
      const [at, duration, kind, from] = enter;
      const p = span(t, at, duration);
      if (kind === "slam") {
        opacity = clamp01(land(t, at, duration, 1) * 1.6);
        transform = `scale(${slam(t, at, from, duration)})`;
      } else if (kind === "lane") {
        opacity = clamp01(land(t, at, duration, 1) * 2);
        transform = `translateX(${-520 * (1 - land(t, at, duration)) + 9 * ring(t, at, 0.05)}px)`;
      } else if (kind === "draw") transform = `scaleX(${p})`;
      else opacity = p;
      if (kind === "rise") transform = `translateY(${18 * (1 - p)}px)`;
    }
    if (leave) opacity *= 1 - span(t, ...leave, INOUT);
    el.style.opacity = opacity;
    el.style.visibility = opacity < 0.004 ? "hidden" : "";
    if (transform) el.style.transform = transform;
  }

  function drawLoupe({ el, t: at }, t) {
    const lead = 0.38;
    const p = span(t, at - lead, lead, IN);
    const kick = ring(t, at, 0.08);
    el.style.opacity = clamp01(p * 5);
    el.style.visibility = t > at - lead ? "" : "hidden";
    el.style.transform = `scale(${lerp(1.2, 0.965, p) + (t >= at ? 0.035 * (1 - kick) : 0)})`;
    el.querySelector(".ring").style.transform = `rotate(${lerp(-150, 0, p) + Math.max(0, t - at) * 9 + 5 * kick}deg)`;
    const canvas = el.querySelector("canvas");
    canvas.style.transform = `scale(${lerp(0.58, 1, p) + Math.max(0, t - at) * 0.022})`;
    canvas.style.filter = p < 0.995 ? `blur(${12 * (1 - p)}px)` : "";
  }

  // Rings on a rail. Every cut pushes the camera down the barrel.
  const RINGS = 11;
  const [GAP, NEAR] = [460, 70];
  const notches = Array.from({ length: 72 }, (_, i) => {
    const a = (i * 5 * Math.PI) / 180;
    const outer = i % 6 === 0 ? 1.07 : 1.03;
    return `M${Math.cos(a)} ${Math.sin(a)}L${outer * Math.cos(a)} ${outer * Math.sin(a)}`;
  }).join("");
  $("tunnel").innerHTML = Array.from({ length: RINGS }, (_, i) => `<g><circle r="1" vector-effect="non-scaling-stroke"/><path d="${i % 3 === 1 ? irisEdges(0, 0, 1, 0.62, 0).map(([a, b]) => `M${a}L${b}`).join("") : notches}" vector-effect="non-scaling-stroke"/></g>`).join("");
  const jumps = [...cue.open.hits.slice(1), cue.web.cut, cue.phone.cut, cue.race.cut, cue.board.cut, ...cue.flash, cue.slate.cut];
  const RAIL = 1240; // where the rings stand when act 2 starts
  function drawTunnel(t, beat) {
    const travel = RAIL + 150 * (t - cue.barZero) + jumps.reduce((sum, at) => sum + 620 * span(t, at - 0.1, 0.55), 0);
    const stops = [[0, 960, 540, etched ? 0.12 : 0.3], [cue.web.cut, 640, 500, 0.09], [cue.phone.cut, 840, 470, 0.09], [cue.hush, 960, 540, 0.3], [cue.race.cut, 960, 540, 0], [cue.board.cut, 960, 250, 0.075], [cue.flash[0], 960, 560, 0.3], [cue.slate.cut, 960, 420, 0.2]];
    let [, x, y, level] = stops[0];
    for (const [at, nx, ny, next] of stops.slice(1)) {
      const p = span(t, at - 0.12, 0.3, INOUT);
      [x, y, level] = [lerp(x, nx, p), lerp(y, ny, p), lerp(level, next, p)];
    }
    [...$("tunnel").children].forEach((group, i) => {
      const depth = RINGS * GAP;
      const z = ((((i * GAP - travel) % depth) + depth) % depth) + NEAR;
      const r = (430 * 900) / z;
      group.style.display = r > 1500 ? "none" : "";
      group.setAttribute("transform", `translate(${x} ${y}) rotate(${i * 23 + (t - cue.barZero) * (i % 2 ? 7 : -5)}) scale(${r})`);
      group.setAttribute("opacity", clamp01(level * (1 + 0.8 * beat) * clamp01((depth - z) / 1600) * clamp01((z - NEAR) / 220)));
      group.setAttribute("stroke-width", lerp(1.1, 1.7, clamp01(1 - z / 2200)));
    });
  }

  /** The iris: [closed at, seconds to close, opens at, seconds to open]. */
  const irises = [[cue.hush, 0.13, cue.hush + 0.001, 0.16], [cue.slate.cut, 0.12, cue.slate.cut + 0.001, 0.26], [cue.slate.black, 0.09, 99, 1]];
  function drawBlades(t) {
    let [x, y, r, turn] = [960, 540, 1300, 0];
    for (const [shut, close, open, reopen] of irises) {
      if (t <= shut - close || t >= open + reopen) continue;
      const p = t < shut ? land(t, shut, close, 1.5) : 1 - span(t, open, reopen, BURST);
      [r, turn] = [Math.max(1240 * (1 - p), 0.5), 95 * p];
    }
    if (!etched && t >= cue.web.cut - 0.2 - EPS && t < cue.web.cut) ({ x, y, r, turn } = introLens(t));
    $("blades").style.display = r < 1239 ? "" : "none";
    if (r >= 1239) return;
    const edges = irisEdges(x, y, 2600, r, turn);
    edges.forEach(([, far], i) => {
      const [near, next] = edges[(i + 1) % 6];
      $("blades").children[i].setAttribute("d", `M${near}L${far}L${next}Z`);
    });
  }

  // The mark is measured once, unmoved. Its lens is the hole the camera flies through into act 2.
  const lens = Object.fromEntries(["intro", "outro"].map((id) => {
    const [m, all] = [$(`${id}-mark`).getBoundingClientRect(), { l: $(`${id}-mark`).getBoundingClientRect().left, r: $(id).querySelector("span").getBoundingClientRect().right }];
    const pad = m.width * 0.24;
    return [id, { x: m.left + m.width / 2, y: m.top + m.height / 2, size: m.width, box: [all.l - pad, m.top - pad, all.r + pad, m.bottom + pad] }];
  }));
  function introLens(t) {
    const { x, y, size } = lens.intro;
    const p = land(t, cue.web.cut, 0.2, 1);
    const scale = 26 ** (p ** 1.5);
    const slide = clamp01(p * 1.6);
    return { x: lerp(x, 960, slide), y: lerp(y, 540, slide), r: size * (5.4 / 34) * scale, turn: 60 + 50 * p, scale };
  }

  // Cut A. The beam glides right to left behind the type, then whips back and changes the readout as it goes.
  // The last whip turns the engraving into the page itself, and act 2 begins.
  const flips = [...cue.open.hits.slice(1).map((at) => [at - 0.1, at + 0.03]), [cue.web.cut - 0.04, cue.web.cut + 0.09]];
  const [WHIP, OVER] = [bezier(0.45, 0.1, 0.55, 0.9), 0.06]; // the beam runs a little past the page on both sides
  const flipping = (t) => (etched && !product ? flips.findIndex(([start, end]) => t >= start && t < end) : -1);
  /** Where the beam is, in page widths, and how far its light trails to the left and right. */
  function sweep(t) {
    if (product) return t < cue.web.cut ? glide(t) : null;
    let [since, from] = [0, 0.84];
    for (const [start, end] of flips) {
      if (t < start) return { at: lerp(from, -OVER, clamp01((t - since) / (start - since))), trail: [0.05, 0.3] };
      if (t < end) return { at: lerp(-OVER, 1 + OVER, WHIP((t - start) / (end - start))), trail: [0.45, 0.05] };
      [since, from] = [end, 1 + OVER];
    }
    return null;
  }
  /** Cut C. One slow pass, left to right. When it is over, the light it left behind fills the whole page. */
  function glide(t) {
    const { scan: [start, end], over, hits } = cue.open;
    const full = span(t, end, hits[1] - end, INOUT);
    return { at: lerp(...over, SCAN(clamp01((t - start) / (end - start)))) + 0.2 * full, trail: [0.5 + 3 * full, 0.04] };
  }
  /** The camera swings to the other side of the page on every flip. */
  function openPose(t) {
    if (product) {
      const [push, swing] = [Math.min(t, cue.web.cut) / cue.web.cut, span(t, cue.open.hits[1] - 0.05, 0.9)];
      return { shift: lerp(655, 330, swing), tilt: lerp(17, 13, push), turn: lerp(-34, 10, swing) + 5 * push, zoom: lerp(1.56, 1.74, push) - 0.1 * swing };
    }
    const [first, second] = flips.map(([start]) => span(t, start, 0.6));
    const push = Math.min(t, cue.web.cut) / cue.web.cut;
    return { shift: 307, tilt: lerp(16, 13, push), turn: lerp(lerp(-33, 9, first), -25, second) + 4 * Math.sin(t * 0.9), zoom: lerp(1.56, 1.7, push) - 0.12 * second };
  }

  /** The plate's beam has two end ticks. They give its line on screen, whatever the camera does. */
  function beamLine() {
    const [[ax, ay], [bx, by]] = [...$("beam").querySelectorAll("i")].slice(1).map((el) => el.getBoundingClientRect()).map((b) => [(b.left + b.right) / 2, (b.top + b.bottom) / 2]);
    return (y) => ax + ((y - ay) * (bx - ax)) / (by - ay);
  }
  function drawSlash(x, width, style) {
    set("slash", { transform: `matrix(1, 0, ${(x(1080) - x(0)) / 1080}, 1, ${x(0)}, 0)`, ...style });
    Object.assign($("slash").lastElementChild.style, { left: `${-width / 2}px`, width: `${width}px` });
  }

  /** Cut C. The type is up from the first frame to the beat, then the name, until the beam comes back. */
  function drawProduct(t, f) {
    const { hits: [, name], lock: focus, scan: [, end], clear } = cue.open;
    const named = f >= name - EPS;
    set("hero-read", { display: named ? "none" : "" }), set("name-read", { display: named ? "" : "none" });
    const gone = span(t, clear, 0.11, INOUT);
    drawSlash(beamLine(), 5, { opacity: $("beam").style.opacity });
    set("shade-hero", { opacity: named ? 0 : 1 }), set("shade-name", { opacity: named ? 1 - span(t, clear, 0.18, INOUT) : 0 });
    set("name-read", { opacity: 1 - gone });
    // The reticle is on the name on the beat: it snaps in from outside within three frames.
    const spread = 46 * ring(t, focus, 0.022) + 60 * gone;
    drawLock({ el: $("intro-lock").firstElementChild, box: lens.intro.box.map((v, i) => v + (i < 2 ? -spread : spread)), t: focus, arm: 58, w: 5, under: 0, o: 1 }, t);
    $("intro-mark").querySelector(".iris").setAttribute("transform", `rotate(${-140 * (1 - span(t, name - 0.1, 0.35))} 17 17)`);
  }

  /** The type never moves while it is up, so every frame of it is sharp. */
  function drawOpen(t, f) {
    if (product) return drawProduct(t, f);
    const { hits, lock: focus } = cue.open;
    const [exit, mark] = [cue.web.cut, hits[2]];
    const reads = ["vlm-read", "own-read", "name-read"];
    const flip = flipping(t);
    const now = etched ? flips.filter(([, end]) => t >= end).length : hits.filter((at) => f >= at - EPS).length - 1;
    reads.forEach((id, i) => set(id, { display: i === now || (flip >= 0 && i === now + 1) ? "" : "none", clipPath: "" }));
    if (etched) {
      const x = beamLine();
      const last = flip === flips.length - 1;
      drawSlash(x, flip < 0 ? 5 : 13, { display: sweep(t) ? "" : "none", zIndex: flip < 0 ? "" : 1 }); // a whip is wide enough to smear without gaps
      const middle = span(t, flips[1][0], 0.13, INOUT);
      const page = span(t, flips[2][0], 0.13, INOUT);
      set("shade-left", { opacity: 1 - middle }), set("shade-mid", { opacity: middle - page });
      if (flip >= 0) set(reads[now], { clipPath: `polygon(${x(0)}px 0, 4000px 0, 4000px 1080px, ${x(1080)}px 1080px)` });
      if (flip >= 0 && !last) set(reads[now + 1], { clipPath: `polygon(-2000px 0, ${x(0)}px 0, ${x(1080)}px 1080px, -2000px 1080px)` });
    }

    // The reticle locks on the name. In cut B the camera then goes through its lens.
    const reticle = $("intro-lock").firstElementChild;
    const dive = etched ? 0 : land(t, exit, 0.2, 1);
    const spread = 700 * dive ** 1.5;
    drawLock({ el: reticle, box: lens.intro.box.map((v, i) => v + (i < 2 ? -spread : spread)), t: focus, arm: 58, w: 5, under: 0, o: 1 }, t);
    $("intro-mark").querySelector(".iris").setAttribute("transform", `rotate(${-140 * (1 - span(t, mark - 0.1, 0.5))} 17 17)`);
    if (etched) return;
    const { x, y, scale } = introLens(t);
    set("intro-mark", { transform: dive > 0 ? `translate(${x - lens.intro.x}px,${y - lens.intro.y}px) scale(${scale})` : "", opacity: 1 - land(t, exit - 0.02, 0.1, 1) });
    $("intro").querySelector("span").style.cssText = `transform:translateX(${900 * dive ** 1.6}px);opacity:${1 - dive ** 0.8}`;
    set("intro-line", { opacity: 1 - clamp01(dive * 2.5) });
    reticle.style.opacity *= 1 - dive;
  }

  const P = 1400;
  /** Move a plane toward the camera without letting it grow, except by `gain`. */
  const lift = (z, gain = 1) => `translateZ(${z}px) scale(${((P - z) / P) * gain})`;

  /** Until act 2 starts, the plate shows the engraving, lit where the beam has just been. */
  function drawEtching(t) {
    const beam = sweep(t);
    for (const id of ["etched", "lit"]) set(id, { display: beam ? "" : "none" });
    if (!beam) return;
    const { at, trail: [left, right] } = beam;
    const stop = (v) => `${(v * 100).toFixed(3)}%`;
    set("lit", { maskImage: `linear-gradient(90deg, transparent ${stop(at - left)}, #000 ${stop(at)}, transparent ${stop(at + right)})` });
    for (const id of ["etched", "lit"]) set(id, { clipPath: flipping(t) === flips.length - 1 ? `inset(0 0 0 ${stop(clamp01(at))})` : "" });
    set("beam", { transform: `translateZ(26px) translateX(${shots.modal.x + plate.w * at}px)`, opacity: 1 });
    if (!product) return;
    // The light sinks once the name is up. A second, fast pass turns the engraving into the page itself, in time for act 2.
    const { hits: [, name], scan: [, end], clear } = cue.open;
    const solid = lerp(-0.1, 1 + OVER, span(t, clear + 0.05, cue.web.cut - clear - 0.05, WHIP));
    const front = `linear-gradient(90deg, transparent ${stop(solid)}, #000 ${stop(solid + 0.08)})`; // a soft edge, so the page sets instead of being wiped
    set("etched", { maskImage: front });
    if (t >= clear) set("lit", { maskImage: front });
    set("lit", { opacity: lerp(0.8, 0.24, span(t, name, 0.4)) * (t < name ? 1.25 : 1) });
    set("beam", { opacity: t < clear ? 1 - span(t, end, 0.15, INOUT) : span(t, clear + 0.05, 0.03), ...(t < clear ? {} : { transform: `translateZ(26px) translateX(${shots.modal.x + plate.w * (solid + 0.04)}px)` }) });
    set("hook", { opacity: 1 - span(t, name, 0.12, INOUT) });
  }

  function drawModal(t) {
    const { cut, scan: [start, end], loupe: focus } = cue.web;
    const enter = product ? span(t, cue.open.clear, 0.62, bezier(0.45, 0.05, 0.1, 1)) : etched ? span(t, cut + 0.05, 0.5, bezier(0.35, 0.1, 0.1, 1)) : span(t, cut - 0.2, 0.75);
    const side = product ? cut : etched ? cut + 0.12 : cut - 0.12; // when the numbers beside the page come in
    const { shift, tilt, turn, zoom } = etched ? openPose(t) : { shift: 0, tilt: 14, turn: -26, zoom: 1.62 };
    const drift = span(t, cut, 4.6, bezier(0.3, 0.2, 0.6, 1));
    const leave = land(t, cue.phone.cut, 0.17, 2.2);
    const swing = lerp(turn, 0, enter) + lerp(8, -1, drift);
    set("web-plane", { transform: `translateX(${lerp(shift, 0, enter) - 2300 * leave}px) rotateX(${lerp(tilt, 2.5, enter) * (1 - 0.7 * drift)}deg) rotateY(${swing + 28 * leave}deg) scale(${lerp(zoom, 0.96, enter) + 0.07 * drift})` });
    set("web-side", { transform: `translateX(${lerp(420, 0, span(t, side, 0.45)) - 2100 * leave}px)`, opacity: etched ? span(t, side, 0.12, INOUT) : 1 });

    const p = span(t, start, end - start, SCAN);
    const beam = shots.modal.x + plate.w * p;
    set("scanned", { clipPath: `inset(0 ${(1 - p) * 100}% 0 0)` });
    if (product) set("hook", { display: t < cut ? "" : "none" });
    set("beam", { transform: `translateZ(26px) translateX(${beam}px)`, opacity: span(t, start - 0.12, 0.12) * (1 - span(t, end, 0.14, INOUT)) });
    if (etched) drawEtching(t);

    // The page comes apart on the loupe's beat.
    const apart = land(t, focus, 0.3, 1.8) + 0.06 * ring(t, focus, 0.12);
    set("web-back", { transform: `translateZ(${-120 * apart}px)` });
    set("web-plate", { filter: apart > 0.01 ? `brightness(${lerp(1, 0.74, apart)}) blur(${1.6 * clamp01(apart)}px)` : "" });
    set("web-front", { transform: lift(66 * apart + 2, 1 + 0.035 * apart) });
    set("dialog", { visibility: apart > 0.002 ? "" : "hidden" });
  }

  const BAR = { dump: shots.phone.dumpMs, adb: shots.phone.ownMs };
  function drawPhone(t, f) {
    const { cut, scan: [start, end], bars, slam: hit } = cue.phone;
    const enter = span(t, cut - 0.03, 0.6);
    const drift = span(t, cut, 4.4, bezier(0.3, 0.2, 0.6, 1));
    set("phone", { transform: `translateX(${lerp(1500, 0, enter)}px) rotateX(${lerp(10, 0, enter)}deg) rotateY(${lerp(-66, 0, enter) + lerp(-9, 5, drift)}deg) scale(${lerp(1.16, 0.985, enter) + 0.045 * drift})` });
    set("phone-side", { transform: `translateX(${lerp(1900, 0, span(t, cut - 0.03, 0.42))}px)` });
    set("phone-locks", { transform: lift(18) });
    set("sweep", { transform: `translateZ(30px) translateY(${lerp(...shots.phone.scan, span(t, start, end - start, SCAN))}px)`, opacity: span(t, start - 0.12, 0.12) * (1 - span(t, end, 0.14, INOUT)) });
    // The bars run at wall-clock speed: the dump really takes this long.
    const elapsed = (at) => Math.max(0, at - bars) * 1000;
    for (const [id, ms] of Object.entries(BAR)) {
      const share = Math.min(elapsed(t), ms) / BAR.dump;
      set(`${id}-bar`, { transform: `scaleX(${share})` });
      set(`${id}-tick`, { transform: `translateX(${shots.phone.barWidth * share - 2}px)` });
      text(`${id}-ms`, `${count(Math.min(elapsed(f + EPS), ms))} ms`);
    }
    text("dump-clock", count(Math.min(elapsed(f + EPS), BAR.dump)));
    const push = span(t, cue.hush - 0.5, 0.5, IN);
    set("android", { transform: `scale(${1 + 0.03 * ring(f, hit, 0.09) + 0.02 * ring(f, cue.phone.f1, 0.09) + 0.35 * push})`, transformOrigin: "960px 480px" });
  }

  function drawRace(t, f) {
    const { cut, start, drop, left, right, wide } = cue.race;
    const ms = Math.max((f + EPS - start) * 1000, 0);
    const smooth = Math.max((t - start) * 1000, 0);
    for (const pane of panes) {
      const { id, trace, ctx } = pane;
      const own = id === "own";
      const past = trace.steps.filter((step) => ms >= step.tEndMs);
      const now = trace.steps[past.length];
      const done = !now;
      if (pane.shown !== past.length) ctx.drawImage(boards[(pane.shown = past.length)], 0, 0, ctx.canvas.width, ctx.canvas.height);
      // A request's input tokens are spent when it is sent, its output tokens when the reply is in.
      const tokens = (past.at(-1)?.cumTokens ?? 0) + (now && ms > now.tStartMs + now.screenshotMs ? now.inputTokens : 0);
      text(`${id}-clock`, `${(Math.min(ms, trace.boardTotalMs) / 1000).toFixed(2)}`);
      text(`${id}-tokens`, `${count(tokens)} tok`);
      text(`${id}-steps`, `${past.length}/${trace.totalSteps}`);
      const ago = `finished ${((ms - trace.boardTotalMs) / 1000).toFixed(2)} s ago`;
      text(`${id}-state`, done ? `DONE · ${ago}` : own ? `${race.sizeMb} MB ONNX on local CPU` : ms > 0 ? `waiting for the API · ${now.target}` : "frontier VLM over an API");
      const lag = ms / race.own.boardTotalMs;
      text(`${id}-note`, own ? (done ? "8 clicks, no network" : "no network") : lag > 1 ? `${lag.toFixed(1)}× uilens and counting` : "");
      $(`${id}-state`).style.color = done ? colors.amber : colors.ink2;
      $(`${id}-steps`).style.color = done ? colors.amber : colors.ink2;
      $(`${id}-tokens`).style.color = own ? colors.ink : colors.ink2;
      $(`${id}-note`).style.color = colors.ink2;
      trace.steps.forEach((step, i) => {
        const p = clamp01((smooth - step.tStartMs) / (step.tEndMs - step.tStartMs));
        set(`${id}-pip-${i}`, { transform: `scaleX(${p})`, opacity: p === 1 ? 1 : 0.55 });
      });
      const side = own ? 1 : -1;
      const enter = land(t, cut, 0.14, 2);
      const doors = land(t, cue.board.cut, 0.18, 2.4);
      const hit = own ? race.own.steps.reduce((sum, step) => sum + ring(t, start + step.tClickMs / 1000, 0.05), 0) : 0;
      set(`${id}-half`, { transform: `translateX(${side * (1100 * (1 - enter) + 1500 * doors) + side * -14 * ring(t, cut, 0.05)}px)` });
      set(`${id}-tilt`, { transform: `rotateY(${side * (lerp(-46, -7, span(t, cut - 0.1, 0.5)) + lerp(0, 5, span(t, start, 5.5, bezier(0.3, 0.2, 0.6, 1))) - 30 * doors)}deg) scale(${1 + 0.012 * hit + (own ? 0.03 * ring(t, drop, 0.1) : 0)})` });
    }
    for (const { el, at } of pings) {
      const p = span(t, at, 0.32);
      el.setAttribute("r", lerp(8, 92, p));
      el.setAttribute("stroke-width", lerp(7, 0.5, p));
      el.style.opacity = t < at || p >= 1 ? 0 : 1 - p;
    }

    // DONE lands on the downbeat, then gets out of the way of the lit board.
    const clear = span(t, drop + 0.62, 0.22, IN);
    set("done", { display: f >= drop - EPS && clear < 1 ? "" : "none", transform: `scale(${1 + 0.1 * ring(t, drop, 0.045) + 0.05 * (t - drop) + 0.9 * clear})`, opacity: 1 - clear });
    const veil = f >= drop - EPS ? 1 - span(t, drop + 0.62, 0.3, INOUT) : 0;
    set("own-board", { filter: `brightness(${lerp(1, 0.16, veil) * (1 + 0.16 * beatAt(f))})` });
    $("own-tilt").querySelector("svg").style.opacity = 1 - veil;

    // Camera: wide, close on the VLM, close on uilens, wide.
    let [scale, x, y] = [1, 960, 540];
    for (const [at, s, nx, ny] of [[left, 1.1, 852, 530], [right, 1.1, 1068, 530], [wide, 1, 960, 540]]) {
      const p = span(t, at - 0.14, 0.34, INOUT);
      [scale, x, y] = [lerp(scale, s, p), lerp(x, nx, p), lerp(y, ny, p)];
    }
    const close = (scale - 1) / 0.1;
    const at = t < left - 0.14 ? start : t < right - 0.14 ? left : t < wide - 0.14 ? right : wide;
    scale *= 1 + 0.006 * Math.max(0, t - at);
    const onLeft = close * (1 - clamp01((x - 852) / (1068 - 852)));
    set("race-cam", { transform: `translate(960px,540px) perspective(1900px) scale(${scale}) rotateY(${5 * (2 * onLeft - close)}deg) translate(${-x}px,${-y}px)`, transformOrigin: "0 0" });
    set("own-half", { opacity: 1 - 0.72 * onLeft });
    set("vlm-half", { opacity: 1 - 0.72 * (close - onLeft) });
    set("race-seam", { opacity: land(t, cut, 0.05, 1) * (1 - land(t, cue.board.cut, 0.14, 1)) });
    set("race-notes", { opacity: f < cut - EPS ? 0 : 1 - clamp01(close * 4) - land(t, cue.board.cut, 0.14, 1) });
  }

  function drawBoard(t) {
    const { cut } = cue.board;
    const [enter, leave] = [land(t, cut, 0.14, 2), land(t, cue.flash[0], 0.12, 2)];
    set("board-cam", { transform: `scale(${t < cut ? lerp(0.7, 1.02, enter) : 1 + 0.02 * ring(t, cut, 0.07) + 0.0075 * (t - cut) + 1.6 * leave})`, transformOrigin: "960px 460px", opacity: enter * (1 - leave) });
    set("board-hero", { transform: `scale(${t < cut ? 1 : 1 + 0.05 * ring(t, cut, 0.06)})` });
  }

  function drawFlash(t, f) {
    const enters = [(p) => `scale(${lerp(0.4, 1, p)})`, (p) => `translateX(${1900 * (1 - p)}px)`, (p) => `translateY(${-1080 * (1 - p)}px)`, (p) => `scale(${lerp(2.4, 1, p)})`];
    cue.flash.forEach((at, i) => {
      const next = cue.flash[i + 1] ?? cue.slate.cut;
      const p = land(t, at, 0.12, 2);
      set(`flash-${i}`, { display: f >= at - 0.12 && f < next - (i === 0 ? 0.1 : i === 1 ? 0.1 : 0) - EPS ? "" : "none", opacity: clamp01(p * 1.6), transform: `${enters[i](p)} scale(${1 + 0.035 * ring(t, at, 0.05) + 0.05 * Math.max(0, t - at)})` });
    });
  }

  function drawSlate(t) {
    const { cut } = cue.slate;
    set("slate-cam", { transform: `scale(${1 + 0.012 * (t - cut)})` });
    set("outro", { transform: `scale(${1 + 0.16 * ring(t, cut + 0.02, 0.07)})`, transformOrigin: `960px ${lens.outro.size * 0.75}px` });
    $("outro-mark").querySelector(".iris").setAttribute("transform", `rotate(${-160 * (1 - span(t, cut, 0.9))} 17 17)`);
    drawLock({ el: $("outro-lock").firstElementChild, box: lens.outro.box, t: cut + 0.1, arm: 66, w: 5.5, under: 0, o: 1 }, t);
  }

  const beatAt = (t) => kicks.reduce((sum, [at, weight]) => sum + weight * ring(t, at, 0.09), 0);
  const jolt = (t) => kicks.reduce((sum, [at, weight]) => sum + (weight === 1 ? ring(t, at, 0.055) : 0), 0);
  const frame = [[34, 34, 1, 1], [1886, 34, -1, 1], [34, 1046, 1, -1], [1886, 1046, -1, -1]];
  const flashes = [[cue.slate.cut, 0.7]]; // the bulb fires while the iris is shut
  const exposures = [...cue.open.hits, cue.web.cut, cue.race.drop, cue.board.cut, ...cue.flash]; // overexposed for a frame or two

  const on = (section, t) => section && t >= section[0] - EPS && t < section[1] - EPS;
  window.seek = (t, f = t) => {
    for (const { el, span: range } of scenes) el.style.display = on(range, f) ? "" : "none";
    const active = ({ el }) => el.closest("section")?.style.display !== "none";
    shown.filter(active).forEach(({ el, show }) => (el.style.display = on(show, f) ? "" : "none"));
    locks.filter(active).forEach((item) => drawLock(item, t));
    moving.filter(active).forEach((item) => drawMoving(item, t));
    loupes.filter(active).forEach((item) => drawLoupe(item, t));
    const live = (id) => $(id).style.display !== "none";
    if (live("web")) drawModal(t);
    if (live("android")) drawPhone(t, f);
    if (live("race")) drawRace(t, f);
    if (live("board")) drawBoard(t);
    if (f >= cue.flash[0] - 0.14) drawFlash(t, f);
    if (live("slate")) drawSlate(t);
    set("hush", { transform: `scale(${1 + 0.05 * (t - cue.hush)})`, opacity: 1 - land(t, cue.race.cut - 0.07, 0.07, 1) });

    // The jolt and the breathing follow the frame, not the shutter: an impact must be readable on its first frame.
    const [beat, hit] = [beatAt(f), jolt(f)];
    drawTunnel(t, beat);
    drawBlades(t);
    const shake = f - cue.barZero;
    set("stage", { transform: `translate(${9 * hit * Math.sin(shake * 97 + 1)}px,${7 * hit * Math.cos(shake * 83)}px) scale(${1 + 0.0045 * beat})` });
    if (live("opening")) drawOpen(t, f); // reads the beam's place on screen, so the camera has to be set
    set("exposure", { opacity: flashes.reduce((sum, [at, level]) => sum + level * ring(f, at, 0.032), 0) });
    const over = exposures.reduce((sum, at) => sum + ring(f, at, 0.05), 0);
    set("stage", { filter: over > 0.01 ? `brightness(${1 + 0.16 * Math.min(over, 1)})` : "" });
    const squeeze = 9 * Math.min(beat, 1.4);
    $("frame").setAttribute("d", frame.map(([x, y, sx, sy]) => `M${x + sx * squeeze} ${y + sy * squeeze + 44 * sy}V${y + sy * squeeze}H${x + sx * squeeze + 44 * sx}`).join(""));
    const slide = (t - cue.barZero) * 46 + jumps.reduce((sum, at) => sum + 480 * span(t, at - 0.12, 0.4, INOUT), 0);
    const finder = 1 - span(t, cue.race.cut - 0.1, 0.1) + span(t, cue.board.cut - 0.1, 0.1); // the race fills the frame
    set("ruler", { opacity: finder }), set("finder", { opacity: finder });
    $("ruler").firstElementChild.style.transform = `translateX(${-(slide % 120)}px)`;
    set("black", { display: f >= cue.slate.black - EPS ? "" : "none" });
  };
  await document.fonts.ready;
  window.seek(0);
}

/** Text on hold frames must be big enough, inside the frame, and clear of other text and of the pictures. */
function inspectLayout({ minFont }) {
  const problems = new Set();
  const visible = (el) => {
    let opacity = 1;
    for (let at = el; at && at !== document.body; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.display === "none" || style.visibility === "hidden") return false;
      opacity *= Number(style.opacity);
    }
    return opacity > 0.1;
  };
  const name = (el) => `"${el.textContent.trim().slice(0, 44)}"`;
  const texts = [];
  const walker = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const el = walker.currentNode.parentElement;
    if (!walker.currentNode.data.trim() || el.closest("svg") || !visible(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(walker.currentNode);
    const r = range.getBoundingClientRect();
    const font = parseFloat(getComputedStyle(el).fontSize);
    const [mid, half] = [(r.top + r.bottom) / 2, font * 0.38];
    if (font < minFont) problems.add(`${font.toFixed(1)}px text: ${name(el)}`);
    if (r.left < 40 || r.right > 1880 || mid - half < 52 || mid + half > 1036) problems.add(`text leaves the live area (${[r.left, mid - half, r.right, mid + half].map(Math.round)}): ${name(el)}`);
    texts.push({ el, host: el.closest(".t, .lockup, .strip"), l: r.left, r: r.right, t: mid - half, b: mid + half });
  }
  const hit = (a, b, gap) => a.l < b.r + gap && b.l < a.r + gap && a.t < b.b + gap && b.t < a.b + gap;
  texts.forEach((a, i) => texts.slice(i + 1).forEach((b) => hit(a, b, a.host === b.host ? -12 : 4) && problems.add(`text overlap: ${name(a.el)} / ${name(b.el)}`)));
  for (const el of [...document.querySelectorAll("[data-keepout], #web-plate, #screen")].filter(visible)) {
    const r = el.getBoundingClientRect();
    for (const a of texts) {
      if (a.el.closest("#opening")) continue; // act 1 sets its type over the darkened page
      const near = Math.hypot((r.left + r.right) / 2 - Math.max(a.l, Math.min((r.left + r.right) / 2, a.r)), (r.top + r.bottom) / 2 - Math.max(a.t, Math.min((r.top + r.bottom) / 2, a.b)));
      if (el.classList.contains("loupe") ? near < r.width / 2 : hit(a, { l: r.left, r: r.right, t: r.top, b: r.bottom }, 2)) problems.add(`artwork touches text: ${name(a.el)}`);
    }
  }
  return [...problems];
}
const HOLDS = [4.6, 5.3, 6, 7.4, 8.7, 10, 10.5, 11.4, 12.3, 13, 14, 14.5, 14.85, 18.5, 19, 20.5, 21.8, 22.2, 22.8, 23.1, 23.38, 24.5, 25.4]; // from bar 1 on

// ------------------------------------------------------------------ sound

const RATE = 48000;
const LOUDNESS = -14; // LUFS, integrated
const CEILING = -2.5; // dBFS before AAC, which overshoots a little
const db = (value) => 10 ** (value / 20);
const NOTE = { A0: 27.5, C1: 32.7, D1: 36.71, F1: 43.65, G1: 49, A1: 55, C2: 65.41, D2: 73.42 };

/** 120 BPM in D minor: a matte kick, camera-shutter hats, a muted eighth-note bass and tuned lens clicks. Returns the seconds `from` to `to`. */
function renderSound(n, shots, cue, kicks, [from, to]) {
  const { barZero: zero, duration } = cue;
  const length = duration * RATE;
  const stereo = () => [new Float64Array(length), new Float64Array(length)];
  const buses = { drums: stereo(), bass: stereo(), keys: stereo(), foley: stereo(), room: stereo() };
  const { open, web, phone, hush, race, board, flash, slate } = cue;
  let seed = 0x1ee5;
  const noise = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let v = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    v = (v + Math.imul(v ^ (v >>> 7), 61 | v)) ^ v;
    return ((v ^ (v >>> 14)) >>> 0) / 2 ** 31 - 1;
  };
  const sine = (hz, t) => Math.sin(2 * Math.PI * hz * t);

  /** Add a voice to a bus. `voice(t)` gives one mono sample, `room` is its share of reverb. */
  function put(bus, at, seconds, gain, pan, voice, room = 0) {
    const start = Math.round(at * RATE);
    const [left, right] = [Math.cos(((pan + 1) * Math.PI) / 4) * Math.SQRT2, Math.sin(((pan + 1) * Math.PI) / 4) * Math.SQRT2];
    const end = Math.min(Math.round(seconds * RATE), length - start);
    for (let i = 0; i < end; i++) {
      const v = voice(i / RATE, i) * gain * Math.min(1, (end - i) / 64);
      buses[bus][0][start + i] += v * left;
      buses[bus][1][start + i] += v * right;
      if (room) buses.room[0][start + i] += v * room * left, (buses.room[1][start + i] += v * room * right);
    }
  }
  /** Trapezoidal state-variable band-pass. Stable at any cutoff, so it can sweep. */
  function bandpass(q) {
    let [s1, s2] = [0, 0];
    return (x, hz) => {
      const g = Math.tan((Math.PI * Math.min(hz, 18000)) / RATE);
      const band = (g * (x - s2) + s1) / (1 + g * (g + 1 / q));
      const low = s2 + g * band;
      [s1, s2] = [2 * band - s1, 2 * low - s2];
      return band / q;
    };
  }

  // ---- drums
  const kick = (at, gain = 0, long = 1) => {
    let phase = 0;
    put("drums", at, 0.42 * long, db(gain) * 0.88, 0, (t) => {
      phase += (2 * Math.PI * (52 + 118 * Math.exp(-t / 0.024) + 520 * Math.exp(-t / 0.0035))) / RATE;
      return Math.tanh(1.7 * Math.sin(phase) * Math.exp(-t / (0.13 * long)) * Math.min(1, t / 0.0006)) + (noise() * 0.5 + 0.4 * sine(3100, t)) * Math.exp(-t / 0.0016);
    });
  };
  const boom = (at, gain = 0, decay = 0.5) => {
    let [phase, low] = [0, 0];
    put("drums", at, decay * 4, db(gain) * 0.62, 0, (t) => {
      phase += (2 * Math.PI * (36.7 + 70 * Math.exp(-t / 0.05))) / RATE;
      low += 0.06 * (noise() - low);
      return Math.tanh(2 * Math.sin(phase) * Math.exp(-t / decay)) * 0.8 + low * 1.6 * Math.exp(-t / 0.09);
    }, 0.16);
  };
  const metal = [5213, 7127, 8363, 9871, 11313, 13007];
  const hat = (at, gain, decay = 0.022, pan = 0.12) => {
    let [a, b] = [0, 0];
    put("drums", at, decay * 7, db(gain) * 0.6, pan, (t) => {
      const white = noise();
      const high = white - 2 * a + b;
      [b, a] = [a, white];
      return (high * 0.32 + metal.reduce((sum, hz) => sum + Math.sign(sine(hz, t)), 0) * 0.1) * Math.exp(-t / decay) + 0.5 * sine(3350, t) * Math.exp(-t / 0.0022);
    });
  };
  const clap = (at, gain = 0) => {
    const [body, air] = [bandpass(1.6), bandpass(0.9)];
    put("drums", at, 0.3, db(gain) * 1.5, 0, (t) => {
      const burst = [0, 0.009, 0.019].reduce((sum, d) => sum + (t >= d ? Math.exp(-(t - d) / 0.0035) : 0), 0) * 0.7 + (t > 0.019 ? Math.exp(-(t - 0.019) / 0.055) : 0);
      const white = noise();
      return (body(white, 1450) + 0.4 * air(white, 4200)) * burst;
    }, 0.3);
  };
  const snare = (at, gain) => {
    const body = bandpass(1.1);
    put("drums", at, 0.14, db(gain) * 1.2, 0, (t) => body(noise(), 2300) * Math.exp(-t / 0.03) + 0.5 * sine(196, t) * Math.exp(-t / 0.025), 0.08);
  };

  // ---- bass: a muted saw. Few harmonics, so it stays round, but enough for small speakers.
  const bass = (at, hz, gain, seconds = 0.2, bright = 1) => {
    const lfo = 0.5 + 0.5 * Math.sin(2 * Math.PI * (at - zero) * 0.125 - 1);
    put("bass", at, seconds, db(gain) * 0.5, 0, (t) => {
      const cut = (210 + 260 * lfo + 950 * Math.exp(-t / 0.045)) * bright;
      let v = 0;
      for (let k = 1; k * hz < 3600; k++) v += ((k === 1 ? 0.6 : 1) * (sine(k * hz, t) + 0.5 * sine(k * hz * 1.004, t))) / k / Math.sqrt(1 + ((k * hz) / cut) ** 4);
      return Math.tanh(1.5 * v) * Math.min(1, t / 0.003) * Math.exp(-t / (seconds * 0.8)) * Math.min(1, (seconds - t) / 0.02);
    });
  };

  // ---- keys: a short two-operator FM pluck
  const pluck = (at, hz, gain, pan = 0, decay = 0.12, index = 2.2, room = 0.35) => put("keys", at, decay * 7, db(gain) * 0.4, pan, (t) =>
    Math.sin(2 * Math.PI * hz * t + index * Math.exp(-t / 0.03) * sine(hz * 2.003, t)) * Math.min(1, t / 0.0006) * Math.exp(-t / decay), room);
  const midi = (note) => 440 * 2 ** ((note - 69) / 12);

  // ---- sweeps
  const riser = (from, to, gain, [low, high] = [350, 7500]) => {
    const [band, wide] = [bandpass(2.4), bandpass(0.8)];
    let phase = 0;
    put("keys", from, to - from, db(gain), 0, (t) => {
      const p = t / (to - from);
      const hz = low * (high / low) ** p;
      phase += (146.8 * 2 ** (p * 2)) / RATE;
      const white = noise();
      return (band(white, hz) * 0.8 + wide(white, hz * 1.6) * 0.2 + 0.12 * (2 * (phase % 1) - 1) * p) * p ** 2;
    }, 0.12);
  };
  const suck = (at, gain, seconds = 0.24) => riser(at - seconds, at, gain, [900, 6500]);

  // ---- foley: metal contacts, made of a noise transient, damped resonances and the body of the camera
  const strike = (at, gain, pan, { modes, body, snap, seconds = 0.12, room = 0.05 }) => {
    let low = 0;
    put("foley", at, seconds, gain * 0.8, pan, (t) => {
      const white = noise();
      low += 0.35 * (white - low);
      let v = (white - low) * snap * Math.exp(-t / 0.0011) + body[1] * sine(body[0], t) * Math.exp(-t / body[2]);
      for (const [hz, level, decay] of modes) v += level * Math.cos(2 * Math.PI * hz * t) * Math.exp(-t / decay);
      return v;
    }, room);
  };
  const detent = (at, gain, pan = 0, p = 1) => strike(at, db(gain), pan, { modes: [[3300 * p, 0.5, 0.003], [5900 * p, 0.35, 0.0018]], body: [420, 0.2, 0.005], snap: 0.7, seconds: 0.05 });
  const latch = (at, gain, pan = 0, p = 1) => {
    strike(at, db(gain), pan, { modes: [[1750 * p, 0.4, 0.009], [3150 * p, 0.34, 0.006], [5600 * p, 0.22, 0.003]], body: [165 * p, 0.55, 0.02], snap: 0.8 });
    strike(at + 0.034, db(gain) * 0.5, pan, { modes: [[2100 * p, 0.4, 0.006], [4300 * p, 0.3, 0.003]], body: [210, 0.25, 0.01], snap: 0.7 });
  };
  const shutter = (at, gain, p = 1) => {
    strike(at, db(gain), -0.1, { modes: [[1280 * p, 0.42, 0.012], [2480 * p, 0.36, 0.008], [4700 * p, 0.24, 0.004]], body: [118 * p, 0.85, 0.035], snap: 0.9, seconds: 0.25, room: 0.16 });
    [[0.012, 0.4], [0.026, 0.5], [0.041, 0.3], [0.058, 0.18]].forEach(([d, level], i) => strike(at + d, db(gain) * level, i % 2 ? -0.35 : 0.35, { modes: [[3400 * p, 0.4, 0.004], [6100, 0.3, 0.002]], body: [260, 0.2, 0.008], snap: 0.9, room: 0.16 }));
  };

  // ================================================================ arrangement
  const steps = (from, to, every, offset = 0) => Array.from({ length: Math.max(0, Math.ceil((to - from - offset - 1e-9) / every)) }, (_, i) => from + offset + i * every);

  for (const [at, weight] of kicks) kick(at, weight === 1 ? 0 : at > race.drop && at < flash[0] ? 0 : -1.5);

  const [claim, mark] = [open.hits[0], open.hits.at(-1)];
  const answers = open.hits.slice(1, -1);
  // Cuts: a shutter on each, and a sub hit where the picture slams.
  for (const [at, gain, sub] of [[claim, 0, -3], ...answers.map((at) => [at, -1, -4]), [mark, 0, -3], [web.cut, 0, -3], [phone.cut, 0, -3], [hush, -1, null], [race.cut, 1, -3], [board.cut, 1, 0], [flash[0], -1, -5], [flash[1], -1, -7], [flash[2], -1, -7], [flash[3], -1, -7], [slate.cut, 2, 1], [slate.black, 2, -7]]) {
    shutter(at, gain, 0.94 + (at % 1) * 0.12);
    if (sub !== null) boom(at, sub, at === slate.cut ? 0.85 : at === board.cut ? 0.6 : 0.28);
  }
  for (const at of [...answers, mark, web.cut, phone.cut, board.cut, flash[0], slate.cut]) suck(at, -5);
  answers.forEach((at) => latch(at, 0, 0, 1.05)), latch(open.lock, 1);

  // Hats sit on the off-beats. Sixteenths fill in as the film speeds up.
  for (const [from, to, gain, sixteenths] of [[0, web.cut, -4, -15], [web.cut, phone.cut, -4, -14], [phone.cut, hush, -3, -12], [race.drop, board.cut, -1.5, -8], [board.cut, flash[0], -1.5, -8], [flash[0], slate.cut, -2, -8]]) {
    steps(Math.ceil(from * 2) / 2, to, 0.5, 0.25).forEach((at, i) => hat(at, gain, i % 4 === 3 ? 0.06 : 0.026));
    steps(Math.ceil(from * 2) / 2, to, 0.25, 0.125).forEach((at, i) => hat(at, sixteenths - (i % 2) * 2, 0.013, i % 2 ? -0.3 : 0.3));
  }
  for (const [from, to, gain] of [[zero + 4, hush - 0.5, -6], [race.drop, zero + 18.5, -1.5], [board.cut, flash[0], -1.5]]) steps(from, to, 1, 0.5).forEach((at) => clap(at, gain));

  // Bass: two bars of D, then A and F. The third voice of the bar pushes into the next one. Act 1 enters on the last beats of the riff.
  const { A0, C1, D1, F1, G1, A1, C2, D2 } = NOTE;
  const riff = [D1, D1, D2, D1, D1, D1, C2, D1, A0, A0, A1, A0, F1, F1, G1, C1];
  const groove = (from, to, gain, bright) => steps(from, to, 0.25).forEach((at) => bass(at, riff.at(Math.round((at - zero) * 4) % riff.length), gain - (Math.round(at * 4) % 2 ? 0 : 1.5), 0.2, bright));
  groove(0, web.cut, -3, 0.8), groove(web.cut, phone.cut, -3, 1), groove(phone.cut, phone.slam, -2.5, 1.15), groove(phone.slam, hush, -2, 1.7);
  groove(race.drop, board.cut - 0.25, 1, 2.1), groove(board.cut, flash[0], 1, 2.4), groove(flash[0], slate.cut, -1, 1.6);

  // Keys: a sparse three-against-four figure, then sixteenths once the race is decided.
  const figure = [74, 69, 77, 74, 81, 77, 72, 69];
  steps(web.cut + 0.5, hush, 0.375).forEach((at, i) => pluck(at, midi(figure[i % 8] - 12), -9 + Math.min(3, (at - web.scan[0]) * 0.4), i % 2 ? 0.45 : -0.45, 0.1));
  steps(race.drop, board.cut - 0.25, 0.125).forEach((at, i) => [0, 3, 6, 8, 11, 14].includes(i % 16) && pluck(at, midi(figure[i % 7]), -7, i % 2 ? 0.5 : -0.5, 0.08));
  steps(board.cut, flash[0], 0.125).forEach((at, i) => [0, 3, 6, 10, 12, 14].includes(i % 16) && pluck(at, midi(figure[(i * 3) % 8]), -7, i % 2 ? 0.5 : -0.5, 0.09));

  // Tension: up to the silence, up to the downbeat of bar 8, and a fill into the results.
  riser(zero + 9.5, hush, -2);
  steps(zero + 11, hush, 0.125).forEach((at, i) => snare(at, -13 + i * 1.3));
  riser(race.cut + 0.2, race.drop, -7, [300, 5200]);
  put("bass", race.cut, race.drop - race.cut, 0.3, 0, (t) => Math.tanh(1.6 * (sine(D1, t) + 0.5 * sine(D2, t) + 0.2 * sine(D2 * 2, t))) * Math.min(1, t / 0.02) * (0.35 + 0.4 * t) * Math.min(1, (race.drop - race.cut - t) / 0.05));
  steps(zero + 18.25, board.cut, 0.125).forEach((at, i) => snare(at, -10 + i * 1.6));
  riser(zero + 17.5, board.cut, -4);

  // Act 1: a tuned hit for each readout. The beam hums as it glides. In cut A it ratchets as it whips back.
  [[claim, open.scan ? [50, 62, 69] : [50, 62]], ...answers.map((at) => [at, [57, 69, 74]]), [mark, [62, 69, 77]]].forEach(([at, notes]) => notes.forEach((note, i) => pluck(at, midi(note), -4, (i - 1) * 0.3, 0.35, 2)));
  if (cue.opening === "a") {
    const [answer] = answers;
    [[claim, answer - 0.1], [answer + 0.03, mark - 0.1], [mark + 0.03, web.cut + 0.1]].forEach(([from, to]) => put("foley", from, to - from, 0.07, 0.2, (t) => (sine(620 - 90 * t, t) + 0.5 * sine(1244 - 180 * t, t)) * Math.sin((Math.PI * t) / (to - from)), 0.3));
    for (const at of [answer, mark]) steps(at - 0.1, at + 0.03, 0.013).forEach((tick, i) => detent(tick, -9, -0.6 + i * 0.12, 0.85 + i * 0.05));
  }
  // Cut C: one rising glide with a tick for every box it finds, and the page turning solid on the way into act 2.
  if (open.scan) {
    const [from, to] = [open.scan[0], mark];
    put("foley", from, to - from, 0.08, 0, (t) => (sine(520 + 110 * t, t) + 0.5 * sine(1044 + 220 * t, t)) * Math.sin((Math.PI * t) / (to - from)), 0.3);
    shots.modal.hook.forEach((at, i) => detent(at, -3, 0.1 + i * 0.06, 1 + i * 0.03));
  }
  // Acts 2 and 3: one tick for every box the lens finds.
  shots.modal.locks.forEach((at) => detent(at, -4, -0.35, 1.1)), shots.phone.locks.forEach((at) => detent(at, -4, -0.5));
  for (const { scan } of [web, phone]) put("foley", scan[0], scan[1] - scan[0], 0.1, -0.3, (t) => (sine(880 + 900 * t, t) + 0.5 * sine(1766 + 1800 * t, t)) * Math.sin((Math.PI * t) / (scan[1] - scan[0])) ** 2, 0.3);
  latch(web.loupe, 2, 0.1), latch(phone.loupe, 2, -0.1);
  web.stats.forEach((at, i) => (boom(at, -8, 0.16), latch(at, -2, 0.4, 0.9 + i * 0.08), pluck(at, midi([74, 77, 81][i]), -3, 0.3, 0.2)));
  latch(phone.bars + n.androidMs / 1000, 0, 0.4, 1.15);
  boom(phone.slam, 0, 0.35), latch(phone.slam, 1, 0.3, 0.9), boom(phone.f1, -7, 0.16), latch(phone.f1, -2, 0.3);

  // The race. Eight clicks at the times in the trace, climbing D minor to the downbeat.
  [62, 65, 69, 72, 74, 77, 81, 84].forEach((note, i) => {
    const at = race.start + n.own.steps[i].tClickMs / 1000;
    strike(at, db(5), 0.3, { modes: [[2350, 0.42, 0.006], [3900, 0.34, 0.004], [6400, 0.2, 0.0024]], body: [240, 0.42, 0.011], snap: 1, room: 0.08 });
    pluck(at, midi(note), 3, 0.3, 0.13, 2.8);
  });
  for (const step of n.vlm.steps) {
    const at = race.start + step.tClickMs / 1000;
    if (at < board.cut) strike(at, db(1), -0.55, { modes: [[620, 0.35, 0.009]], body: [130, 0.9, 0.03], snap: 0.25, seconds: 0.2 });
  }
  boom(race.drop, 2, 0.7), shutter(race.drop, 0, 0.86), latch(race.drop, 2, 0.3, 0.8);
  [62, 69, 74, 77].forEach((note) => pluck(race.drop, midi(note), -3, (note - 70) / 20, 0.5, 1.6));

  // The results: one tuned hit for each row, the last one on the amber bar.
  board.rows.forEach((at, i) => (latch(at, i === 4 ? 3 : 0, -0.3 + i * 0.15, 0.85 + i * 0.07), pluck(at, midi([57, 60, 62, 65, 74][i]), i === 4 ? 2 : -2, 0, i === 4 ? 0.4 : 0.15, 2.6)));
  boom(board.rows[4], -3, 0.3);
  flash.forEach((at, i) => pluck(at, midi([62, 65, 69, 72][i]), 0, 0, 0.2, 3));

  // The name: one long low D, and the shutter closes on it.
  put("bass", slate.cut, slate.black - slate.cut, 0.5, 0, (t) => Math.tanh(1.8 * (sine(D1, t) + 0.6 * sine(D2, t) + 0.3 * sine(D2 * 1.498, t) + 0.16 * sine(D2 * 2, t))) * Math.min(1, t / 0.004) * Math.exp(-t / 1.5), 0.1);
  [50, 57, 62, 69, 74].forEach((note, i) => pluck(slate.cut, midi(note), -3, (i - 2) * 0.25, 0.9, 1.4, 0.5));
  latch(slate.cut + 0.1, 2), latch(slate.line, 1, 0, 0.92), pluck(slate.line, midi(69), -4, -0.2, 0.3), detent(slate.strip, 0, 0.2), pluck(slate.strip, midi(74), -6, 0.2, 0.3);

  // ================================================================ mix
  // The kick ducks the bass and the keys.
  const duck = new Float64Array(length).fill(1);
  for (const [at, weight] of kicks) {
    const start = Math.round(at * RATE);
    for (let i = 0; i < 0.35 * RATE && start + i < length; i++) duck[start + i] = Math.min(duck[start + i], 1 - (weight === 1 ? 0.8 : 0.68) * Math.exp(-i / RATE / 0.075));
  }
  // A small dark room: six damped combs per side, then two all-passes.
  const room = buses.room.map((input, side) => {
    const out = new Float64Array(length);
    for (const size of [1557, 1617, 1491, 1422, 1277, 1356]) {
      const line = new Float64Array(size + side * 23);
      let [at, low] = [0, 0];
      for (let i = 0; i < length; i++) {
        const v = line[at];
        low += 0.45 * (v - low);
        line[at] = input[i] + low * 0.8;
        out[i] += v / 6;
        at = (at + 1) % line.length;
      }
    }
    for (const size of [556, 225]) {
      const line = new Float64Array(size + side * 23);
      let at = 0;
      for (let i = 0; i < length; i++) {
        const v = line[at];
        line[at] = out[i] + v * 0.5;
        out[i] = v - out[i] * 0.5;
        at = (at + 1) % line.length;
      }
    }
    return out;
  });
  const full = [0, 1].map((side) => {
    let [x1, y1] = [0, 0];
    return Float64Array.from({ length }, (_, i) => {
      const x = buses.drums[side][i] * 0.82 + buses.bass[side][i] * duck[i] * 1.0 + buses.keys[side][i] * (0.35 + 0.65 * duck[i]) * 1.2 + buses.foley[side][i] * 1.05 + room[side][i] * 0.9;
      y1 = x - x1 + 0.9975 * y1; // DC and rumble below 20 Hz
      x1 = x;
      return y1;
    });
  });
  const fade = (to < duration ? 0.25 : 0.06) * RATE;
  const mix = full.map((channel) => channel.slice(Math.round(from * RATE), Math.round(to * RATE)).map((v, i, { length: end }) => v * Math.min(1, (end - i) / fade)));
  const size = mix[0].length;

  // Soft clip, then a 3 ms look-ahead limiter that also watches three points between samples.
  const between = [0.25, 0.5, 0.75].map((shift) => Array.from({ length: 12 }, (_, i) => {
    const x = i - 5 - shift;
    return (Math.sin(Math.PI * x) / (Math.PI * x)) * (0.5 + 0.5 * Math.cos((Math.PI * x) / 6.5));
  }));
  function truePeaks(channel, peaks) {
    for (let i = 0; i < size; i++) {
      let top = Math.abs(channel[i]);
      if (top > 0.3) for (const taps of between) {
        let v = 0;
        for (let k = 0; k < 12; k++) v += taps[k] * (channel[i + k - 5] ?? 0);
        top = Math.max(top, Math.abs(v));
      }
      if (top > peaks[i]) peaks[i] = top;
    }
  }
  function master(gain) {
    const out = mix.map((channel) => channel.map((v) => Math.tanh(v * gain * 0.9) / 0.9));
    const [ceiling, look] = [db(CEILING), Math.round(0.003 * RATE)];
    const peaks = new Float64Array(size);
    out.forEach((channel) => truePeaks(channel, peaks));
    const need = peaks.map((peak) => Math.min(1, ceiling / Math.max(peak, 1e-9)));
    const held = new Float64Array(size);
    const queue = [];
    for (let i = size - 1; i >= 0; i--) {
      while (queue.length && need[queue.at(-1)] >= need[i]) queue.pop();
      queue.push(i);
      if (queue[0] > i + look) queue.shift();
      held[i] = need[queue[0]];
    }
    let [release, sum] = [held[0], look * held[0]]; // the first kick is on sample 0, so start limited
    const window = new Float64Array(look).fill(held[0]);
    for (let i = 0; i < size; i++) {
      release = Math.min(held[i], release + (1 - release) * 0.0006);
      sum += release - window[i % look];
      window[i % look] = release;
      for (const channel of out) channel[i] *= sum / look;
    }
    return out;
  }
  if (!mix.every((channel) => channel.every(Number.isFinite))) throw new Error("the mix is not finite");
  // Loudness follows gain almost one to one, so a few corrections land on the target.
  let gain = 0;
  for (let i = 0; i < 5; i++) gain += LOUDNESS - measure(toWav(master(db(gain)))).loudness;
  return toWav(master(db(gain)));
}

function toWav([left, right]) {
  const wav = Buffer.alloc(44 + left.length * 6);
  wav.write("RIFF", 0), wav.writeUInt32LE(36 + left.length * 6, 4), wav.write("WAVEfmt ", 8), wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20), wav.writeUInt16LE(2, 22), wav.writeUInt32LE(RATE, 24), wav.writeUInt32LE(RATE * 6, 28), wav.writeUInt16LE(6, 32), wav.writeUInt16LE(24, 34);
  wav.write("data", 36), wav.writeUInt32LE(left.length * 6, 40);
  for (let i = 0; i < left.length; i++) wav.writeIntLE(Math.round(left[i] * 0x7fffff), 44 + i * 6, 3), wav.writeIntLE(Math.round(right[i] * 0x7fffff), 47 + i * 6, 3);
  return wav;
}

/** EBU R 128 loudness and true peak of a file or a WAV buffer, measured by ffmpeg. */
function measure(source) {
  const run = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", Buffer.isBuffer(source) ? "-" : source, "-map", "0:a", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"], { input: Buffer.isBuffer(source) ? source : undefined, encoding: "utf8", maxBuffer: 1 << 26 });
  const last = (pattern) => Number([...run.stderr.matchAll(pattern)].at(-1)?.[1]);
  return { loudness: last(/I:\s+(-?[\d.]+) LUFS/g), range: last(/LRA:\s+(-?[\d.]+) LU/g), truePeak: last(/Peak:\s+(-?[\d.]+) dBFS/g) };
}

// ------------------------------------------------------------------ render

async function openFilm(browser, html, payload, density) {
  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: density });
  await page.route("**/*", (route) => route.abort());
  let fail;
  const broken = new Promise((_, reject) => (fail = reject));
  broken.catch(() => {});
  page.on("request", (request) => !request.url().startsWith("data:") && fail(new Error(`external request: ${request.url()}`)));
  page.on("pageerror", (error) => fail(error));
  await page.setContent(html);
  await page.addScriptTag({ content: `const bezier = ${bezier}; const irisEdges = ${irisEdges};` });
  await page.evaluate(film, payload);
  const session = await page.context().newCDPSession(page);
  const sample = async (t, frame) => {
    await page.evaluate(([at, f]) => new Promise((ok) => (window.seek(at, f), requestAnimationFrame(ok))), [t, frame]);
    const { data } = await session.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
    const picture = sharp(Buffer.from(data, "base64")).removeAlpha();
    return (density === 1 ? picture : picture.resize(SIZE.width, SIZE.height, { kernel: "lanczos3" })).raw().toBuffer();
  };
  return { page, sample: (t, frame) => Promise.race([sample(t, frame), broken]) };
}

const LINEAR = Float32Array.from({ length: 256 }, (_, v) => (v / 255) ** 2.2);
const ENCODED = Uint8Array.from({ length: 4096 }, (_, v) => Math.round((v / 4095) ** (1 / 2.2) * 255));

/** One frame. The faster it moves, the more samples of the open shutter it gets. */
async function shoot({ sample }, frame, draft) {
  const at = frame / FPS;
  const first = await sample(at, at);
  if (draft) return first;
  const last = await sample(at + SHUTTER * 0.9, at);
  let changed = 0;
  for (let i = 0; i < first.length; i += 3) changed += Math.abs(first[i] - last[i]) > 24;
  const share = (changed * 3) / first.length;
  const samples = share < 0.0004 ? 2 : share < 0.012 ? 6 : share < 0.05 ? 14 : 32;
  const sum = new Float32Array(first.length);
  const add = (pixels) => {
    for (let i = 0; i < sum.length; i++) sum[i] += LINEAR[pixels[i]];
  };
  add(first), add(last);
  for (let i = 1; i < samples - 1; i++) add(await sample(at + (SHUTTER * 0.9 * i) / (samples - 1), at));
  for (let i = 0; i < sum.length; i++) first[i] = ENCODED[Math.min(4095, Math.round((sum[i] / samples) * 4095))];
  return first;
}

function startEncoder(path, draft) {
  const child = spawn("ffmpeg", [
    "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${SIZE.width}x${SIZE.height}`, "-framerate", String(FPS), "-i", "-",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", draft ? "24" : "15", "-preset", draft ? "veryfast" : "slow",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", path,
  ], { stdio: ["pipe", "inherit", "inherit"] });
  const closed = new Promise((ok, fail) => {
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg exited with code ${code}`))));
  });
  closed.catch(() => {}); // reported by write() or finish()
  child.stdin.on("error", () => {});
  return {
    write: (pixels) => Promise.race([new Promise((ok) => child.stdin.write(pixels, (error) => !error && ok())), closed]),
    finish: () => (child.stdin.end(), closed),
    kill: () => child.kill(),
  };
}

/** Render frames [from, to) into a silent file. */
async function renderPart(page, path, [from, to], draft) {
  const encoder = startEncoder(path, draft);
  try {
    // Reading the page and writing the encoder overlap by one frame.
    let writing = Promise.resolve();
    for (let frame = from; frame < to; frame++) {
      const pixels = await shoot(page, frame, draft);
      await writing;
      writing = encoder.write(pixels);
      writing.catch(() => {});
    }
    await writing;
    await encoder.finish();
  } finally {
    encoder.kill();
  }
}

/** Every worker is this script with --span: one browser draws on one core. Short parts keep the workers busy. */
async function renderFilm(work, [from, to], { workers, draft, opening }) {
  const parts = workers * 3;
  const edge = (i) => Math.round(from + ((to - from) * i) / parts);
  const files = Array.from({ length: parts }, (_, i) => join(work, `part-${i}.mp4`));
  const [startedAt, running] = [Date.now(), new Set()];
  let [next, finished] = [0, 0];
  const worker = async () => {
    while (next < parts) {
      const i = next++;
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--span", `${edge(i) / FPS},${edge(i + 1) / FPS}`, "--out", files[i], "--opening", opening, ...(draft ? ["--draft"] : [])], { stdio: ["ignore", "ignore", "inherit"] });
      running.add(child);
      const code = await new Promise((ok, fail) => (child.on("error", fail), child.on("close", ok)));
      running.delete(child);
      if (code !== 0) throw new Error(`rendering part ${i} failed`);
      console.log(`  ${++finished}/${parts} parts, ${((Date.now() - startedAt) / 1000).toFixed(0)} s`);
    }
  };
  try {
    await Promise.all(Array.from({ length: workers }, worker));
  } finally {
    running.forEach((child) => child.kill());
  }
  const list = join(work, "parts.txt");
  writeFileSync(list, files.map((file) => `file '${file}'`).join("\n"));
  return list;
}

/** Check the finished file, not the settings that made it. */
function verify(path, frames) {
  const { streams, format } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", path], { encoding: "utf8" }));
  const [video, audio] = ["video", "audio"].map((kind) => only(streams.filter((stream) => stream.codec_type === kind), `${kind} stream`));
  const bytes = readFileSync(path);
  const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", path, "-map", "0:a", "-f", "f32le", "-"], { maxBuffer: 1 << 28 });
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 4) peak = Math.max(peak, Math.abs(pcm.readFloatLE(i)));
  const { loudness, range, truePeak } = measure(path);
  const times = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time", "-of", "csv=p=0", path], { encoding: "utf8" }).trim().split("\n").map(parseFloat).sort((a, b) => a - b);
  const expected = { size: "1920x1080", rate: "30/1", frames, even: true, video: "h264 yuv420p", audio: "aac 2ch 48000", faststart: true, loud: true, clipped: false };
  const actual = {
    size: `${video.width}x${video.height}`, rate: video.r_frame_rate, frames: Number(video.nb_read_frames), even: times.every((t, i) => Math.abs(t - i / FPS) < 2e-6), video: `${video.codec_name} ${video.pix_fmt}`,
    audio: `${audio.codec_name} ${audio.channels}ch ${audio.sample_rate}`, faststart: bytes.indexOf("moov") < bytes.indexOf("mdat"), loud: Math.abs(loudness - LOUDNESS) <= 0.5, clipped: Math.max(20 * Math.log10(peak), truePeak) >= -1,
  };
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`the film failed its check: ${JSON.stringify({ ...actual, loudness, truePeak })}`);
  return `${Number(format.duration).toFixed(2)} s, ${actual.size}, ${actual.frames} frames at 30 fps, ${actual.video}, ${actual.audio} Hz ${Math.round(audio.bit_rate / 1000)} kb/s, `
    + `${loudness} LUFS, LRA ${range} LU, peak ${(20 * Math.log10(peak)).toFixed(1)} dBFS, true peak ${truePeak} dBTP, faststart, ${(statSync(path).size / 1e6).toFixed(2)} MB`;
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      out: { type: "string", default: join(RUNS, "uilens-launch-promo.mp4") },
      workers: { type: "string", default: "4" },
      draft: { type: "boolean", default: false },
      stills: { type: "string" },
      "stills-dir": { type: "string" },
      sound: { type: "string" },
      span: { type: "string" },
      audio: { type: "boolean", default: false },
      opening: { type: "string", default: OPENING },
    },
  });
  const workers = Number(args.workers);
  if (!Number.isInteger(workers) || workers < 1) throw new Error(`--workers must be a positive integer, got ${args.workers}`);
  if (!OPENINGS[args.opening]) throw new Error(`--opening must be ${Object.keys(OPENINGS).join(" or ")}, got ${args.opening}`);
  if ((args.span || args.opening !== OPENING) && !args.stills && !args.sound && resolve(args.out) === join(RUNS, "uilens-launch-promo.mp4")) throw new Error(`--span and any --opening but ${OPENING} need their own --out`);
  const duration = OPENINGS[args.opening].zero + LENGTH;
  const seconds = args.span ? args.span.split(",").map(Number) : [0, duration];
  const frames = seconds.map((t) => Math.round(t * FPS));
  if (frames.length !== 2 || !(frames[0] >= 0 && frames[0] < frames[1] && frames[1] <= duration * FPS)) throw new Error(`--span must be two times between 0 and ${duration}, got ${args.span}`);
  if (args.stills && !args["stills-dir"]) throw new Error("--stills needs --stills-dir");

  const n = loadNumbers();
  const cue = cueSheet(n, args.opening);
  const kicks = kickList(cue);
  const browser = await chromium.launch();
  const work = mkdtempSync(join(tmpdir(), "uilens-promo-"));
  try {
    const [modal, phone] = [await loadModal(browser, n.threads), await loadAndroid(n.androidThreads)];
    const scenes = { modal: modalScene(n, modal, cue), phone: androidScene(n, phone, cue), race: raceScene(n, cue) };
    const shots = {
      modal: { ...scenes.modal, html: undefined },
      phone: { ...scenes.phone, html: undefined, dumpMs: n.dumpMs, ownMs: n.androidMs },
    };
    if (args.sound) return writeFileSync(args.sound, renderSound(n, shots, cue, kicks, seconds));
    const density = args.draft ? 1 : 2; // render at 4K and scale down, so slow moves stay smooth between pixels
    const html = buildHtml(openScene(n, cue), [scenes.modal.html, scenes.phone.html, scenes.race.html, boardScene(n, cue), flashScene(n, cue), slateScene(n, cue)], cue);
    const payload = {
      cue, kicks, shots, scanEase: SCAN_EASE, density,
      media: { modal: modal.image, modalWidth: modal.size.width, phone: phone.image, boards: await loadBoards(browser, n.own) },
      race: { vlm: n.vlm, own: n.own, sizeMb: n.sizeMb, board: scenes.race.board },
      colors: { canvas: CANVAS, ink: INK, ink2: INK2, amber: AMBER, amberHi: AMBER_HI },
    };
    const first = await openFilm(browser, html, payload, density);
    if (args.stills) {
      mkdirSync(args["stills-dir"], { recursive: true });
      for (const t of args.stills.split(",").map(Number)) {
        const pixels = await shoot(first, Math.round(t * FPS), args.draft);
        await sharp(pixels, { raw: { ...SIZE, channels: 3 } }).png().toFile(join(args["stills-dir"], `still-${t.toFixed(2)}.png`));
      }
    }
    if (args.span && !args.audio && !args.stills) return await renderPart(first, resolve(args.out), frames, args.draft);
    const problems = [];
    const holds = [...cue.open.hits.flatMap((at, i) => [at + 0.15, (cue.open.hits[i + 1] ?? cue.web.cut) - 0.25]), ...HOLDS.map((t) => cue.barZero + t)];
    for (const t of holds) {
      await first.page.evaluate((at) => window.seek(at), t);
      problems.push(...(await first.page.evaluate(inspectLayout, { minFont: MIN_FONT_PX })).map((problem) => `${t} s: ${problem}`));
    }
    if (problems.length) throw new Error(`layout check failed\n  - ${problems.join("\n  - ")}`);
    console.log(`layout ok on ${holds.length} hold frames`);
    if (args.stills) return;

    const [wav, muxed] = [join(work, "sound.wav"), join(work, "film.mp4")];
    const list = await renderFilm(work, frames, { workers, draft: args.draft, opening: args.opening });
    writeFileSync(wav, renderSound(n, shots, cue, kicks, seconds));
    // Joining rounds the length of each part, so put every timestamp back on the frame grid.
    const grid = ["pts", "dts"].map((key) => `${key}=round(${key.toUpperCase()}*TB*${FPS})/${FPS}/TB`).join(":");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-i", wav, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-bsf:v", `setts=${grid}`, "-c:a", "aac", "-b:a", "256k", "-ac", "2", "-map_metadata", "-1", "-movflags", "+faststart", muxed]);
    const report = verify(muxed, frames[1] - frames[0]);
    const out = resolve(args.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(`${out}.partial`, readFileSync(muxed));
    renameSync(`${out}.partial`, out);
    console.log(`${relative(process.cwd(), out)}: ${report}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
