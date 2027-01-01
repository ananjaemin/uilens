import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { captureGeneric } from "../capture-generic.js";
import { createPlaywrightCollector, planSplits, screenGroupOfUrl } from "../playwright-collector.js";
import { DatasetWriter } from "../dataset.js";
import { pngSize } from "../android-device.js";
import { CANVAS_ROLES } from "../types.js";
import { groupsOf, readFrames, splitsByGroup, startWebApp, tempDir, type WebApp } from "./web-app.js";

let app: WebApp;
let browser: Browser;
let page: Page;
let dir: Awaited<ReturnType<typeof tempDir>>;
let out: string;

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
  // A denser screen shows whether pictures are scaled to CSS pixels.
  page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(5_000);
});
afterEach(async () => {
  await page.context().close();
  await dir.remove();
});

describe("screenGroupOfUrl", () => {
  it("trims only trailing slashes, preserving root, internal runs and hash routes", () => {
    const slashes = "/".repeat(10_000);
    expect(screenGroupOfUrl("https://a.test" + slashes + "#!" + slashes)).toBe("/#/");
    expect(screenGroupOfUrl("https://a.test/users" + slashes + "42///?b=2&a=1#/x//7///"))
      .toBe("/users" + slashes + ":id?a&b#/x//:id");
  });

  it.each([
    ["https://a.test/", "/"],
    ["https://a.test/settings/?tab=team&b=1#top", "/settings?b&tab"],
    ["https://a.test/users/42/posts/0b5c9f0e-1111-4222-8333-444455556666", "/users/:id/posts/:id"],
    ["https://a.test/app#/orders/12?x=1", "/app#/orders/:id"],
    ["file:///private/folder/index.html", "index.html"],
  ])("%s is %s", (href, group) => expect(screenGroupOfUrl(href)).toBe(group));
});

describe("planSplits", () => {
  const frames = (...groups: string[]) => groups.map((screenGroup) => ({ screenGroup }));

  it("keeps groups whole and fills every split from three groups on", () => {
    for (let size = 3; size < 30; size++) {
      const input = Array.from({ length: size * 3 }, (_, i) => ({ screenGroup: `/page-${i % size}` }));
      const splits = planSplits(input);
      expect(new Set(splits)).toEqual(new Set(["train", "val", "test"]));
      input.forEach(({ screenGroup }, i) => expect(splits[i]).toBe(splits[input.findIndex((frame) => frame.screenGroup === screenGroup)]));
      expect(planSplits(input)).toEqual(splits);
    }
  });

  it("trains on the larger of two groups and validates on the other", () => {
    for (const name of ["/b", "/c", "/d", "/e", "/f", "/g", "/h", "/i", "home"]) {
      expect(planSplits(frames(name, "/a", "/a"))).toEqual(["val", "train", "train"]);
    }
  });

  it("splits a single group by frame", () => {
    expect(planSplits(frames("/"))).toEqual(["train"]);
    expect(planSplits(frames("/", "/", "/", "/"))).toEqual(["train", "train", "val", "test"]);
    const splits = planSplits(frames(...Array<string>(20).fill("/")));
    expect(splits.filter((split) => split === "val")).toHaveLength(2);
    expect(splits.filter((split) => split === "test")).toHaveLength(2);
  });

  it("rejects conflicting explicit splits for the same group", () => {
    expect(() => planSplits([{ screenGroup: "/a", split: "test" }, { screenGroup: "/a", split: "train" }])).toThrow(/conflicting splits/i);
  });

  it("keeps explicit splits and gives the rest of the group the same one", () => {
    expect(planSplits([{ screenGroup: "/a", split: "test" }, { screenGroup: "/a" }, { screenGroup: "/b" }])).toEqual(["test", "test", "train"]);
  });
});

describe("createPlaywrightCollector", () => {
  it("captures CSS pixels, labels, groups and skips identical pictures", async () => {
    const collector = createPlaywrightCollector({ out });
    await page.goto(`${app.url}/settings?tab=1`);
    expect(await collector.capture(page)).toBe(true);
    expect(await collector.capture(page)).toBe(false);
    await page.goto(app.url);
    expect(await collector.capture(page, { split: "test", screenGroup: "start", settleMs: 0 })).toBe(true);
    const summary = await collector.finish();

    const frames = await readFrames(out);
    expect(summary).toMatchObject({ out, frames: 2, splits: { train: 1, val: 0, test: 1 } });
    expect(frames.map(({ id, split, meta }) => [id, split, meta])).toEqual([
      ["playwright_00000", "train", { screenGroup: "/settings?tab" }],
      ["playwright_00001", "test", { screenGroup: "start" }],
    ]);
    expect(frames[0]!.elements.map(({ role, text }) => [role, text])).toEqual([
      ["link", "Home"], ["link", "Settings"], ["link", "User"], ["checkbox_toggle", "Email"], ["button", "Save"],
    ]);
    expect(pngSize(await readFile(join(out, frames[0]!.image)))).toEqual({ width: 800, height: 600 });
    await expect(collector.capture(page)).rejects.toThrow(/has finished/);
  });

  it("captures loads, clicks, keys and client-side routes of a running test", async () => {
    const collector = createPlaywrightCollector({ out });
    collector.attach(page, { settleMs: 50 });
    const reaches = (frames: number) => expect.poll(() => collector.size, { timeout: 10_000 }).toBe(frames);
    await page.goto(app.url);
    await reaches(1);
    await page.getByRole("button", { name: "Open dialog" }).click();
    await reaches(2);
    await page.keyboard.press("Escape");
    await reaches(3);
    await page.getByRole("button", { name: "Client route" }).click();
    await reaches(4);
    await page.getByRole("link", { name: "Settings" }).click();
    await reaches(5);
    await page.getByRole("checkbox").check();
    // No wait here: finish has to pick up the click that is still settling.
    const { splits } = await collector.finish();

    const frames = await readFrames(out);
    expect(frames.map(({ meta, screen_states }) => [meta!.screenGroup, ...screen_states])).toEqual([
      ["/"], ["/", "modal_dimmed"], ["/"], ["/reports"], ["/settings"], ["/settings"],
    ]);
    expect(frames[5]!.elements.find(({ role }) => role === "checkbox_toggle")!.states).toEqual(["active_selected"]);
    expect([...splitsByGroup(frames).values()].every(({ size }) => size === 1)).toBe(true);
    expect(splits).toEqual({ train: 3, val: expect.any(Number), test: expect.any(Number) });
    expect(splits.val * splits.test).toBeGreaterThan(0);
  });

  it("never disturbs a test that navigates and closes during captures", async () => {
    const messages: string[] = [];
    const collector = createPlaywrightCollector({ out, log: (message) => messages.push(message) });
    await page.goto(app.url);
    await collector.capture(page);
    collector.attach(page, { settleMs: 0 });
    for (let i = 0; i < 8; i++) await page.goto(`${app.url}${["/settings", "/users/7", "/long", "/"][i % 4]}`, { waitUntil: "commit" });
    await page.close();
    const { frames } = await collector.finish();
    expect(frames).toBeGreaterThanOrEqual(1);
    expect(await readFrames(out)).toHaveLength(frames);
    expect(messages).toEqual([]);
  });

  it("detaches on close, cancels scheduled captures and tolerates repeated detach", async () => {
    const collector = createPlaywrightCollector({ out });
    await page.goto(app.url);
    const attachment = collector.attach(page, { settleMs: 60_000 });
    await page.close();
    await expect.poll(() => collector).toMatchObject({ attachments: new Set() });
    const detached = attachment.detach();
    expect(attachment.detach()).toBe(detached);
    await detached;
    await expect(collector.finish()).rejects.toThrow(/No frames were captured/);
  });

  it("releases short-lived tabs even with a burst of hotkeys queued at close", async () => {
    const collector = createPlaywrightCollector({ out });
    for (let i = 0; i < 1_000; i++) {
      let closed = false;
      let send!: (source: unknown, signal: "force") => void;
      const tab = Object.assign(new EventEmitter(), {
        isClosed: () => closed,
        exposeBinding: async (_name: string, callback: typeof send) => { send = callback; },
        addInitScript: async () => {},
        evaluate: async () => {},
      });
      collector.attach(tab as unknown as Page, { captureOnLoad: false, hotkey: true });
      for (let j = 0; j < 50; j++) send({}, "force");
      closed = true;
      tab.emit("close");
      if (i % 20 === 0) await setImmediate();
    }
    await setImmediate();
    expect(collector).toMatchObject({ attachments: new Set() });
    expect(collector.size).toBe(0);
    await collector.abort();
  });

  it("finishes a capture waiting for its screen group when the page closes", async () => {
    const collector = createPlaywrightCollector({ out });
    let release!: (group: string) => void;
    const group = new Promise<string>((resolve) => { release = resolve; });
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    await page.goto(app.url);
    const attachment = collector.attach(page, { settleMs: 0, screenGroupOf: () => {
      started();
      return group;
    } });
    await reading;
    await page.close();
    const finished = collector.finish();
    release("saved");
    await attachment.detach();
    expect((await finished).frames).toBe(1);
    expect(groupsOf(await readFrames(out))).toEqual(["saved"]);
  });

  it("stops listening after detach and can attach again", async () => {
    const collector = createPlaywrightCollector({ out });
    const first = collector.attach(page, { settleMs: 20, captureOnClick: false, screenGroupOf: () => "mine" });
    await page.goto(app.url);
    await first.detach();
    expect(collector.size).toBe(1);

    await page.getByRole("button", { name: "Open dialog" }).click();
    await page.waitForTimeout(150);
    expect(collector.size).toBe(1);

    const second = collector.attach(page, { settleMs: 20, captureOnLoad: false });
    await page.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Open dialog" }).click();
    await second.detach();
    expect(collector.size).toBe(2);
    await collector.finish();
    expect(groupsOf(await readFrames(out))).toEqual(["/", "mine"]);
  });

  it("releases the capture shortcut on detach", async () => {
    const collector = createPlaywrightCollector({ out });
    const attachment = collector.attach(page, { hotkey: true, captureOnLoad: false });
    await page.goto(app.url);
    await attachment.detach();
    await page.keyboard.press("Control+Shift+KeyS");
    expect(await page.title()).toBe("The page saw the hotkey");
    expect(collector.size).toBe(0);
  });

  it("stops at maxFrames and reports each frame", async () => {
    const seen: [number, string][] = [];
    const collector = createPlaywrightCollector({ out, maxFrames: 1, onFrame: ({ frames, screenGroup }) => seen.push([frames, screenGroup]) });
    await page.goto(app.url);
    expect(await collector.capture(page)).toBe(true);
    await page.goto(`${app.url}/settings`);
    expect(await collector.capture(page)).toBe(false);
    expect(seen).toEqual([[1, "/"]]);
  });

  it("leaves out a page that never stands still", async () => {
    const messages: string[] = [];
    const collector = createPlaywrightCollector({ out, log: (message) => messages.push(message) });
    await page.goto(`${app.url}/moving`);
    expect(await collector.capture(page)).toBe(false);
    expect(messages.join()).toMatch(/kept changing/);
    await expect(collector.finish()).rejects.toThrow(/No frames were captured.*kept changing/);
    expect(existsSync(join(out, "dataset.jsonl"))).toBe(false);
  });

  it("captures a steady page that keeps updating history.replaceState", async () => {
    const collector = createPlaywrightCollector({ out });
    await page.goto(app.url);
    await page.evaluate(() => {
      let tick = 0;
      setInterval(() => history.replaceState({ tick: ++tick }, "", location.href), 10);
    });
    expect(await collector.capture(page, { settleMs: 0 })).toBe(true);
    expect((await collector.finish()).frames).toBe(1);
  });

  it.each(["collector", "generic"])("leaves out a page whose text keeps changing in place (%s)", async (kind) => {
    const url = `${app.url}/counting`;
    if (kind === "generic") {
      await expect(captureGeneric({ out, url, count: 1, seedStart: 0 })).rejects.toThrow(/No frames were captured.*kept changing/);
    } else {
      const collector = createPlaywrightCollector({ out });
      await page.goto(url);
      expect(await collector.capture(page)).toBe(false);
      await collector.abort();
    }
    expect(existsSync(join(out, "dataset.jsonl"))).toBe(false);
  });

  it("does not write a dataset when it is aborted while finishing", async () => {
    await page.goto(app.url);
    const collector = createPlaywrightCollector({ out });
    await collector.capture(page);
    const finished = expect(collector.finish()).rejects.toThrow(/was aborted/);
    await collector.abort();
    await finished;
    expect(existsSync(join(out, "dataset.jsonl"))).toBe(false);
  });

  it("reads the canvas hook where a page has one, and can insist on it", async () => {
    const detected = createPlaywrightCollector({ out, roles: CANVAS_ROLES, prefix: "canvas" });
    await page.goto(`${app.url}/canvas`);
    await detected.capture(page);
    await detected.finish();
    expect((await readFrames(out))[0]).toMatchObject({
      image: "images/canvas_00000.png", screen_states: ["embedded_canvas"], elements: [{ role: "node_1", bbox: [10, 20, 60, 70] }],
    });

    const required = createPlaywrightCollector({ out: join(dir.path, "other"), canvasHook: true });
    await page.goto(app.url);
    await expect(required.capture(page)).rejects.toThrow(/does not define window.__UILENS_CANVAS_GT__/);
    required.attach(page, { settleMs: 0 });
    await expect(required.finish()).rejects.toThrow(/does not define/);
  });

  it("keeps the HTML labels next to the canvas hook when asked to", async () => {
    const collector = createPlaywrightCollector({ out, mergeCanvasHook: true, roles: ["link", "node_1"] });
    await page.goto(`${app.url}/canvas`);
    await collector.capture(page);
    const { roles } = await collector.finish();
    expect(roles).toEqual({ link: 3, node_1: 1 });
    expect((await readFrames(out))[0]).toMatchObject({
      screen_states: ["embedded_canvas"], elements: [{ text: "Home" }, { text: "Settings" }, { text: "User" }, { role: "node_1", bbox: [10, 20, 60, 70] }],
    });
  });

  it("keeps one label for a control that the HTML and the hook both describe", async () => {
    const collector = createPlaywrightCollector({ out, mergeCanvasHook: true, roles: ["button", "port"] });
    await page.setContent(`<button aria-pressed="true" style="position:absolute;left:10px;top:20px;width:100px;height:50px">Run</button>
      <button style="position:absolute;left:300px;top:20px;width:100px;height:50px">Stop</button>
      <script>window.__UILENS_CANVAS_GT__ = () => ({ screen_states: [], elements: [{ bbox: [11, 20, 110, 70], role: "port", states: [], text: "" }] })</script>`);
    await collector.capture(page, { screenGroup: "canvas" });
    await collector.finish();
    expect((await readFrames(out))[0]!.elements).toEqual([
      { bbox: [300, 20, 400, 70], role: "button", states: [], text: "Stop" },
      { bbox: [11, 20, 110, 70], role: "port", states: ["active_selected"], text: "Run" },
    ]);
  });

  it("does not repeat a screen state that the HTML and the hook both report", async () => {
    const collector = createPlaywrightCollector({ out, mergeCanvasHook: true, roles: ["port"] });
    await page.setContent(`<canvas width="700" height="500"></canvas><script>window.__UILENS_CANVAS_GT__ = () => ({
      screen_states: ["embedded_canvas", "empty_state"], elements: [{ bbox: [10, 20, 60, 70], role: "port", states: [], text: "" }] })</script>`);
    await collector.capture(page, { screenGroup: "canvas" });
    await collector.finish();
    expect((await readFrames(out))[0]).toMatchObject({ screen_states: ["embedded_canvas", "empty_state"], elements: [{ role: "port" }] });
  });

  it("reports the original broken label even when the error callback throws", async () => {
    const collector = createPlaywrightCollector({ out, onError: () => { throw new Error("reporter failed"); } });
    collector.attach(page, { settleMs: 0 });
    await page.goto(`${app.url}/canvas`);
    await expect(collector.finish()).rejects.toThrow(/unknown role "node_1"/);
  });

  it("protects an existing dataset and checks its options", async () => {
    await page.goto(app.url);
    const first = createPlaywrightCollector({ out });
    await first.capture(page);
    await first.finish();
    await expect(createPlaywrightCollector({ out }).ready()).rejects.toThrow(/already exists/);
    await expect(DatasetWriter.create(out, ".*", [], true)).rejects.toThrow(/prefix/);
    expect(await readFrames(out)).toHaveLength(1);
    await createPlaywrightCollector({ out, overwrite: true }).ready();
    expect(await readdir(join(out, "images"))).toEqual(["playwright_00000.png"]);
    expect(await readFrames(out)).toHaveLength(1);
    expect(() => createPlaywrightCollector({ out, prefix: "../x" })).toThrow(/prefix/);
    expect(() => createPlaywrightCollector({ out, maxFrames: 0 })).toThrow(/maxFrames/);
    for (const [roles, message] of [[["button", " "], /empty/], [["button", "button"], /unique/], [["a,b"], /commas/], [[" a"], /space/]] as const) {
      expect(() => createPlaywrightCollector({ out, roles })).toThrow(message);
      await expect(DatasetWriter.create(out, "x", roles, true)).rejects.toThrow(message);
    }
  });
});
