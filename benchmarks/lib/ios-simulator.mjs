/** Shared helpers for the live iOS Simulator benchmarks: simulator lookup, agent-device, and token counts. */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, readdirSync } from "node:fs";
import { cpus, homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PYTHON = join(ROOT, "trainer/.venv/bin/python");
const AGENT_DEVICE_VERSION = "0.22.0";

/** Reports never name the exact chip. */
export const cpuLabel = () => (cpus()[0]?.model ?? "unknown").replace(/Apple M\d.*/, "Apple Silicon");

export function positiveInt(name, value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`--${name} must be a positive integer, got ${value}`);
  return number;
}

export function countTokens(texts) {
  const code = [
    "import json, sys, tiktoken",
    "enc = tiktoken.get_encoding('o200k_base')",
    "print(json.dumps([len(enc.encode(t, disallowed_special=())) for t in json.load(sys.stdin)]))",
  ].join("\n");
  const res = spawnSync(PYTHON, ["-c", code], { input: JSON.stringify(texts), encoding: "utf8", maxBuffer: 1 << 26 });
  if (res.status !== 0) throw new Error(`tiktoken failed: ${res.stderr || res.error}`);
  return JSON.parse(res.stdout);
}

/** Runs a command and times it. A failure carries the tool's own message, which agent-device may print on stdout. */
export async function runCmd(bin, args, opts = {}) {
  const start = performance.now();
  try {
    const { stdout } = await execFileAsync(bin, args, { maxBuffer: 1 << 26, timeout: 60_000, ...opts });
    return { stdout, ms: performance.now() - start };
  } catch (error) {
    const detail = [error.stderr, error.stdout].map((text) => String(text ?? "").trim()).find(Boolean) ?? error.message;
    throw new Error(`${bin.split("/").at(-1)} ${args[0]} failed: ${detail.slice(0, 900)}`);
  }
}

/** The booted simulator with this UDID, or the first booted iOS one. `info` is safe to publish. */
export function findSimulator(udid) {
  const listed = JSON.parse(execFileSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], { encoding: "utf8" }));
  const booted = Object.entries(listed.devices).flatMap(([runtime, devices]) => {
    const version = runtime.match(/SimRuntime\.iOS-([\d-]+)$/)?.[1].replaceAll("-", ".");
    return version ? devices.filter((device) => device.state === "Booted").map((device) => ({ ...device, version })) : [];
  });
  const device = udid ? booted.find((item) => item.udid === udid) : booted[0];
  if (!device) throw new Error(udid ? "No booted iOS Simulator has that --udid." : "No iOS Simulator is booted. Boot one or pass --udid.");
  return {
    udid: device.udid,
    // The device type, because a simulator's own name can be personal.
    info: { model: device.deviceTypeIdentifier.split(".").at(-1).replaceAll("-", " "), ios: device.version },
  };
}

function findOnPath(name) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {}
  }
  return null;
}

function findInNpxCache() {
  const cache = join(homedir(), ".npm/_npx");
  for (const entry of existsSync(cache) ? readdirSync(cache) : []) {
    const modules = join(cache, entry, "node_modules");
    try {
      const { version } = JSON.parse(readFileSync(join(modules, "agent-device/package.json"), "utf8"));
      if (version === AGENT_DEVICE_VERSION && existsSync(join(modules, ".bin/agent-device"))) return join(modules, ".bin/agent-device");
    } catch {}
  }
  return null;
}

/** Finds the real executable once, so timed calls never include npx startup. */
export function resolveAgentDevice(explicit) {
  let bin = explicit ?? findOnPath("agent-device");
  let strategy = explicit ? "--agent-device option" : "agent-device on PATH";
  if (!bin) {
    strategy = `executable inside the npx cache (agent-device@${AGENT_DEVICE_VERSION}), called without npx`;
    bin = findInNpxCache();
    if (!bin) {
      execFileSync("npx", ["-y", `agent-device@${AGENT_DEVICE_VERSION}`, "--version"], { stdio: "ignore", timeout: 180_000 });
      bin = findInNpxCache();
    }
    if (!bin) throw new Error("Could not find agent-device after installing it with npx. Pass --agent-device <bin>.");
  }
  return { bin, strategy, version: execFileSync(bin, ["--version"], { encoding: "utf8" }).trim() };
}

/** An agent-device session bound to one simulator. Every call names the platform, the device and the session. */
export function agentDeviceSession(bin, udid, session) {
  const target = ["--platform", "ios", "--udid", udid, "--session", session];
  const run = (args, opts) => runCmd(bin, [...args, ...target], opts);
  return {
    run,
    async nodes() {
      const { stdout, ms } = await run(["snapshot", "-i", "--json"]);
      const parsed = JSON.parse(stdout);
      return { nodes: (parsed.data ?? parsed).nodes ?? [], ms };
    },
    async close() {
      try {
        await run(["close"]);
      } catch (error) {
        console.error(`Could not close the agent-device session: ${error.message}`);
      }
    },
  };
}

export const centerOf = ({ x, y, width, height }) => [Math.round(x + width / 2), Math.round(y + height / 2)];
