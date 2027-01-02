#!/usr/bin/env node
// uilens finds the visible controls, the DOM says what they are called. Copy this file into your project.
// Run from anywhere in this repo: node examples/recipes/playwright-dom-labels.mjs
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
// In your own project: import { formatCompactSummary } from "@uilens/runtime";
import { formatCompactSummary } from "../../packages/runtime/dist/index.js";

const BUTTON = "button, [role=button], summary, input:is([type=submit], [type=button], [type=reset], [type=image])";
/** What each lens role can be in the DOM. Add your own roles here; any other role matches every control. */
const SELECTORS = {
  button: BUTTON,
  icon_button: BUTTON,
  modal_close: BUTTON,
  link: "a[href], [role=link]",
  text_input: "input:not([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset], [type=image]), textarea, select, " +
    "[contenteditable]:not([contenteditable=false]), [role=textbox], [role=searchbox], [role=combobox], [role=spinbutton]",
  checkbox_toggle: "input:is([type=checkbox], [type=radio]), [role=checkbox], [role=radio], [role=switch]",
  tab: "[role=tab]",
  menu_item: "[role^=menuitem], [role=option], [role=treeitem]",
  card: "article, [role=article], .card",
  badge_chip: ".badge, .chip, .tag, .pill",
  toast: "[role=alert], [role=status], .toast",
  spinner: "[role=progressbar], .spinner",
};
const ANY_CONTROL = ["button", "link", "text_input", "checkbox_toggle", "tab", "menu_item"].map((role) => SELECTORS[role])
  .concat("[role=slider]").join(", ");

/** What each enrichment was made for, and the latest one per source. Ids restart at `e1`, so old labels would fit new elements. */
const enrichmentMeta = new WeakMap();
const latestByObs = new WeakMap();
const sourceOf = (observation, source) => (source === "sub_lens" ? observation.subLensResult : observation);
function isStale(observation, enrichment) {
  const meta = enrichmentMeta.get(enrichment);
  return !meta || meta.observation !== observation || meta.source !== enrichment.source ||
    latestByObs.get(observation)?.get(meta.source) !== enrichment;
}

/**
 * Looks up the DOM label of each visible element, in one round trip. Call it right after `observe`, on the page and at
 * the scroll position of the screenshot. The observation is not changed, so labels never reach its cache or logs.
 * The result fits only this observation object, not a copy, and a later call for the same source replaces it. So ask for
 * several roles in one call, with `roles`.
 */
export async function enrichWithPlaywright(page, observation, options = {}) {
  const {
    source = "main", role, roles, maxCandidates = 12, includeDisabled = false, includeInputs = false,
    maxLabelChars = 32, minIoU = 0.25, captureScale = "css",
  } = options;
  if (!["main", "sub_lens"].includes(source)) throw new TypeError(`Unknown source: ${source}`);
  if (!["css", "device"].includes(captureScale)) throw new TypeError(`Unknown captureScale: ${captureScale}`);
  for (const [name, value] of Object.entries({ maxCandidates, maxLabelChars })) {
    if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  }

  const startedAt = performance.now();
  const target = sourceOf(observation, source);
  const wanted = role === undefined && !roles ? null : new Set([...(roles ?? []), ...(role === undefined ? [] : [role])]);
  const labels = new Map();
  const unresolved = new Map();
  const items = [];
  // `occludedElements` is left out on purpose: nobody can see or click those.
  for (const el of target?.elements ?? []) {
    if (wanted && !wanted.has(el.role)) continue;
    if (el.states.includes("occluded_behind_modal")) unresolved.set(el.id, "occluded_element");
    else if (!includeDisabled && el.states.includes("disabled")) unresolved.set(el.id, "skipped_disabled");
    else if (!includeInputs && el.role === "text_input") unresolved.set(el.id, "skipped_input");
    else if (items.length >= maxCandidates) unresolved.set(el.id, "capped");
    else items.push({ id: el.id, role: el.role, center: el.center, bbox: el.bbox, selector: SELECTORS[el.role] ?? ANY_CONTROL });
  }

  const { captureMeta, found } = await page.evaluate(readLabels, {
    items, image: (target ?? observation).image, captureScale, minIoU, includeInputs, includeDisabled,
    anyControl: ANY_CONTROL, textInput: SELECTORS.text_input, toggle: SELECTORS.checkbox_toggle,
  });
  for (const { id, reason, kind, text, clickPoint, disabled } of found) {
    if (reason) unresolved.set(id, reason);
    else labels.set(id, { ...truncate(text, maxLabelChars), kind, clickPoint, disabled });
  }
  const enrichment = { source, captureMeta, labels, unresolved, latencyMs: performance.now() - startedAt };
  enrichmentMeta.set(enrichment, { observation, source });
  if (!latestByObs.has(observation)) latestByObs.set(observation, new Map());
  latestByObs.get(observation).set(source, enrichment);
  return enrichment;
}

/** Cuts between whole characters as people see them, so never inside an emoji or a Korean syllable. */
function truncate(text, max) {
  let length = 0;
  for (const { index } of new Intl.Segmenter().segment(text)) {
    if (length++ === max) return { label: text.slice(0, index).trimEnd(), truncated: true };
  }
  return { label: text, truncated: false };
}

/** Runs inside the page, so it must not use anything from module scope. It never reads what people typed. */
function readLabels({ items, image, captureScale, minIoU, includeInputs, includeDisabled, anyControl, textInput, toggle }) {
  const { innerWidth: viewportW, innerHeight: viewportH, scrollX, scrollY, devicePixelRatio: dpr } = window;
  const device = captureScale === "device";
  const sx = device ? image.width / viewportW : 1;
  const sy = device ? image.height / viewportH : 1;
  const sameView = device
    ? sx > 0 && sy > 0 && Math.abs(sx / sy - 1) <= 0.02
    : Math.abs(image.width - viewportW) <= 1 && Math.abs(image.height - viewportH) <= 1;
  // Pinch zoom moves the screenshot away from the coordinates of `elementFromPoint`.
  const usable = sameView && Math.abs((window.visualViewport?.scale ?? 1) - 1) < 0.01;

  /** Parent in the rendered tree, stepping out of shadow roots. */
  const parentOf = (node) => node.assignedSlot ?? node.parentElement ?? node.getRootNode().host ?? null;
  /** `el` and everything around it, out to the top document. */
  function chainOf(el) {
    const chain = [];
    for (let node = el; node; node = parentOf(node) ?? node.ownerDocument.defaultView?.frameElement) chain.push(node);
    return chain;
  }
  const isHidden = (el) => chainOf(el).some((node) => node.matches("[inert], [aria-hidden=true]"));
  /** Covers a disabled fieldset or custom element around the control too. */
  const isDisabled = (el) => chainOf(el).some((node) => node.disabled === true || node.getAttribute("aria-disabled") === "true");

  /** The open modals under `root`, also inside open shadow roots. */
  function modalsIn(root, found = []) {
    for (const el of root.querySelectorAll("*")) {
      if (el.matches("dialog:modal, [aria-modal=true]") && !isHidden(el) &&
        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) found.push(el);
      if (el.shadowRoot) modalsIn(el.shadowRoot, found);
    }
    return found;
  }
  const modalsOf = new Map();
  /** Whether a modal is open in the document of `el`, or in one around it, and `el` is in none of them. */
  function isOutsideModal(el) {
    const chain = chainOf(el);
    return [...new Set(chain.map((node) => node.ownerDocument))].some((doc) => {
      if (!modalsOf.has(doc)) modalsOf.set(doc, modalsIn(doc));
      const modals = modalsOf.get(doc);
      return modals.length > 0 && !modals.some((modal) => chain.includes(modal));
    });
  }

  const isTextInput = (el) => el.matches(textInput) || el.isContentEditable === true;
  const contains = (r, x, y) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;

  /** Whether CSS moves, turns or scales `el` or anything around it in its document. */
  function isTransformed(el) {
    for (let node = el; node; node = parentOf(node)) {
      const style = getComputedStyle(node);
      if (["transform", "rotate", "scale", "translate", "offsetPath"].some((name) => style[name] && style[name] !== "none")) return true;
    }
    return false;
  }

  /** The top element at a point, inside open shadow roots and same-origin frames. `ox, oy` is the origin of its frame. */
  function hitAt(x, y) {
    let [ox, oy] = [0, 0];
    let hit = document.elementFromPoint(x, y);
    const seen = new Set();
    while (hit && !seen.has(hit)) {
      seen.add(hit);
      if (hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint?.(x - ox, y - oy);
        if (inner?.getRootNode() === hit.shadowRoot) hit = inner;
      } else if (/^i?frame$/.test(hit.localName)) {
        const style = getComputedStyle(hit);
        const rect = hit.getBoundingClientRect();
        // The size also gives away other scaling, such as an SVG `viewBox`.
        const resized = Math.abs(rect.width - hit.offsetWidth) > 1 || Math.abs(rect.height - hit.offsetHeight) > 1;
        if (isTransformed(hit) || resized) return { reason: "transformed_iframe" };
        let inner = null;
        try { inner = hit.contentDocument; } catch { /* another origin */ }
        if (!inner) return { reason: "cross_origin_iframe" };
        ox += rect.left + hit.clientLeft + parseFloat(style.paddingLeft);
        oy += rect.top + hit.clientTop + parseFloat(style.paddingTop);
        hit = inner.elementFromPoint(x - ox, y - oy);
      }
    }
    return { hit, ox, oy };
  }

  /** A modal backdrop or another layer over most of the page. */
  function isBackdrop(el, x, y) {
    const { body, documentElement, defaultView: view } = el.ownerDocument;
    if (el === body || el === documentElement) return false;
    const r = el.getBoundingClientRect();
    // A click on `::backdrop` hits its dialog, outside the box of that dialog.
    if (el.matches(":modal") && !contains(r, x, y)) return true;
    const width = Math.min(r.right, view.innerWidth) - Math.max(r.left, 0);
    const height = Math.min(r.bottom, view.innerHeight) - Math.max(r.top, 0);
    return Math.max(0, width) * Math.max(0, height) >= 0.75 * view.innerWidth * view.innerHeight;
  }

  /** Whether `el` is what the lens drew `box` around. A wrapped link is measured by its lines, and by its outline. */
  function fits(el, [x1, y1, x2, y2], iouOnly) {
    const boxArea = (x2 - x1) * (y2 - y1);
    return [[...el.getClientRects()], [el.getBoundingClientRect()]].some((rects) => {
      let [domArea, shared] = [0, 0];
      for (const r of rects) {
        domArea += r.width * r.height;
        shared += Math.max(0, Math.min(r.right, x2) - Math.max(r.left, x1)) * Math.max(0, Math.min(r.bottom, y2) - Math.max(r.top, y1));
      }
      const iou = shared / (domArea + boxArea - shared);
      return iouOnly ? iou >= 0.5 : iou >= minIoU || shared / Math.min(domArea, boxArea) >= 0.5;
    });
  }

  /** The control at the center, or why there is none. Only the top layer counts, never what lies below or beside it. */
  function locate({ selector, box }, x, y) {
    const { hit, ox, oy, reason } = hitAt(x, y);
    if (!hit) return { reason: reason ?? "no_role_match" };
    // What is drawn on a canvas is not in the DOM. Only a control of the same size can name it.
    const surface = /^(canvas|video|embed|object)$/.test(hit.localName);
    if (!surface && !hit.matches(selector) && isBackdrop(hit, x - ox, y - oy)) return { reason: "occluded_hit" };
    let el = null;
    let label = null;
    for (let node = hit; node && !el; node = parentOf(node)) {
      const labeled = node.localName === "label" ? node.control : null;
      if (node.matches(selector)) el = node;
      else if (labeled?.matches(selector)) [el, label] = [labeled, node];
      // A click here goes to this control, so its parent is not what the lens meant.
      else if (labeled || node.matches(anyControl)) return { reason: isHidden(node) ? "occluded_hit" : "other_control" };
    }
    const local = [box[0] - ox, box[1] - oy, box[2] - ox, box[3] - oy];
    // A styled checkbox is often an invisible input next to a drawn label.
    const fit = el && (fits(el, local, surface) || (label !== null && el.matches(toggle) && fits(label, local, surface)));
    if (surface && !fit) return { reason: "canvas" };
    if (isHidden(el ?? hit) || (el && isOutsideModal(el))) return { reason: "occluded_hit" };
    if (!el) return { reason: "no_role_match" };
    if (!fit) return { reason: "no_overlap" };
    const disabled = isDisabled(el);
    return disabled && !includeDisabled ? { reason: "skipped_disabled" } : { el, disabled };
  }

  /** One line without control, bidi or invisible tag characters, which could hide or fake text in a prompt. */
  const clean = (text) => (text ?? "")
    .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\u{E0000}-\u{E007F}]/gu, "")
    .replace(/\s+/g, " ").trim().normalize("NFC");

  /** Text in the rendered tree, without anything a person can edit. `hidden` also reads what is not shown. */
  function textOf(node, { hidden = false, skip = null } = {}) {
    if (node === skip || isTextInput(node) || node.matches("script, style, template, noscript, svg")) return "";
    if (!hidden && node.matches("[aria-hidden=true]")) return "";
    const { display, visibility } = getComputedStyle(node);
    if (!hidden && display === "none") return "";
    const children = node.localName === "slot" ? node.assignedNodes({ flatten: true }) : (node.shadowRoot ?? node).childNodes;
    let text = "";
    for (const child of children) {
      if (child.nodeType === 1) text += textOf(child, { hidden, skip });
      else if (child.nodeType === 3 && (hidden || visibility === "visible")) text += child.data;
    }
    return /^(inline|contents)$/.test(display) && node.localName !== "br" ? text : ` ${text} `;
  }

  function nameOf(el) {
    const input = isTextInput(el);
    if (input && !includeInputs) return { reason: "skipped_input" };
    const ids = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
    // Ids belong to one shadow root, so the document cannot resolve those inside another.
    const referenced = ids.map((id) => el.getRootNode().getElementById(id)).filter(Boolean);
    const around = el.closest("label");
    const captions = el.labels?.length ? [...el.labels] : around && (around.control ?? el) === el ? [around] : [];
    const sources = {
      aria_labelledby: () => referenced.map((node) => clean(node.getAttribute("aria-label")) || textOf(node, { hidden: true })).join(" "),
      aria_label: () => el.getAttribute("aria-label"),
      label_for: () => captions.map((caption) => textOf(caption, { skip: el })).join(" "),
      text: () => textOf(el), // empty for inputs
      placeholder: () => (input ? el.getAttribute("placeholder") : ""),
      title: () => el.getAttribute("title"),
    };
    for (const [kind, read] of Object.entries(sources)) {
      const text = clean(read());
      if (text) return { kind, text };
    }
    return { reason: "empty_label" };
  }

  const found = items.map(({ id, selector, center, bbox }) => {
    if (!usable) return { id, reason: "viewport_mismatch" };
    const [x, y] = [center[0] / sx, center[1] / sy];
    if (!(x >= 0 && y >= 0 && x < viewportW && y < viewportH)) return { id, reason: "out_of_viewport" };
    const box = [bbox[0] / sx, bbox[1] / sy, bbox[2] / sx, bbox[3] / sy];
    const { el, disabled, reason } = locate({ selector, box }, x, y);
    return { id, ...(el ? { ...nameOf(el), clickPoint: [x, y], disabled } : { reason }) };
  });
  return { captureMeta: { captureScale, viewportW, viewportH, scrollX, scrollY, dpr, sx, sy }, found };
}

/**
 * Picks the one element with this role and label, or refuses with a reason. Like `selectTarget`, it never substitutes:
 * a second element whose label is unknown could be the one you meant, so that refuses too. Click `clickPoint`, which is
 * in CSS pixels like `page.mouse`. `element.center` is in screenshot pixels, so at `captureScale: "device"` it is elsewhere.
 */
export function selectLabeledTarget(observation, enrichment, query) {
  const { role, state, text, minScore, allowDisabled = false, allowTruncatedLabel = false, allowUnresolvedCompetitors = false } = query;
  const refuse = (reason) => ({ element: null, clickPoint: null, label: null, kind: null, reason });
  if (isStale(observation, enrichment)) return refuse("stale_enrichment");
  const target = sourceOf(observation, enrichment.source);
  if (!target) return refuse("missing_source");
  if (target.needsFallback) return refuse("needs_fallback");
  if (!role || !text) return refuse("no_criteria");

  const matchesQuery = (el) => el.role === role && (state === undefined || el.states.includes(state));
  if (target.truncated?.some(matchesQuery)) return refuse(`truncated_role:${role}`);
  // The lens can miss that a control is disabled, and the DOM cannot.
  const isDisabled = ({ id, states }) =>
    states.includes("disabled") || enrichment.labels.get(id)?.disabled || enrichment.unresolved.get(id) === "skipped_disabled";
  const eligible = target.elements.filter((el) =>
    matchesQuery(el) && (minScore === undefined || el.score >= minScore) &&
    !el.states.includes("occluded_behind_modal") && (allowDisabled || !isDisabled(el)));
  if (eligible.length === 0) return refuse(`missing_role:${role}`);

  const fold = (value) => value.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  // A copy, because `g` and `y` make `test` move `lastIndex` on the regex of the caller.
  const regex = text instanceof RegExp ? new RegExp(text) : null;
  const test = (value) => {
    if (!regex) return fold(value) === fold(text);
    regex.lastIndex = 0;
    return regex.test(value);
  };
  const matches = [];
  let unknown = 0;
  for (const element of eligible) {
    const entry = enrichment.labels.get(element.id);
    // The rest of a cut label could be anything: "Save" may be "Save as".
    if (!entry || (entry.truncated && !allowTruncatedLabel)) unknown++;
    else if (test(entry.label)) matches.push({ element, entry });
  }
  if (matches.length > 1) return refuse(`ambiguous_label:${role}`);
  if (matches.length === 0) return refuse(`${unknown > 0 ? "unresolved" : "missing"}_label:${role}`);
  if (unknown > 0 && !allowUnresolvedCompetitors) return refuse(`unresolved_competitor:${role}`);
  const [{ element, entry }] = matches;
  return { element, clickPoint: entry.clickPoint, label: entry.label, kind: entry.kind, reason: null };
}

/** `formatCompactSummary` with ` label="..."` up to `maxTotalLabelBytes` of UTF-8 in all. Stale labels are left out. */
export function formatLabeledSummary(observation, enrichment, opts = {}) {
  const { maxTotalLabelBytes = 256, ...format } = opts;
  const lines = formatCompactSummary(observation, format).split("\n");
  const target = isStale(observation, enrichment) ? null : sourceOf(observation, enrichment.source);
  if (!target) return lines.join("\n");
  const first = lines.indexOf(enrichment.source === "sub_lens" ? "  elements:" : "elements:") + 1;
  let bytes = 0;
  for (const [i, { id }] of target.elements.entries()) {
    const entry = enrichment.labels.get(id);
    if (!entry) continue;
    const suffix = ` label=${JSON.stringify(entry.label)}`;
    bytes += Buffer.byteLength(suffix);
    if (bytes > maxTotalLabelBytes) break;
    lines[first + i] += suffix;
  }
  return lines.join("\n");
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { default: assert } = await import("node:assert/strict");
  const { openDemo } = await import("../../packages/capture/dist/demo-server.js");
  const { UiLensEngine, selectTarget } = await import("../../packages/runtime/dist/index.js");
  const { chromium } = createRequire(new URL("../../packages/capture/package.json", import.meta.url))("playwright");

  const demo = await openDemo("webapp-target"); // stands in for your app
  let engine, browser;
  try {
    engine = await UiLensEngine.load(fileURLToPath(new URL("../../runs/webapp-lens", import.meta.url)));
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const see = async () => engine.observe(await page.screenshot({ scale: "css" })); // css pixels == click coordinates

    await page.goto(`${demo.url}/?seed=901&view=board`);
    await page.getByRole("button", { name: "New task" }).click();

    // 1. The dialog has two buttons, and pixels alone cannot say which is which.
    const seen = await see();
    assert.ok(seen.activeScreenStates.includes("modal_dimmed"), "page should be dimmed");
    const { reason } = selectTarget(seen, { role: "button" });
    assert.equal(reason, "ambiguous_role:button");

    // 2. Ask the DOM about those buttons only.
    const enriched = await enrichWithPlaywright(page, seen, { role: "button" });
    console.log(formatLabeledSummary(seen, enriched, { boxes: false }));

    // 3. Exactly one visible button is called "Cancel".
    const cancel = selectLabeledTarget(seen, enriched, { role: "button", text: "Cancel" });
    assert.equal(cancel.reason, null);
    await page.mouse.click(...cancel.clickPoint);
    assert.ok(!(await see()).activeScreenStates.includes("modal_dimmed"), "page should no longer be dimmed");

    console.log(`\nPASS: ${reason} -> clicked "${cancel.label}" (${cancel.kind}), labels read in ${enriched.latencyMs.toFixed(1)} ms`);
  } finally {
    await Promise.allSettled([browser?.close(), engine?.close(), demo.close()]);
  }
}
