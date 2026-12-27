import { screenshot, withBrowser } from "./browser.js";
import { DatasetWriter } from "./dataset.js";
import { labelPage } from "./label-page.js";
import { splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type CaptureOptions, type CaptureSummary, type Viewport } from "./types.js";

const VIEWPORTS: readonly Viewport[] = [
  { width: 1280, height: 720 },
  { width: 1024, height: 640 },
  { width: 390, height: 844 },
];
const COLOR_SCHEMES = ["light", "dark"] as const;

/**
 * Capture a public page at several viewports, colour schemes and scroll offsets.
 * It only loads and scrolls; it never clicks or types. Identical frames are
 * skipped, so a short page can yield fewer frames than `count`.
 *
 * All frames show the same page, so the split here is per frame. Use separate
 * pages or deployments when you need a test set with unseen content.
 */
export async function captureGeneric(options: CaptureOptions): Promise<CaptureSummary> {
  if (!options.url) throw new Error("The generic capture needs --url");
  const url = new URL(options.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error(`Only http and https URLs are supported, got ${url.protocol}`);

  const writer = await DatasetWriter.create(options.out, "generic", WEBAPP_ROLES, options.overwrite);
  const variants = COLOR_SCHEMES.flatMap((colorScheme) => VIEWPORTS.map((viewport) => ({ colorScheme, viewport })));

  await withBrowser(async (browser) => {
    for (const [index, { colorScheme, viewport }] of variants.entries()) {
      // Share what is left among the remaining variants, so short pages are made up for later.
      const quota = Math.ceil((options.count - writer.size) / (variants.length - index));
      if (quota <= 0) break;

      const context = await browser.newContext({ viewport, colorScheme, deviceScaleFactor: 1, reducedMotion: "reduce" });
      const page = await context.newPage();
      const response = await page.goto(url.href, { waitUntil: "load", timeout: 45_000 });
      if (response && !response.ok()) throw new Error(`${url.href} returned HTTP ${response.status()}`);
      // Pages with polling or sockets never go idle, so this wait is best effort.
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

      const maxScroll = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - innerHeight));
      const stops = maxScroll === 0 ? 1 : quota;
      for (let stop = 0; stop < stops; stop++) {
        const top = stops === 1 ? 0 : Math.round((maxScroll * stop) / (stops - 1));
        await page.evaluate((y) => window.scrollTo({ top: y, behavior: "instant" }), top);
        await page.waitForTimeout(150);
        const truth = await page.evaluate(labelPage);
        const split = splitForSeed(options.seedStart + writer.size);
        await writer.add({ ...truth, split, viewport, png: await screenshot(page) });
      }
      await context.close();
    }
  });
  return writer.finish();
}
