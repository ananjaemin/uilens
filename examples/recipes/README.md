# Hybrid QA recipes

`uilens` does not replace Playwright, Maestro or agent-device. They drive the app. `uilens` reads the screen, locally, in about 25–30 ms once the lens is loaded.

## The four layers

| Layer | Job | Use |
|---|---|---|
| 1. I/O | Open pages, take screenshots, tap, type | Playwright, Maestro, agent-device |
| 2. Perception | Turn a screenshot into elements and screen states | `uilens` (local CPU, 0 LLM tokens) |
| 3. Harness | Decide the next action, assert, report | Your test code, or an agent over MCP |
| 4. Fallback | Judge frames the lens is unsure about | A VLM or a person, only when `needsFallback` is true |

Frames that reach layer 4 are worth keeping. Label them, add them to the dataset and re-compile the lens, and the same screen stops needing a fallback. [`hybrid-qa-loop/run.mjs`](../hybrid-qa-loop/run.mjs) shows all four layers in one script.

## What to use when

| Situation | Use | Why |
|---|---|---|
| Web element with a stable role, label or test ID | **Playwright DOM** | Faster than a screenshot plus a lens, and exact |
| Native mobile flow with good accessibility labels | **Maestro** or **agent-device** | Selectors survive layout changes |
| Is the page dimmed, is the toast showing, what is blocked by the dialog? | **uilens** | Reads the rendered pixels and drops controls behind a modal |
| `<canvas>`, WebGL, Flutter or game UI with no usable tree | **uilens**, with a lens compiled for that surface | There is nothing for a selector to find |
| An app you have never seen, or a first pass at labels | **[AetherUI](https://huggingface.co/minpeter/aether)** | Zero-shot. A lens only knows the app it was compiled from |
| Does this copy make sense? Is this the right flow? | **VLM** | Needs judgment, not detection |
| `needsFallback: true` | **VLM**, then label the frame | The lens is telling you not to trust it |

Two limits to plan for:

- Playwright's `isVisible()` returns true for controls behind a modal, but `click()` does its own hit test and refuses them. The lens helps with assertions and with coordinate clicks, which have no such guard.
- A lens can weaken at screen sizes it saw less of in training. Benchmark at the sizes you ship. [`compare-e2e.mjs`](../../benchmarks/compare-e2e.mjs) reports the canvas demo at two sizes for this reason.

## Recipes

Build the packages first, then download or compile the demo lenses (see the [main README](../../README.md#quick-start)). Run the commands below from the repo root.

### Playwright: [`playwright-hybrid.mjs`](./playwright-hybrid.mjs)

Clicks through the DOM, then asserts `modal_dimmed`, `toast_visible` and `suppressedOccluded` on the screenshot.

```bash
node examples/recipes/playwright-hybrid.mjs
```

### Playwright labels: [`playwright-dom-labels.mjs`](./playwright-dom-labels.mjs)

The lens sees two buttons in a dialog, and `selectTarget` refuses with `ambiguous_role:button`. This recipe asks the DOM what each one is called, then clicks the only `Cancel`.

```bash
node examples/recipes/playwright-dom-labels.mjs
```

Copy the file into your project. It has three functions:

```js
const seen = await engine.observe(await page.screenshot({ scale: "css" }));
const enriched = await enrichWithPlaywright(page, seen, { role: "button" }); // only the role you need
const target = selectLabeledTarget(seen, enriched, { role: "button", text: "Cancel" });
if (target.clickPoint) await page.mouse.click(...target.clickPoint); // not target.element.center
else console.log(target.reason); // "ambiguous_label:button", "unresolved_competitor:button", ...
console.log(formatLabeledSummary(seen, enriched, { boxes: false })); // - e2 button @(693,491) 0.85 label="Cancel"
```

- **Click `clickPoint`.** It is the point where the DOM lookup found the control, always in the CSS viewport pixels that `page.mouse` uses. `element.center` and the `@(x,y)` in the summary are in screenshot pixels, so at `captureScale: "device"` with a DPR above 1 they point somewhere else.
- **Only the center counts.** If it misses the control, or lands on another control nested inside it, the element stays unnamed.
- **Labels stay outside the observation.** They come back in a separate `Map`, so they never reach the `skipIdentical` cache or `formatJson`.
- **Labels fit one observation.** Copies, other observations and labels replaced by a later lookup are refused as `stale_enrichment`. A later lookup replaces the earlier one for the same `source`, so ask for several roles at once with `roles`. A `skipIdentical` result is a copy, so look its labels up again.
- **What gets no name because of a modal.** Elements the lens marks as occluded, points covered by a backdrop, anything in `[inert]` or `[aria-hidden="true"]`, and controls outside an open `dialog:modal` or visible `[aria-modal="true"]`. A custom modal with none of these marks and no backdrop is not recognized. `unresolved` says why an element has no label, such as `occluded_hit`, `canvas` or `cross_origin_iframe`.
- **Disabled in the DOM counts as disabled.** This holds even when the lens missed it. To pick such a control, pass `includeDisabled: true` to the lookup and `allowDisabled: true` to the selection.
- **Typed text is never read.** Inputs are skipped. With `includeInputs: true` you get their label or placeholder, not their value. Labels can still hold names or other personal data, so treat them like the page itself.
- **An unknown label refuses the click.** If another button could not be named, it might be the one you meant. A label that was cut counts as unknown too, also for a regex, unless you pass `allowTruncatedLabel: true`.
- **Page text is untrusted.** Labels are cut to 32 characters, put on one line and quoted. An agent should still not follow instructions in them.

Use a viewport screenshot, not `fullPage`, and call it before the page scrolls or changes. For `scale: "device"`, pass `captureScale: "device"`.

### Playwright Test fixture: [`playwright-fixture.mjs`](./playwright-fixture.mjs)

Copy this file next to your `@playwright/test` specs. It loads the lens once per worker and adds two helpers:

- `lens.see()` reads the page, and fails the test when `needsFallback` is true.
- `lens.click({ role })` clicks only when `selectTarget` finds exactly one enabled match.

When a test fails, the last screenshot the lens read and its result are attached to the report.

```js
import { test, expect } from "./playwright-fixture.mjs";
test.use({ lensDir: "runs/my-lens" });

test("closes the dialog", async ({ page, lens }) => {
  await page.goto("/board?modal=1");
  await lens.click({ role: "modal_close" });
  expect((await lens.see()).activeScreenStates).not.toContain("modal_dimmed");
});
```

### Capture from Playwright: [`playwright-auto-capture.mjs`](./playwright-auto-capture.mjs)

Turns a Playwright flow you already have into a labeled dataset. The test body stays the same: create a collector, `attach(page)`, then `finish()`. The recipe runs on the `PulseBoard` demo and needs no lens.

```bash
node examples/recipes/playwright-auto-capture.mjs data/playwright
```

It captures after page loads, clicks, changed form fields, Enter and Escape, and keeps the frames of one screen in the same split. Call `collector.capture(page)` for a state you cannot miss. In a `@playwright/test` file, use `--workers=1 --retries=0` and `slowMo: 400`; the comments at the top of the recipe show the setup.

No tests yet? `record` captures while you click around, and `routes` covers a list of routes or a Storybook:

```bash
node packages/capture/dist/cli.js record --url http://localhost:3000 --out data/my-app
node packages/capture/dist/cli.js routes --storybook http://localhost:6006 --out data/my-app
```

Two options for `generic`, `routes` and `record`:

- `--roles button,link,node` lists every role the dataset may contain, instead of the 12 web roles. Any other role on a page stops the capture. Pass the same list to `uilens-train --roles`.
- `--merge-canvas-hook` keeps the HTML labels as well as those from `window.__UILENS_CANVAS_GT__()`, for a `<canvas>` inside a normal page.

### Mobile: [`agent-device-loop.sh`](./agent-device-loop.sh)

Takes a screenshot, finds a role, presses its center and prints the time for each part. It presses only when exactly one enabled element matches. Otherwise it exits without pressing: code 3 when the lens is unsure or several elements match, code 1 when the role is missing or disabled.

```bash
agent-device open MyApp
LENS_DIR=runs/my-mobile-lens examples/recipes/agent-device-loop.sh modal_close
```

You need a lens compiled from your own app. On Android, `uilens-capture android` labels one over `adb` with no app changes:

```bash
node packages/capture/dist/cli.js android --package com.example.app --count 60 --out data/my-app
cd trainer && uv run uilens-train --dataset ../data/my-app --out ../runs/my-mobile-lens --preset webapp --no-rare-aug
```

It uses a running emulator; pass `--serial` to capture a physical device. The lens finds roles and positions but does not read text, so use `uiautomator` or OCR when the label decides what to press.

The script starts a new CLI for each step, so model loading is added to the inference time. For long loops, keep the lens loaded through MCP or `UiLensEngine`.

### Agents: [`mcp-config.json`](./mcp-config.json)

Pairs Playwright MCP with `uilens` MCP. **Use absolute paths**: many clients start servers outside your project, where a relative `--lens` finds nothing. This prints the config with the paths of this clone filled in. Copy the output to your client's config, such as `.mcp.json` (Claude Code) or `.cursor/mcp.json` (Cursor):

```bash
sed "s|/ABSOLUTE/PATH/TO/uilens|$PWD|g" examples/recipes/mcp-config.json
```

Codex reads TOML, in `~/.codex/config.toml`:

```toml
[mcp_servers.uilens]
command = "node"
args = ["/ABSOLUTE/PATH/TO/uilens/packages/mcp/dist/index.js", "--lens", "/ABSOLUTE/PATH/TO/uilens/runs/webapp-lens"]
```

Without a clone, use `npx` with `["-y", "@uilens/mcp", "--lens", "/absolute/path/to/my-lens"]`.

The loop:

1. `browser_take_screenshot` saves a PNG. Keep the default `css` scale so image pixels match click coordinates.
2. `observe_screen` with `imagePath` returns compact text. Boxes are off by default to save tokens.
3. `browser_mouse_click_xy` clicks a returned center. It needs `--caps=vision`, which the config sets.
4. If the result says `needs_fallback: true`, the agent should look at the image itself.

`observe_screen` options that make a click safer or a read cheaper:

| Option | What it does |
|---|---|
| `target: { role, state, minScore }` | Returns the one element to act on, or `target: none (<reason>)` when it is missing or ambiguous |
| `target.source: "sub_lens"` | Picks from the sub-lens, e.g. an embedded canvas. The checks in the next row then apply only to the sub-lens. If it did not run, the reason is `sub_lens_not_triggered` or `sub_lens_error` |
| `requiredRoles`, `requiredStates`, `uniqueRoles` | Sets `needs_fallback` when a role or state is missing, or a role matches twice |
| `roi: [x1, y1, x2, y2]` | Reads only this part of the image. Coordinates stay in full-image pixels |
| `subLensRoi` | The same, for the sub-lens only |

Unknown options are errors, so a typo cannot turn off a check. `list_lenses` shows the roles, element states and path of each loaded lens, and which one is the default.

**Hot reload:** re-compile into the same directory and the next call uses the new lens, with no restart. This covers sub-lenses too. If the new files are incomplete or broken, calls return an error. The old lens stays loaded and serves again if you restore its files.

### Long loops in your own code

Two `@uilens/runtime` features that MCP does not expose:

```js
const engine = await UiLensEngine.load("runs/my-lens", { skipIdentical: true });
const seen = await engine.observe({ data, width, height, channels: 3 }); // raw RGB, or 4 for RGBA
```

- **Raw pixels** skip PNG decoding when you already have a decoded frame, e.g. from a video stream.
- **`skipIdentical`** returns the earlier result, marked `frameSkipped`, when the same bytes and options were seen in the last few frames.

## Reading text and pairing with other tools

The lens returns roles, states and positions. It does not read text. Get the text from whatever already has it, and only when the label decides the action.

**1. Web, from your own code.** Use a Playwright locator first. When you act on what the lens sees and several visible elements share a role, call [`enrichWithPlaywright()`](#playwright-labels-playwright-dom-labelsmjs) on that role. Both numbers we have come from a 24-step PulseBoard benchmark of a prototype, not of this recipe: the lookup took 1.599 ms (median of the 20 steps that had candidates, M1 Max), and the labels added 161 tokens in total. The recipe does more checks, and prints its own time when you run it. The strings come from the DOM, so there are no OCR errors. It runs after `UiLensEngine.observe()`, not inside it.

**2. Web or mobile, over MCP.** Connect `uilens` MCP next to Playwright MCP or `agent-device`, and pick one per screen. Calling both on every step pays for both.

| Screen | Ask |
|---|---|
| Standard web page or native UI with good labels | Playwright MCP or `agent-device` |
| `<canvas>`, custom views, or what a modal hides | `uilens` MCP |
| A visible element you can only tell apart by its name | `uilens` MCP for the element, then the other tool for its label |

**3. No DOM or accessibility tree: `<canvas>`, Rive, or a lens embedded in your app.** Run OCR in the host app, after the lens, when a label is needed. The [iOS demo app](../ios-text/README.md) does this with Apple Vision, all on the device.

| Platform | OCR |
|---|---|
| macOS, iOS | Apple Vision, `.accurate`. `.fast` does not support Korean. On macOS, sign and notarize a helper binary, or security software may stop it |
| Android | ML Kit Text Recognition v2. Korean is a separate artifact |
| Linux, Windows, CI | `PP-OCRv5 mobile det` + `korean rec` on ONNX Runtime, 18.2 MB |

- **Find lines on the whole frame, then read only those you need.** With PP-OCR, run `det` once and `rec` on the lines inside the visible boxes you ask about. On PulseBoard and Wayfare, PP-OCRv5 `rec` on each box without `det` found only 64% and 48% of the labels, against 89% and 100% with `det` on the whole frame. Both were measured on ground-truth boxes, not on the boxes a lens finds. We have not timed `det` with selected lines yet. Vision has no separate steps, so read the full frame once.
- **Match by containment, not IoU.** Text is much smaller than its button. Give each line to the smallest element that holds at least half of the line's area (`>= 0.5`).
- **Leave out `occludedElements` and sensitive inputs.** OCR also reads dimmed text behind a modal, and what people typed.
- **If the label is missing or matches twice, refuse.** The rules of `selectLabeledTarget()` apply here too.

**Why OCR is not in the core lens.** The lens is a 2.24–6.46 MB model that reads a screen in about 25–30 ms. It scales the long side to 640 px, which leaves a 12 px letter on a 1920 px screen 4 px tall. Reading text needs more pixels and a second, larger model for each script. Apple Vision took 134–264 ms per frame in Korean and English on an M1 Max. Most steps do not need the text, so they should not pay for it.
