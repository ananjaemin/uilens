import { readdirSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureGeneric } from "../capture-generic.js";
import { captureRecord } from "../capture-record.js";
import { captureRoutes } from "../capture-routes.js";
import { DatasetWriter } from "../dataset.js";
import { createPlaywrightCollector } from "../playwright-collector.js";
import type { DatasetFrame } from "../types.js";
import { readFrames, startWebApp, tempDir, type WebApp } from "./web-app.js";

/** Lets a test break one step of `finish`, or act right before it. */
const step = vi.hoisted(() => ({ write: () => {}, rename: () => {} }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: (...args: Parameters<typeof fs.renameSync>) => (step.rename(), fs.renameSync(...args)) };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      await fs.writeFile(...args);
      if (String(args[0]).endsWith(".tmp")) step.write();
    },
  };
});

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
  step.write = step.rename = () => {};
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
    const [{ id, image }] = (await readFrames(out)) as [DatasetFrame];
    expect(id).toBe("test_00000");
    expect(image).toMatch(/^images\/test-gen-[\da-f]{8}\/test_00000\.png$/);
    expect(Object.keys(after)).toEqual(["dataset.jsonl", "images/mine.png", image]);
    expect(after[image]).toBe(frame(1).png.toString("utf8"));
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

    const others = new Set(process.listeners("exit"));
    const killed = await DatasetWriter.create(out, "test", [], true);
    await killed.add(frame(1));
    const added = process.listeners("exit").filter((listener) => !others.has(listener));
    expect(added).toHaveLength(1);
    added[0]!(130);
    expect(await files()).toEqual(before);
    killed.abort();

    await expect((await DatasetWriter.create(out, "test", [], true)).finish()).rejects.toThrow(/No frames were captured/);
    expect(await files()).toEqual(before);
    expect(await readdir(join(out, "images"))).toHaveLength(3);
  });
});

describe("DatasetWriter when finish fails", () => {
  const fail = () => { throw new Error("disk full"); };

  /** Replace the dataset with `seeds.length` new frames. */
  async function overwrite(...seeds: number[]) {
    const writer = await DatasetWriter.create(out, "test", [], true);
    for (const seed of seeds) await writer.add(frame(seed));
    return writer.finish();
  }

  it.each(["write", "rename"] as const)("keeps the old dataset with all its images when the %s of dataset.jsonl fails", async (name) => {
    const plain = await previous("test");
    const listeners = process.listenerCount("exit");
    step[name] = fail;
    await expect(overwrite(1, 2)).rejects.toThrow("disk full");
    expect(await files()).toEqual(plain);
    expect(await readdir(join(out, "images"))).toHaveLength(3);
    expect(process.listenerCount("exit")).toBe(listeners);

    // The same for a dataset that was itself written with overwrite.
    step[name] = () => {};
    await overwrite(1, 2);
    const generated = await files();
    const folders = await readdir(join(out, "images"));
    step[name] = fail;
    await expect(overwrite(3)).rejects.toThrow("disk full");
    expect(await files()).toEqual(generated);
    expect(await readdir(join(out, "images"))).toEqual(folders);
    for (const { image } of await readFrames(out)) expect(generated).toHaveProperty([image]);
  });

  it("has every new image in place, and every old one still there, when it switches over", async () => {
    const before = await previous("test");
    let atSwitch: string[] = [];
    step.rename = () => { atSwitch = readdirSync(join(out, "images"), { recursive: true }).map(String); };
    await overwrite(1, 2);
    const images = (await readFrames(out)).map(({ image }) => image.slice("images/".length));
    expect(images).toHaveLength(2);
    for (const image of [...images, ...Object.keys(before).filter((path) => path.startsWith("images/")).map((path) => path.slice(7))]) expect(atSwitch).toContain(image);
  });

  it("removes the images of the last generation, but not a file someone put next to them", async () => {
    await overwrite(1);
    const [first] = await readdir(join(out, "images"));
    await overwrite(2);
    const [second, ...rest] = await readdir(join(out, "images"));
    expect(rest).toEqual([]);
    expect(second).not.toBe(first);
    await writeFile(join(out, "images", second!, "mine.png"), "mine");
    await overwrite(3);
    expect(await readdir(join(out, "images", second!))).toEqual(["mine.png"]);
  });

  it("reports a wrong label even when its picture is already in the dataset", async () => {
    const writer = await DatasetWriter.create(out, "test", ["button"]);
    expect(await writer.add(frame(1))).toBe(true);
    expect(await writer.add(frame(1))).toBe(false);
    await expect(writer.add({ ...frame(1), elements: [{ bbox: [0, 0, 9, 9], role: "buton", states: [], text: "" }] })).rejects.toThrow(/unknown role "buton"/);
  });
});

describe("DatasetWriter with several runs at once", () => {
  const writers = (count: number, overwrite = true) => Promise.all(Array.from({ length: count }, async (_, run) => {
    const writer = await DatasetWriter.create(out, "test", [], overwrite);
    for (let i = 0; i <= run; i++) await writer.add(frame(run * 100 + i));
    return writer;
  }));

  /** The live dataset is whole, and nothing else is left next to it. */
  async function expectOneWholeDataset() {
    const frames = await readFrames(out);
    const images = frames.map(({ image }) => image);
    expect(new Set(images.map((image) => image.split("/")[1])).size).toBe(1);
    expect(Object.keys(await files())).toEqual(["dataset.jsonl", ...images].sort());
    expect(await readdir(join(out, "images"))).toHaveLength(1);
    return frames;
  }

  it("publishes one whole dataset when every run finishes at the same time", async () => {
    await (await writers(1))[0]!.finish();
    const runs = await writers(6);
    const summaries = await Promise.all(runs.map((writer) => writer.finish()));
    expect(summaries.map(({ frames }) => frames)).toEqual([1, 2, 3, 4, 5, 6]);
    await expectOneWholeDataset();
  });

  it("keeps the dataset of the run that finished when another one fails", async () => {
    const runs = await writers(2);
    let renames = 0;
    step.rename = () => { if (++renames === 2) throw new Error("disk full"); };
    const results = await Promise.allSettled(runs.map((writer) => writer.finish()));
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await expectOneWholeDataset()).toHaveLength(results[0]!.status === "fulfilled" ? 1 : 2);
  });

  it("does not replace a dataset that appeared during a run without overwrite", async () => {
    const [plain] = await writers(1, false);
    await (await writers(1))[0]!.finish();
    await expect(plain!.finish()).rejects.toThrow(/already exists/);
    await expectOneWholeDataset();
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
    expect(Object.keys(await files())).toEqual(["dataset.jsonl", "images/mine.png", expect.stringMatching(/^images\/routes-gen-[\da-f]{8}\/routes_00000\.png$/)]);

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

      // The latest moment that still counts: only the switch to the new dataset is left.
      const late = createPlaywrightCollector({ out, overwrite: true });
      await late.capture(page);
      step.write = () => void late.abort();
      await expect(late.finish()).rejects.toThrow(/was aborted/);
      expect(await files()).toEqual(before);
      expect(await readdir(join(out, "images"))).toHaveLength(3);
    } finally {
      await browser.close();
    }
  });
});
