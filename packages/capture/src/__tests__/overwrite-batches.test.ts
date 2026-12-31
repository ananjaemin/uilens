import { existsSync } from "node:fs";
import { readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DatasetWriter } from "../dataset.js";
import { readFrames, tempDir } from "./web-app.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});

let dir: Awaited<ReturnType<typeof tempDir>>;
let writer: DatasetWriter;
let manifest: string;
let images: string;

beforeEach(async () => {
  dir = await tempDir();
  manifest = join(dir.path, "dataset.jsonl");
  images = join(dir.path, "images");
  writer = await DatasetWriter.create(dir.path, "batch", [], true);
  await writeFile(manifest, "old labels");
  await writeFile(join(images, "mine.png"), "user image");
  for (let i = 0; i < 35; i++) {
    const png = Buffer.alloc(32);
    png.writeUInt32BE(1, 16);
    png.writeUInt32BE(1, 20);
    png.writeUInt32BE(i, 24);
    await writer.add({ png, split: "train", viewport: { width: 1, height: 1 }, screen_states: [], elements: [] });
    await writeFile(join(images, "batch_" + (10000 + i) + ".png"), "stale");
  }
});

afterEach(async () => {
  vi.resetAllMocks();
  writer.abort();
  await dir.remove();
});

/** The new dataset must be in place before the first old file goes. */
async function expectNewDataset() {
  const frames = await readFrames(dir.path);
  expect(frames).toHaveLength(35);
  for (const { image } of frames) expect(existsSync(join(dir.path, image))).toBe(true);
}

it("removes stale files in bounded batches, and only once the new dataset is in place", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let deleting = 0, maxDeletes = 0;
  vi.mocked(unlink).mockImplementation(async (path) => {
    maxDeletes = Math.max(maxDeletes, ++deleting);
    await expectNewDataset();
    await fs.unlink(path);
    deleting--;
  });
  await writer.finish();
  expect(unlink).toHaveBeenCalledTimes(35);
  expect(maxDeletes).toBe(16);
  await expectNewDataset();
  // The folder with the new images, and the file that is not ours.
  expect(await readdir(images)).toEqual([expect.stringMatching(/^batch-gen-[\da-f]{8}$/), "mine.png"]);
  expect(await readFile(join(images, "mine.png"), "utf8")).toBe("user image");
});

it("finishes when some stale files cannot be removed, after trying all of them", async () => {
  let settled = 0;
  vi.mocked(unlink).mockRejectedValueOnce(new Error("first")).mockRejectedValueOnce(new Error("second"))
    .mockImplementation(async () => {
      await setImmediate();
      settled++;
    });
  expect((await writer.finish()).frames).toBe(35);
  expect(unlink).toHaveBeenCalledTimes(35);
  expect(settled).toBe(33);
  await expectNewDataset();
  expect(await readFile(join(images, "mine.png"), "utf8")).toBe("user image");
});
