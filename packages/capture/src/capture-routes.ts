import { readFile } from "node:fs/promises";
import type { Page } from "playwright";
import { PAGE_VARIANTS, httpUrl, maxPageScroll, openPublicPage, scrollPage, withBrowser } from "./browser.js";
import { createPlaywrightCollector, isNavigationAbort } from "./playwright-collector.js";
import type { CaptureSummary, RoutesCaptureOptions } from "./types.js";

interface Target {
  url: URL;
  /** Route or story ID. Its frames stay in one split. */
  group: string;
  story: boolean;
}

/** The part of a Storybook index this capture needs. */
interface StoryEntry {
  id?: string;
  type?: string;
  parameters?: { docsOnly?: boolean };
}

function routeTargets(routes: readonly string[], base?: URL): Target[] {
  const urls = routes.map((route) => {
    if (!base && !URL.canParse(route)) throw new Error(`"${route}" is a path, so it needs --url`);
    return httpUrl(route, base);
  });
  const origin = (base ?? urls[0])?.origin;
  return urls.map((url) => ({ url, group: url.origin === origin ? url.pathname + url.search + url.hash : url.href, story: false }));
}

async function storyTargets(address: string): Promise<Target[]> {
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
      reason ||= `${url.href}: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }
    const entries = index?.entries ?? index?.stories;
    if (!entries) continue;
    const ids = Object.entries(entries).filter(([, { type, parameters }]) => type !== "docs" && !parameters?.docsOnly).map(([key, { id }]) => id ?? key);
    if (!ids.length) throw new Error(`${url.href} lists no stories`);
    return ids.map((id) => {
      const story = new URL("iframe.html", root);
      story.search = new URLSearchParams({ id, viewMode: "story" }).toString();
      return { url: story, group: id, story: true };
    });
  }
  throw new Error(`No Storybook index at ${root.href}${reason && ` (${reason})`}`);
}

async function findTargets({ url, routes = [], routesFile, storybook }: RoutesCaptureOptions): Promise<Target[]> {
  const lines = routesFile ? (await readFile(routesFile, "utf8")).split("\n") : [];
  const wanted = [...routes, ...lines.filter((line) => !line.trim().startsWith("#"))].map((route) => route.trim()).filter(Boolean);
  if (!wanted.length && routesFile) throw new Error(`${routesFile} lists no routes`);
  if (!wanted.length && (url || !storybook)) throw new Error("The routes capture needs --routes, --routes-file or --storybook");

  const targets = [...routeTargets(wanted, url ? httpUrl(url) : undefined), ...(storybook ? await storyTargets(storybook) : [])];
  return [...new Map(targets.map((target) => [target.url.href, target])).values()];
}

/** A page that cannot be captured. Anything else, such as a full disk, stops the run. */
class PageError extends Error {}

async function openTarget(page: Page, { url, story }: Target): Promise<void> {
  try {
    await openPublicPage(page, url);
    if (story) await waitForStory(page);
  } catch (error) {
    // Playwright adds a call log below the first line.
    throw new PageError((error instanceof Error ? error.message : String(error)).split("\n")[0]);
  }
}

async function waitForStory(page: Page): Promise<void> {
  await page.waitForFunction(() => !/\bsb-show-preparing/.test(document.body.className), undefined, { timeout: 10_000 });
  if (await page.evaluate(() => /\bsb-show-(errordisplay|nopreview)\b/.test(document.body.className))) throw new Error("the story failed to render");
}

/**
 * Capture a list of routes, a Storybook, or both, at several viewports and in
 * light and dark. It only loads and scrolls; it never clicks or types. Every
 * target gets a frame before any gets a second one, and all frames of a target
 * share a split. A target that does not load is reported and left out.
 */
export async function captureRoutes(options: RoutesCaptureOptions): Promise<CaptureSummary> {
  const { out, overwrite, roles, mergeCanvasHook, count = 120, log = () => {} } = options;
  const targets = await findTargets(options);
  if (count < targets.length) log(`${targets.length} pages found, but only ${count} frames requested: the last ${targets.length - count} pages are left out`);

  const collector = createPlaywrightCollector({ out, overwrite, roles, mergeCanvasHook, prefix: "routes", maxFrames: count, log });
  await collector.ready();

  // Each round visits every target once, and neighbours get different variants.
  let jobs = PAGE_VARIANTS.flatMap((_, round) =>
    targets.map((target, index) => ({ target, variant: PAGE_VARIANTS[(round + index) % PAGE_VARIANTS.length]! })));
  await withBrowser(async (browser) => {
    for (let job = jobs.shift(); job && collector.size < count; job = jobs.shift()) {
      const { target, variant } = job;
      // Share what is left among the remaining visits, so short pages are made up for later.
      const quota = Math.ceil((count - collector.size) / (jobs.length + 1));
      const context = await browser.newContext({ ...variant, deviceScaleFactor: 1, reducedMotion: "reduce" });
      try {
        const page = await context.newPage();
        await openTarget(page, target);

        const maxScroll = await maxPageScroll(page);
        // Stops closer than a quarter of the screen would be near copies of each other.
        const stops = Math.min(quota, Math.ceil(maxScroll / (variant.viewport.height / 4)) + 1);
        for (let stop = 0; stop < stops; stop++) {
          await scrollPage(page, stops === 1 ? 0 : Math.round((maxScroll * stop) / (stops - 1)));
          await collector.capture(page, { screenGroup: target.group, settleMs: 0 });
        }
      } catch (error) {
        const reason = error instanceof PageError ? error.message : isNavigationAbort(error) ? "it navigated away during the capture" : undefined;
        if (reason === undefined) throw error;
        log(`Left out ${target.group}: ${reason}`);
        jobs = jobs.filter((other) => other.target !== target);
      } finally {
        await context.close();
      }
    }
  }).catch(async (error: unknown) => {
    await collector.abort();
    throw error;
  });
  return collector.finish();
}
