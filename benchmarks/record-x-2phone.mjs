#!/usr/bin/env node
/**
 * Race Claude Opus 5.6 and uilens on two large phones, for social feeds, into 15.5 s MP4s with sound.
 *
 * Both phones replay their own recorded trace of one Wayfare Clean board at 1x wall clock, from the first
 * frame. While Opus keeps running at 1x, the uilens phone replays its finished run once at 0.25x and says so.
 * Every time, token count, tap, box and score comes from runs/. Needs ffmpeg on PATH.
 *
 * The sound is synthesized here, in the voice of record-launch-promo.mjs. Every tap in a trace is one click at
 * its recorded time, on the side of its phone: Opus left and low, uilens right and high. No external asset.
 *
 * Run with --help for the options.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startMapBookingServer } from "../demos/map-booking/server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(new URL("../packages/capture/package.json", import.meta.url))("playwright");

const USAGE = `Usage: node benchmarks/record-x-2phone.mjs [options]

Reads runs/bench-vlm-map-booking-clean.json and runs/vlm-map-booking-clean-traces/.
Record them first with benchmarks/bench-vlm-map-booking-clean.mjs.

Options:
  --format <name>   16x9 (1920x1080), 4x5 (1080x1350) or all (default: all)
  --lang <code>     en or ko (default: en)
  --out <file>      default: runs/x-wayfare-2phone-<format>[-ko].mp4. Needs one --format.
  --no-audio        leave the soundtrack out
  --still <s>       write one PNG at this video time to --out instead of a video
  --help`;

const SEED = 50001;
const FPS = 30;
const LENGTH_MS = 15500;
const TAP_MS = 420; // how long a tap ring stays up

// The uilens phone replays its run between these two video times. Opus stays at 1x throughout.
const REPLAY = { fromMs: 3000, startMs: 3300, untilMs: 7000, speed: 0.25 };

const COLORS = { stage: "#0A0B0E", ink: "#F4F4F0", amber: "#F59E0B" };
const FORMATS = {
  "16x9": { width: 1920, height: 1080, screenWidth: 390 },
  "4x5": { width: 1080, height: 1350, screenWidth: 428 },
};

const count = (n) => n.toLocaleString("en-US");
const seconds = (ms) => (ms / 1000).toFixed(2);
const escapeHtml = (text) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

// ------------------------------------------------------------------ data

function readJson(path) {
  if (!existsSync(path)) throw new Error(`${relative(ROOT, path)} is missing. Record it with benchmarks/bench-vlm-map-booking-clean.mjs.`);
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Load both runs and refuse to render if a claim on screen is not in the reports. */
function loadRace() {
  const report = readJson(join(ROOT, "runs/bench-vlm-map-booking-clean.json"));
  const load = (id) => {
    const trace = readJson(join(ROOT, "runs/vlm-map-booking-clean-traces", `${id}-seed-${SEED}.json`));
    const board = report.players[id].boards.find(({ seed }) => seed === SEED);
    if (trace.seed !== SEED || trace.stepsCleared !== board.stepsCleared || trace.boardTotalMs !== board.boardTotalMs) {
      throw new Error(`The ${id} trace does not match the report`);
    }
    return trace;
  };
  const [opus, uilens, tree, color] = ["anthropic-claude-opus-5-6", "uilens", "a11y-tree", "color"].map(load);
  const total = uilens.totalSteps;
  for (const { player, steps, completed, wrongClicks, totalTokens, boardTotalMs } of [opus, uilens]) {
    if (!completed || wrongClicks || steps.length !== total || !steps.every((step) => step.hit)) throw new Error(`${player} did not clear the board in ${total} taps`);
    if (steps.at(-1).cumTokens !== totalTokens || steps.at(-1).tEndMs !== boardTotalMs) throw new Error(`${player}: the steps do not add up to the board`);
  }
  if (tree.controlsFound !== 0 || tree.ariaSnapshot.trim()) throw new Error("The accessibility tree is not empty on this board");

  const { summary } = report;
  const score = (id, key = "boardsCompleted") => summary[id][key].replaceAll(" ", "");
  const { fallbackSteps, wrongClicks } = summary.uilens;
  return {
    opus, uilens, total,
    speedup: `${(opus.boardTotalMs / uilens.boardTotalMs).toFixed(1)}×`,
    modelSize: `${(uilens.modelBytes / 1e6).toFixed(2)} MB`,
    hidden: { tree: `${tree.controlsFound} of ${total}`, treeRatio: `${tree.controlsFound}/${total}`, color: `${color.stepsCleared}/${total}` },
    footer: [
      `Unseen seed ${SEED} · Pure <canvas>, 0 DOM/ARIA, no highlight hints (color filter: ${score("color", "stepsCleared")}).`,
      `uilens trained on this app (${score("uilens")} seeds, ${fallbackSteps} safe fallback, ${wrongClicks} wrong); ` +
      `Opus zero-shot${opus.customEndpoint ? " via custom endpoint" : ""} (${score(opus.player)}).`,
    ],
    footerKo: [
      `미학습 시드 ${SEED} · 순수 <canvas>, DOM/ARIA 0개, 힌트 없음 (색상 필터: ${score("color", "stepsCleared")}).`,
      `uilens 앱 전용 학습 (${score("uilens")} 성공, 안전 폴백 ${fallbackSteps}, 오클릭 ${wrongClicks}) · ` +
      `Opus 제로샷${opus.customEndpoint ? "·커스텀 엔드포인트" : ""} (${score(opus.player)}).`,
    ],
  };
}

/** Screenshot the board at every step, at 2x. Then send both recorded runs to the page: each tap must still land. */
async function captureBoards(browser, { opus, uilens, total }) {
  const demo = await startMapBookingServer();
  try {
    const page = await browser.newPage({ viewport: uilens.viewport, deviceScaleFactor: 2 });
    await page.goto(`${demo.url}/?seed=${SEED}&mode=clean`);
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
    const setStep = (step) => page.evaluate(([seed, n]) => window.__MAP_BOOKING_SET_STATE__(seed, n, "clean"), [SEED, step]);
    const boards = [];
    for (let step = 0; step <= total; step++) {
      await setStep(step);
      const png = await page.locator("canvas").screenshot({ type: "png" });
      boards.push(`data:image/png;base64,${png.toString("base64")}`);
    }
    for (const { player, steps } of [opus, uilens]) {
      await setStep(0);
      for (const [i, { clickX, clickY, targetRole }] of steps.entries()) {
        const before = await page.evaluate(() => window.__MAP_BOOKING_STATE__());
        await page.mouse.click(clickX, clickY);
        const after = await page.evaluate(() => window.__MAP_BOOKING_STATE__());
        if (before.targetRole !== targetRole || after.step !== i + 1) throw new Error(`${player}: tap ${i + 1} no longer hits ${targetRole}. Record the traces again.`);
      }
    }
    await page.close();
    return boards;
  } finally {
    await demo.close();
  }
}

// ------------------------------------------------------------------ page

/** Cursor Iris brand mark: 3 optical blades whose negative space forms a pointer cursor. */
const MARK = `<svg class="mark" viewBox="0 0 64 64">
  <path fill="${COLORS.ink}" d="M18.3 16L15.15 8.4A29 29 0 0 1 60.95 33.67ZM30.04 52.2L27.12 60.59A29 29 0 0 1 12.71 10.35Z"/>
  <path fill="${COLORS.amber}" d="M52.11 33.25L60.6 36.77A29 29 0 0 1 30.17 60.94L38.13 38.13Z"/></svg>`;

/** The context line on top, as [from, bold part, quiet part]. The last entry whose time has come is shown. */
const captions = ({ opus, uilens, speedup, hidden }, lang = "en") => (lang === "ko" ? [
  [0, "같은 화면, 같은 7번 탭.", "단일 <canvas> 차량 호출 앱 · 1× 실시간"],
  [uilens.boardTotalMs, `접근성 트리 노출 컨트롤 ${hidden.treeRatio}개`, `하이라이트 힌트 없음 · 색상 필터: ${hidden.color}`],
  [REPLAY.fromMs, `오른쪽: ${seconds(uilens.boardTotalMs)}초 실행 ${REPLAY.speed}× 슬로모션`, "왼쪽: 1× 실시간 진행 중"],
  [REPLAY.untilMs, "같은 화면, 같은 7번 탭.", "단일 <canvas> 차량 호출 앱 · 1× 실시간"],
  [opus.boardTotalMs, `uilens가 ${speedup} 더 빠름`, `${seconds(opus.boardTotalMs)}초 · ${count(opus.totalTokens)} 토큰 vs ${seconds(uilens.boardTotalMs)}초 · ${uilens.totalTokens} 토큰`],
] : [
  [0, "Same app. Same 7 taps.", "Ride booking on one <canvas> · 1× real time"],
  [uilens.boardTotalMs, `${hidden.tree} controls in accessibility tree`, `No highlight hints · Color filter: ${hidden.color}`],
  [REPLAY.fromMs, `Right: ${REPLAY.speed}× replay of the ${seconds(uilens.boardTotalMs)} s run`, "Left: still live at 1×"],
  [REPLAY.untilMs, "Same app. Same 7 taps.", "Ride booking on one <canvas> · 1× real time"],
  [opus.boardTotalMs, `uilens finished ${speedup} faster`, `${seconds(opus.boardTotalMs)} s · ${count(opus.totalTokens)} tok vs ${seconds(uilens.boardTotalMs)} s · ${uilens.totalTokens} tok`],
]);

function buildHtml(race, format, lang = "en") {
  const isKo = lang === "ko";
  const { width, height, screenWidth } = FORMATS[format];
  const { viewport } = race.uilens;
  const scale = screenWidth / viewport.width;
  const screenHeight = Math.round(viewport.height * scale);
  const px = (cssPx) => `${Math.round(cssPx * scale)}px`; // from app pixels

  const lane = ({ id, name, sub, boardTotalMs, extra = "", slot = "" }) => `
    <section class="lane" id="${id}">
      <div class="info">
        <h2>${name}</h2>
        <p class="sub"><span>${sub[0]}</span><i> · </i><span>${sub[1]}</span></p>
        <p class="timer"><b></b><span>s</span></p>
        <p class="taps"><b></b><span>${isKo ? "탭" : "taps"}</span></p>
        <div class="segments">${"<i></i>".repeat(race.total)}</div>
        <p class="tokens"><b></b><span>${isKo ? "LLM 토큰" : "LLM tokens"}</span></p>
        <div class="slot">${slot}</div>
      </div>
      <div class="phone"><div class="screen">
        <canvas width="${screenWidth}" height="${screenHeight}"></canvas>
        <p class="done">${isKo ? "완료" : "DONE"} · ${seconds(boardTotalMs)} s</p>
        ${extra}
      </div></div>
    </section>`;

  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><style>
  :root {
    --stage: ${COLORS.stage}; --ink: ${COLORS.ink}; --soft: #B4B4BB; --quiet: #92929B; --amber: ${COLORS.amber};
    --sans: ${isKo ? '"Apple SD Gothic Neo", "Helvetica Neue", "Avenir Next", sans-serif' : '"Helvetica Neue", "Avenir Next", sans-serif'};
    --mono: "JetBrainsMono Nerd Font", "JetBrains Mono", "SF Mono", "Apple SD Gothic Neo", monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; background: var(--stage); color: var(--ink);
    font-family: var(--sans); white-space: nowrap; -webkit-font-smoothing: antialiased; font-variant-numeric: tabular-nums; }
  .caption { position: absolute; left: 0; right: 0; display: flex; justify-content: center; letter-spacing: -.02em; }
  .caption b { font-weight: 700; letter-spacing: -.03em; }
  .caption span { color: var(--soft); }
  .lane { position: absolute; }
  h2 { grid-area: name; display: flex; align-items: center; font-weight: 700; letter-spacing: -.035em; }
  .mark { width: 1em; height: 1em; margin-right: .24em; }
  .sub { grid-area: sub; color: var(--soft); letter-spacing: -.015em; }
  .sub i { font-style: normal; white-space: pre; }
  .timer { grid-area: timer; display: flex; align-items: baseline; }
  .timer b { font-weight: 700; letter-spacing: -.025em; }
  .timer span { margin-left: .16em; font-size: .46em; font-weight: 500; color: var(--soft); }
  #uilens .timer b { color: var(--amber); }
  .taps { grid-area: taps; } .tokens { grid-area: tokens; } .slot { grid-area: slot; }
  :is(.taps, .tokens) b { font-weight: 700; letter-spacing: -.02em; }
  :is(.taps, .tokens) span { margin-left: .26em; color: var(--soft); letter-spacing: -.015em; }
  .segments { grid-area: segments; display: flex; gap: 6px; }
  .segments i { flex: 1; background: #292A30; }
  .segments .ok { background: var(--ink); } #uilens .segments .ok { background: var(--amber); }
  .speedup { font-weight: 700; letter-spacing: -.045em; color: var(--amber); }

  .phone { width: ${screenWidth + 18}px; padding: 8px; border: 1px solid rgba(255,255,255,.26); border-radius: ${px(52)}; background: #17181C; }
  .screen { position: relative; height: ${screenHeight}px; border-radius: ${px(43)}; overflow: hidden; background: #000; }
  canvas { display: block; }
  .screen p { position: absolute; left: 0; right: 0; display: flex; align-items: center; justify-content: center; font-family: var(--mono); font-weight: 700; word-spacing: -.25em; }
  .done { top: ${px(409)}; height: ${px(46)}; background: var(--stage); border: solid rgba(255,255,255,.2); border-width: 1px 0; font-size: ${px(31)}; letter-spacing: -.02em; }
  #uilens .done { color: var(--amber); }
  .screen .wait { left: 50%; right: auto; bottom: 0; transform: translateX(-50%); height: ${px(26)}; padding: 0 .7em; gap: .55em;
    background: var(--stage); border: solid rgba(255,255,255,.24); border-width: 1px 1px 0; font-size: ${px(20)}; font-weight: 500; color: #D6D6D2; }
  .wait i { width: .5em; height: .5em; border-radius: 50%; background: var(--ink); }
  .banner { top: 0; height: ${px(43)}; background: var(--amber); color: var(--stage); font-size: ${px(30)}; letter-spacing: -.01em; }
  footer { position: absolute; left: 0; right: 0; text-align: center; color: var(--quiet); letter-spacing: -.015em; }

  .f16x9 .caption { top: 19px; gap: 26px; align-items: baseline; font-size: 41px; line-height: 60px; }
  .f16x9 .caption b { font-size: 47px; }
  .f16x9 .lane { top: 94px; display: flex; gap: 32px; }
  .f16x9 #opus { right: 982px; } .f16x9 #uilens { left: 982px; flex-direction: row-reverse; }
  .f16x9 .info { width: 440px; display: flex; flex-direction: column; }
  .f16x9 h2 { margin-top: 12px; font-size: 58px; line-height: 68px; }
  .f16x9 .sub { margin-top: 6px; font-size: 36px; line-height: 46px; } .f16x9 .sub span { display: block; } .f16x9 .sub i { display: none; }
  .f16x9 .timer { margin-top: 86px; font-size: 156px; line-height: 150px; }
  .f16x9 .segments { order: 1; margin-top: 18px; height: 16px; }
  .f16x9 :is(.taps, .tokens) { order: 2; font-size: 46px; line-height: 58px; }
  .f16x9 .taps { margin-top: 24px; }
  .f16x9 .slot { order: 3; margin-top: 62px; }
  .f16x9 .speedup { font-size: 78px; line-height: 84px; }
  .replay p { width: max-content; font-family: var(--mono); font-weight: 700; word-spacing: -.25em; }
  .replay .rate { padding: 0 18px; background: var(--amber); color: var(--stage); font-size: 48px; line-height: 70px; letter-spacing: -.03em; }
  .replay .role { margin-top: 16px; font-size: 47px; line-height: 60px; letter-spacing: -.05em; }
  .f16x9 footer { top: 981px; font-size: 26px; line-height: 35px; }

  .f4x5 .caption { top: 9px; flex-direction: column; align-items: center; font-size: 35px; line-height: 40px; }
  .f4x5 .caption b { font-size: 46px; line-height: 50px; }
  .f4x5 .lane { top: 107px; }
  .f4x5 #opus { left: 62px; } .f4x5 #uilens { right: 62px; }
  .f4x5 .info { display: grid; grid-template: "name name" 44px "sub sub" 32px "timer taps" 88px "tokens slot" 44px "segments segments" 12px / 1fr auto; }
  .f4x5 h2 { font-size: 44px; }
  .f4x5 .sub { font-size: 27px; line-height: 32px; }
  .f4x5 .timer { font-size: 106px; line-height: 90px; }
  .f4x5 .taps { align-self: end; justify-self: end; font-size: 32px; line-height: 44px; } .f4x5 .taps b { font-size: 42px; }
  .f4x5 .tokens { font-size: 31px; line-height: 40px; }
  .f4x5 .speedup { font-size: 41px; line-height: 38px; }
  .f4x5 .replay { display: none; }
  .f4x5 .phone { margin: 10px auto 0; }
  .f4x5 footer { bottom: 9px; font-size: 21px; line-height: 25px; }
</style><body class="f${format}">
  <div class="caption"><b></b><span></span></div>
  ${lane({
    id: "opus", name: "Claude Opus 5.6", sub: [isKo ? "제로샷 VLM" : "Zero-shot VLM", `effort: ${race.opus.effort}`], boardTotalMs: race.opus.boardTotalMs,
    extra: `<p class="wait"><i></i><span>${isKo ? "VLM 응답 대기 중" : "WAITING FOR VLM"}</span></p>`,
  })}
  ${lane({
    id: "uilens", name: `${MARK}uilens`, sub: [`${race.modelSize} CPU ONNX`, isKo ? "시맨틱 슬롯" : "semantic slots"], boardTotalMs: race.uilens.boardTotalMs,
    extra: `<p class="banner">${REPLAY.speed}× ${isKo ? "리플레이" : "REPLAY"}</p>`,
    slot: `<p class="speedup">${race.speedup} ${isKo ? "빠름" : "faster"}</p><div class="replay"><p class="rate">${REPLAY.speed}× ${isKo ? "리플레이" : "REPLAY"}</p><p class="role"></p></div>`,
  })}
  <footer>${(isKo ? race.footerKo : race.footer).map((line) => `<p>${escapeHtml(line)}</p>`).join("")}</footer>
</body></html>`;
}

/** Runs in the page: decode the boards once, then expose setTime(tMs), a pure function of video time. */
async function setup({ opus, uilens, boards, captions, replay, colors, tapMs }) {
  const clamp01 = (value) => Math.min(Math.max(value, 0), 1);
  const { width, height } = document.querySelector("canvas");
  const scale = width / uilens.viewport.width;

  const images = await Promise.all(boards.map(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.filter = "grayscale(1)"; // DESIGN.md: amber is the only color
    ctx.drawImage(image, 0, 0, width, height);
    return canvas;
  }));

  /** Every stroke gets a dark edge, so it reads on the white button too. */
  function strokeCased(ctx, path, color, lineWidth) {
    for (const [w, style] of [[lineWidth + 3, colors.stage], [lineWidth, color]]) {
      ctx.lineWidth = w;
      ctx.strokeStyle = style;
      ctx.stroke(path);
    }
  }

  const cornersOf = (bbox, pull) => bbox.map((v, i) => v * scale + (i < 2 ? -pull : pull));

  function drawBrackets(ctx, [x1, y1, x2, y2], lineWidth) {
    const arm = Math.min(18, (y2 - y1) * 0.36);
    const path = new Path2D();
    for (const [x, y, sx, sy] of [[x1, y1, 1, 1], [x2, y1, -1, 1], [x1, y2, 1, -1], [x2, y2, -1, -1]]) {
      path.moveTo(x + sx * arm, y);
      path.lineTo(x, y);
      path.lineTo(x, y + sy * arm);
    }
    strokeCased(ctx, path, colors.amber, lineWidth);
  }

  /** The role the lens returned, above its box. Right of the box when that would cover the app's top bar. */
  function drawRole(ctx, role, [x1, y1, x2]) {
    const tagHeight = 36 * scale;
    ctx.font = `700 ${25 * scale}px "JetBrainsMono Nerd Font", "SF Mono", monospace`;
    ctx.textBaseline = "middle";
    const tagWidth = ctx.measureText(role).width + 20 * scale;
    const beside = y1 - tagHeight < 96 * scale;
    const x = Math.min(beside ? x2 + 9 * scale : x1 - 1, width - tagWidth - 8 * scale);
    const y = beside ? y1 + 1 : y1 - tagHeight - 7 * scale;
    ctx.fillStyle = colors.stage;
    ctx.fillRect(x - 2, y - 2, tagWidth + 4, tagHeight + 4);
    ctx.fillStyle = colors.amber;
    ctx.fillRect(x, y, tagWidth, tagHeight);
    ctx.fillStyle = colors.stage;
    ctx.fillText(role, x + 10 * scale, y + tagHeight / 2 + scale);
  }

  function drawTap(ctx, { clickX, clickY }, color, progress) {
    const [x, y] = [clickX * scale, clickY * scale];
    const ring = new Path2D();
    ring.arc(x, y, 21 * scale, 0, Math.PI * 2);
    ctx.save();
    ctx.globalAlpha *= 0.24;
    ctx.fillStyle = color;
    ctx.fill(ring);
    ctx.restore();
    strokeCased(ctx, ring, color, 3);
    ctx.globalAlpha *= 1 - progress;
    const wave = new Path2D();
    wave.arc(x, y, (21 + 24 * progress) * scale, 0, Math.PI * 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke(wave);
  }

  /** Draw a run as it was `boardMs` after its start. `speed` is board time per video time. */
  function drawRun(ctx, { kind, steps }, boardMs, { speed = 1, roles = false } = {}) {
    const isLens = kind === "uilens";
    ctx.globalAlpha = 1;
    ctx.drawImage(images[steps.filter((step) => boardMs >= step.tEndMs).length], 0, 0);
    if (isLens) {
      steps.forEach((step, i) => {
        // The brackets close in while the model runs and lock when it returns. Earlier boxes stay, thinner.
        const looksAt = step.tClickMs - step.observeMs;
        if (boardMs < looksAt) return;
        const newest = i === steps.length - 1 ? roles || boardMs < steps[i].tEndMs : boardMs < steps[i + 1].tClickMs - steps[i + 1].observeMs;
        const pull = 5 + 12 * (1 - clamp01((boardMs - looksAt) / step.observeMs)) ** 2;
        ctx.globalAlpha = newest ? 1 : 0.7;
        drawBrackets(ctx, cornersOf(step.bbox, pull), newest ? 3.5 : 2.2);
        ctx.globalAlpha = 1;
        if (roles && newest && boardMs >= step.tClickMs) drawRole(ctx, step.role, cornersOf(step.bbox, 5));
      });
    }
    const tapped = steps.findLast((step) => boardMs >= step.tClickMs);
    const ageMs = tapped && (boardMs - tapped.tClickMs) / speed;
    if (ageMs < tapMs) {
      ctx.globalAlpha = clamp01((tapMs - ageMs) / 100);
      drawTap(ctx, tapped, isLens ? colors.amber : colors.ink, clamp01(ageMs / tapMs));
    }
    return { tapped, tapping: ageMs < tapMs };
  }

  const phones = Object.fromEntries(["opus", "uilens"].map((id) => {
    const root = document.getElementById(id);
    const $ = (selector) => root.querySelector(selector);
    return [id, {
      ctx: $("canvas").getContext("2d"), segments: [...root.querySelectorAll(".segments i")], done: $(".done"), wait: $(".wait"), dot: $(".wait i"), banner: $(".banner"),
      timer: $(".timer b"), taps: $(".taps b"), tokens: $(".tokens b"), speedup: $(".speedup"), replay: $(".replay"), role: $(".role"),
    }];
  }));
  const show = (el, visible) => (el.style.visibility = visible ? "" : "hidden");
  const caption = document.querySelector(".caption");

  function readout(el, trace, ms, segmentsMs) {
    const cleared = (at) => trace.steps.filter((step) => at >= step.tEndMs);
    el.timer.textContent = (Math.min(ms, trace.boardTotalMs) / 1000).toFixed(2);
    el.taps.textContent = `${cleared(ms).length}/${trace.totalSteps}`;
    el.tokens.textContent = (cleared(ms).at(-1)?.cumTokens ?? 0).toLocaleString("en-US");
    el.segments.forEach((segment, i) => (segment.className = i < cleared(segmentsMs).length ? "ok" : ""));
  }

  window.setTime = (t) => {
    const [at, title, detail] = captions.findLast(([from]) => t >= from);
    caption.children[0].textContent = title;
    caption.children[1].textContent = detail;
    const enter = at === 0 ? 1 : clamp01((t - at) / 180);
    caption.style.opacity = enter;
    caption.style.transform = `translateY(${-8 * (1 - enter) ** 2}px)`;

    const vlm = phones.opus;
    const { tapping } = drawRun(vlm.ctx, opus, t);
    readout(vlm, opus, t, t);
    show(vlm.done, t >= opus.boardTotalMs);
    show(vlm.wait, t < opus.boardTotalMs && !tapping);
    vlm.dot.style.opacity = 0.62 + 0.38 * Math.cos(t / 160);

    const lens = phones.uilens;
    const replaying = t >= replay.fromMs && t < replay.untilMs;
    const boardMs = replaying ? Math.max(0, (t - replay.startMs) * replay.speed) : t;
    const { tapped } = drawRun(lens.ctx, uilens, boardMs, replaying ? { speed: replay.speed, roles: true } : {});
    // The clock keeps the measured result. Only the phone and its progress bar replay.
    readout(lens, uilens, t, boardMs);
    show(lens.done, t >= uilens.boardTotalMs && !replaying);
    show(lens.banner, replaying);
    lens.replay.style.display = replaying ? "" : "none";
    lens.role.textContent = tapped?.role ?? "\u00a0";
    lens.speedup.style.display = t >= replay.untilMs ? "" : "none";
  };
  window.setTime(0);
}

/** Text that leaves the frame or its column, or touches other text. The render fails instead of shipping it. */
function findLayoutProblems() {
  const boxes = [...document.querySelectorAll(".caption > *, h2, .sub, .timer, .taps, .tokens, .speedup, .rate, .role, .done, .wait span, .banner, footer p")]
    .filter((el) => el.textContent.trim() && el.checkVisibility({ visibilityProperty: true }))
    .map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const { left, right, top, bottom } = range.getBoundingClientRect();
      const font = parseFloat(getComputedStyle(el).fontSize);
      // From the line box to the glyphs: capitals start 0.2 em down, and the clock has no descenders.
      const box = { left, right, top: top + font * 0.2, bottom: bottom - (el.matches(".timer") ? font * 0.2 : 0) };
      return { text: el.textContent.trim(), box, limit: (el.closest(".screen, .info") ?? document.body).getBoundingClientRect(), font };
    });
  const problems = boxes.flatMap(({ text, box, limit, font }) => [
    ...(font < 20 ? [`${font}px: ${text}`] : []),
    ...(box.left < Math.max(limit.left - 1, 36) || box.right > Math.min(limit.right + 1, innerWidth - 36) || box.top < 8 || box.bottom > innerHeight - 6 ? [`outside: ${text}`] : []),
  ]);
  boxes.forEach((a, i) => {
    for (const b of boxes.slice(i + 1)) {
      const apartX = Math.max(a.box.left, b.box.left) - Math.min(a.box.right, b.box.right);
      const apartY = Math.max(a.box.top, b.box.top) - Math.min(a.box.bottom, b.box.bottom);
      if (apartX < 10 && apartY < 0) problems.push(`too close: ${a.text} | ${b.text}`);
    }
  });
  return problems;
}

// ------------------------------------------------------------------ sound

const RATE = 48000;
const LOUDNESS = -14; // LUFS, integrated
const CEILING = -3; // dBFS before AAC, which overshoots a little
const SIDE = { opus: -0.45, uilens: 0.45 }; // pan, as on screen
const db = (value) => 10 ** (value / 20);
const midi = (note) => 440 * 2 ** ((note - 69) / 12);

/** The whole soundtrack as a 24-bit WAV. Taps sound at their trace times, over a quiet D minor pulse that resolves when Opus is done. */
function renderSound({ opus, uilens }) {
  const length = (LENGTH_MS / 1000) * RATE;
  const stereo = () => [new Float64Array(length), new Float64Array(length)];
  const buses = { bed: stereo(), bass: stereo(), taps: stereo(), room: stereo() };
  const [finish, verdict] = [uilens.boardTotalMs / 1000, opus.boardTotalMs / 1000];
  const [dim, undim] = [REPLAY.fromMs / 1000, REPLAY.untilMs / 1000];
  // About 120 BPM, stretched so the verdict is the downbeat of a bar.
  const beat = verdict / (4 * Math.round(verdict / 2));

  let seed = SEED;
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
      const v = voice(i / RATE) * db(gain) * Math.min(1, (end - i) / 64);
      buses[bus][0][start + i] += v * left;
      buses[bus][1][start + i] += v * right;
      buses.room[0][start + i] += v * room * left;
      buses.room[1][start + i] += v * room * right;
    }
  }
  /** Trapezoidal state-variable filter. Stable at any cutoff, so it can sweep. */
  function filter(q) {
    let [s1, s2] = [0, 0];
    return (x, hz) => {
      const g = Math.tan((Math.PI * Math.min(hz, 18000)) / RATE);
      const band = (g * (x - s2) + s1) / (1 + g * (g + 1 / q));
      const low = s2 + g * band;
      [s1, s2] = [2 * band - s1, 2 * low - s2];
      return { low, band: band / q };
    };
  }

  // ---- voices
  const kick = (at, gain) => {
    let phase = 0;
    put("bed", at, 0.42, gain, 0, (t) => {
      phase += (2 * Math.PI * (52 + 118 * Math.exp(-t / 0.024) + 300 * Math.exp(-t / 0.0035))) / RATE;
      return Math.tanh(1.7 * Math.sin(phase) * Math.exp(-t / 0.13) * Math.min(1, t / 0.0006)) + noise() * 0.2 * Math.exp(-t / 0.0016);
    });
  };
  const hat = (at, gain, decay = 0.022) => {
    let [a, b] = [0, 0];
    put("bed", at, decay * 7, gain, 0, (t) => {
      const white = noise();
      const high = white - 2 * a + b;
      [b, a] = [a, white];
      return high * 0.32 * Math.exp(-t / decay) + 0.5 * sine(3350, t) * Math.exp(-t / 0.0022);
    });
  };
  // A muted saw. Few harmonics, so it stays round, but enough for small speakers.
  const bass = (at, hz, gain, seconds = 0.2) => put("bass", at, seconds, gain, 0, (t) => {
    const cut = 330 + 800 * Math.exp(-t / 0.045);
    let v = 0;
    for (let k = 1; k * hz < 3600; k++) v += ((k === 1 ? 0.6 : 1) * (sine(k * hz, t) + 0.5 * sine(k * hz * 1.004, t))) / k / Math.sqrt(1 + ((k * hz) / cut) ** 4);
    return Math.tanh(1.5 * v) * Math.min(1, t / 0.003) * Math.exp(-t / (seconds * 0.8)) * Math.min(1, (seconds - t) / 0.02);
  });
  // A short two-operator FM pluck. `index` is its brightness.
  const pluck = (at, note, gain, pan, { decay = 0.12, index = 2.2, attack = 0.0006, room = 0.3 } = {}) => put("taps", at, decay * 7, gain, pan, (t) =>
    Math.sin(2 * Math.PI * midi(note) * t + index * Math.exp(-t / 0.03) * sine(midi(note) * 2.003, t)) * Math.min(1, t / attack) * Math.exp(-t / decay), room);
  // A metal contact: a noise transient, damped resonances and the body of the camera.
  const strike = (at, gain, pan, { modes, body, snap, seconds = 0.12, room = 0.06 }) => {
    let low = 0;
    put("taps", at, seconds, gain, pan, (t) => {
      const white = noise();
      low += 0.35 * (white - low);
      let v = (white - low) * snap * Math.exp(-t / 0.0011) + body[1] * sine(body[0], t) * Math.exp(-t / body[2]);
      for (const [hz, level, decay] of modes) v += level * Math.cos(2 * Math.PI * hz * t) * Math.exp(-t / decay);
      return v;
    }, room);
  };
  const sweep = (at, seconds, gain, from, to) => {
    const band = filter(1.2);
    put("taps", at, seconds, gain, 0.2, (t) => band(noise(), from * (to / from) ** (t / seconds)).band * Math.sin((Math.PI * t) / seconds) ** 2, 0.25);
  };

  // ---- the race: seven clicks climb D minor in 0.67 s on the right, seven low ones take 12 s on the left
  const climb = [69, 72, 74, 77, 79, 81, 84]; // the last one leads to the D of the chime
  uilens.steps.forEach(({ tClickMs }, i) => {
    const at = tClickMs / 1000;
    strike(at, 1, SIDE.uilens, { modes: [[2350, 0.42, 0.006], [3900, 0.34, 0.004], [6400, 0.2, 0.0024]], body: [240, 0.42, 0.011], snap: 1 });
    pluck(at, climb[i], -9, SIDE.uilens, { decay: 0.045, index: 2.8 });
    // The replay plays the same seven notes, slower and without the edge.
    const again = (REPLAY.startMs + tClickMs / REPLAY.speed) / 1000;
    strike(again, -8, SIDE.uilens, { modes: [[1150, 0.4, 0.01], [2100, 0.25, 0.006]], body: [240, 0.4, 0.014], snap: 0.3 });
    pluck(again, climb[i], -13, SIDE.uilens, { decay: 0.2, index: 0.7, attack: 0.003, room: 0.45 });
  });
  [74, 81, 86].forEach((note, i) => pluck(finish, note, -13 - i * 2, SIDE.uilens * (1 - i * 0.3), { decay: 0.42, index: 1.3, room: 0.5 }));
  for (const { tClickMs } of opus.steps) {
    const at = tClickMs / 1000;
    strike(at, -2, SIDE.opus, { modes: [[587, 0.6, 0.022], [1180, 0.36, 0.011]], body: [147, 0.7, 0.04], snap: 0.35, seconds: 0.3, room: 0.1 });
  }

  // ---- the bed: one pulse at the start, then room for the burst, then a groove that holds back one beat before the verdict
  kick(0, -7), pluck(0, 50, -9, 0, { decay: 0.25, index: 1.2 });
  const beats = Math.round(verdict / beat);
  for (let i = 2; i < beats - 1; i++) kick(i * beat, -7), hat((i + 0.5) * beat, -19, i % 4 === 3 ? 0.05 : 0.022);
  const riff = [26, 26, 38, 26, 26, 26, 36, 26, 21, 21, 33, 21, 29, 29, 31, 24]; // D, then A and F, and C leads back to D
  for (let i = 4; i < beats * 2; i++) bass((i * beat) / 2, riff[i % riff.length], -11 - (i % 2 ? 0 : 1.5));
  sweep(dim - 0.05, 0.5, -14, 3200, 350), sweep(undim - 0.3, 0.45, -17, 500, 3600);

  // ---- the verdict: both boards are done, one open D minor chord rings out
  kick(verdict, -5);
  put("bass", verdict, LENGTH_MS / 1000 - verdict, -14, 0, (t) => Math.tanh(1.5 * (sine(midi(26), t) + 0.6 * sine(midi(38), t) + 0.3 * sine(midi(45), t) + 0.16 * sine(midi(50), t))) * Math.min(1, t / 0.004) * Math.exp(-t / 1.6), 0.1);
  [50, 57, 62, 69, 77].forEach((note, i) => pluck(verdict, note, -14 - i * 0.7, (i - 2) * 0.22, { decay: 1.3, index: 1.2, room: 0.5 }));

  // ---- mix: kicks and taps duck the bed, and the replay puts it behind a low-pass
  const duck = new Float64Array(length).fill(1);
  const press = (at, depth, decay) => {
    for (let i = Math.round(at * RATE), t = 0; t < decay * 5 && i < length; i++, t += 1 / RATE) duck[i] = Math.min(duck[i], 1 - depth * Math.exp(-t / decay));
  };
  for (let i = 2; i < beats - 1; i++) press(i * beat, 0.6, 0.075);
  for (const { tClickMs } of opus.steps) press(tClickMs / 1000, 0.5, 0.09);
  for (const { tClickMs } of uilens.steps) press((REPLAY.startMs + tClickMs / REPLAY.speed) / 1000, 0.35, 0.09);
  const ramp = (t, at, seconds) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(Math.max((t - at) / seconds, 0), 1));
  const room = buses.room.map(reverb);
  const fadeFrom = LENGTH_MS / 1000 - 1.2;
  const mix = [0, 1].map((side) => {
    const lowpass = filter(0.7);
    let [x1, y1] = [0, 0];
    return Float64Array.from({ length }, (_, i) => {
      const t = i / RATE;
      const closed = ramp(t, dim, 0.35) - ramp(t, undim - 0.15, 0.3);
      const bed = lowpass(buses.bed[side][i] + buses.bass[side][i] * duck[i], 18000 * (420 / 18000) ** closed).low;
      const x = bed + buses.taps[side][i] + room[side][i] * 0.8;
      y1 = x - x1 + 0.9975 * y1; // DC and rumble below 20 Hz
      x1 = x;
      return y1 * (1 - ramp(t, fadeFrom, 1.2));
    });
  });
  if (!mix.every((channel) => channel.every(Number.isFinite))) throw new Error("the mix is not finite");
  // Loudness follows gain almost one to one, so a few corrections land on the target.
  let gain = 0;
  for (let i = 0; i < 5; i++) gain += LOUDNESS - measure(toWav(limit(mix, db(gain)))).loudness;
  return toWav(limit(mix, db(gain)));
}

/** A small dark room: six damped combs per side, then two all-passes. */
function reverb(input, side) {
  const out = new Float64Array(input.length);
  for (const size of [1557, 1617, 1491, 1422, 1277, 1356]) {
    const line = new Float64Array(size + side * 23);
    let low = 0;
    for (let i = 0; i < input.length; i++) {
      const at = i % line.length;
      low += 0.45 * (line[at] - low);
      out[i] += line[at] / 6;
      line[at] = input[i] + low * 0.8;
    }
  }
  for (const size of [556, 225]) {
    const line = new Float64Array(size + side * 23);
    for (let i = 0; i < input.length; i++) {
      const at = i % line.length;
      const v = line[at];
      line[at] = out[i] + v * 0.5;
      out[i] = v - out[i] * 0.5;
    }
  }
  return out;
}

// Windowed sinc taps for three points between samples, to see true peaks.
const BETWEEN = [0.25, 0.5, 0.75].map((shift) => Array.from({ length: 12 }, (_, i) => {
  const x = i - 5 - shift;
  return (Math.sin(Math.PI * x) / (Math.PI * x)) * (0.5 + 0.5 * Math.cos((Math.PI * x) / 6.5));
}));

/** Soft clip, then a linked 3 ms look-ahead limiter on the true peak. */
function limit(mix, gain) {
  const out = mix.map((channel) => channel.map((v) => Math.tanh(v * gain * 0.9) / 0.9));
  const size = out[0].length;
  const [ceiling, look] = [db(CEILING), Math.round(0.003 * RATE)];
  const need = new Float64Array(size).fill(1);
  for (const channel of out) for (let i = 0; i < size; i++) {
    let top = Math.abs(channel[i]);
    if (top > 0.3) for (const taps of BETWEEN) top = Math.max(top, Math.abs(taps.reduce((sum, tap, k) => sum + tap * (channel[i + k - 5] ?? 0), 0)));
    need[i] = Math.min(need[i], ceiling / Math.max(top, 1e-9));
  }
  const held = new Float64Array(size); // the lowest gain needed within the look-ahead
  const queue = [];
  for (let i = size - 1; i >= 0; i--) {
    while (queue.length && need[queue.at(-1)] >= need[i]) queue.pop();
    queue.push(i);
    if (queue[0] > i + look) queue.shift();
    held[i] = need[queue[0]];
  }
  let [release, sum] = [held[0], look * held[0]]; // the first pulse is on sample 0, so start limited
  const window = new Float64Array(look).fill(held[0]);
  for (let i = 0; i < size; i++) {
    release = Math.min(held[i], release + (1 - release) * 0.0006);
    sum += release - window[i % look];
    window[i % look] = release;
    for (const channel of out) channel[i] *= sum / look;
  }
  return out;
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
  const input = Buffer.isBuffer(source) ? source : undefined;
  const run = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", input ? "-" : source, "-map", "0:a", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"], { input, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`ffmpeg could not measure the sound: ${run.stderr}`);
  const last = (pattern) => Number([...run.stderr.matchAll(pattern)].at(-1)?.[1]);
  return { loudness: last(/I:\s+(-?[\d.]+) LUFS/g), truePeak: last(/Peak:\s+(-?[\d.]+) dBFS/g) };
}

// ------------------------------------------------------------------ encode

function startEncoder(path, wav) {
  const child = spawn(
    "ffmpeg",
    [
      "-y", "-loglevel", "error",
      "-f", "image2pipe", "-vcodec", "png", "-framerate", String(FPS), "-i", "-",
      ...(wav ? ["-i", wav, "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "256k", "-ac", "2", "-ar", String(RATE)] : []),
      "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16", "-preset", "slow",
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

async function openPage(browser, race, boards, format, lang) {
  const { width, height } = FORMATS[format];
  const page = await browser.newPage({ viewport: { width, height } });
  await page.setContent(buildHtml(race, format, lang));
  await page.evaluate(setup, { opus: race.opus, uilens: race.uilens, boards, captions: captions(race, lang), replay: REPLAY, colors: COLORS, tapMs: TAP_MS });
  const show = (t) => page.evaluate((ms) => void window.setTime(ms), t);
  const replayed = race.uilens.steps.map((step) => REPLAY.startMs + (step.tClickMs + 1) / REPLAY.speed);
  for (const t of [0, 300, 1000, ...replayed, ...race.opus.steps.map((step) => step.tEndMs + 200), REPLAY.untilMs + 200, LENGTH_MS]) {
    await show(t);
    const problems = await page.evaluate(findLayoutProblems);
    if (problems.length) throw new Error(`${format}, layout at ${Math.round(t)} ms: ${problems.join("; ")}`);
  }
  return { page, frameAt: async (t) => (await show(t), page.screenshot({ type: "png" })) };
}

async function render(browser, race, boards, format, lang, out, wav) {
  const partial = `${out}.partial.mp4`;
  const startedAt = Date.now();
  const totalFrames = (LENGTH_MS / 1000) * FPS;
  const { page, frameAt } = await openPage(browser, race, boards, format, lang);
  const encoder = startEncoder(partial, wav);
  let sound = "no sound";
  try {
    for (let frame = 0; frame < totalFrames; frame++) await encoder.write(await frameAt((frame * 1000) / FPS));
    await encoder.finish();
    if (wav) {
      const { loudness, truePeak } = measure(partial); // of the AAC, not of the WAV that went in
      if (!(Math.abs(loudness - LOUDNESS) <= 1 && truePeak < -1)) throw new Error(`${format}: the sound came out at ${loudness} LUFS, ${truePeak} dBTP`);
      sound = `${loudness} LUFS, true peak ${truePeak} dBTP`;
    }
    renameSync(partial, out);
  } finally {
    encoder.kill();
    rmSync(partial, { force: true });
    await page.close();
  }
  console.log(`${relative(process.cwd(), out)}: ${totalFrames} frames, ${seconds(LENGTH_MS)} s, ${sound}, ${(statSync(out).size / 1e6).toFixed(2)} MB, rendered in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
}

async function main() {
  const { values: args } = parseArgs({
    options: { format: { type: "string", default: "all" }, lang: { type: "string", default: "en" }, out: { type: "string" }, still: { type: "string" }, "no-audio": { type: "boolean", default: false }, help: { type: "boolean", default: false } },
  });
  if (args.help) return console.log(USAGE);
  if (args.lang !== "en" && args.lang !== "ko") throw new Error(`Unknown --lang ${args.lang}. Use en or ko.`);
  const formats = args.format === "all" ? Object.keys(FORMATS) : [args.format];
  if (!formats.every((format) => Object.hasOwn(FORMATS, format))) throw new Error(`Unknown --format ${args.format}. Use ${Object.keys(FORMATS).join(", ")} or all.`);
  if (args.out && formats.length > 1) throw new Error("--out needs one --format");
  if (args.still !== undefined && !(Number(args.still) >= 0 && args.out)) throw new Error("--still needs a video time in seconds, one --format and an --out PNG");

  const race = loadRace();
  const { opus, uilens, speedup } = race;
  console.log(`Seed ${SEED}: Opus ${opus.boardTotalMs} ms, ${count(opus.totalTokens)} tokens. uilens ${uilens.boardTotalMs} ms, ${uilens.totalTokens} tokens. ${speedup} faster.`);

  const work = mkdtempSync(join(tmpdir(), "uilens-x-2phone-"));
  const browser = await chromium.launch();
  try {
    const wav = args["no-audio"] || args.still !== undefined ? undefined : join(work, "sound.wav");
    if (wav) writeFileSync(wav, renderSound(race));
    const boards = await captureBoards(browser, race);
    await Promise.all(formats.map(async (format) => {
      const suffix = args.lang === "ko" ? "-ko" : "";
      const out = resolve(args.out ?? join(ROOT, `runs/x-wayfare-2phone-${format}${suffix}.mp4`));
      mkdirSync(dirname(out), { recursive: true });
      if (args.still === undefined) await render(browser, race, boards, format, args.lang, out, wav);
      else writeFileSync(out, await (await openPage(browser, race, boards, format, args.lang)).frameAt(Number(args.still) * 1000));
    }));
  } finally {
    await browser.close();
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
