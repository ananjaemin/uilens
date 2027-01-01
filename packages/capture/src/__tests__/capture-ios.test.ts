import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureIos } from "../capture-ios.js";
import { resolveAgentDevice, selectSimulator, type Run } from "../ios-device.js";
import type { DatasetFrame } from "../types.js";

const UDID = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-2222-3333-4444-555555555555";
const LISTING = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.watchOS-26-0": [{ udid: "WATCH", name: "Watch", state: "Booted" }],
    "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [{ udid: UDID, name: "iPhone A", state: "Booted" }, { udid: OTHER, name: "iPhone B", state: "Booted" }],
  },
});

/** A tiny Settings app behind the simctl and agent-device command lines. */
class FakeSimulator {
  readonly taps: string[] = [];
  readonly calls: string[][] = [];
  private stack: string[] = [];
  private mode = "light";

  constructor(private readonly language = "ko-KR") {}

  private readonly pages: Record<string, string[]> = {
    설정: ["일반", "카메라", "Siri", "암호", "Display", "Sounds"],
    일반: ["정보", "재설정"],
    카메라: ["Quality?", "Grid*"],
    Display: ["Text Size"],
  };

  private nodes() {
    const page = this.stack.filter((name) => !name.endsWith("?")).at(-1)!;
    const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
    const nodes: object[] = [
      { index: 0, type: "Other", subrole: "UIApplication", rect: rect(0, 0, 402, 874) },
      { index: 1, parentIndex: 0, type: "NavigationBar", identifier: page.replace(/\W$/u, (end) => (/\p{L}/u.test(end) ? end : "")), rect: rect(0, 62, 402, 106) },
    ];
    const add = (node: object) => nodes.push({ index: nodes.length, enabled: true, ...node });
    add({ parentIndex: 0, type: "ScrollView", rect: rect(0, 168, 402, 706) });
    if (this.stack.length > 1) add({ parentIndex: 1, type: "Button", identifier: "BackButton", label: "Back", rect: rect(16, 66, 44, 44) });
    (this.pages[page] ?? [`About ${page}`]).forEach((title, i) => {
      add({ parentIndex: 0, type: "Cell", label: title.replace(/[?*]$/, ""), rect: rect(16, 200 + i * 60, 370, 52) });
      if (title.endsWith("*")) add({ parentIndex: 0, type: "Switch", value: "0", rect: rect(320, 210 + i * 60, 51, 31) });
    });
    if (this.stack.at(-1)!.endsWith("?")) {
      add({ parentIndex: 0, type: "Alert", rect: rect(66, 600, 270, 150) });
      add({ parentIndex: nodes.length - 1, type: "Button", label: "취소", rect: rect(76, 690, 250, 44) });
    }
    return nodes;
  }

  readonly run: Run = async (file, args) => {
    this.calls.push([file, ...args]);
    const reply = (text = "") => Buffer.from(text);
    const line = args.join(" ");
    if (file === "xcrun") {
      if (line.includes("list devices")) return reply(LISTING);
      if (line.includes("AppleLanguages")) return reply(`(\n    "${this.language}"\n)`);
      if (line.endsWith("appearance")) return reply(`${this.mode}\n`);
      if (line.includes("appearance")) this.mode = args.at(-1)!;
      if (line.includes("screenshot")) {
        const png = Buffer.alloc(24);
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        png.writeUInt32BE(1206, 16);
        png.writeUInt32BE(2622, 20);
        await writeFile(args.at(-1)!, Buffer.concat([png, reply(JSON.stringify([this.stack, this.mode]))]));
      }
      return reply();
    }
    const [command, ...rest] = args.slice(6);
    if (command === "open") this.stack = ["설정"];
    if (command === "back") this.stack.pop();
    if (command === "snapshot") {
      return reply(JSON.stringify({ success: true, data: { nodes: this.nodes(), appBundleId: "com.apple.Preferences", viewport: { width: 402, height: 874 } } }));
    }
    if (command === "press") {
      const [x, y] = rest.map(Number);
      if (this.stack.at(-1)!.endsWith("?")) {
        this.taps.push(y === 712 ? "취소" : "?");
        this.stack.pop();
        return reply();
      }
      const page = this.stack.at(-1)!;
      const row = Math.floor((y! - 200) / 60);
      // Pages without rows of their own hold one "About" row that leads nowhere.
      if (!this.pages[page] && row === 0) return reply();
      const hit = this.pages[page]?.[row];
      this.taps.push(hit && x === 201 ? hit : "?");
      if (hit) this.stack.push(hit);
    }
    return reply();
  };
}

describe("selectSimulator", () => {
  it("only accepts booted iOS simulators", () => {
    expect(selectSimulator(LISTING).udid).toBe(UDID);
    expect(selectSimulator(LISTING, OTHER.toLowerCase()).udid).toBe(OTHER);
    expect(() => selectSimulator(LISTING, "PHONE")).toThrow(/Physical devices/);
    expect(() => selectSimulator('{"devices":{}}')).toThrow(/No iOS simulator/);
  });
});

describe("resolveAgentDevice", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "uilens-agent-")); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("prefers a named binary, then PATH, then npx", async () => {
    const env = { PATH: dir, HOME: dir };
    expect(await resolveAgentDevice("/opt/ad", env)).toEqual(["/opt/ad"]);
    expect(await resolveAgentDevice("", env)).toEqual(["npx", "-y", "agent-device@0.22.0"]);
    await writeFile(join(dir, "agent-device"), "", { mode: 0o755 });
    expect(await resolveAgentDevice("", env)).toEqual([join(dir, "agent-device")]);
  });
});

describe("captureIos", () => {
  let out: string;
  beforeEach(async () => { out = await mkdtemp(join(tmpdir(), "uilens-ios-")); });
  afterEach(() => rm(out, { recursive: true, force: true }));
  const options = () => ({ out, count: 40, seedStart: 0, agentDevice: "agent-device" });

  it("explores both themes safely on one simulator and cleans up", async () => {
    const simulator = new FakeSimulator();
    const summary = await captureIos(options(), simulator.run);
    const text = await readFile(join(out, "dataset.jsonl"), "utf8");
    const frames = text.trim().split("\n").map((line) => JSON.parse(line) as DatasetFrame);

    expect(frames).toHaveLength(summary.frames);
    expect(Math.min(summary.splits.train, summary.splits.val, summary.splits.test)).toBeGreaterThan(0);
    for (const theme of ["light", "dark"]) {
      const titles = frames.filter(({ meta }) => meta!.theme === theme).map(({ meta }) => meta!.title);
      expect(titles.sort()).toEqual(["Display", "Siri", "Sounds", "Text Size", "설정", "일반", "정보", "카메라", "카메라"]);
    }
    const splitsOf = new Map<string, Set<string>>();
    for (const { meta, split } of frames) splitsOf.set(meta!.screenGroup, (splitsOf.get(meta!.screenGroup) ?? new Set()).add(split));
    for (const [group, splits] of splitsOf) expect(splits.size, group).toBe(1);

    const alert = frames.find(({ screen_states }) => screen_states.includes("modal_dimmed"))!;
    expect(alert.elements.at(-1)).toMatchObject({ role: "modal_close", text: "취소", states: [] });
    for (const title of ["암호", "재설정", "Grid*", "?"]) expect(simulator.taps).not.toContain(title);
    expect(simulator.taps).toContain("취소");

    for (const secret of [UDID, out, tmpdir()]) expect(text).not.toContain(secret);
    expect(JSON.stringify(simulator.calls)).not.toContain(OTHER);
    const agent = simulator.calls.filter(([file]) => file === "agent-device");
    expect(new Set(agent.map((call) => call.slice(1, 7).join(" "))).size).toBe(1);
    expect(agent[0]!.slice(1, 7).join(" ")).toMatch(new RegExp(`^--platform ios --udid ${UDID} --session uilens-capture-\\w+$`));
    expect(simulator.calls.at(-2)).toEqual(["xcrun", "simctl", "ui", UDID, "appearance", "light"]);
    expect(simulator.calls.at(-1)).toContain("close");
  });

  it.each([1, 2])("stops each theme before scrolling when count is %i", async (count) => {
    const simulator = new FakeSimulator();
    const summary = await captureIos({ ...options(), count }, simulator.run);
    expect(summary.frames).toBe(count);
    expect(simulator.calls.filter((call) => call.includes("scroll"))).toEqual([]);
    expect(simulator.calls.filter((call) => call.includes("snapshot"))).toHaveLength(count);
    expect(simulator.calls.filter((call) => call.includes("dark"))).toHaveLength(count - 1);
    expect(simulator.taps).toEqual([]);
    expect(simulator.calls.at(-2)?.slice(-2)).toEqual(["appearance", "light"]);
    expect(simulator.calls.at(-1)).toContain("close");
  });

  it("does not tap with explore off, and refuses to explore in other languages", async () => {
    const simulator = new FakeSimulator("fr-FR");
    await expect(captureIos(options(), simulator.run)).rejects.toThrow(/English or Korean/);
    await expect(captureIos({ ...options(), bundle: "--all" }, simulator.run)).rejects.toThrow(/bundle identifier/);
    await simulator.run("agent-device", ["", "", "", "", "", "", "open"]);
    expect((await captureIos({ ...options(), explore: false }, simulator.run)).frames).toBe(2);
    expect(simulator.taps).toEqual([]);
  });

  /** Runs the fake simulator with other snapshots and, optionally, another screenshot size. */
  const withSnapshot = (data: object, size = { width: 1206, height: 2622 }): Run => {
    const simulator = new FakeSimulator();
    return async (file, args) => {
      const reply = await simulator.run(file, args);
      if (args.includes("screenshot")) {
        const png = await readFile(args.at(-1)!);
        png.writeUInt32BE(size.width, 16);
        png.writeUInt32BE(size.height, 20);
        await writeFile(args.at(-1)!, png);
      }
      return file === "agent-device" && args.includes("snapshot") ? Buffer.from(JSON.stringify({ success: true, data })) : reply;
    };
  };
  const app = (width: number, height: number) => ({
    nodes: [{ index: 0, type: "Application", rect: { x: 0, y: 0, width, height } }], appBundleId: "com.apple.Preferences", viewport: { width, height },
  });

  it.each([true, false])("says that a system alert is in the way, with explore %s", async (explore) => {
    const run = withSnapshot({
      nodes: [
        { index: 0, type: "Alert", label: "Allow access?", rect: { x: 41, y: 299, width: 320, height: 303 } },
        { index: 1, parentIndex: 0, type: "Button", label: "Continue", rect: { x: 205, y: 539, width: 140, height: 48 } },
      ],
      appBundleId: "com.apple.Preferences", viewport: { width: 320, height: 303 }, presentedSurface: "presented",
    });
    await expect(captureIos({ ...options(), explore }, run)).rejects.toThrow("A system alert is blocking the simulator (dismiss it and retry)");
  });

  it("asks for portrait only when the simulator is turned", async () => {
    await expect(captureIos(options(), withSnapshot(app(874, 402)))).rejects.toThrow(/portrait/);
    await expect(captureIos(options(), withSnapshot(app(402, 874), { width: 2622, height: 1206 }))).rejects.toThrow(/portrait/);
    await expect(captureIos(options(), withSnapshot(app(320, 303)))).rejects.toThrow(/different shapes\. Close whatever covers the app/);
  });

  it("restores the appearance and closes the session when the run fails", async () => {
    const simulator = new FakeSimulator();
    let shots = 0;
    const run: Run = (file, args) => (args.includes("screenshot") && ++shots > 9 ? Promise.reject(new Error("simulator gone")) : simulator.run(file, args));
    await expect(captureIos(options(), run)).rejects.toThrow("simulator gone");
    expect(simulator.calls.at(-2)?.slice(-2)).toEqual(["appearance", "light"]);
    expect(simulator.calls.at(-1)).toContain("close");
  });
});
