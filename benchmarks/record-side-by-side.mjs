#!/usr/bin/env node
/**
 * Replay two recorded canvas traces side by side, at 1x wall clock, into a 1080p MP4.
 *
 * Every board image is a screenshot captured during the benchmark run, and every time, click,
 * token count and ratio comes from the trace files. Nothing is simulated, sped up or slowed down.
 * Record the traces first with benchmarks/bench-vlm-canvas.mjs. Needs ffmpeg on PATH.
 *
 * Usage: node benchmarks/record-side-by-side.mjs
 *          [--uilens-trace runs/vlm-traces/uilens-seed30000.json]
 *          [--vlm-trace runs/vlm-traces/anthropic-claude-sonnet-5-6-seed30000.json]
 *          [--out runs/uilens-vs-vlm-side-by-side.mp4] [--fps 30]
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const { values: args } = parseArgs({
  options: {
    "uilens-trace": { type: "string", default: join(ROOT, "runs/vlm-traces/uilens-seed30000.json") },
    "vlm-trace": { type: "string", default: join(ROOT, "runs/vlm-traces/anthropic-claude-sonnet-5-6-seed30000.json") },
    out: { type: "string", default: join(ROOT, "runs/uilens-vs-vlm-side-by-side.mp4") },
    fps: { type: "string", default: "30" },
  },
});
const FPS = Number(args.fps);
if (!Number.isInteger(FPS) || FPS < 1) throw new Error(`--fps must be a positive integer, got ${args.fps}`);
const OUT = resolve(args.out);

const SIZE = { width: 1920, height: 1080 };
const LEAD_MS = 500;
const HOLD_MS = 2500;
const RIPPLE_MS = 150;
const REVEAL_MS = 300; // race bars fade out, payoff card fades in

// ------------------------------------------------------------------ traces

function loadTrace(path) {
  const trace = JSON.parse(readFileSync(resolve(path), "utf8"));
  if (!trace.steps?.length) throw new Error(`${path} has no steps`);
  const images = [];
  const indexByPath = new Map();
  const imageIndex = (framePath) => {
    if (!framePath) throw new Error(`${path} was recorded without frames`);
    if (!indexByPath.has(framePath)) {
      indexByPath.set(framePath, images.length);
      images.push(`data:image/png;base64,${readFileSync(resolve(ROOT, framePath)).toString("base64")}`);
    }
    return indexByPath.get(framePath);
  };
  let cleared = 0;
  const steps = trace.steps.map((step) => ({
    tClickMs: step.tClickMs,
    tEndMs: step.tEndMs,
    clickX: step.clickX,
    clickY: step.clickY,
    cumTokens: step.cumTokens,
    cleared: (cleared += step.hit ? 1 : 0),
    before: imageIndex(step.beforeFramePath),
    after: imageIndex(step.afterFramePath),
  }));
  if (cleared !== trace.nodesCleared || steps.at(-1).cumTokens !== trace.totalTokens)
    throw new Error(`${path}: the steps do not add up to the board totals`);
  return { ...trace, steps, images };
}

const uilens = loadTrace(args["uilens-trace"]);
const vlm = loadTrace(args["vlm-trace"]);
if (uilens.seed !== vlm.seed || uilens.viewport.width !== vlm.viewport.width || uilens.viewport.height !== vlm.viewport.height)
  throw new Error("The two traces must come from the same seed and viewport");
if (vlm.boardTotalMs <= uilens.boardTotalMs) throw new Error("This layout expects the VLM trace to finish last");

const NODES = readNodeCount();
const VIEW = vlm.viewport;

/** The benchmark stops a board once every node is cleared, so a finished board gives the count. */
function readNodeCount() {
  const count = Math.max(uilens.nodesCleared, vlm.nodesCleared);
  for (const trace of [uilens, vlm])
    if (trace.nodesCleared !== count || trace.steps.length !== count + trace.wrongClicks)
      throw new Error(`${trace.player} did not finish its board; record a completed one`);
  return count;
}

// ------------------------------------------------------------------ page

const BOARD = { width: 864, height: Math.round((864 * VIEW.height) / VIEW.width) };
const count = (n) => n.toLocaleString("en-US");
const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
const wrong = uilens.wrongClicks + vlm.wrongClicks === 0 ? "0 wrong" : `${uilens.wrongClicks} vs ${vlm.wrongClicks} wrong`;
const ratio = Math.round(vlm.boardTotalMs / uilens.boardTotalMs);

// Obsidian Viewfinder theme. Amber marks uilens results only; the VLM side stays neutral.
const COLORS = { canvas: "#09090A", ink: "#F4F4F0", amber: "#F59E0B" };

/** Six-blade aperture with viewfinder ticks. */
const MARK = `<svg class="logo" viewBox="0 0 34 34" fill="none" stroke="${COLORS.ink}" stroke-width="1.6">
  <circle cx="17" cy="17" r="11.5"/><path d="M17 0V4M17 30V34M0 17H4M30 17H34"/>
  <path stroke-width="1.3" d="M22.4 17L15.8 28.44M19.7 21.68L6.49 21.68M14.3 21.68L7.7 10.24M11.6 17L18.2 5.56M14.3 12.32L27.51 12.32M19.7 12.32L26.3 23.76"/>
  <circle cx="17" cy="17" r="1.7" fill="${COLORS.amber}" stroke="none"/></svg>`;

const RULER = `<svg class="ruler" width="1777" height="12" stroke="#fff">${Array.from({ length: 149 }, (_, i) => {
  const [length, opacity] = i % 10 === 0 ? [11, 0.34] : i % 5 === 0 ? [7, 0.2] : [4, 0.2];
  return `<path d="M${i * 12 + 0.5} 0V${length}" opacity="${opacity}"/>`;
}).join("")}</svg>`;

const pane = ({ id, title, kind }) => `
  <section class="pane" id="${id}">
    <header>
      <div class="who"><h2 class="mono">${title}</h2><p>${kind}</p></div>
      <dl>
        <div><dt>nodes</dt><dd class="nodes"></dd></div>
        <div><dt>tokens</dt><dd class="tokens"></dd></div>
      </dl>
      <div class="timer"></div>
    </header>
    <canvas width="${BOARD.width}" height="${BOARD.height}"></canvas>
    <div class="status"><span class="state"></span><span class="lead"></span></div>
  </section>`;

const lane = (id, name) => `
  <div class="lane" id="lane-${id}">
    <span class="name">${name}</span>
    <div class="track"><div class="fill"></div><span class="mark"></span></div>
    <span class="live"></span>
  </div>`;

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><style>
  :root {
    --canvas: ${COLORS.canvas}; --surface: #111113; --line: rgba(255,255,255,.09); --track: #1B1B1D;
    --ink: ${COLORS.ink}; --muted: #787880; --titanium: #52525B; --titanium-light: #94A3B8;
    --amber: ${COLORS.amber}; --amber-light: #FBBF24;
    --sans: "Helvetica Neue", "Avenir Next", sans-serif;
    --mono: "JetBrainsMono Nerd Font", "JetBrainsMono NF", "SF Mono", monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { width: ${SIZE.width}px; height: ${SIZE.height}px; overflow: hidden; background: var(--canvas); color: var(--ink);
    font-family: var(--sans); -webkit-font-smoothing: antialiased; font-variant-numeric: tabular-nums; padding: 38px 72px 0; white-space: nowrap; }
  .mono, dd, .timer, .live, .mark, .lead { font-family: var(--mono); word-spacing: -0.3em; }
  .ruler { position: absolute; left: 72px; top: 14px; }
  h1 { display: flex; align-items: center; gap: 16px; font-size: 50px; line-height: 54px; font-weight: 700; letter-spacing: -1.8px; }
  .logo { width: 46px; height: 46px; }
  .sub { margin-top: 2px; font-size: 23px; line-height: 30px; color: var(--muted); }
  .panes { display: flex; justify-content: space-between; margin-top: 14px; }
  .pane { width: ${BOARD.width + 2}px; border: 1px solid var(--line); background: var(--surface); }
  .pane header { height: 94px; padding: 0 24px; display: flex; align-items: center; }
  h2 { font-size: 28px; line-height: 36px; font-weight: 600; letter-spacing: -0.8px; }
  .who p { font-size: 20px; line-height: 26px; color: var(--muted); }
  dl { margin-left: auto; display: flex; gap: 24px; text-align: right; }
  dt { font-size: 20px; line-height: 26px; color: var(--muted); }
  dd { font-size: 27px; line-height: 36px; font-weight: 500; letter-spacing: -0.5px; }
  .nodes { width: 60px; } .tokens { width: 88px; }
  .timer { width: 216px; text-align: right; font-size: 56px; font-weight: 500; letter-spacing: -2px; }
  canvas { display: block; width: ${BOARD.width}px; height: ${BOARD.height}px; }
  .status { height: 50px; display: flex; align-items: center; justify-content: center; gap: 18px; font-size: 23px; font-weight: 500; color: var(--muted); }
  .done .status { color: var(--ink); }
  #vlm.done .state { padding: 3px 18px; border-radius: 2px; background: var(--titanium); }
  .lead { color: var(--amber); font-weight: 600; letter-spacing: -0.5px; }
  .lead:empty { display: none; }
  .bottom { position: relative; height: 140px; margin-top: 14px; }
  .bottom > div { position: absolute; inset: 0; background: var(--surface); border: 1px solid var(--line); }
  .race { display: flex; flex-direction: column; justify-content: center; gap: 16px; padding: 0 24px; }
  .lane { display: flex; align-items: center; gap: 24px; font-size: 24px; line-height: 40px; font-weight: 500; }
  .name { width: 218px; }
  .track { position: relative; flex: 1; height: 40px; background: var(--track); }
  .fill { height: 100%; width: 0; background: var(--titanium); border-right: 3px solid var(--titanium-light); }
  #lane-uilens .fill { background: var(--amber); border-color: var(--amber-light); }
  .mark { position: absolute; top: 0; margin-left: 14px; }
  .live { width: 310px; text-align: right; letter-spacing: -0.5px; }
  .payoff { display: flex; align-items: center; justify-content: space-between; padding: 0 40px; opacity: 0; }
  .payoff strong { font-size: 108px; line-height: 124px; font-weight: 700; letter-spacing: -5px; padding-right: 5px; color: var(--amber); }
  .payoff span { font-size: 32px; line-height: 60px; font-weight: 500; letter-spacing: -0.6px; padding-left: 32px; border-left: 1px solid rgba(255,255,255,.16); }
  footer { margin-top: 10px; text-align: center; font-size: 20px; line-height: 26px; color: var(--muted); }
</style><body>
  ${RULER}
  <h1>${MARK}<span>${NODES} canvas clicks. ${seconds(uilens.boardTotalMs)} vs ${seconds(vlm.boardTotalMs)}.</span></h1>
  <p class="sub">Unseen NodeTrail seed ${vlm.seed} (${VIEW.width}×${VIEW.height}) · 1× real-time wall-clock replay</p>
  <div class="panes">
    ${pane({ id: "vlm", title: vlm.model, kind: "Frontier VLM over an API" })}
    ${pane({ id: "uilens", title: "uilens", kind: "Compiled lens on local CPU" })}
  </div>
  <div class="bottom">
    <div class="race">${lane("vlm", vlm.model)}${lane("uilens", "uilens")}</div>
    <div class="payoff">
      <strong>${ratio}× faster</strong>
      <span>${seconds(uilens.boardTotalMs)} vs ${seconds(vlm.boardTotalMs)}</span>
      <span>${count(uilens.totalTokens)} vs ${count(vlm.totalTokens)} tokens</span>
      <span>both ${NODES}/${NODES}, ${wrong}</span>
    </div>
  </div>
  <footer>uilens trained on other seeds of this app · VLM zero-shot (includes network)</footer>
</body></html>`;

/** Runs in the page: load every captured frame once, then expose setTime(tMs). */
async function setup({ traces, view, nodes, rippleMs, revealMs, colors }) {
  const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
  const count = (n) => n.toLocaleString("en-US");
  const vlmMs = traces.vlm.boardTotalMs;

  const panes = await Promise.all(
    Object.entries(traces).map(async ([id, trace]) => {
      const root = document.getElementById(id);
      const images = await Promise.all(
        trace.images.map(async (src) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          return image;
        }),
      );
      const ctx = root.querySelector("canvas").getContext("2d");
      ctx.imageSmoothingQuality = "high";
      return { id, trace, root, images, ctx, find: (selector) => root.querySelector(selector) };
    }),
  );

  /** Crosshair ticks around the node, inside amber focus brackets for uilens or a bone-white ring for the VLM. */
  function drawClick(ctx, x, y, progress, id) {
    const r = 46 - 10 * (1 - (1 - progress) ** 3); // pulls in like a focus lock, never over the node's number
    const path = new Path2D();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      path.moveTo(x + dx * (r - 5), y + dy * (r - 5));
      path.lineTo(x + dx * (r + 11), y + dy * (r + 11));
    }
    if (id === "uilens") {
      for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        path.moveTo(x + sx * r, y + sy * (r - 14));
        path.lineTo(x + sx * r, y + sy * r);
        path.lineTo(x + sx * (r - 14), y + sy * r);
      }
    } else {
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, Math.PI * 2);
    }
    ctx.save();
    ctx.globalAlpha = 1 - progress ** 3;
    ctx.lineCap = "square";
    // The board is near white, so a carbon casing carries the contrast.
    for (const [width, color] of [[8, colors.canvas], [4, id === "uilens" ? colors.amber : colors.ink]]) {
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.stroke(path);
    }
    ctx.restore();
  }

  function statusText(id, trace, t, stepIndex) {
    if (t < 0) return "Ready";
    if (t >= trace.boardTotalMs) return `DONE in ${seconds(trace.boardTotalMs)} · ${count(trace.totalTokens)} tokens`;
    const step = `(step ${Math.min(stepIndex + 1, trace.steps.length)}/${trace.steps.length})`;
    return id === "vlm" ? `Waiting for VLM API... ${step}` : `Local inference ${step}`;
  }

  function leadText(trace, t) {
    if (t < trace.boardTotalMs) return "";
    const lead = Math.max(0, Number((Math.min(t, vlmMs) / 1000).toFixed(2)) - Number((trace.boardTotalMs / 1000).toFixed(2))).toFixed(2);
    return `finished ${lead} s ${t < vlmMs ? "ago" : "earlier"}`;
  }

  window.setTime = (t) => {
    for (const { id, trace, root, images, ctx, find } of panes) {
      const { steps } = trace;
      const finished = steps.filter((step) => t >= step.tEndMs).length;
      const last = steps[finished - 1];
      const done = t >= trace.boardTotalMs;

      const { width, height } = ctx.canvas;
      ctx.drawImage(images[finished < steps.length ? steps[finished].before : last.after], 0, 0, width, height);
      const recent = steps.filter((step) => t >= step.tClickMs && t - step.tClickMs < rippleMs).slice(-2);
      for (const step of recent)
        drawClick(ctx, (step.clickX * width) / view.width, (step.clickY * height) / view.height, (t - step.tClickMs) / rippleMs, id);

      root.classList.toggle("done", done);
      const elapsed = Math.min(Math.max(t, 0), trace.boardTotalMs);
      const tokens = count(last?.cumTokens ?? 0);
      find(".timer").textContent = seconds(elapsed);
      find(".nodes").textContent = `${last?.cleared ?? 0}/${nodes}`;
      find(".tokens").textContent = tokens;
      find(".state").textContent = statusText(id, trace, t, finished);
      if (id === "uilens") find(".lead").textContent = leadText(trace, t);

      // Both lanes share one time axis, 0 to the VLM's finish.
      const lane = document.getElementById(`lane-${id}`);
      const share = `${(elapsed / vlmMs) * 100}%`;
      lane.querySelector(".fill").style.width = share;
      if (id === "uilens") {
        lane.querySelector(".mark").style.left = share;
        lane.querySelector(".mark").textContent = done ? `${seconds(elapsed)} · DONE` : "";
      }
      lane.querySelector(".live").textContent = `${id === "uilens" && done ? "" : `${seconds(elapsed)} · `}${tokens} tokens`;
    }
    const reveal = Math.min(Math.max((t - vlmMs) / revealMs, 0), 1);
    document.querySelector(".race").style.opacity = Math.max(1 - reveal * 2, 0);
    document.querySelector(".payoff").style.opacity = Math.max(reveal * 2 - 1, 0);
  };
  window.setTime(-1);
}

/** Fail instead of shipping a video with clipped text. */
function findClipped() {
  return [...document.querySelectorAll("h1, h2, p, dt, dd, .timer, .status span, .lane > span, .mark, .payoff > *, footer")]
    .filter((el) => {
      if (!el.textContent.trim()) return false;
      const range = document.createRange();
      range.selectNodeContents(el);
      const text = range.getBoundingClientRect();
      const box = (el.closest(".who") ?? el).getBoundingClientRect();
      return text.left < box.left - 1 || text.right > box.right + 1 || text.bottom > innerHeight;
    })
    .map((el) => el.textContent.trim());
}

// ------------------------------------------------------------------ encode

function startEncoder(path) {
  const child = spawn(
    "ffmpeg",
    [
      "-y", "-loglevel", "error",
      "-f", "image2pipe", "-vcodec", "png", "-framerate", String(FPS), "-i", "-",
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

const totalFrames = Math.ceil(((LEAD_MS + vlm.boardTotalMs + HOLD_MS) / 1000) * FPS);

mkdirSync(dirname(OUT), { recursive: true });
const partial = `${OUT}.partial.mp4`;
const browser = await chromium.launch();
let encoder;
try {
  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.evaluate(setup, { traces: { vlm, uilens }, view: VIEW, nodes: NODES, rippleMs: RIPPLE_MS, revealMs: REVEAL_MS, colors: COLORS });
  for (const t of [-1, uilens.boardTotalMs, vlm.boardTotalMs - 1, vlm.boardTotalMs + REVEAL_MS]) {
    await page.evaluate((ms) => window.setTime(ms), t);
    const clipped = await page.evaluate(findClipped);
    if (clipped.length) throw new Error(`Clipped text at ${t} ms: ${clipped.join(" | ")}`);
  }

  encoder = startEncoder(partial);
  const startedAt = Date.now();
  const stillFrom = vlm.boardTotalMs + Math.max(RIPPLE_MS, REVEAL_MS); // nothing moves after this
  let png;
  let still = false;
  for (let frame = 0; frame < totalFrames; frame++) {
    const t = (frame * 1000) / FPS - LEAD_MS;
    if (!still) {
      await page.evaluate((ms) => window.setTime(ms), t);
      png = await page.screenshot({ type: "png" });
      still = t >= stillFrom;
    }
    await encoder.write(png);
  }
  await encoder.finish();
  renameSync(partial, OUT);
  console.log(
    `${relative(process.cwd(), OUT)}: ${totalFrames} frames at ${FPS} fps, ${(totalFrames / FPS).toFixed(2)} s, ` +
      `${(statSync(OUT).size / 1e6).toFixed(2)} MB, rendered in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`,
  );
} finally {
  encoder?.kill();
  rmSync(partial, { force: true });
  await browser.close();
}
