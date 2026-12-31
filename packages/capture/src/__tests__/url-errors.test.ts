import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureGeneric } from "../capture-generic.js";
import { captureRecord } from "../capture-record.js";
import { captureRoutes } from "../capture-routes.js";
import { captureWebapp } from "../capture-webapp.js";
import { tempDir } from "./web-app.js";

const INVALID = "https://alice:s3cr3t@localhost:port/?token=s3cr3t";
/** Chromium refuses this port without connecting, and Playwright then quotes the whole URL. */
const UNREACHABLE = "http://alice:s3cr3t@127.0.0.1:1/?token=s3cr3t";

let dir: Awaited<ReturnType<typeof tempDir>>;
let out: string;
beforeEach(async () => {
  dir = await tempDir();
  out = join(dir.path, "data");
});
afterEach(() => dir.remove());

describe("errors about a URL with credentials", () => {
  const once = { count: 1, seedStart: 0 };
  it.each<[string, RegExp, () => Promise<unknown>]>([
    ["generic, invalid", /REDACTED@.*is not a valid URL/, () => captureGeneric({ out, url: INVALID, ...once })],
    ["record, invalid", /REDACTED@.*is not a valid URL/, () => captureRecord({ out, url: INVALID, headless: true })],
    ["routes, invalid base", /REDACTED@.*is not a valid URL/, () => captureRoutes({ out, url: INVALID, routes: ["/"] })],
    ["routes, invalid route", /REDACTED@.*needs --url/, () => captureRoutes({ out, routes: [INVALID] })],
    ["routes, invalid Storybook", /REDACTED@.*is not a valid URL/, () => captureRoutes({ out, storybook: INVALID })],
    ["generic, unreachable", /ERR_UNSAFE_PORT at http:\/\/REDACTED@/, () => captureGeneric({ out, url: UNREACHABLE, ...once })],
    ["record, unreachable", /ERR_UNSAFE_PORT at http:\/\/REDACTED@/, () => captureRecord({ out, url: UNREACHABLE, headless: true })],
    ["webapp, unreachable", /ERR_UNSAFE_PORT at http:\/\/REDACTED@/, () => captureWebapp({ out, url: UNREACHABLE, ...once })],
  ])("%s", async (_name, message, capture) => {
    const error = await capture().then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toMatch(message);
    // Everything a caller could print, with the stack trace and the call log.
    expect(inspect(error)).not.toContain("s3cr3t");
  });
});

describe("the command line", () => {
  const { argv, exitCode } = process;
  afterEach(() => {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each([
    ["an invalid URL", ["generic", "--url", INVALID]],
    ["an unreachable page", ["generic", "--url", UNREACHABLE]],
    // This message comes from Node and quotes the argument as it is.
    ["an option that does not exist", [`--${UNREACHABLE}`]],
  ])("prints no credentials for %s", async (_name, args) => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = [argv[0]!, fileURLToPath(new URL("../cli.ts", import.meta.url)), ...args, "--out", out];
    await import("../cli.js");
    await expect.poll(() => stderr.mock.calls.length, { timeout: 15_000 }).toBe(1);
    expect(String(stderr.mock.calls[0])).toContain("REDACTED");
    expect(String(stderr.mock.calls[0])).not.toContain("s3cr3t");
    expect(process.exitCode).toBe(1);
  });
});
