# Full benchmarks

Every measurement, caveat and command behind the [README](../README.md) ([한국어](../README.ko.md)). Lenses and race videos are in [Release `v0.2.0`](https://github.com/ananjaemin/uilens/releases/tag/v0.2.0).

| Section | What it answers |
|---|---|
| [How to read these numbers](#how-to-read) | What is and is not a fair comparison |
| [`Wayfare Clean`](#wayfare-clean) | Can the lens find a control when nothing highlights it? |
| [`needsFallback` and `selectTarget()`](#needs-fallback) | What happens when the lens is unsure? |
| [Guided `Wayfare` and `PulseFlow Mobile`](#guided-wayfare) | Live Android 16 canvas runs, and the cost of an empty accessibility tree |
| [`OpticFlow` and `NodeTrail`](#opticflow) | Canvas speed against frontier VLMs |
| [`PulseBoard`](#pulseboard) | Web accuracy, context size, the 4-layer QA loop, and when plain Playwright wins |
| [24-step multi-flow QA](#multiflow-qa) | How do tokens and time add up over one long session? |
| [Redesign drift and `--resume`](#drift-resume) | What does a full redesign cost, and how fast does the lens recover? |
| [`v0.2.1` upgrades](#v021-upgrades) | What do ROI routing, INT8, raw pixels, `skipIdentical` and the local resume schedule change? |
| [Cross-app pretraining (`UI-Base`)](#ui-base) | Does a lens need fewer frames or steps when it starts from other apps instead of ImageNet? |
| [`Harborlight`](#rive-harborlight) | Can the lens read and operate Rive state machines? |
| [Native Android](#native-android) | Stock Settings against `uiautomator`, `Maestro`, `agent-device` and a VLM |
| [Native iOS](#native-ios) | Stock Settings and a live Safari `<canvas>` ride on iOS 27.3 |
| [CoreML on Apple Silicon](#coreml) | When is `execution: "coreml"` faster than the CPU? |
| [Decision matrix](#decision-matrix) | Which approach for which job |
| [Capture and output formats](#formats) | Label rules, `dataset.jsonl`, and the text an agent receives |
| [Reproduce](#reproduce) | Every command, and the repo layout |

<a id="how-to-read"></a>

## How to read these numbers

All web and canvas runs use Apple Silicon with 4 CPU threads and test seeds the lens never saw. Each lens compiles in `1.8–4.4 min` on Apple Silicon.

![uilens vs frontier VLMs on OpticFlow, Playwright MCP ARIA snapshots and adb uiautomator](./assets/benchmark-comparison.png)

*`OpticFlow` canvas speed (the headline range is vs Claude Opus 5.6 and GPT-6.3 Astra), `PulseBoard` modal context, native Android latency and web lens accuracy.*

> [!IMPORTANT]
> **Each lens was trained on the app it is tested on. The VLMs see that app for the first time.** That is the trade `uilens` makes, not a flaw in the VLMs. VLM times include the network and went through a custom API endpoint, so the public API may be faster or slower.
>
> **`OpticFlow`, `PulseFlow Mobile` and guided `Wayfare` paint the next control amber.** Read their results as speed and `<canvas>` coverage, not as proof that the lens knows what a control is. [`Wayfare Clean`](#wayfare-clean) removes that highlight.

<a id="wayfare-clean"></a>

## `Wayfare Clean`: nothing on screen marks the next control

**`Wayfare`** ([`demos/map-booking`](../demos/map-booking)) is an app whose accessibility tree is empty, in a form everyone knows: an Uber/Airbnb-style vector map of San Francisco with a ride-booking sheet, drawn on one `390×844` `<canvas>` with `0` DOM controls and `0` ARIA nodes. Booking takes 7 taps: pickup pin, dropoff pin, stop pin, ride tier, a chip, `Priority Pickup`, then `Confirm Ride`. It has two modes, each with its own lens: **clean**, where nothing marks the next control, and **guided**, where the next control is amber.

The three cars share one silver, every stop pin has the same `+`, and the tier cards and preference chips are shuffled on every seed. A player has to know what each control *is*. At each step everyone gets the same canvas image. `uilens` also gets the role of the next task (such as `tier_black`), each VLM gets one sentence naming the control, and the color filter gets nothing else.

| Seeds `50000–50002`, never trained on | Boards | Steps | Wrong taps | Seed `50001` | Tokens / board |
|---|---:|---:|---:|---:|---:|
| Color filter (`#F59E0B` centroid) | `0/3` | `0/21` | `0` | stuck, no amber | `0` |
| Accessibility tree (`ariaSnapshot`) | `0/3` | `0/21` | – | stuck, `0` controls | – |
| `gpt-6.3-astra` (`effort: low`) | **`3/3`** | **`21/21`** | `0` | `20.84 s` (31.2× slower) | `4,023–4,030` |
| `gpt-6.3-astra` (`effort: high`) | **`3/3`** | **`21/21`** | `0` | `22.47 s` (33.6× slower) | `4,128–4,163` |
| `claude-opus-5-6` (`effort: low`) | **`3/3`** | **`21/21`** | `0` | `12.10 s` (18.1× slower) | `4,913` |
| `claude-opus-5-6` (`effort: high`) | **`3/3`** | **`21/21`** | `0` | `12.23 s` (18.3× slower) | `4,913` |
| **`uilens`** | `2/3` | `14/21` | **`0`** | **`0.67 s`** | **`0`** |

Seed `50000` took `uilens` `0.69 s`. Over all 3 boards the VLM medians are `11.76 s` / `12.23 s` (Opus `low` / `high`) and `21.06 s` / `23.56 s` (GPT `low` / `high`). On this direct JSON coordinate prompt, `high` (`--max-output-tokens 8192`) leaves Opus nearly unchanged and adds ~2× output tokens (`674` vs `326` across 21 steps) and `2.50 s` median latency on GPT, so the main comparison keeps `effort: low` as the faster VLM baseline.

- **A color filter solves guided mode.** It hits `39/39` targets on the guided test frames with no model at all, so guided results cannot show that a lens understands a screen. On clean boards it finds `0` amber pixels and clears `0/21`.
- **The VLMs finish more rides.** On seed `50002` the lens was not sure of the pickup pin, returned `missing_role:pin_pickup` and tapped nothing. Over all 45 test seeds it finishes **`19/45`** rides with **`0` wrong taps** and stops safely on the other `26`, on a map pin in 25 of them. Those are the steps to hand to a VLM, and that handoff is not part of these times.
- **Use the completed-board time for speed.** The median is `696.8 ms` over the 19 completed boards. Over all 45 it is `210.1 ms`, but only because 26 boards stopped early.
- **The lens:** `6.46 MB`, `1,618,297` parameters, trained on 360 frames in `111 s` on MPS. Control F1 is `0.993` with `99.2%` role accuracy on the 45 validation frames that picked the checkpoint, and `0.991` with `99.4%` on the 45 test frames. The dropoff pin is the weakest role, at `82%` recall.

Video: [two-phone race, 16:9](https://github.com/ananjaemin/uilens/releases/download/v0.2.0/x-wayfare-2phone-16x9.mp4) · [4:5](https://github.com/ananjaemin/uilens/releases/download/v0.2.0/x-wayfare-2phone-4x5.mp4).

### How we checked that clean mode gives nothing away

- All 450 captured frames, steps 0 to 7, contain `0` pixels within an RGB distance of 30 from `#F59E0B`.
- We compared each control just before its turn and on its turn, over 225 seeds. Nothing marks the turn. What does change comes from the tap before it: the fare on `Confirm Ride` goes up after `Priority Pickup`, and in 10 layouts a neighboring pin's marker overlaps the corner of the stop pin's box.
- The tap order is fixed, and `uilens` is told the role. This measures finding a named control, not planning a ride.

<a id="mcp-text-tokens"></a>

### Tokens when an agent reads the lens over MCP

Code that calls `selectTarget()` spends no LLM tokens. An agent that calls MCP `observe_screen` reads the compact text instead. Exact `o200k_base` size of that text with `boxes: false` (the default), on `Wayfare Clean` ([`bench-wayfare-mcp-tokens.mjs`](../benchmarks/bench-wayfare-mcp-tokens.mjs)):

| Frames | Median | Range | Per ride |
|---|---:|---:|---:|
| Seed `50001`, 7 steps | **`237`** | `225–249` | **`1,659`** |
| Seed `50000`, 7 steps | `237` | `225–249` | `1,659` |
| 45 test frames, one step each | `236` | `208–253` | – |

A VLM that reads the screenshot itself used `4,023–4,163` (GPT-6.3 Astra) or `4,913` (Claude Opus 5.6) tokens for the same ride, so the text is **`2.4×–3.0×` smaller**.

> [!NOTE]
> The two sides are not counted the same way. The VLM totals are the provider's full input and output for each call. The `uilens` number is only the tool result: the agent's own prompt, history and reply come on top, and Claude does not use the `o200k_base` tokenizer. The frames come from Chromium, not from an `agent-device` screenshot. The script calls the real `observe_screen` tool on live boards. With `--guided` it also plays guided `Wayfare`, which gives `245` tokens per step and `1,715` per ride, the same as [on iOS](#ios-wayfare).

<a id="needs-fallback"></a>

## When the lens is unsure: `needsFallback` and `selectTarget()`

`needsFallback` used to look only at average confidence, so it could stay `false` while the one control you needed was missing. Now you can name what the next step depends on:

```js
const seen = await lens.observe(png, {
  requiredRoles: ["tier_black"],        // each must be on screen
  uniqueRoles: ["tier_black"],          // and match only once
  // requiredStates: ["active_selected"], minTargetScore: 0.5
});
seen.needsFallback;                     // true if any check fails
seen.fallbackReasons;                   // e.g. ["missing_role:tier_black"]

const { element, reason } = selectTarget(seen, { role: "tier_black" });
```

`selectTarget()` returns one element, or `null` with a reason such as `missing_role:x` or `ambiguous_role:x`. It never picks a stand-in. All of these are optional. Since `v0.2.1` the MCP tool `observe_screen` takes them too, with `target` in place of `selectTarget()`. Check `needsFallback` as well as the returned element: `selectTarget()` judges only the target, not the whole reading.

We tested this by repainting the guided highlight from amber to colors the lens never trained on, such as blue (`#F59E0B → #0B9EF5`), with [`bench-color-shift-fallback.mjs`](../benchmarks/bench-color-shift-fallback.mjs):

| 39 guided test frames, blue highlight | Right control | Wrong tap | Safe fallback |
|---|---:|---:|---:|
| Before: average confidence, then the top element | `27` | **`12`** | `0` |
| After: `requiredStates` + `selectTarget()` | `27` | **`0`** | `12` |

All five colors on the same 39 frames, as right control / wrong tap / safe fallback:

| Highlight | Before | After |
|---|---:|---:|
| Amber `#F59E0B` (unchanged control) | `39 / 0 / 0` | `39 / 0 / 0` |
| Blue `#0B9EF5` | `27 / 12 / 0` | `27 / 0 / 12` |
| Green `#22C55E` | `23 / 16 / 0` | `22 / 0 / 17` |
| Magenta `#D946EF` | `28 / 11 / 0` | `25 / 0 / 14` |
| Gray `#A0A0A0` | `31 / 8 / 0` | `30 / 0 / 9` |

The lens did not get better at reading new colors. It stopped guessing, and on green, magenta and gray that also gives up 1–3 correct taps that scored under `0.5`. The other 6 test frames show a booked ride with nothing left to tap: before, the player tapped something on all 6 in every color; after, it fell back on all 6. Only solid amber is repainted, so the faint glow around a pin keeps its tint.

<a id="guided-wayfare"></a>

## Guided `Wayfare` and `PulseFlow Mobile`

### Guided `Wayfare`, live on Android 16

In guided mode the next control is amber, and each seed also changes which ride and which preference or tip chip to pick. Every `Wayfare` result in this section uses guided mode.

| Guided `Wayfare` on Android 16 (emulator) | What it returns | Controls found | Outcome |
|---|---|---:|---|
| `agent-device 0.22.0` | `@e1 [webview] "Wayfare"`, `@e2 [image] "map-canvas"` | `0 / 7` | ⚠️ Needs a VLM fallback |
| `adb uiautomator dump` | `NAF="true"` `android.webkit.WebView` | `0 / 7` | ❌ No target |
| `Maestro 2.11.0` | `resource-id=map-canvas`, `class=android.widget.Image` | `0 / 7` | ❌ No target, the flow stops |
| **`scrcpy` stream + `uilens`** | roles, states, boxes | **`7 / 7`** | ✅ **`7 / 7` taps in `3.80 s`** (`30.1 ms` median observe) |

The `uilens` run used `0` fallbacks and `0` LLM tokens, never repeated a tap, and ended on the booked screen (`Driver on the way · 3 min`). Most of its `3.80 s` went to waiting for each tap to show up on the stream (`440 ms` median).

### What an empty tree costs: `agent-device → VLM fallback`

An agent on `agent-device` does not give up at `0 / 7`. It sends the screen to a frontier VLM and pays for that call on every tap. A deterministic `Maestro` flow has no model to fall back to, so it stops. `uilens` reads the pixels directly and needs no fallback. The same unseen ride (seed `50001`):

| Path | How the ride gets booked | Total | LLM tokens | Slower by |
|---|---|---:|---:|---:|
| `Maestro 2.11.0` | `0 / 7`, no target | did not finish | – | – |
| `agent-device` → `gpt-6.3-astra` | `0.278 s` snapshot + `21.138 s` VLM | `21.42 s` | `4,375` | 31.6× |
| `agent-device` → `claude-opus-5-6` | `0.278 s` snapshot + `11.244 s` VLM | `11.52 s` | `5,390` | 17.0× |
| **`uilens`** | lens only, no fallback | **`0.68 s`** | **`0`** | **1×** |

> [!NOTE]
> **The two fallback totals are composites, not one recorded run.** They add the median `agent-device` snapshot on Android 16 Settings (`0.278 s`) to the VLM's own trace of this ride in Chromium. That is conservative: a real device also pays for a screenshot on each tap. The `0.68 s` is Chromium too. On the emulator the same ride took `uilens` `3.80 s`, and no VLM was run there.

### Closed loop in Chromium, 3 unseen boards per app

Every player gets the same `390×844` canvas image at each step (seeds `50000–50002`). `Wayfare` runs in guided mode and takes 7 taps per ride. `PulseFlow Mobile`, a canvas dashboard with 6 cards, a toggle and a deploy button, takes 8.

| App | Player | Steps cleared | Wrong taps | Median board | Tokens / board | Slower by |
|---|---|---:|---:|---:|---:|---:|
| **`Wayfare`**, guided<br>map and ride booking | Accessibility tree (`ariaSnapshot`) | `0/21`, stuck | – | – | – | – |
| | `gpt-6.3-astra` | `21/21` | `0` | `21.67 s` | `4,375` | 31.4× |
| | `claude-opus-5-6` | `21/21` | `0` | `11.24 s` | `5,390` | 16.3× |
| | **`uilens`** | **`21/21`** | **`0`** | **`0.69 s`** | **`0`** | **1×** |
| **`PulseFlow Mobile`**<br>dashboard | Accessibility tree (`ariaSnapshot`) | `0/24`, stuck | – | – | – | – |
| | `gpt-6.3-astra` | `24/24` | `0` | `25.07 s` | `4,192` | 40.0× |
| | `claude-opus-5-6` | `24/24` | `0` | `12.85 s` | `5,024` | 20.5× |
| | **`uilens`** | **`24/24`** | **`0`** | **`0.63 s`** | **`0`** | **1×** |

`PulseFlow Mobile` gave the same picture live on Android 16: `agent-device`, `uiautomator` and `Maestro` each found `0 / 8` controls. `uilens` tapped `8 / 8` in `3.80 s` with `adb screencap` and in `2.61 s` over the `scrcpy` stream (`26.6 ms` median observe), with `0` fallbacks and `0` LLM tokens.

> [!NOTE]
> Each app has its own lens, trained on 360 frames from other seeds of that app. The guided `Wayfare` lens is `6.46 MB` (`1.62M` parameters), trained in `1 min 50 s` on Apple Silicon MPS, and reached `1.000` control F1 and role accuracy on the 45 validation frames used to pick the checkpoint. The VLMs saw both apps for the first time, at `effort: low`, over the network through a custom endpoint. Each APK result is one run per capture method on seed `50001`, in `com.uilens.pulseflow`, a fullscreen WebView that can load either canvas. A canvas app that publishes its own accessibility nodes would show up in the tree.

Videos: [4-phone `Wayfare` race](https://github.com/ananjaemin/uilens/releases/download/v0.2.0/race-wayfare-4phone.mp4) · [standard UI, then `Wayfare`](https://github.com/ananjaemin/uilens/releases/download/v0.2.0/race-wayfare-standard-vs-custom.mp4).

<a id="opticflow"></a>

## DOM-less `<canvas>` vs frontier VLMs: `OpticFlow` and `NodeTrail`

<img alt="Real-time replay of OpticFlow, a canvas node editor. uilens finishes 8 actions in 1.29 s with 0 tokens. claude-opus-5-6 finishes the same board in 13.56 s with 7,992 tokens." src="./assets/opticflow-demo.gif" width="100%">

*`uilens` vs Claude Opus 5.6 in real time, same unseen board, 0 ARIA controls: 1.29 s vs 13.56 s, 0 vs 7,992 tokens. **10.5× faster.***

*3-board medians: **16.2×** vs GPT-6.3 Astra (20.84 s), **11.8×** vs GPT-6.2 Sol (15.21 s), **10.5×** vs Claude Opus 5.6 (13.56 s), **8.1×** vs Claude Sonnet 5.6 (10.39 s). VLMs are zero-shot at `effort: low`, network included; `uilens` trained on other seeds of this app.*

Every player gets the same live PNG at each step and clicks through 8 actions per board. VLMs run at `effort: low`. All players cleared `24/24` steps on 3 unseen `960×640` boards with **0 wrong clicks**.

| App | Player | Median step | Median board | Tokens / board | Slower by |
|---|---|---:|---:|---:|---:|
| **`OpticFlow`**<br>node editor | `gpt-6.3-astra` | `2,605.8 ms` | `20.84 s` | `6,625` | 16.2× |
| | `gpt-6.2-sol` | `1,903.8 ms` | `15.21 s` | `6,634` | 11.8× |
| | `claude-opus-5-6` | `1,646.1 ms` | `13.56 s` | `7,992` | 10.5× |
| | `claude-sonnet-5-6` | `1,281.3 ms` | `10.39 s` | `8,087` | 8.1× |
| | **`uilens`** | **`157.9 ms`** | **`1.29 s`** | **`0`** | **1×** |
| **`NodeTrail`**<br>puzzle | `gpt-6.2-sol` | `1,606.4 ms` | `13.88 s` | `6,376` | 31.0× |
| | `claude-sonnet-5-6` | `910.3 ms` | `7.69 s` | `7,568` | 17.2× |
| | **`uilens`** | **`54.1 ms`** | **`0.45 s`** | **`0`** | **1×** |

> [!NOTE]
> The GIF shows `OpticFlow` seed `40001`, the median board for both `uilens` (`1.29 s`) and Claude Opus 5.6 (`13.56 s`), so its **10.5×** matches the table. The other two `uilens` boards took `1.20 s` and `1.41 s`. Tokens are the 3-board average.

The `OpticFlow` lens scores **`99.75%`** control F1 and **`100%`** role accuracy on 54 unseen frames. It trained on 432 frames in `4.2 min`.

### `NodeTrail` on 20 and 40 boards, and what a resolution change costs

| Sweep (`benchmarks/play-canvas.mjs`) | Boards completed | Wrong clicks | Time |
|---|---:|---:|---:|
| Closed loop (`step`), 20 boards, `960×640` | **`20/20`** (100%) | `0/160` | `22.6 ms` ONNX, `52.0 ms`/step, **`434.5 ms` (`0.43 s`)/board** |
| Single shot (`plan`), 20 boards, `960×640` | **`20/20`** (100%) | `0/160` | **`73.6 ms` (`0.07 s`)/board** |
| Closed loop, 40 boards, `960×640` | `38/40` (95%) | `0` | |
| Closed loop, 40 boards, `1280×720` | `29/40` (72.5%) | `0` | |

At `1280×720` the nodes are relatively smaller and some are missed (`6/10` on seeds `30000–30009`). Capture and train at the resolution you ship.

Exact 3-board medians on seeds `30000–30002`: `uilens` `447.8 ms`, Sonnet `7,687.3 ms` (`22,704` tokens in total), GPT `13,880.0 ms` (`19,128` tokens in total).

<a id="pulseboard"></a>

## Web: `PulseBoard`

### Context size vs Playwright MCP

`ariaSnapshot({ mode: "ai" })` is the format Playwright MCP sends to agents. Exact `o200k_base` tokens, medians:

| Screens | ARIA (plain) | ARIA AI mode (MCP) | `uilens` | vs MCP |
|---|---:|---:|---:|---:|
| Modal screens (6) | `798` | `1,962` | **`154`** | **`12.74×` smaller** |
| All unseen web screens (40) | `658` | `1,604` | **`625`** | `2.57×` smaller |
| Dense screens, ≥40 elements (20) | **`721`** | `1,776` | `805` | `2.21×` smaller |
| Behind-modal controls leaked | `139/141` (98.6%) | `139/141` (98.6%) | **`0/141`** | `177` suppressed |
| `<canvas>` nodes found (5 boards) | `0/40` (`0` tok) | `0/40` (`22` tok) | **`40/40`** | `0` tokens to play |

> [!NOTE]
> **Use both.** ARIA snapshots are faster (`4.3 ms` plain, `4.6 ms` AI mode, vs `41.5 ms` to observe or `79.0 ms` with the screenshot) and carry text and labels. Plain ARIA is also smaller on dense, clean DOM, and `5.18×` larger on modals. `uilens` adds pixel coordinates, visual state, occlusion and `<canvas>`.

### Lens accuracy

`webapp-lens` on 40 `PulseBoard` screens from seeds it never saw:

| Control F1 | Center-hit F1 | 12-role accuracy | Behind-modal FP | Screen-state F1 | CPU latency | ONNX size |
|---:|---:|---:|---:|---:|---:|---:|
| **`96.30%`** | `97.74%` | `99.85%` | **`1 / 186`** | `100.0%` (5 states) | **`24.6 ms`** Node end to end, `14.7 ms` ORT | `6.46 MB` |

**Weak spot:** the `loading_inline` element state reaches only `40.0%` F1. It needs more training examples.

<a id="qa-loop"></a>

### The 4-layer QA loop

The [4-layer QA loop](../examples/hybrid-qa-loop/run.mjs) runs the whole stack in one script. One recorded run, every check passed, **`0` LLM tokens**:

| Layer | What happened | Time |
|---|---|---:|
| **1. DOM fast path** (Playwright) | `getByRole` click opens the dialog | `58.7 ms` click |
| **2. Modal guard** (`uilens`) | `46` occluded controls suppressed, `7` actionable, dialog closed and confirmed | `184.1 ms` step (`36.5 ms` observe) |
| **3. `<canvas>`** (`uilens` + rules) | `8/8` nodes, `0` wrong clicks | `427 ms` board |
| **4. Fallback and flywheel** | `needsFallback` frame saved as a hard negative for the next compile | `128.4 ms` step |

> [!NOTE]
> Layer 4 stops at the VLM hook: the run handed off 1 frame and made `0` VLM calls. A real fallback adds that model's time and tokens.

### Measurement scope, screen states and weak spots

- `24.6 ms` is the median Node pipeline (`preprocess + ORT + decode`); `14.7 ms` is ORT alone. F1 uses IoU ≥ 0.50.
- `webapp-lens` has `1.62M` parameters and trained for 1,200 steps on 320 frames in ~2.5 min (MPS).
- Screen-state F1 is `100.0%` over the 5 states present in the test split: `modal_dimmed`, `toast_visible`, `error_banner`, `embedded_canvas`, `empty_state`. `loading_global` had `0` positive examples.
- 12-role accuracy is `99.85%`, counted on IoU-matched detections only.
- `loading_inline` scores `26.1%` precision and `85.7%` recall, so its errors are mostly false alarms.
- The 40 frames come from 4 unseen seeds.

### When a plain Playwright script is still better

Unseen seeds `30000–30009`, `benchmarks/compare-e2e.mjs`:

| Scenario | Playwright script, no AI | `uilens`, warm | Takeaway |
|---|---|---|---|
| Standard DOM click | **45.0 ms**, `10/10` | 70.6 ms, `10/10` (`34.0` screenshot + `31.3` observe + `4.4` click) | Keep your selectors |
| Behind-modal controls | `444/484` report `isVisible() === true`; a real `click()` is rejected by its hit test on 10/10 | **`441` suppressed**, **`0/462`** behind-modal FP, `67/69` foreground controls found | The lens filters before planning |
| DOM-less `<canvas>`, `960×640` | `0/10`, `0` DOM elements | **`10/10`**, `0` wrong, `423.3 ms`/board, `0` tokens (`6/10`, `0` wrong at `1280×720`) | Pixels are the only option |

### Python and TypeScript parity, sub-lens routing

- **Parity:** `59/59` detections match 1:1 (`100%`) between `PIL + ORT` and `sharp + onnxruntime-node`. Max center difference `0.04 px`, max screen-state score difference `0.000024`.
- **Sub-lens routing:** on `embedded_canvas` frames, `webapp-lens` calls `canvas-lens` automatically (`58.9 ms` combined). That lens only trained on full-screen boards, so 3 of 4 embedded widgets still return `needsFallback: true` until embedded crops are added to training.

<a id="multiflow-qa"></a>

## 24-step multi-flow QA: what adds up over a session

Per-screen numbers hide what a long session costs. [`bench-multiflow-qa.mjs`](../benchmarks/bench-multiflow-qa.mjs) walks one scripted journey through `PulseBoard v1` at `1280×720` on seed `9009`, which the lens never saw. It covers the board, a task dialog, settings, billing, a sync error, an embedded `<canvas>` flow, an empty report, a dark compact theme and inline loading. Every observer reads exactly the same 24 states.

| 24 steps, 4 of them with a modal | Playwright ARIA AI mode | `uilens` MCP, CPU | `uilens` MCP, CoreML | `uilens` SDK, CPU |
|---|---:|---:|---:|---:|
| Cumulative tokens (`o200k_base`) | `33,961` | **`15,457`** | `15,453` | **`0`** |
| Behind-modal controls leaked | `108/108` | **`0/108`** | **`0/108`** | **`0/108`** |
| Reading time, warm | **`113 ms`** | `1,260 ms` | `565 ms` | `1,182 ms` |
| Reading time plus screenshots, warm | **`113 ms`** | `2,087 ms` | `1,392 ms` | `2,009 ms` |
| Reading time, first pass with model loading | – | `1,258 ms` | `1,792 ms` | `1,206 ms` |
| Embedded `<canvas>` nodes found | `0/30` | `2/30` | `2/30` | `2/30` |

`uilens` text is **`54.5%`** smaller, or `2.20×`. The gap is widest on the four modal steps, where it takes `120–178` tokens and ARIA takes `1,226–1,995`.

- **Plain DOM reads are much faster.** `113 ms` for all 24 steps is more than 10× faster than the lens on CPU. If selectors answer the question, use them.
- **The SDK got `18/24` steps exactly right.** A step counts when the picked element is the intended target and the set of screen states matches. It hit the target on `19/24`. The 6 misses:
  - two success toasts (`missing_role:toast`)
  - two embedded canvas nodes (`missing_role:node_1`, `missing_role:node_visited`)
  - the wrong button on the empty report page
  - one dialog where the target was right but the screen states were not
- **Embedded canvas is a real gap.** Only `2/30` nodes were found, because `canvas-lens` trained on full-screen boards. The `40/40` [above](#pulseboard) is for full-screen boards. In `v0.2.1`, [`subLensRoi`](#v021-roi) finds `30/30` on these frames and `119/148` to `134/148` on 24 other seeds.
- **CoreML pays off after about 43 steps.** It loses `535 ms` on the first pass and saves `696 ms` on each later one. The 43 is an estimate from those two numbers.

> [!NOTE]
> - **This scores observations, not autonomous task completion.** The script drives the browser, so a miss never derails the next step.
> - Tokens count only the returned text: no prompts, tool definitions, image tokens or agent replies.
> - Warm times add up the median of 3 repeats per step. They leave out clicks, navigation and connection setup. The screenshots take `827 ms` in total.
> - "Leaked" means the control is listed with a reference an agent could use, not that a click on it would land. Cards and chips are not counted.
> - SDK targets are fixed visual rules, such as "rightmost button in the header", written before the page is read. Expected labels are used only for scoring.
> - One journey, one seed, one viewport.

<a id="drift-resume"></a>

## UI redesign drift and `--resume` recovery

What happens to a lens when the whole app is redesigned? `PulseBoard v2` (`?version=v2`) keeps the content and actions of `v1` and changes how it all looks: a new palette, top navigation instead of the sidebar on wide screens, and restyled cards, tabs, dialogs and toasts. [`bench-drift-resume.mjs`](../benchmarks/bench-drift-resume.mjs) scores the `v1` lens on both designs, then continues training from its checkpoint for 240 steps.

**This table is the `v0.2.0` baseline:** one training seed, the `global` schedule, and the last step exported (`last.pt`). For `best.pt` over 3 seeds and the new `local` schedule, see the [`v0.2.1` comparison](#v021-resume).

| Lens | `v2` F1 | `v2` role accuracy | `v2` screen-state F1 | `v2` behind-modal FP | `v1` F1 | Training, wall time |
|---|---:|---:|---:|---:|---:|---:|
| `v1` lens, unchanged | `0.646` | `87.5%` | `0.907` | `7/309` | **`0.963`** | – |
| `--resume` on 60 `v2` frames only | **`0.891`** | `98.0%` | `0.994` | `4/309` | `0.859` | `53.5 s` |
| **`--resume` on 60 `v2` + 24 `v1` frames** (`v0.2.0`, `global`) | `0.880` | **`98.0%`** | **`1.000`** | **`3/309`** | `0.939` | **`51.5 s`** |

- **Mix in some old frames.** Training on `v2` alone scores about `0.01` higher on `v2` and costs `0.104` on `v1`. With 24 replayed `v1` frames the loss is only `0.024`. This is the version we quote.
- **It recovers most of the drop, not all of it.** `0.880` is still below the original `0.963`. Recall on `v2` goes from `51.5%` to `82.8%`, and precision from `86.6%` to `94.0%`.
- **What stays weak on `v2`:** spinners (`0.553` F1), toasts (`0.556`), the `loading_inline` state (`0.667`), the dialog close button (`0.700`) and the `active_selected` state (`0.729`).
- **Nothing to change at runtime.** The new lens has the same `1,618,362` parameters and the same `6.46 MB` ONNX size.

> [!NOTE]
> - **`51.5 s` is the training command from start to exported ONNX** on Apple Silicon MPS, `45.4 s` of it training. It leaves out capturing the new frames and checking their labels.
> - Validation used 12 more labeled `v2` frames (seed `8005`), so the full set is 72 new screenshots. Test scores were never used to pick a checkpoint. Both runs export their last step.
> - `v1` is scored on 40 frames and `v2` on 48 frames from other seeds, so part of the drop is sampling variation.
> - One redesign, one training seed. `PulseBoard` labels itself through its DOM. An app labeled some other way needs its labels first.
> - `--resume` needs a training checkpoint (`best.pt` or `last.pt`). The lenses in Release `v0.2.0` ship without one, so [compile the demo lenses](#reproduce) first.
> - Latency in this report (`41.0 ms` Node median on `v1`) was measured with sub-lens frames included and in a separate run. Use the [`PulseBoard` table](#pulseboard) for speed.

<a id="v021-upgrades"></a>

## v0.2.1 upgrades: ROI routing, INT8 PTQ, raw/skipIdentical, and local resume

[`bench-v021-upgrades.mjs`](../benchmarks/bench-v021-upgrades.mjs) compares each new option with what it replaces, on the same frames. It ran on Apple Silicon with 4 CPU threads, Node 22.19.0 and `onnxruntime-node` 1.31.1. The machine was also doing other work (1-minute load average `5–13`), so compare times within a table, not with other sections.

<a id="v021-roi"></a>

### Embedded `<canvas>`: `subLensRoi` and `subLensRoiMinSize`

By default the sub-lens sees the whole screenshot, so an embedded canvas reaches it smaller than anything it trained on. `subLensRoi` crops to the canvas. `subLensRoiMinSize` also pads the crop so that nodes keep their training size. A node counts as found when the role is right and the center lies inside the painted circle.

| `PulseBoard` with an embedded `NodeTrail` canvas | Whole screenshot | `subLensRoi` | `subLensRoi` + `subLensRoiMinSize` |
|---|---:|---:|---:|
| **24 unseen seeds (`9100–9123`)**, nodes found | `70/148` (`47.3%`) | `119/148` (`80.4%`) | **`134/148` (`90.5%`)** |
| ↳ `1280×720`, 8 seeds | `0/48` | **`43/48`** | `42/48` |
| ↳ `1024×640`, 8 seeds | `26/50` | `40/50` | **`47/50`** |
| ↳ `390×844`, 8 seeds | `44/50` | `36/50` | **`45/50`** |
| Precision, 24 seeds | `84.3%` | `92.3%` | **`92.4%`** |
| Center error, median / max | `0.48 / 1.13 px` | `0.54 / 2.91 px` | **`0.41 / 1.19 px`** |
| `observe()` with both lenses, p50 / p95 | **`46.9 / 54.7 ms`** | `59.6 / 68.0 ms` | `62.1 / 69.6 ms` |
| **Seed `9009`**, the 5 canvas frames of the [24-step session](#multiflow-qa) | `2/30` | **`30/30`** | `27/30` |

- **Quote the 24 seeds, not seed `9009`.** `2/30 → 30/30` is one journey at one viewport. On that seed the minimum size does slightly worse, `27/30`: all 30 nodes are located, but 3 get the wrong role.
- **A plain crop can make things worse.** On `390×844` it falls from `44/50` to `36/50`. The canvas already fills most of a phone screen, so cropping enlarges the nodes to `46 px` in the model's input. The sub-lens trained on `32–38.7 px`. The minimum size brings them back to `38 px` and the result to `45/50`.
- **The minimum size here is `[775, 775]`,** worked out from node sizes alone, before any scoring. If your embedded canvas is drawn at the same size as in training, use the size of the training images. You can store it in `lens.json` with `--sub-lens STATE=DIR@WxH`.
- **It costs about `15 ms`** per frame at the median, and your code has to know where the canvas is, for example from `getBoundingClientRect()`.

<a id="v021-input"></a>

### Raw pixels and `skipIdentical`

Wall time of `await engine.observe(input)`. Every input format gave the same result.

| p50 / p95 | `1024×640` | `3840×2160` |
|---|---:|---:|
| PNG | `27.3 / 32.7 ms` | `60.4 / 79.9 ms` |
| Raw RGB | `23.0 / 28.7 ms` (`1.19×`) | **`30.0 / 60.3 ms` (`2.01×`)** |
| Raw RGBA | `23.8 / 29.1 ms` (`1.15×`) | `51.6 / 66.9 ms` (`1.17×`) |
| `skipIdentical` hit, PNG | `0.07 / 0.09 ms` | `0.03 / 0.05 ms` |
| `skipIdentical` hit, raw RGB | `0.13 / 0.22 ms` | `1.07 / 1.95 ms` |
| `skipIdentical` hit, raw RGBA | `0.16 / 0.25 ms` | `1.45 / 4.22 ms` |
| 8 identical RGBA frames at once | `207.5 / 237.3 ms` | `286.0 / 300.1 ms` |
| ↳ with `skipIdentical` | **`30.8 / 41.8 ms` (`6.74×`)** | **`59.8 / 70.8 ms` (`4.78×`)** |

- **Raw pixels only help if you already have them,** for example from a video stream. Decoding a PNG yourself first saves nothing.
- **`2.01×` is raw RGB at 4K, at the median.** RGBA gains `1.17×`, and the RGB gain at p95 is `1.33×`.
- **A hit needs identical bytes.** One changed pixel, such as a blinking cursor, runs the model again. With 8 frames at once, the model runs once instead of 8 times. The option is off by default in the SDK and CLI, and on in the MCP server.

<a id="v021-int8"></a>

### INT8 export

`--quantize int8` with 64 calibration frames from the training split. Scores are on the 40 test frames of each app.

| Lens | Size | Control F1 | Behind-modal FP | ONNX, p50 / p95 | `observe()`, p50 / p95 |
|---|---:|---:|---:|---:|---:|
| `webapp-lens`, FP32 | `6.46 MB` | `0.963` | `1/186` | `18.7 / 23.1 ms` | `27.7 / 50.3 ms` |
| ↳ **INT8 `balanced`** (default) | **`2.24 MB`** | `0.963` | `0/186` | **`12.2 / 16.6 ms`** | **`21.1 / 43.1 ms`** |
| ↳ INT8 `accurate` | `3.13 MB` | `0.960` | `1/186` | `13.8 / 18.4 ms` | `22.9 / 45.1 ms` |
| `rive-lens`, FP32 | `6.46 MB` | `0.984` | `2/198` | `19.9 / 26.3 ms` | `27.9 / 34.2 ms` |
| ↳ **INT8 `balanced`** (default) | **`2.24 MB`** | `0.985` | `1/198` | **`13.3 / 18.2 ms`** | **`21.7 / 27.2 ms`** |
| ↳ INT8 `accurate` | `3.10 MB` | `0.986` | `0/198` | `15.5 / 21.7 ms` | `23.6 / 29.6 ms` |

- **Read the F1 as equivalent, not better.** Every INT8 score is within `±0.004` of FP32, which is noise on 40 frames. `accurate` did not beat `balanced` on the web lens, so start with `balanced`.
- **The model runs about `1.5×` faster, the whole `observe()` about `1.3×`,** because decoding and resizing the image stay the same.
- **Check the report for your own lens.** Test role accuracy and screen-state F1 did not change, but on the 40 validation frames the web lens dropped from `1.000` to `0.944` screen-state F1 at both levels. The export prints this comparison and does not fail on a loss.
- **INT8 always runs on the CPU.** CoreML leaves about 115 of its operators to the CPU, so `execution: "coreml"` falls back. On Apple Silicon in long loops, [FP32 on CoreML](#coreml) is faster.

<a id="v021-resume"></a>

### `--resume` with a local schedule

The same redesign and the same 60 `v2` + 24 `v1` frames as [above](#drift-resume), 240 extra steps, now with 3 training seeds per option. Each run exports its `best.pt`, picked on validation frames.

| Mean of 3 training seeds | `v2` F1 (range) | `v1` F1 (range) | Wall time |
|---|---:|---:|---:|
| `v1` lens, unchanged | `0.646` | **`0.963`** | – |
| `--adapt-schedule global` (default) | `0.880` (`0.871–0.885`) | `0.939` (`0.930–0.944`) | `43.0 s` |
| **`--adapt-schedule local --reset-optimizer`**, `--lr 1.5e-3` | **`0.916`** (`0.904–0.923`) | `0.909` (`0.894–0.917`) | `44.2 s` |
| `--adapt-schedule local --reset-optimizer`, `--lr 3e-4` | `0.890` (`0.882–0.903`) | `0.934` (`0.926–0.941`) | `42.8 s` |

- **It is a trade, not a free win.** `local` with the higher learning rate gains `0.036` on the new design and loses `0.030` on the old one. Its `v1` screen-state F1 also drops, to `0.956–0.985`. Use it when the old design is going away. Keep `global` or `--lr 3e-4` when both must keep working.
- **The schedule does not make training faster.** The [`v0.2.0` run](#drift-resume) took `51.5 s`. Both schedules now take `43–44 s`, because `v0.2.1` runs `validate()` in batches on MPS.
- **Still one redesign.** The three seeds show training noise, not how other redesigns behave.

<a id="ui-base"></a>

## Cross-app pretraining (UI-Base)

`uilens-pretrain` trains the backbone, FPN and box heads on several apps. `uilens-train --init-from` then starts a lens from those weights instead of ImageNet. This section compares the two starts on four apps that the pretraining never saw. Unreleased: it is on the development branch, not in `v0.2.1`.

- **Pretraining:** the `train` splits of six demos in this repo (`canvas`, `studio`, `map-booking-clean`, `mobile-canvas`, `rive-demo`, `webapp`), 900 steps at batch 4, `79.3 s` of training on an M1 Max with MPS. It starts from ImageNet itself. The demos are Apache-2.0, except for three MIT `.riv` files in `rive-demo` ([licenses](../demos/rive-demo/NOTICE.md)).
- **Splits:** training frames that share a `screenGroup`, an identical image (SHA-256) or a near-duplicate screen with a `val` or `test` frame were removed. After that, no test image and no test screen group is left in `train`.
- **Runs:** 3 paired seeds (`17`, `29`, `43`) at batch 8 and `--lr 3e-4`. In the few-shot runs the seed also picks the frames. Both starts get the same frames, steps and seed, and each run keeps the checkpoint with the best `val` score.
- **Scores:** strict F1 (IoU ≥ 0.50 and the right role) at a fixed threshold of `0.35`, on the test split. "Calibrated" uses the threshold picked on `val`. Android has only 2 `val` frames, too few to calibrate, so both columns are the same there.

### Few labeled frames

Means of 3 seeds, ImageNet → `UI-Base`. "Seeds" counts the seeds where `UI-Base` has the higher strict F1.

| App, training frames / steps | Strict F1 | Change | Seeds | F1 at IoU ≥ 0.75 | Calibrated strict F1 |
|---|---:|---:|---:|---:|---:|
| iOS Settings v2, 30 / 300 | `0.2790 → 0.7925` | **`+51.35 pp`** | `3/3` | `0.2704 → 0.7340` | `0.2842 → 0.7755` |
| Android Settings, 20 / 300 | `0.3732 → 0.5295` | **`+15.63 pp`** | `3/3` | `0.2680 → 0.3457` | `0.3732 → 0.5295` |
| Excalidraw, 20 / 400 | `0.5899 → 0.6010` | `+1.11 pp` | `3/3` | `0.4982 → 0.5243` | `0.5838 → 0.6041` |
| Excalidraw, 40 / 400 | `0.6852 → 0.6848` | `-0.05 pp` | `2/3` | `0.6246 → 0.6211` | `0.6963 → 0.6862` |
| Carbon Storybook, 40 / 600 | `0.1484 → 0.1369` | `-1.15 pp` | `1/3` | `0.0000 → 0.0258` | `0.1792 → 0.1844` |

### All training frames

| App, training frames / steps | Strict F1 | Change | Seeds | F1 at IoU ≥ 0.75 | Calibrated strict F1 |
|---|---:|---:|---:|---:|---:|
| Excalidraw, 70 / 400 | `0.7050 → 0.7180` | `+1.29 pp` | `2/3` | `0.6437 → 0.6738` | `0.7326 → 0.7305` |
| Android Settings, 43 / 450 | `0.7304 → 0.7939` | `+6.36 pp` | `1/3` | `0.4881 → 0.5401` | `0.7304 → 0.7939` |
| iOS Settings v2, 45 / 600 | `0.8467 → 0.8514` | `+0.47 pp` | `1/3` | `0.8063 → 0.8039` | `0.8596 → 0.8432` |
| Carbon Storybook, 112 / 600 | `0.2050 → 0.1365` | **`-6.85 pp`** | `1/3` | `0.0636 → 0.0395` | `0.2286 → 0.1787` |

- **It helps most on native mobile with few frames and a short run.** Both Settings apps improve on every seed there.
- **The big iOS gain is mostly a faster start.** With 45 frames and 600 steps, ImageNet catches up: `0.8467` against `0.8514`, and it wins 2 of 3 seeds. That run has both more frames (30 → 45) and more steps (300 → 600), and the two effects were not measured separately. Read `+51.35 pp` as what you save on a small budget, not as a better final lens.
- **The full Android gain comes from one seed.** Seed 17 goes from `0.6258` to `0.8325`. The other two are slightly lower with `UI-Base`.
- **Excalidraw barely changes,** and the calibrated score is slightly lower on 40 and 70 frames.
- **Carbon Storybook gets worse** on all its frames. Each story shows one isolated component, unlike the full screens in the demos. Both starts score low here, and seeds vary a lot: with 40 frames `UI-Base` scores `0.2857`, `0.1250` and `0.0000`. The test split has only 41 boxes.

**So `--init-from` is opt-in, and ImageNet stays the default.**

### What was tried and dropped

One seed (`17`), strict F1 at `0.35`. The first table uses the frames and steps of the few-shot table, at batch 8:

| Start | iOS v2, 30 | Android, 20 | Excalidraw, 40 | Carbon, 40 |
|---|---:|---:|---:|---:|
| ImageNet | `0.3014` | `0.2714` | `0.6922` | `0.1509` |
| `webapp` demo only (900 steps), `geometry` | `0.7931` | `0.5658` | `0.6791` | **`0.3448`** |
| Six demos, `trunk` | `0.8108` | `0.4865` | `0.7054` | `0.1132` |
| **Six demos, `geometry`** (`UI-Base`) | **`0.8571`** | **`0.6211`** | **`0.7055`** | `0.2857` |

- **`geometry` is the default scope.** Loading the box heads as well as the trunk adds `17.25 pp` on Carbon, `13.46 pp` on Android and `4.63 pp` on iOS. On Excalidraw strict F1 is level, and F1 at IoU ≥ 0.75 rises by `0.87 pp`. A likely reason is that box sizes carry over between apps, so a few frames do not have to teach them again.
- **Six demos beat `webapp` alone** on iOS, Android and Excalidraw. On Carbon `webapp` alone is better at `0.35`, and six demos are better with calibrated thresholds (`0.3279` against `0.3175`).

Three more ideas lost in an earlier, shorter round: batch 4, 400 steps on Excalidraw and Carbon, 250 on Android and iOS. Its scores cannot be compared with the tables above.

- **A separate role head per demo**, instead of one shared "control" heatmap. With `geometry` it was worse on all four apps: `0.7544 → 0.2778` on iOS, `0.4571 → 0.2857` on Android, `0.6651 → 0.6245` on Excalidraw and `0.0400 → 0.0000` on Carbon.
- **A lower learning rate (`0.3×`) for the pretrained backbone and FPN.** With `trunk`, Excalidraw fell from `0.6690` to `0.4628`, below ImageNet at `0.6420`. Carbon fell from `0.0400` to `0.0000`, where ImageNet also scored `0.0000`.
- **Only the five `<canvas>` demos, without `webapp`.** With `trunk` it never beat ImageNet: `0.2308` against `0.2466` on iOS, `0.6147` against `0.6420` on Excalidraw, and equal on Android and Carbon.

### ONNX check

Two seed 17 pairs from the few-shot table, exported to FP32 and INT8 and scored on the same test frames with ONNX Runtime on the CPU:

| Lens | Strict F1, FP32 → INT8 | F1 at IoU ≥ 0.75, FP32 → INT8 | ONNX median, FP32 → INT8 |
|---|---:|---:|---:|
| Excalidraw 40, ImageNet | `0.6922 → 0.6805` | `0.6487 → 0.6389` | `21.12 → 12.29 ms` |
| Excalidraw 40, `UI-Base` | `0.7055 → 0.6931` | `0.6571 → 0.6601` | `21.21 → 13.07 ms` |
| iOS v2 30, ImageNet | `0.3014 → 0.3014` | `0.3014 → 0.2466` | `17.65 → 9.78 ms` |
| iOS v2 30, `UI-Base` | `0.8571 → 0.8403` | `0.8235 → 0.7899` | `16.75 → 10.40 ms` |

Every lens is `6.46 MB` in FP32 and `2.24 MB` in INT8, because the start changes the weights and not the network. The FP32 scores match PyTorch. INT8 costs up to `1.68 pp` of strict F1 and up to `5.48 pp` at IoU ≥ 0.75.

> [!NOTE]
> - **Small tests.** The test splits have 9 iOS, 15 Android, 20 Excalidraw and 19 Carbon frames. Three seeds show training noise, not how other apps behave.
> - **The choice of `geometry` and the few-shot table share data.** The batch 8 comparison used the same test frames, and its seed 17 runs are also the seed 17 runs of the few-shot table, except for Excalidraw with 20 frames. On the other two seeds alone, Android gains `8.62` and `3.29 pp`, and iOS gains `51.77` and `46.70 pp`.
> - **One pretraining run,** with seed 0. How much `UI-Base` itself varies was not measured.
> - **These are short runs,** made to compare two starts. Do not compare them with the lenses in other sections.
> - iOS Settings ran in the Simulator and Android Settings in an emulator.
> - The captured target apps and the comparison scripts are not in the repo. The [pretraining commands](../trainer/README.md#pretraining-on-other-apps) are.

<a id="rive-harborlight"></a>

## Rive interactive state machines: `Harborlight`

`Harborlight` ([`demos/rive-demo`](../demos/rive-demo)) is a radio control panel where every control is a real `.riv` state machine drawn by `@rive-app/canvas` `2.61.0`: a player, star rating, night-light switch, tabs, checkboxes, buttons and a dialog. Layout, theme, sizes and states change with the seed.

### Reading 40 unseen screens

| | `ariaSnapshot` | `ariaSnapshot`, `semanticsMode` on | `uilens`, CPU | `uilens`, CoreML |
|---|---:|---:|---:|---:|
| Controls found | `0/373` | `0/373` | **`371/373`** | **`371/373`** |
| F1 at threshold `0.2` | – | – | **`0.991`** | **`0.991`** |
| F1 at the default `0.35` | – | – | `0.984` | `0.984` |
| Role / state accuracy | – | – | `100%` / `98.7%` | `100%` / `98.7%` |
| ONNX, p50 / p95 | – | – | `20.4 / 25.5 ms` | **`3.9 / 4.9 ms`** |
| PNG to elements, p50 / p95 | – | – | `28.2 / 32.6 ms` | `11.3 / 15.1 ms` |
| Tokens per screen, median | `67` | `67` | `0` SDK · `277` MCP | `0` SDK · `277` MCP |

At `0.2`, precision is `98.7%` and recall `99.5%`. At `0.35` they are `99.2%` and `97.6%`. All `40/40` screens got the right set of screen states. State accuracy covers `disabled` and `active_selected` on matched controls. The lens trained on 320 frames for 2,000 steps in `4.4 min` on MPS, with labels from the demo's ground-truth hook.

### Operating it live

Ten fresh screens (seeds `90000–90009`), 7 steps each: play, rate, night light on, switch tab, tick a checkbox, open the save dialog, confirm. The lens picks each click. The script then reads the Rive state machine to see whether the right input changed.

| | CPU | CoreML |
|---|---:|---:|
| Steps confirmed by Rive | **`65/70`** | **`65/70`** |
| Tasks with all 7 steps right | `5/10` | `5/10` |
| Time per task, median | `3.79 s` | `3.54 s` |

**What failed:** 5 steps, one in each of 5 tasks, and the same ones on CPU and CoreML. Three of the 5 were "tick a checkbox": the lens clicked, but no checkbox changed. In the other two it never found a target, once for a tab and once for the dialog's confirm button. A task goes on after a failed step.

> [!NOTE]
> - **Rive can expose controls itself.** The runtime's `semanticsMode` builds an accessibility overlay. It is experimental, opt-in and off by default, and it needs `.riv` files authored with semantic data. None of the files here have any, so turning it on still exposed `0/373`. A file that has it would show its controls, and then you should use them.
> - **The threshold is tuned.** `0.2` gave the best F1 on the validation frames. Without tuning, expect the `0.35` row.
> - **This is the third set of task seeds.** Earlier trial runs used seeds from `60000` and `70000`. `90000–90009` were new when this ran.
> - **Same app, other seeds.** This does not show how the lens does on Rive files it never trained on.
> - Task times include Rive's own animations, up to `1.25 s` for the night light.
> - Capture and benchmark launch full Chromium (`channel: "chromium"`), not Playwright's default headless shell.
> - **Licenses:** the demo code and the `controls-*.riv` files are Apache-2.0. The player, rating and switch files are unmodified MIT files from Rive's own repositories. Sources and hashes are in [`NOTICE.md`](../demos/rive-demo/NOTICE.md).

<a id="native-android"></a>

## Native Android

### `Pixel 9`, Android 15

Stock Settings on an Android 15 `Pixel 9` emulator (`1080×2424`), using only `adb`.

![Native Android: adb uiautomator dump vs Claude Sonnet 5.6 vs uilens](./assets/android-lens-demo.png)

*Live detections on an unseen Storage screen. Same architecture as the web lens, trained separately.*

| 5 live screens, median (`Pixel 9`, Android 15, `1080×2424`) | Latency | Tokens (`o200k_base`) | Label text |
|---|---:|---:|:---:|
| `adb uiautomator dump` | `2,221 ms` | `6,382` raw XML · `710` compact · **`166`** control list | ✅ |
| **`adb screencap` + `uilens`** | **`204 ms`** (`176` + `28`) | **`186`** (`34.3×` under raw, `3.8×` under compact) | ❌ |

On 15 frames from 3 held-out Settings categories, the lens reaches **`87.8%` control F1**: `97.7%` precision, `79.6%` recall, `97.7%` role accuracy. `adb screencap` is now the slow part, not the model.

That is **`10.9×`** faster than `adb uiautomator dump` (`204 ms` vs `2,221 ms`).

<a id="mobile-stack"></a>

### Pairing with mainstream mobile stacks (`Maestro`, `agent-device`, `Appium` / `Mobile MCP`)

On Web, `uilens` pairs with Playwright. On mobile, mainstream E2E and agent tools (`Maestro`, `Appium`, `Mobile MCP`, `callstack agent-device`) read Android's accessibility tree (`UiAutomation`). Measured live on the same 5 stock Settings screens (`Pixel 9 Pro XL` emulator, Android 16, `1344×2992`, `benchmarks/bench-mobile-stack.mjs`):

| Mobile stack (live median) | Latency | Tokens (`o200k_base`) | Label text | Custom / `<canvas>` views |
|---|---:|---:|:---:|:---:|
| **`Maestro 2.11.0`** (`hierarchy --no-reinstall-driver --compact`, warm)* | `3,134 ms` | `4,766` | ✅ | ❌ |
| **`adb uiautomator dump`** (cold XML; Appium / Mobile MCP baseline) | `2,030 ms` | `7,249` raw · `205` controls | ✅ | ❌ |
| **`callstack agent-device 0.22.0`** (`snapshot -i`, persistent helper) | `278 ms` | `234` | ✅ | ❌ |
| **`adb screencap -p` + `uilens`** (`6.46 MB` CPU ONNX, `31.3 ms` observe) | **`258 ms`** (`224` + `31`) | **`186`** | ❌ | ✅ |
| **`scrcpy` stream + `uilens`** (persistent H.264, [`android-stream.mjs`](../benchmarks/lib/android-stream.mjs)) | **`18.4 ms`**, frame already in memory | not measured | ❌ | ✅ |
| **`agent-device screenshot` + `uilens`** (drop-in visual fallback) | `406 ms` (`374` + `31`) | **`186`** | ❌ | ✅ |

*\*`Maestro` timing includes its JVM CLI startup + driver round-trip on Settings main; persistent accessibility helpers like `agent-device` (`278 ms`) avoid cold dump overhead while keeping text labels. Because `uilens` never attaches to Android's exclusive `UiAutomation` slot, it coexists cleanly with `agent-device` or `Maestro` and covers custom/canvas views where accessibility trees come back empty.*

**The model was never the slow part.** `224.5 ms` of the `258 ms` one-shot path (87%) is `adb screencap` encoding and moving a PNG. A persistent `scrcpy-server` H.264 stream keeps the newest frame in memory, which removes that cost and leaves only the lens: **`18.4 ms` median, `0.10 s` for 5 screens**. That is **`15.1×`** faster than an `agent-device` snapshot, **`110×`** faster than `adb uiautomator dump` and **`170×`** faster than `Maestro 2.11.0`.

> [!NOTE]
> **What `18.4 ms` covers:** reading a settled screen whose frame is already decoded. It leaves out the stream's own delay. After a tap, the next state took `274 ms` (median) to be confirmed on the stream in the live [`PulseFlow Mobile` run](#guided-wayfare) (`440 ms` in `Wayfare`). Stream frames are also small (`288×640`): on the 4 screens both runs share, the lens found 1–2 fewer elements than from a full PNG. The fifth stream screen was Wireless instead of scrolled Settings.

On stock Settings the accessibility tree is complete, so start with `agent-device`: a snapshot takes `278 ms` and keeps the text. An app that draws its own map, chart or editor can leave that tree empty.

### Limits of the mobile tests

> [!IMPORTANT]
> - **There is no OCR.** When the label decides the action, pair `agent-device snapshot -i` (or a `uiautomator` dump / light OCR pass) with `uilens`.
> - **The win is latency & custom-view coverage, not minimum tokens.** A stripped control list is smaller (`166` vs `186`) and `agent-device` (`278 ms`, `234` tok) keeps labels on standard native views.
> - **Labels came from `uiautomator`,** so F1 shows how well pixels reproduce the dump, not whether `uilens` beats it. It misses about 1 in 5 labelled controls.
> - **This is a small test:** stock Settings plus two canvas demos in one APK, all on emulators, and live Settings screens may overlap with training pages. Flutter, games and ordinary WebView pages were not benchmarked.

### Single-step comparison with a VLM, and training details

| 5 of the 15 `Pixel 9` test frames | Median latency | VLM tokens | Result |
|---|---:|---:|---|
| `claude-sonnet-5-6` (`effort: low`) | `1,007 ms`, API only (a device adds ~`176 ms` for the screenshot) | `1,535` (`1,520` in + `15` out) | `5/5` taps on the control **named in the prompt** |
| **`uilens`** | **`49.8 ms`**, observe only (**~20× faster**) | **`0`** | `5/5` target **boxes detected** (IoU ≥ 0.5), not chosen by label |

**These are different tasks.** The VLM matched a label. `uilens` only found that control's box.

The lens trained on 43 of 60 captured frames for 1,000 steps in **3.3 min** (Apple Silicon MPS). The `1.62M`-parameter model adapts its stride-32 canvas to `288×640` with no trainer or runtime changes. Center-hit F1 is `87.8%` and the median observe time on test frames is `44.1 ms`.

Custom-drawn, WebView, Flutter and game screens stay readable as pixels where `uiautomator` stalls or returns no useful tree, but they need labels from the [`<canvas>` path](../README.md#zero-hand-labeling).

<a id="native-ios"></a>

## Native iOS (Simulator)

Measured live on an `iPhone 17` Simulator (iOS 27.3, `1206×2622`) on Apple Silicon with 4 CPU threads. Nothing here ran on a physical iPhone.

### The iOS lens

| `ios-lens` | |
|---|---|
| Capture | `80` live Settings frames, light and dark, across 13 sections. Split by section: `63` train, `6` val, `11` test |
| Labels | `845` controls, `0` drawn by hand: `459` menu items, `113` toggles, `103` icon buttons, `81` buttons, `40` text inputs, `29` cards, `20` links. `69` are `active_selected`, `7` are `disabled` |
| Training | 1,200 steps in `3m 26s` on Apple Silicon MPS |
| Model | `6.46 MB` ONNX, `1,618,362` parameters, opset 17, PyTorch-to-ONNX max difference `6.9e-5` |
| Validation, best checkpoint | control F1 `0.739` (`89.5%` precision, `63.0%` recall), `97.1%` role accuracy, on 6 frames |
| **Test, 11 frames** | control F1 **`0.7845`** (`94.67%` precision, `66.98%` recall), `100%` role accuracy |
| Latency on those test frames | `17.77 ms` median ONNX, `31.06 ms` p95 (4 CPU threads, 55 runs) |

This is a weaker lens than the web or canvas ones: it misses about 1 in 3 labeled controls. When it does report one, it is usually right: `71` correct, `4` false, `35` missed.

| Role in the test frames | Found | Precision |
|---|---:|---:|
| `menu_item` | `54/68` | `93.1%` |
| `icon_button` | `13/16` | `100%` |
| `card` | `2/2` | `100%` |
| **`text_input`** | **`2/20`** | `100%` |

<a id="ios-text-input"></a>

**`text_input` was mostly a labeling error.** It causes `18` of the `35` misses. When we ran the lens on these frames again, it found both real search bars (`2/2`). The other `18` boxes (`0/18`) are all the read-only value `설정 안 됨` ("Not Set") at the end of a row. The `v0.2.0` capture (`ios-tree.ts`) labeled them as inputs, and `v0.2.1` no longer does. The scores above still use the old labels. The training frames came from the same capture, so capture again and retrain before scoring again. Two search bars are too few to call text inputs reliable.

> [!NOTE]
> The 11 frames all come from one section, Apps, which was kept out of training. They contain only the four roles above. Buttons, toggles and links have no test labels, and neither do element states such as `disabled` or screen states such as `modal_dimmed`. Those are untested, not passed.

<a id="ios-settings"></a>

### iOS 27.3 Settings, 5 live screens

Five stock Settings screens, `5` repeats each ([`bench-ios-stack.mjs`](../benchmarks/bench-ios-stack.mjs)). Each screen reports the median of its repeats, and this table is the median across screens, with the mean in parentheses:

| Mobile stack | Capture | `uilens` observe | Total latency | Tokens (`o200k_base`) | Label text |
|---|---:|---:|---:|---:|:---:|
| **`agent-device 0.22.0`** (`snapshot -i`) | – | – | **`199 ms`** (`198`) | `357` (`420`) | ✅ |
| **`xcrun simctl` screenshot + `uilens`** | `466 ms` (`472`) | `34.8 ms` (`34.4`) | `500 ms` (`507`) | **`237`** (`255`) | ❌ |
| `agent-device screenshot` + `uilens` | `684 ms` (`684`) | `21.3 ms` (`21.3`) | `707 ms` (`705`) | not measured | ❌ |

| Screen | `agent-device` snapshot | Tokens | `simctl` + `uilens` | Tokens | Elements found |
|---|---:|---:|---:|---:|---:|
| Settings main | `196 ms` | `331` | `507 ms` (`472` + `34.8`) | `237` | `12` |
| Settings main, scrolled | `202 ms` | `357` | `497 ms` (`464` + `33.3`) | `252` | `13` |
| General | `189 ms` | `304` | `530 ms` (`490` + `34.2`) | `202` | `10` |
| Accessibility | `202 ms` | `411` | `499 ms` (`466` + `35.0`) | `203` | `10` |
| Camera | `199 ms` | `697` | `500 ms` (`466` + `34.8`) | `381` | `20` |

**Start with `agent-device` here.** It is `2.5×` faster and keeps the text labels. `uilens` returns 34% fewer tokens, but only roles, states and coordinates. As on Android, the model is not the slow part: `simctl` takes `466 ms` of the `500 ms`.

> [!NOTE]
> - **These screens are not unseen.** Main, General and Camera are sections the lens trained on, and Accessibility is the validation section. Read this table as latency and size, not accuracy.
> - `agent-device` screenshots default to `402×874`, while `simctl` saves the full `1206×2622`. That is why observe takes `21.3 ms` on one and `34.8 ms` on the other.
> - The training frames were captured with Settings in Korean, and the benchmark report does not record the language. `agent-device` tokens depend on label text, so do not compare its `357` directly with the `234` on Android.
> - `agent-device` times include its own CLI startup but not `npx`. `Maestro` was not measured on iOS.

<a id="ios-wayfare"></a>

### Guided `Wayfare` in live iOS 27.3 Safari

The same `<canvas>` ride as [on Android 16](#guided-wayfare): seed `50001`, 7 taps, next control in amber. `uilens` reads each `simctl` screenshot and `agent-device press` taps ([`bench-ios-wayfare-live.mjs`](../benchmarks/bench-ios-wayfare-live.mjs)). It uses the guided `Wayfare` lens, not `ios-lens`.

| Stack | What it returns | Canvas controls | Outcome |
|---|---|---:|---|
| `agent-device 0.22.0` (`snapshot -i`) | `15` nodes in `680 ms`, none of them a canvas control | `0 / 7` | ⚠️ Needs a VLM fallback |
| **`simctl` + `uilens` + `agent-device press`** | roles, states, boxes | **`7 / 7`** | ✅ **`7 / 7` taps in `7.71 s`** |

| Per step, median | Time |
|---|---:|
| `simctl` screenshot | `474 ms` |
| `uilens` observe | `55.7 ms` |
| `agent-device press` | `346 ms` |
| Whole step | `877 ms` |

The run had `0` repeated and `0` wrong taps, and a separate final screenshot showed no active target left (`finalActiveCount: 0`). A loop driven by the SDK uses `0` LLM tokens. An agent reading the MCP text would get `1,715` tokens for the ride, `245` per step, before its own prompt and replies.

> [!NOTE]
> - **We changed how the page is shown, not the page.** `Wayfare` draws a `100vh` canvas, which in Safari runs behind the bottom toolbar and clips the 7th button. The unmodified page was loaded in a full-screen `100dvh` iframe so every control stayed visible.
> - This is one run on one seed. The third screenshot took `1,513 ms`, about three times the median, and that is included in the `7.71 s`.
> - Guided mode paints the next control amber, so this shows `<canvas>` coverage and speed on iOS, not that the lens knows what a control is. No VLM was run here.

[Reproduce both runs](#reproduce-ios).

<a id="coreml"></a>

## CoreML on Apple Silicon

Every other number on this page is from the CPU, which stays the default everywhere, including the MCP server. `execution: "coreml"` in `UiLensEngine.load()`, `--execution coreml` in both CLIs, or `UILENS_EXECUTION=coreml` for the MCP server turns CoreML on.

Measured with [`bench-coreml.mjs`](../benchmarks/bench-coreml.mjs) on Apple Silicon with macOS 27.2.1, Node 24.22.1 and `onnxruntime-node` 1.31.1. CPU (4 threads) and CoreML alternate in random order for 100–120 runs over the test frames, with other apps open. Values are p50 / p95. The break-even counts loading the lens and compiling, from the median of 5 fresh processes.

| Lens, canvas (H×W) | ONNX on CPU | ONNX on CoreML | Speedup (p50) | Whole `observe()`, p50 | First result | Break-even |
|---|---:|---:|---:|---:|---:|---:|
| `webapp-lens`, `384×640` | `19.6 / 21.5 ms` | **`3.8 / 5.0 ms`** | **`5.1×`** | `28.0 → 11.8 ms` | `64 → 548 ms` | 31 frames |
| `ios-lens`, `640×320` | `17.3 / 20.4 ms` | **`3.4 / 4.1 ms`** | **`5.1×`** | `30.5 → 17.4 ms` | `67 → 612 ms` | 43 frames |
| `map-booking-clean-lens`, `640×320` | `16.9 / 20.2 ms` | **`3.5 / 4.2 ms`** | **`4.9×`** | `23.5 → 10.1 ms` | `58 → 566 ms` | 39 frames |
| `android-lens`, `640×288` | `15.1 / 17.2 ms` | **`3.4 / 4.0 ms`** | **`4.5×`** | `26.7 → 15.3 ms` | `63 → 518 ms` | 41 frames |

- **One screenshot is slower on CoreML.** It pays off in long loops: streams, large test suites, batch checks.
- **Agents gain little.** With `1.5 s` between frames, as between MCP calls, `webapp-lens` goes from `22.0` to `7.9 ms` (`2.8×`, 12 frames each). That is about `14 ms` per call next to seconds of model time, so the MCP server does not turn it on by itself.
- **Results are close, not identical.** On all 111 test frames of these four lenses, control F1 and center F1 did not change, and `2,208` of `2,209` detections stayed within `1 px`. Scores moved by up to `0.007`, so a control right at a threshold can flip: `Wayfare Clean` accepted `110` map pins instead of `111`, still with `0` wrong.
- **One session per canvas size.** CoreML is only fast on fixed shapes, so each size compiles on its first frame, which blocks the event loop for about `0.5 s`. A lens compiles at most 4 sizes and runs any others on the CPU. No extra model files are needed.
- **The first frame of each size is checked against the CPU.** CoreML can return wrong values without an error on some macOS versions ([onnxruntime#34688](https://github.com/microsoft/onnxruntime/issues/34688)). If any output is off by more than `0.1` (or `10%` for values above 1), that size stays on the CPU. Over the 111 frames the largest difference was `0.02`. Later frames are only checked for NaN and infinite values, so measure again after a macOS or ONNX Runtime upgrade.
- **It falls back to the CPU** on Linux and Windows, or when CoreML reports an error, fails that check, takes none of the model's operators or leaves more than 32 of them to the CPU, as with INT8 lenses. `observation.execution` says what ran and `observation.coremlError` says why it was not CoreML. Over MCP they are `uilens/execution` and `uilens/coremlError` in `_meta`. A few operators (`ReduceMax`, `Concat`, `Softplus`) always run on the CPU, and a crash or hang inside CoreML cannot be caught.
- **Intel Macs cannot run `uilens` at all**, on either setting: `onnxruntime-node` 1.31.1 ships no x64 macOS binary.
- **Close the engine.** CoreML keeps about `12 MB` per session in the temp directory. `close()` and a normal process exit delete it. A process killed by a signal leaves it behind unless you handle the signal, as both CLIs do for `SIGINT`, `SIGTERM` and `SIGHUP`.

<a id="decision-matrix"></a>

## Decision matrix

| Approach | Step latency | LLM tokens | `<canvas>` | Modals, toasts, spinners | Best for |
|---|---:|---:|---|---|---|
| **Coding agent + Playwright MCP** (ARIA AI mode) | ~5 ms snapshot + LLM turn | `1,604` median, `1,962` modal | ❌ `0/40` nodes | ❌ Leaks `139/141` hidden controls | Text-heavy forms and standard DOM |
| **Frontier VLM** (`gpt-6.3-astra`, `gpt-6.2-sol`, `claude-opus-5-6`, `claude-sonnet-5-6`) | `910–3,041 ms` | `4,192–8,087` per board | ✅ `3/3`, slow: `7.7–25.1 s` per board | ⚠️ Works, but slow in tight loops | Exploring unknown apps, judgment |
| **Playwright or `agent-device` + `uilens`** | **`24–54 ms`** warm model step (~140 ms CLI cold start) | **`0`** canvas, `154` modal, `625` median | ✅ `NodeTrail` `20/20` | ✅ Behind-modal FP `0/462` and `1/186` | **Dev loop and continuous QA on your app** |
| *Playwright or Maestro script, no AI* | *45 ms DOM, 100–1,300 ms mobile* | *0* | *❌ `0/10`* | *⚠️ `isVisible()` stays true for `444/484`; `click()` is hit-tested* | *Stable regression scripts* |

A full `OpticFlow` step (screenshot, inference and click) takes `157.9 ms` (median).

The [architecture image](./assets/architecture-hybrid-stack.png) shows live lens output on an unseen frame: 7 controls kept, 40 behind the modal suppressed.

<a id="formats"></a>

## Capture and output formats

### Capture rules and the dataset format

> [!NOTE]
> Three ways to capture your own web app, and what each one can reach:
>
> - **`createPlaywrightCollector()` + `attach(page)`** captures while your existing tests run: after page loads, clicks, changed form fields, Enter and Escape. It reaches every state your tests reach, modals included. Call `collector.capture(page)` for a state you cannot afford to miss. Run with one worker and no retries, and slow the test down (`slowMo: 400`) so short states stay up long enough. See the [recipe](../examples/recipes/playwright-auto-capture.mjs).
> - **`record --url`** opens a browser window and captures while you use the app, 60 frames by default. `Alt+Shift+S` or `Ctrl+Shift+S` captures at once, for a hover or a toast.
> - **`routes`** takes `--routes`, `--routes-file` or `--storybook`. It loads and scrolls each page across 3 viewports in light and dark, and never clicks or types.
>
> All three keep the frames of one screen in the same split. If there is only one screen, its frames are divided instead. Two screens give `train` and `val` only, so evaluate with `--split val` or capture a third. `generic` still captures a single public URL.

Labels for web pages come from the DOM, open Shadow DOM and ARIA roles, with a 25-point `elementsFromPoint()` visibility test. `<canvas>` labels come from a dev-only hook, `window.__UILENS_CANVAS_GT__()`. Labeling from VLM traces is planned, not built yet. Android labels come from `adb screencap` paired with `adb uiautomator dump`. iOS labels come from `xcrun simctl io screenshot` paired with `agent-device snapshot -i --json`.

- **Web** covers `1280×720`, `1024×640` and `390×844` in light and dark. Controls outside an open dialog are tagged `occluded_behind_modal`, next to `disabled`, `active_selected` and screen states such as `modal_dimmed` and `toast_visible`. See `packages/capture/src/label-page.ts`.
- **Android** explores in light and dark, then restores your theme. It opens navigation rows only: no buttons or toggles, and risky labels are blocked. It needs an English-language device unless you pass `--no-explore`, and it refuses physical devices unless you pass `--serial`.
- **iOS** runs on a booted simulator only, never on a physical device. It explores in light and dark the same careful way, then restores your appearance setting. It needs a simulator set to English or Korean unless you pass `--no-explore`.
- **Fallback frames** are saved to `runs/hard-negatives/` by the [reference QA loop](../examples/hybrid-qa-loop/run.mjs).

Every path writes the same `dataset.jsonl`, one line per screenshot. An excerpt from the real `webapp_00179` record:

```json
{
  "id": "webapp_00179",
  "image": "images/webapp_00179.png",
  "width": 1024, "height": 640,
  "screen_states": ["modal_dimmed", "toast_visible"],
  "elements": [
    { "bbox": [717, 178, 751, 212], "role": "modal_close", "states": [], "text": "Close dialog" },
    { "bbox": [10, 54, 210, 90], "role": "menu_item", "states": ["occluded_behind_modal"], "text": "Board" }
  ]
}
```

Rare states (`--rare-aug`) are synthetic modals, toasts and button spinners, with occlusion tags. Error banners are not synthesized: `error_banner` is learned only from captured frames. New edge cases (`--resume`) warm-start from verified `needsFallback` frames. The [redesign test](#drift-resume) took `51.5 s` on 84 frames. The boxes in the [pipeline image](./assets/labeling-pipeline.png) are stored labels from a real `PulseBoard` frame: `7` clickable controls in amber, `43` behind the modal, dashed.

**Why not just use the DOM at runtime?** Do, wherever it works. It falls short on controls hidden behind a modal, one-second toasts, stuck spinners, layout overlap, surfaces with no DOM, and accessibility trees that differ between iOS, Android and web. `uilens` uses that ground truth once, at compile time, then reads only pixels.

### What an agent sees: a real modal screen in compact text

MCP `observe_screen` and CLI `--no-boxes` leave out the 4-coordinate boxes to save tokens.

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

Median size in `o200k_base` tokens: `154` on modal screens, `625` across all 40 test screens, `805` on dense screens with 40 or more elements. A closed `<canvas>` loop driven by code uses `0`.

## Reproduce

### Compile the demo lenses

```bash
node packages/capture/dist/cli.js webapp --out data/webapp --count 400
node packages/capture/dist/cli.js canvas --out data/canvas --count 400
node packages/capture/dist/cli.js studio --out data/studio --count 540

cd trainer
uv run uilens-train --dataset ../data/webapp --out ../runs/webapp-lens --preset webapp --steps 1200 --lr 8e-4 --rare-aug --sub-lens embedded_canvas=../canvas-lens
uv run uilens-train --dataset ../data/canvas --out ../runs/canvas-lens --preset canvas-nodetrail --steps 1200 --lr 8e-4 --no-rare-aug
uv run uilens-train --dataset ../data/studio --out ../runs/studio-lens --name uilens-studio --preset webapp --steps 1200 --no-rare-aug
cd ..

# One frame from the CLI, then the MCP server
node packages/runtime/dist/cli.js observe data/webapp/images/webapp_00001.png --lens runs/webapp-lens --no-boxes
node packages/mcp/dist/index.js --lens runs/webapp-lens
```

### Run the benchmarks

```bash
uv pip install --python trainer/.venv/bin/python tiktoken   # for every token count below
node examples/hybrid-qa-loop/run.mjs --out runs/hybrid-qa-report.json
node benchmarks/bench-a11y-tokens.mjs --out runs/bench-a11y-tokens.json
node benchmarks/compare-e2e.mjs --out runs/bench-e2e-comparison.json
node benchmarks/play-canvas.mjs --lens runs/canvas-lens --boards 20 --nodes 8 --mode step
node benchmarks/verify-parity.mjs runs/webapp-lens
node benchmarks/bench-coreml.mjs --lens runs/webapp-lens --dataset data/webapp --size 384x640    # Apple Silicon only
node benchmarks/bench-multiflow-qa.mjs           # 24-step session. Apple Silicon only. Writes runs/bench-multiflow-qa.json
node benchmarks/bench-drift-resume.mjs           # v1 → v2 redesign. Needs MPS, data/webapp, runs/canvas-lens and runs/webapp-lens/best.pt. Writes runs/bench-drift-resume.json
node benchmarks/bench-v021-upgrades.mjs          # v0.2.1 options, about 12 min. Needs runs/{webapp,canvas,rive}-lens with best.pt, data/webapp and data/rive-demo. `resume` also needs MPS and the bench-drift-resume.mjs output. --sections canvas,input,int8,resume runs a part. Writes runs/bench-v021-upgrades.json
(cd trainer && uv run python -m uilens_trainer.eval --lens ../runs/webapp-lens --dataset ../data/webapp --split test --out ../runs/webapp-lens/eval_test.json)
(cd trainer && uv run python -m uilens_trainer.eval --lens ../runs/studio-lens --dataset ../data/studio --split test)

# Frontier VLMs. These calls cost money.
ANTHROPIC_API_KEY=... node benchmarks/bench-vlm-canvas.mjs --provider anthropic --model claude-sonnet-5-6 --seeds 30000,30001,30002
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-studio.mjs   # Sonnet 5.6 + GPT-6.2 Sol; or --uilens-only, with no API calls
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-studio.mjs --anthropic-model claude-opus-5-6 --openai-model gpt-6.3-astra

# Android. Start an emulator first.
node packages/capture/dist/cli.js android --package com.android.settings --count 60 --out data/android
(cd trainer && uv run uilens-train --dataset ../data/android --out ../runs/android-lens --name uilens-android --preset webapp --steps 1000 --lr 8e-4 --no-rare-aug)
node benchmarks/bench-android.mjs --out runs/bench-android.json   # add --provider and --model for the VLM rows

# Mobile stack, canvas APK and scrcpy stream. Also needs scrcpy, ffmpeg and a JDK. EMU is your emulator id from `adb devices`.
node benchmarks/bench-mobile-stack.mjs --serial $EMU --agent-device "$(command -v agent-device)"
node benchmarks/capture-mobile-canvas.mjs
(cd trainer && uv run uilens-train --dataset ../data/mobile-canvas --out ../runs/mobile-canvas-lens --name uilens-mobile-canvas --preset webapp --steps 1000 --lr 3e-4 --no-rare-aug)
bash demos/android-pulseflow/build.sh && adb -s $EMU install -r runs/pulseflow-mobile.apk
node demos/mobile-canvas/server.mjs &            # serves the canvas page on port 4176
adb -s $EMU reverse tcp:4176 tcp:4176
node benchmarks/bench-android-custom-live.mjs --serial $EMU
node benchmarks/bench-android-stream-live.mjs $EMU   # run last: adds the stream results to both reports
# The Maestro and accessibility-tree rows come from running these by hand on the same screens
agent-device snapshot -i; adb -s $EMU shell uiautomator dump; maestro hierarchy --no-reinstall-driver --compact
# PulseFlow Mobile in Chromium. Add --uilens-only for no API calls.
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-mobile-canvas.mjs

# Wayfare Clean: no highlight on screen. Needs the guided dataset too, for the color filter's 39/39 check.
node benchmarks/capture-map-booking.mjs --mode clean
(cd trainer && uv run uilens-train --dataset ../data/map-booking-clean --out ../runs/map-booking-clean-lens --name uilens-map-booking-clean --preset wayfare_clean --steps 1000 --lr 3e-4 --no-rare-aug)
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-map-booking-clean.mjs   # --uilens-only makes no API calls
node benchmarks/bench-vlm-map-booking-clean.mjs --backends uilens --seeds "$(seq 50000 50044 | paste -sd, -)" --out runs/bench-wayfare-clean-45.json --traces-dir runs/wayfare-clean-45-traces   # the 19/45 sweep
(cd trainer && uv run python -m uilens_trainer.eval --lens ../runs/map-booking-clean-lens --dataset ../data/map-booking-clean --split test)
node benchmarks/record-x-2phone.mjs   # the two-phone video, from the traces above
node benchmarks/bench-wayfare-mcp-tokens.mjs --guided   # MCP text tokens. --guided also needs runs/map-booking-lens

# Guided Wayfare: map and ride booking. Uses the same APK, scrcpy and ffmpeg as above.
node benchmarks/capture-map-booking.mjs          # --mode guided is the default
(cd trainer && uv run uilens-train --dataset ../data/map-booking --out ../runs/map-booking-lens --name uilens-map-booking --preset webapp --steps 1000 --lr 3e-4 --no-rare-aug)
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node benchmarks/bench-vlm-map-booking.mjs   # --uilens-only makes no API calls
node benchmarks/bench-color-shift-fallback.mjs   # repainted highlights. Exits with 1 if the results differ from this page
node demos/map-booking/server.mjs &              # serves the map page on port 4177
adb -s $EMU reverse tcp:4177 tcp:4177
node benchmarks/bench-android-wayfare-live.mjs --serial $EMU --a11y-probe
# The race video replays these reports plus bench-mobile-stack.json. Run the agent-device and Maestro commands above on
# the Wayfare screen first, and add their results to the live report under accessibilityBaselinesLive.
node benchmarks/record-phone-races.mjs --mode wayfare-standard-vs-custom   # or --mode wayfare for the 4-phone race alone

# Harborlight: Rive state machines. Release v0.2.0 has the lens (rive-lens.tar.gz), without a checkpoint. These commands train it again.
npm install --prefix demos/rive-demo
node benchmarks/capture-rive-demo.mjs
uv run --project trainer python -m uilens_trainer.train --dataset data/rive-demo --out runs/rive-lens --preset webapp --name uilens-rive-demo --no-rare-aug --steps 2000 --lr 1e-3
node benchmarks/bench-rive-demo.mjs              # writes runs/bench-rive-demo.json

# Every image in the README and on this page, except the GIF
node benchmarks/render-assets.mjs --all
```

<a id="reproduce-ios"></a>

### Reproduce the iOS results

These commands produce the [iOS tables above](#native-ios). You need macOS with Xcode, a booted iOS Simulator and `agent-device 0.22.0`. No other `agent-device` session may be using that simulator.

```bash
# Capture stock Settings and compile an iOS lens
node packages/capture/dist/cli.js ios --udid <udid> --bundle com.apple.Preferences --out data/ios-settings --count 80 --overwrite
uv run --project trainer python -m uilens_trainer.train --dataset data/ios-settings --out runs/ios-lens --preset webapp --no-rare-aug

# Score the 11 test frames
(cd trainer && uv run python -m uilens_trainer.eval --lens ../runs/ios-lens --dataset ../data/ios-settings --split test --out ../runs/eval-ios-lens-test.json)

# Five live Settings screens. Writes runs/bench-ios-stack.json. Add --maestro to time Maestro too.
node benchmarks/bench-ios-stack.mjs --lens runs/ios-lens

# Guided Wayfare in Safari. Needs runs/map-booking-lens from the guided Wayfare step above.
node demos/map-booking/server.mjs &              # serves the map page on port 4177
node benchmarks/bench-ios-wayfare-live.mjs       # writes runs/bench-ios-wayfare-live.json
```

`<udid>` comes from `xcrun simctl list devices booted`. Both benchmark scripts use the first booted simulator unless you pass `--udid`.

### Repository layout

```text
packages/
  runtime/            CPU and optional CoreML inference, NMS, modal suppression, sub-lens routing, CLI
  mcp/                stdio MCP server: observe_screen, list_lenses
  capture/            Playwright attach(), record, routes, adb and simctl capture, automatic labels
trainer/              PyTorch trainer, rare-state augmentation, ONNX export, evaluation
demos/
  webapp-target/      PulseBoard: SaaS app with modals, toasts, spinners, embedded canvas, and a v2 redesign
  canvas-bench/       NodeTrail: DOM-less <canvas> puzzle
  canvas-studio/      OpticFlow: DOM-less <canvas> node editor
  map-booking/        Wayfare: DOM-less <canvas> map and ride-booking app
  mobile-canvas/      PulseFlow Mobile: DOM-less <canvas> phone app
  rive-demo/          Harborlight: controls drawn by Rive state machines
  android-pulseflow/  Android APK (WebView) that shows PulseFlow Mobile or Wayfare
examples/
  hybrid-qa-loop/     DOM, lens, canvas and fallback in one runnable script
  recipes/            Playwright, auto-capture, agent-device and MCP config
benchmarks/           measurements and images for the README and this page
docs/                 spec, full benchmarks, launch playbook, assets
```

The visual system is in [DESIGN.md](../DESIGN.md).
