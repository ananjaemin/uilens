#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { validateRoles } from "./dataset.js";
import type { AndroidCaptureOptions, CaptureSummary, IosCaptureOptions, RecordCaptureOptions, RoutesCaptureOptions, Viewport } from "./types.js";
import { redactUrl } from "./url.js";

type CliOptions = AndroidCaptureOptions & IosCaptureOptions & RoutesCaptureOptions & RecordCaptureOptions;

const COMMANDS: Record<string, { run: (options: CliOptions) => Promise<CaptureSummary>; count: number }> = {
  webapp: { run: async (options) => (await import("./capture-webapp.js")).captureWebapp(options), count: 600 },
  canvas: { run: async (options) => (await import("./capture-canvas.js")).captureCanvas(options), count: 600 },
  studio: { run: async (options) => (await import("./capture-studio.js")).captureStudio(options), count: 900 },
  generic: { run: async (options) => (await import("./capture-generic.js")).captureGeneric(options), count: 24 },
  routes: { run: async (options) => (await import("./capture-routes.js")).captureRoutes(options), count: 120 },
  record: { run: async (options) => (await import("./capture-record.js")).captureRecord(options), count: 60 },
  android: { run: async (options) => (await import("./capture-android.js")).captureAndroid(options), count: 160 },
  ios: { run: async (options) => (await import("./capture-ios.js")).captureIos(options), count: 160 },
};

const USAGE = `Usage: uilens-capture <webapp|canvas|studio|generic|routes|record|android|ios> [options]

  webapp    Capture the PulseBoard demo (default 600 frames)
  canvas    Capture the NodeTrail canvas demo (default 600 frames)
  studio    Capture the OpticFlow canvas studio, steps 0 to 8 (default 900 frames)
  generic   Label any public page from its HTML and ARIA roles (default 24 frames)
  routes    Label many routes of your web app, or every story of a Storybook, at three
            sizes in light and dark (default 120 frames)
  record    Open your web app in a browser window and label it while you click around
            (default 60 frames)
  android   Label an Android app over adb, in light and dark theme (default 160 frames)
  ios       Label an iOS app in a booted simulator, in light and dark theme (default 160 frames)

Options
  --out <dir>          Dataset directory (default data/<command>)
  --count <n>          Frames to capture
  --url <url>          Page to capture. Required for generic and record; the base of
                       the paths for routes; for webapp, canvas and studio, use a
                       running demo server instead of starting one
  --seed-start <n>     First seed (default 0). Seeds ending in 8 are val, in 9 test
  --overwrite          Replace an existing dataset in --out once the new one is complete

Generic, routes and record options
  --roles <a,b,c>      Every role the dataset may contain (default: the 12 web roles).
                       Any other role on a page stops the capture. Use the same list for
                       the trainer
  --merge-canvas-hook  On pages that define window.__UILENS_CANVAS_GT__(), keep the
                       labels from the HTML as well as those from the hook

Routes options
  --routes <a,b,c>     Paths below --url, or full URLs, separated by commas
  --routes-file <path> The same, one per line. Blank lines and # comments are skipped
  --storybook <url>    Capture every story in this Storybook, one of each component first.
                       All stories of a component share a split
  --storage-state <path>  Sign in with cookies and local storage that Playwright saved with
                       context.storageState({ path })

Record options
  --viewport <WxH>     Page size (default 1280x720)
                       Alt+Shift+S or Ctrl+Shift+S captures at once, for a hover or a
                       toast. Close the window or press Ctrl+C to finish early

Android options
  --serial <id>        Device from \`adb devices\`. Without it the first running emulator
                       is used; a physical device is only used when named here
  --package <pkg>      App to capture (default com.android.settings)

iOS options
  --udid <id>          Simulator from \`xcrun simctl list devices booted\`. Without it the
                       first booted iOS simulator is used; physical devices never are
  --bundle <id>        App to capture (default com.apple.Preferences)
                       Set UILENS_AGENT_DEVICE to use a specific agent-device binary

Android and iOS options
  --no-explore         Only capture and scroll the current screen, without opening others.
                       By default (--explore) it opens rows that look safe and goes back

  -h, --help           Show this help`;

function integer(name: string, value: string, min: number): number {
  if (!/^\d+$/.test(value) || Number(value) < min) throw new Error(`--${name} must be a whole number of at least ${min}`);
  return Number(value);
}

function viewportSize(value: string): Viewport {
  const [, width, height] = /^(\d{3,4})x(\d{3,4})$/.exec(value) ?? [];
  if (!Number(width) || !Number(height)) throw new Error("--viewport must look like 1280x720");
  return { width: Number(width), height: Number(height) };
}

const list = (value?: string) => value?.split(",").map((item) => item.trim()).filter(Boolean);

const counts = (record: Record<string, number>) =>
  Object.entries(record).map(([name, count]) => `${name} ${count}`).join(", ");

/** Check the command line. Null means that help was asked for. */
export function parseCli(args: string[]): { name: string; options: CliOptions & { count: number } } | null {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: { type: "string" },
      count: { type: "string" },
      url: { type: "string" },
      "seed-start": { type: "string" },
      overwrite: { type: "boolean", default: false },
      roles: { type: "string" },
      "merge-canvas-hook": { type: "boolean", default: false },
      routes: { type: "string" },
      "routes-file": { type: "string" },
      storybook: { type: "string" },
      "storage-state": { type: "string" },
      viewport: { type: "string" },
      serial: { type: "string" },
      package: { type: "string" },
      udid: { type: "string" },
      bundle: { type: "string" },
      explore: { type: "boolean", default: false },
      "no-explore": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return null;

  const [name = "", ...extra] = positionals;
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command || extra.length) throw new Error(`Expected one command: webapp, canvas, studio, generic, routes, record, android or ios\n\n${USAGE}`);

  const native = name === "android" || name === "ios";
  if (native && values.url) throw new Error(`--url does not apply to ${name}. Use ${name === "ios" ? "--bundle" : "--package"}`);
  if (!native && (values.explore || values["no-explore"])) throw new Error("--explore and --no-explore only apply to android and ios");
  if (values.explore && values["no-explore"]) throw new Error("Use either --explore or --no-explore");
  if (name !== "android" && (values.serial || values.package)) throw new Error("--serial and --package only apply to android");
  if (name !== "ios" && (values.udid || values.bundle)) throw new Error("--udid and --bundle only apply to ios");

  // Not `list`: the trainer refuses empty entries too, so a typo has to show up here already.
  const roles = values.roles?.split(",").map((role) => role.trim());
  if (!["generic", "routes", "record"].includes(name) && (roles || values["merge-canvas-hook"])) throw new Error("--roles and --merge-canvas-hook only apply to generic, routes and record");
  if (roles?.some((role) => !role)) throw new Error("--roles must be a comma-separated list of non-empty roles, such as button,link");
  if (roles) validateRoles(roles);

  const routes = list(values.routes);
  const listed = values.routes !== undefined || values["routes-file"] !== undefined;
  if (name !== "routes" && (listed || values.storybook !== undefined)) throw new Error("--routes, --routes-file and --storybook only apply to routes");
  if (name === "routes") {
    if (!listed && values.url) throw new Error("--url needs --routes or --routes-file to say which pages to capture");
    if (!listed && !values.storybook) throw new Error("routes needs --routes, --routes-file or --storybook");
    if (routes && !routes.length) throw new Error("--routes must list at least one path, such as /,/settings");
  }
  if (name !== "routes" && values["storage-state"] !== undefined) throw new Error("--storage-state only applies to routes");
  if (name === "record" && !values.url) throw new Error("record needs --url");
  if (name !== "record" && values.viewport !== undefined) throw new Error("--viewport only applies to record");
  if ((name === "routes" || name === "record") && values["seed-start"] !== undefined) throw new Error(`--seed-start does not apply to ${name}`);

  return {
    name,
    options: {
      out: values.out ?? `data/${name}`,
      count: values.count ? integer("count", values.count, 1) : command.count,
      seedStart: integer("seed-start", values["seed-start"] ?? "0", 0),
      url: values.url,
      overwrite: values.overwrite,
      roles,
      mergeCanvasHook: values["merge-canvas-hook"],
      routes,
      routesFile: values["routes-file"],
      storybook: values.storybook,
      storageState: values["storage-state"],
      viewport: values.viewport === undefined ? undefined : viewportSize(values.viewport),
      serial: values.serial,
      package: values.package,
      udid: values.udid,
      bundle: values.bundle,
      explore: !values["no-explore"],
      log: name === "record" ? console.log : console.error,
    },
  };
}

/** Null when the dataset has frames to validate and to test with. */
export function splitWarning(name: string, { splits }: Pick<CaptureSummary, "splits">): string | null {
  const missing = (["val", "test"] as const).filter((split) => splits[split] === 0);
  if (!missing.length) return null;
  const advice = name === "generic"
    ? "Raise --count if the page has more to show, or capture several pages with routes. For a single-page app, use record or createPlaywrightCollector"
    : name === "routes"
      ? "Add more --routes or stories of other components, as all frames of one share a split. For screens behind clicks, use record or createPlaywrightCollector"
      : name === "record"
        ? "Visit more screens, as all frames of one share a split"
        : "Raise --count, or capture more screens";
  return `Warning: no frames in ${missing.join(" or ")}, so a model trained on this cannot be ${missing.includes("val") ? "validated" : "tested"} properly. ${advice}`;
}

async function main(): Promise<void> {
  const parsed = parseCli(process.argv.slice(2));
  if (!parsed) return console.log(USAGE);
  const { name, options } = parsed;
  const summary = await COMMANDS[name]!.run(options);

  console.log(`Wrote ${summary.frames} frames to ${summary.out}`);
  // A recording is as long as the person wants it to be.
  if (name !== "record" && summary.frames < options.count) {
    console.log(`Skipped ${options.count - summary.frames} of ${options.count} requested: no more distinct frames`);
  }
  console.log(`Splits: ${counts(summary.splits)}`);
  console.log(`Roles: ${counts(summary.roles)}`);
  console.log(`Element states: ${counts(summary.elementStates)}`);
  console.log(`Screen states: ${counts(summary.screenStates)}`);
  const warning = splitWarning(name, summary);
  if (warning) console.error(warning);
}

// Package managers start the bin through a link. Tests import this file without running it.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // The last line of defence: an error from anywhere may quote the URL it was given.
    console.error(redactUrl(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
