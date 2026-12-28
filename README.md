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

[Quickstart](#quickstart) · [Benchmarks](#live-benchmarks) · [Zero-Hand-Labeling](#zero-hand-labeling) · [Mobile](#mobile) · [Architecture](#architecture) · [Full Benchmarks](./docs/BENCHMARKS.md) · [한국어](./README.ko.md)

</div>

**Stop paying a 100B+ VLM, or dumping 2,000-token accessibility trees, just to check your own app.**

`uilens` is a local eye for production apps with many screens and repetitive dev and QA flows. It compiles one app, yours, into a small model that reads roles, states, modals and toasts from a screenshot. It works on web, iOS and Android, and plugs into the agents and test runners you already use over MCP or an SDK.

**Why compile your own app?** You compile once, in `1.8–4.2 min` with no hand-labeling, and reuse the lens on every `edit → verify → fix` pass and every step of an E2E run. The bigger the app and the more flows you run, the more that pays off. Each web check then takes `~25 ms` on CPU with `0` VLM tokens, and its MCP text is `2.57×–12.74×` smaller than Playwright MCP's. It reads what is actually visible: open modals, toasts and disabled controls, without the controls hidden behind a modal that an ARIA dump leaks.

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
- **Non-DOM UI (`<canvas>`, Rive, WebGL, maps, custom views):** train from a small dev-only ground-truth hook or one VLM teacher pass, then run on pixels alone. Unsure frames return `needsFallback: true`. Of these, only `<canvas>` is benchmarked below.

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

<a id="mobile"></a>
<a id="native-android"></a>
<a id="standard-native-ui-vs-custom-canvas-ui"></a>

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

<a id="wayfare-clean"></a>

### Extreme case: DOM-less `<canvas>` with zero visual hints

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

Watch the [two-phone race](https://github.com/ananjaemin/uilens/releases/download/v0.1.0/x-wayfare-2phone-16x9.mp4) from [Release `v0.1.0`](https://github.com/ananjaemin/uilens/releases/tag/v0.1.0). The [full benchmarks](./docs/BENCHMARKS.md) add [`OpticFlow` and `NodeTrail`](./docs/BENCHMARKS.md#opticflow), plus [guided `Wayfare` and `PulseFlow Mobile`](./docs/BENCHMARKS.md#guided-wayfare) live on Android 16.

---

<a id="quick-start"></a>

## Quickstart

You need Node 20+, `pnpm` and [`uv`](https://docs.astral.sh/uv/). The packages are not on npm yet, so run from a clone.

### 1. Install and connect your agent

```bash
git clone https://github.com/ananjaemin/uilens.git && cd uilens
pnpm install && pnpm build
pnpm --filter @uilens/capture exec playwright install chromium
uv sync --project trainer --python 3.12
```

Add this to `.mcp.json` (Claude Code), `.cursor/mcp.json` (Cursor) or the Codex equivalent. Use absolute paths if your client starts servers elsewhere. Step 2 creates `runs/my-lens`.

```json
{
  "mcpServers": {
    "uilens": {
      "command": "node",
      "args": ["packages/mcp/dist/index.js", "--lens", "runs/my-lens"]
    }
  }
}
```

### 2. Capture your app and compile a lens

```bash
# Capture: pick one. Each writes its own labels.
node packages/capture/dist/cli.js generic --url http://localhost:3000 --out data/my-app --count 120       # web
node packages/capture/dist/cli.js studio --out data/my-app --count 540                                    # <canvas> demo
node packages/capture/dist/cli.js android --package com.example.app --out data/my-app --count 60          # Android
node packages/capture/dist/cli.js ios --bundle com.apple.Preferences --out data/my-app --count 60         # iOS Simulator

# Compile on MPS, CUDA or CPU. Add --no-rare-aug for <canvas>, Android and iOS.
uv run --project trainer python -m uilens_trainer.train --dataset data/my-app --out runs/my-lens --preset webapp
```

`ios` needs Xcode, a booted simulator and `agent-device`. `generic` scrolls one URL and does not open your modals. For a production lens, script your own states the way [`capture-webapp.ts`](./packages/capture/src/capture-webapp.ts) does.

### 3. Use it in your loop

```js
import { UiLensEngine, selectTarget } from "./packages/runtime/dist/index.js";

const lens = await UiLensEngine.load("runs/my-lens");                 // load once, reuse every step
const role = "modal_close";

const png = await page.screenshot({ scale: "css" });
const seen = await lens.observe(png, { requiredRoles: [role], uniqueRoles: [role] });
console.log(seen.activeScreenStates, seen.needsFallback);             // ["modal_dimmed"] false

const { element, reason } = selectTarget(seen, { role });             // one match or a reason, never a substitute
if (element) await page.mouse.click(...element.center);
else console.log(reason);                                             // "missing_role:modal_close": ask a VLM
```

It runs on the CPU. In long loops on Apple Silicon, `UiLensEngine.load(dir, { execution: "coreml" })` runs the model `3.8–5.1×` faster after about `0.5 s` of setup, which takes 30–45 frames to earn back. [When it helps](./docs/BENCHMARKS.md#coreml).

Working code: [Playwright hybrid](./examples/recipes/playwright-hybrid.mjs) · [`agent-device` loop](./examples/recipes/agent-device-loop.sh) · [Playwright + uilens MCP config](./examples/recipes/mcp-config.json) · [4-layer QA loop](./examples/hybrid-qa-loop/run.mjs) · [all recipes](./examples/recipes/README.md)

<details>
<summary><b>What your agent sees over MCP: a real modal screen in compact text</b></summary>

<br>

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

*"Do I have to draw boxes on 400 screenshots?"* **No.** At dev time your app already knows where its controls are. `uilens` turns that into labels, then reads only pixels at runtime.

![Zero-hand-labeling pipeline: DOM, canvas hook, adb and simctl become dataset.jsonl](./docs/assets/labeling-pipeline.png)

| Surface | Where labels come from | Change to your app |
|---|---|---|
| **Web app, Storybook** | DOM and ARIA roles, with a 25-point visibility test | None |
| **`<canvas>`, Rive, custom UI** | A dev-only hook, `window.__UILENS_CANVAS_GT__()`, or one VLM teacher pass | ~10 lines ([example](./demos/canvas-bench/public/app.js)) |
| **Native Android** | `adb screencap` paired with `adb uiautomator dump` | None, no SDK |
| **Native iOS (Simulator)** | `xcrun simctl io screenshot` paired with `agent-device` accessibility JSON | None, no SDK |

Rare states such as toasts and error banners are synthesized. When the lens meets a new edge case, save the frame, verify its labels and warm-start with `--resume` in about 3 minutes. [Capture rules and dataset format](./docs/BENCHMARKS.md#formats).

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
- **Full redesigns:** recapture and warm-start with `--resume`, usually a few minutes.
- **Tiny look-alike map pins:** `Wayfare Clean` finishes `19/45` rides and falls back safely on the rest. Let a VLM take those steps.
- **Reading text:** there is no OCR. Pair it with the DOM, `agent-device` or OCR.
- **Business-logic judgment:** whether the copy or the price is right is still a job for a frontier LLM.

---

## Credits & Inspiration

- **[AetherUI (`minpeter/aether`)](https://github.com/minpeter/aether)** ([HuggingFace](https://huggingface.co/minpeter/aether), Apache-2.0, by [`minpeter`](https://github.com/minpeter)) directly inspired this project. It proved that a pure Apache-2.0, CPU-first ONNX model can read GUIs fast, with no GPU server and no AGPL weights. AetherUI solves universal zero-shot detection (12.8 MiB `aether-v6-nano`, `38.6 ms` on CPU). `uilens` is a clean-room, complementary layer for one app at a time. Compare them with [`benchmarks/compare-aether.py`](./benchmarks/compare-aether.py).
- Built on **MobileNetV4** (`timm`), **CenterNet**, **ONNX Runtime** and **Playwright**. Thank you to everyone who maintains them.

Want to check a number? [Every command is here](./docs/BENCHMARKS.md#reproduce).

## License

[Apache License 2.0](./LICENSE)
