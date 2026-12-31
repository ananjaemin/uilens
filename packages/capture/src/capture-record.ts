import { setTimeout as delay } from "node:timers/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import { goto, httpUrl } from "./browser.js";
import { createPlaywrightCollector } from "./playwright-collector.js";
import type { CaptureSummary, RecordCaptureOptions } from "./types.js";
import { redactUrl } from "./url.js";

/** A person needs time to see a change, so captures can wait longer than in a test. */
const SETTLE_MS = 350;

/**
 * Open the app in a browser window and capture it while a person uses it: after
 * each navigation, click, Enter and Escape, and on Alt+Shift+S or Ctrl+Shift+S.
 * Nothing is drawn on the page. It stops at `count` frames, when the last tab
 * closes, on Ctrl+C or when `signal` aborts, and then writes the dataset.
 */
export async function captureRecord(options: RecordCaptureOptions): Promise<CaptureSummary> {
  const { out, overwrite, roles, mergeCanvasHook, count = 60, viewport = { width: 1280, height: 720 }, headless = false, signal, log = () => {} } = options;
  if (!options.url) throw new Error("The record capture needs --url");
  const url = httpUrl(options.url);
  signal?.throwIfAborted();

  let stop = (_reason: string) => {};
  const stopped = new Promise<string>((resolve) => (stop = resolve));
  const collector = createPlaywrightCollector({
    out,
    overwrite,
    roles,
    mergeCanvasHook,
    prefix: "record",
    maxFrames: count,
    log,
    onError: () => stop("Capture failed"),
    onFrame({ frames, screenGroup, elements }) {
      log(`[${frames}/${count}] ${screenGroup}: ${elements} elements`);
      if (frames >= count) stop(`Reached ${count} frames`);
    },
  });
  await collector.ready();

  const onSignal = () => stop("Interrupted");
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  signal?.addEventListener("abort", onSignal, { once: true });
  if (signal?.aborted) onSignal();
  try {
    // By default Playwright closes the browser on Ctrl+C and exits before the dataset is written.
    const browser = options.browser ?? (await chromium.launch({ headless, handleSIGINT: false, handleSIGTERM: false }));
    let context: BrowserContext | undefined;
    try {
      context = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: "reduce" });
      const watch = (page: Page) => {
        collector.attach(page, { settleMs: SETTLE_MS, hotkey: true });
        // With a listener, Playwright leaves alert and confirm boxes to the person at the window.
        if (!headless && !options.browser) page.on("dialog", () => {});
        page.on("close", () => {
          if (!context?.pages().length) stop("The browser window was closed");
        });
      };
      context.on("page", watch);
      context.on("close", () => stop("The browser window was closed"));

      const page = await context.newPage();
      const opened = goto(page, url, { waitUntil: "commit", timeout: 45_000 }).then(() => stopped);
      log(`Recording ${redactUrl(url.href)}. Use the app as usual; Alt+Shift+S or Ctrl+Shift+S captures a hover or a toast. Close the window or press Ctrl+C to finish`);
      log(`${await Promise.race([stopped, opened])}, finishing`);
      context.off("page", watch);

      const summary = collector.finish();
      // An open alert box blocks the last capture. Closing the context below releases it.
      await Promise.race([summary.catch(() => {}), delay(5_000, undefined, { ref: false })]);
      return summary;
    } finally {
      if (options.browser) await context?.close();
      else await browser.close();
    }
  } catch (error) {
    await collector.abort();
    throw error;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    signal?.removeEventListener("abort", onSignal);
  }
}
