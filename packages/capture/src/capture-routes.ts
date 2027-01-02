import { readFile } from "node:fs/promises";
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from "playwright";
import { frameWarnings } from "./capture-generic.js";
import { PAGE_VARIANTS, httpUrl, maxPageScroll, openPublicPage, screenshot, scrollPage, withBrowser } from "./browser.js";
import { createPlaywrightCollector, isNavigationAbort } from "./playwright-collector.js";
import type { CaptureSummary, RoutesCaptureOptions } from "./types.js";
import { redactInvalidUrl, redactUrl } from "./url.js";

interface Target {
  url: URL;
  /** Route without credentials, or the component of a story. Its frames stay in one split. */
  group: string;
  /** Route without credentials, or story ID, for messages. */
  name: string;
  story: boolean;
}

interface Visit {
  target: Target;
  variant: (typeof PAGE_VARIANTS)[number];
}

/** The part of a Storybook index this capture needs. */
interface StoryEntry {
  id?: string;
  /** Component, such as `Components/Button`. Version 6 also calls it `kind`. */
  title?: string;
  kind?: string;
  type?: string;
  parameters?: { docsOnly?: boolean };
}

function routeTargets(routes: readonly string[], base?: URL): Target[] {
  const urls = routes.map((route) => {
    if (!base && !URL.canParse(route)) throw new Error(`"${redactInvalidUrl(route)}" is a path, so it needs --url`);
    return httpUrl(route, base);
  });
  const origin = (base ?? urls[0])?.origin;
  return urls.map((url) => {
    const name = redactUrl(url.origin === origin ? url.pathname + url.search + url.hash : url.href);
    return { url, group: name, name, story: false };
  });
}

/**
 * One story of every component, then a second one of each, and so on. An index is sorted by name, so
 * where `count` ends within a round, that round starts with components from all over the list.
 */
export function interleaveStories<T extends { group: string }>(stories: readonly T[], count: number): T[] {
  const components = new Map<string, T[]>();
  for (const story of stories) components.set(story.group, [...(components.get(story.group) ?? []), story]);

  const ordered: T[] = [];
  for (let round = 0; ordered.length < stories.length; round++) {
    const next = [...components.values()].flatMap((own) => own.slice(round, round + 1));
    const left = count - ordered.length;
    const first = new Set(left > 0 && left < next.length ? Array.from({ length: left }, (_, i) => next[Math.floor((i * next.length) / left)]!) : []);
    ordered.push(...first, ...next.filter((story) => !first.has(story)));
  }
  return ordered;
}

async function storyTargets(address: string, count: number): Promise<Target[]> {
  const root = httpUrl(address);
  root.search = root.hash = "";
  root.pathname = root.pathname.replace(/(index|iframe)\.html$/, "").replace(/\/*$/, "/");

  let reason = "";
  // Storybook 7 and later write index.json, version 6 writes stories.json.
  for (const name of ["index.json", "stories.json"]) {
    const url = new URL(name, root);
    let index: { entries?: Record<string, StoryEntry>; stories?: Record<string, StoryEntry> };
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      index = (await response.json()) as typeof index;
    } catch (error) {
      reason ||= `${redactUrl(url.href)}: ${redactUrl(error instanceof Error ? error.message : String(error))}`;
      continue;
    }
    const entries = index?.entries ?? index?.stories;
    if (!entries) continue;
    const stories = Object.entries(entries).filter(([, { type, parameters }]) => type !== "docs" && !parameters?.docsOnly);
    if (!stories.length) throw new Error(`${redactUrl(url.href)} lists no stories`);
    return interleaveStories(stories.map(([key, { id = key, title, kind }]) => {
      const story = new URL("iframe.html", root);
      story.search = new URLSearchParams({ id, viewMode: "story" }).toString();
      return { url: story, group: title || kind || id.split("--")[0]!, name: id, story: true };
    }), count);
  }
  throw new Error(`No Storybook index at ${redactUrl(root.href)}${reason && ` (${reason})`}`);
}

async function findTargets({ url, routes = [], routesFile, storybook }: RoutesCaptureOptions, count: number): Promise<Target[]> {
  const lines = routesFile ? (await readFile(routesFile, "utf8")).split("\n") : [];
  const wanted = [...routes, ...lines.filter((line) => !line.trim().startsWith("#"))].map((route) => route.trim()).filter(Boolean);
  if (!wanted.length && routesFile) throw new Error(`${routesFile} lists no routes`);
  if (!wanted.length && (url || !storybook)) throw new Error("The routes capture needs --routes, --routes-file or --storybook");

  const unique = (targets: Target[]) => [...new Map(targets.map((target) => [target.url.href, target])).values()];
  const pages = unique(routeTargets(wanted, url ? httpUrl(url) : undefined));
  return unique([...pages, ...(storybook ? await storyTargets(storybook, count - pages.length) : [])]);
}

/** A page that cannot be captured. Anything else, such as a full disk, stops the run. */
class PageError extends Error {}

const NAVIGATED_AWAY = "it navigated away during the capture";

/**
 * Chromium gives this error, among others, when a page is replaced while its picture is taken. It does
 * not say so, so the page is left out without naming a cause.
 */
const isScreenshotFailure = (error: unknown) => /unable to capture screenshot/i.test(String(error));

async function openTarget(page: Page, { url, story }: Target): Promise<void> {
  const navigations: number[] = [];
  const onRequest = (request: Request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations.push(performance.now());
  };
  page.on("request", onRequest);
  try {
    const quiet = await openPublicPage(page, url);
    // Redirects end in a quiet page, or lie seconds back on one that polls. A page that still jumps
    // around would block its screenshot for 30 seconds.
    const recent = performance.now() - 500;
    if (!quiet && navigations.filter((time) => time > recent).length > 1) throw new Error(NAVIGATED_AWAY);
    if (story) await waitForStory(page);
  } catch (error) {
    // Playwright adds a call log below the first line.
    throw new PageError(redactUrl((error instanceof Error ? error.message : String(error)).split("\n")[0]!));
  } finally {
    page.off("request", onRequest);
  }
}

async function waitForStory(page: Page): Promise<void> {
  await page.waitForFunction(() => !/\bsb-show-preparing/.test(document.body.className), undefined, { timeout: 10_000 });
  if (await page.evaluate(() => /\bsb-show-(errordisplay|nopreview)\b/.test(document.body.className))) throw new Error("the story failed to render");
}

/**
 * Whether a page opened in dark looks different in light. Undefined when that cannot be told: the page
 * also changes by itself, or it may only look while it loads and `mayReload` does not allow to check that.
 * Leaves the page in any state, so call this after its last capture.
 */
async function followsColorScheme(page: Page, { story }: Target, mayReload: () => boolean): Promise<boolean | undefined> {
  const top = await page.evaluate(() => scrollY);
  const dark = await screenshot(page);
  const compare = async (reload: boolean): Promise<boolean | undefined> => {
    const looksDark = async (colorScheme: "light" | "dark") => {
      await page.emulateMedia({ colorScheme });
      if (reload) {
        await page.reload({ waitUntil: "load", timeout: 45_000 });
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
        if (story) await waitForStory(page);
        await scrollPage(page, top);
      }
      return dark.equals(await screenshot(page));
    };
    if (await looksDark("light")) return false;
    // Something else than the theme changed when the first picture does not come back.
    return (await looksDark("dark")) || undefined;
  };
  // Some pages read the colour scheme only while they load.
  const live = await compare(false);
  if (live !== false) return live;
  return mayReload() ? compare(true) : undefined;
}

/** Pages that may be open at once: the one being captured and those loading behind it. */
const PREFETCH_CONCURRENCY = 4;

/** Loads the pages of upcoming visits. How a load ended is only known to whoever asks for that page. */
class Prefetcher {
  private readonly open = new Map<Visit, { context: Promise<BrowserContext>; page: Promise<Page> }>();
  /** Targets that gave a frame. Any other target is opened once at a time, as it may be broken. */
  private readonly trusted = new Set<Target>();

  constructor(private readonly browser: Browser, private readonly storageState: BrowserContextOptions["storageState"]) {}

  /** Start loading `visits`, given in capture order. */
  fill(visits: readonly Visit[]): void {
    for (const visit of visits) {
      if (this.open.has(visit)) continue;
      if (!this.trusted.has(visit.target) && [...this.open.keys()].some(({ target }) => target === visit.target)) continue;
      const context = this.browser.newContext({ ...visit.variant, storageState: this.storageState, deviceScaleFactor: 1, reducedMotion: "reduce" });
      const page = context.then(async (opened) => {
        const page = await opened.newPage();
        await openTarget(page, visit.target);
        return page;
      });
      // The error is for the turn of this visit, which may be later or never.
      page.catch(() => {});
      this.open.set(visit, { context, page });
    }
  }

  page(visit: Visit): Promise<Page> {
    return this.open.get(visit)!.page;
  }

  trust(target: Target): void {
    this.trusted.add(target);
  }

  /** Close the pages of these visits, also when they are still loading. */
  async close(visits: Iterable<Visit> = [...this.open.keys()]): Promise<void> {
    await Promise.all([...visits].map(async (visit) => {
      const context = this.open.get(visit)?.context;
      this.open.delete(visit);
      // Without a context there is nothing to close, and `page` has the error.
      await context?.then((opened) => opened.close(), () => {});
    }));
  }
}

/** Read up front, so that a wrong path fails before anything is written. */
async function readStorageState(path: string): Promise<BrowserContextOptions["storageState"]> {
  try {
    const state = JSON.parse(await readFile(path, "utf8")) as { cookies?: unknown; origins?: unknown } | null;
    if (Array.isArray(state?.cookies) && Array.isArray(state.origins)) return state as Exclude<BrowserContextOptions["storageState"], string>;
  } catch (error) {
    // The message of a syntax error quotes the file, which holds session cookies.
    if (!(error instanceof SyntaxError)) throw new Error(`Cannot read the storage state: ${(error as Error).message}`);
  }
  throw new Error(`${path} is not a Playwright storage state. Write one with context.storageState({ path })`);
}

/**
 * Capture a list of routes, a Storybook, or both, at several viewports and in
 * light and dark. It only loads and scrolls; it never clicks or types. Every
 * target gets a frame before any gets a second one, and all frames of a route,
 * or of a Storybook component, share a split. A target that does not load is
 * reported and left out.
 */
export async function captureRoutes(options: RoutesCaptureOptions): Promise<CaptureSummary> {
  const { out, overwrite, roles, mergeCanvasHook, count = 120, log = () => {} } = options;
  const storageState = options.storageState === undefined ? undefined : await readStorageState(options.storageState);
  const targets = await findTargets(options, count);
  if (count < targets.length) {
    const components = new Set(targets.filter(({ story }) => story).map(({ group }) => group)).size;
    const left = targets.length - count;
    log(`${targets.length} pages found, but only ${count} frames requested: ${components
      ? `${left} pages are left out. Stories are picked evenly from ${components} components`
      : `the last ${left} pages are left out`}`);
  }

  const empty: string[] = [];
  let unreadable = 0;
  let hasDarkTheme = false;
  /** A page looked the same in dark as in light, also after it was loaded again. */
  let looksSame = false;
  /**
   * Sizes at which a page was loaded again to check its theme. That can take seconds, so it is done once
   * for each, however many targets there are. Every size counts, as some styles are only for phones.
   */
  const reloadedAt = new Set<string>();
  const collector = createPlaywrightCollector({
    out, overwrite, roles, mergeCanvasHook, prefix: "routes", maxFrames: count,
    onFrame: ({ screenGroup, elements }) => void (elements || empty.push(screenGroup)),
    log: (message) => {
      unreadable++;
      log(message);
    },
  });
  await collector.ready();

  // Each round visits every target once, and neighbours get different variants.
  let jobs: Visit[] = PAGE_VARIANTS.flatMap((_, round) =>
    targets.map((target, index) => ({ target, variant: PAGE_VARIANTS[(round + index) % PAGE_VARIANTS.length]! })));
  await withBrowser(async (browser) => {
    const prefetcher = new Prefetcher(browser, storageState);
    try {
      for (let job = jobs[0]; job && collector.size < count; job = jobs[0]) {
        const { target, variant } = job;
        const left = count - collector.size;
        // Share what is left among the remaining visits, so short pages are made up for later.
        const quota = Math.ceil(left / jobs.length);
        // Every visit but the last ones is owed a frame, so no page is loaded in vain.
        prefetcher.fill(jobs.slice(0, Math.min(PREFETCH_CONCURRENCY, left)));
        const before = collector.size;
        let dropped = [job];
        try {
          const page = await prefetcher.page(job);

          const maxScroll = await maxPageScroll(page);
          // Stops closer than a quarter of the screen would be near copies of each other.
          const stops = Math.min(quota, Math.ceil(maxScroll / (variant.viewport.height / 4)) + 1);
          let readable = false;
          for (let stop = 0; stop < stops; stop++) {
            await scrollPage(page, stops === 1 ? 0 : Math.round((maxScroll * stop) / (stops - 1)));
            const failures = unreadable;
            const added = await collector.capture(page, { screenGroup: target.group, settleMs: 0 });
            if (added || unreadable === failures) readable = true;
          }
          if (collector.size > before) prefetcher.trust(target);
          // Duplicates do not tell: with several targets, the dark frame of one is often its first at that size.
          if (variant.colorScheme === "dark" && !hasDarkTheme && readable) {
            const size = `${variant.viewport.width}x${variant.viewport.height}`;
            const mayReload = () => !reloadedAt.has(size) && !!reloadedAt.add(size);
            // The frames are already taken, so a page that fails here only leaves the question open.
            const follows = await followsColorScheme(page, target, mayReload).catch(() => undefined);
            if (follows) hasDarkTheme = true;
            else if (follows === false) looksSame = true;
          }
        } catch (error) {
          const reason = error instanceof PageError ? error.message
            : isNavigationAbort(error) ? NAVIGATED_AWAY
            : isScreenshotFailure(error) ? "the browser could not take its screenshot"
            : undefined;
          if (reason === undefined) throw error;
          log(`Left out ${target.name}: ${reason}`);
          dropped = jobs.filter((other) => other.target === target);
        }
        jobs = jobs.filter((other) => !dropped.includes(other));
        await prefetcher.close(dropped);
      }
    } finally {
      await prefetcher.close();
    }
  }).catch(async (error: unknown) => {
    await collector.abort();
    throw error;
  });
  const summary = await collector.finish();
  const dark = { frames: Number(hasDarkTheme), duplicates: Number(looksSame) };
  for (const warning of frameWarnings({ frames: summary.frames, empty: empty.length, dark, where: [...new Set(empty)] })) log(warning);
  return summary;
}
