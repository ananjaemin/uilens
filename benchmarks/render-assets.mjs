#!/usr/bin/env node
/**
 * Render the launch cards in docs/assets from self-contained HTML. No network, no external fonts.
 * The look is specified in DESIGN.md (Obsidian Viewfinder).
 *
 *   architecture   docs/assets/architecture-hybrid-stack.png
 *   benchmark      docs/assets/benchmark-comparison.png
 *   labeling       docs/assets/labeling-pipeline.png
 *   android        docs/assets/android-lens-demo.png
 *   hero           docs/assets/readme-hero-dark.png and readme-hero-light.png (1200×280 README banners)
 *   social         docs/assets/social-preview.png (1280×640 GitHub social preview)
 *
 * Measured numbers are read from runs/, except CAPTURE below. A missing file or field fails the run.
 * The architecture card also runs runs/webapp-lens on one unseen test frame and draws what it returns.
 * The labeling card draws the stored dataset.jsonl labels of that same frame.
 * The android card runs runs/android-lens on one unseen test frame and draws what it returns.
 *
 * Every card is layout-checked in the page first. Clipped, overlapping or too small text, or text
 * that touches a rule, a screenshot or the loupe, fails the run and leaves the existing PNG untouched.
 *
 * Usage: node benchmarks/render-assets.mjs --card <architecture|benchmark|labeling|android|hero|social> | --all
 *          [--runs-dir runs] [--out-dir docs/assets]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { planWebappFrames } from "../packages/capture/dist/capture-webapp.js";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { UiLensEngine } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const { values: args } = parseArgs({
  options: {
    card: { type: "string" },
    all: { type: "boolean", default: false },
    "runs-dir": { type: "string", default: join(ROOT, "runs") },
    "out-dir": { type: "string", default: join(ROOT, "docs/assets") },
  },
});
const RUNS_DIR = resolve(args["runs-dir"]);
const OUT_DIR = resolve(args["out-dir"]);

const SIZE = { width: 1600, height: 900 };
const SCALE = 2;
const MIN_FONT_PX = 16; // smaller text is lost once a timeline shrinks the card

// ------------------------------------------------------------------ Obsidian Viewfinder (see DESIGN.md)

const AMBER = "#F59E0B"; // uilens output only
const AMBER_HI = "#FBBF24";
const [INK, INK2, QUIET, BASE] = ["#F4F4F0", "#A1A1AA", "#787880", "#52525B"];
const SURFACES = "Web · Canvas · iOS · Android"; // what capture supports, not what was benchmarked
const HAIR = "rgba(255,255,255,.09)";
const MONO = "'JetBrainsMono Nerd Font','JetBrainsMono NF','SF Mono',monospace";
const EDGE = { left: 100, right: 1500, top: 140, bottom: 816 }; // the live area inside the viewfinder

const BASE_CSS = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body, main { width: ${SIZE.width}px; height: ${SIZE.height}px; overflow: hidden; position: relative; }
  body { background: #09090A; color: ${INK}; font-family: 'Helvetica Neue','Avenir Next',sans-serif; font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; }
  svg.art { position: absolute; inset: 0; }
  i { position: absolute; display: block; }
  .t { position: absolute; white-space: nowrap; line-height: 1; }
  .m { font-family: ${MONO}; font-size: 16px; }
  .cap { letter-spacing: .07em; }
  .tag { font-family: ${MONO}; font-size: 18px; letter-spacing: -.01em; }
  .h { font-size: 27px; font-weight: 600; letter-spacing: -.025em; }
  .label { font-size: 20px; font-weight: 500; letter-spacing: -.015em; }
  .huge { font-size: 190px; font-weight: 300; letter-spacing: -.065em; }
  .word { font-size: 60px; font-weight: 700; letter-spacing: -.045em; }
  .num { font-weight: 300; letter-spacing: -.045em; }
  .num span:not(.dash) { letter-spacing: -.01em; margin-left: .3em; font-size: .46em; font-weight: 400; color: ${QUIET}; }
  .val { font-size: 27px; font-weight: 500; letter-spacing: -.03em; }
  .q { color: ${QUIET}; } .s { color: ${INK2}; } .a { color: ${AMBER}; }
  .dash { margin: 0 .07em; }
  .dot { color: ${BASE}; margin: 0 .55em; }
`;

/** Text at a point. With align "right" or "center", x is that edge or the middle. */
const at = (x, y, cls, html, align = "left", css = "") => {
  const half = Math.min(400, SIZE.width - x);
  const place = align === "left" ? `left:${x}px` : align === "right" ? `right:${SIZE.width - x}px` : `left:${x - half}px;width:${half * 2}px;text-align:center`;
  return `<div class="t ${cls}" style="${place};top:${y}px;${css}">${html}</div>`;
};
const block = (x, y, w, h, color) => `<i style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:${color}"></i>`;
const hr = (x, y, w) => block(x, y, w, 1, HAIR);
const vr = (x, y, h) => block(x, y, 1, h, HAIR);
const range = (low, high) => `${low}<span class="dash">–</span>${high}`;
const dots = (parts) => parts.join(`<span class="dot">·</span>`);

const line = (x1, y1, x2, y2, stroke, opacity = 1) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" opacity="${opacity}"/>`;
const leader = (d) => `<path d="${d}" fill="none" stroke="${AMBER}" opacity=".85"/>`;
const node = (x, y, color = AMBER) => `<circle cx="${x}" cy="${y}" r="2.3" fill="${color}"/>`;

/** Four L-corners. "under" draws a dark edge first, for bright screenshots. */
function corners([x1, y1, x2, y2], arm, { w = 1.2, o = 1, stroke = AMBER, under = 0 } = {}) {
  const c = Math.min(arm, (x2 - x1) / 3, (y2 - y1) / 3);
  const d = `M${x1} ${y1 + c}V${y1}H${x1 + c}M${x2 - c} ${y1}H${x2}V${y1 + c}M${x2} ${y2 - c}V${y2}H${x2 - c}M${x1 + c} ${y2}H${x1}V${y2 - c}`;
  return (under ? `<path d="${d}" fill="none" stroke="#09090A" stroke-width="${w + under}" stroke-linecap="square"/>` : "")
    + `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${w}" opacity="${o}"/>`;
}

/** Six-blade iris: each blade edge runs from the inner hexagon out to the rim. */
function iris(cx, cy, R, r) {
  const point = (deg) => [r * Math.cos((deg * Math.PI) / 180), r * Math.sin((deg * Math.PI) / 180)];
  return Array.from({ length: 6 }, (_, i) => {
    const [ax, ay] = point(i * 60);
    const [bx, by] = point(i * 60 + 60);
    const [ux, uy] = [(bx - ax) / r, (by - ay) / r]; // a hexagon's side equals its radius
    const along = ax * ux + ay * uy;
    const t = Math.sqrt(along ** 2 - (r * r - R * R)) - along;
    return `M${cx + ax} ${cy + ay}L${cx + ax + ux * t} ${cy + ay + uy * t}`;
  }).join("");
}

/** The crosshair's outer ends only, for a target whose text must stay readable. */
const edgeTicks = ([x1, y1, x2, y2], r = 9) => {
  const [cx, cy] = [(x1 + x2) / 2, (y1 + y2) / 2];
  return `<path d="M${cx} ${y1 - r}V${y1}M${cx} ${y2}V${y2 + r}M${x1 - r} ${cy}H${x1}M${x2} ${cy}H${x2 + r}" stroke="${AMBER}" stroke-width="1.4"/>`;
};

/** A round magnifier on one detection. k is card pixels per screenshot pixel. The view centers on "aim". */
function loupe({ x, y, r, k, image, size, box, aim = box, filter, edges = false, pad = 3 }) {
  const [x1, y1, x2, y2] = box;
  const [cx, cy] = [(aim[0] + aim[2]) / 2, (aim[1] + aim[3]) / 2];
  const frame = grow([x + (x1 - cx) * k, y + (y1 - cy) * k, x + (x2 - cx) * k, y + (y2 - cy) * k], pad);
  const [lx, ly] = [(v) => x + (v - cx) * k, (v) => y + (v - cy) * k];
  const ticks = Array.from({ length: 120 }, (_, i) => {
    const major = i % 10 === 0;
    const a = (i * 3 * Math.PI) / 180;
    const [from, to] = [r + 8, r + (major ? 19 : 13)];
    return line(x + from * Math.cos(a), y + from * Math.sin(a), x + to * Math.cos(a), y + to * Math.sin(a), "#fff", major ? 0.55 : 0.25);
  }).join("");
  return `<clipPath id="lo"><circle cx="${x}" cy="${y}" r="${r}"/></clipPath>
    <radialGradient id="fall"><stop offset=".74" stop-opacity="0"/><stop offset="1" stop-opacity=".5"/></radialGradient>
    <circle data-keepout cx="${x}" cy="${y}" r="${r + 22}" fill="#09090A"/>
    <g clip-path="url(#lo)"><image href="${image}" x="${lx(0)}" y="${ly(0)}" width="${size.width * k}" height="${size.height * k}" filter="url(#${filter})"/>
    <circle cx="${x}" cy="${y}" r="${r}" fill="url(#fall)"/></g>
    <circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="#fff" stroke-opacity=".4"/>${ticks}
    ${corners(frame, 18, { w: 1.7, under: filter === "print" ? 1.2 : 0 })}${edges ? edgeTicks(frame) : ""}`;
}

/** Slider bar: hairline track, solid run, crisp end tick. */
const slider = (x, y, w, share, own, h = 4) => hr(x, y + h / 2, w)
  + block(x, y, w * share, h, own ? AMBER : BASE) + block(x + w * share - 1.5, y - 5, 1.5, h + 10, own ? AMBER_HI : INK2);

/** The frame every card shares: ruler, mark, title, palette key, rings around the focal point, telemetry. The rings fade out above ringsEnd. */
function viewfinder({ title, focus: [fx, fy], telemetry, art = "", body, blades = 300, ringsEnd = SIZE.height + 80 }) {
  const ruler = Array.from({ length: 141 }, (_, i) => {
    const [major, mid] = [i % 10 === 0, i % 5 === 0];
    return line(EDGE.left + i * 10, 28, EDGE.left + i * 10, 28 + (major ? 11 : mid ? 7 : 4), "#fff", major ? 0.4 : 0.22);
  }).join("");
  const rings = [236, 300, 380, 476, 590, 724].map((r) => `<circle cx="${fx}" cy="${fy}" r="${r}"/>`).join("");
  const mark = `<g transform="translate(100 68)" fill="none" stroke="${INK}"><circle cx="17" cy="17" r="11.5" stroke-width="1.6"/><path d="${iris(17, 17, 11.5, 5.4)}" stroke-width="1.3"/>
    <path d="M17 0V4M17 30V34M0 17H4M30 17H34" stroke-width="1.6"/><circle cx="17" cy="17" r="1.7" fill="${AMBER}" stroke="none"/></g>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><style>${BASE_CSS}</style><body><main>
    <svg class="art" width="${SIZE.width}" height="${SIZE.height}" viewBox="0 0 ${SIZE.width} ${SIZE.height}"><defs>
      <filter id="mono" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values="0"/></filter>
      <filter id="print" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values="0"/><feComponentTransfer>${["R", "G", "B"].map((c) => `<feFunc${c} type="linear" slope="1.08" intercept="-.3"/>`).join("")}</feComponentTransfer></filter>
      <linearGradient id="fade" gradientUnits="userSpaceOnUse" x1="0" y1="${ringsEnd - 80}" x2="0" y2="${ringsEnd}"><stop stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient>
      <mask id="rings" maskUnits="userSpaceOnUse" x="0" y="0" width="${SIZE.width}" height="${SIZE.height}"><rect width="${SIZE.width}" height="${SIZE.height}" fill="url(#fade)"/></mask></defs>
      <g mask="url(#rings)" fill="none" stroke="#fff" stroke-width="1.2" opacity=".05">${rings}<path d="${iris(fx, fy, 724, blades)}"/></g>
      ${corners([28, 28, 1572, 872], 34, { w: 1, o: 0.42, stroke: "#fff" })}${ruler}<path d="M800 45l-4 7h8z" fill="${AMBER}"/>${mark}${art}</svg>
    ${at(146, 71, "", "uilens", "left", "font-size:28px;font-weight:700;letter-spacing:-.05em")}
    ${at(800, 77, "m cap s", title, "center")}
    ${["#09090A", INK, QUIET, AMBER].map((c, i) => `<i style="left:${1400 + i * 26}px;top:74px;width:22px;height:22px;background:${c};${i ? "" : "box-shadow:inset 0 0 0 1px rgba(255,255,255,.22)"}"></i>`).join("")}
    ${body}
    ${at(EDGE.left, 838, "m s", dots(telemetry), "left", "letter-spacing:.03em")}
  </main></body></html>`;
}

// ------------------------------------------------------------------ measured numbers

const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const count = (value) => Math.round(value).toLocaleString("en-US");
const percent = (value) => `${(value * 100).toFixed(1)}%`;

/** Fail loudly on a renamed field, so "undefined" or NaN never reaches a published card. */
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

/** Players of one closed-loop <canvas> benchmark: the uilens run, then the VLM runs from fastest to slowest. */
function loadPlayers(bench, clearedKey) {
  const players = field(bench, "runs").map((run) => ({
    own: run.kind === "uilens",
    model: field(run, "model"),
    effort: run.effort,
    cleared: field(run, `summary.${clearedKey}`).replaceAll(" ", ""),
    wrong: field(run, "summary.wrongClicks"),
    boardMs: field(run, "summary.medianBoardMs"),
    stepMs: field(run, "summary.medianStepMs"),
    boardTokens: field(run, "summary.totalTokens") / field(run, "boards").length,
  }));
  const own = players.find((player) => player.own);
  const vlms = players.filter((player) => !player.own).sort((a, b) => a.boardMs - b.boardMs);
  if (!own || !vlms.length) throw new Error(`${field(bench, "benchmark")} needs both a uilens run and a VLM run`);
  return { own, vlms };
}

function loadMeasurements() {
  const read = (file) => JSON.parse(readFileSync(join(RUNS_DIR, file), "utf8"));
  const studio = read("bench-vlm-studio.json");
  const webLens = read("webapp-lens/eval_test.json");
  const clean = read("bench-vlm-map-booking-clean.json");
  const cleanHigh = read("bench-vlm-map-booking-clean-high.json");
  const cleanBoard = (id, seed = 50001) => only(field(clean, `players.${id}.boards`).filter((b) => b.seed === seed), `${id} seed ${seed}`);
  return {
    a11y: read("bench-a11y-tokens.json"),
    androidBench: read("bench-android.json"),
    ...loadPlayers(read("bench-vlm-canvas.json"), "nodesCleared"),
    studio: { bench: studio, ...loadPlayers(studio, "stepsCleared") },
    wayfareClean: {
      ownMs: cleanBoard("uilens").boardTotalMs,
      opusMs: cleanBoard("anthropic-claude-opus-5-6").boardTotalMs,
      opusTokens: cleanBoard("anthropic-claude-opus-5-6").totalTokens,
    },
    // Median step of each flagship VLM on Wayfare Clean, at low and at high effort. README shows the same range.
    vlmStepMs: [clean, cleanHigh].flatMap((bench) => ["anthropic-claude-opus-5-6", "openai-gpt-6.3-astra"].map((id) => field(field(bench, "players")[id], "summary.medianStepMs"))),
    webLens,
    // Full pipeline time on the 40 test screens, in Node. Never use ort_latency_ms: it is session.run only.
    nodeMs: median(field(read("test-summaries.json"), "e2eTimes")),
    sizeMb: field(webLens, "onnx_size_mb").toFixed(2),
    domMs: field(read("bench-e2e-comparison.json"), "scenarios.A_standardDomClick.playwrightDom.medianMs"),
    trainMinutes: field(read("canvas-lens/metrics.json"), "train_seconds") / 60,
  };
}

// ------------------------------------------------------------------ live lens output

const LIVE = {
  id: "webapp_00179", // PulseBoard settings, light theme, "New task" modal
  crop: { x: 221, y: 52, width: 803, height: 588 }, // the main pane, without the sidebar and top bar
};

/**
 * Run the real lens on a stored test frame. For the picture, the same frame is replayed from the
 * capture plan at a higher pixel density (the loupe needs it), and its labels must equal the stored ones.
 */
async function observeLiveFrame(browser) {
  const dataset = join(ROOT, "data/webapp");
  const records = readFileSync(join(dataset, "dataset.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const at = records.findIndex((record) => record.id === LIVE.id);
  const record = records[at];
  if (record?.split !== "test") throw new Error(`${LIVE.id} is not a test frame`);

  const engine = await UiLensEngine.load(join(RUNS_DIR, "webapp-lens"), { threads: 4 });
  let obs;
  try {
    obs = await engine.observe(readFileSync(join(dataset, record.image)));
  } finally {
    await engine.close();
  }
  if (!obs.activeScreenStates.includes("modal_dimmed") || !obs.elements.length || !obs.suppressedOccluded) throw new Error(`${LIVE.id}: the lens no longer reports a modal with hidden controls`);
  const { x, y, width, height } = LIVE.crop;
  if (!obs.elements.every(({ bbox: [x1, y1, x2, y2] }) => x1 >= x && y1 >= y && x2 <= x + width && y2 <= y + height)) throw new Error(`${LIVE.id}: a detection falls outside the crop`);

  const { query, viewport } = planWebappFrames(records.length, 0)[at];
  const demo = await openDemo("webapp-target");
  const page = await browser.newPage({ viewport, deviceScaleFactor: 6 });
  try {
    await page.goto(`${demo.url}/?${new URLSearchParams(query)}`);
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
    const truth = await page.evaluate(() => window.__UILENS_DOM_GT__());
    if (!isDeepStrictEqual(truth, { screen_states: record.screen_states, elements: record.elements })) throw new Error(`${LIVE.id}: the replayed frame does not match the dataset`);
    const png = await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
    const modal = await page.evaluate(() => {
      const { x, y, width, height } = document.querySelector("[data-uilens-dialog]").getBoundingClientRect();
      return { x, y, width, height };
    });
    return { obs, record, modal, image: `data:image/png;base64,${png.toString("base64")}` };
  } finally {
    await page.close();
    await demo.close();
  }
}

/** Maps screenshot pixels onto the card and draws the calibrated screenshot, optionally cropped. */
function plate({ x, y, w, image, size, crop = { x: 0, y: 0, ...size }, filter, radius = 6 }) {
  const k = w / crop.width;
  const h = crop.height * k;
  const X = (v) => x + (v - crop.x) * k;
  const Y = (v) => y + (v - crop.y) * k;
  return {
    k, h, X, Y, box: ([x1, y1, x2, y2]) => [X(x1), Y(y1), X(x2), Y(y2)],
    svg: `<clipPath id="plate"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}"/></clipPath>
      <g clip-path="url(#plate)"><image href="${image}" x="${X(0)}" y="${Y(0)}" width="${size.width * k}" height="${size.height * k}" filter="url(#${filter})"/></g>
      <rect data-keepout x="${x - 0.5}" y="${y - 0.5}" width="${w + 1}" height="${h + 1}" rx="${radius + 0.5}" fill="none" stroke="#fff" stroke-opacity=".22"/>`,
  };
}
const grow = ([x1, y1, x2, y2], by) => [x1 - by, y1 - by, x2 + by, y2 + by];
/** Screenshot reticles. A box within 10 px of a neighbour is drawn "inset" px inside its edge, so brackets never meet. */
function reticles(boxes, arm, inset = 3) {
  const near = (a, b) => a !== b && a[0] < b[2] + 10 && b[0] < a[2] + 10 && a[1] < b[3] + 10 && b[1] < a[3] + 10;
  return boxes.map((box) => {
    const crowded = boxes.some((other) => near(box, other));
    return corners(grow(box, crowded ? -inset : 1), crowded ? Math.min(arm, inset * 2.5) : arm, { w: 1.7, under: 1.2 });
  }).join("");
}
const only = (items, what) => {
  if (items.length !== 1) throw new Error(`expected exactly one ${what}, got ${items.length}`);
  return items[0];
};

// ------------------------------------------------------------------ architecture card

function architectureCard(m) {
  const { obs, image, record } = m.live;
  const modalTokens = count(field(m.a11y, "summary.modalScreens.uilens.tokens.median"));
  const smaller = field(m.a11y, "summary.modalScreens.ariaAiModeToUilensMedianTokenRatio").toFixed(1);
  const leaked = `${field(m.a11y, "behindModal.uilensReportedAsInteractive")}/${field(m.a11y, "behindModal.controls")}`;
  const steps = m.vlmStepMs.map((ms) => ms / 1000);

  // Left: four layers on open hairlines. The lens gets the height, the surface and the accent.
  const [x, w] = [EDGE.left, 640];
  const heights = [142, 250, 142, 142];
  const tops = heights.map((_, i) => EDGE.top + heights.slice(0, i).reduce((a, b) => a + b, 0));
  const layer = (i, title, notes, value, unit, under = "") => {
    const y = tops[i] + (heights[i] - 90) / 2;
    return at(x + 24, y + 3, "m q", `0${i + 1}`, "left", "font-size:20px;font-weight:700") + at(x + 74, y, "h", title)
      + notes.map((note, n) => at(x + 74, y + 42 + n * 27, "m s", note)).join("")
      + at(x + w - 20, y - 6, "num", `${value}<span>${unit}</span>`, "right", "font-size:48px")
      + (under ? at(x + w - 20, y + 58, "m q", under, "right") : "");
  };
  const y2 = tops[1];
  const stack = block(x, y2, w, heights[1], "#111113") + block(x, y2, 4, heights[1], AMBER)
    + [0, 1, 2, 3].map((i) => hr(x, tops[i], w)).join("") + hr(x, EDGE.bottom, w)
    + layer(0, "DOM / A11y Fast Path", [dots(["Playwright", "Maestro", "agent-device"])], `~${count(m.domMs)}`, "ms", "0 tok")
    + at(x + 24, y2 + 37, "m a", "02", "left", "font-size:20px;font-weight:700")
    + at(x + 74, y2 + 30, "h", "uilens Product Lens", "left", "font-size:34px;font-weight:700")
    + at(x + 74, y2 + 96, "m", SURFACES) + at(x + 74, y2 + 123, "m", "Modals, toasts, spinners")
    + at(x + 74, y2 + 150, "m", "adb / simctl · MCP + SDK") + at(x + 74, y2 + 200, "m a", `${m.sizeMb} MB CPU ONNX`)
    + at(x + w - 20, y2 + 84, "num", `${m.nodeMs.toFixed(1)}<span class="a">ms</span>`, "right", "font-size:104px")
    + at(x + w - 20, y2 + 200, "m q", "median per frame", "right")
    + layer(2, "Frontier LLM / VLM", ["Planning &amp; fallback only", dots(["claude-opus-5-6", "gpt-6.3-astra"])], `~${range(Math.min(...steps).toFixed(1), Math.max(...steps).toFixed(1))}`, "s", "per step")
    + layer(3, "Self-Improving Flywheel", ["Save needsFallback frames", "→ verify labels → warm-start"], `~${count(m.trainMinutes)}`, "min", "retrain");

  // Right: what the lens really returned for the unseen frame.
  const p = plate({ x: 800, y: EDGE.top, w: 700, image, size: record, crop: LIVE.crop, filter: "print" });
  const focal = obs.elements.filter((el) => el.role === "button").sort((a, b) => b.center[0] - a.center[0])[0]; // "Create task"
  const target = p.box(focal.bbox);
  const L = { x: 1383, y: 536, r: 84, k: 1.36 }; // the whole dial stays inside the screenshot
  const start = [target[2], (target[1] + target[3]) / 2];
  const aim = Math.atan2(start[1] - L.y, start[0] - L.x);
  const art = p.svg + reticles(obs.elements.map((el) => p.box(el.bbox)), 9, 2)
    + leader(`M${start[0]} ${start[1]}L${L.x + (L.r + 20) * Math.cos(aim)} ${L.y + (L.r + 20) * Math.sin(aim)}`) + node(...start)
    + loupe({ ...L, image, size: record, box: focal.bbox, filter: "print", edges: true });
  const capY = EDGE.top + p.h + 14;
  const stat = (sx, value, wordX, word, note) => at(sx - 5, 694, "num", value, "left", "font-size:98px") + at(wordX, 750, "h", word, "left", "font-size:32px") + at(sx, 799, "m s", note);
  const proof = at(800, capY, "m s", dots([`${obs.elements.length} live boxes kept`, `${obs.suppressedOccluded} suppressed`]))
    + at(L.x, capY, "m", `button <span class="a">· ${focal.score.toFixed(2)}</span>`, "center")
    + vr(1130, 710, 106)
    + stat(800, modalTokens, 960, "tokens", `<span class="a">${smaller}× smaller</span> vs ARIA AI`)
    + stat(1160, leaked, 1390, "leaked", "behind-modal controls");
  return viewfinder({
    title: "ARCHITECTURE · HYBRID PERCEPTION STACK", focus: [L.x, L.y], art, body: stack + proof,
    telemetry: ["APACHE-2.0", "MOBILENETV4 + FPN + CENTERNET", "UNSEEN TEST FRAME"],
  });
}

// ------------------------------------------------------------------ benchmark card

const HEADLINE = ["claude-opus-5-6", "gpt-6.3-astra"]; // the flagships the headline range compares against

/** "claude-opus-5-6" → "Claude Opus 5.6", "gpt-6.3-astra" → "GPT-6.3 Astra". */
const displayName = (model) => escapeHtml(model
  .replace(/^claude-(\w)(\w*)-(\d+)-(\d+)$/, (_, a, b, major, minor) => `Claude ${a.toUpperCase()}${b} ${major}.${minor}`)
  .replace(/^gpt-([\d.]+)-(\w)(\w*)$/, (_, version, a, b) => `GPT-${version} ${a.toUpperCase()}${b}`));

function benchmarkCard(m) {
  const { a11y, webLens, studio: { bench, own, vlms } } = m;
  if (vlms.some((vlm) => vlm.cleared !== own.cleared || vlm.wrong !== own.wrong)) throw new Error("studio results differ between players, so the shared headline is wrong");
  const slowest = Math.max(...vlms.map((vlm) => vlm.boardMs));
  const times = (vlm, base) => vlm.boardMs / base.boardMs;
  const seconds = (player) => (player.boardMs / 1000).toFixed(2);
  const flagships = HEADLINE.map((model) => only(vlms.filter((vlm) => vlm.model === model), model));
  const headline = flagships.map((vlm) => times(vlm, own)).sort((a, b) => a - b).map((value) => value.toFixed(1));
  const [x, w] = [EDGE.left, EDGE.right - EDGE.left];

  // Top: the headline and the OpticFlow leaderboard on one shared scale.
  const hero = at(x - 7, 116, "huge", `${range(...headline)}<span class="a">×</span>`, "left", "font-size:150px") + at(800, 207, "word", "faster", "left", "font-size:48px")
    + at(985, 116, "huge", count(own.boardTokens), "left", "font-size:150px") + at(1082, 207, "word", "tokens", "left", "font-size:48px")
    + [[`vs ${displayName(flagships[0].model)}`, INK, 144], [`&amp; ${displayName(flagships[1].model)}`, INK, 168],
      ["OpticFlow &lt;canvas&gt;", INK2, 206], [`all ${own.cleared} · ${own.wrong} misses`, INK2, 230]].map(([text, color, y]) => at(EDGE.right, y, "tag", text, "right", `color:${color}`)).join("");
  const players = [...[...vlms].reverse().map((vlm) => ({ ...vlm, name: displayName(vlm.model), ratio: `${times(vlm, own).toFixed(1)}×` })),
    { ...own, name: `uilens <span class="m q" style="margin-left:8px">${m.sizeMb} MB CPU</span>`, ratio: "1×" }];
  const bars = players.map((player, i) => {
    const y = 290 + i * 46;
    const tone = player.own ? "a" : "s";
    return at(x, y + 4, `tag ${player.own ? "" : "s"}`, player.name)
      + at(1130, y + 5, `m ${tone}`, `${count(player.boardTokens)} tok`, "right") + at(1290, y + 5, `m ${tone}`, player.ratio, "right")
      + at(EDGE.right, y - 2, `val ${tone}`, `${seconds(player)} s`, "right") + slider(x, y + 30, w, player.boardMs / slowest, player.own);
  }).join("");
  const trail = m.vlms.map((vlm) => ({ name: displayName(vlm.model).replace("Claude ", ""), ratio: Math.round(times(vlm, m.own)) }));
  const note = at(x, 530, "m q", `NodeTrail &lt;canvas&gt;: <span class="a">${seconds(m.own)} s</span> (${trail[0].ratio}–${trail.at(-1).ratio}× vs ${trail.map(({ name }) => name).join(" / ")})`)
    + at(EDGE.right, 530, "m q", `median of ${field(bench, "board.seeds").length} unseen boards × ${field(bench, "board.stepsPerBoard")} actions`, "right");

  // Bottom: two ledgers that share their hairlines.
  const top = 564;
  const rowY = (i) => 630 + i * 62;
  const row = (i, lx, label, cells) => at(lx, rowY(i) + 21, "label", label)
    + cells.map(([cx, text, mine]) => at(cx, rowY(i) + (mine ? 11 : 17), `num ${mine ? "a" : "s"}`, text, "right", `font-size:${mine ? 42 : 29}px;${mine ? "font-weight:400" : ""}`)).join("");
  const chip = (text) => ` <span class="m a" style="margin-left:10px">${text}</span>`;
  const aside = (i, rx, text) => at(rx, rowY(i) + 24, "m q", text, "right");
  const tokens = (tool) => count(field(a11y, `summary.modalScreens.${tool}.tokens.median`));
  const [controls, nodes] = [field(a11y, "behindModal.controls"), field(a11y, "canvasNodes.total")];
  const [dumpMs, ownMs] = ["uiautomator.dumpMs", "uilens.screencapPlusObserveMs"].map((path) => field(m.androidBench, `live.summary.${path}.median`));
  const [leaks, hidden] = [field(webLens, "behind_modal_fp"), field(webLens, "behind_modal_gt")];
  const [L, R] = [[570, 770], [1290, EDGE.right]];
  const ledger = [top, ...[0, 1, 2].map(rowY), EDGE.bottom].map((y) => hr(x, y, w)).join("") + vr(800, top, EDGE.bottom - top)
    + at(x, top + 23, "label", "Web Modal &amp; Context", "left", "font-weight:700") + at(L[0], top + 26, "m q", "Playwright MCP ARIA AI", "right") + at(L[1], top + 26, "m a", "uilens", "right")
    + row(0, x, `Modal tokens${chip(`${field(a11y, "summary.modalScreens.ariaAiModeToUilensMedianTokenRatio").toFixed(1)}×`)}`, [[L[0], tokens("ariaAiMode")], [L[1], tokens("uilens"), true]])
    + row(1, x, "Hidden controls leaked", [[L[0], `${field(a11y, "behindModal.ariaAiModeControlsListed")}/${controls}`], [L[1], `${field(a11y, "behindModal.uilensReportedAsInteractive")}/${controls}`, true]])
    + row(2, x, "&lt;canvas&gt; nodes found", [[L[0], `${field(a11y, "canvasNodes.ariaFound")}/${nodes}`], [L[1], `${field(a11y, "canvasNodes.uilensFound")}/${nodes}`, true]])
    + at(830, top + 23, "label", "Native Android &amp; Web Lens", "left", "font-weight:700") + at(R[1], top + 26, "m a", "uilens", "right")
    // Only the first row has a baseline, so its name sits in the row and not in a column head.
    + row(0, 830, `Android latency${chip(`${(dumpMs / ownMs).toFixed(1)}×`)}`, [[R[0], `${count(dumpMs)}<span style="font-size:16px">ms</span>`], [R[1], `${count(ownMs)}<span>ms</span>`, true]]) + aside(0, 1185, "uiautomator")
    + row(1, 830, "Web lens F1 / CPU", [[R[0], percent(field(webLens, "control_f1")), true], [R[1], `${m.nodeMs.toFixed(1)}<span>ms</span>`, true]])
    + row(2, 830, "Behind-modal FP", [[R[1], `${leaks}/${hidden}`, true]]) + aside(2, R[0], `${percent(leaks / hidden)} · ${field(webLens, "images")} unseen screens`);
  const efforts = [...new Set(vlms.map((vlm) => escapeHtml(vlm.effort).toUpperCase()))].join("/");
  const cpuLabel = field(bench, "environment.cpu").replace(/^Apple M\d.*$/i, "Apple Silicon");
  return viewfinder({
    title: "BENCHMARKS · CROSS-SURFACE SPEED &amp; EFFICIENCY", focus: [1000, 196], ringsEnd: top - 8,
    body: hero + bars + note + ledger + at(EDGE.right, 838, "m", dots(["uilens trained on other seeds", "VLMs zero-shot"]), "right"),
    telemetry: [escapeHtml(cpuLabel).toUpperCase(), `${field(a11y, "environment.threads")}T CPU`, escapeHtml(field(a11y, "tokenizer")).toUpperCase(), `VLM EFFORT ${efforts} + NETWORK`, "NO OCR"],
  });
}

// ------------------------------------------------------------------ labeling card

// Wall time of `uilens-capture webapp --count 400` on an Apple Silicon Mac, two runs: 20.3 s and 20.4 s.
const CAPTURE = { frames: 400, seconds: 20 };
const BEHIND = "occluded_behind_modal";

function labelingCard(m) {
  const { record, modal, image } = m.live;
  const behind = record.elements.filter((el) => el.states.includes(BEHIND));
  const front = record.elements.filter((el) => !el.states.includes(BEHIND));

  const [x, w] = [EDGE.left, 560];
  const hero = at(x - 8, 187, "huge", CAPTURE.frames) + at(x - 2, 140, "word", "Zero manual boxes.", "left", "font-size:56px")
    + at(x + 304, 253, "word", "frames", "left", "font-size:52px") + at(x + 304, 306, "word", `in ~${CAPTURE.seconds} s`, "left", "font-size:52px");
  const stage = (i, title, command, note) => {
    const y = 393 + i * 141;
    return hr(x, y, w) + at(x, y + 28, "m q", `0${i + 1}`, "left", "font-size:20px;font-weight:700") + at(x + 50, y + 24, "h", title)
      + at(x + 50, y + 64, "tag a", command) + at(x + 50, y + 98, "m s", note);
  };
  const stages = stage(0, "Web App / Storybook", "uilens-capture generic", dots(["DOM + Shadow DOM + ARIA", "25-point hit-test"]))
    + stage(1, "&lt;canvas&gt;, iOS &amp; Android", "uilens-capture ios | android", dots(["adb / simctl", "&lt;canvas&gt;: one dev-only hook"]))
    + stage(2, "Rare States &amp; Flywheel", "--rare-aug --resume", dots(["Synthetic modals, toasts, spinners", "warm-start"])) + hr(x, EDGE.bottom, w);

  // Every box below is a stored dataset.jsonl label, not a model prediction.
  const p = plate({ x: 746, y: EDGE.top, w: 754, image, size: record, filter: "print" });
  const [mx1, my1, mx2, my2] = p.box([modal.x, modal.y, modal.x + modal.width, modal.y + modal.height]);
  const [mask, toast] = [`M746 ${EDGE.top}h754v${p.h}h-754ZM${mx1} ${my1}H${mx2}V${my2}H${mx1}Z`, p.box(only(behind.filter((el) => el.role === "toast"), "toast").bbox)];
  // Dashed boxes sit 3 px inside their label, so neighbours never share an edge. A label that hugs its
  // text gets no inset (links: 3 px outside), one cut off by the frame stays open there, and the toast covers what is under it.
  const dashed = behind.map((el) => {
    const box = p.box(el.bbox);
    const [x1, y1, x2, y2] = grow(box, el.role === "link" ? 3 : box[3] - box[1] < 18 ? 0 : -3);
    const under = el.role === "card" || el.role === "checkbox_toggle";
    return `<rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${(el.bbox[3] >= record.height ? y2 + 20 : y2) - y1}" clip-path="url(#${under ? "undertoast" : "behind"})"/>`;
  }).join("");
  const toggle = only(front.filter((el) => el.role === "checkbox_toggle"), "foreground checkbox_toggle");
  const t = p.box(toggle.bbox);
  const L = { x: 806, y: 540, r: 84, k: 5.5 }; // close enough that the checkbox label stays out of view
  const bottom = EDGE.top + p.h;
  const start = [t[0] - 3, t[3] + 3];
  const rim = Math.atan2(start[1] - L.y, start[0] - L.x);
  const keyY = bottom + 20;
  const art = `${p.svg}<clipPath id="behind"><path clip-rule="evenodd" d="${mask}"/></clipPath>
    <clipPath id="undertoast"><path clip-rule="evenodd" d="${mask}M${toast[0]} ${toast[1]}H${toast[2]}V${toast[3]}H${toast[0]}Z"/></clipPath>
    <g fill="none" stroke="#C4C4CC" stroke-opacity=".38" stroke-dasharray="4 3">${dashed}</g>${reticles(front.map((el) => p.box(el.bbox)), 8)}
    ${leader(`M${start[0]} ${start[1]}L${L.x + (L.r + 20) * Math.cos(rim)} ${L.y + (L.r + 20) * Math.sin(rim)}`)}
    ${corners([1052, keyY, 1074, keyY + 16], 6, { w: 1.7 })}<rect x="1234.5" y="${keyY + 0.5}" width="22" height="15" fill="none" stroke="${INK2}" stroke-dasharray="4 3"/>
    ${loupe({ ...L, image, size: record, box: toggle.bbox, filter: "print" })}`;

  const json = (value) => (Array.isArray(value) ? `[${value.map(json).join(",")}]` : typeof value === "number" ? value
    : `<span style="color:${value === BEHIND || value === "disabled" ? INK2 : INK}">"${escapeHtml(value)}"</span>`);
  const pair = (el, key, own) => `<span class="${own ? "a" : "q"}">"${key}"</span>:${json(field(el, key))}`;
  const dimmed = only(behind.filter((el) => el.text === "Harbor"), "Harbor menu item");
  const snippet = [[toggle, true], [dimmed, false]].flatMap(([el, own]) => [`{${pair(el, "bbox", own)},${pair(el, "role", own)},`, ` ${pair(el, "states", own)},${pair(el, "text", own)}}`]);
  const body = hero + stages + at(1084, keyY, "m", `<span class="a">${front.length}</span> clickable`) + at(1206, keyY, "m", "·", "left", `color:${BASE}`)
    + at(EDGE.right, keyY, "m s", `${behind.length} ${BEHIND}`, "right")
    + at(746, bottom + 62, "m", `checkbox_toggle <span class="a">[active]</span>`)
    + at(EDGE.right, bottom + 62, "m q", "dataset.jsonl", "right") + hr(746, 703, 754)
    + snippet.map((text, i) => at(746, 716 + i * 26, "m q", text, "left", "white-space:pre")).join("");
  return viewfinder({
    title: "COMPILE-TIME AUTO-LABELING · UI TO DATASET", focus: [L.x, L.y], blades: 286, art, body,
    telemetry: [`${CAPTURE.frames} FRAMES IN ~${CAPTURE.seconds} S`, `${m.sizeMb} MB ONNX IN ~${m.trainMinutes.toFixed(1)} MIN (MPS)`, SURFACES],
  });
}

// ------------------------------------------------------------------ android card

const ANDROID_FRAME = "android_00045"; // dark Settings > Storage

const iou = (a, b) => {
  const area = ([x1, y1, x2, y2]) => Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const both = area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
  return both / (area(a) + area(b) - both);
};

/** Run the real android lens on the stored test frame. A box that matches no label fails the run. */
async function loadAndroid() {
  const read = (file) => JSON.parse(readFileSync(join(RUNS_DIR, file), "utf8"));
  const dataset = join(ROOT, "data/android");
  const record = readFileSync(join(dataset, "dataset.jsonl"), "utf8").trim().split("\n").map((row) => JSON.parse(row)).find(({ id }) => id === ANDROID_FRAME);
  if (record?.split !== "test") throw new Error(`${ANDROID_FRAME} is not a test frame`);
  const bench = read("bench-android.json");
  const png = readFileSync(join(dataset, record.image));
  const engine = await UiLensEngine.load(join(RUNS_DIR, "android-lens"), { threads: field(bench, "environment.threads") });
  let elements;
  try {
    ({ elements } = await engine.observe(png));
  } finally {
    await engine.close();
  }
  const threshold = field(bench, "offline.accuracy.iouThreshold");
  const stray = elements.filter((el) => !record.elements.some((truth) => iou(el.bbox, truth.bbox) >= threshold));
  if (stray.length) throw new Error(`${ANDROID_FRAME}: the lens drew ${stray.length} boxes that match no label`);
  return { bench, record, elements, image: `data:image/png;base64,${png.toString("base64")}`, metrics: read("android-lens/metrics.json"), manifest: read("android-lens/lens.json") };
}

function androidCard({ android: { bench, record, elements, image, metrics, manifest } }) {
  const live = (path) => field(bench, `live.summary.${path}`);
  const vlm = field(bench, "grounding.vlmRuns")[0];
  const accuracy = (key) => percent(field(bench, `offline.accuracy.${key}`));
  const hits = (value) => value.replaceAll(" ", "");
  const vlmName = field(vlm, "model").replace(/^claude-(\w)(\w*)-(\d+)-(\d+)$/, (_, a, b, major, minor) => `Claude ${a.toUpperCase()}${b} ${major}.${minor}`);
  const { width, height } = field(bench, "live.device.resolution");
  const { maxSide, inputStride } = manifest;
  const side = (value) => Math.ceil(Math.round((value * maxSide) / Math.max(width, height)) / inputStride) * inputStride;
  const ownMs = live("uilens.screencapPlusObserveMs.median");
  const dumpMs = live("uiautomator.dumpMs.median");
  const vlmMs = field(vlm, "summary.apiMs.median");
  const ownTokens = live("uilens.tokens.median");
  const rawTokens = live("uiautomator.rawXmlTokens.median");

  // Left: the live detections, with the loupe on the toggle.
  const by = (role) => elements.filter((el) => el.role === role);
  const icon = only(by("icon_button"), "icon_button");
  const toggle = only(by("checkbox_toggle"), "checkbox_toggle");
  const rows = by("menu_item").sort((a, b) => a.center[1] - b.center[1]);
  if (rows.length + 2 !== elements.length) throw new Error("the android card has no callout for one of the detected roles");
  const [px, pw] = [104, (676 * record.width) / record.height];
  const p = plate({ x: px, y: EDGE.top, w: pw, image, size: record, filter: "mono", radius: 20 });
  const L = { x: 712, y: 340, r: 138, k: 1.25 }; // close enough to leave out the storage bar and the divider
  const mid = (el) => p.Y((el.bbox[1] + el.bbox[3]) / 2);
  const [ib, tb] = [p.box(icon.bbox), p.box(toggle.bbox)];
  // Row reticles sit 4 px inside their box. Where two detections overlap they meet halfway, and the
  // row that holds the toggle ends left of it. This only trims the drawing; the scores are untouched.
  const rowBoxes = rows.map((el) => p.box(el.bbox));
  const rowMarks = rowBoxes.map(([x1, y1, x2, y2], i) => {
    const top = i ? Math.max(y1, (y1 + rowBoxes[i - 1][3]) / 2) : y1;
    const end = i < rows.length - 1 ? Math.min(y2, (y2 + rowBoxes[i + 1][1]) / 2) : y2;
    const holdsToggle = y1 < (tb[1] + tb[3]) / 2 && y2 > (tb[1] + tb[3]) / 2;
    return corners([Math.max(x1, px) + 4, top + 4, holdsToggle ? tb[0] - 17 : Math.min(x2, px + pw) - 4, end - 4], 7, { o: 0.78 });
  }).join("");
  const [labelX, spine, iy, my] = [452, px + pw + 14, mid(icon), (mid(rows[0]) + mid(rows.at(-1))) / 2];
  const aim = only(record.elements.filter((el) => el.role === "checkbox_toggle"), "checkbox_toggle label").bbox;
  const art = p.svg + rowMarks + corners([Math.max(ib[0], px) + 1, ...ib.slice(1)], 8) + corners(grow(tb, 1), 7)
    + leader(`M${ib[2] + 5} ${iy}H${labelX - 12}`) + node(ib[2] + 5, iy)
    + leader(`M${tb[2] + 1} ${tb[1] - 1}L${tb[2] + tb[1] - L.y} ${L.y}H${L.x - L.r - 22}`)
    + leader(`M${spine} ${mid(rows[0])}V${mid(rows.at(-1))}${rows.map((el) => `M${spine - 6} ${mid(el)}H${spine}`).join("")}M${spine} ${my}H${labelX - 12}`) + node(spine, my)
    + loupe({ ...L, image, size: record, box: toggle.bbox, aim, filter: "mono", pad: -3 });
  const score = (el) => el.score.toFixed(2);
  const scores = rows.map((el) => el.score);
  const callouts = at(labelX, iy - 9, "tag", "icon_button") + at(labelX, iy + 15, "m q", score(icon))
    + at(L.x, L.y + L.r + 36, "tag", "checkbox_toggle", "center") + at(L.x, L.y + L.r + 60, "m q", score(toggle), "center")
    + at(labelX, my - 9, "tag", `menu_item <span class="a">· ${rows.length}×</span>`) + at(labelX, my + 15, "m q", `${Math.min(...scores).toFixed(2)}–${Math.max(...scores).toFixed(2)}`);

  // Right: headline, three sliders, three proofs.
  const [x, w] = [912, EDGE.right - 912];
  const slowest = Math.max(dumpMs, vlmMs);
  const bar = (i, name, note, ms, own = false) => {
    const y = 368 + i * 66;
    return at(x, y + 5, `m ${own ? "" : "s"}`, `${name}<span class="q" style="margin-left:14px">${note}</span>`) + at(EDGE.right, y - 3, `val ${own ? "a" : "s"}`, `${count(ms)} ms`, "right") + slider(x, y + 34, w, ms / slowest, own);
  };
  const proof = (i, name, value, unit, first, second) => {
    const y = 570 + i * 82;
    return hr(x, y, w) + at(x, y + 31, "label", name) + at(x + 172, y + 19, "num", `${value}<span>${unit}</span>`, "left", "font-size:46px")
      + at(x + 344, y + 21, "m", first) + at(x + 344, y + 46, "m q", second);
  };
  const ownBoxes = hits(field(bench, "grounding.uilens.summary.targetBoxesFound"));
  const body = callouts + at(x - 12, 108, "huge", `${(dumpMs / ownMs).toFixed(1)}<span class="a">×</span>`) + at(x + 426, 225, "word", "faster")
    + at(x, 298, "h", "vs adb uiautomator dump", "left", "font-size:42px")
    + bar(0, "adb uiautomator dump", "", dumpMs) + bar(1, vlmName, "API only, test", vlmMs)
    + bar(2, "adb screencap + uilens", `${count(live("uilens.screencapMs.median"))} + ${count(live("uilens.observeMs.median"))} ms`, ownMs, true)
    + proof(0, "Tokens (o200k)", count(ownTokens), "tok", `<span class="a">${(rawTokens / ownTokens).toFixed(1)}×</span> vs raw XML ${count(rawTokens)}`, `with labels: ${count(live("uiautomator.controlListTokens.median"))}`)
    + proof(1, `Unseen test (${field(bench, "offline.accuracy.images")})`, accuracy("controlF1"), "F1", `${accuracy("precision")} precision`, `${accuracy("roleAccuracy")} role acc · ${(field(metrics, "train_seconds") / 60).toFixed(1)} min`)
    + proof(2, `Grounding (${ownBoxes.split("/")[1]})`, ownBoxes, "boxes", `${field(bench, "grounding.uilens.summary.observeMs.median").toFixed(1)} ms · 0 VLM tok`, `VLM: ${hits(field(vlm, "summary.hits"))} by text`)
    + hr(x, EDGE.bottom, w);
  if (field(bench, "tokenizer") !== "o200k_base") throw new Error("the token row names the wrong tokenizer");
  return viewfinder({
    title: "NATIVE ANDROID · ADB-ONLY PERCEPTION", focus: [L.x, L.y], art, body,
    telemetry: [`${escapeHtml(field(bench, "live.device.model")).toUpperCase()}`, `${side(width)}×${side(height)} PORTRAIT`, `${field(bench, "environment.threads")}T CPU`, "NO OCR", "LABELS FROM DUMP"],
  });
}

// ------------------------------------------------------------------ README hero banners

const HERO = { width: 1200, height: 280 };
const HERO_THEMES = {
  dark: { paper: "#09090A", ink: INK, soft: INK2, line: "#fff", rule: HAIR, amber: AMBER },
  light: { paper: "#F7F6F2", ink: "#09090A", soft: "#52525B", line: "#09090A", rule: "rgba(9,9,10,.10)", amber: "#D97706" },
};

/** One banner per GitHub color scheme. Same geometry, so switching themes never shifts the page. */
function heroBanner(m, { paper, ink, soft, line: stroke, rule, amber }) {
  const { width: w, height: h } = HERO;
  const cx = w / 2;
  const ticks = Array.from({ length: 113 }, (_, i) => {
    const [x, major, mid] = [40 + i * 10, (i - 56) % 10 === 0, (i - 56) % 5 === 0];
    const size = major ? 11 : mid ? 7 : 4;
    const o = major ? 0.42 : 0.24;
    return line(x, 16, x, 16 + size, stroke, o) + line(x, h - 16, x, h - 16 - size, stroke, o);
  }).join("");
  const rings = [212, 286, 372, 470, 580].map((r) => `<circle cx="${cx}" cy="${h / 2}" r="${r}"/>`).join("");
  const mark = `<g transform="translate(421 62) scale(2.3)" fill="none" stroke="${ink}"><circle cx="17" cy="17" r="11.5" stroke-width="1.5"/><path d="${iris(17, 17, 11.5, 5.4)}" stroke-width="1.15"/>
    <path d="M17 0V4M17 30V34M0 17H4M30 17H34" stroke-width="1.5"/><circle cx="17" cy="17" r="1.8" fill="${amber}" stroke="none"/></g>`;
  const dot = `<span style="color:${amber};margin:0 .7em">·</span>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><style>${BASE_CSS}
    body, main { width: ${w}px; height: ${h}px; } body { background: ${paper}; color: ${ink}; }
    .c { left: 0; width: ${w}px; text-align: center; }</style><body><main>
    <svg class="art" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <g fill="none" stroke="${stroke}" stroke-width="1.2" opacity=".08">${rings}<path d="${iris(cx, h / 2, 580, 196)}"/></g>
      ${ticks}<path d="M${cx} 33l-4 7h8zM${cx} ${h - 33}l-4-7h8z" fill="${amber}"/>${mark}</svg>
    <i style="left:40px;top:16px;width:${w - 80}px;height:1px;background:${rule}"></i><i style="left:40px;top:${h - 17}px;width:${w - 80}px;height:1px;background:${rule}"></i>
    <div class="t" style="left:519px;top:46px;font-size:104px;font-weight:700;letter-spacing:-.055em">uilens</div>
    <div class="t c" style="top:167px;font-size:25px;font-weight:500;letter-spacing:-.015em">Compile your app's UI into a ${m.sizeMb} MB CPU-only ONNX lens.</div>
    <div class="t c m" style="top:213px;letter-spacing:.09em;color:${soft}">${["WEB", "CANVAS", "iOS", "ANDROID", `<span style="color:${amber};font-weight:700">0 TOKENS</span>`].join(dot)}</div>
  </main></body></html>`;
}

const SOCIAL = { width: 1280, height: 640 };

/** 1280×640 GitHub Social Preview (2:1 OG card) in the Obsidian Viewfinder language (DESIGN.md). */
function socialPreviewCard(m) {
  const { width: w, height: h } = SOCIAL;
  const { paper, ink, soft, line: stroke, rule, amber } = HERO_THEMES.dark;
  const cx = w / 2;
  const cy = 224;
  const { ownMs, opusMs } = m.wayfareClean;
  const ownS = (ownMs / 1000).toFixed(2);
  const opusS = (opusMs / 1000).toFixed(2);
  const ratio = (opusMs / ownMs).toFixed(1);
  const modalOwn = count(field(m.a11y, "summary.modalScreens.uilens.tokens.median"));
  const modalMcp = count(field(m.a11y, "summary.modalScreens.ariaAiMode.tokens.median"));
  const modalRatio = field(m.a11y, "summary.modalScreens.ariaAiModeToUilensMedianTokenRatio").toFixed(1);
  const ticks = Array.from({ length: 121 }, (_, i) => {
    const [x, major, mid] = [40 + i * 10, (i - 60) % 10 === 0, (i - 60) % 5 === 0];
    const size = major ? 12 : mid ? 7 : 4;
    const o = major ? 0.42 : 0.24;
    return line(x, 28, x, 28 + size, stroke, o) + line(x, h - 28, x, h - 28 - size, stroke, o);
  }).join("");
  const corners = [
    [40, 28, 1, 1], [w - 40, 28, -1, 1], [40, h - 28, 1, -1], [w - 40, h - 28, -1, -1],
  ].map(([x, y, dx, dy]) => `<path d="M${x} ${y + dy * 18}V${y}H${x + dx * 18}"/>`).join("");
  const rings = [210, 300, 405, 520, 650].map((r) => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`).join("");
  const colW = (w - 80) / 3;
  const cols = [
    { val: `${ownS} s`, badge: `${ratio}× faster`, sub: `vs ${opusS} s Claude Opus 5.6`, meta: "Wayfare Clean &lt;canvas&gt; · 0 hints" },
    { val: `${modalOwn}`, badge: `${modalRatio}× smaller`, sub: `vs ${modalMcp} ARIA AI tokens`, meta: "Playwright MCP modals · 0/141 leaked" },
    { val: `${m.sizeMb} MB`, badge: "0 LLM tokens", sub: "CPU-only ONNX · Apache-2.0", meta: SURFACES },
  ];
  const stripTop = 414;
  const strip = cols.map((c, i) => {
    const x = 40 + i * colW + 24;
    const innerW = colW - 48;
    return (i ? vr(40 + i * colW, stripTop, h - 28 - stripTop) : "")
      + `<div class="t" style="left:${x}px;top:${stripTop + 26}px;width:${innerW}px;display:flex;align-items:baseline;justify-content:space-between">`
      + `<span class="num a" style="position:static;font-size:48px;font-weight:700">${c.val}</span>`
      + `<span class="m a" style="position:static;font-size:17px;font-weight:700">${c.badge}</span></div>`
      + `<div class="t tag" style="left:${x}px;top:${stripTop + 98}px;font-size:18px;color:${ink}">${c.sub}</div>`
      + `<div class="t m q" style="left:${x}px;top:${stripTop + 132}px;font-size:16px">${c.meta}</div>`;
  }).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><style>${BASE_CSS}
    body, main { width: ${w}px; height: ${h}px; } body { background: ${paper}; color: ${ink}; }
    .c { left: 0; width: ${w}px; text-align: center; }
    .lockup { left: 0; width: ${w}px; top: 94px; display: flex; align-items: center; justify-content: center; gap: 26px; }</style><body><main>
    <svg class="art" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <g fill="none" stroke="${stroke}" stroke-width="1.2" opacity=".08">${rings}<path d="${iris(cx, cy, 650, 220)}"/></g>
      <g fill="none" stroke="${stroke}" stroke-width="1.5" opacity=".32">${corners}</g>
      ${ticks}<path d="M${cx} 48l-5 8h10zM${cx} ${h - 48}l-5-8h10z" fill="${amber}"/></svg>
    <i style="left:40px;top:28px;width:${w - 80}px;height:1px;background:${rule}"></i>
    <i style="left:40px;top:${stripTop}px;width:${w - 80}px;height:1px;background:${rule}"></i>
    <i style="left:40px;top:${h - 29}px;width:${w - 80}px;height:1px;background:${rule}"></i>
    <div class="t lockup">
      <svg width="108" height="108" viewBox="0 0 34 34" fill="none" stroke="${ink}">
        <circle cx="17" cy="17" r="11.5" stroke-width="1.5"/><path d="${iris(17, 17, 11.5, 5.4)}" stroke-width="1.15"/>
        <path d="M17 0V4M17 30V34M0 17H4M30 17H34" stroke-width="1.5"/><circle cx="17" cy="17" r="1.9" fill="${amber}" stroke="none"/>
      </svg>
      <span style="font-size:138px;font-weight:700;letter-spacing:-.055em;line-height:1">uilens</span>
    </div>
    <div class="t c" style="top:276px;font-size:35px;font-weight:500;letter-spacing:-.015em">Compile your app's UI into a ${m.sizeMb} MB CPU-only ONNX lens.</div>
    <div class="t c m" style="top:340px;font-size:17px;letter-spacing:.09em;color:${soft}">LOCAL PERCEPTION LAYER FOR CODING AGENTS &amp; QA HARNESSES · MCP + SDK</div>
    ${strip}
  </main></body></html>`;
}

// ------------------------------------------------------------------ layout check (runs in the page)

function inspectLayout({ width, height, minFont }) {
  const problems = [];
  const name = (el) => `"${el.textContent.trim().replace(/\s+/g, " ").slice(0, 48)}"`;
  const texts = [];
  const walker = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode;
    const el = text.parentElement;
    if (!text.data.trim() || el.closest("script, style")) continue;
    const range = document.createRange();
    range.selectNodeContents(text);
    const font = parseFloat(getComputedStyle(el).fontSize);
    if (font < minFont) problems.push(`font ${font}px on ${name(el)}`);
    for (const r of range.getClientRects()) {
      if (r.width <= 0.5) continue;
      // Range boxes carry the font's leading. Keep the band the glyphs paint in, around the middle.
      const [mid, half] = [(r.top + r.bottom) / 2, font * 0.42];
      texts.push({ el, host: el.closest(".t"), l: r.left, r: r.right, t: mid - half, b: mid + half });
      if (r.left < 40 || r.right > width - 40 || mid - half < 40 || mid + half > height - 30) problems.push(`text leaves the frame: ${name(el)}`);
      for (const share of [0.02, 0.25, 0.5, 0.75, 0.98]) {
        const top = document.elementFromPoint(r.left + r.width * share, mid);
        if (top && !top.contains(el) && !el.contains(top)) problems.push(`text is covered: ${name(el)}`);
      }
    }
  }
  const hit = (a, b, gap = 0) => a.l < b.r + gap && b.l < a.r + gap && a.t < b.b + gap && b.t < a.b + gap;
  // Separate labels need air between them; spans of one label only must not collide.
  texts.forEach((a, i) => texts.slice(i + 1).forEach((b) => {
    if (hit(a, b, a.host === b.host ? -1 : 4)) problems.push(`text overlap: ${name(a.el)} / ${name(b.el)}`);
  }));

  // Text must also stay clear of rules, bars, screenshots and the loupe.
  const marks = [...document.querySelectorAll("i")].map((el) => el.getBoundingClientRect()).filter((r) => r.width < 30 || r.height < 30);
  for (const r of marks) for (const a of texts) if (hit(a, { l: r.left, r: r.right, t: r.top, b: r.bottom }, 1)) problems.push(`a rule or bar touches text: ${name(a.el)}`);
  const art = [...document.querySelectorAll("[data-keepout]")];
  for (const el of art) {
    const r = el.getBoundingClientRect();
    if (r.left < 40 || r.right > width - 40 || r.top < 40 || r.bottom > height - 40) problems.push("artwork leaves the frame");
    for (const a of texts) {
      const [cx, cy, radius] = [(r.left + r.right) / 2, (r.top + r.bottom) / 2, r.width / 2];
      const near = Math.hypot(cx - Math.max(a.l, Math.min(cx, a.r)), cy - Math.max(a.t, Math.min(cy, a.b)));
      if (el.tagName === "circle" ? near < radius : hit(a, { l: r.left, r: r.right, t: r.top, b: r.bottom })) problems.push(`artwork touches text: ${name(a.el)}`);
    }
  }
  const main = document.querySelector("main");
  if (main.scrollWidth > width || main.scrollHeight > height) problems.push(`page overflows: ${main.scrollWidth}x${main.scrollHeight}`);
  return { problems: [...new Set(problems)], textLines: texts.length, artwork: art.length };
}

// ------------------------------------------------------------------ render

const CARDS = {
  architecture: { file: "architecture-hybrid-stack.png", build: architectureCard },
  benchmark: { file: "benchmark-comparison.png", build: benchmarkCard },
  labeling: { file: "labeling-pipeline.png", build: labelingCard },
  android: { file: "android-lens-demo.png", build: androidCard },
  hero: Object.entries(HERO_THEMES).map(([theme, colors]) => ({ file: `readme-hero-${theme}.png`, size: HERO, build: (m) => heroBanner(m, colors) })),
  social: { file: "social-preview.png", size: SOCIAL, scale: 1, build: socialPreviewCard },
};

async function render(browser, name, { file, build, size = SIZE, scale = SCALE }, measurements) {
  const html = build(measurements);
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: scale });
  try {
    const requests = [];
    await page.route("**/*", (route) => (requests.push(route.request().url()), route.abort()));
    await page.setContent(html);
    await page.evaluate(() => document.fonts.ready);
    const layout = await page.evaluate(inspectLayout, { ...size, minFont: MIN_FONT_PX });
    if (requests.length) layout.problems.push(`external requests: ${requests.join(", ")}`);
    if (layout.problems.length) throw new Error(`${name}: layout check failed\n  - ${layout.problems.join("\n  - ")}`);

    const png = await page.screenshot({ type: "png" });
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    if (width !== size.width * scale || height !== size.height * scale) throw new Error(`${name}: unexpected PNG size ${width}x${height}`);
    const out = join(OUT_DIR, file);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, png);
    console.log(`${name}: ${relative(ROOT, out)} ${width}x${height} px, ${(png.length / 1024).toFixed(0)} KB`);
    console.log(`  layout ok: ${layout.textLines} text lines and ${layout.artwork} artworks, no overlap, clipping or external request`);
  } finally {
    await page.close();
  }
}

const names = args.all ? Object.keys(CARDS) : [args.card];
if (!names.every((name) => name && Object.hasOwn(CARDS, name))) {
  console.error(`Usage: node benchmarks/render-assets.mjs --card <${Object.keys(CARDS).join("|")}> | --all`);
  process.exit(2);
}
const browser = await chromium.launch();
try {
  const measurements = loadMeasurements();
  if (names.some((name) => name === "architecture" || name === "labeling")) measurements.live = await observeLiveFrame(browser);
  if (names.includes("android")) measurements.android = await loadAndroid();
  for (const name of names) for (const card of [CARDS[name]].flat()) await render(browser, name, card, measurements);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
