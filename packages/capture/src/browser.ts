import { chromium, type Browser, type Page, type Response } from "playwright";
import type { Viewport } from "./types.js";
import { redactError, redactInvalidUrl, redactUrl } from "./url.js";

export async function withBrowser<T>(run: (browser: Browser) => Promise<T>): Promise<T> {
  const browser = await chromium.launch({ headless: true });
  try {
    return await run(browser);
  } finally {
    await browser.close();
  }
}

/** Sizes and colour schemes for pages that are captured without a script of their own. */
export const PAGE_VARIANTS: readonly { colorScheme: "light" | "dark"; viewport: Viewport }[] = (["light", "dark"] as const).flatMap((colorScheme) => [
  { colorScheme, viewport: { width: 1280, height: 720 } },
  { colorScheme, viewport: { width: 1024, height: 640 } },
  { colorScheme, viewport: { width: 390, height: 844 } },
]);

export function httpUrl(value: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new Error(`"${redactInvalidUrl(value)}" is not a valid URL`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error(`Only http and https URLs are supported, got ${url.protocol}`);
  return url;
}

/** `page.goto` without credentials in its errors, which quote the URL. */
export const goto = (page: Page, url: URL, options?: Parameters<Page["goto"]>[1]): Promise<Response | null> =>
  page.goto(url.href, options).catch((error: unknown) => {
    throw redactError(error);
  });

/** Open a page that has no ready signal and wait until it looks loaded. Returns false when its network never went quiet. */
export async function openPublicPage(page: Page, url: URL): Promise<boolean> {
  const response = await goto(page, url, { waitUntil: "load", timeout: 45_000 });
  if (response && !response.ok()) throw new Error(`${redactUrl(url.href)} returned HTTP ${response.status()}`);
  // Pages with polling or sockets never go idle, so this wait is best effort.
  return page.waitForLoadState("networkidle", { timeout: 5_000 }).then(() => true, () => false);
}

/** Scroll the document to `top` and wait for it to repaint. Nothing repaints when it is already there. */
export async function scrollPage(page: Page, top: number): Promise<void> {
  const moved = await page.evaluate((y) => {
    const before = window.scrollY;
    window.scrollTo({ top: y, behavior: "instant" });
    return window.scrollY !== before;
  }, top);
  if (moved) await page.waitForTimeout(150);
}

export const maxPageScroll = (page: Page): Promise<number> =>
  page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - innerHeight));

/** A demo page that turns any script error into a failed capture. */
export async function openDemoPage(browser: Browser): Promise<{ page: Page; load(url: URL, viewport: Viewport): Promise<void> }> {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  let pageError: Error | undefined;
  page.on("pageerror", (error) => (pageError = error));
  return {
    page,
    async load(url, viewport) {
      await page.setViewportSize(viewport);
      await goto(page, url);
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
