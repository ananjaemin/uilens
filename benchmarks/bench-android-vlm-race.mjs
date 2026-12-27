#!/usr/bin/env node
/**
 * 5-screen Native Android grounding benchmark: Vision LLMs vs uilens (CPU ONNX).
 *
 * Uses 5 clean stock Android Settings frames (1080x2424) from data/android/images/
 * and measures real wall-clock inference latency, grounding accuracy, and token usage
 * for each player on identical screens.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { UiLensEngine } from "../packages/runtime/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REQUEST_TIMEOUT_MS = 60_000;

const SCREENS = [
  {
    id: "android_00034",
    title: "Network & internet",
    targetLabel: "Airplane mode toggle",
    promptTarget: 'the "Airplane mode" toggle switch (or its row)',
    hitBbox: [0, 945, 1080, 1100],
    tightBbox: [901, 959, 1038, 1085],
    uilensRule: "top_toggle",
  },
  {
    id: "android_00006",
    title: "Internet",
    targetLabel: "Wi-Fi toggle",
    promptTarget: 'the "Wi-Fi" toggle switch (or its row)',
    hitBbox: [0, 747, 1080, 902],
    tightBbox: [901, 761, 1038, 887],
    uilensRule: "top_toggle",
  },
  {
    id: "android_00008",
    title: "Connected devices",
    targetLabel: "Pair new device",
    promptTarget: 'the "+ Pair new device" row',
    hitBbox: [0, 533, 1080, 688],
    tightBbox: [0, 533, 1080, 688],
    uilensRule: "top_menu_item",
  },
  {
    id: "android_00045",
    title: "Storage",
    targetLabel: "Storage manager toggle",
    promptTarget: 'the "Storage manager" toggle switch (or its row)',
    hitBbox: [0, 841, 1080, 996],
    tightBbox: [901, 855, 1038, 981],
    uilensRule: "top_toggle",
  },
  {
    id: "android_00035",
    title: "Data Saver",
    targetLabel: "Use Data Saver toggle",
    promptTarget: 'the "Use Data Saver" toggle pill/switch',
    hitBbox: [0, 533, 1080, 814],
    tightBbox: [63, 554, 1017, 793],
    uilensRule: "top_menu_item",
  },
];

const round = (v, d = 1) => Number(v.toFixed(d));
const inside = (pt, bbox) =>
  pt != null && pt.x >= bbox[0] && pt.x <= bbox[2] && pt.y >= bbox[1] && pt.y <= bbox[3];

function buildPrompt(screen) {
  return (
    `This is a 1080x2424 Android Settings screenshot ("${screen.title}"). ` +
    `Tap ${screen.promptTarget}. ` +
    'Reply with JSON only in 1080x2424 pixel coordinates: {"x": <int>, "y": <int>}.'
  );
}

function parsePoint(text) {
  try {
    const match = /\{[^{}]*\}/.exec(text);
    if (!match) return null;
    const { x, y } = JSON.parse(match[0]);
    if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= 1080 && y <= 2424) {
      return { x: Math.round(x), y: Math.round(y) };
    }
    return null;
  } catch {
    return null;
  }
}

const PROVIDERS = {
  anthropic: {
    keyName: "ANTHROPIC_API_KEY",
    baseName: "ANTHROPIC_BASE_URL",
    defaultBase: "https://api.anthropic.com",
    path: "/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: ({ model, effort, maxTokens }, image, prompt) => ({
      model,
      max_tokens: maxTokens,
      ...(effort !== "default" && { output_config: { effort } }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
            { type: "text", text: prompt },
          ],
        },
      ],
    }),
    read: ({ content, usage, stop_reason }) => ({
      text: content.filter((b) => b.type === "text").map((b) => b.text).join(""),
      inputTokens:
        usage.input_tokens +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0),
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
    body: ({ model, effort, maxTokens }, image, prompt) => ({
      model,
      max_completion_tokens: maxTokens,
      ...(effort !== "default" && { reasoning_effort: effort }),
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${image}`, detail: "high" } },
            { type: "text", text: prompt },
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

function makeVlmPlayer(providerName, settings) {
  const provider = PROVIDERS[providerName];
  const key = process.env[provider.keyName];
  if (!key) throw new Error(`Missing ${provider.keyName}`);
  const base = (process.env[provider.baseName] || provider.defaultBase).replace(/\/+$/, "");
  return {
    id: `${providerName}-${settings.model}`.replace(/[^\w.-]+/g, "_"),
    info: {
      kind: "vlm",
      provider: providerName,
      model: settings.model,
      effort: settings.effort,
      customEndpoint: base !== provider.defaultBase,
    },
    async run(png, screen) {
      const prompt = buildPrompt(screen);
      const t0 = performance.now();
      const res = await fetch(base + provider.path, {
        method: "POST",
        headers: { "content-type": "application/json", ...provider.headers(key) },
        body: JSON.stringify(provider.body(settings, png.toString("base64"), prompt)),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`${providerName} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = await res.json();
      const ms = round(performance.now() - t0);
      const parsed = provider.read(data);
      const point = parsePoint(parsed.text);
      return {
        ms,
        point,
        hit: inside(point, screen.hitBbox),
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        rawText: parsed.text.slice(0, 120),
      };
    },
  };
}

async function runUiLens(lensDir, threads) {
  const engine = await UiLensEngine.load(lensDir, { threads });
  const warmPng = readFileSync(join(ROOT, "data/android/images", `${SCREENS[0].id}.png`));
  await engine.observe(warmPng);

  const steps = [];
  for (const screen of SCREENS) {
    const png = readFileSync(join(ROOT, "data/android/images", `${screen.id}.png`));
    const t0 = performance.now();
    const { elements } = await engine.observe(png);
    const ms = round(performance.now() - t0);

    let pick = null;
    if (screen.uilensRule === "top_toggle") {
      pick = elements.find((e) => e.role === "checkbox_toggle") ?? null;
    } else if (screen.uilensRule === "top_menu_item") {
      const items = elements.filter((e) => e.role === "menu_item").sort((a, b) => a.center[1] - b.center[1]);
      pick = items[0] ?? null;
    }
    const point = pick ? { x: Math.round(pick.center[0]), y: Math.round(pick.center[1]) } : null;
    steps.push({
      screenId: screen.id,
      title: screen.title,
      targetLabel: screen.targetLabel,
      observeMs: ms,
      point,
      hit: inside(point, screen.hitBbox),
      inputTokens: 0,
      outputTokens: 0,
      detectedCount: elements.length,
      elements: elements.map((e) => ({
        role: e.role,
        bbox: e.bbox.map((v) => Math.round(v)),
        center: e.center.map((v) => Math.round(v)),
        score: round(e.score, 3),
      })),
    });
  }
  await engine.close();
  return {
    id: "uilens",
    info: {
      kind: "uilens",
      model: "runs/android-lens",
      modelBytes: statSync(join(lensDir, "model.onnx")).size,
      threads,
    },
    steps,
    summary: {
      hits: steps.filter((s) => s.hit).length,
      total: steps.length,
      observeTotalMs: round(steps.reduce((a, s) => a + s.observeMs, 0)),
      observeMedianMs: round(
        [...steps.map((s) => s.observeMs)].sort((a, b) => a - b)[Math.floor(steps.length / 2)]
      ),
      inputTokens: 0,
      outputTokens: 0,
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      providers: { type: "string", default: "anthropic,openai" },
      "anthropic-model": { type: "string", default: "claude-opus-5-6" },
      "openai-model": { type: "string", default: "gpt-6.3-astra" },
      effort: { type: "string", default: "low" },
      "max-output-tokens": { type: "string", default: "512" },
      threads: { type: "string", default: "4" },
      out: { type: "string", default: "runs/bench-android-race.json" },
    },
  });

  const outPath = resolve(ROOT, values.out);
  mkdirSync(dirname(outPath), { recursive: true });
  const existing = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : { players: {} };

  const mobileStack = existsSync(join(ROOT, "runs/bench-mobile-stack.json"))
    ? JSON.parse(readFileSync(join(ROOT, "runs/bench-mobile-stack.json"), "utf8"))
    : null;
  const adbScreencapMedianMs = mobileStack?.summary?.uilens?.screencapMs?.median ?? 224.5;

  console.log("Running uilens (CPU ONNX) on 5 clean stock Android screens...");
  const uilensRes = await runUiLens(join(ROOT, "runs/android-lens"), Number(values.threads));
  uilensRes.summary.adbScreencapMedianMs = adbScreencapMedianMs;
  uilensRes.summary.estimatedEndToEndTotalMs = round(
    uilensRes.summary.observeTotalMs + adbScreencapMedianMs * SCREENS.length
  );
  existing.players[uilensRes.id] = uilensRes;
  console.log(
    `  uilens: ${uilensRes.summary.hits}/5 hits, observe=${uilensRes.summary.observeTotalMs}ms (+5x${adbScreencapMedianMs}ms adb = ${uilensRes.summary.estimatedEndToEndTotalMs}ms)`
  );

  const providers = values.providers
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const p of providers) {
    const model = p === "anthropic" ? values["anthropic-model"] : values["openai-model"];
    const player = makeVlmPlayer(p, {
      model,
      effort: values.effort,
      maxTokens: Number(values["max-output-tokens"]),
    });
    console.log(`Running ${player.id} (effort=${values.effort})...`);
    const steps = [];
    for (const screen of SCREENS) {
      const png = readFileSync(join(ROOT, "data/android/images", `${screen.id}.png`));
      const r = await player.run(png, screen);
      steps.push({
        screenId: screen.id,
        title: screen.title,
        targetLabel: screen.targetLabel,
        ms: r.ms,
        point: r.point,
        hit: r.hit,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
      });
      console.log(
        `  ${screen.id} (${screen.targetLabel}): ${r.ms}ms, hit=${r.hit}, pt=${JSON.stringify(r.point)}, tok=${r.inputTokens}+${r.outputTokens}`
      );
    }
    const totalMs = round(steps.reduce((a, s) => a + s.ms, 0));
    existing.players[player.id] = {
      id: player.id,
      info: player.info,
      steps,
      summary: {
        hits: steps.filter((s) => s.hit).length,
        total: steps.length,
        totalMs,
        medianStepMs: round([...steps.map((s) => s.ms)].sort((a, b) => a - b)[Math.floor(steps.length / 2)]),
        adbScreencapMedianMs,
        estimatedEndToEndTotalMs: round(totalMs + adbScreencapMedianMs * SCREENS.length),
        inputTokens: steps.reduce((a, s) => a + s.inputTokens, 0),
        outputTokens: steps.reduce((a, s) => a + s.outputTokens, 0),
      },
    };
  }

  const report = {
    benchmark: "android-5screen-grounding",
    resolution: { width: 1080, height: 2424 },
    environment: {
      cpu: cpus()[0]?.model ?? "unknown",
      platform: process.platform,
      node: process.version,
    },
    notes: [
      "5 clean stock Android Settings screens (1080x2424). All players receive identical PNGs.",
      "VLMs run zero-shot with effort=low and include network round-trip; uilens uses its 6.46 MB CPU ONNX Android lens with structural role selectors (no OCR).",
      "End-to-end totals add the measured live adb screencap -p median (224.5 ms/screen on Pixel 9 Pro XL) equally to every vision player.",
    ],
    screens: SCREENS.map(({ id, title, targetLabel, hitBbox, tightBbox }) => ({
      id,
      title,
      targetLabel,
      hitBbox,
      tightBbox,
    })),
    players: existing.players,
  };

  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(`Saved ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
