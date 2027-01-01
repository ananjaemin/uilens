import { describe, expect, it, vi } from "vitest";
import { parseCli, splitWarning } from "../cli.js";

// Parsing must work even when none of the capture backends can load.
vi.mock("playwright", () => { throw new Error("loaded Playwright during parsing"); });
vi.mock("../capture-android.js", () => { throw new Error("loaded Android during parsing"); });
vi.mock("../capture-ios.js", () => { throw new Error("loaded iOS during parsing"); });

const parse = (line: string) => parseCli(line.split(" "));

describe("parseCli", () => {
  it.each(["webapp", "canvas", "studio", "generic", "routes", "record", "android", "ios", "invalid"])(
    "shows help for %s before validating or loading the command",
    (name) => expect(parse(name + " --help")).toBeNull(),
  );

  it("reads the routes options", () => {
    expect(parse("routes --url http://localhost:3000 --routes /,/settings,,/billing --out data/app --count 30 --overwrite")).toMatchObject({
      name: "routes",
      options: { url: "http://localhost:3000", routes: ["/", "/settings", "/billing"], out: "data/app", count: 30, overwrite: true },
    });
    expect(parse("routes --url http://localhost --routes / --storage-state auth.json")).toMatchObject({ options: { storageState: "auth.json" } });
    expect(parse("routes --routes-file routes.txt --storybook http://localhost:6006")).toMatchObject({
      options: { routesFile: "routes.txt", storybook: "http://localhost:6006", out: "data/routes", count: 120, overwrite: false },
    });
  });

  it("reads the record options", () => {
    expect(parse("record --url http://localhost:3000 --viewport 390x844")).toMatchObject({
      name: "record", options: { url: "http://localhost:3000", viewport: { width: 390, height: 844 }, out: "data/record", count: 60 },
    });
    expect(parse("record --url http://localhost:3000")!.options.viewport).toBeUndefined();
  });

  it("reads custom roles and the canvas merge", () => {
    for (const command of ["generic", "routes --routes /", "record"]) {
      expect(parse(`${command} --url http://localhost --roles button,port --merge-canvas-hook`)).toMatchObject({ options: { roles: ["button", "port"], mergeCanvasHook: true } });
    }
    expect(parse("generic --url http://localhost")!.options).toMatchObject({ roles: undefined, mergeCanvasHook: false });
  });

  it("keeps the defaults of the other commands", () => {
    expect(parse("generic --url http://localhost")).toMatchObject({ options: { count: 24, seedStart: 0, explore: true } });
    expect(parse("webapp --seed-start 10")).toMatchObject({ options: { count: 600, seedStart: 10 } });
    expect(parse("--help")).toBeNull();
  });

  it.each([
    ["routes", /routes needs --routes, --routes-file or --storybook/],
    ["routes --url http://localhost", /--url needs --routes or --routes-file/],
    ["routes --url http://localhost --routes ,", /at least one path/],
    ["routes --storybook http://localhost --seed-start 1", /--seed-start does not apply to routes/],
    ["routes --routes / --count 0", /--count must be a whole number/],
    ["routes --routes / --viewport 1280x720", /--viewport only applies to record/],
    ["record", /record needs --url/],
    ["record --url http://localhost --viewport 000x600", /--viewport must look like 1280x720/],
    ["record --url http://localhost --viewport big", /--viewport must look like 1280x720/],
    ["record --url http://localhost --routes /", /only apply to routes/],
    ["generic --storybook http://localhost", /only apply to routes/],
    ["record --url http://localhost --explore", /only apply to android and ios/],
    ["webapp --roles button", /only apply to generic, routes and record/],
    ["ios --merge-canvas-hook", /only apply to generic, routes and record/],
    // The trainer refuses the same lists.
    ["generic --url http://localhost --roles ,", /list of non-empty roles/],
    ["generic --url http://localhost --roles button,,port", /list of non-empty roles/],
    ["generic --url http://localhost --roles button,port,button", /roles must be unique, but "button"/],
    ["record --url http://localhost --storage-state auth.json", /--storage-state only applies to routes/],
    ["nothing", /Expected one command: .*routes, record/],
  ])("rejects %s", (line, message) => expect(() => parse(line)).toThrow(message));
});

describe("splitWarning", () => {
  const warn = (name: string, train: number, val: number, test: number) => splitWarning(name, { splits: { train, val, test } });

  it("says nothing when every split has frames", () => expect(warn("generic", 8, 1, 1)).toBeNull());

  it.each([
    ["generic", 3, 0, 0, /^Warning: no frames in val or test, .*validated.*several pages with routes.*record or createPlaywrightCollector/],
    ["generic", 9, 1, 0, /^Warning: no frames in test, .*tested/],
    ["routes", 2, 1, 0, /^Warning: no frames in test, .*more --routes or stories of other components/],
    ["record", 2, 0, 0, /Visit more screens/],
    ["webapp", 2, 0, 0, /Raise --count/],
  ])("explains what %s can do about %i/%i/%i", (name, train, val, test, message) => expect(warn(name, train, val, test)).toMatch(message));
});
