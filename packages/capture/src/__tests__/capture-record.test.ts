import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { captureRecord } from "../capture-record.js";
import { readFrames, startWebApp, tempDir, type WebApp } from "./web-app.js";

let app: WebApp;
let browser: Browser;
let dir: Awaited<ReturnType<typeof tempDir>>;
let out: string;
let messages: string[];
const log = (message: string) => messages.push(message);

beforeAll(async () => {
  [app, browser] = await Promise.all([startWebApp(), chromium.launch()]);
});
afterAll(async () => {
  await browser.close();
  await app.close();
});
beforeEach(async () => {
  dir = await tempDir();
  out = join(dir.path, "data");
  messages = [];
});
afterEach(() => dir.remove());

/** The page the recorder opened in the shared browser. */
async function recordedPage(): Promise<Page> {
  await expect.poll(() => browser.contexts()[0]?.pages()[0]?.url(), { timeout: 10_000 }).toContain(app.url);
  const page = browser.contexts()[0]!.pages()[0]!;
  page.setDefaultTimeout(5_000);
  return page;
}
const saved = (frames: number) => expect.poll(() => messages.filter((message) => message.startsWith("[")).length, { timeout: 10_000 }).toBe(frames);

describe("captureRecord", () => {
  it("records clicks, keys, navigations and new tabs until it has enough frames", async () => {
    const recording = captureRecord({ out, url: app.url, browser, count: 6, viewport: { width: 900, height: 600 }, log });
    const page = await recordedPage();
    await saved(1);
    await page.getByRole("button", { name: "Open dialog" }).click();
    await saved(2);
    await page.keyboard.press("Escape");
    await saved(3);
    await page.getByRole("button", { name: "Client route" }).click();
    await saved(4);
    await page.getByRole("link", { name: "Settings" }).click();
    await saved(5);
    await page.getByRole("link", { name: "User" }).click({ modifiers: ["ControlOrMeta"] });
    const summary = await recording;

    const frames = await readFrames(out);
    expect(summary.frames).toBe(6);
    expect(frames.map(({ meta, screen_states }) => [meta!.screenGroup, ...screen_states])).toEqual([
      ["/"], ["/", "modal_dimmed"], ["/"], ["/reports"], ["/settings"], ["/users/:id?tab"],
    ]);
    expect(frames.every(({ width, height }) => width === 900 && height === 600)).toBe(true);
    expect(messages.at(-1)).toBe("Reached 6 frames, finishing");
    // A browser that was passed in stays open, without the recorder's context.
    expect(browser.isConnected()).toBe(true);
    expect(browser.contexts()).toEqual([]);
  });

  it("captures a hover on the hotkey, hides the keys from the page and stops on abort", async () => {
    const abort = new AbortController();
    const recording = captureRecord({ out, url: app.url, browser, signal: abort.signal, log });
    const page = await recordedPage();
    await saved(1);
    await page.evaluate(() => (document.querySelector("h1")!.textContent = "Hovering"));
    await page.keyboard.press("Alt+Shift+KeyS");
    await saved(2);
    await page.evaluate(() => (document.querySelector("h1")!.textContent = "Toast"));
    await page.keyboard.press("Control+Shift+KeyS");
    await saved(3);
    expect(await page.title()).toBe("Home");
    abort.abort();
    expect((await recording).frames).toBe(3);
  });

  it("does not start or overwrite a dataset for an already aborted recording", async () => {
    await expect(captureRecord({ out, browser, url: app.url, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(existsSync(out)).toBe(false);
  });

  it("stops on Ctrl+C and keeps a click that was still settling", async () => {
    const listeners = process.listenerCount("SIGINT");
    const recording = captureRecord({ out, url: app.url, browser, log });
    const page = await recordedPage();
    await saved(1);
    await page.getByRole("button", { name: "Open dialog" }).click();
    process.listeners("SIGINT").at(-1)!("SIGINT");
    expect((await recording).frames).toBe(2);
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("stops when the last tab closes", async () => {
    const recording = captureRecord({ out, url: app.url, browser, log });
    const page = await recordedPage();
    await saved(1);
    await page.close();
    expect((await recording).frames).toBe(1);
    expect(messages.at(-1)).toMatch(/window was closed/);
  });

  it("stops recording when a frame cannot be written", async () => {
    const signal = AbortSignal.timeout(5_000);
    await expect(captureRecord({ out, browser, signal, url: `${app.url}/canvas` })).rejects.toThrow(/unknown role/);
    expect(signal.aborted).toBe(false);
    expect(browser.contexts()).toHaveLength(0);
  });

  it("closes the recorder context on failed navigation in a shared browser", async () => {
    const closed = await startWebApp();
    await closed.close();
    await expect(captureRecord({ out, browser, url: closed.url })).rejects.toThrow(/ERR_CONNECTION_REFUSED/);
    expect(browser.isConnected()).toBe(true);
    expect(browser.contexts()).toHaveLength(0);
  });

  it("launches its own browser, and fails without writing a dataset when nothing loads", async () => {
    await expect(captureRecord({ out })).rejects.toThrow(/needs --url/);
    const closed = await startWebApp();
    await closed.close();
    await expect(captureRecord({ out, url: closed.url, headless: true })).rejects.toThrow(/ERR_CONNECTION_REFUSED/);
    expect(existsSync(join(out, "dataset.jsonl"))).toBe(false);
    expect((await captureRecord({ out, url: app.url, headless: true, count: 1 })).frames).toBe(1);
  });
});
