import { pngSize } from "./android-device.js";
import { occludeBehind } from "./android-xml.js";
import { HOME, LostScreen, groupName, hash, logSplitGaps, samePage, splitCaptured, type Budget, type CapturedFrame } from "./capture-android.js";
import { DatasetWriter } from "./dataset.js";
import { IosDevice, execRun, resolveAgentDevice, selectSimulator, type Run } from "./ios-device.js";
import { isSafeToOpenIos, parseIosSnapshot, type IosControl, type IosScreen } from "./ios-tree.js";
import { WEBAPP_ROLES, type CaptureSummary, type IosCaptureOptions } from "./types.js";

const PREFERENCES = "com.apple.Preferences";
/** Languages the blocklist covers. */
const LANGUAGES = ["en", "ko"];

const MAX_DEPTH = 3;
const MAX_HOME_STOPS = 8;
const MAX_PAGE_STOPS = 5;
/** Later rounds go deeper into branches that earlier rounds left unfinished. */
const MAX_ROUNDS = 3;

interface Snapshot {
  screen: IosScreen;
  /** iOS has no activity name, so the title stands in for it. */
  activity: string;
  /** Equal for two views that show the same controls in the same places. */
  signature: string;
  png: Buffer;
  width: number;
  height: number;
}

/** Why the picture and the tree do not fit. Only a turned simulator has the sides of one swapped in the other. */
function shapeError({ width, height }: { width: number; height: number }, scale: { x: number; y: number }): string {
  const tree = { width: width / scale.x, height: height / scale.y };
  const turned = width > height || Math.abs((tree.width / tree.height) * (width / height) - 1) < 0.05;
  return `The screenshot and the accessibility tree have different shapes. ${turned ? "Turn the simulator to portrait" : "Close whatever covers the app and retry"}`;
}

class Explorer {
  /** Every saved frame, for the split planner. */
  readonly captured: CapturedFrame[] = [];
  private readonly seen = new Set<string>();
  /** Which group first reached a page. A page linked from two branches stays in one split. */
  private readonly owners = new Map<string, string>();
  private theme: "light" | "dark" = "light";

  constructor(
    private readonly device: IosDevice,
    private readonly writer: DatasetWriter,
    private readonly bundle: string,
    private readonly count: number,
    private readonly log: (message: string) => void,
  ) {}

  private get full(): boolean {
    return this.writer.size >= this.count;
  }

  private async read(size: { width: number; height: number }): Promise<Omit<Snapshot, "png" | "width" | "height"> | null> {
    const tree = await this.device.snapshot();
    if (!tree) return null;
    const screen = parseIosSnapshot(tree, size);
    if (Math.abs(screen.scale.x / screen.scale.y - 1) > 0.05) throw new Error(shapeError(size, screen.scale));
    return { screen, activity: screen.title, signature: hash(JSON.stringify([screen.package, screen.title, screen.elements])) };
  }

  /** A picture and labels that belong together, or null when the screen keeps changing. */
  private async snapshot(): Promise<Snapshot | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.device.screenshot();
      const size = pngSize(before);
      const view = await this.read(size);
      if (!view) continue;
      const png = await this.device.screenshot();
      // An animated picture is fine as long as the layout around it stands still.
      if (!before.equals(png) && (await this.read(size))?.signature !== view.signature) continue;
      return { ...view, ...size, png };
    }
    return null;
  }

  private async save(shot: Snapshot, group: string, behind?: Snapshot): Promise<boolean> {
    const { screen, png, width, height } = shot;
    if (this.full || screen.package !== this.bundle) return false;
    let elements = screen.elements;
    if (screen.dialog && behind && !elements.some(({ states }) => states.includes("occluded_behind_modal"))) {
      elements = [...occludeBehind(behind.screen.elements, screen.dialog), ...elements];
    }
    const key = `${this.theme}|${hash(JSON.stringify([screen.title, elements]))}`;
    if (!elements.length || this.seen.has(key)) return false;
    this.seen.add(key);
    const title = screen.title || behind?.screen.title || "";
    const added = await this.writer.add({
      split: "train",
      viewport: { width, height },
      png,
      screen_states: screen.screen_states,
      elements,
      meta: { screenGroup: group, package: this.bundle, activity: title, title, theme: this.theme },
    });
    if (added) this.captured.push({ screenGroup: group, roles: elements.map(({ role }) => role) });
    return added;
  }

  private own(shot: Snapshot, group: string): string {
    if (!shot.screen.title || shot.screen.dialog) return group;
    const owner = this.owners.get(shot.screen.title) ?? group;
    this.owners.set(shot.screen.title, owner);
    return owner;
  }

  /** The next stop down the page, or null at its end. */
  private async scrollDown(from: Snapshot): Promise<Snapshot | null> {
    if (!from.screen.scrollArea || from.screen.dialog || !(await this.device.scroll("down"))) return null;
    const next = await this.snapshot();
    // A scroll swaps most labels, so untitled pages cannot be compared by content here.
    return next && next.signature !== from.signature && next.activity === from.activity && !next.screen.dialog ? next : null;
  }

  private tap({ element: { bbox: [x1, y1, x2, y2] } }: IosControl, { scale }: IosScreen): Promise<boolean> {
    return this.device.tap((x1 + x2) / 2 / scale.x, (y1 + y2) / 2 / scale.y);
  }

  private async launch(): Promise<Snapshot> {
    await this.device.openApp(this.bundle);
    let blocked = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const shot = await this.snapshot();
      blocked = shot?.screen.systemAlert ?? blocked;
      if (shot?.screen.package !== this.bundle || !shot.screen.elements.length) continue;
      // Some apps reopen the page they were closed on.
      if (!shot.screen.dialog && shot.screen.controls.some(({ id }) => id === "BackButton") && (await this.device.back())) continue;
      return shot;
    }
    if (blocked) throw new Error("A system alert is blocking the simulator (dismiss it and retry)");
    const reason = this.device.snapshotError;
    throw new Error(`${this.bundle} did not come to the front. Check that it is installed in the simulator${reason && ` (${reason})`}`);
  }

  /** Go back until `page` shows again. */
  private async returnTo(page: Snapshot, from: Snapshot | null): Promise<void> {
    let now = from;
    for (let press = 0; press < 3; press++) {
      // Going back pops a page but never closes an alert or sheet. Those only close with their own button.
      const close = now?.screen.dialog ? now.screen.controls.find(({ element }) => element.role === "modal_close" && !element.states.length) : undefined;
      if (now?.screen.dialog && !close) break;
      const moved = close ? await this.tap(close, now!.screen) : await this.device.back();
      now = await this.snapshot();
      if (now && samePage(now, page)) return;
      if (!moved) break;
      if (now && now.screen.package !== this.bundle) break;
    }
    throw new LostScreen(`Could not return to "${page.screen.title || "the previous page"}"`);
  }

  /**
   * Capture a page, its scroll stops and what its rows open. Unless it throws,
   * the same page is still open when it returns.
   */
  private async explorePage(first: Snapshot, from: string, depth: number, budget: Budget): Promise<void> {
    const group = this.own(first, from);
    const tried = new Set<string>();
    let shot: Snapshot | null = first;
    for (let stop = 0; shot && stop < MAX_PAGE_STOPS; stop++) {
      if (await this.save(shot, group)) budget.frames--;
      if (depth < MAX_DEPTH && !shot.screen.dialog) {
        for (const control of shot.screen.controls) {
          if (budget.frames <= 0 || budget.taps <= 0 || this.full) return;
          if (tried.has(control.title) || !isSafeToOpenIos(control, { root: false })) continue;
          tried.add(control.title);
          await this.openRow(shot, control, group, depth, budget);
        }
      }
      if (budget.frames <= 0 || this.full || stop + 1 === MAX_PAGE_STOPS) return;
      shot = await this.scrollDown(shot);
    }
  }

  private async openRow(page: Snapshot, control: IosControl, group: string, depth: number, budget: Budget): Promise<void> {
    budget.taps--;
    if (!(await this.tap(control, page.screen))) throw new LostScreen(`Could not open "${control.title}"`);
    const child = await this.snapshot();
    if (child?.signature === page.signature) return;
    if (child && samePage(child, page)) {
      // The row opened in place, so going back would leave the page.
      if (await this.save(child, group)) budget.frames--;
      throw new LostScreen(`"${control.title}" changed the page in place`);
    }
    if (child?.screen.package === this.bundle) {
      if (child.screen.dialog) {
        if (await this.save(child, group, page)) budget.frames--;
      } else {
        // One deep row must not use up what its siblings need.
        const share: Budget = { frames: Math.max(2, Math.ceil(budget.frames / 3)), taps: Math.ceil(budget.taps / 2) };
        const given = { ...share };
        await this.explorePage(child, group, depth + 1, share);
        budget.frames -= given.frames - share.frames;
        budget.taps -= given.taps - share.taps;
      }
    }
    await this.returnTo(page, child);
  }

  private async exploreBranch(title: string, budget: Budget): Promise<void> {
    let home: Snapshot | null = await this.launch();
    for (let stop = 0; home && stop < MAX_HOME_STOPS; stop++) {
      const control = home.screen.controls.find((item) => item.title === title && isSafeToOpenIos(item, { root: true }));
      if (control) {
        if (!(await this.tap(control, home.screen))) throw new LostScreen(`Could not open "${title}"`);
        const child = await this.snapshot();
        if (!child || child.signature === home.signature || child.screen.package !== this.bundle) return;
        if (child.screen.dialog) await this.save(child, groupName(title), home);
        else await this.explorePage(child, groupName(title), 1, budget);
        return;
      }
      if (stop + 1 < MAX_HOME_STOPS) home = await this.scrollDown(home);
    }
  }

  private async setTheme(theme: "light" | "dark"): Promise<void> {
    this.theme = theme;
    await this.device.setAppearance(theme);
  }

  /** Walk the whole app once in the current theme and add at most `limit` frames. */
  private async exploreTheme(limit: number): Promise<void> {
    const start = this.writer.size;
    const left = () => limit - (this.writer.size - start);

    const branches = new Set<string>();
    const homeLimit = Math.max(1, Math.ceil(limit * 0.15));
    let home: Snapshot | null = await this.launch();
    for (let stop = 0; home && stop < MAX_HOME_STOPS; stop++) {
      const group = this.own(home, HOME);
      if (this.writer.size - start < homeLimit) await this.save(home, group);
      if (left() <= 0 || this.full) return;
      for (const control of home.screen.controls) if (isSafeToOpenIos(control, { root: true })) branches.add(control.title);
      if (stop + 1 < MAX_HOME_STOPS) home = await this.scrollDown(home);
    }

    for (const [index, title] of [...branches].entries()) {
      if (left() <= 0) return;
      const frames = Math.ceil(left() / (branches.size - index));
      try {
        await this.exploreBranch(title, { frames, taps: 10 + frames * 3 });
      } catch (error) {
        if (!(error instanceof LostScreen)) throw error;
        this.log(`${error.message}; moving on`);
      }
      this.log(`[${this.theme}] ${title}: ${this.writer.size}/${this.count} frames`);
    }
  }

  async exploreApp(): Promise<void> {
    for (let round = 0; round < MAX_ROUNDS && !this.full; round++) {
      const before = this.writer.size;
      for (const [theme, parts] of [["light", 2], ["dark", 1]] as const) {
        if (this.full) break;
        await this.setTheme(theme);
        await this.exploreTheme(Math.ceil((this.count - this.writer.size) / parts));
      }
      if (this.writer.size === before) break;
    }
  }

  /** Capture the page that is open now, in both themes, and scroll back to where it was. */
  async captureCurrent(): Promise<void> {
    for (const [theme, parts] of [["light", 2], ["dark", 1]] as const) {
      if (this.full) return;
      const limit = this.writer.size + Math.ceil((this.count - this.writer.size) / parts);
      await this.setTheme(theme);
      let shot = await this.snapshot();
      if (!shot && !this.device.snapshotError) throw new Error("The current screen keeps changing, so its labels would not match the picture");
      if (shot?.screen.package !== this.bundle) {
        this.log(`${this.bundle} is not in front, starting it`);
        shot = await this.launch();
      }
      let scrolled = 0;
      while (shot && this.writer.size < limit) {
        await this.save(shot, HOME);
        if (this.writer.size >= limit) break;
        const next: Snapshot | null = await this.scrollDown(shot);
        if (next) scrolled++;
        shot = next;
      }
      for (; scrolled > 0; scrolled--) await this.device.scroll("up");
    }
  }
}

/**
 * Capture an app in a booted iOS simulator: screenshots from `simctl`, labels
 * from `agent-device`. It opens rows and goes back; it only presses a button to
 * close an alert or sheet it opened, and never flips switches or opens anything
 * on the blocklist.
 */
export async function captureIos(options: IosCaptureOptions, run: Run = execRun): Promise<CaptureSummary> {
  const { bundle = PREFERENCES, explore = true, log = () => {} } = options;
  if (!/^[a-z\d][a-z\d-]*(\.[a-z\d-]+)+$/i.test(bundle)) throw new Error(`"${bundle}" is not an iOS bundle identifier`);

  const simulator = selectSimulator((await run("xcrun", ["simctl", "list", "devices", "booted", "-j"])).toString("utf8"), options.udid);
  const device = new IosDevice(run, simulator.udid, await resolveAgentDevice(options.agentDevice));
  if (explore && !LANGUAGES.includes(await device.language())) {
    throw new Error("Exploring needs a simulator set to English or Korean, because unsafe rows are recognised by their labels. Change the language or pass --no-explore");
  }

  const writer = await DatasetWriter.create(options.out, "ios", WEBAPP_ROLES, options.overwrite);
  const explorer = new Explorer(device, writer, bundle, options.count, log);
  const appearance = await device.appearance();
  const onSignal = () => device.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    log(`Capturing ${bundle} on ${simulator.name} (${simulator.udid})`);
    await (explore ? explorer.exploreApp() : explorer.captureCurrent());
  } catch (error) {
    writer.abort();
    throw error;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await device.cleanUp(appearance, log);
  }

  const plan = splitCaptured(explorer.captured, options.count >= 20);
  writer.assignSplits((frame) => plan.splits.get(frame.meta!.screenGroup)!);
  const summary = await writer.finish();
  logSplitGaps(summary, plan, log);
  return summary;
}
