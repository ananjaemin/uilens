import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { BBox } from "./types.js";

const DUMP_PATH = "/sdcard/uilens-dump.xml";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Runs one adb command and returns its stdout. Tests replace it with a fake device. */
export type Adb = (args: string[]) => Promise<Buffer>;

export const execAdb: Adb = async (args) => {
  try {
    const { stdout } = await promisify(execFile)("adb", args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
    return stdout;
  } catch (error) {
    const { code, stderr } = error as NodeJS.ErrnoException & { stderr?: Buffer };
    if (code === "ENOENT") throw new Error("adb was not found. Install Android platform-tools and add them to PATH");
    throw new Error(`adb ${args.join(" ")} failed: ${stderr?.toString().trim() || (error as Error).message}`);
  }
};

/**
 * Pick the device to capture from `adb devices` output. A physical device can
 * show private data, so it is never chosen unless it is named.
 */
export function selectDevice(listing: string, requested?: string): string {
  const devices = [...listing.matchAll(/^(\S+)\t+(\S+)/gm)].map(([, serial, state]) => ({ serial: serial!, state: state! }));
  if (requested !== undefined) {
    const device = devices.find(({ serial }) => serial === requested);
    if (!device) throw new Error(`No device "${requested}" in \`adb devices\``);
    if (device.state !== "device") throw new Error(`Device "${requested}" is ${device.state}, not ready`);
    return requested;
  }
  const online = devices.filter(({ state }) => state === "device");
  const emulator = online.find(({ serial }) => serial.startsWith("emulator-"));
  if (emulator) return emulator.serial;
  if (online.length) {
    throw new Error("No running emulator, only a physical device. Pass --serial <id> to capture it: screenshots can contain personal data");
  }
  const offline = devices.find(({ serial }) => serial.startsWith("emulator-"));
  throw new Error(offline ? `Emulator "${offline.serial}" is ${offline.state}. Wait until it has booted` : "No Android device is ready. Start an emulator first");
}

export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("screencap did not return a PNG");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** The few adb operations a capture needs. */
export class AndroidDevice {
  private aborted = false;

  constructor(private readonly adb: Adb, private readonly serial: string, private readonly settleMs: number) {}

  /** Make the next command throw, so the caller's cleanup runs. */
  abort(): void {
    this.aborted = true;
  }

  private run(...args: string[]): Promise<Buffer> {
    if (this.aborted) throw new Error("Interrupted");
    return this.adb(["-s", this.serial, ...args]);
  }

  async shell(...args: string[]): Promise<string> {
    return (await this.run("shell", ...args)).toString("utf8");
  }

  settle(times = 1): Promise<void> {
    return sleep(this.settleMs * times);
  }

  async screenshot(): Promise<Buffer> {
    const output = await this.run("exec-out", "screencap", "-p");
    // Some devices print a warning about multiple displays before the image.
    return output.subarray(Math.max(0, output.indexOf(PNG_SIGNATURE)));
  }

  /** Returns null when the screen never went idle, for example during an animation. */
  async dump(): Promise<string | null> {
    // A failed dump leaves the old file in place and still exits with 0, so remove it first.
    await this.shell("rm", "-f", DUMP_PATH);
    await this.shell("uiautomator", "dump", DUMP_PATH).catch((error: unknown) => {
      if (this.aborted) throw error;
    });
    const xml = (await this.run("exec-out", "cat", DUMP_PATH).catch(() => Buffer.alloc(0))).toString("utf8");
    return xml.includes("</hierarchy>") ? xml : null;
  }

  async activity(): Promise<string> {
    const output = await this.shell("dumpsys activity activities | grep ResumedActivity || true");
    return /\s[\w.]+\/([\w.$]+)/.exec(output)?.[1] ?? "";
  }

  async keyboardShown(): Promise<boolean> {
    return /mInputShown=true/.test(await this.shell("dumpsys input_method | grep mInputShown || true"));
  }

  /** False when the device is set to a language other than English, or the language is unknown. */
  async isEnglish(): Promise<boolean> {
    for (const query of [["settings", "get", "system", "system_locales"], ["getprop", "persist.sys.locale"], ["getprop", "ro.product.locale"]]) {
      const locale = (await this.shell(...query)).trim();
      if (locale && locale !== "null") return /^en\b/i.test(locale);
    }
    return false;
  }

  /** The mode as the device names it, which can also be a schedule such as `custom_bedtime`. Null when it cannot be read. */
  async nightMode(): Promise<string | null> {
    const mode = /Night mode:\s*([a-z_]+)/i.exec(await this.shell("cmd", "uimode", "night"))?.[1]?.toLowerCase();
    return mode && mode !== "unknown" ? mode : null;
  }

  async setNightMode(mode: "yes" | "no"): Promise<void> {
    await this.shell("cmd", "uimode", "night", mode);
    await this.settle(2);
  }

  async back(): Promise<void> {
    await this.shell("input", "keyevent", "KEYCODE_BACK");
    await this.settle();
  }

  async tap([x1, y1, x2, y2]: BBox): Promise<void> {
    await this.shell("input", "tap", String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2)));
    await this.settle();
  }

  async type(word: string): Promise<void> {
    if (!/^[a-z]+$/.test(word)) throw new Error("Only plain lower-case words can be typed");
    await this.shell("input", "text", word);
    await this.settle(2);
  }

  /** Scroll by about half of `area`. */
  async scroll([x1, y1, x2, y2]: BBox, direction: "down" | "up" = "down"): Promise<void> {
    const x = String(Math.round((x1 + x2) / 2));
    const low = String(Math.round(y1 + (y2 - y1) * 0.8));
    const high = String(Math.round(y1 + (y2 - y1) * 0.3));
    const [from, to] = direction === "down" ? [low, high] : [high, low];
    await this.shell("input", "swipe", x, from, x, to, "500");
    await this.settle();
  }

  /** Undo what the capture changed. Runs after an interrupt too, and reports instead of throwing. */
  async cleanUp(nightMode: string | null, log: (message: string) => void): Promise<void> {
    if (nightMode === null) log("The original dark theme setting could not be read, so it was not restored. Check it on the device");
    for (const args of [...(nightMode === null ? [] : [["cmd", "uimode", "night", nightMode]]), ["rm", "-f", DUMP_PATH]]) {
      await this.adb(["-s", this.serial, "shell", ...args]).catch((error: unknown) => log(`Clean-up failed: ${(error as Error).message}`));
    }
  }
}
