import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { readIosSnapshot, type IosSnapshot } from "./ios-tree.js";

const AGENT_DEVICE_VERSION = "0.22.0";

/** Runs one command and returns its stdout. Tests replace it with a fake simulator. */
export type Run = (file: string, args: string[]) => Promise<Buffer>;

export const execRun: Run = async (file, args) => {
  try {
    // The first agent-device command may have to start its runner in the simulator.
    const { stdout } = await promisify(execFile)(file, args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 180_000 });
    return stdout;
  } catch (error) {
    const { code, stderr, stdout } = error as NodeJS.ErrnoException & { stderr?: Buffer; stdout?: Buffer };
    if (code === "ENOENT") throw new Error(file === "xcrun" ? "xcrun was not found. Install Xcode to use iOS simulators" : `${file} was not found`);
    const reason = jsonError(stdout) || stderr?.toString().trim() || (error as Error).message;
    throw new Error(`${file} ${args.join(" ")} failed: ${reason}`);
  }
};

/** agent-device reports failures as JSON on stdout when called with `--json`. */
function jsonError(stdout?: Buffer): string {
  try {
    return (JSON.parse(stdout?.toString() ?? "") as { error?: { message?: string } }).error?.message ?? "";
  } catch {
    return "";
  }
}

const isExecutable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);

/**
 * Find agent-device once per capture: a named binary, then PATH, then a copy
 * that npx already downloaded. Going through npx itself adds about a second to
 * every command, so it is the last resort.
 */
export async function resolveAgentDevice(named = process.env.UILENS_AGENT_DEVICE, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (named) return [named];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const path = join(dir, "agent-device");
    if (await isExecutable(path)) return [path];
  }
  const cache = join(env.npm_config_cache ?? join(env.HOME ?? homedir(), ".npm"), "_npx");
  for (const entry of await readdir(cache).catch(() => [])) {
    const modules = join(cache, entry, "node_modules");
    const manifest = await readFile(join(modules, "agent-device", "package.json"), "utf8").catch(() => "");
    const path = join(modules, ".bin", "agent-device");
    if (manifest.includes(`"version": "${AGENT_DEVICE_VERSION}"`) && (await isExecutable(path))) return [path];
  }
  return ["npx", "-y", `agent-device@${AGENT_DEVICE_VERSION}`];
}

export interface Simulator {
  udid: string;
  name: string;
}

/**
 * Pick the simulator to capture from `simctl list devices booted -j`. That list
 * never holds physical devices, so naming one is an error and not a way in.
 */
export function selectSimulator(listing: string, requested?: string): Simulator {
  const { devices = {} } = JSON.parse(listing) as { devices?: Record<string, { udid: string; name: string; state: string }[]> };
  const booted = Object.entries(devices)
    .filter(([runtime]) => /\.iOS-/.test(runtime))
    .flatMap(([, list]) => list)
    .filter(({ state }) => state === "Booted");
  const match = requested === undefined ? booted[0] : booted.find(({ udid }) => udid.toLowerCase() === requested.toLowerCase());
  if (match) return { udid: match.udid, name: match.name };
  throw new Error(
    requested === undefined ? "No iOS simulator is booted. Start one first" : `No booted iOS simulator "${requested}". Physical devices are not supported`,
  );
}

/** The few simulator operations a capture needs. Every command names the simulator, and agent-device runs in its own session. */
export class IosDevice {
  private aborted = false;
  private readonly session = `uilens-capture-${randomUUID().slice(0, 8)}`;
  /** Why the last snapshot failed, or "". */
  snapshotError = "";

  constructor(private readonly run: Run, private readonly udid: string, private readonly agentDevice: string[]) {}

  /** Make the next command throw, so the caller's cleanup runs. */
  abort(): void {
    this.aborted = true;
  }

  private check(): void {
    if (this.aborted) throw new Error("Interrupted");
  }

  private async simctl(command: string, ...args: string[]): Promise<string> {
    this.check();
    return (await this.run("xcrun", ["simctl", command, this.udid, ...args])).toString("utf8");
  }

  private agentCommand(...args: string[]): Promise<Buffer> {
    const [file, ...prefix] = this.agentDevice;
    return this.run(file!, [...prefix, "--platform", "ios", "--udid", this.udid, "--session", this.session, ...args]);
  }

  /** Runs a gesture. False when agent-device refused it, for example a scroll at the end of a page. */
  private async gesture(...args: string[]): Promise<boolean> {
    this.check();
    return this.agentCommand(...args, "--settle", "--json").then(
      () => true,
      () => {
        this.check();
        return false;
      },
    );
  }

  async screenshot(): Promise<Buffer> {
    const path = join(tmpdir(), `uilens-ios-${randomUUID()}.png`);
    try {
      await this.simctl("io", "screenshot", "--type=png", path);
      return await readFile(path);
    } finally {
      await rm(path, { force: true });
    }
  }

  /** Language code such as `ko`, or "" when it cannot be read. */
  async language(): Promise<string> {
    const output = await this.simctl("spawn", "defaults", "read", "-g", "AppleLanguages").catch(() => "");
    this.check();
    return /[a-z]{2,3}/i.exec(output)?.[0].toLowerCase() ?? "";
  }

  /** Null when the runtime does not report one. */
  async appearance(): Promise<"light" | "dark" | null> {
    const mode = (await this.simctl("ui", "appearance")).trim();
    return mode === "light" || mode === "dark" ? mode : null;
  }

  async setAppearance(mode: "light" | "dark"): Promise<void> {
    await this.simctl("ui", "appearance", mode);
  }

  /** Start the app again, so it opens on its first screen. */
  async openApp(bundleId: string): Promise<void> {
    this.check();
    await this.agentCommand("open", bundleId, "--relaunch", "--no-snapshot", "--json");
  }

  /** Null when no complete tree could be read. */
  async snapshot(): Promise<IosSnapshot | null> {
    this.check();
    this.snapshotError = "";
    try {
      const snapshot = readIosSnapshot(JSON.parse((await this.agentCommand("snapshot", "-i", "--json")).toString("utf8")));
      if (!snapshot.truncated) return snapshot;
      this.snapshotError = "the accessibility tree was cut short";
    } catch (error) {
      this.check();
      this.snapshotError = (error as Error).message;
    }
    return null;
  }

  /** Coordinates are in points. */
  tap(xPt: number, yPt: number): Promise<boolean> {
    return this.gesture("press", String(Math.round(xPt)), String(Math.round(yPt)));
  }

  scroll(direction: "down" | "up"): Promise<boolean> {
    return this.gesture("scroll", direction);
  }

  back(): Promise<boolean> {
    return this.gesture("back");
  }

  /** End the agent-device session. Works after an interrupt too. */
  async close(): Promise<void> {
    await this.agentCommand("close", "--json");
  }

  /** Undo what the capture changed. Runs after an interrupt too, and reports instead of throwing. */
  async cleanUp(appearance: "light" | "dark" | null, log: (message: string) => void): Promise<void> {
    const report = (error: unknown) => log(`Clean-up failed: ${(error as Error).message}`);
    if (appearance) await this.run("xcrun", ["simctl", "ui", this.udid, "appearance", appearance]).catch(report);
    await this.close().catch(report);
  }
}
