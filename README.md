<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme-hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme-hero-light.png">
  <img alt="uilens: compile your app's UI into a 6.46 MB CPU-only ONNX lens. Web, canvas, iOS & Android." src="./docs/assets/readme-hero-dark.png" width="100%">
</picture>

<a href="./LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache--2.0-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#architecture"><img alt="Model: 6.46 MB ONNX" src="https://img.shields.io/badge/Model-6.46%20MB%20ONNX-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#live-benchmarks"><img alt="Runtime: CPU-only" src="https://img.shields.io/badge/Runtime-CPU--only-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#zero-hand-labeling"><img alt="Surfaces: Web, Canvas, iOS, Android" src="https://img.shields.io/badge/Surfaces-Web%20%C2%B7%20Canvas%20%C2%B7%20iOS%20%C2%B7%20Android-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#quickstart"><img alt="Protocol: MCP Ready" src="https://img.shields.io/badge/Protocol-MCP%20Ready-F59E0B?style=flat-square&labelColor=18181B"></a>

[Demo Video](#demo-video) · [Quickstart](#quickstart) · [Benchmarks](#live-benchmarks) · [Zero-Hand-Labeling](#zero-hand-labeling) · [Mobile](#mobile) · [Architecture](#architecture) · [Full Benchmarks](./docs/BENCHMARKS.md) · [한국어](./README.ko.md)

</div>

**Stop paying a 100B+ VLM, or dumping 2,000-token accessibility trees, just to check your own app.**

`uilens` is a local eye for production apps with many screens and repetitive dev and QA flows. It compiles one app, yours, into a small model that reads roles, states, modals and toasts from a screenshot. It works on web, iOS and Android, and plugs into the agents and test runners you already use over MCP or an SDK.

<a id="demo-video"></a>

https://github.com/user-attachments/assets/3444c5e4-c1e8-4a12-bd1f-880c0de914cf

<sub>One extreme example — a DOM-less `<canvas>` screen with zero visual hints (`Wayfare Clean`, seed `50001`): `claude-opus-5-6` (`12.10 s`) vs `uilens` (`0.67 s`, `6.46 MB` CPU ONNX), both at 1×, followed by a labeled `0.25×` replay of `uilens` (sound on). [Numbers, caveats & `19/45` completion rate →](#wayfare-clean)</sub>

**Why compile your own app?** You compile once, in `1.8–4.4 min` with no hand-labeling, and reuse the lens on every `edit → verify → fix` pass and every step of an E2E run. The bigger the app and the more flows you run, the more that pays off. Each web check then takes `~25 ms` on CPU with `0` VLM tokens, and its MCP text is `2.57×–12.74×` smaller than Playwright MCP's. It reads what is actually visible: open modals, toasts and disabled controls, without the controls hidden behind a modal that an ARIA dump leaks.

**No DOM or accessibility tree?** On `<canvas>`, Rive, WebGL, maps and custom views, standard tools can see `0` controls. A `6.46 MB` lens still works there, because it only needs pixels.

| Layer | Stack | Handles | Typical cost |
|---|---|---|---|
| **1. DOM / A11y fast path** | Playwright · Maestro · `agent-device` | Stable selectors and readable labels on web, iOS and Android | `~45 ms` web click · `~200–280 ms` mobile snapshot<br>`0–357` tok |
| **2. `uilens`, the local eye** | `6.46 MB` ONNX on CPU | Missing selectors, modal occlusion, `<canvas>`, custom views | `~25 ms` · `0` VLM tok<br>`0` tok via SDK · `154–625` via MCP |
| **3. Frontier VLM** | Claude · GPT · Gemini | Planning, judgment, `needsFallback: true` exceptions | `~1.7–3.4 s` per step |

<sub>Medians from the benchmarks below: web on Chromium, mobile on Android 16 and iOS 27.3.</sub>

**Composable stacks.** Keep your tools and add the eye where they fall short:

- **Dev loop (Claude Code, Codex or Cursor + MCP):** check UI states, modals, toasts and regressions locally between edits, without filling the context window.
- **Web QA (Playwright + `uilens`):** keep DOM and ARIA for text and standard clicks. Use `uilens` to drop behind-modal controls (`0/141` leaked) and cut modal context `12.74×`.
- **Mobile dev and QA (`agent-device`, Maestro or a lightweight emulator or simulator runner + `uilens`):** read standard iOS and Android screens through the accessibility tree. Hand custom views, overlays and fast frame streams to `uilens`.
- **Non-DOM UI (`<canvas>`, Rive, WebGL, maps, custom views):** train from a small dev-only ground-truth hook, `window.__UILENS_CANVAS_GT__()`, then run on pixels alone. Unsure frames return `needsFallback: true`. Benchmarked below on `<canvas>` and Rive.

> [!TIP]
> **Inspired by [AetherUI (`minpeter/aether`)](https://github.com/minpeter/aether)** ([HuggingFace](https://huggingface.co/minpeter/aether), Apache-2.0). Use **AetherUI** for zero-shot detection on apps you have never seen, across operating systems. Use **`uilens`** to compile the roles, states, modal occlusion and `<canvas>` controls of your own app. Or pair both.

---

<a id="live-benchmarks"></a>

## Benchmarks

Web and canvas runs use Apple Silicon with 4 CPU threads and test seeds the lens never saw.

> [!IMPORTANT]
> **Each lens was trained on other seeds of the app it is tested on. The VLMs see that app for the first time.** That is the trade `uilens` makes, not a flaw in the VLMs. VLM times include the network and a custom API endpoint.

### Multi-flow web apps: modals, occlusion, and context size

Median `o200k_base` tokens on `PulseBoard`, a SaaS demo app. ARIA AI mode is the format Playwright MCP sends to agents. These are per-screen numbers. An agent reads the screen again at almost every step, so the gap adds up over a 20–50-step dev or QA flow.

| What the agent gets | Playwright MCP (ARIA AI mode) | `uilens` | Difference |
|---|---:|---:|---:|
| Modal screens (6) | `1,962` tok | **`154` tok** | **`12.74×` smaller** |
| All unseen screens (40) | `1,604` tok | **`625` tok** | `2.57×` smaller |
| Behind-modal controls leaked | `139/141` | **`0/141`** | hidden controls dropped |
| `<canvas>` nodes found | `0/40` | **`40/40`** | no DOM to read |

The web lens scores `96.30%` control F1 in `24.6 ms` per frame (CPU, Node end to end), with `1/186` behind-modal false positives. **Use both:** keep ARIA and the DOM for text and fast standard clicks. [Accuracy, the 4-layer QA loop, and when plain Playwright wins](./docs/BENCHMARKS.md#pulseboard).

- **[24-step QA session](./docs/BENCHMARKS.md#multiflow-qa):** Playwright's ARIA AI mode adds up to `33,961` tokens and leaks `108/108` behind-modal controls. `uilens` over MCP uses **`15,457`** (`54.5%` less, `2.20×` smaller) and leaks **`0/108`**. Through the SDK it uses `0` tokens and gets target and screen state exactly right on `18/24` steps. After warmup, the 24 MCP reads take `1,260 ms` on CPU or `565 ms` on CoreML, screenshots not included. Plain DOM reads take `113 ms`, so keep selectors where they are enough.
- **[Full redesign, then `--resume`](./docs/BENCHMARKS.md#drift-resume) (`v0.2.0` run):** `PulseBoard v2` has a new palette, top navigation instead of a sidebar, and new cards, modals and toasts. The `v1` lens drops from `0.963` to `0.646` F1. A warm start on 60 `v2` and 24 `v1` frames takes **`51.5 s`** on Apple Silicon MPS and brings `v2` to **`0.880`** (`98.0%` role accuracy, `1.000` screen-state F1). `v1` stays at `0.939`, and the ONNX file is still `6.46 MB`.

<a id="mobile"></a><a id="native-android"></a><a id="standard-native-ui-vs-custom-canvas-ui"></a>

### Native mobile stacks: iOS 27.3 and Android 16

On standard screens the accessibility tree has what you need. Tokens diverge once the app draws its own UI.

| Mobile stack | Latency | LLM tokens | Text labels | `<canvas>` |
|---|---:|---:|:---:|:---:|
| **Standard UI: Android Settings**, 5 live screens, median | | *per screen* | | |
| `Maestro 2.11.0` | `3,134 ms` | `4,766` | ✅ | ❌ |
| `adb uiautomator dump` | `2,030 ms` | `7,249` raw · `205` controls | ✅ | ❌ |
| **`agent-device 0.22.0`** (`snapshot -i`), **best choice here** | `278 ms` | **`234`** | ✅ | ❌ |
| `adb screencap` + `uilens` | `258 ms` | **`186`** | ❌ | ✅ |
| `scrcpy` stream + `uilens` | **`18.4 ms`** | not measured | ❌ | ✅ |
| **Standard UI: iOS 27.3 Settings**, 5 live screens, median | | *per screen* | | |
| **`agent-device 0.22.0`** (`snapshot -i`), **best choice here** | **`199 ms`** | **`357`** | ✅ | ❌ |
| `xcrun simctl` + `uilens` | `500 ms` (`35 ms` ONNX) | **`237`** | ❌ | ✅ |
| **Custom `<canvas>`: `Wayfare`**, 7 taps, seed `50001` | | *per ride* | | |
| `agent-device snapshot -i` alone | stuck | `0/7` controls found | – | ❌ |
| ↳ `agent-device screenshot` + frontier VLM | `12.10 s` Opus · `20.84 s` GPT | `4,913` Opus · `4,023–4,163` GPT | ✅ | ✅ |
| ↳ `agent-device screenshot` + `uilens` MCP text | not measured | **`1,659`** (`237` per step) | ❌ | ✅ |
| **`uilens` local SDK** (`selectTarget`) | **`0.67 s`** | **`0`** | ❌ | ✅ |

**Start with `agent-device` on standard native UI, on both platforms.** A snapshot takes `278 ms` and `234` tokens on Android, `199 ms` and `357` tokens on iOS, and keeps the text labels. `uilens` text is smaller (`186` and `237`) but has no labels. Fall back to `uilens` on custom and `<canvas>` views, where its MCP text is `2.4×–3.0×` smaller than sending screenshots to a VLM.

> [!NOTE]
> - **Settings** ran on an Android 16 emulator and an `iPhone 17` Simulator, and its screens overlap with sections used in training. `18.4 ms` reads a frame already decoded in memory. Confirming a new state after a tap took `274–440 ms`.
> - **`Wayfare`** times and tokens come from [`Wayfare Clean`](#wayfare-clean) in Chromium. VLM times are at `effort: low` and leave out `agent-device` itself. The `0/7` comes from guided `Wayfare` on Android 16, where `uilens` finished all 7 taps in `3.80 s`.
> - **MCP text** counts only the tool result (`boxes: false`, `o200k_base`), not the agent's own turn. VLM totals are full input and output. [Method](./docs/BENCHMARKS.md#mcp-text-tokens).
> - **Live iOS 27.3 Safari** (`iPhone 17` Simulator, guided `Wayfare`, seed `50001`): `agent-device snapshot -i` returned `15` nodes in `680 ms`, with `0/7` `<canvas>` controls. `xcrun simctl` + `uilens` + `agent-device press` finished all **`7/7` taps in `7.71 s`**, with `0` wrong taps and a `55.7 ms` median ONNX observe. That costs `0` tokens via the SDK, or `1,715` as MCP text (`245` per step). [Full iOS results](./docs/BENCHMARKS.md#native-ios).
> - **iOS lens accuracy** on 11 test frames from a Settings section it never trained on: F1 `0.785`, `94.7%` precision, `67.0%` recall, `100%` role accuracy and `17.8 ms` median ONNX. It misses about a third of the controls, and finds only `2/20` text inputs. The other `18` were read-only values that `v0.2.0` mislabeled as inputs. [Diagnosis](./docs/BENCHMARKS.md#ios-text-input).

<a id="wayfare-clean"></a>

### Non-DOM UI: `<canvas>` and Rive

#### `Wayfare Clean`: one `<canvas>`, zero visual hints

`Wayfare Clean` is a ride-booking map drawn on one `<canvas>`, and nothing highlights the next control. Booking takes 7 taps. The cars and stop pins look alike, and the cards and chips are shuffled on every seed. Three boards, seeds `50000–50002`:

| Player | Rides | Steps | Wrong taps | Seed `50001` | Tokens / board |
|---|---:|---:|---:|---:|---:|
| Color filter (`#F59E0B` centroid) | `0/3` | `0/21` | `0` | stuck | `0` |
| Accessibility tree (`ariaSnapshot`) | `0/3` | `0/21` | – | stuck, `0` controls | – |
| `gpt-6.3-astra` (`effort: low` / `high`) | **`3/3`** | **`21/21`** | `0` | `20.84 s` (`31.2×`) / `22.47 s` (`33.6×`) | `4,023–4,163` |
| `claude-opus-5-6` (`effort: low` / `high`) | **`3/3`** | **`21/21`** | `0` | `12.10 s` (`18.1×`) / `12.23 s` (`18.3×`) | `4,913` |
| **`uilens`** (`6.46 MB` CPU ONNX) | `2/3` | `14/21` | **`0`** | **`0.67 s`** | **`0`** |

The color filter is a control check: it scores `39/39` on guided mode, where the next control is amber, and `0/21` here.

- **VLMs finish more rides.** Over all 45 unseen test seeds (`50000–50044`), `uilens` completes **`19/45`** with **`0` wrong taps** and stops safely on the other `26`, 25 of them on a small map pin. It takes the steps it is sure of and hands the rest to a VLM. That handoff is not in the times above.
- <a id="needs-fallback"></a>**It stops instead of guessing.** We repainted the guided highlight from amber to blue (`#F59E0B → #0B9EF5`), a color it never trained on. With `needsFallback` checks and `selectTarget()`, silent wrong taps fell from **`12/39` to `0/39`**: `27` hits, `12` safe fallbacks. Green, magenta and gray also gave `0` wrong taps.
- **Training took `111 s`** on Apple Silicon MPS, from `360` frames (validation F1 `0.993`, test F1 `0.991`).

Watch the [two-phone race above](#demo-video) or download the MP4 from [Release `v0.2.0`](https://github.com/ananjaemin/uilens/releases/tag/v0.2.0). The [full benchmarks](./docs/BENCHMARKS.md) add [`OpticFlow` and `NodeTrail`](./docs/BENCHMARKS.md#opticflow), plus [guided `Wayfare` and `PulseFlow Mobile`](./docs/BENCHMARKS.md#guided-wayfare) live on Android 16.

<a id="rive"></a>

#### `Harborlight`: interactive Rive state machines

Every control in this demo is a real `@rive-app/canvas` state machine. Results on 40 unseen screens, then 10 live tasks of 7 steps each:

| | Controls found | F1 | ONNX, p50 | Tokens / screen |
|---|---:|---:|---:|---:|
| `ariaSnapshot` | `0/373` | – | – | `67` |
| **`uilens`** | **`371/373`** | **`0.991`** | `20.4 ms` CPU · **`3.9 ms`** CoreML | **`0`** SDK · `277` MCP |

- **Accuracy:** `100%` on roles and `98.7%` on states. The `0.991` uses a threshold of `0.2`, picked on validation frames. At the default `0.35` it is `0.984`.
- **Live clicks:** the Rive state machine confirmed `65/70` steps, but only `5/10` tasks passed all seven.
- **Rive has its own accessibility option.** `semanticsMode` is off by default, and it only helps files authored with semantic data. These have none, so turning it on still exposed `0` controls. If your files have it, use it. [Method and failures](./docs/BENCHMARKS.md#rive-harborlight).

---

<a id="v021"></a>

### New in `v0.2.1`

Measured on Apple Silicon with 4 CPU threads. [Tables and caveats](./docs/BENCHMARKS.md#v021-upgrades) · [Changelog](./CHANGELOG.md)

- **Embedded `<canvas>`:** `subLensRoi` points the sub-lens at the canvas, and `subLensRoiMinSize` keeps it at its training scale. Together they find `134/148` nodes (`90.5%`, `0.41 px` median center error) on 24 unseen `PulseBoard` seeds, up from `70/148`. On seed `9009`, `subLensRoi` alone goes from `2/30` to `30/30`; with the minimum size it is `27/30`.
- **INT8 export:** `--quantize int8 --quantize-level balanced` shrinks a lens from `6.46` to `2.24 MB` (`-65%`). The model runs about `1.5×` faster on the CPU (`18.7 → 12.2 ms` web, `19.9 → 13.3 ms` Rive), with test F1 within `±0.004` on the two demo lenses measured (`webapp` and `rive`, 40 test frames each). Check the export report for your own lens. INT8 lenses always run on the CPU, even when you ask for CoreML.
- **Raw pixels:** if your frames are already decoded, passing raw RGB makes a 4K `observe()` `2.01×` faster than PNG (RGBA: `1.17×`).
- **Repeated frames:** with `skipIdentical`, a repeated `1024×640` frame returns in under `0.2 ms` (median), and 8 identical frames at once finish `6.74×` faster.
- **Long sessions:** `uilens observe` takes several images or `--batch` and loads the lens once. The MCP server reloads a lens when you recompile it.
- **Adapting to a redesign:** `--resume` with `--adapt-schedule local --reset-optimizer` raises mean `v2` F1 from `0.880` to `0.916` over 3 training seeds, in about `44 s`. The cost is the old design: `v1` F1 falls from `0.939` to `0.909`.

---

<a id="quick-start"></a>

## Quickstart

This page describes version `0.2.1` ([changelog](./CHANGELOG.md), [spec](./docs/SPEC.md)). You need Node `20.9+`, or `20.19+` to run this repo's tests. Install the packages from npm (`@uilens/runtime`, `@uilens/mcp`, `@uilens/capture`), or run them directly with `npx`:

```bash
npm install @uilens/runtime @uilens/capture
npx playwright install chromium   # needed for web capture
```

### 0. Try a prebuilt lens in 60 seconds

No Python, no clone, and no training. Download the `PulseBoard` lens from [Release `v0.2.0`](https://github.com/ananjaemin/uilens/releases/tag/v0.2.0) and read the sample screenshot, a `PulseBoard` dialog from the test split that the lens never trained on:

```bash
mkdir -p runs && curl -L https://github.com/ananjaemin/uilens/releases/download/v0.2.0/webapp-lens.tar.gz | tar xz -C runs
curl -L -o runs/sample.png https://raw.githubusercontent.com/ananjaemin/uilens/main/docs/assets/sample-pulseboard-modal.png
npx -y @uilens/runtime observe runs/sample.png --lens runs/webapp-lens --no-boxes
```

It finds the 6 controls in the dialog and leaves out 27 behind it. Your latency will differ:

```yaml
lens: uilens-webapp@0.1.0
latency_ms: 34.9
screen: [modal_dimmed]
suppressed_occluded: 27
elements:
  - e1 checkbox_toggle [active_selected] @(336,505) 0.89
  - e2 text_input [disabled] @(195,462) 0.80
  - e3 button @(204,564) 0.80
  - e4 button @(301,564) 0.75
  - e5 modal_close @(341,286) 0.65
  - e6 text_input @(195,389) 0.54
```

<sub>In a clone, the sample is [`docs/assets/sample-pulseboard-modal.png`](./docs/assets/sample-pulseboard-modal.png). This lens only knows `PulseBoard`. For screenshots of your own app, compile a lens in step 2.</sub>

### 1. Connect your agent

Add this to `.mcp.json` (Claude Code), `.cursor/mcp.json` (Cursor) or the Codex equivalent. Use an absolute path, because many clients start servers outside your project. Step 2 creates `runs/my-lens`; until then, `runs/webapp-lens` works on the demo.

```json
{
  "mcpServers": {
    "uilens": { "command": "npx", "args": ["-y", "@uilens/mcp", "--lens", "/absolute/path/to/my-app/runs/my-lens"] }
  }
}
```

### 2. Capture your app and compile a lens

Pick the capture path that fits. Each one writes its own labels.

1. **You have Playwright tests:** attach a collector and run them with one worker. See the [full recipe](./examples/recipes/playwright-auto-capture.mjs).
2. **You want to try your own app:** `record` opens a browser window. Click around for about 2 minutes, modals included.
3. **You have many routes, a Storybook or a mobile app:** `routes` loads and scrolls every page but never clicks, so capture modals with path 1 or 2. `ios` needs Xcode, a booted simulator and `agent-device`.

Run everything in this step from your app's folder.

```js
import { createPlaywrightCollector } from "@uilens/capture";
const collector = createPlaywrightCollector({ out: "data/my-app" });   // path 1
collector.attach(page);                                                // captures page loads, clicks and form changes
// ...your existing test, unchanged...
await collector.finish();                                              // writes data/my-app/dataset.jsonl
```

```bash
npx -y @uilens/capture record --url http://localhost:3000 --out data/my-app                          # path 2
npx -y @uilens/capture routes --url http://localhost:3000 --routes /,/settings,/billing --out data/my-app   # path 3: web routes
npx -y @uilens/capture routes --storybook http://localhost:6006 --out data/my-app                    # Storybook
npx -y @uilens/capture android --package com.example.app --out data/my-app --count 60                # Android
npx -y @uilens/capture ios --bundle com.apple.Preferences --out data/my-app --count 60               # iOS Simulator

# Compile on MPS, CUDA or CPU with trainer/ from this repo, cloned next to your app (needs uv: docs.astral.sh/uv).
# Add --no-rare-aug for <canvas>, Rive, Android and iOS.
git clone https://github.com/ananjaemin/uilens.git ../uilens
uv sync --project ../uilens/trainer --python 3.12
uv run --project ../uilens/trainer python -m uilens_trainer.train --dataset data/my-app --out runs/my-lens --preset webapp
uv run --project ../uilens/trainer python -m uilens_trainer.eval --lens runs/my-lens --dataset data/my-app   # scores the test split
```

- **Give `routes` at least 3 routes.** Each route goes whole into `train`, `val` or `test`. With only 2 there is no `test` split, so add `--split val` to the last command.
- **Pages behind a login:** `routes --storage-state auth.json` uses a session saved with Playwright's `context.storageState({ path })`. The file holds cookies, so keep it out of git.
- **Your own role names:** pass the same `--roles a,b,c` to the capture and to the trainer, with every role the dataset may contain.
- **A `<canvas>` inside a normal page:** `--merge-canvas-hook` keeps the HTML labels as well as those from your canvas hook.

### 3. Use it in your loop

```js
import { UiLensEngine, selectTarget } from "@uilens/runtime";

const lens = await UiLensEngine.load("runs/my-lens");                 // load once, reuse every step
const role = "modal_close";

const png = await page.screenshot({ scale: "css" });
const seen = await lens.observe(png, { requiredRoles: [role], uniqueRoles: [role] });
console.log(seen.activeScreenStates, seen.needsFallback);             // ["modal_dimmed"] false

const { element, reason } = selectTarget(seen, { role });             // one match or a reason, never a substitute
if (!seen.needsFallback && element) await page.mouse.click(...element.center);
else console.log(reason ?? seen.fallbackReasons);                     // "missing_role:modal_close": ask a VLM
```

Check both. `selectTarget()` judges only the target. `needsFallback` covers the whole reading: low confidence, invalid model output and the roles you required.

It runs on the CPU. In long loops on Apple Silicon, `UiLensEngine.load(dir, { execution: "coreml" })` runs the model about `4–5×` faster after `0.5 s` of setup, which takes 31–43 frames to earn back. [When it helps](./docs/BENCHMARKS.md#coreml).

Working code: [Playwright auto-capture](./examples/recipes/playwright-auto-capture.mjs) · [Playwright hybrid](./examples/recipes/playwright-hybrid.mjs) · [Playwright DOM labels](./examples/recipes/playwright-dom-labels.mjs) · [Playwright fixture](./examples/recipes/playwright-fixture.mjs) · [`agent-device` loop](./examples/recipes/agent-device-loop.sh) · [Playwright + uilens MCP config](./examples/recipes/mcp-config.json) · [iOS app that presses canvas buttons by their text](./examples/ios-text/README.md) · [4-layer QA loop](./examples/hybrid-qa-loop/run.mjs) · [all recipes](./examples/recipes/README.md)

<details>
<summary><b>What your agent sees over MCP: a real modal screen in compact text</b></summary>

```yaml
lens: uilens-webapp@0.1.0
latency_ms: 32.9
screen: [modal_dimmed, error_banner]
suppressed_occluded: 41
elements:
  - e1 button @(727,491) 0.88
  - e2 checkbox_toggle [active_selected] @(861,433) 0.86
  - e3 modal_close @(867,234) 0.84
  - e4 button @(826,492) 0.82
  - e5 text_input [disabled] @(640,391) 0.76
  - e6 text_input @(640,317) 0.74
```

</details>

---

## Zero-Hand-Labeling

*"Do I have to draw boxes on 400 screenshots?"* **No.** At dev time your app already knows where its controls are. `uilens` turns that into labels while your Playwright tests run, while you click around, or route by route. At runtime it reads only pixels.

![Zero-hand-labeling pipeline: DOM, canvas hook, adb and simctl become dataset.jsonl](./docs/assets/labeling-pipeline.png)

| Surface | Where labels come from | Change to your app |
|---|---|---|
| **Web app, Storybook** | DOM and ARIA roles, with a 25-point visibility test, via Playwright `attach()`, `record` or `routes` | None |
| **`<canvas>`, Rive, custom UI** | A dev-only ground-truth hook, `window.__UILENS_CANVAS_GT__()`. Labeling from VLM traces is planned, not built yet | ~10 lines ([example](./demos/canvas-bench/public/app.js)) |
| **Native Android** | `adb screencap` paired with `adb uiautomator dump` | None, no SDK |
| **Native iOS (Simulator)** | `xcrun simctl io screenshot` paired with `agent-device` accessibility JSON | None, no SDK |

For web lenses, the trainer also draws synthetic modals, toasts and button spinners. Error banners are not synthesized, so capture those. When the lens meets a new edge case, save the frame, verify its labels and warm-start with `--resume`. The `PulseBoard v1 → v2` recovery took **`51.5 s`** on 84 frames. [Capture rules and dataset format](./docs/BENCHMARKS.md#formats).

---

<a id="architecture"></a>

## Architecture & Where this breaks

![Architecture: DOM fast path, uilens product lens, frontier LLM, self-improving flywheel](./docs/assets/architecture-hybrid-stack.png)

- **Eye:** `uilens` turns a web, `<canvas>`, iOS or Android screenshot into roles, states and coordinates, and drops what a modal hides.
- **Hands:** Playwright, Maestro, `agent-device` or your own rules click, type and assert.
- **Brain:** a frontier model plans, judges and handles frames marked `needsFallback: true`.

The model is `MobileNetV4-Small + FPN + CenterNet` with extra heads for element and screen states. See the [spec](./docs/SPEC.md) and the [decision matrix](./docs/BENCHMARKS.md#decision-matrix).

### Where this breaks

- **Apps you did not train on:** use [AetherUI](https://github.com/minpeter/aether) or a frontier VLM.
- **Full redesigns:** recapture and warm-start with `--resume`. In our [redesign test](./docs/BENCHMARKS.md#drift-resume) F1 came back to `0.880`, or `0.916` with the [`v0.2.1` options](./docs/BENCHMARKS.md#v021-resume), not to the original `0.963`.
- **Tiny look-alike map pins:** `Wayfare Clean` finishes `19/45` rides and falls back safely on the rest. Let a VLM take those steps.
- **Reading text:** there is no OCR. [Pair it with the DOM, `agent-device` or OCR](./examples/recipes/README.md#reading-text-and-pairing-with-other-tools).
- **Business-logic judgment:** whether the copy or the price is right is still a job for a frontier LLM.

---

## Credits & Inspiration

- **[AetherUI (`minpeter/aether`)](https://github.com/minpeter/aether)** ([HuggingFace](https://huggingface.co/minpeter/aether), Apache-2.0, by [`minpeter`](https://github.com/minpeter)) directly inspired this project. It proved that a pure Apache-2.0, CPU-first ONNX model can read GUIs fast, with no GPU server and no AGPL weights. AetherUI solves universal zero-shot detection (12.8 MiB `aether-v6-nano`, `38.6 ms` on CPU). `uilens` is a clean-room, complementary layer for one app at a time. Compare them with [`benchmarks/compare-aether.py`](./benchmarks/compare-aether.py).
- Built on **MobileNetV4** (`timm`), **CenterNet**, **ONNX Runtime** and **Playwright**. Thank you to everyone who maintains them.

Want to check a number? [Every command is here](./docs/BENCHMARKS.md#reproduce).

## License

[Apache License 2.0](./LICENSE)
