import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureRoutes } from "../capture-routes.js";
import { groupsOf, readFrames, splitsByGroup, startWebApp, tempDir, type WebApp } from "./web-app.js";

const story = `<!doctype html><meta name="viewport" content="width=device-width"><body><button></button>
  <script>document.querySelector("button").textContent = new URLSearchParams(location.search).get("id");</script>`;

let app: WebApp;

beforeAll(async () => {
  app = await startWebApp({
    "/book/index.json": JSON.stringify({ v: 5, entries: {
      "button--docs": { id: "button--docs", type: "docs" },
      "button--primary": { id: "button--primary", type: "story" },
      "button--ghost": { id: "button--ghost", type: "story" },
      "card--plain": { id: "card--plain", type: "story" },
    } }),
    "/book/iframe.html": story,
    "/old/stories.json": JSON.stringify({ v: 3, stories: { "a--b": { id: "a--b" }, "a--page": { id: "a--page", parameters: { docsOnly: true } } } }),
    "/old/iframe.html": story,
    "/broken/index.json": JSON.stringify({ v: 5, entries: { "x--y": { id: "x--y", type: "story" } } }),
    "/broken/iframe.html": `<body class="sb-show-errordisplay"><button>Error</button>`,
    "/away": `<button>Away</button><script>setInterval(() => location.replace("/away?" + Math.random()), 40)</script>`,
  });
});
afterAll(() => app.close());
/** Tests here mostly wait for pages, so they run side by side and share nothing but the server. */
async function setUp() {
  const dir = await tempDir();
  const messages: string[] = [];
  return { dir, out: join(dir.path, "data"), messages, log: (message: string) => void messages.push(message) };
}

describe("captureRoutes targets", () => {
  it.each([
    [{}, /needs --routes, --routes-file or --storybook/],
    [{ url: "http://localhost" }, /needs --routes/],
    [{ routes: ["/a"] }, /"\/a" is a path, so it needs --url/],
    [{ url: "file:///tmp", routes: ["/"] }, /Only http and https/],
    [{ url: "nope", routes: ["/"] }, /not a valid URL/],
  ])("rejects %j", async (options, message) => {
    await expect(captureRoutes({ out: "unused", ...options })).rejects.toThrow(message);
  });
});

describe.concurrent("captureRoutes", () => {
  it("covers every route in all variants and keeps each in one split", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    const summary = await captureRoutes({ out, url: app.url, routes: ["/settings", "/long", "/settings"], count: 16, log });
    const frames = await readFrames(out);
    const settings = frames.filter(({ meta }) => meta!.screenGroup === "/settings");
    expect(messages).toEqual([]);
    expect(groupsOf(frames)).toEqual(["/long", "/settings"]);
    // Light and dark at each of three sizes. The long page takes over what the short one could not use.
    expect(settings).toHaveLength(6);
    expect(new Set(settings.map(({ width, height }) => `${width}x${height}`))).toEqual(new Set(["1280x720", "1024x640", "390x844"]));
    expect(frames).toHaveLength(16);
    expect(summary.splits).toEqual({ train: 10, val: 6, test: 0 });
  });

  it("reads a routes file, leaves out broken routes and respects a small count", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    const routesFile = join(dir.path, "routes.txt");
    await writeFile(routesFile, `# main pages\r\n/\r\n\r\n  /missing\r\n  # later\r\n${app.url}/settings\r\n/users/7?tab=a\r\n`);
    const summary = await captureRoutes({ out, url: app.url, routesFile, count: 3, log });
    expect(summary.frames).toBe(3);
    expect(groupsOf(await readFrames(out))).toEqual(["/", "/settings", "/users/7?tab=a"]);
    expect(messages).toEqual([
      "4 pages found, but only 3 frames requested: the last 1 pages are left out",
      expect.stringMatching(/^Left out \/missing: .*HTTP 404/),
    ]);

    await writeFile(routesFile, "# nothing\n");
    await expect(captureRoutes({ out, url: app.url, routesFile })).rejects.toThrow(/lists no routes/);
  });

  it("leaves out a page that navigates away, but stops on labels that break the dataset", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await expect(captureRoutes({ out, url: app.url, routes: ["/away"], log })).rejects.toThrow(/No frames were captured/);
    expect(messages.length).toBeGreaterThan(0);
    await expect(captureRoutes({ out, url: app.url, routes: ["/canvas"] })).rejects.toThrow(/unknown role "node_1"/);
  });

  it("discovers stories and skips docs", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await captureRoutes({ out, storybook: `${app.url}/book/?path=/docs/button--docs`, count: 6, log });
    const frames = await readFrames(out);
    expect(groupsOf(frames)).toEqual(["button--ghost", "button--primary", "card--plain"]);
    expect(frames).toHaveLength(6);
    for (const { elements, meta } of frames) expect(elements.map(({ text }) => text)).toEqual([meta!.screenGroup]);
    expect([...splitsByGroup(frames).values()].every(({ size }) => size === 1)).toBe(true);
  });

  it("falls back to stories.json and combines stories with routes", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await captureRoutes({ out, url: app.url, routes: ["/settings"], storybook: `${app.url}/old`, count: 2, log });
    expect(groupsOf(await readFrames(out))).toEqual(["/settings", "a--b"]);
  });

  it("explains a missing Storybook and stories that fail to render", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await expect(captureRoutes({ out, storybook: `${app.url}/none` })).rejects.toThrow(/No Storybook index at .*\/none\/ \(.*index\.json: HTTP 404\)/);
    await expect(captureRoutes({ out, storybook: `${app.url}/broken/index.html`, log })).rejects.toThrow(/No frames were captured/);
    expect(messages).toEqual(["Left out x--y: the story failed to render"]);
  });
});
