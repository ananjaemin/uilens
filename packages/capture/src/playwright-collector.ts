import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Frame, Page } from "playwright";
import { pngSize } from "./android-device.js";
import { screenshot } from "./browser.js";
import { HOME, splitGroups } from "./capture-android.js";
import { DatasetWriter, validatePrefix } from "./dataset.js";
import { labelPage } from "./label-page.js";
import { splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type CaptureSummary, type PageGroundTruth, type Split, type Viewport } from "./types.js";

/** Largest shift, in pixels, between the labels before and after a screenshot. */
const MAX_SHIFT = 4;
const ATTEMPTS = 3;

export interface PlaywrightCollectorOptions {
  /** Dataset directory to create. */
  out: string;
  /** Start of every image name. Default `playwright`. */
  prefix?: string;
  /** Roles the dataset may contain. Default `WEBAPP_ROLES`. */
  roles?: readonly string[];
  /** Replace a dataset that already exists in `out`, once `finish` has the new one. */
  overwrite?: boolean;
  /**
   * Labels come from `window.__UILENS_CANVAS_GT__()` on pages that define it, and
   * from the HTML elsewhere. Set to true to treat a page without the hook as an
   * error. Default false.
   */
  canvasHook?: boolean;
  /**
   * On pages with the hook, keep the labels from the HTML around the canvas too. `roles` then has to
   * cover both. Default false.
   */
  mergeCanvasHook?: boolean;
  /** Ignore further captures once the dataset has this many frames. */
  maxFrames?: number;
  /** Called after each new frame. */
  onFrame?: (frame: CollectedFrame) => void;
  /** Called when an automatic capture fails permanently. The error is reported by finish(). */
  onError?: (error: unknown) => void;
  /** Receives a message for every automatic capture that had to be skipped. */
  log?: (message: string) => void;
}

export interface CollectedFrame {
  /** Frames in the dataset, including this one. */
  frames: number;
  screenGroup: string;
  elements: number;
}

export interface CollectorCaptureOptions {
  /** Without it `finish` picks a split and keeps each screen group in one. */
  split?: Split;
  /** Default: the URL path, with IDs replaced, plus its query keys. */
  screenGroup?: string;
  /** Wait before the capture. Default 100. */
  settleMs?: number;
}

export interface CollectorAttachOptions {
  /** Quiet time after the last page load or interaction before a capture. Default 150. */
  settleMs?: number;
  /** Capture after page loads and client-side navigations. Default true. */
  captureOnLoad?: boolean;
  /** Capture after clicks, changed form fields, Enter and Escape. Default true. */
  captureOnClick?: boolean;
  /** Capture at once on Alt+Shift+S or Ctrl+Shift+S. The page does not see the keys. Default false. */
  hotkey?: boolean;
  screenGroupOf?: (page: Page) => string | Promise<string>;
}

export interface CollectorAttachment {
  /** Stop listening and wait for captures that are still due. */
  detach(): Promise<void>;
}

export interface PlaywrightCollector {
  /** Frames collected so far. */
  readonly size: number;
  /** Create the dataset folder now, to fail early when it already holds a dataset. */
  ready(): Promise<void>;
  /**
   * Save the current page. Returns false when nothing was added: an identical
   * image is already there, `maxFrames` is reached, or the page never stood still.
   */
  capture(page: Page, options?: CollectorCaptureOptions): Promise<boolean>;
  /** Capture in the background while a test or a person uses the page. It never throws into the test. */
  attach(page: Page, options?: CollectorAttachOptions): CollectorAttachment;
  /** Wait for open captures, assign splits and write `dataset.jsonl`. Fails when there are no frames. */
  finish(): Promise<CaptureSummary>;
  /** Stop without writing a dataset. With `overwrite`, the previous one stays as it was. */
  abort(): Promise<void>;
}

/** `/users/42?tab=billing` and `/users/7?tab=team` are the same screen: `/users/:id?tab`. */
export function screenGroupOfUrl(href: string): string {
  const url = new URL(href);
  // A local path would say more about the machine than about the screen.
  if (url.protocol === "file:") return url.pathname.split("/").at(-1)!;
  const normalize = (path: string) => {
    let end = path.length;
    while (end > 1 && path[end - 1] === "/") end--;
    return path.slice(0, end).split("/").map((part) => (/^(\d+|[\da-f]{8}-[\da-f-]{27}|(?=.*\d)[\da-f]{12,})$/i.test(part) ? ":id" : part)).join("/");
  };
  const keys = [...new Set(url.searchParams.keys())].sort();
  const hashRoute = /^#!?(\/[^?]*)/.exec(url.hash)?.[1];
  return normalize(url.pathname) + (keys.length ? `?${keys.join("&")}` : "") + (hashRoute ? `#${normalize(hashRoute)}` : "");
}

/**
 * Splits for frames in capture order. An explicit split wins and carries over to
 * the rest of its group. Other groups are split whole, 80/10/10 by hash; the
 * largest one is always in train, and val is filled before test. A single group
 * cannot be split whole, so its frames are.
 */
export function planSplits(frames: readonly { screenGroup: string; split?: Split }[]): Split[] {
  const splits = new Map<string, Split>();
  for (const { screenGroup, split } of frames) {
    if (!split) continue;
    const previous = splits.get(screenGroup);
    if (previous && previous !== split) throw new Error(`Conflicting splits for ${screenGroup}: ${previous} and ${split}`);
    splits.set(screenGroup, split);
  }

  const sizes = new Map<string, number>();
  for (const { screenGroup } of frames) if (!splits.has(screenGroup)) sizes.set(screenGroup, (sizes.get(screenGroup) ?? 0) + 1);
  if (sizes.size === 1 && !splits.size) {
    // Seeds 8 and 9 are val and test, so a short run is shifted to end on them.
    const shift = frames.length < 3 ? 0 : Math.max(0, 10 - frames.length);
    return frames.map((_, index) => splitForSeed(index + shift));
  }

  const largest = [...sizes].reduce<[string, number]>((best, entry) => (entry[1] > best[1] ? entry : best), ["", 0])[0];
  const nameOf = (group: string) => (group === largest ? HOME : `group:${group}`);
  const planned = splitGroups([...sizes.keys()].map(nameOf), true);
  const hasVal = [...planned.values(), ...splits.values()].includes("val");
  for (const group of sizes.keys()) {
    const split = planned.get(nameOf(group))!;
    splits.set(group, split === "test" && !hasVal ? "val" : split);
  }
  return frames.map(({ screenGroup }) => splits.get(screenGroup)!);
}

/** Errors that only mean the page moved on or closed during a capture. */
export const isNavigationAbort = (error: unknown) =>
  /context was destroyed|cannot find context|has been closed|target closed|target crashed|frame (was|has been|got) detached|because of a navigation|interrupted by another navigation/i.test(String(error));

/** Labels from several sources for one page, in order. */
export function mergeTruth(...truths: (PageGroundTruth | null | undefined)[]): PageGroundTruth {
  const found = truths.filter((truth) => truth != null);
  return {
    screen_states: [...new Set(found.flatMap(({ screen_states }) => screen_states))],
    elements: found.flatMap(({ elements }) => elements),
  };
}

type Signal = "act" | "force";

/** Report interactions to Node. Runs in the page, so it must not use module scope. Safe to run twice. */
function listen({ binding, clicks, hotkey, remove }: { binding: string; clicks: boolean; hotkey: boolean; remove?: boolean }): void {
  const scope = window as unknown as Record<string | symbol, unknown>;
  const types = ["click", "change", "keydown"];
  if (remove) {
    const handler = scope[Symbol.for(binding)] as EventListener | undefined;
    if (handler) for (const type of types) window.removeEventListener(type, handler, true);
    delete scope[Symbol.for(binding)];
    return;
  }
  const send = (signal: Signal) => {
    const report = scope[binding];
    if (typeof report === "function") void report(signal);
  };
  // The same function object is registered at most once, and `document.open()` may have dropped it.
  const handler = (scope[Symbol.for(binding)] ??= (event: Event) => {
    if (event instanceof KeyboardEvent) {
      if (hotkey && event.code === "KeyS" && event.shiftKey && (event.altKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) send("force");
        return;
      }
      if (event.key !== "Enter" && event.key !== "Escape") return;
    }
    if (clicks) send("act");
  }) as (event: Event) => void;
  for (const type of types) window.addEventListener(type, handler, true);
}

interface View extends PageGroundTruth {
  href: string;
  viewport: Viewport;
}

/** Whether a picture taken between two views matches the labels of both. */
function sameView(a: View, b: View): boolean {
  const fixed = ({ href, viewport, screen_states, elements }: View) =>
    JSON.stringify([href, viewport, screen_states, elements.map(({ role, states }) => [role, states])]);
  return fixed(a) === fixed(b) && a.elements.every(({ role, bbox }, index) =>
    // A spinner turns in place, which changes its bounding box all the time.
    role === "spinner" || bbox.every((value, side) => Math.abs(value - b.elements[index]!.bbox[side]!) <= MAX_SHIFT));
}

class Collector implements PlaywrightCollector {
  private writer?: Promise<DatasetWriter>;
  private readonly frames: { screenGroup: string; split?: Split }[] = [];
  private readonly attachments = new Set<CollectorAttachment>();
  /** One capture at a time, whoever asked for it. */
  private queue: Promise<unknown> = Promise.resolve();
  private finished?: Promise<CaptureSummary>;
  /** An automatic capture that broke the dataset. Kept for `finish`, so it never fails a test. */
  private failure?: { error: unknown };
  private skipped = "";

  constructor(private readonly options: PlaywrightCollectorOptions) {}

  get size(): number {
    return this.frames.length;
  }

  private get full(): boolean {
    return this.size >= (this.options.maxFrames ?? Infinity);
  }

  // Created on first use: test runners load test files just to list them.
  private open(): Promise<DatasetWriter> {
    const { out, prefix = "playwright", roles = WEBAPP_ROLES, overwrite } = this.options;
    return (this.writer ??= DatasetWriter.create(out, prefix, roles, overwrite));
  }

  async ready(): Promise<void> {
    await this.open();
  }

  async capture(page: Page, { split, screenGroup, settleMs = 100 }: CollectorCaptureOptions = {}): Promise<boolean> {
    if (this.finished) throw new Error("This collector has finished. Create a new one to capture more");
    return this.enqueue(async () => {
      if (this.full) return false;
      await this.open();
      if (settleMs > 0) await page.waitForTimeout(settleMs);
      const shot = await this.read(page);
      return shot !== null && this.save(shot, screenGroup ?? screenGroupOfUrl(shot.href), split);
    });
  }

  attach(page: Page, options: CollectorAttachOptions = {}): CollectorAttachment {
    const { settleMs = 150, captureOnLoad = true, captureOnClick = true, hotkey = false, screenGroupOf } = options;
    if (this.finished) throw new Error("This collector has finished. Create a new one to capture more");

    let active = true;
    let timer: NodeJS.Timeout | undefined;
    const pending = new Set<Promise<void>>();
    const take = (loaded: boolean) => {
      const capture = this.captureQuietly(page, loaded, screenGroupOf);
      pending.add(capture);
      void capture.finally(() => pending.delete(capture));
    };
    const cancel = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const schedule = () => {
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        take(true);
      }, settleMs);
    };

    const binding = `__uilens_${randomUUID().replaceAll("-", "")}`;
    const setup = { binding, clicks: captureOnClick, hotkey };
    const install = () => page.evaluate(listen, setup).catch(() => {});
    const onLoad = () => {
      if (captureOnLoad) schedule();
      if (captureOnClick || hotkey) void install();
    };
    // Also fires for pushState and hash routes, which have no load event.
    const onNavigated = (frame: Frame) => {
      if (captureOnLoad && frame === page.mainFrame()) schedule();
    };
    const onClose = () => {
      active = false;
      cancel();
      void attachment.detach();
    };
    page.on("load", onLoad).on("framenavigated", onNavigated);
    if (captureOnLoad && page.url() !== "about:blank") schedule();

    // Listeners in the page need a round trip. `onLoad` repeats them in case the first page wins that race.
    const installed = !captureOnClick && !hotkey ? [] : [
      page.exposeBinding(binding, (_source, signal: Signal) => {
        if (!active) return;
        if (signal === "force") take(false);
        else schedule();
      }),
      page.addInitScript(listen, setup),
      install(),
    ];
    const ready = Promise.allSettled(installed);

    let detached: Promise<void> | undefined;
    const attachment: CollectorAttachment = {
      detach: () => (detached ??= (async () => {
        const handles = await ready;
        // One more round trip, so signals from the last click have arrived.
        if (active) await page.evaluate(() => {}).catch(() => {});
        active = false;
        page.off("load", onLoad).off("framenavigated", onNavigated);
        if (timer) {
          cancel();
          await delay(settleMs);
          if (!page.isClosed()) take(true);
        }
        await Promise.all(pending);
        page.off("close", onClose);
        if (!page.isClosed()) {
          // Older Playwright versions return nothing here; the leftovers then do nothing.
          for (const handle of handles) if (handle.status === "fulfilled") await handle.value?.dispose().catch(() => {});
          // Disposing the init script does not remove listeners in already loaded documents.
          if (installed.length) await Promise.all(page.frames().map((frame) => frame.evaluate(listen, { ...setup, remove: true }).catch(() => {})));
        }
        this.attachments.delete(attachment);
      })()),
    };
    this.attachments.add(attachment);
    page.on("close", onClose);
    if (page.isClosed()) onClose();
    return attachment;
  }

  finish(): Promise<CaptureSummary> {
    return (this.finished ??= this.end());
  }

  async abort(): Promise<void> {
    await (this.finished ??= this.end(new Error("This collector was aborted"))).catch(() => {});
  }

  private async end(aborted?: Error): Promise<CaptureSummary> {
    try {
      await Promise.all([...this.attachments].map((attachment) => attachment.detach()));
      await this.queue;
      if (aborted) throw aborted;
      if (this.failure) throw this.failure.error;
      if (!this.size) throw new Error(`No frames were captured${this.skipped && `. ${this.skipped}`}`);

      const writer = await this.open();
      const splits = planSplits(this.frames);
      let index = 0;
      writer.assignSplits(() => splits[index++]!);
      return await writer.finish();
    } catch (error) {
      await this.writer?.then((writer) => writer.abort(), () => {});
      throw error;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => {});
    return run;
  }

  /** A capture nobody waits for, so nothing it runs into may reach the test. */
  private async captureQuietly(page: Page, loaded: boolean, screenGroupOf?: CollectorAttachOptions["screenGroupOf"]): Promise<void> {
    if (loaded) await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
    await this.enqueue(async () => {
      if (this.full || this.failure || page.isClosed()) return;
      let shot: (View & { png: Buffer }) | null;
      let group: string;
      try {
        shot = await this.read(page);
        // Blank pages and pages that are still empty teach the lens nothing.
        if (!shot || !(shot.elements.length || shot.screen_states.length)) return;
        group = screenGroupOf ? await screenGroupOf(page) : screenGroupOfUrl(shot.href);
      } catch (error) {
        if (!isNavigationAbort(error)) this.skip(error instanceof Error ? error.message : String(error));
        return;
      }
      await this.save(shot, group);
    }).catch((error: unknown) => {
      this.failure = { error };
      // A reporting callback must not turn a background failure into an unhandled rejection.
      try { this.options.onError?.(error); } catch { /* finish() reports the original error */ }
    });
  }

  private skip(reason: string): void {
    this.skipped = `Skipped a capture: ${reason}`;
    this.options.log?.(this.skipped);
  }

  private async look(page: Page): Promise<View> {
    const { hook, ...view } = await page.evaluate(() => {
      const read = window.__UILENS_CANVAS_GT__;
      const hook = typeof read === "function" ? read() : null;
      return { href: location.href, viewport: { width: innerWidth, height: innerHeight }, hook };
    });
    if (!hook && this.options.canvasHook) throw new Error(`${view.href} does not define window.__UILENS_CANVAS_GT__()`);
    const dom = hook && !this.options.mergeCanvasHook ? null : await page.evaluate(labelPage);
    return { ...view, ...mergeTruth(dom, hook) };
  }

  /** A picture and labels that belong together, or null when the page keeps moving. */
  private async read(page: Page): Promise<(View & { png: Buffer }) | null> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) await page.waitForTimeout(100);
      const before = await this.look(page);
      const png = await screenshot(page);
      const { width, height } = pngSize(png);
      const { viewport } = before;
      if (width === viewport.width && height === viewport.height && sameView(before, await this.look(page))) return { ...before, png };
    }
    this.skip(`${page.url()} kept changing or is zoomed, so its labels would not match the picture`);
    return null;
  }

  private async save({ href: _href, ...shot }: View & { png: Buffer }, screenGroup: string, split?: Split): Promise<boolean> {
    const writer = await this.open();
    if (!(await writer.add({ ...shot, split: split ?? "train", meta: { screenGroup } }))) return false;
    this.frames.push({ screenGroup, split });
    this.options.onFrame?.({ frames: this.size, screenGroup, elements: shot.elements.length });
    return true;
  }
}

/** Turn Playwright pages into a labelled dataset, from a script or from an existing end-to-end test. */
export function createPlaywrightCollector(options: PlaywrightCollectorOptions): PlaywrightCollector {
  const { prefix, maxFrames } = options;
  if (prefix !== undefined) validatePrefix(prefix);
  if (maxFrames !== undefined && !(maxFrames >= 1)) throw new Error("maxFrames must be at least 1");
  return new Collector(options);
}
