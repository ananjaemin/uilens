import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureGeneric } from "../capture-generic.js";
import { captureRecord } from "../capture-record.js";
import { captureRoutes } from "../capture-routes.js";
import { DatasetWriter } from "../dataset.js";
import { createPlaywrightCollector } from "../playwright-collector.js";
import { readFrames, startWebApp, tempDir, type WebApp } from "./web-app.js";

let app: WebApp;
let dir: Awaited<ReturnType<typeof tempDir>>;
let out: string;

beforeAll(async () => {
  app = await startWebApp({
    "/hook": `<button>Run</button><canvas></canvas><script>window.__UILENS_CANVAS_GT__ = () => ({
      screen_states: [], elements: [{ bbox: [10, 100, 60, 150], role: "port", states: [], text: "" }] })</script>`,
  });
});
afterAll(() => app.close());
beforeEach(async () => {
  dir = await tempDir();
  out = join(dir.path, "data");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await dir.remove();
});

/** Every file of the dataset with its content, including anything a run left behind. */
async function files(): Promise<Record<string, string>> {
  const names = await readdir(out, { recursive: true, withFileTypes: true });
  const paths = names.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path.slice(out.length + 1), await readFile(path, "utf8")] as const)));
}

/** A dataset of two frames from an earlier run, plus a file that is not ours. */
async function previous(prefix: string): Promise<Record<string, string>> {
  await mkdir(join(out, "images"), { recursive: true });
  for (const name of [`${prefix}_00000.png`, `${prefix}_00001.png`, "mine.png"]) await writeFile(join(out, "images", name), `old ${name}`);
  await writeFile(join(out, "dataset.jsonl"), "old labels\n");
  return files();
}

/** The writer only reads the size from a PNG header. */
function frame(seed: number) {
  const png = Buffer.alloc(32);
  png.writeUInt32BE(100, 16);
  png.writeUInt32BE(50, 20);
  png.writeUInt32BE(seed, 24);
  return { split: "train" as const, viewport: { width: 100, height: 50 }, png, screen_states: [], elements: [] };
}

describe("DatasetWriter with overwrite", () => {
  it("replaces the dataset only in finish and leaves other files alone", async () => {
    const before = await previous("test");
    const listeners = process.listenerCount("exit");
    const writer = await DatasetWriter.create(out, "test", [], true);
    expect(await writer.add(frame(1))).toBe(true);
    expect(await files()).toMatchObject(before);
    expect((await writer.finish()).frames).toBe(1);

    const after = await files();
    expect(Object.keys(after)).toEqual(["dataset.jsonl", "images/mine.png", "images/test_00000.png"]);
    expect(after["images/test_00000.png"]).toBe(frame(1).png.toString("utf8"));
    expect(await readFrames(out)).toMatchObject([{ id: "test_00000", image: "images/test_00000.png" }]);
    expect(await readdir(join(out, "images"))).toHaveLength(2);
    expect(process.listenerCount("exit")).toBe(listeners);
  });

  it("leaves the dataset as it was after abort, an exit or an empty run", async () => {
    const before = await previous("test");
    const listeners = process.listenerCount("exit");
    const aborted = await DatasetWriter.create(out, "test", [], true);
    await aborted.add(frame(1));
    aborted.abort();
    expect(await files()).toEqual(before);
    expect(process.listenerCount("exit")).toBe(listeners);

    const killed = await DatasetWriter.create(out, "test", [], true);
    await killed.add(frame(1));
    process.listeners("exit").at(-1)!(130);
    expect(await files()).toEqual(before);
    killed.abort();

    await expect((await DatasetWriter.create(out, "test", [], true)).finish()).rejects.toThrow(/No frames were captured/);
    expect(await files()).toEqual(before);
    expect(await readdir(join(out, "images"))).toHaveLength(3);
  });
});

describe("captures with overwrite", () => {
  it.each([
    ["routes", () => captureRoutes({ out, overwrite: true, url: app.url, routes: ["/"] })],
    ["record", () => captureRecord({ out, overwrite: true, url: app.url, headless: true })],
    ["generic", () => captureGeneric({ out, overwrite: true, url: app.url, count: 1, seedStart: 0 })],
  ])("%s keeps the dataset when the browser does not start", async (prefix, capture) => {
    const before = await previous(prefix);
    vi.spyOn(chromium, "launch").mockRejectedValue(new Error("no browser"));
    await expect(capture()).rejects.toThrow("no browser");
    expect(await files()).toEqual(before);
  });

  it("keeps the dataset when no page loads or a later frame is broken", async () => {
    const before = await previous("routes");
    await expect(captureRoutes({ out, overwrite: true, url: app.url, routes: ["/missing"] })).rejects.toThrow(/No frames were captured/);
    expect(await files()).toEqual(before);
    await expect(captureRoutes({ out, overwrite: true, url: app.url, routes: ["/settings", "/canvas"] })).rejects.toThrow(/unknown role/);
    expect(await files()).toEqual(before);
    expect(await readdir(join(out, "images"))).toHaveLength(3);
  });

  it("replaces the dataset on success, with roles of your own", async () => {
    await previous("routes");
    const options = { out, overwrite: true, roles: ["button", "port"], mergeCanvasHook: true };
    expect((await captureRoutes({ ...options, url: app.url, routes: ["/hook"], count: 1 })).roles).toEqual({ button: 1, port: 1 });
    expect(Object.keys(await files())).toEqual(["dataset.jsonl", "images/mine.png", "images/routes_00000.png"]);

    const hook = `${app.url}/hook`;
    expect((await captureRecord({ ...options, url: hook, count: 1, headless: true })).roles).toEqual({ button: 1, port: 1 });
    expect((await captureGeneric({ ...options, url: hook, count: 1, seedStart: 0 })).roles).toEqual({ button: 1, port: 1 });
    expect((await captureGeneric({ out, overwrite: true, url: hook, count: 1, seedStart: 0 })).roles).toMatchObject({ button: 1 });
  });

  it("an aborted collector keeps the dataset and accepts nothing more", async () => {
    const before = await previous("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(app.url);
      const collector = createPlaywrightCollector({ out, overwrite: true });
      expect(await collector.capture(page)).toBe(true);
      await collector.abort();
      expect(await files()).toEqual(before);
      await expect(collector.capture(page)).rejects.toThrow(/has finished/);
      await expect(collector.finish()).rejects.toThrow(/was aborted/);
    } finally {
      await browser.close();
    }
  });
});
