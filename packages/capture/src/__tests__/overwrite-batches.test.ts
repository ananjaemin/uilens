import { existsSync } from "node:fs";
import { readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DatasetWriter } from "../dataset.js";
import { readFrames, tempDir } from "./web-app.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename), unlink: vi.fn(fs.unlink) };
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

it("moves images in bounded batches between manifests and only then removes stale files", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let moving = 0, deleting = 0, moved = 0, maxMoves = 0, maxDeletes = 0;
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (to === manifest) {
      expect(moved).toBe(35);
      return fs.rename(from, to);
    }
    expect(existsSync(manifest)).toBe(false);
    maxMoves = Math.max(maxMoves, ++moving);
    await fs.rename(from, to);
    moving--;
    moved++;
  });
  vi.mocked(unlink).mockImplementation(async (path) => {
    expect(existsSync(manifest)).toBe(true);
    maxDeletes = Math.max(maxDeletes, ++deleting);
    await fs.unlink(path);
    deleting--;
  });
  await writer.finish();
  expect([maxMoves, maxDeletes]).toEqual([16, 16]);
  expect(await readFrames(dir.path)).toHaveLength(35);
  expect(await readdir(images)).toHaveLength(36);
  expect(await readFile(join(images, "mine.png"), "utf8")).toBe("user image");
});

it.each(["rename", "unlink"])("drains the failing %s batch and reports its first error", async (phase) => {
  let settled = 0;
  const operation = phase === "rename" ? vi.mocked(rename) : vi.mocked(unlink);
  operation.mockRejectedValueOnce(new Error("first")).mockRejectedValueOnce(new Error("second"))
    .mockImplementation(async () => {
      await setImmediate();
      settled++;
    });
  await expect(writer.finish()).rejects.toThrow("first");
  expect(operation).toHaveBeenCalledTimes(16);
  expect(settled).toBe(14);
  if (phase === "rename") {
    expect(existsSync(manifest)).toBe(false);
    expect(unlink).not.toHaveBeenCalled();
  } else {
    expect(await readFrames(dir.path)).toHaveLength(35);
  }
  expect(await readFile(join(images, "mine.png"), "utf8")).toBe("user image");
});
