import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { labelPage } from "../label-page.js";

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 600, height: 400 } });
});
afterAll(() => browser.close());

const button = `<button style="width:200px;height:60px">Go</button>`;
const dialog = `<div role="dialog" aria-modal="true" style="position:fixed;inset:150px 100px;background:#fff"></div>`;

async function label(html: string) {
  await page.setContent(`<!doctype html>${html}`);
  return page.evaluate(labelPage);
}
const states = async (html: string): Promise<string[][]> => (await label(html)).elements.map((element) => element.states);
/** Role, text and box of every element. */
const boxes = async (html: string) => (await label(html)).elements.map(({ role, text, bbox }) => [role, text, bbox]);

describe("labelPage", () => {
  it.each<[string, string, string[]]>([
    ["a plain button", button, []],
    ["an inert button", button.replace("<button", "<button inert"), ["disabled"]],
    ["a button in an inert parent", `<main inert><div>${button}</div></main>`, ["disabled"]],
    ["a shadow root in an inert host", `<div inert id="host"></div><script>host.attachShadow({ mode: "open" }).innerHTML = \`${button}\`</script>`, ["disabled"]],
    ["an inert page behind a modal", `<main inert>${button}</main>${dialog}`, ["occluded_behind_modal"]],
    ["a modal dialog in an inert parent", `<main inert><dialog id="d">${button}</dialog></main><script>d.showModal()</script>`, []],
    ["a popover in an inert parent", `<main inert><div id="d" popover>${button}</div></main><script>d.showPopover()</script>`, ["disabled"]],
  ])("reads the states of %s", async (_, html, expected) => expect(await states(html)).toEqual([expected]));

  it.each([
    ["a parent", `<div style="opacity:0">${button}</div>`],
    ["the parent of a fixed element", `<div style="opacity:0"><div style="position:fixed">${button}</div></div>`],
    ["<body>", `<body style="opacity:0">${button}`],
    ["<html>", `<style>html{opacity:0}</style>${button}`],
  ])("leaves out what %s fades to nothing", async (_, html) => expect(await states(html)).toEqual([]));

  // These are drawn in the top layer, where the styles of a parent do not reach them.
  it.each([
    ["a popover", `<div id="d" popover>${button}</div><script>d.showPopover()</script>`],
    ["a modal dialog", `<dialog id="d">${button}</dialog><script>d.showModal()</script>`],
    ["an absolute popover", `<div id="d" popover style="position:absolute;inset:auto">${button}</div><script>d.showPopover()</script>`],
  ])("keeps %s inside a faded and clipped parent", async (_, html) => {
    expect(await states(`<div style="opacity:0;overflow:hidden;height:0">${html}</div>`)).toEqual([[]]);
  });
});

describe("open modals", () => {
  // Excalidraw keeps two of these in its properties panel, whatever the person does.
  const picker = `<div class="color-picker-container" role="dialog" aria-modal="true" style="width:171px;height:34px">
    <button title="#e03131" style="width:22px;height:22px"></button></div>`;
  const panel = `<div style="position:fixed;left:10px;top:10px;padding:10px;background:#fff">${picker}${picker}<button>Undo</button></div>`;
  const toolbar = `<div style="position:fixed;right:10px;top:10px"><button>Save</button><button>Share</button><button>Menu</button></div>`;
  const scrim = `<div style="position:fixed;inset:0;background:rgba(0,0,0,.5)"></div>`;
  const small = dialog.replace("inset:150px 100px", "left:200px;top:150px;width:200px;height:100px");
  const behind = async (html: string) => {
    const { screen_states, elements } = await label(html);
    return { modal: screen_states.includes("modal_dimmed"), behind: elements.filter((element) => element.states.includes("occluded_behind_modal")).map(({ text }) => text) };
  };

  it("does not take an inline widget with aria-modal for one", async () => {
    expect(await behind(panel + toolbar)).toEqual({ modal: false, behind: [] });
    // Nor when nothing else on the page can be used.
    expect(await behind(picker)).toEqual({ modal: false, behind: [] });
  });

  it("finds a real modal over such a widget, which is then behind it", async () => {
    const all = ["#e03131", "#e03131", "Undo", "Save", "Share", "Menu"];
    expect(await behind(panel + toolbar + scrim + dialog)).toEqual({ modal: true, behind: all });
    expect(await behind(`${panel}${toolbar}<dialog id="d" style="background:rgba(255,255,255,.5)">Sure?</dialog><script>d.showModal()</script>`)).toEqual({ modal: true, behind: all });
  });

  it.each([
    ["a backdrop", toolbar + scrim + small],
    ["a backdrop around the dialog, as in Carbon", `${toolbar}<div role="presentation" style="position:fixed;inset:0;background:rgba(0,0,0,.5)">${small.replace("position:fixed", "position:relative")}</div>`],
    ["an inert page", `<main inert>${toolbar}</main>${small}`],
    ["a page hidden from assistive technology", `<main aria-hidden="true">${toolbar}</main>${small}`],
    ["pointer-events: none on the body", `<body style="pointer-events:none">${toolbar}${small.replace("background", "pointer-events:auto;background")}`],
    ["a shadow root with a backdrop", `${toolbar}<div id="h"></div><script>h.attachShadow({ mode: "open" }).innerHTML = \`${scrim}${small}\`</script>`],
  ])("finds a small modal by %s", async (_, html) => {
    expect(await behind(html)).toEqual({ modal: true, behind: ["Save", "Share", "Menu"] });
  });

  it("finds modals with nothing around them, or that fill most of the page", async () => {
    expect((await behind(small)).modal).toBe(true);
    expect((await behind(`<div style="position:fixed;inset:0;background:rgba(0,0,0,.5)"><div role="dialog" aria-modal="true" style="width:60px;height:40px;background:#fff">Wait</div></div>`)).modal).toBe(true);
    expect((await behind(toolbar + dialog.replace("150px 100px", "60px"))).modal).toBe(true);
  });

  it("keeps a modal that lets a few controls through", async () => {
    const chat = `<button style="position:fixed;right:5px;bottom:5px;z-index:9">Chat</button>`;
    expect((await behind(toolbar + scrim + small + chat)).modal).toBe(true);
  });
});

describe("styled checkboxes and switches", () => {
  const hidden = `<style>body{margin:0;font:16px/16px sans-serif}.cds--toggle__button,.cds--visually-hidden{position:absolute;inline-size:1px;block-size:1px;padding:0;border:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}
    .cds--toggle__label-text{display:block;margin-block-end:16px}.cds--toggle__appearance{display:inline-grid;grid-template-columns:max-content max-content;align-items:center;column-gap:8px}
    .cds--toggle__switch{width:48px;height:24px;border-radius:12px;background:#24a148}.cds--toggle__text{display:inline-block;width:20px}</style>`;
  /** The markup of Carbon 11. Its switch is a button of one pixel. */
  const toggle = (display: string, text: string) => `${hidden}<div class="cds--toggle" style="display:${display}">
    <button id="t" class="cds--toggle__button" role="switch" type="button" aria-checked="true" aria-label="Wifi"></button><label id="l" for="t" class="cds--toggle__label">${text}<div
    class="cds--toggle__appearance"><div class="cds--toggle__switch"></div><span class="cds--toggle__text" aria-hidden="true">On</span></div></label></div>`;
  const shownText = `<span class="cds--toggle__label-text">Wifi</span>`;

  it("labels a Carbon toggle, also where its label spans the page", async () => {
    for (const display of ["inline-block", "block"]) {
      await page.setContent(toggle(display, shownText));
      const { elements } = await page.evaluate(labelPage);
      expect(elements).toEqual([{ bbox: [0, 0, 76, 56], role: "checkbox_toggle", states: ["active_selected"], text: "Wifi" }]);
    }
  });

  it("leaves out the hidden text of a Carbon toggle", async () => {
    const [[role, , box]] = (await boxes(toggle("block", shownText.replace("__label-text", "__label-text cds--visually-hidden")))) as [[string, string, number[]]];
    expect(role).toBe("checkbox_toggle");
    expect([box[2]! - box[0]!, box[3]! - box[1]!]).toEqual([76, 24]);
  });

  it("keeps all of a label with a look of its own", async () => {
    expect(await boxes(`${hidden}<button id="t" class="cds--toggle__button" role="switch"></button><label for="t" style="display:block;width:200px;height:40px;background:#eee">Wifi</label>`))
      .toEqual([["checkbox_toggle", "Wifi", [0, 0, 200, 40]]]);
  });

  it("takes the label around an invisible radio button, as in Excalidraw, and its title", async () => {
    const radio = (title: string, text = "") => `<label ${title} style="position:absolute;left:20px;top:10px;width:32px;height:32px">
      <input type="radio" style="position:absolute;left:10px;top:10px;margin:0;width:13px;height:13px;opacity:0;pointer-events:none"><svg width="16" height="16"></svg>${text}</label>`;
    const box = [20, 10, 52, 42];
    expect(await boxes(radio(`title="Thin"`))).toEqual([["checkbox_toggle", "Thin", box]]);
    expect(await boxes(radio(`title="Thin" aria-label="Thin line"`))).toEqual([["checkbox_toggle", "Thin line", box]]);
    expect(await boxes(radio(`title="Thin"`, "S"))).toEqual([["checkbox_toggle", "S", box]]);
  });

  it("prefers the control itself while it can be seen, and falls back to it without a label", async () => {
    const box = (style: string) => `<input type="checkbox" aria-label="On" style="position:absolute;left:20px;top:10px;margin:0;width:20px;height:20px;${style}">`;
    expect(await boxes(`<label style="display:block;width:300px;height:50px">${box("")}</label>`)).toEqual([["checkbox_toggle", "On", [20, 10, 40, 30]]]);
    expect(await boxes(box("opacity:0"))).toEqual([["checkbox_toggle", "On", [20, 10, 40, 30]]]);
  });

  it("reads the label of a button only when the button says nothing", async () => {
    const at = `style="width:200px;height:40px"`;
    expect((await boxes(`<label for="b">Country</label><button id="b" role="combobox" ${at}>Korea</button>`))[0]![1]).toBe("Korea");
    expect((await boxes(`<label for="b">Country</label><button id="b" role="switch" ${at}></button>`))[0]![1]).toBe("Country");
  });
});

describe("classes with a prefix", () => {
  const size = (width: number, height = width) => `style="display:block;width:${width}px;height:${height}px"`;
  const roles = async (html: string) => (await label(html)).elements.map(({ role }) => role);

  it.each(["tag", "cds--tag cds--tag--md", "mui-chip", "ant-tag", "app_badge"])("takes %s for a badge", async (name) => {
    expect(await boxes(`<div class="${name}" ${size(80, 24)}><span class="cds--tag__label" ${size(60, 16)}>Beta</span></div>`)).toEqual([["badge_chip", "Beta", [8, 8, 88, 32]]]);
  });
  it.each(["cds--tag__label", "cds--tag__close-icon", "ant-tag-close", "cds--tags", "stage", "has-badge"])("does not take %s for a badge", async (name) => {
    expect(await roles(`<div class="${name}" ${size(80, 24)}>Beta</div>`)).toEqual([]);
  });
  it("ignores empty or icon-only prefixed badge slots, as in Excalidraw menus, while keeping text badges", async () => {
    expect(await roles(`<div class="dropdown-menu-item__badge" ${size(16)}></div><div class="dropdown-menu-item__badge" ${size(16)}><svg width="12" height="12"></svg></div>`)).toEqual([]);
    expect(await boxes(`<div class="dropdown-menu-item__badge" ${size(20)}>AI</div>`)).toEqual([["badge_chip", "AI", [8, 8, 28, 28]]]);
  });

  it("keeps the button in a long Carbon tag, whose wrapper has such a class too", async () => {
    expect(await roles(`<div class="cds--tag cds--tag--md" ${size(208, 24)}><span class="cds--popover-container cds--definition--tooltip--tag" ${size(192, 15)}>
      <button class="cds--definition-term" style="display:block;width:192px;height:15px;padding:0;border:0"><span class="cds--tag__label">Tag content with a long text</span></button></span></div>`)).toEqual(["badge_chip", "button"]);
    // A counter in a chip is a badge of its own.
    expect(await roles(`<div class="mui-chip" ${size(120, 30)}><b class="badge" ${size(20)}>3</b></div>`)).toEqual(["badge_chip", "badge_chip"]);
  });

  // The <title> is longer than any text a spinner may have, but it is never shown.
  const ring = `<svg class="cds--loading__svg" viewBox="0 0 100 100" ${size(20)}><title>Loading account settings</title><circle class="cds--loading__stroke" cx="50" cy="50" r="44"></circle></svg>`;
  it("takes the loading indicator of Carbon for one spinner", async () => {
    expect(await boxes(`<div class="some-class cds--loading" ${size(88)}>${ring}</div>`)).toEqual([["spinner", "", [8, 8, 96, 96]]]);
    expect(await roles(`<div class="cds--inline-loading" style="display:flex"><div class="cds--inline-loading__animation"><div class="cds--loading cds--loading--small" ${size(20)}>${ring}</div></div>
      <div class="cds--inline-loading__text">Loading</div></div>`)).toEqual(["spinner"]);
  });
  it("sees it in a busy button and as an overlay", async () => {
    const mark = `<div class="cds--loading" ${size(20)}>${ring}</div>`;
    expect(await states(`<button>Save ${mark}</button>`)).toEqual([["loading_inline"], []]);
    const overlay = await label(`<div class="cds--loading-overlay" style="position:fixed;inset:0;background:rgba(255,255,255,.6)">${mark}</div>`);
    expect(overlay).toMatchObject({ screen_states: ["loading_global"], elements: [{ role: "spinner" }] });
  });
  it.each([
    ["a button that is loading", `<button class="ant-btn ant-btn-loading" ${size(60)}>Go</button>`, ["button"]],
    ["a card that is loading", `<div class="ant-card ant-card-loading" ${size(90)}></div>`, []],
    ["a state class", `<div class="is-loading" ${size(90)}></div>`, []],
    ["the area around an indicator", `<div class="app-loading" ${size(90)}><i class="spinner" ${size(20)}></i></div>`, ["spinner"]],
    ["a wide area", `<div class="table-loading" ${size(300, 90)}></div>`, []],
    ["a part of an indicator", `<div class="cds--loading__svg" ${size(40)}></div>`, []],
    ["a page that is loading", `<body class="app-loading"><div ${size(40)}></div>`, []],
  ])("does not take %s for a spinner", async (_, html, expected) => expect(await roles(html)).toEqual(expected));
});

describe("turned spinners", () => {
  const at = "position:absolute;left:100px;top:100px;margin:0";
  const square = `${at};width:88px;height:88px`;
  const svg = (style: string) => `<svg class="spinner" viewBox="0 0 24 24" style="${square};${style}"><circle cx="12" cy="12" r="10"/></svg>`;
  /** Centre, width and height. Halves of a pixel may round either way. */
  const spinner = async (html: string) => {
    const { elements } = await label(html);
    expect(elements.map(({ role }) => role)).toEqual(["spinner"]);
    const [x1, y1, x2, y2] = elements[0]!.bbox;
    return [(x1 + x2) / 2, (y1 + y2) / 2, x2 - x1, y2 - y1];
  };
  const near = (actual: number[], expected: number[]) => actual.forEach((value, i) => expect(Math.abs(value - expected[i]!), `${actual} is not ${expected}`).toBeLessThanOrEqual(1));

  it.each<[string, string, number[]]>([
    ["a CSS spinner at 45 degrees", `<div class="spinner" style="${square};transform:rotate(45deg)"></div>`, [144, 144, 88, 88]],
    ["an SVG spinner at 45 degrees", svg("transform:rotate(45deg)"), [144, 144, 88, 88]],
    ["a turned and scaled spinner", `<div class="spinner" style="${square};transform:rotate(30deg) scale(0.5)"></div>`, [144, 144, 44, 44]],
    ["the rotate and scale properties", `<div class="spinner" style="${square};rotate:30deg;scale:.5"></div>`, [144, 144, 44, 44]],
    ["a rotation around the z axis in 3D", `<div class="spinner" style="${square};rotate:0 0 1 45deg;transform:translateZ(0)"></div>`, [144, 144, 88, 88]],
    ["a turned parent", `<div style="${square};transform:rotate(45deg)"><div class="spinner" style="width:88px;height:88px"></div></div>`, [144, 144, 88, 88]],
    ["a parent that turns it back", `<div style="${square};transform:rotate(45deg)"><div class="spinner" style="width:88px;height:88px;transform:rotate(-45deg)"></div></div>`, [144, 144, 88, 88]],
    ["a turned one in a parent that stretches it", `<div style="${at};width:80px;height:80px;transform-origin:0 0;transform:scale(2,1)"><div class="spinner" style="width:80px;height:80px;transform:rotate(45deg)"></div></div>`, [180, 140, 160, 80]],
    ["the same with the scale property on itself", `<div class="spinner" style="${at};width:80px;height:80px;transform-origin:0 0;scale:2 1;transform:translate(40px,40px) rotate(45deg) translate(-40px,-40px)"></div>`, [180, 140, 160, 80]],
    ["an oblong one in a parent on its side", `<div style="${at};width:80px;height:40px;transform:rotate(90deg)"><div class="spinner" style="width:80px;height:40px;transform:rotate(30deg)"></div></div>`, [140, 120, 40, 80]],
    ["zoom", `<div style="zoom:2"><div class="spinner" style="position:absolute;left:50px;top:50px;width:44px;height:44px;transform:rotate(45deg)"></div></div>`, [144, 144, 88, 88]],
    ["an oblong one", `<div class="spinner" style="${at};width:80px;height:40px;transform:rotate(30deg)"></div>`, [140, 120, 80, 40]],
    ["a shape in an SVG", `<svg viewBox="0 0 24 24" style="${square}"><rect class="spinner" x="6" y="6" width="12" height="12" style="transform-origin:12px 12px;transform:rotate(45deg)"/></svg>`, [144, 144, 44, 44]],
    ["no rotation", `<div class="spinner" style="${square};transform:scale(.5)"></div>`, [144, 144, 44, 44]],
    ["an inline box, which transforms do not touch", `<span class="spinner" style="font:40px/40px monospace;transform:rotate(45deg)">...</span>`, []],
  ])("labels %s at its real size", async (_, html, expected) => {
    near(await spinner(html), expected.length ? expected : await spinner(html.replace("transform:rotate(45deg)", "")));
  });

  it("measures how much of it is in view without its rotation", async () => {
    // At -54, 39% of its width is in view, which is too little. Of the turned box it would be 42%.
    const clipped = (left: number) => `<div class="spinner" style="${square};left:${left}px;transform:rotate(45deg)"></div>`;
    expect((await label(clipped(-48))).elements.map(({ bbox }) => bbox)).toEqual([[0, 100, 40, 188]]);
    expect((await label(clipped(-54))).elements).toEqual([]);
  });

  it("leaves other turned elements and hidden spinners alone", async () => {
    const [[, , box]] = (await boxes(`<button style="${square};transform:rotate(45deg)">Go</button>`)) as [[string, string, number[]]];
    expect(box[2]! - box[0]!).toBeGreaterThan(120);
    expect(await boxes(`<div class="spinner" style="display:none;transform:translate(-50%) rotate(45deg)"></div>`)).toEqual([]);
  });
});
