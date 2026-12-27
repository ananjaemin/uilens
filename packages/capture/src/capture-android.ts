import { createHash } from "node:crypto";
import { AndroidDevice, execAdb, pngSize, selectDevice, type Adb } from "./android-device.js";
import { occludeBehind, parseAndroidHierarchy, type AndroidControl, type AndroidScreen } from "./android-xml.js";
import { DatasetWriter } from "./dataset.js";
import { splitForSeed } from "./random.js";
import { WEBAPP_ROLES, type AndroidCaptureOptions, type CaptureSummary, type Split } from "./types.js";

const SETTINGS = "com.android.settings";
/** Packages that draw some Settings screens, such as search and app permissions. */
const SETTINGS_COMPANIONS = [
  "com.android.settings.intelligence", "com.google.android.settings.intelligence",
  "com.android.permissioncontroller", "com.google.android.permissioncontroller",
];
const SEARCH_WORDS = ["display", "sound", "storage"];

const HOME = "home";
const MAX_DEPTH = 3;
const MAX_HOME_STOPS = 8;
const MAX_PAGE_STOPS = 5;
/** Later rounds go deeper into branches that earlier rounds left unfinished. */
const MAX_ROUNDS = 3;

/**
 * Labels that are never tapped. Words match from their start, so "format" does
 * not block "Information" and "lock" does not block "Clock".
 */
const BLOCKED = new RegExp(
  "\\b(?:" + [
    // Data loss and power
    "reset", "eras", "delet", "format", "wip(?:e|ing)\\b", "factory", "clear", "remov", "forget", "uninstall", "power", "restart", "reboot",
    "shut ?down", "force stop", "stop\\b", "disabl", "enabl", "turn (?:on|off)", "update", "install", "developer", "build number",
    // Connectivity: losing it can cut off adb or a phone call
    "airplane", "flight mode", "wi[\\s\\-\\u2010\\u2011]?fi", "bluetooth", "mobile (?:network|data)", "internet$", "hotspot", "tether", "vpn",
    "sims?\\b", "e-?sim", "pair", "disconnect", "cast\\b",
    // Locks and credentials
    "(?:un)?lock", "pins?\\b", "pass(?:word|code|key)", "biometric", "finger", "face\\b", "credential", "certificat", "encrypt",
    // Language, region and clock, which would change every later label
    "language", "region", "locale", "date\\b", "time zone",
    // Accounts, money and anything that reaches another person
    "account", "sign (?:in|out)", "log ?(?:in|out)", "emergency", "sos\\b", "call\\b", "dial", "send", "share", "post\\b", "publish", "submit",
    "pay", "buy", "purchas", "order", "checkout", "subscri", "donat", "imei",
  ].join("|") + ")",
  "i",
);

/** Whether the explorer may tap a control. Only navigation is allowed: no buttons and nothing that toggles. */
export function isSafeToOpen({ element, title, toggles }: AndroidControl, level: { root: boolean; settings: boolean }): boolean {
  if (toggles || !title || element.states.length) return false;
  // Going back does not return from a tab, so tabs only start a branch.
  const opens = element.role === "menu_item" || element.role === "card" || (element.role === "tab" && level.root);
  // Top rows in Settings always open a page, and their summaries list what is inside ("Wi-Fi, hotspot").
  return opens && !BLOCKED.test(level.root && level.settings ? title.replace(/internet$/i, "") : element.text);
}

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/**
 * 80/10/10 split by hash of the screen group, so no group is in two splits.
 * The start screen is always in train. With `guarantee`, a train group moves
 * over when val or test would be empty.
 */
export function splitGroups(groups: Iterable<string>, guarantee: boolean): Map<string, Split> {
  const seed = (group: string) => parseInt(hash(group).slice(0, 8), 16);
  const order = [...new Set(groups)].filter((group) => group !== HOME).sort((a, b) => seed(a) - seed(b) || (a < b ? -1 : 1));
  const splits = new Map<string, Split>([[HOME, "train"], ...order.map((group) => [group, splitForSeed(seed(group))] as const)]);
  if (guarantee) {
    for (const [split, other] of [["val", "test"], ["test", "val"]] as const) {
      const members = (name: Split) => order.filter((group) => splits.get(group) === name);
      if (members(split).length) continue;
      const donor = members("train")[0] ?? (members(other).length > 1 ? members(other)[0] : undefined);
      if (donor) splits.set(donor, split);
    }
  }
  return splits;
}

interface View {
  screen: AndroidScreen;
  activity: string;
  /** Equal for two views that show the same controls in the same places. */
  signature: string;
}

interface Snapshot extends View {
  png: Buffer;
  width: number;
  height: number;
}

interface Budget {
  /** Frames the branch may still add. */
  frames: number;
  /** Taps it may still make, so repeats of known screens cannot run on. */
  taps: number;
}

/** The explorer could not get back to the page it came from. The branch ends and the app is started again. */
class LostScreen extends Error {}

const labels = ({ screen }: View) => new Set(screen.elements.map(({ role, text }) => `${role}|${text}`));

/** Whether two views show the same page, possibly scrolled or with a section opened. */
function samePage(a: View, b: View): boolean {
  if (a.signature === b.signature) return true;
  if (a.activity !== b.activity || a.screen.package !== b.screen.package || a.screen.dialog || b.screen.dialog) return false;
  if (a.screen.title || b.screen.title) return a.screen.title === b.screen.title;
  const [left, right] = [labels(a), labels(b)];
  const shared = [...left].filter((label) => right.has(label)).length;
  return shared >= 0.6 * Math.max(1, Math.min(left.size, right.size));
}

const groupName = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "untitled";

class Explorer {
  private readonly seen = new Set<string>();
  /** Which group first reached a page. A page linked from two branches stays in one split. */
  private readonly owners = new Map<string, string>();
  private readonly settings: boolean;
  private readonly allowed: Set<string>;
  private theme: "light" | "dark" = "light";
  private size = { width: 0, height: 0 };

  constructor(
    private readonly device: AndroidDevice,
    private readonly writer: DatasetWriter,
    private readonly pkg: string,
    private readonly count: number,
    private readonly log: (message: string) => void,
  ) {
    this.settings = pkg === SETTINGS;
    this.allowed = new Set([pkg, ...(this.settings ? SETTINGS_COMPANIONS : [])]);
  }

  private get full(): boolean {
    return this.writer.size >= this.count;
  }

  private async view(xml: string): Promise<View> {
    const screen = parseAndroidHierarchy(xml, this.size);
    const activity = await this.device.activity();
    return { screen, activity, signature: hash(JSON.stringify([activity, screen.title, screen.elements])) };
  }

  /** Look at the screen without keeping a picture of it. */
  private async peek(): Promise<View | null> {
    const xml = await this.device.dump();
    return xml === null ? null : this.view(xml);
  }

  /** A picture and labels that belong together, or null when the screen keeps changing. */
  private async snapshot(): Promise<Snapshot | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await this.device.settle();
      // The keyboard covers controls that the dump still reports as visible.
      if (await this.device.keyboardShown()) {
        await this.device.back();
        if (await this.device.keyboardShown()) continue;
      }
      const before = await this.device.screenshot();
      const xml = await this.device.dump();
      if (xml === null) continue;
      const png = await this.device.screenshot();
      // An animated picture is fine as long as the layout around it stands still.
      if (!before.equals(png) && (await this.device.dump()) !== xml) continue;
      this.size = pngSize(png);
      return { ...(await this.view(xml)), ...this.size, png };
    }
    return null;
  }

  private async save(shot: Snapshot, group: string, behind?: Snapshot): Promise<boolean> {
    const { screen, png, width, height, activity } = shot;
    if (this.full || !this.allowed.has(screen.package)) return false;
    let elements = screen.elements;
    if (screen.dialog && behind && !elements.some(({ states }) => states.includes("occluded_behind_modal"))) {
      elements = [...occludeBehind(behind.screen.elements, screen.dialog), ...elements];
    }
    const key = `${this.theme}|${hash(JSON.stringify([screen.title, elements]))}`;
    if (!elements.length || this.seen.has(key)) return false;
    this.seen.add(key);
    const title = screen.title || behind?.screen.title || "";
    return this.writer.add({
      split: "train",
      viewport: { width, height },
      png,
      screen_states: screen.screen_states,
      elements,
      meta: { screenGroup: group, package: screen.package, activity, title, theme: this.theme },
    });
  }

  private own(shot: View, group: string): string {
    if (!shot.screen.title || shot.screen.dialog) return group;
    const page = `${shot.screen.package}|${shot.activity}|${shot.screen.title}`;
    const owner = this.owners.get(page) ?? group;
    this.owners.set(page, owner);
    return owner;
  }

  /** The next stop down the page, or null at its end. */
  private async scrollDown(from: View): Promise<Snapshot | null> {
    if (!from.screen.scrollArea || from.screen.dialog) return null;
    await this.device.scroll(from.screen.scrollArea);
    const next = await this.snapshot();
    // A scroll swaps most labels, so untitled pages cannot be compared by content here.
    return next && next.signature !== from.signature && next.activity === from.activity && !next.screen.dialog ? next : null;
  }

  private async launch(): Promise<Snapshot> {
    if (this.settings) {
      await this.device.shell("am", "start", "-a", "android.settings.SETTINGS", "-f", "0x10008000");
    } else {
      // Stop first, so the app opens on its start screen and not where the last branch ended.
      await this.device.shell("am", "force-stop", this.pkg);
      await this.device.shell("monkey", "-p", this.pkg, "-c", "android.intent.category.LAUNCHER", "1");
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      await this.device.settle(2);
      const shot = await this.snapshot();
      if (shot?.screen.package === this.pkg && shot.screen.elements.length) return shot;
    }
    throw new Error(`${this.pkg} did not come to the front. Check that it is installed and the device is unlocked`);
  }

  /** Press back until `page` shows again. */
  private async returnTo(page: View): Promise<void> {
    for (let press = 0; press < 3; press++) {
      await this.device.back();
      const now = await this.peek();
      if (now && samePage(now, page)) return;
      if (now && !this.allowed.has(now.screen.package) && press) break;
    }
    throw new LostScreen(`Could not return to "${page.screen.title || page.activity}"`);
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
          if (tried.has(control.title) || !isSafeToOpen(control, { root: false, settings: this.settings })) continue;
          tried.add(control.title);
          await this.openRow(shot, control, group, depth, budget);
        }
      }
      if (budget.frames <= 0 || this.full) return;
      shot = await this.scrollDown(shot);
    }
  }

  private async openRow(page: Snapshot, control: AndroidControl, group: string, depth: number, budget: Budget): Promise<void> {
    budget.taps--;
    await this.device.tap(control.element.bbox);
    const child = await this.snapshot();
    if (child?.signature === page.signature) return;
    if (child && samePage(child, page)) {
      // The row opened in place, so going back would leave the page.
      if (await this.save(child, group)) budget.frames--;
      throw new LostScreen(`"${control.title}" changed the page in place`);
    }
    if (child && this.allowed.has(child.screen.package)) {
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
    await this.returnTo(page);
  }

  private async exploreBranch(title: string, budget: Budget): Promise<void> {
    let home: Snapshot | null = await this.launch();
    for (let stop = 0; home && stop < MAX_HOME_STOPS; stop++) {
      const control = home.screen.controls.find((item) => item.title === title && isSafeToOpen(item, { root: true, settings: this.settings }));
      if (control) {
        await this.device.tap(control.element.bbox);
        const child = await this.snapshot();
        if (!child || child.signature === home.signature || !this.allowed.has(child.screen.package)) return;
        if (child.screen.dialog) await this.save(child, groupName(title), home);
        else await this.explorePage(child, groupName(title), 1, budget);
        return;
      }
      home = await this.scrollDown(home);
    }
  }

  private async exploreSearch(limit: number): Promise<void> {
    const home = await this.launch();
    const control = home.screen.controls.find(({ title }) => /^search\b/i.test(title));
    if (!control) return;
    for (const [index, word] of ["", ...SEARCH_WORDS].entries()) {
      if (index >= limit || this.full) return;
      const start = index ? await this.launch() : home;
      const target = start.screen.controls.find(({ title }) => title === control.title);
      if (!target) return;
      await this.device.tap(target.element.bbox);
      if (word) {
        // Typing without the search field would go to whatever has focus.
        const opened = await this.peek();
        if (!opened?.screen.elements.some(({ role }) => role === "text_input")) return;
        await this.device.type(word);
      }
      const shot = await this.snapshot();
      if (shot && shot.signature !== start.signature) await this.save(shot, "search");
    }
  }

  private async setTheme(theme: "light" | "dark"): Promise<void> {
    this.theme = theme;
    await this.device.setNightMode(theme === "dark" ? "yes" : "no");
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
      for (const control of home.screen.controls) {
        if (isSafeToOpen(control, { root: true, settings: this.settings })) branches.add(control.title);
      }
      home = await this.scrollDown(home);
    }

    if (this.settings && left() > 0) await this.exploreSearch(Math.min(left(), Math.max(1, Math.ceil(limit * 0.05))));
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
      if (!shot) throw new Error("The current screen keeps changing, so its labels would not match the picture");
      if (shot.screen.package !== this.pkg) {
        this.log(`${this.pkg} is not in front, starting it`);
        shot = await this.launch();
      }
      const scrolled: AndroidScreen["scrollArea"][] = [];
      while (shot && this.writer.size < limit) {
        await this.save(shot, HOME);
        if (this.writer.size >= limit) break;
        const { scrollArea, dialog } = shot.screen;
        if (scrollArea && !dialog) scrolled.push(scrollArea);
        shot = await this.scrollDown(shot);
      }
      for (const area of scrolled) if (area) await this.device.scroll(area, "up");
    }
  }
}

/**
 * Capture an Android app through adb: screenshots from `screencap`, labels from
 * `uiautomator dump`. It opens rows and goes back; it never presses buttons,
 * flips switches or opens anything on the blocklist above.
 */
export async function captureAndroid(options: AndroidCaptureOptions, adb: Adb = execAdb, settleMs = 900): Promise<CaptureSummary> {
  const { package: pkg = SETTINGS, explore = true, log = () => {} } = options;
  // The name ends up in a command line on the device.
  if (!/^[a-z]\w*(\.[a-z]\w*)+$/i.test(pkg)) throw new Error(`"${pkg}" is not an Android package name`);

  const serial = selectDevice((await adb(["devices"])).toString("utf8"), options.serial);
  const device = new AndroidDevice(adb, serial, settleMs);
  if (explore && !(await device.isEnglish())) {
    throw new Error("Exploring needs a device set to English, because unsafe rows are recognised by their English labels. Change the language or pass --no-explore");
  }

  const writer = await DatasetWriter.create(options.out, "android", WEBAPP_ROLES, options.overwrite);
  const nightMode = await device.nightMode();
  const onSignal = () => device.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    log(`Capturing ${pkg} on ${serial}`);
    const explorer = new Explorer(device, writer, pkg, options.count, log);
    await (explore ? explorer.exploreApp() : explorer.captureCurrent());
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await device.cleanUp(nightMode, log);
  }

  const splits = splitGroups(writer.groups(), options.count >= 20);
  writer.assignSplits((frame) => splits.get(frame.meta!.screenGroup)!);
  const summary = await writer.finish();
  if (!summary.splits.val || !summary.splits.test) log("Too few separate screens for val and test sets; those splits may be empty");
  return summary;
}
