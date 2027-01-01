import { PAGE_VARIANTS, httpUrl, maxPageScroll, openPublicPage, scrollPage, withBrowser } from "./browser.js";
import { DatasetWriter } from "./dataset.js";
import { readStable, unstable } from "./page-view.js";
import { splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type CaptureOptions, type CaptureSummary } from "./types.js";

/** What is worth knowing about frames that were captured without an error, but teach a model little. */
export function frameWarnings({ frames, empty, dark, where = [] }: {
  frames: number;
  /** Frames without a single labelled element. */
  empty: number;
  dark: { frames: number; duplicates: number };
  /** Pages with empty frames. */
  where?: readonly string[];
}): string[] {
  const warnings: string[] = [];
  if (empty) {
    const pages = where.length ? `: ${where.slice(0, 5).join(", ")}${where.length > 5 ? ` and ${where.length - 5} more` : ""}` : "";
    warnings.push(`Warning: ${empty} of ${frames} frames have no labelled elements${pages}. Check that the page had loaded and uses HTML controls or ARIA roles`);
  }
  if (!dark.frames && dark.duplicates) {
    warnings.push("Warning: no dark frames, as the pages look the same in light and dark. They may not follow prefers-color-scheme; a theme switch of their own needs the record command or createPlaywrightCollector");
  }
  return warnings;
}

/**
 * Capture a public page at several viewports, colour schemes and scroll offsets.
 * It only loads and scrolls; it never clicks or types. Identical frames are
 * skipped, and so are those where the page changed while it was read, so a page
 * can yield fewer frames than `count`.
 *
 * All frames show the same page, so the split here is per frame. Use separate
 * pages or deployments when you need a test set with unseen content.
 */
export async function captureGeneric(options: CaptureOptions & { /** Receives warnings. */ log?: (message: string) => void }): Promise<CaptureSummary> {
  if (!options.url) throw new Error("The generic capture needs --url");
  const url = httpUrl(options.url);

  const writer = await DatasetWriter.create(options.out, "generic", options.roles ?? WEBAPP_ROLES, options.overwrite);

  let skipped = "";
  let empty = 0;
  const dark = { frames: 0, duplicates: 0 };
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
        const added = await writer.add({ screen_states, elements, png, viewport, split: splitForSeed(options.seedStart + writer.size) });
        if (added && !elements.length) empty++;
        if (colorScheme === "dark") dark[added ? "frames" : "duplicates"]++;
      }
      await context.close();
    }
    if (!writer.size) throw new Error(`No frames were captured. ${skipped}`);
  }).catch(async (error: unknown) => {
    writer.abort();
    throw error;
  });
  const summary = await writer.finish();
  for (const warning of frameWarnings({ frames: summary.frames, empty, dark })) options.log?.(warning);
  return summary;
}
