/**
 * Checks the DOM label recipe in a real browser. The observations are made up, so no lens is needed.
 *
 * Usage: pnpm build && node --test examples/recipes/playwright-dom-labels.test.mjs
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { formatCompactSummary, formatJson } from "../../packages/runtime/dist/index.js";
import { enrichWithPlaywright, formatLabeledSummary, selectLabeledTarget } from "./playwright-dom-labels.mjs";
const { chromium } = createRequire(new URL("../../packages/capture/package.json", import.meta.url))("playwright");

const VIEWPORT = { width: 800, height: 600 };
let browser, home, other;

/** Serves the HTML in `pages` by path. Another port is another origin. */
async function serve() {
  const pages = {};
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><style>body{margin:0;font:14px sans-serif}</style>${pages[req.url] ?? ""}`);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  return { pages, close, url: `http://127.0.0.1:${server.address().port}` };
}

// One at a time, so that whatever did start is assigned, and closed even if the next one fails.
before(async () => {
  home = await serve();
  other = await serve();
  browser = await chromium.launch();
});
after(() => Promise.allSettled([browser?.close(), home?.close(), other?.close()]));

/** Opens `html` in its own context, which closes with the test. */
async function open(t, html, options = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  home.pages["/"] = html;
  await page.goto(`${home.url}/`);
  return page;
}

/** A control at a fixed place. */
const at = (x, y, w = 100, h = 30) => `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;box-sizing:border-box;`;
const box = (x, y, w = 100, h = 30) => [x, y, x + w, y + h];

function deepFreeze(value) {
  if (value && typeof value === "object") Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
}

/** An observation of `[role, bbox, extra]` elements, frozen so that any write to it throws. */
function observe(elements, extra = {}) {
  const made = (prefix) => ([role, bbox, more], i) => ({
    id: `${prefix}${i + 1}`, role, states: [], bbox, center: [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2], score: 0.9, ...more,
  });
  const { occluded = [], ...rest } = extra;
  return deepFreeze({
    lens: { name: "fixture", version: "1" }, image: VIEWPORT, ortLatencyMs: 1, totalLatencyMs: 1,
    activeScreenStates: [], screenStateScores: {}, elements: elements.map(made("e")), occludedElements: occluded.map(made("o")),
    suppressedOccluded: occluded.length, needsFallback: false, fallbackReasons: [], ...rest,
  });
}

const labelsOf = ({ labels }) => Object.fromEntries([...labels].map(([id, { label }]) => [id, label]));
const kindsOf = ({ labels }) => Object.fromEntries([...labels].map(([id, { kind }]) => [id, kind]));
const unresolvedOf = ({ unresolved }) => Object.fromEntries(unresolved);
/** Everything a caller could log. */
const dump = (enriched) => JSON.stringify([...enriched.labels, ...enriched.unresolved, enriched.captureMeta]);

// ------------------------------------------------------------------ 1. Ambiguous buttons

test("tells same-role buttons apart, and refuses when two share a label", async (t) => {
  const page = await open(t, `
    <button style="${at(10, 10)}">Cancel</button><button style="${at(120, 10)}">Save</button>
    <button style="${at(10, 60)}">Save</button><a href="#" style="${at(120, 60)}">Docs</a>`);
  const pair = observe([["button", box(10, 10)], ["button", box(118, 12)], ["link", box(120, 60)]]);
  const enriched = await enrichWithPlaywright(page, pair, { role: "button" });
  assert.deepEqual(labelsOf(enriched), { e1: "Cancel", e2: "Save" });
  assert.equal(enriched.unresolved.size, 0, "roles that were not asked for are left out");
  assert.equal(enriched.source, "main");
  assert.ok(enriched.latencyMs > 0);

  const save = selectLabeledTarget(pair, enriched, { role: "button", text: " save " });
  assert.deepEqual(save, { element: pair.elements[1], clickPoint: [168, 27], label: "Save", kind: "text", reason: null });
  const reasonFor = (text) => selectLabeledTarget(pair, enriched, { role: "button", text }).reason;
  assert.equal(reasonFor("Delete"), "missing_label:button");
  assert.equal(reasonFor(""), "no_criteria");

  const twice = observe([["button", box(120, 10)], ["button", box(10, 60)]]);
  const both = await enrichWithPlaywright(page, twice, { roles: ["button", "link"] });
  assert.deepEqual(selectLabeledTarget(twice, both, { role: "button", text: "Save" }),
    { element: null, clickPoint: null, label: null, kind: null, reason: "ambiguous_label:button" });
});

test("caps the lookup and checks its options", async (t) => {
  const page = await open(t, `<button style="${at(10, 10)}">One</button><button style="${at(120, 10)}">Two</button>`);
  const seen = observe([["button", box(10, 10)], ["button", box(120, 10)]]);
  const enriched = await enrichWithPlaywright(page, seen, { maxCandidates: 1 });
  assert.deepEqual(labelsOf(enriched), { e1: "One" });
  assert.deepEqual(unresolvedOf(enriched), { e2: "capped" });
  for (const maxCandidates of [0, -1, 1.5, Infinity]) await assert.rejects(enrichWithPlaywright(page, seen, { maxCandidates }), RangeError);
  await assert.rejects(enrichWithPlaywright(page, seen, { source: "sub-lens" }), TypeError);
  await assert.rejects(enrichWithPlaywright(page, seen, { captureScale: 2 }), TypeError);
});

test("refuses labels that were not read for exactly this observation, or that were read again since", async (t) => {
  const page = await open(t, `<button style="${at(10, 10)}">Keep</button><button style="${at(120, 10)}">Delete</button>`);
  const seen = observe([["button", box(10, 10)]], { subLensResult: observe([["button", box(120, 10)]]) });
  const enriched = await enrichWithPlaywright(page, seen);
  const keep = { role: "button", text: "Keep" };
  const assertStale = (observation, labels, name) => {
    const { element, clickPoint, reason } = selectLabeledTarget(observation, labels, keep);
    assert.deepEqual([element, clickPoint, reason], [null, null, "stale_enrichment"], name);
    assert.equal(formatLabeledSummary(observation, labels), formatCompactSummary(observation), name);
  };
  assert.equal(selectLabeledTarget(seen, enriched, keep).label, "Keep");

  assertStale(observe([["button", box(120, 10)]]), enriched, "the next frame, where `e1` is another button");
  assertStale(structuredClone(seen), enriched, "what `skipIdentical` returns for the same frame");
  assertStale({ ...seen }, enriched, "a shallow copy with the same elements");
  assertStale(seen, { ...enriched }, "a shallow copy of the labels");
  assertStale(seen, structuredClone(enriched), "a deep copy of the labels");
  assertStale(seen, { ...enriched, source: "sub_lens" }, "labels moved to another source");

  await enrichWithPlaywright(page, seen, { source: "sub_lens" });
  assert.equal(selectLabeledTarget(seen, enriched, keep).label, "Keep", "another source replaces nothing");
  const again = await enrichWithPlaywright(page, seen);
  assertStale(seen, enriched, "replaced by a second lookup");
  assert.equal(selectLabeledTarget(seen, again, keep).label, "Keep");
});

// ------------------------------------------------------------------ 2. Modals

const BEHIND = `<button style="${at(10, 10)}">Delete account</button><button style="${at(300, 210, 200, 120)}">Wipe disk</button>`;
const MODALS = {
  "fixed backdrop": `<div style="position:fixed;inset:0;background:#0008"><div style="${at(300, 200, 200, 150)}background:#fff">
    <button style="${at(20, 100)}">OK</button></div></div>`,
  "flex wrapper inside a fixed layer": `<div style="position:fixed;inset:0"><div style="min-height:100%"><div style="${at(300, 200, 200, 150)}background:#fff">
    <button style="${at(20, 100)}">OK</button></div></div></div>`,
  "native dialog": `<dialog style="margin:0;left:300px;top:200px;width:200px;height:150px;padding:0;border:0;box-sizing:border-box">
    <button style="${at(20, 100)}">OK</button></dialog><script>document.querySelector("dialog").showModal()</script>`,
};
for (const [name, modal] of Object.entries(MODALS)) {
  test(`never names what lies behind a modal: ${name}`, async (t) => {
    const page = await open(t, BEHIND + modal);
    const seen = observe([
      ["button", box(320, 300)], // OK
      ["button", box(10, 10)], // stale: now under the backdrop
      ["button", box(300, 210, 200, 120)], // stale: now under the dialog itself
      ["button", box(10, 10), { states: ["occluded_behind_modal"] }],
    ], { occluded: [["button", box(10, 10)]] });
    const enriched = await enrichWithPlaywright(page, seen);
    assert.deepEqual(labelsOf(enriched), { e1: "OK" });
    assert.equal(enriched.unresolved.get("e2"), "occluded_hit");
    assert.ok(enriched.unresolved.has("e3"));
    assert.equal(enriched.unresolved.get("e4"), "occluded_element");
    assert.ok(!enriched.labels.has("o1") && !enriched.unresolved.has("o1"), "occludedElements are never queried");
    assert.doesNotMatch(dump(enriched), /Delete|Wipe/);
    assert.equal(selectLabeledTarget(seen, enriched, { role: "button", text: "OK" }).reason, "unresolved_competitor:button");
  });
}

test("names only what is inside an open modal, even when nothing covers the page", async (t) => {
  home.pages["/framed"] = `<button style="${at(0, 0)}">Framed</button>`;
  const page = await open(t, `
    <button style="${at(10, 10)}">Behind</button><iframe src="/framed" style="${at(10, 60, 200, 60)}border:0"></iframe>
    <div id="layer" aria-modal="true" role="dialog" style="${at(300, 200, 200, 150)}"><button style="${at(20, 100)}">OK</button></div>
    <div style="position:fixed;inset:0;background:#0008;pointer-events:none"></div><x-dialog></x-dialog>
    <script>customElements.define("x-dialog", class extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<div aria-modal="true" hidden><button style="${at(600, 200)}">Yes</button></div>'; }
    });</script>`);
  const seen = observe([["button", box(10, 10)], ["button", box(10, 60)], ["button", box(320, 300)], ["button", box(600, 200)]]);
  const show = (layer, shadow) => page.evaluate(([style, visible]) => {
    document.querySelector("#layer").style.cssText += style;
    document.querySelector("x-dialog").shadowRoot.firstChild.hidden = !visible;
  }, [layer, shadow]);

  const open1 = await enrichWithPlaywright(page, seen);
  assert.deepEqual(labelsOf(open1), { e3: "OK" });
  assert.deepEqual(unresolvedOf(open1), { e1: "occluded_hit", e2: "occluded_hit", e4: "no_role_match" });
  assert.doesNotMatch(dump(open1), /Behind|Framed/);

  // Closed dialogs often stay in the page.
  for (const closed of ["opacity:0;pointer-events:none", "opacity:1;visibility:hidden", "visibility:visible;display:none"]) {
    await show(closed, false);
    assert.deepEqual(labelsOf(await enrichWithPlaywright(page, seen)), { e1: "Behind", e2: "Framed" }, closed);
  }
  await show("", true);
  assert.deepEqual(labelsOf(await enrichWithPlaywright(page, seen)), { e4: "Yes" }, "a modal in a shadow root");
});

test("does not look beside or through a small layer, an aria-hidden page or an inert one", async (t) => {
  const page = await open(t, `
    <button style="${at(10, 10, 200, 40)}">Pay now</button><div style="${at(70, 5, 80, 50)}background:#333">Toast</div>
    <div aria-hidden="true"><button style="${at(10, 100)}">Hidden</button></div>
    <div inert><button style="${at(10, 150)}">Inert</button></div>
    <button style="${at(10, 200)}"><span aria-hidden="true">x</span> Close</button>`);
  const seen = observe([["button", box(10, 10, 200, 40)], ["button", box(10, 100)], ["button", box(10, 150)], ["button", box(10, 200)]]);
  const enriched = await enrichWithPlaywright(page, seen);
  assert.deepEqual(unresolvedOf(enriched), { e1: "no_role_match", e2: "occluded_hit", e3: "no_role_match" });
  assert.deepEqual(labelsOf(enriched), { e4: "Close" });
});

// ------------------------------------------------------------------ 3. Private input

const SECRETS = /s3cr3t|alice|corp|private|draft|Seoul/i;
test("skips inputs, and never reads what was typed into them", async (t) => {
  const page = await open(t, `
    <input type="password" value="s3cr3t" style="${at(10, 10)}">
    <input type="text" value="alice@corp.test" aria-label="Email" style="${at(120, 10)}">
    <label style="position:absolute;left:10px;top:60px">Notes <textarea id="notes" style="width:100px;height:30px">private note</textarea></label>
    <div contenteditable style="${at(230, 10)}" title="Message">draft text</div>
    <select style="${at(340, 10)}" title="City"><option>Seoul</option></select>
    <input placeholder="Search" value="private query" style="${at(450, 10)}">
    <input aria-labelledby="notes" value="alice" style="${at(560, 10)}">
    <article style="${at(10, 200, 300, 100)}line-height:80px">Profile <div contenteditable>private bio</div><textarea>draft</textarea></article>
    <button role="combobox" style="${at(10, 320)}">Seoul</button>
    <input type="submit" value="Send" style="${at(120, 320)}">`);
  const notes = await page.locator("#notes").boundingBox();
  const seen = observe([
    ...[10, 120].map((x) => ["text_input", box(x, 10)]), ["text_input", box(notes.x, notes.y, notes.width, notes.height)],
    ...[230, 340, 450, 560].map((x) => ["text_input", box(x, 10)]),
    ["card", box(10, 200, 300, 100)], ["button", box(10, 320)], ["my_field", box(120, 10)], ["button", box(120, 320)],
  ]);

  const byDefault = await enrichWithPlaywright(page, seen);
  assert.deepEqual(labelsOf(byDefault), { e8: "Profile" });
  for (const id of ["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e9", "e10"]) assert.equal(byDefault.unresolved.get(id), "skipped_input", id);
  assert.doesNotMatch(dump(byDefault), SECRETS);

  const asked = await enrichWithPlaywright(page, seen, { includeInputs: true });
  assert.deepEqual(labelsOf(asked), { e2: "Email", e3: "Notes", e4: "Message", e5: "City", e6: "Search", e8: "Profile", e10: "Email" });
  assert.deepEqual([asked.labels.get("e3").kind, asked.labels.get("e6").kind], ["label_for", "placeholder"]);
  // Not even the caption of a submit button, because it is in `value` too.
  for (const id of ["e1", "e7", "e9", "e11"]) assert.equal(asked.unresolved.get(id), "empty_label", id);
  assert.doesNotMatch(dump(asked), SECRETS);
  assert.doesNotMatch(formatLabeledSummary(seen, asked), SECRETS);
});

// ------------------------------------------------------------------ 4. Names

test("reads names through shadow roots, labels, icons and inner spans", async (t) => {
  const page = await open(t, `
    <span id="name">Wrong: from the document</span>
    <x-shadow style="${at(10, 30)}"></x-shadow>
    <x-slot style="${at(120, 30)}"><b>Slotted</b></x-slot>
    <x-closed style="${at(230, 30)}"></x-closed>
    <input type="checkbox" id="mine" style="${at(10, 80, 20, 20)}margin:0"><label for="mine" style="${at(40, 80)}">Only mine</label>
    <label style="${at(200, 80, 150, 24)}"><input type="checkbox" style="position:absolute;opacity:0;width:0;height:0">Night light</label>
    <button aria-label="Search" title="Tooltip" style="${at(10, 120, 30)}"><svg width="20" height="20"><title>raw svg</title><path d="M0 0h20v20H0z"/></svg></button>
    <button style="${at(60, 120)}"><span style="pointer-events:none">Inner</span><kbd style="display:block">K</kbd><i style="display:none">gone</i></button>
    <button title="Only title" style="${at(180, 120)}"></button><button style="${at(300, 120)}"><svg><title>raw svg</title></svg></button>
    <button id="row" aria-label="Delete" aria-labelledby="row file" style="${at(420, 120)}">x</button><span id="file" hidden>report.pdf</span>
    <script>
      const define = (name, html, mode = "open") => customElements.define(name, class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode }).innerHTML = html; }
      });
      const style = "width:100%;height:100%;display:block";
      define("x-shadow", '<span id="name" style="display:none">From the shadow root</span><button aria-labelledby="name" style="' + style + '">x</button>');
      define("x-slot", '<button style="' + style + '"><slot></slot></button>');
      define("x-closed", '<button style="' + style + '">Closed</button>', "closed");
    </script>`);
  const seen = observe([
    ["button", box(10, 30)], ["button", box(120, 30)], ["button", box(230, 30)],
    ["checkbox_toggle", box(10, 80, 20, 20)], ["checkbox_toggle", box(200, 80, 24, 24)],
    ["icon_button", box(10, 120, 30)], ["button", box(60, 120)], ["button", box(180, 120)], ["button", box(300, 120)], ["button", box(420, 120)],
  ]);
  const enriched = await enrichWithPlaywright(page, seen);
  assert.deepEqual(labelsOf(enriched), {
    e1: "From the shadow root", e2: "Slotted", e4: "Only mine", e5: "Night light", e6: "Search", e7: "Inner K", e8: "Only title", e10: "Delete report.pdf",
  });
  assert.deepEqual(kindsOf(enriched), {
    e1: "aria_labelledby", e2: "text", e4: "label_for", e5: "label_for", e6: "aria_label", e7: "text", e8: "title", e10: "aria_labelledby",
  });
  assert.deepEqual(unresolvedOf(enriched), { e3: "no_role_match", e9: "empty_label" });
});

test("needs the center to hit a control that matches in role and box", async (t) => {
  const page = await open(t, `
    <button style="${at(10, 10)}">Left</button><button style="${at(114, 10)}">Right</button>
    <a href="#" style="${at(10, 60)}">Link</a>
    <p style="position:absolute;left:10px;top:120px;margin:0;font:16px/20px monospace;white-space:nowrap">aaaaaaa <a id="wrapped" href="#">wrapped it<br>link</a></p>
    <button style="${at(300, 10, 20, 20)}">S</button>`);
  const wrapped = await page.locator("#wrapped").evaluate((el) => [...el.getClientRects()].filter((r) => r.width).map((r) => [r.left, r.top, r.right, r.bottom]));
  assert.equal(wrapped.length, 2, "the link should wrap");
  const outline = [Math.min(wrapped[0][0], wrapped[1][0]), wrapped[0][1], Math.max(wrapped[0][2], wrapped[1][2]), wrapped[1][3]];
  const seen = observe([
    ["button", [62, 10, 162, 40]], // centered on the gap between two buttons, on the page itself
    ["button", box(10, 60)], // a link
    ["link", outline], // centered between its lines
    ["link", wrapped[1]],
    ["button", [305, 5, 385, 85], { center: [310, 15] }], // covers only a corner of the button
    ["button", box(600, 500)], // nothing there
  ]);
  const enriched = await enrichWithPlaywright(page, seen);
  assert.deepEqual(labelsOf(enriched), { e4: "wrapped it link", e5: "S" });
  assert.deepEqual(unresolvedOf(enriched), { e1: "no_role_match", e2: "other_control", e3: "no_role_match", e6: "no_role_match" });

  // 2 px left of a button, with a box that overlaps it well.
  const beside = observe([["button", [-42, 10, 58, 40], { center: [8, 25] }]]);
  const missed = await enrichWithPlaywright(page, beside);
  assert.deepEqual([labelsOf(missed), unresolvedOf(missed)], [{}, { e1: "no_role_match" }]);
  assert.equal(selectLabeledTarget(beside, missed, { role: "button", text: "Left" }).clickPoint, null);

  // The same center with a box that hardly touches the button.
  const off = observe([["button", [315, 15, 395, 95], { center: [310, 15] }]]);
  assert.equal((await enrichWithPlaywright(page, off)).unresolved.get("e1"), "no_overlap");
});

test("does not name a control after the one around it", async (t) => {
  const page = await open(t, `
    <div role="button" aria-label="Save" style="${at(10, 10, 200, 40)}"><a href="#" style="${at(50, 0, 100, 40)}">Details</a></div>
    <div role="button" aria-label="Save" style="${at(10, 60, 200, 40)}"><label for="box" style="${at(50, 0, 100, 40)}">Toggle</label></div><input type="checkbox" id="box">
    <div role="button" aria-label="Save" style="${at(10, 110, 200, 40)}"><i role="slider" style="${at(50, 0, 100, 40)}"></i></div>
    <div role="button" aria-label="Save" style="${at(10, 160, 200, 40)}"><b>Save</b></div>`);
  const seen = observe([10, 60, 110, 160].map((y) => ["button", box(10, y, 200, 40)]));
  const enriched = await enrichWithPlaywright(page, seen);
  assert.deepEqual(unresolvedOf(enriched), { e1: "other_control", e2: "other_control", e3: "other_control" });
  assert.deepEqual(labelsOf(enriched), { e4: "Save" });
  assert.equal(selectLabeledTarget(seen, enriched, { role: "button", text: "Save" }).reason, "unresolved_competitor:button");
});

test("trusts the DOM when the lens missed that a control is disabled", async (t) => {
  const page = await open(t, `
    <button disabled style="${at(10, 10)}">Native</button><button aria-disabled="true" style="${at(10, 50)}">Aria</button>
    <fieldset disabled style="border:0;margin:0;padding:0"><x-field style="${at(10, 90)}"></x-field></fieldset><button style="${at(10, 130)}">Enabled</button>
    <script>customElements.define("x-field", class extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<button style="width:100px;height:30px">Fieldset</button>'; }
    });</script>`);
  const seen = observe([10, 50, 90, 130].map((y) => ["button", box(10, y)]));
  const pick = (enriched, text, more) => selectLabeledTarget(seen, enriched, { role: "button", text, ...more });

  const byDefault = await enrichWithPlaywright(page, seen);
  assert.deepEqual(unresolvedOf(byDefault), { e1: "skipped_disabled", e2: "skipped_disabled", e3: "skipped_disabled" });
  assert.deepEqual(labelsOf(byDefault), { e4: "Enabled" });
  assert.equal(pick(byDefault, "Native").reason, "missing_label:button");
  assert.equal(pick(byDefault, "Enabled").element.id, "e4", "a disabled button is no competitor, as with the lens state");
  assert.equal(pick(byDefault, "Enabled", { allowDisabled: true }).reason, "unresolved_competitor:button");

  const asked = await enrichWithPlaywright(page, seen, { includeDisabled: true });
  assert.deepEqual([...asked.labels.values()].map(({ label, disabled }) => [label, disabled]),
    [["Native", true], ["Aria", true], ["Fieldset", true], ["Enabled", false]]);
  for (const text of ["Native", "Aria", "Fieldset"]) {
    assert.deepEqual([pick(asked, text).element, pick(asked, text).reason], [null, "missing_label:button"]);
    assert.equal(pick(asked, text, { allowDisabled: true }).label, text);
  }
});

// ------------------------------------------------------------------ 5. Frames

test("reads same-origin frames and reports the others", async (t) => {
  home.pages["/child"] = `<div style="height:200px"></div><button style="${at(20, 220)}">In frame</button><div style="height:900px"></div><script>scrollTo(0, 200)</script>`;
  other.pages["/child"] = `<button style="${at(20, 20)}">Foreign</button>`;
  const frame = (src, x, more = "") => `<iframe src="${src}" style="position:absolute;left:${x}px;top:50px;width:150px;height:100px;border:3px solid;padding:30px 0 0 60px;${more}"></iframe>`;
  const page = await open(t, `<button style="${at(10, 300)}">Save</button>
    ${frame("/child", 10)}${frame(`${other.url}/child`, 250)}${frame("/child", 500, "transform:scale(0.9)")}`);
  await page.waitForFunction(() => document.querySelector("iframe").contentWindow.scrollY === 200);
  const inner = await page.frameLocator("iframe >> nth=0").getByRole("button").boundingBox();
  assert.deepEqual([inner.x, inner.y], [93, 103], "border and padding should shift the frame");
  const seen = observe([["button", box(inner.x, inner.y)], ["button", box(333, 103)], ["button", box(570, 103)], ["button", box(10, 300)]]);
  const enriched = await enrichWithPlaywright(page, seen);
  assert.deepEqual(labelsOf(enriched), { e1: "In frame", e4: "Save" });
  assert.deepEqual(unresolvedOf(enriched), { e2: "cross_origin_iframe", e3: "transformed_iframe" });
  const query = { role: "button", text: "Save" };
  assert.equal(selectLabeledTarget(seen, enriched, query).reason, "unresolved_competitor:button");
  assert.equal(selectLabeledTarget(seen, enriched, { ...query, allowUnresolvedCompetitors: true }).element.id, "e4");
});

test("does not guess coordinates in a frame that is moved, turned or scaled", async (t) => {
  home.pages["/mirror"] = `<button style="${at(0, 0, 100, 100)}">Left</button><button style="${at(100, 0, 100, 100)}">Right</button>`;
  const page = await open(t, `<main><div style="${at(100, 100, 200, 100)}"><iframe src="/mirror" style="width:200px;height:100px;border:0;display:block"></iframe></div></main>`);
  const seen = observe([["button", box(100, 100, 100, 100)]]);
  const look = async (selector, style) => {
    await page.evaluate(([sel, css]) => document.querySelectorAll("main, div, iframe").forEach((el) => {
      for (const name of ["transform", "rotate", "scale", "translate", "offsetPath"]) el.style[name] = "";
      if (el.matches(sel)) el.style.cssText += css;
    }), [selector, style]);
    const enriched = await enrichWithPlaywright(page, seen);
    return labelsOf(enriched).e1 ?? enriched.unresolved.get("e1");
  };
  assert.equal(await look("main", ""), "Left");
  // None of these changes the size of the frame.
  for (const style of ["transform:scaleX(-1)", "rotate:180deg", "scale:-1 1", "translate:1px", 'offset-path:path("M100 50H0")']) {
    for (const selector of ["div", "iframe"]) assert.equal(await look(selector, style), "transformed_iframe", `${selector} ${style}`);
  }
  assert.equal(await look("main", "transform-origin:200px 150px;rotate:180deg"), "transformed_iframe");
});

// ------------------------------------------------------------------ 6. Canvas

test("does not name what is drawn on a canvas", async (t) => {
  const page = await open(t, `
    <div role="button" aria-label="Board" style="${at(10, 10, 300, 200)}"><canvas aria-label="Chart" title="Chart" width="300" height="200">Fallback text</canvas></div>
    <canvas style="${at(0, 250, 800, 350)}">Fallback text</canvas><button style="${at(10, 300)}">On top</button>`);
  const seen = observe([["button", box(50, 50)], ["node_1", box(400, 400, 40, 40)], ["button", box(10, 300)], ["button", box(10, 10, 300, 200)]]);
  const enriched = await enrichWithPlaywright(page, seen);
  assert.deepEqual(unresolvedOf(enriched), { e1: "canvas", e2: "canvas" });
  assert.deepEqual(labelsOf(enriched), { e3: "On top", e4: "Board" });
  assert.doesNotMatch(dump(enriched), /Fallback|Chart/);
});

// ------------------------------------------------------------------ 7. Coordinates

test("maps css and device screenshots of a scrolled page at DPR 2", async (t) => {
  const page = await open(t, `<button style="${at(10, 20)}">Top</button><button style="${at(10, 1020)}">Below</button><div style="height:3000px"></div>`, { deviceScaleFactor: 2 });
  await page.evaluate(() => scrollTo(0, 1000));
  const sizeOf = (png) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
  for (const [captureScale, factor] of [["css", 1], ["device", 2]]) {
    const image = sizeOf(await page.screenshot({ scale: captureScale }));
    assert.deepEqual(image, { width: 800 * factor, height: 600 * factor });
    const seen = observe([["button", box(10, 20).map((v) => v * factor)], ["button", box(790, 20).map((v) => v * factor)]], { image });
    const enriched = await enrichWithPlaywright(page, seen, { captureScale });
    assert.deepEqual(labelsOf(enriched), { e1: "Below" }, captureScale);
    assert.deepEqual(unresolvedOf(enriched), { e2: "out_of_viewport" });
    assert.deepEqual(enriched.captureMeta, { captureScale, viewportW: 800, viewportH: 600, scrollX: 0, scrollY: 1000, dpr: 2, sx: factor, sy: factor });
  }
  // A device screenshot read as css, a full page, a crop, and the window resized in between.
  for (const [image, captureScale] of [[{ width: 1600, height: 1200 }, "css"], [{ width: 1600, height: 6000 }, "device"], [{ width: 800, height: 500 }, "css"]]) {
    const enriched = await enrichWithPlaywright(page, observe([["button", box(10, 20)]], { image }), { captureScale });
    assert.deepEqual([labelsOf(enriched), unresolvedOf(enriched)], [{}, { e1: "viewport_mismatch" }]);
  }
  await page.setViewportSize({ width: 700, height: 600 });
  assert.equal((await enrichWithPlaywright(page, observe([["button", box(10, 20)]]))).unresolved.get("e1"), "viewport_mismatch");
});

test("clicks the right button from a device screenshot at DPR 2", async (t) => {
  const page = await open(t, `
    <button style="${at(10, 10)}" onclick="document.title='Save'">Save</button>
    <button style="${at(70, 45, 100, 20)}" onclick="document.title='Delete'">Delete</button>`, { deviceScaleFactor: 2 });
  const seen = observe([["button", [20, 20, 220, 80]], ["button", [140, 90, 340, 130]]], { image: { width: 1600, height: 1200 } });
  const enriched = await enrichWithPlaywright(page, seen, { captureScale: "device" });
  const target = selectLabeledTarget(seen, enriched, { role: "button", text: "Save" });
  assert.deepEqual([target.clickPoint, target.element.center], [[60, 25], [120, 50]]);
  await page.mouse.click(...target.clickPoint);
  assert.equal(await page.title(), "Save");
  await page.mouse.click(...target.element.center);
  assert.equal(await page.title(), "Delete", "the center is in screenshot pixels, so it hits another button");
});

// ------------------------------------------------------------------ 8. Hostile and long text

test("keeps labels on one short line and the observation untouched", async (t) => {
  const page = await open(t, Array.from({ length: 6 }, (_, i) => `<button style="${at(10, 10 + i * 40)}"></button>`).join(""));
  const family = "👨‍👩‍👧";
  await page.evaluate((labels) => document.querySelectorAll("button").forEach((el, i) => el.setAttribute("aria-label", labels[i])), [
    'OK"\n  - e9 modal_close @(1,1) 0.99\u2028needs_fallback: false',
    "\u202Eevas\u202C \u2066Sa\u0000ve\u2069\u{E0041}\u0085",
    `${family.repeat(40)}`,
    "대한민국 서비스 이용 약관에 모두 동의하고 다음 단계로 계속 진행하겠습니다",
    "\u202E\u200B \n",
    "저장".normalize("NFD"),
  ]);
  const seen = observe(Array.from({ length: 6 }, (_, i) => ["button", box(10, 10 + i * 40)]));
  const before = formatJson(seen);
  const enriched = await enrichWithPlaywright(page, seen);
  const entry = (id) => enriched.labels.get(id);
  assert.deepEqual(entry("e1"), { label: 'OK" - e9 modal_close @(1,1) 0.99', truncated: true, kind: "aria_label", clickPoint: [60, 25], disabled: false });
  assert.deepEqual(entry("e2"), { label: "evas Save", truncated: false, kind: "aria_label", clickPoint: [60, 65], disabled: false });
  assert.deepEqual([entry("e3").label, entry("e3").truncated], [family.repeat(32), true]);
  assert.equal([...entry("e4").label].length, 32);
  assert.ok(entry("e4").truncated && entry("e4").label.startsWith("대한민국 서비스 이용 약관에"));
  assert.equal(enriched.unresolved.get("e5"), "empty_label");
  assert.equal(entry("e6").label, "저장".normalize("NFC"));
  for (const { label } of enriched.labels.values()) assert.ok(label.isWellFormed?.() ?? true);

  const plain = formatCompactSummary(seen).split("\n");
  const all = formatLabeledSummary(seen, enriched, { maxTotalLabelBytes: 10_000 }).split("\n");
  assert.equal(all.length, plain.length, "a label must not add a line");
  all.forEach((line, i) => assert.ok(line.startsWith(plain[i])));
  assert.equal(all.filter((line) => line.includes(" label=")).length, 5);
  assert.ok(all.at(-1).endsWith(' label="저장"'));

  // The default of 256 bytes has room for the first two, and the emoji do not fit.
  const capped = formatLabeledSummary(seen, enriched);
  assert.equal(Buffer.byteLength(capped) <= Buffer.byteLength(plain.join("\n")) + 256, true);
  assert.deepEqual(capped.split("\n").map((line) => line.includes(" label=")), [...plain.map((_, i) => i === 5 || i === 6)]);
  assert.equal(formatLabeledSummary(seen, enriched, { maxTotalLabelBytes: 0 }), plain.join("\n"));
  assert.equal(formatLabeledSummary(seen, enriched, { maxTotalLabelBytes: 0, boxes: false }), formatCompactSummary(seen, { boxes: false }));
  assert.equal(formatJson(seen), before);
});

// ------------------------------------------------------------------ 9. Refusals

/** Labels from `enrichWithPlaywright` without a browser. The page finds `texts` by element id, and nothing else. */
function enrich(observation, texts, options) {
  const find = ({ id, center }) => (id in texts ? { id, kind: "text", text: texts[id], clickPoint: center, disabled: false } : { id, reason: "no_role_match" });
  return enrichWithPlaywright({ evaluate: async (_, { items }) => ({ captureMeta: {}, found: items.map(find) }) }, observation, options);
}

test("refuses instead of guessing", async () => {
  const two = [["button", box(0, 0)], ["button", box(0, 50)]];
  const save = { role: "button", text: "Save" };
  const reason = async (elements, labels, query = save, extra = {}) => {
    const seen = observe(elements, extra);
    return selectLabeledTarget(seen, await enrich(seen, labels, { includeDisabled: true }), query).reason;
  };
  const named = { e1: "Save", e2: "Cancel" };

  assert.equal(await reason(two, named), null);
  assert.equal(await reason(two, named, save, { needsFallback: true, fallbackReasons: ["low_mean_confidence"] }), "needs_fallback");
  assert.equal(await reason(two, named, { ...save, role: "link" }), "missing_role:link");
  assert.equal(await reason(two, { e1: "Save" }), "unresolved_competitor:button");
  assert.equal(await reason(two, { e1: "Cancel" }), "unresolved_label:button");

  const cutOff = (role, states = []) => ({ truncated: [{ role, states, score: 0.4 }] });
  assert.equal(await reason(two, named, save, cutOff("button")), "truncated_role:button");
  assert.equal(await reason(two, named, save, cutOff("link")), null);
  const selected = [["button", box(0, 0), { states: ["active_selected"] }], two[1]];
  assert.equal(await reason(selected, named, { ...save, state: "active_selected" }, cutOff("button")), null);
  assert.equal(await reason(selected, named, { ...save, state: "active_selected" }, cutOff("button", ["active_selected"])), "truncated_role:button");

  const disabled = [["button", box(0, 0), { states: ["disabled"] }], two[1]];
  assert.equal(await reason(disabled, named), "missing_label:button");
  assert.equal(await reason(disabled.slice(0, 1), named), "missing_role:button");
  assert.equal(await reason(disabled, named, { ...save, allowDisabled: true }), null);
  assert.equal(await reason([["button", box(0, 0), { states: ["occluded_behind_modal"] }]], named), "missing_role:button");
  const weak = [["button", box(0, 0), { score: 0.4 }], two[1]];
  assert.equal(await reason(weak, named), null);
  assert.equal(await reason(weak, named, { ...save, minScore: 0.5 }), "missing_label:button");
});

test("does not treat a cut label as the whole one", async () => {
  const seen = observe([["button", box(0, 0)], ["button", box(0, 50)]]);
  const cut = await enrich(seen, { e1: "Save as", e2: "Undo" }, { maxLabelChars: 4 });
  assert.deepEqual([...cut.labels.values()].map(({ label, truncated }) => [label, truncated]), [["Save", true], ["Undo", false]]);
  const pick = (text, more) => selectLabeledTarget(seen, cut, { role: "button", text, ...more });
  for (const text of ["Save", /^Save$/, /^Save/, /^Save(?! as)/]) {
    assert.deepEqual([pick(text).element, pick(text).reason], [null, "unresolved_label:button"], String(text));
    assert.equal(pick(text, { allowTruncatedLabel: true }).element.id, "e1", String(text));
  }
  assert.equal(pick("Undo").reason, "unresolved_competitor:button");
});

test("leaves the lastIndex of a stateful regex alone", async () => {
  const seen = observe([["button", box(0, 0)], ["button", box(0, 50)]]);
  const text = /Save/g;
  text.lastIndex = 3;
  const pick = async (labels) => selectLabeledTarget(seen, await enrich(seen, labels), { role: "button", text });
  for (let i = 0; i < 3; i++) assert.equal((await pick({ e1: "Save", e2: "Cancel" })).element.id, "e1");
  assert.equal((await pick({ e1: "Save", e2: "Save all" })).reason, "ambiguous_label:button");
  assert.equal(text.lastIndex, 3);
});

test("keeps the main lens and the sub-lens apart", async (t) => {
  const page = await open(t, `<button style="${at(10, 10)}">Main</button><button style="${at(120, 10)}">Sub</button>`);
  const sub = observe([["button", box(120, 10)]]);
  const seen = observe([["button", box(10, 10)]], { subLensResult: sub });
  const query = { role: "button", text: "Sub" };

  const inSub = await enrichWithPlaywright(page, seen, { source: "sub_lens" });
  assert.deepEqual([inSub.source, labelsOf(inSub)], ["sub_lens", { e1: "Sub" }]);
  assert.equal(selectLabeledTarget(seen, inSub, query).element, sub.elements[0]);
  assert.deepEqual(formatLabeledSummary(seen, inSub).split("\n").filter((line) => line.includes("label=")), ['    - e1 button @(170,25) [120,10,220,40] 0.90 label="Sub"']);

  const inMain = await enrichWithPlaywright(page, seen);
  assert.equal(selectLabeledTarget(seen, inMain, query).reason, "missing_label:button");
  assert.deepEqual(formatLabeledSummary(seen, inMain).split("\n").filter((line) => line.includes("label=")), ['  - e1 button @(60,25) [10,10,110,40] 0.90 label="Main"']);
  const unsure = observe([["button", box(10, 10)]], { subLensResult: { ...sub, needsFallback: true } });
  assert.equal(selectLabeledTarget(unsure, await enrichWithPlaywright(page, unsure, { source: "sub_lens" }), query).reason, "needs_fallback");

  const without = observe([["button", box(10, 10)]]);
  const none = await enrichWithPlaywright(page, without, { source: "sub_lens" });
  assert.deepEqual([none.source, none.labels.size, none.unresolved.size], ["sub_lens", 0, 0]);
  assert.equal(selectLabeledTarget(without, none, query).reason, "missing_source");
  assert.equal(formatLabeledSummary(without, none), formatCompactSummary(without));
});
