import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { labelPage } from "../label-page.js";
import type { DatasetElement, ElementState, PageGroundTruth, ScreenState, WebappRole } from "../types.js";

// `labelPage` takes many shortcuts. `referenceLabelPage`, at the end of this file, is the version from
// before them. Both have to label every page the same. A change to what `labelPage` is meant to return
// has to be made in both.

/** Fuzzed pages to compare. Raise it for a longer search: `UILENS_PARITY_PAGES=5000`. */
const FUZZ_PAGES = Number(process.env.UILENS_PARITY_PAGES ?? 240);
const FUZZ_START = Number(process.env.UILENS_PARITY_START ?? 0);
const TABS = 4;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(() => browser.close());

type Compared = { expected: PageGroundTruth; actual: PageGroundTruth; nodes: number };

async function openTab() {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  return {
    close: () => page.close(),
    /** Label one page twice in a single task, so nothing can move in between. */
    async compare(html: string): Promise<Compared> {
      await page.setContent(`<!doctype html>${html}`);
      return page.evaluate<Compared>(
        `({ expected: (${referenceLabelPage})(), actual: (${labelPage})(), nodes: document.querySelectorAll("*").length })`,
      );
    },
  };
}

async function compareOne(html: string): Promise<Compared> {
  const tab = await openTab();
  try {
    return await tab.compare(html);
  } finally {
    await tab.close();
  }
}

const repeat = (count: number, html: (index: number) => string) => Array.from({ length: count }, (_, index) => html(index)).join("");
const shadow = (host: string, html: string, light = "") =>
  `<div id="${host}">${light}</div><script>document.getElementById("${host}").attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(html).replaceAll("</", "<\\/")}</script>`;

const STYLE = `<style>
  body { font: 13px sans-serif }
  .grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px }
  .card { border: 1px solid #ccc; border-radius: 8px; padding: 6px; background: #fff }
  .dense { display: flex; flex-wrap: wrap; gap: 2px }
  .dense button { font-size: 9px; padding: 0 2px; height: 16px }
</style>`;
const card = (i: number) => `<article class="card"><h3>Card ${i}</h3><p>Some <b>text</b></p><span class="badge">new</span>
  <a href="#${i}">Open</a><button>Buy ${i}</button><label><input type="checkbox" ${i % 2 ? "checked" : ""}> On</label></article>`;
const cards = (count: number) => `${STYLE}<div class="grid">${repeat(count, card)}</div>`;
const modal = `<div role="dialog" aria-modal="true" style="position:fixed;inset:150px 200px;background:#fff">
  <button aria-label="Close" style="width:30px;height:30px"><svg width="10" height="10"></svg></button><input placeholder="Name"><button>Save</button></div>`;
const overlay = (color: string) => `<div style="position:fixed;inset:0;background:${color}"></div>`;
const picker = `<div role="dialog" aria-modal="true" style="width:170px;height:34px"><button title="red" style="width:22px;height:22px"></button><button title="blue" style="width:22px;height:22px"></button></div>`;
const image = `src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA="`;

/** Each has at least one element or screen state, so an empty page cannot pass by accident. */
const SCENARIOS: [name: string, html: string, minNodes?: number][] = [
  ["a small page", cards(4)],
  ["a medium page", cards(60), 500],
  ["a large page under a translucent overlay and a modal", cards(450) + overlay("rgba(0,0,0,.5)") + modal, 4000],
  ["a large page under an opaque overlay and a modal", cards(450) + overlay("#222") + modal, 4000],
  ["a large page under <dialog>", `${cards(450)}<style>dialog::backdrop{background:rgba(0,0,0,.5)}</style><dialog id="d">${card(1)}</dialog><script>d.showModal()</script>`, 4000],
  ["a dense page", `${STYLE}<div class="dense">${repeat(900, (i) => `<button><span><i>${i}</i></span></button>`)}</div>${cards(260)}`, 5000],
  ["60 wrappers around every control", `${STYLE}<div class="dense">${repeat(90, (i) => `${"<div>".repeat(60)}<button>b${i}</button>${"</div>".repeat(60)}`)}</div>`, 5400],
  ["a page scrolled halfway", `${cards(200)}<script>scrollTo(0, 900)</script>`],
  ["shadow roots, slots and roots inside them", STYLE + shadow("a", `<style>:host{display:block}</style><button>Shadow</button><slot></slot><section><slot name="s"></slot></section><div id="in"></div>`, `<button>Slotted</button><a href="#" slot="s">Named</a>`)
    + `<script>const inner = a.shadowRoot.getElementById("in").attachShadow({ mode: "open" }); inner.innerHTML = '<button aria-busy="true">Nested</button><input type="checkbox">'</script>`],
  ["a modal in a shadow root", cards(20) + shadow("h", `${overlay("rgba(0,0,0,.4)")}${modal}`)],
  ["popovers", `${cards(20)}<div style="opacity:0;overflow:hidden;height:0"><div id="p" popover><button>In</button></div></div><script>p.showPopover()</script>`],
  ["an inert page around a modal", `<main inert>${cards(10)}<dialog id="d"><button>In</button></dialog></main><script>d.showModal()</script>`],
  ["an inert page around a popover", `<main inert>${cards(10)}<div id="d" popover><button>In</button></div></main><script>d.showPopover()</script>`],
  ["fixed elements in clipped parents", `<div style="overflow:hidden;width:50px;height:50px"><button style="position:fixed;left:200px;top:90px">Out</button><div style="position:fixed;left:200px;top:200px;overflow:hidden;width:80px;height:40px"><button style="width:300px;height:40px">Cut</button></div></div>`],
  // The first four multiply to 0.1, the others to just less.
  ["opacity just around the limit", [[0.5, 0.4, 0.5], [0.2, 0.5, 1], [1, 0.4, 0.25], [0.8, 0.5, 0.25], [0.7, 0.142857, 1], [0.33, 0.303, 1]].map(([a, b, c]) => `<div style="opacity:${a}"><div style="opacity:${b}"><button style="opacity:${c}">x</button></div></div>`).join("")],
  ["scroll containers", `<div id="s" style="overflow:auto;height:120px;width:300px">${repeat(30, (i) => `<div><button>Row ${i}</button><a href="#">Link</a></div>`)}</div><script>s.scrollTop = 57</script>`],
  ["styled checkboxes", `<style>.x{position:absolute;opacity:0}</style>${repeat(4, (i) => `<p><input class="x" type="checkbox" id="c${i}" ${i ? "checked" : ""}><label for="c${i}">Pick ${i}</label></p>`)}<input type="radio" id="r" style="display:none"><label for="r">Radio</label>`],
  ["spinners and busy buttons", `<button><span class="spinner"></span>Saving</button><button aria-busy="true">Wait</button><div role="progressbar" style="width:40px;height:40px"></div><div class="btn-loader" style="width:30px;height:30px"></div>`],
  ["turned spinners", `<div class="spinner" style="width:88px;height:88px;transform:rotate(45deg)"></div><div style="zoom:1.5;rotate:20deg;width:200px"><svg class="loader" width="40" height="40" style="scale:.8 .6;transform:rotate(30deg)"><circle class="spinner" cx="20" cy="20" r="12" style="transform:rotate(9deg)"/></svg></div>
    <div class="spinner" style="display:none;transform:translate(-50%) rotate(45deg)"></div><span class="spinner" style="transform:rotate(45deg)">Wait</span>
    <div style="transform:scale(2,1);transform-origin:0 0;width:80px"><div class="spinner" style="width:80px;height:80px;transform:rotate(45deg)"></div></div>`],
  ["a full page spinner", `${cards(6)}<div style="position:fixed;inset:0;background:rgba(255,255,255,.7)"><div class="spinner" style="width:40px;height:40px"></div></div>`],
  ["toasts and an empty one", `${cards(6)}<div role="status" style="position:fixed;right:10px;bottom:10px;background:#333;color:#fff;padding:10px">Saved</div><div class="toast" style="position:fixed;left:10px;bottom:10px;width:90px;height:30px"></div><p role="status">Inline</p>`],
  ["an error banner", `<div role="alert" style="background:#fdd;padding:20px">It failed</div>${cards(6)}`],
  ["a canvas", `<canvas width="600" height="300"></canvas><button>Tool</button>`],
  ["an empty state", `<div class="empty-state" style="padding:60px">Nothing here <button>Create</button></div>`],
  ["an icon next to a character", `<button style="width:30px;height:30px"><svg width="10" height="10"></svg>K</button><button style="width:30px;height:30px">K</button><button title="Menu" style="width:30px;height:30px"></button>`],
  // Where elementFromPoint and the first of elementsFromPoint are different elements:
  ["an image map", `<map name="m"><area shape="rect" coords="0,0,200,200" href="#"></map><button><img usemap="#m" width="200" height="100" ${image}></button>`],
  ["a 3D scene", `<div style="transform-style:preserve-3d;position:relative;height:200px"><button style="position:absolute;inset:0;background:red;transform:translateZ(50px)">Near</button><button style="position:absolute;inset:0;background:blue;transform:translateZ(10px)">Far</button></div>`],
  ["text in display: contents over a control", `<button style="position:absolute;left:0;top:0;width:200px;height:40px">Under</button><div role="tab" style="display:contents">${"text ".repeat(80)}</div>`],
  ["an inline color picker with aria-modal", `${cards(6)}<div style="position:fixed;left:10px;top:10px;background:#fff">${picker}<button>Undo</button></div>`],
  ["an inline color picker below a modal", `${cards(6)}<div style="position:fixed;left:10px;top:10px;background:#fff">${picker}</div>${overlay("rgba(0,0,0,.5)")}${modal}`],
  ["hidden switches with labels", `<style>.hide{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);padding:0;border:0}</style>
    <button class="hide" role="switch" id="s1"></button><label for="s1"><span style="display:block">Wifi</span><i style="display:inline-block;width:48px;height:24px;background:#080"></i></label>
    <button class="hide" role="switch" id="s2"></button><label for="s2" style="display:block;background:#eee">Bluetooth</label>
    <label title="Thin" style="display:inline-block;width:32px;height:32px"><input type="radio" style="opacity:0"></label><button role="switch" style="opacity:0">Bare</button>`],
  ["classes with a prefix", `<span class="cds--tag"><span class="cds--tag__label">Beta</span></span><div class="cds--loading" style="width:40px;height:40px"><svg><title>Loading your account settings</title></svg></div>
    <div class="ant-card ant-card-loading" style="width:90px;height:90px"></div><button class="my-loading">Go</button><div class="app-loading" style="width:90px;height:90px"><i class="cds--loading" style="display:block;width:20px;height:20px"></i></div>`],
  ["text that sticks out of its box", `<button style="display:block;width:300px;height:60px">Under</button><a href="#" style="display:block;background:#fff;height:1px;margin-top:-50px;font-size:40px;line-height:50px">Overflowing</a>`],
];

/** Pages that no person would write, to reach combinations nobody thought of. Same seed, same page. */
function fuzzPage(seed: number): string {
  let state = Math.imul(seed + 1, 2654435761);
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const chance = (p: number) => random() < p;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const px = (min: number, max: number) => `${(min + random() * (max - min)).toFixed(pick([0, 1, 2]))}px`;

  const style = (): string => {
    const css: string[] = [];
    const maybe = (p: number, rule: () => string) => {
      if (chance(p)) css.push(rule());
    };
    maybe(0.45, () => `background:${pick(["red", "#fff", "rgba(0,0,255,.5)", "rgba(0,0,0,.95)", "color(srgb 1 0 0 / .4)", `url(data:,)`])}`);
    maybe(0.35, () => `width:${px(15, 320)}`);
    maybe(0.35, () => `height:${px(8, 200)}`);
    maybe(0.3, () => `padding:${px(0, 14)}`);
    maybe(0.2, () => `margin:${px(-15, 12)}`);
    maybe(0.15, () => `border:${px(0, 4)} solid`);
    maybe(0.25, () => `position:${pick(["relative", "absolute", "fixed", "sticky"])};left:${px(-10, 500)};top:${px(-10, 400)}`);
    maybe(0.1, () => `z-index:${pick([-1, 0, 1, 5])}`);
    maybe(0.1, () => `opacity:${pick([0, 0.05, 0.3, 0.32, 0.5, 0.89, 0.95])}`);
    maybe(0.15, () => `overflow:${pick(["hidden", "auto", "scroll", "clip", "hidden visible"])}`);
    maybe(0.1, () => `transform:${pick(["rotate(7deg)", "scale(1.13)", "translate(3.3px,2.7px)", "rotateY(30deg)", "translateZ(20px)"])}`);
    maybe(0.04, () => pick(["scale:.8", "rotate:12deg", "zoom:1.1", "columns:2", "float:left", "filter:blur(1px)", "perspective:300px", "clip-path:inset(10% 20%)"]));
    maybe(0.04, () => "transform-style:preserve-3d");
    maybe(0.35, () => `display:${pick(["block", "inline-block", "inline", "flex", "grid", "inline-flex", "table", "flow-root", "contents", "none"])}`);
    maybe(0.06, () => `pointer-events:${pick(["none", "auto"])}`);
    maybe(0.04, () => `visibility:${pick(["hidden", "visible"])}`);
    maybe(0.12, () => `border-radius:${pick([px(2, 60), "50%", "999px", "20px 3px"])}`);
    return css.join(";");
  };

  const TAGS = [
    "div", "div", "div", "div", "span", "p", "section", "ul", "li", "label", "fieldset", "h3",
    "button", "button", "button", "a href='#'", "a", "article", "summary", "input", "input", "select", "textarea", "img", "svg", "canvas",
    "div role=button", "div role=tab", "div role=menuitem", "div role=checkbox aria-checked=true", "div role=textbox", "div role=alert", "div role=status",
    "div role=progressbar", "div role=none", "div contenteditable", "div class='Card'", "span class='badge x'", "span class='chip'", "div class='my-toast'",
    "i class='spinner'", "div class='page-loader big'", "div class='empty-state'", "div aria-modal=true", "div aria-busy=true",
    "button role=switch", "span class='cds--tag'", "div class='cds--loading'", "div aria-hidden=true",
  ];
  let ids = 0;
  let shadows = 0;
  const node = (depth: number): string => {
    const tag = pick(TAGS);
    const name = tag.split(" ")[0]!;
    const id = `n${ids++}`;
    const flags = [
      chance(0.05) && "disabled", chance(0.03) && "inert", chance(0.04) && "aria-disabled=true", chance(0.04) && "aria-busy=true", chance(0.05) && "aria-selected=true",
      chance(0.04) && "aria-current=page", chance(0.06) && `aria-label='${pick(["Close", "x", "Name", ""])}'`, chance(0.04) && `aria-labelledby='n1 n${ids}'`, chance(0.05) && "title=Tip",
    ].filter(Boolean).join(" ");
    const start = `<${tag} id=${id} ${flags} style="${style()}"`;
    if (name === "input") return `${start} type=${pick(["text", "checkbox", "radio", "button", "submit", "range", "hidden", "image"])} ${chance(0.4) ? "checked" : ""} value=Go>${chance(0.3) ? `<label for=${id}>For ${id}</label>` : ""}`;
    if (tag === "button role=switch" && chance(0.6)) return `${start}></button><label for=${id} style="${style()}" ${chance(0.3) ? "title=Thin" : ""}>${pick(["", "On", "<b style='display:block'>Wifi</b><i></i>"])}</label>`;
    if (name === "img") return `${start} ${image} alt=Picture ${chance(0.3) ? "usemap=#map" : ""}>`;
    if (name === "svg") return `${start}><rect width="60" height="40"/><g><circle cx="60" cy="60" r="30"/></g><text y="20">svg</text></svg>`;
    if (name === "select") return `${start}><option>One</select>`;
    if (name === "textarea" || name === "canvas") return `${start}></${name}>`;
    const text = () => pick(["", "x", "Close", "some text", "lorem ipsum dolor sit amet "]);
    const children = depth > 5 ? 0 : Math.floor(random() * 4);
    let inner = text();
    for (let i = 0; i < children; i++) inner += node(depth + 1) + (chance(0.3) ? text() : "");
    if (name === "div" && chance(0.08)) {
      const content = `${node(depth + 2)}<slot></slot>${chance(0.4) ? `<section style="${style()}"><slot name="s">fallback</slot></section>` : ""}`;
      shadows++;
      return `${start} data-shadow="${encodeURIComponent(content)}">${inner}<b slot="s">named</b></div>`;
    }
    return `${start}>${inner}</${name}>`;
  };

  let html = chance(0.1) ? `<body style="${style().replaceAll("display:none", "")}">` : "";
  // Real pages nest deeply, and have a lot of ordinary content next to the odd.
  const depth = chance(0.15) ? 60 : 0;
  html += "<div>".repeat(depth) + repeat(5 + Math.floor(random() * 5), () => node(0)) + "</div>".repeat(depth);
  if (chance(0.3)) html += cards(6);
  if (chance(0.15)) html += overlay(pick(["rgba(0,0,0,.5)", "#444", "transparent"]));
  if (chance(0.15)) html += modal;
  const top = pick(["dialog", "popover", "", ""]);
  if (top) {
    const backdrop = pick(["", "", "background:rgba(0,0,0,.5)", "pointer-events:none", "inset:20%", "transform:scale(.5)", "display:none"]);
    html += `<style>#top::backdrop{${backdrop}}</style><div ${chance(0.3) ? "inert" : ""} style="${style()}">`;
    html += `<${top === "dialog" ? "dialog" : "div popover"} id="top" style="${style()}">text${node(3)}${node(2)}</${top === "dialog" ? "dialog" : "div"}></div>`;
  }
  html += `<map name="map"><area shape="rect" coords="0,0,90,90" href="#"></map><script>
    ${shadows ? `for (let host; (host = [...document.querySelectorAll("[data-shadow]")].find((el) => !el.shadowRoot)); ) host.attachShadow({ mode: "open" }).innerHTML = decodeURIComponent(host.dataset.shadow);
    for (const host of document.querySelectorAll("[data-shadow]")) for (const el of host.shadowRoot.querySelectorAll("[data-shadow]")) el.attachShadow({ mode: "open" }).innerHTML = decodeURIComponent(el.dataset.shadow);` : ""}
    ${top === "dialog" ? "top_.showModal()" : top ? "top_.showPopover()" : ""}
    ${chance(0.2) ? `scrollTo(0, ${Math.floor(random() * 300)})` : ""}
  </script>`;
  return html.replace("<script>", `<script>const top_ = document.getElementById("top");`);
}

describe("labelPage and the version without shortcuts", () => {
  it.concurrent.each(SCENARIOS)("agree on %s", async (_, html, minNodes = 0) => {
    const { expected, actual, nodes } = await compareOne(html);
    expect(nodes).toBeGreaterThanOrEqual(minNodes);
    expect(expected.elements.length + expected.screen_states.length).toBeGreaterThan(0);
    expect(actual).toEqual(expected);
  });

  it(`agree on ${FUZZ_PAGES} fuzzed pages`, { timeout: 60_000 + FUZZ_PAGES * 500 }, async () => {
    const mismatches: number[] = [];
    const roles = new Set<string>();
    const states = new Set<string>();
    let elements = 0;
    let next = FUZZ_START;
    await Promise.all(Array.from({ length: TABS }, async () => {
      const tab = await openTab();
      while (next < FUZZ_START + FUZZ_PAGES) {
        const seed = next++;
        const { expected, actual } = await tab.compare(fuzzPage(seed));
        elements += expected.elements.length;
        for (const element of expected.elements) {
          roles.add(element.role);
          for (const state of element.states) states.add(state);
        }
        for (const state of expected.screen_states) states.add(state);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) mismatches.push(seed);
      }
      await tab.close();
    }));
    if (process.env.UILENS_PARITY_PAGES) console.log(`${FUZZ_PAGES} pages, ${elements} elements, roles: ${[...roles]}, states: ${[...states]}, mismatches: ${mismatches}`);
    expect(mismatches).toEqual([]);
    // The pages have to reach what they are meant to test.
    expect(elements).toBeGreaterThan(FUZZ_PAGES * 3);
    for (const role of ["button", "icon_button", "modal_close", "checkbox_toggle", "toast", "spinner", "card"]) expect(roles).toContain(role);
    for (const state of ["disabled", "occluded_behind_modal", "loading_inline", "modal_dimmed", "error_banner"]) expect(states).toContain(state);
  });
});

/** `labelPage` as it was in 216de74, plus every later change to what it returns. */
function referenceLabelPage(): PageGroundTruth {
  type Rect = { x1: number; y1: number; x2: number; y2: number };
  const MIN_SIZE = 6;
  const MIN_VISIBLE = 0.4;

  const area = (r: Rect) => Math.max(0, r.x2 - r.x1) * Math.max(0, r.y2 - r.y1);
  const clip = (a: Rect, b: Rect): Rect => ({
    x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), x2: Math.min(a.x2, b.x2), y2: Math.min(a.y2, b.y2),
  });
  const rectOf = (el: Element): Rect => {
    const r = el.getBoundingClientRect();
    return { x1: r.left, y1: r.top, x2: r.right, y2: r.bottom };
  };
  const viewport: Rect = { x1: 0, y1: 0, x2: innerWidth, y2: innerHeight };
  /** Parent in the rendered tree, stepping out of shadow roots. */
  const parentOf = (el: Element): Element | null => {
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  };
  const contains = (outer: Element, inner: Element | null): boolean => {
    for (let el = inner; el; el = parentOf(el)) if (el === outer) return true;
    return false;
  };

  const isModal = (el: Element) => el instanceof HTMLDialogElement && el.matches(":modal");
  /** Drawn above the page, so its ancestors neither clip nor fade it. */
  const inTopLayer = (el: Element) => isModal(el) || (el.hasAttribute("popover") && el.matches(":popover-open"));
  const isInert = (el: Element): boolean => {
    for (let node: Element | null = el; node; node = parentOf(node)) {
      if (node.hasAttribute("inert")) return true;
      // A modal dialog stays usable inside an inert parent. A popover does not.
      if (isModal(node)) return false;
    }
    return false;
  };

  /** Walk every element, including open shadow roots, in document order. */
  const all: Element[] = [];
  const walk = (root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll("*")) {
      all.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);

  const attr = (el: Element, name: string) => el.getAttribute(name)?.trim().toLowerCase() ?? "";
  const className = (el: Element) => (el.getAttribute("class") ?? "").toLowerCase();
  const hasClass = (el: Element, pattern: RegExp) => className(el).split(/\s+/).some((name) => pattern.test(name));

  function isOpaque(el: Element): boolean {
    if (el instanceof HTMLImageElement || el instanceof HTMLVideoElement) return true;
    const style = getComputedStyle(el);
    if (Number(style.opacity) < 0.9) return false;
    if (style.backgroundImage.includes("url(")) return true;
    const color = style.backgroundColor;
    if (color === "transparent") return false;
    const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(color) ?? /\/\s*([\d.]+)\)$/.exec(color);
    return alpha === null || Number(alpha[1]) > 0.9;
  }

  /** Is `el` what a person sees at this point? A translucent backdrop on top does not hide it. */
  function showsAt(el: Element, x: number, y: number): boolean {
    let stack = document.elementsFromPoint(x, y);
    // elementsFromPoint stops at shadow hosts, so open each host on the way to `el`.
    for (let i = 0; i < stack.length; i++) {
      const layer = stack[i]!;
      if (layer.shadowRoot && layer !== el && contains(layer, el)) {
        const inner = layer.shadowRoot.elementsFromPoint(x, y).filter((node) => node.getRootNode() === layer.shadowRoot);
        if (inner.length) stack = [...stack.slice(0, i), ...inner, ...stack.slice(i + 1)];
      }
    }
    for (const layer of stack) {
      // Reaching an ancestor counts too: disabled or inert elements never appear in the stack.
      if (contains(el, layer) || contains(layer, el)) return true;
      if (isOpaque(layer)) return false;
    }
    return false;
  }

  /**
   * The box of a spinner as if it were not turned. The client rect of a square at 45 degrees has twice
   * its area, although the ring in it looks the same at any angle. Turning keeps the centre in place.
   * Only its own rotation is left out: what is around it scales the ring along the axes of the page.
   */
  function unrotatedRect(el: Element): Rect {
    const rect = rectOf(el);
    // Without a box there are no pixels to resolve a transform in percent with.
    if (!area(rect)) return rect;
    let matrix = new DOMMatrix();
    /** The same without the rotation of `el` itself. */
    let upright = new DOMMatrix();
    for (let node: Element | null = el; node; node = inTopLayer(node) ? null : parentOf(node)) {
      const { display, transform, rotate, scale } = getComputedStyle(node);
      // Inline boxes are not transformed, whatever their style says. Shapes in an SVG are.
      if (display === "contents" || (display === "inline" && node instanceof HTMLElement)) continue;
      const turn = rotate.split(" ");
      const axis = turn.length === 1 ? "rotate(" : turn.length === 2 ? `rotate${turn[0]!.toUpperCase()}(` : `rotate3d(${turn.slice(0, 3)},`;
      const turned = new DOMMatrix(rotate === "none" ? "" : `${axis}${turn.at(-1)})`);
      const scaled = new DOMMatrix(scale === "none" ? "" : `scale(${scale.split(" ").slice(0, 2)})`);
      const transformed = new DOMMatrix(transform === "none" ? "" : transform);
      matrix = turned.multiply(scaled).multiply(transformed).multiply(matrix);
      if (node === el) upright = scaled.scale(Math.hypot(transformed.a, transformed.b), Math.hypot(transformed.c, transformed.d));
      else upright = turned.multiply(scaled).multiply(transformed).multiply(upright);
    }
    const { a, b, c, d } = matrix;
    if (Math.abs(b) < 1e-3 && Math.abs(c) < 1e-3) return rect;

    let width: number;
    let height: number;
    if (el instanceof HTMLElement) [width, height] = [el.offsetWidth, el.offsetHeight];
    else {
      const style = getComputedStyle(el);
      [width, height] = [parseFloat(style.width), parseFloat(style.height)];
      // Shapes have no CSS size.
      if (!(width > 0 && height > 0) && el instanceof SVGGraphicsElement) ({ width, height } = el.getBBox());
    }
    if (!(width > 0 && height > 0)) return rect;
    // How large the turned box should be, against how large it is, adds what the matrix lacks: zoom and the viewBox of an SVG.
    const turned = Math.abs(a) * width + Math.abs(c) * height + Math.abs(b) * width + Math.abs(d) * height;
    const unit = (rect.x2 - rect.x1 + rect.y2 - rect.y1) / turned / 2;
    // The ring is an ellipse, and this is how far one reaches along each axis of the page.
    const dx = Math.hypot(upright.a * width, upright.c * height) * unit;
    const dy = Math.hypot(upright.b * width, upright.d * height) * unit;
    const [x, y] = [(rect.x1 + rect.x2) / 2, (rect.y1 + rect.y2) / 2];
    return { x1: x - dx, y1: y - dy, x2: x + dx, y2: y + dy };
  }

  function drawnRect(el: Element, ignoreOpacity = false, full = rectOf(el)): Rect | null {
    const style = getComputedStyle(el);
    if (style.visibility !== "visible" || style.display === "none") return null;
    let rect = clip(full, viewport);
    let opacity = ignoreOpacity ? 1 : Number(style.opacity);
    let position = style.position;
    for (let node = el, parent = parentOf(el); parent && !inTopLayer(node); node = parent, parent = parentOf(parent)) {
      const parentStyle = getComputedStyle(parent);
      opacity *= Number(parentStyle.opacity);
      // The page itself scrolls through <html> and <body>, but can still be faded out with them.
      if (parent === document.body || parent === document.documentElement) continue;
      // Fixed elements escape the scroll containers around them.
      if (position !== "fixed" && !/^(visible|contents)$/.test(parentStyle.overflow)) rect = clip(rect, rectOf(parent));
      if (position !== "fixed" && parentStyle.position === "fixed") position = "fixed";
    }
    if (opacity < 0.1 || rect.x2 - rect.x1 < MIN_SIZE || rect.y2 - rect.y1 < MIN_SIZE) return null;
    if (area(rect) < area(full) * MIN_VISIBLE) return null;
    return rect;
  }
  function visibleRect(el: Element, ignoreOpacity = false, full = rectOf(el)): Rect | null {
    const rect = drawnRect(el, ignoreOpacity, full);
    if (!rect) return null;
    const steps = [0.1, 0.3, 0.5, 0.7, 0.9];
    let hits = 0;
    for (const fx of steps) {
      for (const fy of steps) {
        if (showsAt(el, rect.x1 + (rect.x2 - rect.x1) * fx, rect.y1 + (rect.y2 - rect.y1) * fy)) hits++;
      }
    }
    return hits / (steps.length * steps.length) >= MIN_VISIBLE ? rect : null;
  }

  function labelText(el: Element): string {
    const labelledBy = (el.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    const isInput = el instanceof HTMLInputElement;
    // Typed values can be private, so only button captions are read from `value`.
    const caption = isInput && /^(submit|button|reset)$/.test(el.type) ? el.value : "";
    const captionOf = (label?: HTMLLabelElement) => (label ? label.innerText.trim() || label.getAttribute("aria-label") || label.getAttribute("title") : "");
    const label = isInput || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? captionOf(el.labels?.[0]) : "";
    const buttonLabel = el instanceof HTMLButtonElement ? captionOf(el.labels[0]) : "";
    const inner = el instanceof HTMLElement && !(el instanceof HTMLSelectElement) && !isInput ? el.innerText : "";
    const text = el.getAttribute("aria-label") || labelledBy || caption || label || el.getAttribute("placeholder") || inner || buttonLabel || el.getAttribute("title") || el.getAttribute("alt") || "";
    return text.replace(/\s+/g, " ").trim().slice(0, 80);
  }

  const isFloating = (el: Element) => {
    for (let node: Element | null = el; node && node !== document.body; node = parentOf(node)) {
      if (getComputedStyle(node).position === "fixed") return true;
    }
    return false;
  };
  const isLoadingMark = (el: Element): boolean => {
    const classes = className(el).split(/\s+/);
    const isMark = (name: string) =>
      /^(?!(is|has|not?|lazy)[-_]).*[^-_][-_]+loading$/.test(name) && !classes.includes(name.replace(/[-_]+loading$/, ""));
    const { width, height } = el.getBoundingClientRect();
    return classes.some(isMark) && !el.matches("a, button, input, select, textarea, img, body, html") &&
      width <= height * 1.5 && height <= width * 1.5 && ![...el.querySelectorAll("*")].some(isSpinner);
  };
  const isSpinner = (el: Element): boolean => {
    const titles = [...el.querySelectorAll("svg title")].reduce((sum, title) => sum + title.textContent!.length, 0);
    const length = el.textContent!.trim().length;
    return (attr(el, "role") === "progressbar" && !el.hasAttribute("aria-valuenow")) ||
      ((hasClass(el, /^(.*[-_])?(spinner|loader)([-_].*)?$/) || isLoadingMark(el)) && (length < 20 || length - titles < 20));
  };
  const isBadge = (el: Element) => {
    const isPrefixed = (node: Element) => hasClass(node, /^(?!(has|with|no)[-_]).*[-_](badge|chip|tag|pill)$/);
    const inBadge = (node: Element | null): boolean => node !== null && (isPrefixed(node) || inBadge(parentOf(node)));
    return hasClass(el, /^(badge|chip|tag|pill)$/) || (isPrefixed(el) && labelText(el) !== "" && !inBadge(parentOf(el)));
  };
  const isAlert = (el: Element) => /^(alert|status)$/.test(attr(el, "role")) || hasClass(el, /^(.*[-_])?toast$/);
  const isIconOnly = (el: Element) => {
    const letters = ((el as HTMLElement).innerText ?? "").replace(/[^\p{L}\p{N}]/gu, "").length;
    // One character next to a drawn icon is a shortcut hint, not a caption.
    if (letters > (el.querySelector("svg, img") ? 1 : 0)) return false;
    const { width, height } = el.getBoundingClientRect();
    return width <= 64 && height <= 64 && width / height < 1.8;
  };
  const buttonRole = (el: Element): WebappRole => {
    if (el instanceof HTMLInputElement && el.type !== "image") return "button";
    const closes = /^(close|dismiss|cancel dialog|×|✕|✖|x$)/i.test(labelText(el));
    if (closes && openDialogs.some((dialog) => contains(dialog, el)) && isIconOnly(el)) return "modal_close";
    return isIconOnly(el) ? "icon_button" : "button";
  };

  function roleOf(el: Element): WebappRole | null {
    // An explicit ARIA role says more than the tag it sits on.
    switch (attr(el, "role").split(/\s+/)[0]) {
      case "button": return buttonRole(el);
      case "link": return "link";
      case "tab": return "tab";
      case "menuitem": case "menuitemcheckbox": case "menuitemradio": case "option": case "treeitem": return "menu_item";
      case "checkbox": case "switch": case "radio": return "checkbox_toggle";
      case "textbox": case "searchbox": case "combobox": case "spinbutton": return "text_input";
      case "article": return "card";
      case "presentation": case "none": return null;
    }
    if (isSpinner(el)) return "spinner";
    if (isAlert(el)) return isFloating(el) && labelText(el) ? "toast" : null;
    if (el instanceof HTMLInputElement) {
      if (/^(checkbox|radio)$/.test(el.type)) return "checkbox_toggle";
      if (/^(submit|button|reset|image)$/.test(el.type)) return buttonRole(el);
      return /^(hidden|range|color|file)$/.test(el.type) ? null : "text_input";
    }
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return "text_input";
    if (el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable) return "text_input";
    if (el instanceof HTMLButtonElement || el.tagName === "SUMMARY") return buttonRole(el);
    if (el instanceof HTMLAnchorElement) return el.hasAttribute("href") ? "link" : null;
    if (el.tagName === "ARTICLE" || hasClass(el, /^card$/)) return "card";
    if (isBadge(el)) return "badge_chip";
    return null;
  }

  function statesOf(el: Element, role: WebappRole): ElementState[] {
    const states: ElementState[] = [];
    const behindModal = openDialogs.length > 0 && !openDialogs.some((dialog) => contains(dialog, el));
    // Pages often make everything behind a modal inert. That is occluded, not disabled.
    if (el.matches(":disabled") || attr(el, "aria-disabled") === "true" || (!behindModal && isInert(el))) states.push("disabled");
    const current = attr(el, "aria-current");
    const on = ["aria-selected", "aria-checked", "aria-pressed"].some((name) => attr(el, name) === "true");
    if (on || (current && current !== "false") || (el instanceof HTMLInputElement && role === "checkbox_toggle" && el.checked)) {
      states.push("active_selected");
    }
    if (/button/.test(role) && (attr(el, "aria-busy") === "true" || [...el.querySelectorAll("*")].some(isSpinner))) states.push("loading_inline");
    if (behindModal) states.push("occluded_behind_modal");
    return states;
  }

  const hitAt = (x: number, y: number): Element | null => {
    let top = document.elementFromPoint(x, y);
    while (top?.shadowRoot) {
      const inner: Element | null = top.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner.getRootNode() !== top.shadowRoot) break;
      top = inner;
    }
    return top;
  };
  const isBlocked = (el: Element): boolean | null => {
    const rect = drawnRect(el);
    if (!rect) return null;
    if (isInert(el)) return true;
    for (let node: Element | null = el; node; node = parentOf(node)) if (attr(node, "aria-hidden") === "true") return true;
    const top = hitAt((rect.x1 + rect.x2) / 2, (rect.y1 + rect.y2) / 2);
    if (!top) return null;
    if (contains(el, top)) return false;
    if (contains(top, el)) return [document.body, el].every((node) => getComputedStyle(node).pointerEvents === "none") ? true : null;
    const labels = "labels" in el ? [...((el.labels as NodeListOf<HTMLLabelElement> | null) ?? [])] : [];
    return !labels.some((label) => contains(label, top));
  };
  const visible = all.filter((el) => (isModal(el) || attr(el, "aria-modal") === "true") && visibleRect(el) !== null);
  const claimed = visible.filter((el) => !isModal(el));
  const CONTROLS = "a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=radio], [role=combobox], [role=textbox]";
  const outside = all.filter((el) => el.matches(CONTROLS) && !visible.some((dialog) => contains(dialog, el))).map(isBlocked);
  const blocked = outside.filter((answer) => answer === true).length;
  const usable = outside.filter((answer) => answer === false).length;
  const blocking = claimed.filter((el) => {
    const share = area(visibleRect(el)!) / area(viewport);
    if (share >= 0.25 && isFloating(el)) return true;
    if (blocked + usable > 0) return blocked > usable;
    const { y1, y2 } = visibleRect(el)!;
    if (share >= 0.02 && y2 - y1 >= 60) return true;
    for (let node: Element | null = el; node && node !== document.body; node = parentOf(node)) {
      if (getComputedStyle(node).position === "fixed" && area(clip(rectOf(node), viewport)) >= area(viewport) * 0.9) return true;
    }
    return false;
  });
  const onTop = blocking.filter((el) => {
    const { x1, y1, x2, y2 } = visibleRect(el)!;
    const steps = [0.1, 0.3, 0.5, 0.7, 0.9];
    return steps.some((fx) => steps.some((fy) => contains(el, hitAt(x1 + (x2 - x1) * fx, y1 + (y2 - y1) * fy))));
  });
  const openDialogs = all.filter((el) => visible.includes(el) &&
    (isModal(el) || (onTop.length || claimed.length < visible.length ? onTop : blocking).includes(el)));

  function switchLabelRect(label: HTMLLabelElement): Rect | null {
    const whole = visibleRect(label);
    if (!whole) return null;
    const style = getComputedStyle(label);
    const plain = style.backgroundColor === "rgba(0, 0, 0, 0)" && style.backgroundImage === "none" && style.borderStyle === "none" && style.boxShadow === "none" &&
      ["::before", "::after"].every((pseudo) => /^(none|normal)$/.test(getComputedStyle(label, pseudo).content));
    if (!plain) return whole;
    const parts = [label, ...label.querySelectorAll("*")].flatMap((el) => {
      const box = drawnRect(el);
      if (!box) return [];
      if (el !== label && !el.childNodes.length) return [box];
      return [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue!.trim()).flatMap((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()].map((r) => clip({ x1: r.left, y1: r.top, x2: r.right, y2: r.bottom }, box));
      });
    }).filter((part) => area(part) > 0);
    const side = (pickSide: (...values: number[]) => number, key: keyof Rect) => pickSide(...parts.map((part) => part[key]));
    const tight = { x1: side(Math.min, "x1"), y1: side(Math.min, "y1"), x2: side(Math.max, "x2"), y2: side(Math.max, "y2") };
    return tight.x2 - tight.x1 >= MIN_SIZE && tight.y2 - tight.y1 >= MIN_SIZE ? tight : whole;
  }

  const found: { rect: Rect; element: DatasetElement }[] = [];
  for (const el of all) {
    const role = roleOf(el);
    if (!role) continue;
    let rect = role === "spinner" ? visibleRect(el, false, unrotatedRect(el)) : visibleRect(el);
    if (!rect && role === "checkbox_toggle" && (el instanceof HTMLInputElement || el instanceof HTMLButtonElement)) {
      const label = el.labels?.[0];
      if (label) rect = el instanceof HTMLButtonElement ? switchLabelRect(label) : visibleRect(label);
      rect ??= visibleRect(el, true);
    }
    if (!rect) continue;
    // Wrappers such as <li role="tab"><a> describe one control; keep the outer one.
    const duplicate = found.some((other) => {
      const shared = area(clip(other.rect, rect));
      return shared / (area(other.rect) + area(rect) - shared) > 0.85;
    });
    if (duplicate) continue;
    found.push({
      rect,
      element: {
        bbox: [
          Math.max(0, Math.round(rect.x1)), Math.max(0, Math.round(rect.y1)),
          Math.min(innerWidth, Math.round(rect.x2)), Math.min(innerHeight, Math.round(rect.y2)),
        ],
        role,
        states: statesOf(el, role),
        text: labelText(el),
      },
    });
  }
  const elements = found.map(({ element }) => element);

  const covers = (el: Element, share: number) => {
    const rect = visibleRect(el);
    return rect !== null && area(rect) >= area(viewport) * share;
  };
  const checks: [ScreenState, () => boolean][] = [
    ["modal_dimmed", () => openDialogs.length > 0],
    ["toast_visible", () => elements.some(({ role }) => role === "toast")],
    ["loading_global", () => all.some((el) => (attr(el, "aria-busy") === "true" || (isFloating(el) && [...el.children].some(isSpinner))) && covers(el, 0.6))],
    ["error_banner", () => all.some((el) => attr(el, "role") === "alert" && !isFloating(el) && labelText(el) !== "" && covers(el, 0.01))],
    ["embedded_canvas", () => all.some((el) => el instanceof HTMLCanvasElement && covers(el, 0.1))],
    ["empty_state", () => all.some((el) => hasClass(el, /^(.*[-_])?empty[-_]?state$/) && covers(el, 0.02))],
  ];
  return { screen_states: checks.filter(([, test]) => test()).map(([name]) => name), elements };
}
