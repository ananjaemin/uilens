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

async function states(html: string): Promise<string[][]> {
  await page.setContent(`<!doctype html>${html}`);
  return (await page.evaluate(labelPage)).elements.map((element) => element.states);
}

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
