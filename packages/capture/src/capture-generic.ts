import { PAGE_VARIANTS, httpUrl, maxPageScroll, openPublicPage, screenshot, scrollPage, withBrowser } from "./browser.js";
import { DatasetWriter } from "./dataset.js";
import { labelPage } from "./label-page.js";
import { mergeTruth } from "./playwright-collector.js";
import { splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type CaptureOptions, type CaptureSummary } from "./types.js";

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
  const url = httpUrl(options.url);

  const writer = await DatasetWriter.create(options.out, "generic", options.roles ?? WEBAPP_ROLES, options.overwrite);

  await withBrowser(async (browser) => {
    for (const [index, { colorScheme, viewport }] of PAGE_VARIANTS.entries()) {
      // Share what is left among the remaining variants, so short pages are made up for later.
      const quota = Math.ceil((options.count - writer.size) / (PAGE_VARIANTS.length - index));
      if (quota <= 0) break;

      const context = await browser.newContext({ viewport, colorScheme, deviceScaleFactor: 1, reducedMotion: "reduce" });
      const page = await context.newPage();
      await openPublicPage(page, url);

      const maxScroll = await maxPageScroll(page);
      const stops = maxScroll === 0 ? 1 : quota;
      for (let stop = 0; stop < stops; stop++) {
        await scrollPage(page, stops === 1 ? 0 : Math.round((maxScroll * stop) / (stops - 1)));
        const hook = options.mergeCanvasHook ? await page.evaluate(() => window.__UILENS_CANVAS_GT__?.() ?? null) : null;
        const truth = mergeTruth(await page.evaluate(labelPage), hook);
        const split = splitForSeed(options.seedStart + writer.size);
        await writer.add({ ...truth, split, viewport, png: await screenshot(page) });
      }
      await context.close();
    }
  }).catch(async (error: unknown) => {
    writer.abort();
    throw error;
  });
  return writer.finish();
}
