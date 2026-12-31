import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectDevice } from "../android-device.js";
import { parseAndroidHierarchy, type AndroidScreen } from "../android-xml.js";
import { captureAndroid, hash, isSafeToOpen, splitGroups } from "../capture-android.js";
import { splitForSeed } from "../random.js";
import type { DatasetFrame } from "../types.js";

const SIZE = { width: 1080, height: 2400 };
const PKG = "com.example.app";

type Attrs = Record<string, string | boolean>;
const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/\n/g, "&#10;");

/** One node in the exact shape `uiautomator dump` writes, with every attribute present. */
function node(cls: string, bounds: string, attrs: Attrs = {}, ...children: string[]): string {
  const all: Attrs = {
    index: "0", text: "", "resource-id": "", class: cls.includes(".") ? cls : `android.widget.${cls}`, package: PKG, "content-desc": "",
    checkable: false, checked: false, clickable: false, enabled: true, focusable: false, focused: false,
    scrollable: false, "long-clickable": false, password: false, selected: false, bounds, ...attrs,
  };
  const list = Object.entries(all).map(([name, value]) => `${name}="${escape(String(value))}"`).join(" ");
  return children.length ? `<node ${list}>${children.join("")}</node>` : `<node ${list} />`;
}
const dump = (...roots: string[]) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${roots.join("")}</hierarchy>`;
const full = (...children: string[]) => node("FrameLayout", "[0,0][1080,2400]", {}, ...children);
const parse = (...roots: string[]) => parseAndroidHierarchy(dump(...roots), SIZE);
const brief = ({ elements }: AndroidScreen) => elements.map(({ role, text, states }) => [role, text, ...states]);

const row = (y: number, title: string, summary = "", ...extra: string[]) =>
  node("LinearLayout", `[0,${y}][1080,${y + 200}]`, { clickable: true, focusable: true },
    node("RelativeLayout", `[60,${y + 20}][800,${y + 180}]`, {},
      node("TextView", `[60,${y + 20}][800,${y + 90}]`, { text: title, "resource-id": "android:id/title" }),
      ...(summary ? [node("TextView", `[60,${y + 100}][800,${y + 170}]`, { text: summary, "resource-id": "android:id/summary" })] : [])),
    ...extra);
const list = (...rows: string[]) =>
  node("androidx.recyclerview.widget.RecyclerView", "[0,400][1080,2400]", { scrollable: true }, ...rows);
const toggle = (y: number, attrs: Attrs = {}) => node("Switch", `[880,${y + 50}][1020,${y + 150}]`, { checkable: true, ...attrs });

describe("parseAndroidHierarchy", () => {
  it("maps widgets to dataset roles", () => {
    const screen = parse(full(
      node("ImageButton", "[0,150][150,300]", { clickable: true, "content-desc": "Navigate up" }),
      node("ImageView", "[930,150][1080,300]", { clickable: true, "content-desc": "Close" }),
      node("EditText", "[50,320][1030,440]", { text: "Search", focusable: true }),
      node("Spinner", "[50,460][500,560]", { clickable: true }, node("TextView", "[60,470][400,550]", { text: "Newest" })),
      node("androidx.appcompat.app.ActionBar$Tab", "[0,600][540,720]", { clickable: true, selected: true, "content-desc": "Inbox" }),
      node("CheckBox", "[50,800][150,900]", { clickable: true, checkable: true }),
      node("RadioButton", "[50,900][500,1000]", { clickable: true, checkable: true, checked: true, text: "Weekly" }),
      node("Button", "[50,1100][400,1220]", { clickable: true, text: "Save & \"exit\"\nnow" }),
      node("TextView", "[50,1300][400,1360]", { clickable: true, text: "Terms" }),
      node("TextView", "[50,1400][400,1460]", { text: "Just text" }),
    ));
    expect(brief(screen)).toEqual([
      ["icon_button", "Navigate up"],
      ["modal_close", "Close"],
      ["text_input", "Search"],
      ["text_input", "Newest"],
      ["tab", "Inbox", "active_selected"],
      ["checkbox_toggle", ""],
      ["checkbox_toggle", "Weekly", "active_selected"],
      ["button", 'Save & "exit" now'],
      ["link", "Terms"],
    ]);
    expect(screen.elements[7]!.bbox).toEqual([50, 1100, 400, 1220]);
    expect(screen.screen_states).toEqual([]);
  });

  it("keeps a switch separate from the list row around it", () => {
    const screen = parse(full(list(
      row(400, "Display", "Dark theme, font size"),
      row(600, "Dark theme", "", toggle(600, { checked: true })),
      // Settings also wraps some switches in their own clickable frame.
      row(800, "Hotspot", "", node("LinearLayout", "[860,800][1080,1000]", { clickable: true }, toggle(800))),
    )));
    expect(brief(screen)).toEqual([
      ["menu_item", "Display Dark theme, font size"],
      ["menu_item", "Dark theme"],
      ["checkbox_toggle", "", "active_selected"],
      ["menu_item", "Hotspot"],
      ["checkbox_toggle", ""],
    ]);
    expect(screen.controls.map(({ title, toggles }) => [title, toggles])).toEqual([
      ["Display", false], ["Dark theme", true], ["", true], ["Hotspot", true], ["", true],
    ]);
    expect(screen.scrollArea).toEqual([0, 400, 1080, 2400]);
  });

  it("drops wrappers that repeat the control inside them", () => {
    expect(brief(parse(full(
      node("FrameLayout", "[40,500][410,630]", { clickable: true }, node("Button", "[50,500][400,620]", { clickable: true, text: "Send" })),
      node("LinearLayout", "[0,700][1080,900]", { clickable: true, "content-desc": "Query" },
        node("EditText", "[10,705][1070,895]", { clickable: true, text: "Find" })),
    )))).toEqual([["button", "Send"], ["text_input", "Find"]]);
  });

  it("marks disabled and loading controls", () => {
    expect(brief(parse(full(
      node("Button", "[50,500][400,620]", { clickable: true, enabled: false, text: "Next" }),
      node("Button", "[50,700][400,820]", { clickable: true, text: "Saving" }, node("ProgressBar", "[60,720][130,790]")),
    )))).toEqual([["button", "Next", "disabled"], ["button", "Saving", "loading_inline"], ["spinner", ""]]);
  });

  it("tags what is behind a dialog and leaves out what the dialog covers", () => {
    const screen = parse(
      full(
        node("Button", "[50,200][400,320]", { clickable: true, text: "Behind" }),
        node("Button", "[200,1100][800,1200]", { clickable: true, text: "Covered" }),
        node("LinearLayout", "[90,900][990,1500]", { "resource-id": "com.example.app:id/parentPanel", clickable: true },
          node("TextView", "[150,950][900,1050]", { text: "Rename?", "resource-id": "com.example.app:id/alertTitle" }),
          node("Button", "[700,1350][950,1450]", { clickable: true, text: "OK" })),
      ),
    );
    expect(screen.screen_states).toEqual(["modal_dimmed"]);
    expect(screen.dialog).toEqual([90, 900, 990, 1500]);
    expect(brief(screen)).toEqual([["button", "Behind", "occluded_behind_modal"], ["button", "OK"]]);
  });

  it("recognises a small centred window as a dialog, but not a popup menu", () => {
    const ok = node("Button", "[700,1350][950,1450]", { clickable: true, text: "OK" });
    expect(parse(node("FrameLayout", "[90,900][990,1500]", {}, ok)).screen_states).toEqual(["modal_dimmed"]);
    expect(parse(node("FrameLayout", "[500,150][1060,700]", {}, node("TextView", "[500,150][1060,280]", { clickable: true, text: "Help" }))).screen_states).toEqual([]);
  });

  it("never keeps password text", () => {
    const screen = parse(full(
      node("EditText", "[50,320][1030,440]", { text: "hunter2", "content-desc": "hunter2", password: true }),
      node("LinearLayout", "[0,600][1080,800]", { clickable: true },
        node("TextView", "[0,600][500,800]", { text: "Token" }), node("TextView", "[500,600][1080,800]", { text: "hunter2", password: true })),
    ));
    expect(brief(screen)).toEqual([["text_input", ""], ["menu_item", "Token"]]);
    expect(JSON.stringify(screen)).not.toContain("hunter2");
  });

  it("filters system bars, tiny and off-screen nodes, and clamps to the screen", () => {
    const systemUi = { package: "com.android.systemui", clickable: true };
    const screen = parse(
      full(
        node("Button", "[50,20][200,80]", { clickable: true, text: "App button at the top" }),
        node("Button", "[50,500][55,620]", { clickable: true, text: "Thin" }),
        node("Button", "[1100,500][1300,620]", { clickable: true, text: "Off screen" }),
        node("Button", "[900,700][1200,820]", { clickable: true, text: "x".repeat(100) }),
      ),
      node("FrameLayout", "[0,0][1080,2400]", { package: "com.android.systemui" },
        node("ImageView", "[900,10][980,85]", systemUi), node("ImageView", "[400,2340][680,2400]", systemUi)),
    );
    expect(brief(screen)).toEqual([["button", "App button at the top"], ["button", "x".repeat(80)]]);
    expect(screen.elements[1]!.bbox).toEqual([900, 700, 1080, 820]);
    expect(screen.package).toBe(PKG);
  });

  it.each([1_000, 5_000])("walks %i nested views without consuming the call stack", (depth) => {
    const open = '<node class="android.view.View" bounds="[0,0][1080,2400]">';
    const content = node("Button", "[60,500][800,700]", {},
      node("TextView", "[60,500][700,600]", { text: "Saving" }),
      node("ProgressBar", "[710,510][790,590]"));
    const nested = open.repeat(depth) + content + "</node>".repeat(depth);
    const screen = parse(full(node("Toolbar", "[0,100][1080,300]", {},
      node("TextView", "[20,120][600,220]", { text: "Details" })), list(nested, row(800, "After"))));
    expect(screen.title).toBe("Details");
    expect(screen.scrollArea).toEqual([0, 400, 1080, 2400]);
    expect(brief(screen)).toEqual([["button", "Saving", "loading_inline"], ["spinner", ""], ["menu_item", "After"]]);
  });

  it("keeps unclaimed labels in order without leaking text or toggle state between wrappers", () => {
    const screen = parse(full(
      node("LinearLayout", "[0,400][1080,800]", { clickable: true, text: "First" },
        node("TextView", "[0,400][400,500]", { text: "Before" }),
        node("FrameLayout", "[880,550][1020,650]", { clickable: true, text: "Wrapper" }, toggle(500)),
        node("TextView", "[0,600][400,700]", { text: "After" })),
      node("Button", "[0,900][600,1020]", { "content-desc": "Next" }),
    ));
    expect(screen.controls.map(({ element, toggles }) => [element.text, toggles])).toEqual([
      ["First Before Wrapper After", true], ["", true], ["Next", false],
    ]);
  });

  it("rejects disconnected, mismatched or deeply truncated dumps without returning partial controls", () => {
    for (const xml of [
      "<hierarchy></node></hierarchy>",
      "<hierarchy><node></hierarchy>",
      '<hierarchy><node class="android.widget.Button" text="cut',
      "<hierarchy>" + "<node>".repeat(5_000) + "</node>".repeat(4_999) + "</hierarchy>",
      "<hierarchy>" + full(row(400, "Partial")) + "adb: device disconnected",
    ]) expect(() => parseAndroidHierarchy(xml, SIZE)).toThrow(/Malformed uiautomator dump/);
  });

  it("rejects dumps that are missing or cut short", () => {
    expect(() => parseAndroidHierarchy("ERROR: could not get idle state.", SIZE)).toThrow(/no <hierarchy>/);
    expect(() => parseAndroidHierarchy(dump(full(row(400, "A"))).slice(0, -30), SIZE)).toThrow(/Malformed/);
  });
});

describe("safety", () => {
  it("never picks a physical device on its own", () => {
    const phone = "List of devices attached\nPHONE1\tdevice\n";
    expect(() => selectDevice(phone)).toThrow(/--serial/);
    expect(selectDevice(phone, "PHONE1")).toBe("PHONE1");
    expect(selectDevice(`${phone}emulator-5554\toffline\nemulator-5556\tdevice\n`)).toBe("emulator-5556");
    expect(() => selectDevice(`${phone}emulator-5554\toffline\n`)).toThrow(/--serial/);
    expect(() => selectDevice(phone, "other")).toThrow(/No device/);
    expect(() => selectDevice("List of devices attached\n\n")).toThrow(/No Android device/);
  });

  it("opens navigation rows only", () => {
    const deep = { root: false, settings: true };
    const root = { root: true, settings: true };
    const control = (title: string, summary = "", extra: string[] = []) => parse(full(list(row(400, title, summary, ...extra)))).controls[0]!;
    for (const title of ["Clock", "Information", "App interface", "Shipping", "Display"]) expect(isSafeToOpen(control(title), deep), title).toBe(true);
    for (const title of [
      "Reset options", "Erase all data", "Delete", "Format SD card", "Factory data reset", "Airplane mode", "Wi-Fi", "Wi\u2011Fi", "Bluetooth",
      "Mobile network", "Hotspot & tethering", "Power off", "Restart", "Shut down", "Screen lock", "Unlock", "PIN", "Password", "Fingerprint", "Face", "Internet",
    ]) expect(isSafeToOpen(control(title), deep), title).toBe(false);
    expect(isSafeToOpen(control("Network & internet", "Wi-Fi, hotspot"), root)).toBe(true);
    expect(isSafeToOpen(control("System", "Reset"), deep)).toBe(false);
    expect(isSafeToOpen(control("Dark theme", "", [toggle(400)]), deep)).toBe(false);
    // Tapping the middle of these rows would move the slider. The dump marks none of them as checkable.
    for (const cls of ["SeekBar", "com.google.android.material.slider.Slider", "RatingBar", "NumberPicker", "Switch", "CheckBox"]) {
      const slider = node("FrameLayout", "[60,500][1020,590]", {}, node(cls, "[60,500][1020,590]", { focusable: true }));
      expect(isSafeToOpen(control("Brightness level", "", [slider]), root), cls).toBe(false);
    }
  });
});

describe("splitGroups", () => {
  it("orders unique groups by the first 32 hash bits, breaking ties by name", () => {
    const groups = Array.from({ length: 5_000 }, (_, i) => `group-${i}`);
    // These two names both start with 3b889255 in SHA-256.
    groups.push("group-30796", "group-22235");
    const expected = groups.map((name) => ({ name, key: hash(name).slice(0, 8) }))
      .sort((a, b) => a.key.localeCompare(b.key) || a.name.localeCompare(b.name))
      .map(({ name, key }) => [name, splitForSeed(parseInt(key, 16))]);
    const input = ["home", ...groups, ...groups, "home"];
    expect([...splitGroups(input.values(), false)]).toEqual([["home", "train"], ...expected]);
  });

  it("is stable, keeps home in train and fills val and test when asked", () => {
    for (let size = 2; size < 30; size++) {
      const groups = ["home", ...Array.from({ length: size }, (_, i) => `group-${size}-${i}`)];
      const splits = splitGroups(groups, true);
      expect(splits.get("home")).toBe("train");
      expect(new Set(splits.values())).toEqual(new Set(["train", "val", "test"]));
      expect(splitGroups([...groups].reverse(), true)).toEqual(splits);
    }
  });
});

/** A tiny Settings app behind the adb command line. */
class FakePhone {
  readonly taps: string[] = [];
  readonly commands: string[] = [];
  private stack: string[] = [];
  private dumped = "";

  constructor(private readonly locale = "en-US", private night = "no") {}

  private readonly pages: Record<string, string[]> = {
    Settings: ["Network", "Display", "Sound", "Apps", "Battery", "Storage", "Erase all data"],
    Network: ["Data saver", "Airplane mode"],
    Display: ["Dark theme*", "Timeout?", "Colors"],
    Sound: ["Vibration", "Colors"],
    Apps: ["Special access", "Outside!"],
    Battery: ["Usage"],
    Storage: ["Images"],
  };

  private xml(): string {
    const pkg = { package: "com.android.settings" };
    const name = this.stack.at(-1) ?? "launcher";
    if (name === "launcher" || name.endsWith("!")) return dump(node("FrameLayout", "[0,0][1080,2400]", { package: "com.other" }, row(400, "Private")));
    const own = (xml: string) => xml.replaceAll(PKG, pkg.package);
    if (name.endsWith("?")) return own(dump(node("FrameLayout", "[90,900][990,1500]", {}, node("Button", "[700,1350][950,1450]", { clickable: true, text: "Cancel" }))));
    const rows = (this.pages[name] ?? [`About ${name}`]).map((title, i) => row(400 + i * 200, title.replace(/\W$/, ""), "", ...(title.endsWith("*") ? [toggle(400 + i * 200)] : [])));
    return own(dump(full(node("FrameLayout", "[0,100][1080,400]", { "resource-id": "x:id/collapsing_toolbar", "content-desc": name }), list(...rows))));
  }

  readonly adb = async (args: string[]): Promise<Buffer> => {
    const command = args.slice(args[0] === "-s" ? 2 : 0).join(" ").replace(/^(shell|exec-out) /, "");
    this.commands.push(command);
    const reply = (text = "") => Buffer.from(text);
    if (command === "devices") return reply("List of devices attached\nemulator-5554\tdevice\n");
    if (command === "screencap -p") {
      const png = Buffer.alloc(24);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      png.writeUInt32BE(SIZE.width, 16);
      png.writeUInt32BE(SIZE.height, 20);
      return Buffer.concat([reply("[Warning] Multiple displays\n"), png, reply(JSON.stringify([this.stack, this.night]))]);
    }
    if (command.startsWith("uiautomator dump")) this.dumped = this.xml();
    if (command.startsWith("rm -f")) this.dumped = "";
    if (command.startsWith("cat ")) return reply(this.dumped);
    if (command.startsWith("settings get")) return reply(this.locale);
    if (command === "cmd uimode night") return reply(`Night mode: ${this.night}`);
    if (command.startsWith("cmd uimode night ")) this.night = command.split(" ").at(-1)!;
    if (command.startsWith("dumpsys activity")) return reply("  topResumedActivity=ActivityRecord{1 u0 com.android.settings/.SubSettings t1}");
    if (command.startsWith("am start")) this.stack = ["Settings"];
    if (command.endsWith("KEYCODE_BACK")) this.stack.pop();
    if (command.startsWith("input tap")) {
      const rows = this.pages[this.stack.at(-1)!] ?? [];
      const hit = rows[Math.floor((Number(command.split(" ").at(-1)) - 400) / 200)];
      this.taps.push(hit ?? "?");
      if (hit) this.stack.push(hit);
    }
    return reply();
  };
}

describe("captureAndroid", () => {
  let out: string;
  beforeEach(async () => { out = await mkdtemp(join(tmpdir(), "uilens-android-")); });
  afterEach(() => rm(out, { recursive: true, force: true }));
  const read = async () =>
    (await readFile(join(out, "dataset.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as DatasetFrame);

  it("explores both themes safely, keeps groups in one split and cleans up", async () => {
    const phone = new FakePhone();
    const summary = await captureAndroid({ out, count: 60, seedStart: 0 }, phone.adb, 0);
    const frames = await read();

    expect(frames).toHaveLength(summary.frames);
    expect(Math.min(summary.splits.train, summary.splits.val, summary.splits.test)).toBeGreaterThan(0);
    for (const theme of ["light", "dark"]) {
      const titles = frames.filter(({ meta }) => meta!.theme === theme).map(({ meta }) => meta!.title);
      // The timeout dialog has no title of its own and takes the one of its page.
      expect(titles.sort()).toEqual([
        "Apps", "Battery", "Colors", "Data saver", "Display", "Display", "Images", "Network", "Settings", "Sound", "Special access", "Storage", "Usage", "Vibration",
      ]);
    }
    const splitsOf = new Map<string, Set<string>>();
    for (const { meta, split } of frames) splitsOf.set(meta!.title!, (splitsOf.get(meta!.title!) ?? new Set()).add(split));
    for (const [title, splits] of splitsOf) expect(splits.size, title).toBe(1);

    const dialog = frames.find(({ screen_states }) => screen_states.includes("modal_dimmed"))!;
    expect(dialog.meta!.screenGroup).toBe("display");
    expect(dialog.elements.map(({ text, states }) => [text, ...states])).toContainEqual(["Colors", "occluded_behind_modal"]);
    expect(dialog.elements.at(-1)).toMatchObject({ text: "Cancel", states: [] });

    expect(JSON.stringify(frames)).not.toContain("Private");
    for (const title of ["Erase all data", "Airplane mode", "Dark theme*"]) expect(phone.taps).not.toContain(title);
    expect(phone.commands.slice(-2)).toEqual(["cmd uimode night no", "rm -f /sdcard/uilens-dump.xml"]);
  });

  it.each([1, 2])("stops each theme before scrolling when count is %i", async (count) => {
    const phone = new FakePhone();
    await captureAndroid({ out, count, seedStart: 0 }, phone.adb, 0);
    expect((await read()).map(({ meta }) => meta!.theme)).toEqual(["light", "dark"].slice(0, count));
    expect(phone.commands.filter((cmd) => cmd.startsWith("input swipe"))).toEqual([]);
    expect(phone.commands.filter((cmd) => cmd === "screencap -p")).toHaveLength(count * 2);
    expect(phone.taps).toEqual([]);
    expect(phone.commands.at(-2)).toBe("cmd uimode night no");
  });

  it("stops at the requested count", async () => {
    expect((await captureAndroid({ out, count: 7, seedStart: 0 }, new FakePhone().adb, 0)).frames).toBe(7);
  });

  it("does not tap anything with explore off", async () => {
    const phone = new FakePhone("ko-KR");
    const summary = await captureAndroid({ out, count: 5, seedStart: 0, explore: false }, phone.adb, 0);
    expect(summary.frames).toBe(2);
    expect(phone.taps).toEqual([]);
  });

  it("refuses to explore when labels are not English, before writing anything", async () => {
    const phone = new FakePhone("ko-KR");
    await expect(captureAndroid({ out, count: 5, seedStart: 0 }, phone.adb, 0)).rejects.toThrow(/English/);
    await expect(captureAndroid({ out, count: 5, seedStart: 0, package: "a.b; reboot" }, phone.adb, 0)).rejects.toThrow(/package name/);
    expect(existsSync(join(out, "images"))).toBe(false);
  });

  it.each(["yes", "auto", "custom", "custom_schedule", "custom_bedtime"])("puts night mode back to %s", async (mode) => {
    const phone = new FakePhone("en-US", mode);
    await captureAndroid({ out, count: 2, seedStart: 0, explore: false }, phone.adb, 0);
    expect(phone.commands).toContain("cmd uimode night no");
    expect(phone.commands.slice(-2)).toEqual([`cmd uimode night ${mode}`, "rm -f /sdcard/uilens-dump.xml"]);
  });

  it("says so when the night mode could not be read, instead of guessing one", async () => {
    const phone = new FakePhone("en-US", "unknown");
    const messages: string[] = [];
    await captureAndroid({ out, count: 2, seedStart: 0, explore: false, log: (message) => messages.push(message) }, phone.adb, 0);
    expect(phone.commands.filter((command) => command.startsWith("cmd uimode night ")).at(-1)).toBe("cmd uimode night yes");
    expect(messages.join()).toMatch(/dark theme setting could not be read/);
  });

  it("restores the theme and removes the dump when the run fails", async () => {
    const phone = new FakePhone();
    let shots = 0;
    const adb = (args: string[]) => (args.includes("screencap") && ++shots > 9 ? Promise.reject(new Error("device gone")) : phone.adb(args));
    await expect(captureAndroid({ out, count: 60, seedStart: 0 }, adb, 0)).rejects.toThrow("device gone");
    expect(phone.commands.slice(-2)).toEqual(["cmd uimode night no", "rm -f /sdcard/uilens-dump.xml"]);
  });
});
