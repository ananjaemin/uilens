#!/usr/bin/env node
// node benchmarks/bench-multiflow-qa.mjs
// One scripted browser journey. Each observer sees precisely the same states, even on a miss.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { openDemoPage, screenshot, withBrowser } from "../packages/capture/dist/browser.js";
import { openDemo } from "../packages/capture/dist/demo-server.js";
import { createUiLensServer } from "../packages/mcp/dist/server.js";
import { UiLensEngine, selectTarget } from "../packages/runtime/dist/index.js";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const mcp = createRequire(new URL("../packages/mcp/package.json", import.meta.url));
const capture = createRequire(new URL("../packages/capture/package.json", import.meta.url));
const { Client } = mcp("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = mcp("@modelcontextprotocol/sdk/inMemory.js");
const lensDir = "runs/webapp-lens", seed = 9009, threads = 4;
const viewport = { width: 1280, height: 720 };
const repeats = 3;
const round = n => Number(n.toFixed(3));
const sum = list => list.reduce((s, n) => s + n, 0);
async function timed(fn) {
  const start = performance.now();
  const value = await fn();
  return { value, ms: round(performance.now() - start) };
}
const median = samples => [...samples].sort((a,b) => a.ms - b.ms)[samples.length >> 1];
async function measure(fn) {
  const samples = [];
  for (let i = 0; i < repeats; i++) samples.push(await timed(fn));
  return median(samples);
}

// SDK intents are visual rules fixed before observing the page. Only the scorer uses expected text.
const primary = { role: "button", order: "rightmost", zone: "header" };
const nav = rank => ({ role: "menu_item", zone: "sidebar", rank });
const close = { role: "modal_close" }, toast = { role: "toast" };
const toggle = rank => ({ role: "checkbox_toggle", zone: "preferences", rank });
const behind = e => e.states.includes("occluded_behind_modal");
const controls = new Set(["button","icon_button","link","text_input","checkbox_toggle","tab","menu_item","modal_close"]);
const contains = ([x1,y1,x2,y2], [x,y]) => x >= x1 && x <= x2 && y >= y1 && y <= y2;
const center = ([x1,y1,x2,y2]) => [(x1+x2)/2, (y1+y2)/2];

function pick(obs, intent) {
  const { role, state, zone, order, rank } = intent;
  const source = role.startsWith("node_") ? obs.subLensResult : obs;
  let elements = (source?.elements ?? []).filter(e => {
    const [x,y] = e.center;
    if (zone === "header") return y < viewport.height / 4;
    if (zone === "sidebar") return x < viewport.width / 5;
    if (zone === "preferences") return x < viewport.width * .75;
    return true;
  });
  if (rank !== undefined || order) {
    elements = elements.filter(e => e.role === role && e.score >= .5)
      .sort((a,b) => order === "rightmost" ? b.center[0]-a.center[0] :
        order === "bottom" ? b.center[1]-a.center[1] : a.center[1]-b.center[1])
      .slice(rank ?? 0, (rank ?? 0) + 1);
  }
  return selectTarget({ elements }, { role, state, allowMultiple: role === "node_visited" });
}

// The embedded canvas has no DOM labels for its nodes. Record the demo's painted circles
// and numbers for scoring only, without adding any accessibility nodes or changing the app.
function recordPaint() {
  const proto = CanvasRenderingContext2D.prototype;
  const { arc, fillText } = proto;
  proto.arc = function(x,y,r,...rest) {
    this.lastCircle = { x,y,r };
    return arc.call(this,x,y,r,...rest);
  };
  proto.fillText = function(text,...rest) {
    if (this.lastCircle && /^\d+$/.test(text)) {
      (this.canvas.painted ??= []).push({ ...this.lastCircle, number: Number(text) });
    }
    return fillText.call(this,text,...rest);
  };
}
function readTruth() {
  const truth = window.__UILENS_DOM_GT__();
  const canvas = document.querySelector("canvas");
  const nodes = [];
  if (canvas) {
    const rect = canvas.getBoundingClientRect();
    const visited = parseInt(document.querySelector(".flow .num").textContent,10);
    for (const { x,y,r,number } of canvas.painted) {
      nodes.push({ role: number <= visited ? "node_visited" : "node_" + number,
        number, x: x + rect.left, y: y + rect.top, r });
    }
    if (nodes.length !== Number(document.querySelector(".flow .num").textContent.split(" ")[2]))
      throw Error("incomplete canvas ground truth");
  }
  return { ...truth, nodes };
}
const hitsNode = (e,n) => e.role === n.role && Math.hypot(e.center[0]-n.x,e.center[1]-n.y) <= n.r;
function score(obs, frame) {
  const { hidden, nodes } = frame;
  const interactive = obs.elements.filter(e => controls.has(e.role));
  return {
    leaked: hidden.filter(g => interactive.some(e => contains(g.bbox,e.center))).length,
    canvasFound: nodes.filter(n => obs.subLensResult?.elements.some(e => hitsNode(e,n))).length,
    screenStates: obs.activeScreenStates, execution: obs.execution,
    subExecution: obs.subLensResult?.execution ?? null,
  };
}

// Resolve the actual AI refs so a repeated name in the foreground cannot count as leakage.
async function ariaLeaks(page, text, hidden) {
  if (!hidden.length) return 0;
  const refs = [...text.matchAll(/^\s*- (?:menuitem|button|link|checkbox|switch|textbox|searchbox|tab)\b.*?\[ref=([\w-]+)\]/gm)];
  assert(refs.length, "no AI control refs");
  const boxes = [];
  for (const [,ref] of refs) {
    const box = await page.locator("aria-ref=" + ref).evaluate(el => {
      if (el.closest("[role=dialog]")) return null;
      const r = el.getBoundingClientRect();
      return [r.left,r.top,r.right,r.bottom];
    });
    if (box) boxes.push(box);
  }
  return hidden.filter(e => boxes.some(b => contains(b,center(e.bbox)))).length;
}

async function walk(ctx, url) {
  const { page, load } = ctx;
  page.setDefaultTimeout(5000);
  await page.addInitScript(recordPaint);
  const go = async query => {
    await load(new URL("/?seed=" + seed + "&" + query,url),viewport);
    await page.addStyleTag({content: ".spinner i { animation: none !important }"});
  };
  const click = async action => {
    const el = page.locator('[data-action="' + action + '"]:visible').first();
    const checked = await el.getAttribute("aria-checked");
    await el.click();
    if (checked !== null) assert.notEqual(await el.getAttribute("aria-checked"),checked);
  };
  const frames = [];
  const snapshot = () => page.locator("body").ariaSnapshot({mode:"ai"});
  async function step(name, intent, expected) {
    const truth = await page.evaluate(readTruth);
    const hidden = truth.elements.filter(e => behind(e) && controls.has(e.role));
    const target = truth.elements.find(e => !behind(e) && e.role === intent.role && e.text === expected);
    assert(target || truth.nodes.some(n => n.role === intent.role), "missing fixture target at " + name);
    const aria = await measure(snapshot);
    const shot = await measure(() => screenshot(page));
    const query = Object.fromEntries(new URL(page.url()).searchParams);
    const row = { step: frames.length+1, name, query, intent, expected,
      pngSha256: createHash("sha256").update(shot.value).digest("hex"), screenshotMs: shot.ms,
      screenStates: truth.screen_states, hiddenControls: hidden.length, canvasNodes: truth.nodes.length,
      playwright: { ms: aria.ms, text: aria.value, leaked: await ariaLeaks(page,aria.value,hidden),
        canvasFound: truth.nodes.filter(n => new RegExp('(?:button|link|menuitem) "' + n.number + '"').test(aria.value)).length } };
    frames.push({ row, hidden, target, nodes: truth.nodes, png: shot.value });
  }
  await go("view=board");
  await snapshot(); // load Playwright's injected script before timing
  await step("Board",primary,"New task");
  await click("modal:task");
  await step("New task dialog",{role:"text_input",rank:0},"What needs doing?");
  await page.locator('[name="task-title"]').fill("Verify release notes");
  await step("Draft entered",close,"Close dialog");
  await click("modal-close");
  await step("Discard draft",nav(4),"Settings");
  await click("view:settings");
  await step("Notification preferences",toggle(0),"Daily digest");
  await click("switch:digest");
  await step("Digest toggled",toggle(1),"Mentions");
  await click("switch:mentions");
  await step("Mentions toggled",primary,"Save changes");
  await click("save");
  await page.locator(".toast.success").waitFor();
  await step("Settings saved",toast,"Changes saved");
  await click("toast-close");
  await step("Notification dismissed",nav(3),"Billing");
  await click("view:billing");
  await step("Billing",{role:"checkbox_toggle"},"Pay automatically");
  await click("switch:autopay");
  await step("Autopay toggled",primary,"Update payment");
  await go("view=billing&error=1");
  await step("Sync error",{role:"icon_button",order:"bottom"},"Edit card");
  await click("modal:project");
  await step("Edit card over error",close,"Close dialog");
  await click("modal-close");
  await step("Back to sync error",{role:"button",rank:0},"Try again");
  await click("error-retry");
  await page.locator(".toast.success").waitFor();
  await step("Retry succeeded",toast,"Everything is synced");
  await click("toast-close");
  await click("view:canvas");
  await step("Release flow",{role:"icon_button",order:"bottom"},"Clear progress");
  await click("flow-clear");
  await step("Progress cleared",{role:"node_1"},"node_1");
  await click("switch:digest");
  await step("Flow notifications toggled",primary,"Run flow");
  await click("flow-run");
  await page.locator(".toast.success").waitFor();
  await step("Flow finished",{role:"node_visited"},"any visited node");
  await click("toast-close");
  await step("Completed trail",nav(2),"Reports");
  await click("view:empty");
  await step("Empty reports",{role:"button",order:"bottom"},"Create report");
  await click("modal:project");
  await step("Report details",close,"Close dialog");
  await click("modal-close");
  await go("view=board&density=compact&theme=slate");
  await step("Compact dark board",primary,"New task");
  await go("view=board&density=compact&theme=slate&loading=inline");
  await step("Inline loading",{role:"button",state:"loading_inline"},"New task");
  assert.equal(frames.length,24);
  return frames;
}

// Capture the raw observation for scoring, but count only the server's actual compact text.
async function connect(execution) {
  let observed;
  const server = createUiLensServer({
    lensDir,
    async loadEngine(dir) {
      const engine = await UiLensEngine.load(dir,{execution,threads});
      return {
        manifest: engine.manifest, close: () => engine.close(),
        async observe(...args) { observed = await engine.observe(...args); return observed; },
      };
    },
  });
  const client = new Client({name:"multiflow",version:"1"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a),server.connect(b)]);
  return {
    close: () => client.close(),
    async run(frame) {
      const response = await client.callTool({ name:"observe_screen",
        arguments:{ imageBase64:frame.png.toString("base64"), format:"compact", boxes:false } });
      assert(!response.isError && response.content[0].type === "text");
      assert.equal(observed.execution,execution,"execution provider fallback");
      assert(!observed.subLensError);
      if (observed.subLensResult) assert.equal(observed.subLensResult.execution,execution);
      return { obs:observed, text:response.content[0].text };
    },
  };
}

async function observe(frames) {
  const arms = {};
  try {
    arms.cpu = await connect("cpu");
    arms.coreml = await connect("coreml");
    let engine;
    arms.sdk = {
      close: () => engine?.close(),
      async run(frame) {
        engine ??= await UiLensEngine.load(lensDir,{threads});
        const obs = await engine.observe(frame.png);
        assert(!obs.subLensError && obs.execution === "cpu");
        return { obs, selection:pick(obs,frame.row.intent) };
      },
    };
    // The first full pass includes model load and both lazy CoreML compiles.
    // Keep each session alive and rotate order on the three warm passes.
    const names = Object.keys(arms);
    const samples = frames.map(() => ({cpu:[], coreml:[], sdk:[]}));
    for (let pass = 0; pass <= repeats; pass++) {
      for (const [i,frame] of frames.entries()) {
        for (let j = 0; j < names.length; j++) {
          const key = names[(j+i+pass)%names.length];
          const sample = await timed(() => arms[key].run(frame));
          if (!pass) frame.row[key] = { coldMs:sample.ms };
          else samples[i][key].push(sample);
        }
      }
    }
    for (const [i,frame] of frames.entries()) {
      for (const key of names) {
        const { value:{obs,text,selection}, ms } = median(samples[i][key]);
        const {row,target,nodes} = frame;
        const result = row[key];
        Object.assign(result,score(obs,frame),{ ms, text, observeMs:round(obs.totalLatencyMs) });
        if (selection) {
          const el = selection.element;
          const targetHit = !!el && (target ? contains(target.bbox,el.center) : nodes.some(n => hitsNode(el,n)));
          const statesMatch = [...row.screenStates].sort().join() === [...obs.activeScreenStates].sort().join();
          Object.assign(result,{tokens:0,targetHit,statesMatch,correct:targetHit && statesMatch,
            center:el?.center ?? null,reason:selection.reason});
        }
      }
    }
  } finally { await Promise.allSettled(Object.values(arms).map(arm => arm.close())); }
}

function tokenize(rows) {
  const outputs = rows.flatMap(r => [r.playwright,r.cpu,r.coreml]);
  const script = `
import json,sys,tiktoken
enc = tiktoken.get_encoding("o200k_base")
print(json.dumps(dict(version=tiktoken.__version__,counts=[
    len(enc.encode(t,disallowed_special=())) for t in json.load(sys.stdin)])))
`;
  const {version,counts} = JSON.parse(execFileSync("trainer/.venv/bin/python",["-c",script],
    {input:JSON.stringify(outputs.map(r => r.text)),encoding:"utf8"}));
  assert.equal(counts.length,outputs.length);
  outputs.forEach((r,i) => { r.tokens = counts[i]; delete r.text; });
  return version;
}

function summarize(rows) {
  const total = fn => round(sum(rows.map(fn)));
  const summary = {
    steps:rows.length, modalSteps:total(r => Number(r.screenStates.includes("modal_dimmed"))),
    hiddenControls:total(r => r.hiddenControls), canvasSteps:total(r => Number(r.canvasNodes > 0)),
    canvasNodes:total(r => r.canvasNodes), screenshotMs:total(r => r.screenshotMs),
  };
  for (const key of ["playwright","cpu","coreml","sdk"]) {
    let cumulative = 0;
    for (const row of rows) {
      const arm = row[key];
      arm.cumulativeTokens = (cumulative += arm.tokens);
      arm.totalMs = round(arm.ms + (key === "playwright" ? 0 : row.screenshotMs));
    }
    const s = summary[key] = {
      tokens:cumulative, leaked:total(r => r[key].leaked), canvasFound:total(r => r[key].canvasFound),
      ms:total(r => r[key].ms), totalMs:total(r => r[key].totalMs),
    };
    if (key !== "playwright") {
      s.coldMs = total(r => r[key].coldMs);
      s.coldTotalMs = round(s.coldMs + summary.screenshotMs);
      s.observeMs = total(r => r[key].observeMs);
    }
  }
  summary.sdk.targetHits = total(r => Number(r.sdk.targetHit));
  summary.sdk.correctSteps = total(r => Number(r.sdk.correct));
  summary.sdk.stepAccuracy = summary.sdk.correctSteps / rows.length;
  const {cpu,coreml} = summary;
  const warmSaving = round(cpu.ms - coreml.ms);
  const firstDeficit = round(coreml.coldMs - cpu.coldMs);
  summary.coremlBreakEven = {
    firstFlowDeficitMs:firstDeficit, warmSavingPerFlowMs:warmSaving,
    estimatedSteps:firstDeficit <= 0 ? rows.length : warmSaving <= 0 ? null :
      Math.ceil(rows.length * (1 + firstDeficit / warmSaving)),
  };
  return summary;
}

let frames;
const demo = await openDemo("webapp-target");
try { await withBrowser(async browser => { frames = await walk(await openDemoPage(browser),demo.url); }); }
finally { await demo.close(); }
await observe(frames);
const steps = frames.map(f => f.row);
const report = {
  benchmark:"multiflow-qa", seed, viewport, lensDir, hardware:"Apple Silicon", threads,
  node:process.version, playwright:capture("playwright/package.json").version,
  tokenizer:"o200k_base", tiktoken:tokenize(steps), repeats,
  notes:[
    "One scripted PulseBoard v1 journey with explicit URL fixtures for initial board, sync failure, dark density and inline loading. Steps score observations, not autonomous task completion.",
    "Playwright uses body.ariaSnapshot({mode:'ai'}). uilens calls observe_screen via in-memory MCP, boxes false. Only returned observation text is tokenized. No prompts, image transport tokens or tool definitions.",
    "ms is snapshot, MCP call or SDK observe plus selection. totalMs adds the shared PNG capture for image arms. Warm timings sum per-step medians. Actions, navigation, scoring, tokenization and connection setup are excluded.",
    "coldMs records the first journey including primary and sub-lens loads. Break-even extrapolates the warm mean saving at this same mix and resolution after the first 24 steps.",
    "Hidden controls follow the a11y benchmark roles, excluding cards and chips. A leak is a background control with an AI ref or a predicted interactive center inside its visible box. Listing does not imply clickability.",
    "Canvas counts are repeated node opportunities. AI requires a numbered control, lens requires a matching node role and center inside the painted circle. Visited nodes use node_visited.",
    "SDK uses CPU and selectTarget, with fixed geometric ranks for ambiguous roles. Correct requires a target center hit and exact screen state set. Ground truth is used only for scoring.",
  ],
  summary:summarize(steps), steps,
};
writeFileSync("runs/bench-multiflow-qa.json", JSON.stringify(report,null,2)+"\n");
console.log(JSON.stringify(report.summary,null,2));
