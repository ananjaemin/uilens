import { chromium, type Browser, type Page } from "playwright";
import type { Viewport } from "./types.js";

export async function withBrowser<T>(run: (browser: Browser) => Promise<T>): Promise<T> {
  const browser = await chromium.launch({ headless: true });
  try {
    return await run(browser);
  } finally {
    await browser.close();
  }
}

/** A demo page that turns any script error into a failed capture. */
export async function openDemoPage(browser: Browser): Promise<{ page: Page; load(url: URL, viewport: Viewport): Promise<void> }> {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  let pageError: Error | undefined;
  page.on("pageerror", (error) => (pageError = error));
  return {
    page,
    async load(url, viewport) {
      await page.setViewportSize(viewport);
      await page.goto(url.href);
      await page.waitForFunction(() => document.documentElement.dataset.ready === "true").catch((error: unknown) => {
        throw pageError ?? error;
      });
      if (pageError) throw pageError;
    },
  };
}

/** Viewport screenshot in CSS pixels, with animations and the text caret frozen. */
export const screenshot = (page: Page): Promise<Buffer> =>
  page.screenshot({ type: "png", animations: "disabled", caret: "hide", scale: "css" });
