#!/usr/bin/env node
/**
 * Replay two recorded OpticFlow traces side by side, at 1x wall clock, into a 1080p MP4.
 *
 * Every time, click, box, token count and ratio comes from the trace files. The boards are the real
 * demo canvas, rendered at the seed and step the trace had reached. Nothing is sped up or slowed down.
 * Record the traces first with benchmarks/bench-vlm-studio.mjs. Needs ffmpeg on PATH.
 *
 * Run with --help for the options.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openDemo } from "../packages/capture/dist/demo-server.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const USAGE = `Usage: node benchmarks/record-studio-demo.mjs [options]

Options:
  --seed <n>              board to replay (default: 40001)
  --traces-dir <dir>      default: runs/vlm-studio-traces
  --vlm-trace <file>      default: <traces-dir>/anthropic-claude-opus-5-6-seed-<seed>.json
  --uilens-trace <file>   default: <traces-dir>/uilens-seed-<seed>.json
  --out <file>            default: runs/uilens-vs-vlm-side-by-side.mp4
  --fps <n>               default: 30
  --help

Both traces must be completed boards of the same seed.`;

const SIZE = { width: 1920, height: 1080 };
const LEAD_MS = 500;
const PAYOFF_DELAY_MS = 300; // DONE is readable before the payoff covers the uilens pane
const REVEAL_MS = 250;
const PAYOFF_MS = 2200;
const RETICLE_MS = 420;
const LOCK_MS = 260;
const MIN_TIMER_GAP = 36; // px between tokens and timer, so they stay apart in a 360 px embed

// Obsidian Viewfinder theme (DESIGN.md). Chrome uses amber for uilens only; the VLM side stays titanium.
const COLORS = { canvas: "#09090A", ink: "#F4F4F0", amber: "#F59E0B" };

// ------------------------------------------------------------------ traces

function loadTrace(path, kind) {
  if (!existsSync(path)) throw new Error(`No trace at ${path}. Record it with benchmarks/bench-vlm-studio.mjs.`);
  const trace = JSON.parse(readFileSync(path, "utf8"));
  if (trace.kind !== kind) throw new Error(`${path} is not a ${kind} trace`);
  if (!trace.completed) throw new Error(`${path} did not finish its board; replay a completed one`);
  if (trace.steps.filter((step) => step.hit).length !== trace.totalSteps || trace.steps.at(-1).cumTokens !== trace.totalTokens) {
    throw new Error(`${path}: the steps do not add up to the board totals`);
  }
  return trace;
}

const count = (n) => n.toLocaleString("en-US");
const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
const escapeHtml = (text) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

// ------------------------------------------------------------------ boards

/** Screenshot the demo canvas at every step, at 2x so it stays sharp when scaled into the pane. */
async function renderBoards(browser, seed, totalSteps, viewport) {
  const demo = await openDemo("canvas-studio");
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
    await page.goto(demo.url);
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
    const ariaControls = await page.locator("a, button, input, select, textarea, [role], [aria-label], [tabindex]").count();
    const boards = [];
    for (let step = 0; step <= totalSteps; step++) {
      await page.evaluate(([s, n]) => window.__STUDIO_SET_STATE__(s, n), [seed, step]);
      const png = await page.locator("#studio").screenshot({ type: "png" });
      boards.push(`data:image/png;base64,${png.toString("base64")}`);
    }
    await page.close();
    return { boards, ariaControls };
  } finally {
    await demo.close();
  }
}

// ------------------------------------------------------------------ page

/** Six-blade aperture with viewfinder ticks. */
const MARK = `<svg class="logo" viewBox="0 0 34 34" fill="none" stroke="${COLORS.ink}" stroke-width="1.6">
  <circle cx="17" cy="17" r="11.5"/><path d="M17 0V4M17 30V34M0 17H4M30 17H34"/>
  <path stroke-width="1.3" d="M22.4 17L15.8 28.44M19.7 21.68L6.49 21.68M14.3 21.68L7.7 10.24M11.6 17L18.2 5.56M14.3 12.32L27.51 12.32M19.7 12.32L26.3 23.76"/>
  <circle cx="17" cy="17" r="1.7" fill="${COLORS.amber}" stroke="none"/></svg>`;

/**
 * Tone curve for the VLM board, after desaturation: highlights end at 0.92, and the mid-darks are lifted
 * so queued nodes stay visible in a small embed.
 */
const TITANIUM_CURVE = "0 0.1 0.27 0.42 0.52 0.6 0.67 0.74 0.8 0.86 0.92";

const RULER = `<svg class="ruler" width="1777" height="12" stroke="#fff">${Array.from({ length: 149 }, (_, i) => {
  const [length, opacity] = i % 10 === 0 ? [11, 0.34] : i % 5 === 0 ? [7, 0.2] : [4, 0.2];
  return `<path d="M${i * 12 + 0.5} 0V${length}" opacity="${opacity}"/>`;
}).join("")}</svg>`;

function buildHtml({ vlm, uilens, board, ariaControls }) {
  const model = escapeHtml(vlm.model);
  const modelMb = `${(uilens.modelBytes / 1e6).toFixed(2)} MB`;
  const pane = ({ id, title, kind, overlay = "" }) => `
    <section class="pane" id="${id}">
      <header>
        <div class="who"><h2>${title}</h2><p>${kind}</p></div>
        <dl>
          <div><dt>actions</dt><dd class="actions"></dd></div>
          <div><dt>tokens</dt><dd class="tokens"></dd></div>
        </dl>
        <i class="rule"></i>
        <div class="timer"></div>
      </header>
      <div class="board"><canvas width="${board.width}" height="${board.height}"></canvas>${overlay}</div>
      <div class="steps">${"<i></i>".repeat(vlm.totalSteps)}</div>
      <div class="status"><span class="badge">DONE</span><span class="state"></span></div>
    </section>`;
  // Bars show time only. Solid is time that produced finished actions; the dim tail is still waiting on one.
  const lane = (id, name, note = "") => `
    <div class="lane" id="lane-${id}">
      <span class="name">${name}</span>
      <div class="track"><div class="wait"></div><div class="fill"></div><span class="mark"></span>${note}</div>
      <span class="live"></span>
    </div>`;
  const payoff = `
    <div class="payoff">
      <strong>${(vlm.boardTotalMs / uilens.boardTotalMs).toFixed(1)}×</strong>
      <b>faster</b>
      <div><span>${count(uilens.totalTokens)} tokens</span><span>${modelMb} CPU ONNX</span></div>
    </div>`;

  return `<!doctype html><html lang="en"><meta charset="utf-8"><style>
  :root {
    --canvas: ${COLORS.canvas}; --surface: #111113; --line: rgba(255,255,255,.09); --track: #1B1B1D;
    --ink: ${COLORS.ink}; --soft: #A1A1AA; --muted: #787880; --titanium: #52525B;
    --amber: ${COLORS.amber}; --amber-light: #FBBF24;
    --sans: "Helvetica Neue", "Avenir Next", sans-serif;
    --mono: "JetBrainsMono Nerd Font", "JetBrainsMono NF", "SF Mono", monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { width: ${SIZE.width}px; height: ${SIZE.height}px; overflow: hidden; background: var(--canvas); color: var(--ink);
    font-family: var(--sans); -webkit-font-smoothing: antialiased; font-variant-numeric: tabular-nums; padding: 38px 72px 0; white-space: nowrap; }
  h2, dd, .timer, .live, .mark, .badge { font-family: var(--mono); word-spacing: -0.3em; }
  .ruler { position: absolute; left: 72px; top: 14px; }
  .top { display: flex; align-items: center; }
  .brand { display: flex; align-items: center; gap: 16px; margin-right: 32px; padding-right: 32px; border-right: 1px solid rgba(255,255,255,.2);
    font-size: 46px; line-height: 72px; letter-spacing: -2px; }
  h1 em { font-style: normal; color: var(--amber); }
  h1 { font-size: 50px; line-height: 54px; font-weight: 700; letter-spacing: -1.8px; }
  .logo { width: 58px; height: 58px; }
  .sub { margin-top: 2px; font-size: 23px; line-height: 30px; color: var(--soft); }
  .panes { display: flex; justify-content: space-between; margin-top: 14px; }
  .pane { width: ${board.width + 2}px; border: 1px solid var(--line); background: var(--surface); }
  .pane header { height: 94px; padding: 0 24px; display: flex; align-items: center; border-bottom: 1px solid var(--line); }
  h2 { font-size: 28px; line-height: 36px; font-weight: 600; letter-spacing: -0.8px; }
  .who p { font-size: 20px; line-height: 26px; color: var(--soft); }
  dl { margin-left: auto; display: flex; gap: 26px; text-align: right; }
  dt { font-size: 20px; line-height: 24px; color: var(--soft); }
  dd { font-size: 27px; line-height: 42px; font-weight: 500; letter-spacing: -0.5px; }
  .actions { width: 76px; font-size: 40px; font-weight: 700; letter-spacing: -1.5px; } .tokens { width: 84px; }
  .rule { width: 1px; height: 52px; margin: 0 24px; background: rgba(255,255,255,.2); }
  .timer { width: 204px; text-align: right; font-size: 56px; font-weight: 500; letter-spacing: -2px; color: var(--soft); }
  #uilens .timer { color: var(--amber); }
  .board { position: relative; height: ${board.height}px; }
  canvas { display: block; width: ${board.width}px; height: ${board.height}px; }
  #vlm canvas { filter: url(#titanium); }
  .steps { display: flex; gap: 5px; padding: 12px 24px 0; border-top: 1px solid var(--line); }
  .steps i { flex: 1; height: 18px; background: #2A2A2E; }
  .steps .on { background: #8A8A93; }
  #uilens .steps .on { background: var(--amber); }
  .status { height: 46px; display: flex; align-items: center; justify-content: center; gap: 16px;
    font-size: 23px; font-weight: 500; color: var(--soft); }
  .badge { display: none; padding: 2px 14px; font-size: 21px; line-height: 28px; font-weight: 700; background: var(--titanium); color: var(--ink); }
  #uilens .badge { background: var(--amber); color: var(--canvas); }
  .done .badge { display: block; }
  .done .status { color: var(--ink); }
  .race { height: 114px; margin-top: 14px; display: flex; flex-direction: column; justify-content: center; gap: 12px; padding: 0 24px;
    background: var(--surface); border: 1px solid var(--line); }
  .lane { display: flex; align-items: center; gap: 24px; font-size: 24px; line-height: 36px; font-weight: 500; }
  .name { width: 218px; }
  .track { position: relative; flex: 1; height: 36px; background: var(--track); }
  .fill, .wait { position: absolute; left: 0; top: 0; height: 100%; width: 0; }
  .fill { background: #71717A; }
  .wait { background: #36363B; border-right: 3px solid var(--soft); }
  #lane-uilens .fill { background: var(--amber); }
  #lane-uilens .wait { background: rgba(245,158,11,.3); border-color: var(--amber-light); }
  .note { position: absolute; right: 16px; font-size: 20px; font-weight: 400; color: var(--muted); }
  .mark { position: absolute; top: 0; margin-left: 14px; color: var(--amber); font-weight: 600; }
  .live { width: 110px; text-align: right; letter-spacing: -0.5px; }
  .payoff { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
    background: rgba(9,9,10,.90); color: var(--amber); opacity: 0; }
  .payoff strong { font-size: 236px; line-height: 220px; font-weight: 700; letter-spacing: -12px; padding-right: 12px; }
  .payoff b { font-size: 84px; line-height: 92px; font-weight: 700; letter-spacing: -3px; }
  .payoff div { display: flex; margin-top: 38px; border-top: 1px solid rgba(255,255,255,.16); padding-top: 26px; color: var(--ink); }
  .payoff span { padding: 0 34px; font-size: 38px; line-height: 48px; font-weight: 500; letter-spacing: -0.8px; }
  .payoff span + span { border-left: 1px solid rgba(255,255,255,.16); }
  footer { margin-top: 10px; text-align: center; font-size: 20px; line-height: 26px; color: var(--muted); }
</style><body>
  ${RULER}
  <svg width="0" height="0" style="position:absolute"><filter id="titanium" color-interpolation-filters="sRGB">
    <feColorMatrix type="saturate" values="0.06"/>
    <feComponentTransfer>${["R", "G", "B"].map((c) => `<feFunc${c} type="table" tableValues="${TITANIUM_CURVE}"/>`).join("")}</feComponentTransfer>
  </filter></svg>
  <div class="top">
    <div class="brand">${MARK}<b>uilens</b></div>
    <div>
      <h1>${vlm.totalSteps} canvas actions. ${seconds(vlm.boardTotalMs)} vs <em>${seconds(uilens.boardTotalMs)}</em>.</h1>
      <p class="sub">DOM-less &lt;canvas&gt; node editor · ${ariaControls} ARIA controls · 1× real-time replay</p>
    </div>
  </div>
  <div class="panes">
    ${pane({ id: "vlm", title: model, kind: "Frontier VLM over an API" })}
    ${pane({ id: "uilens", title: "uilens", kind: `${modelMb} ONNX on local CPU`, overlay: payoff })}
  </div>
  <div class="race">${lane("vlm", model)}${lane("uilens", "uilens", `<span class="note">elapsed time, same scale</span>`)}</div>
  <footer>Unseen seed ${vlm.seed} · uilens trained on other seeds of this app · VLM zero-shot, network included${vlm.customEndpoint ? " (custom endpoint)" : ""}</footer>
</body></html>`;
}

/** Runs in the page: decode the boards once, then expose setTime(tMs), a pure function of time. */
async function setup({ traces, boards, view, timing, colors }) {
  const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
  const count = (n) => n.toLocaleString("en-US");
  const clamp01 = (value) => Math.min(Math.max(value, 0), 1);
  const vlmMs = traces.vlm.boardTotalMs;
  const images = await Promise.all(
    boards.map(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return image;
    }),
  );
  const panes = Object.entries(traces).map(([id, trace]) => {
    const root = document.getElementById(id);
    const ctx = root.querySelector("canvas").getContext("2d");
    ctx.imageSmoothingQuality = "high";
    return { id, trace, ctx, root, lane: document.getElementById(`lane-${id}`) };
  });

  function strokeCased(ctx, path, color, width) {
    // A carbon casing keeps the lines readable over bright cables and rings.
    for (const [w, style] of [[width + 3, colors.canvas], [width, color]]) {
      ctx.lineWidth = w;
      ctx.strokeStyle = style;
      ctx.stroke(path);
    }
  }

  /** Text with a thin carbon outline, never a filled box, so it cannot cut a cable. `x` is the edge it aligns to. */
  function tag(ctx, text, x, y, color, align = "left") {
    const long = text.length > 18; // the widest role is tightened and nudged right to stay inside the inspector
    ctx.letterSpacing = long ? "-0.8px" : "0px";
    ctx.font = `600 ${long ? 15 : 16}px "JetBrainsMono Nerd Font", "JetBrainsMono NF", "SF Mono", monospace`;
    ctx.wordSpacing = "-5px";
    ctx.textBaseline = "middle";
    const width = ctx.measureText(text).width;
    const left = Math.min(Math.max(align === "right" ? x - width + (long ? 12 : 0) : x, 6), ctx.canvas.width - width - 6);
    ctx.lineJoin = "round";
    ctx.lineWidth = 4;
    ctx.strokeStyle = colors.canvas;
    ctx.strokeText(text, left, y);
    ctx.fillStyle = color;
    ctx.fillText(text, left, y);
  }

  function crosshair(path, x, y, inner, outer) {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      path.moveTo(x + dx * inner, y + dy * inner);
      path.lineTo(x + dx * outer, y + dy * outer);
    }
  }

  /** VLM click: a bone-white ring and crosshair on the clicked point. */
  function drawReticle(ctx, step, scale, age) {
    const progress = age / timing.reticleMs;
    if (progress >= 1) return;
    const [x, y] = [step.clickX * scale, step.clickY * scale];
    const r = 20 + 10 * (1 - clamp01(progress * 3)) ** 2;
    const path = new Path2D();
    crosshair(path, x, y, r - 6, r + 12);
    path.moveTo(x + r, y);
    path.arc(x, y, r, 0, Math.PI * 2);
    ctx.save();
    ctx.globalAlpha = 1 - progress ** 3;
    strokeCased(ctx, path, colors.ink, 2.5);
    if (!step.hit) tag(ctx, "miss", x + r + 18, y, colors.ink);
    ctx.restore();
  }

  /** uilens click: L-corners on the predicted box, a center lock, and the predicted role and score. */
  function drawLock(ctx, step, scale, age, held) {
    const progress = clamp01(age / timing.lockMs);
    const flash = 1 - progress ** 3;
    const alpha = Math.max(flash, held);
    if (alpha <= 0) return;
    const pull = 7 * (1 - clamp01(progress * 4)) ** 2; // corners close in on the box like a focus lock
    const [x1, y1, x2, y2] = step.bbox.map((v, i) => v * scale + (i < 2 ? -pull : pull));
    const arm = Math.min(20, (y2 - y1) * 0.36);
    const corners = new Path2D();
    for (const [x, y, sx, sy] of [[x1, y1, 1, 1], [x2, y1, -1, 1], [x1, y2, 1, -1], [x2, y2, -1, -1]]) {
      corners.moveTo(x + sx * arm, y);
      corners.lineTo(x, y);
      corners.lineTo(x, y + sy * arm);
    }
    const center = new Path2D();
    crosshair(center, step.clickX * scale, step.clickY * scale, 4, 11);
    ctx.save();
    ctx.lineCap = "square";
    ctx.globalAlpha = alpha;
    strokeCased(ctx, corners, colors.amber, 3);
    const label = `${step.role} · ${step.confidence.toFixed(2)}${step.fallback ? " · fallback" : ""}${step.hit ? "" : " · miss"}`;
    // Sits tight on the top-right corner, below any cable that runs between two rows of nodes.
    // A box at the top edge has no room above it, so its label goes to the left.
    if (y1 >= 23) tag(ctx, label, x2 + 1, y1 - 13, colors.amber, "right");
    else tag(ctx, label, x1 - 12, (y1 + y2) / 2, colors.amber, "right");
    ctx.globalAlpha = flash; // the center lock is not held, so it never covers a label for long
    strokeCased(ctx, center, colors.amber, 2);
    ctx.restore();
  }

  window.setTime = (t) => {
    const payoff = clamp01((t - vlmMs - timing.payoffDelayMs) / timing.revealMs);
    for (const { id, trace, ctx, root, lane } of panes) {
      const { steps, totalSteps, boardTotalMs } = trace;
      const past = steps.filter((step) => t >= step.tEndMs);
      const last = past.at(-1);
      const cleared = past.filter((step) => step.hit).length;
      const done = t >= boardTotalMs;
      const elapsed = Math.min(Math.max(t, 0), boardTotalMs);

      ctx.drawImage(images[cleared], 0, 0, ctx.canvas.width, ctx.canvas.height);
      const scale = ctx.canvas.width / view.width;
      // Once uilens is done its locks stay, dimmed, as a record of what it detected. They leave with the payoff.
      const held = done ? 0.6 * clamp01((t - boardTotalMs) / timing.lockMs) * (1 - payoff) : 0;
      for (const step of steps) {
        if (!step.validReply || t < step.tClickMs) continue;
        if (id === "uilens") drawLock(ctx, step, scale, t - step.tClickMs, held);
        else drawReticle(ctx, step, scale, t - step.tClickMs);
      }

      root.classList.toggle("done", done);
      root.querySelector(".timer").textContent = seconds(elapsed);
      root.querySelector(".actions").textContent = `${cleared}/${totalSteps}`;
      root.querySelector(".tokens").textContent = count(last?.cumTokens ?? 0);
      root.querySelectorAll(".steps i").forEach((el, i) => el.classList.toggle("on", i < cleared));
      const wrong = `${trace.wrongClicks} wrong ${trace.wrongClicks === 1 ? "click" : "clicks"}`;
      const active = steps[past.length];
      root.querySelector(".state").textContent = done
        ? wrong
        : t < 0
          ? "Ready"
          : `${id === "vlm" ? "Waiting for VLM API" : "Local inference"} · ${active.target}`;

      // Both lanes share one time axis, 0 to the VLM's finish.
      const share = `${(elapsed / vlmMs) * 100}%`;
      lane.querySelector(".wait").style.width = share;
      lane.querySelector(".fill").style.width = `${((last?.tEndMs ?? 0) / vlmMs) * 100}%`;
      lane.querySelector(".live").textContent = done ? "DONE" : `${totalSteps - cleared} to go`;
      if (id === "uilens") {
        const lead = ((Math.min(t, vlmMs) - boardTotalMs) / 1000).toFixed(2);
        lane.querySelector(".mark").style.left = share;
        lane.querySelector(".mark").textContent = done ? `finished ${lead} s ${t < vlmMs ? "ago" : "earlier"}` : "";
      }
    }
    document.querySelector(".payoff").style.opacity = payoff;
    document.querySelector("#uilens canvas").style.opacity = 1 - payoff; // nothing ghosts through the scrim
  };
  window.setTime(-1);
}

/** Fail instead of shipping a video with clipped text. */
function findClipped() {
  return [...document.querySelectorAll("h1, .brand b, h2, p, dt, dd, .timer, .status span, .lane > span, .mark, .note, .payoff strong, .payoff b, .payoff span, footer")]
    .filter((el) => {
      if (!el.textContent.trim() || getComputedStyle(el).display === "none") return false;
      const range = document.createRange();
      range.selectNodeContents(el);
      const text = range.getBoundingClientRect();
      const box = (el.closest(".who, .track, .board, .status") ?? el).getBoundingClientRect();
      return text.left < box.left - 1 || text.right > box.right + 1 || text.bottom > innerHeight;
    })
    .map((el) => el.textContent.trim());
}

/** Space between the token count and the timer, in px, for each pane. */
function timerGaps() {
  const box = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect();
  };
  return [...document.querySelectorAll(".pane")].map((pane) => box(pane.querySelector(".timer")).left - box(pane.querySelector(".tokens")).right);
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

async function main() {
  const { values: args } = parseArgs({
    options: {
      seed: { type: "string", default: "40001" },
      "traces-dir": { type: "string", default: join(ROOT, "runs/vlm-studio-traces") },
      "vlm-trace": { type: "string" },
      "uilens-trace": { type: "string" },
      out: { type: "string", default: join(ROOT, "runs/uilens-vs-vlm-side-by-side.mp4") },
      fps: { type: "string", default: "30" },
      help: { type: "boolean", default: false },
    },
  });
  if (args.help) return console.log(USAGE);

  const seed = Number(args.seed);
  const fps = Number(args.fps);
  if (!Number.isInteger(fps) || fps < 1) throw new Error(`--fps must be a positive integer, got ${args.fps}`);
  const tracePath = (flag, player) => resolve(args[flag] ?? join(args["traces-dir"], `${player}-seed-${seed}.json`));
  const vlm = loadTrace(tracePath("vlm-trace", "anthropic-claude-opus-5-6"), "vlm");
  const uilens = loadTrace(tracePath("uilens-trace", "uilens"), "uilens");
  if (vlm.seed !== seed || uilens.seed !== seed) throw new Error(`Both traces must be from seed ${seed}; pass the matching --seed`);
  if (vlm.boardTotalMs <= uilens.boardTotalMs) throw new Error("This layout expects the VLM trace to finish last");
  const view = vlm.viewport;
  const board = { width: 864, height: Math.round((864 * view.height) / view.width) };
  const out = resolve(args.out);
  const partial = `${out}.partial.mp4`;
  mkdirSync(dirname(out), { recursive: true });

  const browser = await chromium.launch();
  let encoder;
  try {
    const { boards, ariaControls } = await renderBoards(browser, seed, vlm.totalSteps, view);
    const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1 });
    await page.setContent(buildHtml({ vlm, uilens, board, ariaControls }));
    await page.evaluate(setup, {
      traces: { vlm, uilens },
      boards,
      view,
      timing: { reticleMs: RETICLE_MS, lockMs: LOCK_MS, payoffDelayMs: PAYOFF_DELAY_MS, revealMs: REVEAL_MS },
      colors: COLORS,
    });
    const payoffAt = vlm.boardTotalMs + PAYOFF_DELAY_MS;
    for (const t of [-1, 0, uilens.boardTotalMs, vlm.boardTotalMs - 1, payoffAt + REVEAL_MS]) {
      await page.evaluate((ms) => window.setTime(ms), t);
      const clipped = await page.evaluate(findClipped);
      if (clipped.length) throw new Error(`Clipped text at ${t} ms: ${clipped.join(" | ")}`);
      const gap = Math.min(...(await page.evaluate(timerGaps)));
      if (gap < MIN_TIMER_GAP) throw new Error(`Tokens and timer are ${gap.toFixed(1)} px apart at ${t} ms; need ${MIN_TIMER_GAP}`);
    }

    encoder = startEncoder(partial, fps);
    const startedAt = Date.now();
    const totalFrames = Math.ceil(((LEAD_MS + payoffAt + PAYOFF_MS) / 1000) * fps);
    const stillFrom = Math.max(vlm.boardTotalMs + RETICLE_MS, payoffAt + REVEAL_MS); // nothing moves after this
    let png;
    let still = false;
    for (let frame = 0; frame < totalFrames; frame++) {
      const t = (frame * 1000) / fps - LEAD_MS;
      if (!still) {
        await page.evaluate((ms) => window.setTime(ms), t);
        png = await page.screenshot({ type: "png" });
        still = t >= stillFrom;
      }
      await encoder.write(png);
    }
    await encoder.finish();
    renameSync(partial, out);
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
