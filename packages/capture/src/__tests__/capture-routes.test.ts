import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scrollPage, withBrowser } from "../browser.js";
import { captureGeneric } from "../capture-generic.js";
import { captureRoutes, interleaveStories } from "../capture-routes.js";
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
    "/titled/index.json": JSON.stringify({ v: 5, entries: Object.fromEntries([
      ["components-accordion--a", "Components/Accordion"], ["components-accordion--b", "Components/Accordion"], ["components-accordion--c", "Components/Accordion"],
      ["components-button--a", "Components/Button"], ["components-button--b", "Components/Button"], ["components-tag--a", "Components/Tag"],
    ].map(([id, title]) => [id, { id, title, type: "story" }])) }),
    "/titled/iframe.html": story,
    "/blank": `<!doctype html><p>Nothing to use here</p>`,
    "/broken/index.json": JSON.stringify({ v: 5, entries: { "x--y": { id: "x--y", type: "story" } } }),
    "/broken/iframe.html": `<body class="sb-show-errordisplay"><button>Error</button>`,
    // Moves on whenever its labels are read. The next address and the label both change each time, so
    // no two reads can match, whether or not the navigation is through in between.
    "/away": `<script>let reads = 0; window.__UILENS_CANVAS_GT__ = () => {
      location.replace("/away?" + (Number(location.search.slice(1)) + 1));
      return { screen_states: [], elements: [{ bbox: [10, 10, 60, 60], role: "button", states: [], text: "Away " + reads++ }] };
    }</script>`,
    // Two pages of an app without a dark theme, and the same with one: in CSS, or in a script that only
    // looks while it loads. Both also in a version for phones only.
    ...Object.fromEntries(["a", "b"].flatMap((name) => Object.entries({
      light: "",
      css: `<style>@media (prefers-color-scheme:dark){body{background:#111}}</style>`,
      script: `<script>if (matchMedia("(prefers-color-scheme:dark)").matches) document.documentElement.style.background = "#111"</script>`,
      "phone-css": `<style>@media (prefers-color-scheme:dark) and (max-width:500px){body{background:#111}}</style>`,
      "phone-script": `<script>if (matchMedia("(prefers-color-scheme:dark) and (max-width:500px)").matches) document.documentElement.style.background = "#111"</script>`,
      // Never looks the same twice, so nothing can be said about its theme.
      clock: `<p></p><script>let n = 0; document.fonts.ready.then(() => setInterval(() => document.querySelector("p").style.cssText = "height:9px;background:#f00;width:" + (n++ % 300) + "px", 5))</script>`,
    }).map(([theme, head]) => [`/theme/${theme}/${name}`, `<!doctype html><meta name="viewport" content="width=device-width">${head}<button>Page ${name}</button>`]))),
    "/account": `<!doctype html><button></button><script>document.querySelector("button").textContent = document.cookie + " " + localStorage.getItem("user")</script>`,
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

describe("interleaveStories", () => {
  const stories = (sizes: Record<string, number>) =>
    Object.entries(sizes).flatMap(([group, size]) => Array.from({ length: size }, (_, i) => ({ group, id: `${group}${i}` })));
  const ids = (sizes: Record<string, number>, count: number) => interleaveStories(stories(sizes), count).map(({ id }) => id);

  it("takes one story of every component before a second one of any", () => {
    expect(ids({ a: 3, b: 1, c: 2 }, 100)).toEqual(["a0", "b0", "c0", "a1", "c1", "a2"]);
  });

  it("spreads a count that ends within a round over the whole index", () => {
    const sizes = { a: 2, b: 2, c: 2, d: 2, e: 2, f: 2 };
    expect(ids(sizes, 3).slice(0, 3)).toEqual(["a0", "c0", "e0"]);
    expect(ids(sizes, 8).slice(0, 8)).toEqual(["a0", "b0", "c0", "d0", "e0", "f0", "a1", "d1"]);
    // The others stay in line, for stories that fail to render.
    for (const count of [-1, 0, 1, 3, 8, 12, 50]) expect(ids(sizes, count).sort()).toEqual(ids(sizes, 12).sort());
  });

  it("samples a Storybook the size of Carbon from A to Z", () => {
    const names = Array.from({ length: 136 }, (_, i) => `c${String(i).padStart(3, "0")}`);
    const first = interleaveStories(stories(Object.fromEntries(names.map((name, i) => [name, 1 + (i % 7)]))), 24).slice(0, 24).map(({ group }) => group);
    expect(new Set(first).size).toBe(24);
    expect(first[0]).toBe("c000");
    expect(Number(first.at(-1)!.slice(1))).toBeGreaterThan(125);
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

  it("keeps credentials in addresses out of the dataset and the messages", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await captureRoutes({ out, url: app.url, routes: ["/settings?tab=a&token=s3cr3t#/x?code=s3cr3t", "/missing?api_key=s3cr3t"], count: 2, log });
    expect(groupsOf(await readFrames(out))).toEqual(["/settings?tab=a&token=REDACTED#/x?code=REDACTED"]);
    expect(messages).toEqual([expect.stringMatching(/^Left out \/missing\?api_key=REDACTED: .*api_key=REDACTED returned HTTP 404/)]);
    expect(await readFile(join(out, "dataset.jsonl"), "utf8") + messages.join()).not.toContain("s3cr3t");
  });

  it("signs in with a saved storage state", async ({ expect, onTestFinished }) => {
    const { dir, out } = await setUp();
    onTestFinished(dir.remove);
    const storageState = join(dir.path, "state.json");
    const options = { out, url: app.url, routes: ["/account"], count: 1, storageState };
    await expect(captureRoutes(options)).rejects.toThrow(/Cannot read the storage state: .*ENOENT/);
    await writeFile(storageState, "s3cr3t cookie");
    await expect(captureRoutes(options)).rejects.toThrow(/^\S*state\.json is not a Playwright storage state/);
    expect(existsSync(out)).toBe(false);

    await writeFile(storageState, JSON.stringify({
      cookies: [{ name: "sid", value: "1", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" }],
      origins: [{ origin: app.url, localStorage: [{ name: "user", value: "Ada" }] }],
    }));
    await captureRoutes(options);
    expect((await readFrames(out))[0]!.elements.map(({ text }) => text)).toEqual(["sid=1 Ada"]);
  });

  it("discovers stories and skips docs", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await captureRoutes({ out, storybook: `${app.url}/book/?path=/docs/button--docs`, count: 6, log });
    const frames = await readFrames(out);
    // Without titles in the index, the component is the start of the ID.
    expect(groupsOf(frames)).toEqual(["button", "card"]);
    expect(frames).toHaveLength(6);
    expect(frames.slice(0, 3).map(({ elements }) => elements.map(({ text }) => text))).toEqual([["button--primary"], ["card--plain"], ["button--ghost"]]);
    for (const { elements, meta } of frames) expect(elements[0]!.text.split("--")[0]).toBe(meta!.screenGroup);
    expect([...splitsByGroup(frames).values()].every(({ size }) => size === 1)).toBe(true);
  });

  it("samples stories across components and keeps each component in one split", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    const shown = (frames: Awaited<ReturnType<typeof readFrames>>) => frames.map(({ elements, meta }) => [elements[0]!.text, meta!.screenGroup]);
    await captureRoutes({ out, storybook: `${app.url}/titled`, count: 2, log });
    expect(shown(await readFrames(out))).toEqual([["components-accordion--a", "Components/Accordion"], ["components-button--a", "Components/Button"]]);
    expect(messages).toEqual(["6 pages found, but only 2 frames requested: 4 pages are left out. Stories are picked evenly from 3 components"]);

    const { splits } = await captureRoutes({ out, overwrite: true, storybook: `${app.url}/titled`, count: 6, log });
    const frames = await readFrames(out);
    expect(shown(frames).map(([text]) => text)).toEqual([
      "components-accordion--a", "components-button--a", "components-tag--a", "components-accordion--b", "components-button--b", "components-accordion--c",
    ]);
    expect([...splitsByGroup(frames).values()].every(({ size }) => size === 1)).toBe(true);
    expect(splits.val * splits.test).toBeGreaterThan(0);
  });

  it("warns about frames without elements and about pages without a dark theme", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    const empty = expect.stringMatching(/^Warning: 3 of 3 frames have no labelled elements: \/blank\. /);
    const dark = expect.stringMatching(/^Warning: no dark frames, .*prefers-color-scheme/);
    await captureRoutes({ out, url: app.url, routes: ["/blank"], log });
    expect(messages).toEqual([empty, dark]);

    messages.length = 0;
    await captureGeneric({ out, overwrite: true, url: `${app.url}/blank`, count: 6, seedStart: 0, log });
    expect(messages).toEqual([expect.stringMatching(/^Warning: 3 of 3 frames have no labelled elements\. /), dark]);

    messages.length = 0;
    await captureGeneric({ out, overwrite: true, url: `${app.url}/settings`, count: 6, seedStart: 0, log });
    expect(messages).toEqual([]);
  });

  it.for([["light", true], ["css", false], ["script", false], ["phone-css", false], ["phone-script", false], ["clock", false]] as const)(
    "tells over several routes whether the %s theme follows the colour scheme", async ([theme, warns], { expect, onTestFinished }) => {
      const { dir, out, messages, log } = await setUp();
      onTestFinished(dir.remove);
      // The second route is captured in dark first at one size, where no light frame exists that it could repeat.
      await captureRoutes({ out, url: app.url, routes: [`/theme/${theme}/a`, `/theme/${theme}/b`], count: 12, log });
      expect(messages.filter((message) => message.startsWith("Warning"))).toEqual(warns ? [expect.stringMatching(/^Warning: no dark frames, .*prefers-color-scheme/)] : []);
      const frames = await readFrames(out);
      // Checking the theme changes no frame: two of each size per route, or one without a dark theme.
      if (theme !== "clock") expect(frames).toHaveLength(theme === "light" ? 6 : theme.startsWith("phone") ? 8 : 12);
    });

  it("loads a page again at most once per size to check its theme, however many routes there are", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    const routes = Array.from({ length: 5 }, (_, i) => `/plain/${i}`);
    let loads = 0;
    const server = createServer((request, response) => {
      if (request.url!.startsWith("/plain/")) loads++;
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><button>Page ${request.url}</button>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(async () => {
      server.closeAllConnections();
      server.close();
      await dir.remove();
    });
    await captureRoutes({ out, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, routes, count: 30, log });
    // Every route is visited once in each of the six variants. Three more loads check the theme.
    expect(loads).toBe(routes.length * 6 + 3);
    expect(messages).toEqual([expect.stringMatching(/^Warning: no dark frames, /)]);
  });

  it("skips theme reloads when a dark visit never produced a readable frame", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    let loads = 0;
    const server = createServer((_request, response) => {
      loads++;
      response.writeHead(200, { "content-type": "text/html" }).end(
        `<!doctype html><script>let n = 0; window.__UILENS_CANVAS_GT__ = () => ({ screen_states: [], elements: [{ bbox: [10, 10, 60, 60], role: "button", states: [], text: "Tick " + n++ }] });</script>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(async () => {
      server.closeAllConnections();
      server.close();
      await dir.remove();
    });
    await expect(captureRoutes({ out, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, routes: ["/unstable"], log })).rejects.toThrow(/No frames were captured/);
    // Six variant visits only — no extra reloads to probe the colour scheme on an unreadable page.
    expect(loads).toBe(6);
    expect(messages).toHaveLength(6);
  });

  it("falls back to stories.json and combines stories with routes", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await captureRoutes({ out, url: app.url, routes: ["/settings"], storybook: `${app.url}/old`, count: 2, log });
    expect(groupsOf(await readFrames(out))).toEqual(["/settings", "a"]);
  });

  it("explains a missing Storybook and stories that fail to render", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await expect(captureRoutes({ out, storybook: `${app.url}/none` })).rejects.toThrow(/No Storybook index at .*\/none\/ \(.*index\.json: HTTP 404\)/);
    const authed = new URL(`${app.url}/none`);
    authed.username = "alice";
    authed.password = "s3cr3tpass";
    await expect(captureRoutes({ out, storybook: authed.href })).rejects.toThrow(/^((?!s3cr3tpass).)*REDACTED@/);
    await expect(captureRoutes({ out, storybook: `${app.url}/broken/index.html`, log })).rejects.toThrow(/No frames were captured/);
    expect(messages).toEqual(["Left out x--y: the story failed to render"]);
  });
});

// These count the open pages of a run through a spy on Playwright, so they run one by one.
describe("captureRoutes prefetching", () => {
  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const close = (server: Server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  /** `/slow/300` answers after 300 ms, `/poll` never goes idle, `/redirect*` and `/hop` lead elsewhere, and `/hangup` drops the connection. */
  const server = createServer((request, response) => {
    const path = new URL(request.url!, "http://localhost").pathname;
    if (path === "/hangup") return void request.socket.destroy();
    const next = ({ "/redirect": "/redirect/2", "/redirect/2": "/a", "/redirect-poll": "/poll" } as Record<string, string>)[path];
    if (next) return void response.writeHead(302, { location: next }).end();
    const body = path === "/away" ? `<script>setInterval(() => location.replace("/away?" + Math.random()), 40)</script>`
      : path === "/poll" ? `<script>setInterval(() => fetch("/ping?" + Math.random()), 100)</script>`
      : path === "/hop" ? `<script>onload = () => location.replace("/redirect")</script>`
      : path === "/bad-role" ? `<script>window.__UILENS_CANVAS_GT__ = () => ({ screen_states: [], elements: [{ bbox: [1, 2, 30, 40], role: "node_1", states: [], text: "" }] });</script>` : "";
    setTimeout(() => {
      response.writeHead(path === "/500" ? 500 : 200, { "content-type": "text/html" });
      response.end(`<!doctype html><meta name="viewport" content="width=device-width">
        <style>@media (prefers-color-scheme:dark){body{background:#111}}</style><h1>${path}</h1><button>Go</button>${body}`);
    }, Number(/^\/slow\/(\d+)/.exec(path)?.[1] ?? 0));
  });
  let url: string;
  let contexts: { opened: number; live: number; peak: number };

  beforeAll(async () => void (url = await listen(server)));
  afterAll(() => close(server));
  beforeEach(() => {
    const counts = (contexts = { opened: 0, live: 0, peak: 0 });
    const launch = chromium.launch.bind(chromium);
    vi.spyOn(chromium, "launch").mockImplementation(async (options) => {
      const browser = await launch(options);
      const close = browser.close.bind(browser);
      // Closing the browser would close leaked contexts too, so look just before.
      browser.close = async (reason) => {
        counts.live = browser.contexts().length;
        await close(reason);
      };
      browser.on("context", () => {
        counts.opened++;
        counts.peak = Math.max(counts.peak, browser.contexts().length);
      });
      return browser;
    });
  });
  afterEach(() => void vi.restoreAllMocks());

  it("keeps the order of a run without prefetching when pages load out of order", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    // The first page is the slowest to answer, and the second round waits behind the one that never goes idle.
    // That one is reached through a redirect, and must not be taken for a page that keeps navigating.
    await captureRoutes({ out, url, routes: ["/slow/900", "/slow/300", "/a", "/b", "/redirect-poll"], count: 9, log });
    const frames = await readFrames(out);
    expect(messages).toEqual([]);
    expect(frames.map(({ id, width, meta }) => `${id} ${meta!.screenGroup} ${width}`)).toEqual([
      "routes_00000 /slow/900 1280", "routes_00001 /slow/300 1024", "routes_00002 /a 390", "routes_00003 /b 1280", "routes_00004 /redirect-poll 1024",
      "routes_00005 /slow/900 1024", "routes_00006 /slow/300 390", "routes_00007 /a 1280", "routes_00008 /b 1024",
    ]);
    // One page per frame: nothing was loaded in vain near the end.
    expect(contexts).toEqual({ opened: 9, live: 0, peak: 4 });
  });

  it("opens a target alone until it gave a frame", async ({ expect, onTestFinished }) => {
    const { dir, out } = await setUp();
    onTestFinished(dir.remove);
    const openAtRequest: number[] = [];
    const watch = ({ url: path }: { url?: string }) => void (path === "/slow/301" && openAtRequest.push(contexts.opened));
    server.on("request", watch);
    onTestFinished(() => void server.off("request", watch));
    const summary = await captureRoutes({ out, url, routes: ["/slow/301"] });
    expect(openAtRequest).toHaveLength(6);
    expect(openAtRequest[0]).toBe(1);
    expect(summary.frames).toBe(6);
    expect(contexts).toEqual({ opened: 6, live: 0, peak: 4 });
  });

  it("opens every broken or redirecting route once and reports them in order", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    const gone = createServer();
    const refused = await listen(gone);
    await close(gone);
    await captureRoutes({ out, url, routes: ["/away", "/500", `${refused}/`, "/hangup", "/a"], log });
    expect(messages).toEqual([
      "Left out /away: it navigated away during the capture",
      expect.stringMatching(/^Left out \/500: .*HTTP 500/),
      expect.stringMatching(/^Left out http.*ERR_CONNECTION_REFUSED/),
      expect.stringMatching(/^Left out \/hangup: .*ERR_EMPTY_RESPONSE/),
    ]);
    expect((await readFrames(out)).map(({ meta }) => meta!.screenGroup)).toEqual(Array(6).fill("/a"));
    expect(contexts).toMatchObject({ opened: 4 + 6, live: 0 });
    expect(contexts.peak).toBeLessThanOrEqual(4);
  });

  /** Replace the screenshots of `/b`. Chromium on Linux does these things, but only now and then. */
  const breakScreenshot = (shoot: (page: Page) => Promise<Buffer>) => withBrowser(async (browser) => {
    const proto = Object.getPrototypeOf(await browser.newPage()) as Page;
    const original = proto.screenshot;
    vi.spyOn(proto, "screenshot").mockImplementation(function (this: Page, options) {
      return this.url().endsWith("/b") ? shoot(this) : original.call(this, options);
    });
  });

  it.each([
    "Protocol error (Page.captureScreenshot): Unable to capture screenshot",
    "Timeout 30000ms exceeded.",
  ])("leaves out only the page whose screenshot fails with: %s", async (reason) => {
    const { dir, out, messages, log } = await setUp();
    try {
      await breakScreenshot(() => Promise.reject(new Error(`page.screenshot: ${reason}\nCall log:\n  - taking page screenshot`)));
      await captureRoutes({ out, url, routes: ["/b", "/a"], log });
      expect(messages).toEqual(["Left out /b: the browser could not take its screenshot"]);
      expect(groupsOf(await readFrames(out))).toEqual(["/a"]);
    } finally {
      await dir.remove();
    }
  });

  it("does not wait for a screenshot that hangs because the page is replaced", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    await breakScreenshot(async (page) => {
      await page.evaluate(() => location.replace("/slow/100"));
      return new Promise<never>(() => {});
    });
    const started = performance.now();
    await captureRoutes({ out, url, routes: ["/b", "/a"], log });
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(messages).toEqual(["Left out /b: it navigated away during the capture"]);
    expect(groupsOf(await readFrames(out))).toEqual(["/a"]);
  });

  it("captures pages behind redirects, even when the clock lags behind the browser", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    // With this clock every request looks recent once the network is quiet.
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() / 100);
    await captureRoutes({ out, url, routes: ["/redirect", "/hop"], count: 4, log });
    expect(messages).toEqual([]);
    expect(groupsOf(await readFrames(out))).toEqual(["/hop", "/redirect"]);
  });

  it("closes pages that are still loading when the run fails", async ({ expect, onTestFinished }) => {
    const { dir, out, messages, log } = await setUp();
    onTestFinished(dir.remove);
    const started = performance.now();
    await expect(captureRoutes({ out, url, routes: ["/bad-role", "/slow/20000", "/slow/20001", "/hangup"], log })).rejects.toThrow(/unknown role "node_1"/);
    expect(performance.now() - started).toBeLessThan(15_000);
    // The dropped connection comes after the failure in capture order, so it is not reported.
    expect(messages).toEqual([]);
    expect(contexts).toEqual({ opened: 4, live: 0, peak: 4 });
  });

  it("waits for a repaint only after a scroll that moved the page", async ({ expect }) => {
    await withBrowser(async (browser) => {
      const page = await browser.newPage();
      const wait = vi.spyOn(page, "waitForTimeout");
      await page.setContent("<p>Short</p>");
      await scrollPage(page, 0);
      await scrollPage(page, 300);
      expect(wait).not.toHaveBeenCalled();

      await page.setContent(`<div style="height:5000px"></div>`);
      await scrollPage(page, 0);
      expect(wait).not.toHaveBeenCalled();
      await scrollPage(page, 300);
      expect(wait.mock.calls).toEqual([[150]]);
      expect(await page.evaluate(() => scrollY)).toBe(300);
      await scrollPage(page, 300);
      expect(wait).toHaveBeenCalledTimes(1);
      await scrollPage(page, 0);
      expect(wait).toHaveBeenCalledTimes(2);
    });
  });
});
