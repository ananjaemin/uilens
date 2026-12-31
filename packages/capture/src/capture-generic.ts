import { PAGE_VARIANTS, httpUrl, maxPageScroll, openPublicPage, scrollPage, withBrowser } from "./browser.js";
import { DatasetWriter } from "./dataset.js";
import { readStable, unstable } from "./page-view.js";
import { splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type CaptureOptions, type CaptureSummary } from "./types.js";

/**
 * Capture a public page at several viewports, colour schemes and scroll offsets.
 * It only loads and scrolls; it never clicks or types. Identical frames are
 * skipped, and so are those where the page changed while it was read, so a page
 * can yield fewer frames than `count`.
 *
 * All frames show the same page, so the split here is per frame. Use separate
 * pages or deployments when you need a test set with unseen content.
 */
export async function captureGeneric(options: CaptureOptions): Promise<CaptureSummary> {
  if (!options.url) throw new Error("The generic capture needs --url");
  const url = httpUrl(options.url);

  const writer = await DatasetWriter.create(options.out, "generic", options.roles ?? WEBAPP_ROLES, options.overwrite);

  let skipped = "";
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
        const shot = await readStable(page, { hook: options.mergeCanvasHook ? "prefer" : "ignore", merge: true });
        if (!shot) {
          skipped = unstable(page);
          continue;
        }
        const { screen_states, elements, png } = shot;
        await writer.add({ screen_states, elements, png, viewport, split: splitForSeed(options.seedStart + writer.size) });
      }
      await context.close();
    }
    if (!writer.size) throw new Error(`No frames were captured. ${skipped}`);
  }).catch(async (error: unknown) => {
    writer.abort();
    throw error;
  });
  return writer.finish();
}
