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

### Mobile: [`agent-device-loop.sh`](./agent-device-loop.sh)

Takes a screenshot, finds a role, presses its center and prints the time for each part. It exits with code 3, without pressing, when the lens is unsure.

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

Pairs Playwright MCP with `uilens` MCP. Copy it to your client's config, for example `.mcp.json` in the repo root. The paths are relative, so use absolute ones if your client starts servers elsewhere.

1. `browser_take_screenshot` saves a PNG. Keep the default `css` scale so image pixels match click coordinates.
2. `observe_screen` with `imagePath` returns compact text. Boxes are off by default to save tokens.
3. `browser_mouse_click_xy` clicks a returned center. It needs `--caps=vision`, which the config sets.
4. If the result says `needs_fallback: true`, the agent should look at the image itself.
