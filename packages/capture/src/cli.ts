#!/usr/bin/env node
import { parseArgs } from "node:util";
import { captureAndroid } from "./capture-android.js";
import { captureCanvas } from "./capture-canvas.js";
import { captureGeneric } from "./capture-generic.js";
import { captureIos } from "./capture-ios.js";
import { captureStudio } from "./capture-studio.js";
import { captureWebapp } from "./capture-webapp.js";
import type { AndroidCaptureOptions, CaptureSummary, IosCaptureOptions } from "./types.js";

const COMMANDS: Record<string, { run: (options: AndroidCaptureOptions & IosCaptureOptions) => Promise<CaptureSummary>; count: number }> = {
  webapp: { run: captureWebapp, count: 600 },
  canvas: { run: captureCanvas, count: 600 },
  studio: { run: captureStudio, count: 900 },
  generic: { run: captureGeneric, count: 24 },
  android: { run: captureAndroid, count: 160 },
  ios: { run: captureIos, count: 160 },
};

const USAGE = `Usage: uilens-capture <webapp|canvas|studio|generic|android|ios> [options]

  webapp    Capture the PulseBoard demo (default 600 frames)
  canvas    Capture the NodeTrail canvas demo (default 600 frames)
  studio    Capture the OpticFlow canvas studio, steps 0 to 8 (default 900 frames)
  generic   Label any public page from its HTML and ARIA roles (default 24 frames)
  android   Label an Android app over adb, in light and dark theme (default 160 frames)
  ios       Label an iOS app in a booted simulator, in light and dark theme (default 160 frames)

Options
  --out <dir>          Dataset directory (default data/<command>)
  --count <n>          Frames to capture
  --url <url>          Page to capture. Required for generic; for webapp, canvas and
                       studio, use a running demo server instead of starting one
  --seed-start <n>     First seed (default 0). Seeds ending in 8 are val, in 9 test
  --overwrite          Replace an existing dataset in --out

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

const counts = (record: Record<string, number>) =>
  Object.entries(record).map(([name, count]) => `${name} ${count}`).join(", ");

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      count: { type: "string" },
      url: { type: "string" },
      "seed-start": { type: "string", default: "0" },
      overwrite: { type: "boolean", default: false },
      serial: { type: "string" },
      package: { type: "string" },
      udid: { type: "string" },
      bundle: { type: "string" },
      explore: { type: "boolean", default: false },
      "no-explore": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return console.log(USAGE);

  const [name = "", ...extra] = positionals;
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command || extra.length) throw new Error(`Expected one command: webapp, canvas, studio, generic, android or ios\n\n${USAGE}`);

  const native = name === "android" || name === "ios";
  if (native && values.url) throw new Error(`--url does not apply to ${name}. Use ${name === "ios" ? "--bundle" : "--package"}`);
  if (!native && (values.explore || values["no-explore"])) throw new Error("--explore and --no-explore only apply to android and ios");
  if (values.explore && values["no-explore"]) throw new Error("Use either --explore or --no-explore");
  if (name !== "android" && (values.serial || values.package)) throw new Error("--serial and --package only apply to android");
  if (name !== "ios" && (values.udid || values.bundle)) throw new Error("--udid and --bundle only apply to ios");

  const requested = values.count ? integer("count", values.count, 1) : command.count;
  const summary = await command.run({
    out: values.out ?? `data/${name}`,
    count: requested,
    seedStart: integer("seed-start", values["seed-start"], 0),
    url: values.url,
    overwrite: values.overwrite,
    serial: values.serial,
    package: values.package,
    udid: values.udid,
    bundle: values.bundle,
    explore: !values["no-explore"],
    log: console.error,
  });

  console.log(`Wrote ${summary.frames} frames to ${summary.out}`);
  if (summary.frames < requested) console.log(`Skipped ${requested - summary.frames} of ${requested} requested: no more distinct frames`);
  console.log(`Splits: ${counts(summary.splits)}`);
  console.log(`Roles: ${counts(summary.roles)}`);
  console.log(`Element states: ${counts(summary.elementStates)}`);
  console.log(`Screen states: ${counts(summary.screenStates)}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
