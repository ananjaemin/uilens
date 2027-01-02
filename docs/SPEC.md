# uilens — Architecture & Contract Specification (v0.2.1)

> **Stop paying a 100B+ VLM to stare at screenshots of your own app.**
> Compile your application's UI into a 6.46 MB (FP32) or 2.24 MB (INT8) local CPU-first ONNX perception lens (~30 ms/frame, ~80 tokens/screen).

## 1. Thesis & Inspiration

`uilens` is an Apache-2.0 clean-room toolkit that applies **App-Specialized Micro-Perception ("Intentional Overfitting for QA")** to automated UI and canvas testing:

- **Inspiration & Credits**: Strongly inspired by [`minpeter/aether`](https://huggingface.co/minpeter/aether) (AetherUI v6, Apache-2.0), which proved that pure Apache-2.0 CPU-first dynamic aspect-ratio ONNX detectors can outperform heavy GPU-bound pipelines for GUI perception.
- **Complementary Layer**: AetherUI solves the *universal* cross-OS zero-shot problem. `uilens` builds on that insight for teams running continuous QA against *their own app*: compile your app's exact UI roles, element states (disabled, active, inline-loading, behind-modal occlusion), global screen states (dimmed modal, toast, loading, error banner, embedded canvas), and DOM-less canvas regions into a tiny ONNX lens (6.46 MB in FP32, 2.24 MB in INT8).
- **Cognitive Tiering**:
  1. **Micro-Eye (`uilens` ONNX, ~30 ms CPU, 0 LLM tokens)**: Detects foreground elements, states, and global screen flags. Automatically routes `embedded_canvas` frames to a specialized sub-lens.
  2. **Deterministic Hands (Code/Playwright/Rule runner, 0 LLM tokens)**: Handles repetitive and real-time canvas/UI interactions.
  3. **Frontier Brain (LLM/VLM, sparse calls)**: Used for planning, judgment, and handling `needsFallback: true` exceptions (compiling lenses directly from VLM traces is planned, not yet built).

### Components

| Package | Job | Contract |
| --- | --- | --- |
| `@uilens/capture` | Turns web pages, Android apps and iOS Simulator apps into labelled datasets | Section 2 |
| `uilens-trainer` | Pretrains, trains, quantizes and exports a lens | Sections 3 and 4 |
| `@uilens/runtime` | Runs a lens from Node.js or the `uilens` CLI | Sections 3 to 5 |
| `@uilens/mcp` | Serves lenses to agents over stdio | Section 5 |

---

## 2. Canonical Data Contract (`dataset.jsonl`)

Every dataset directory contains `dataset.jsonl` + relative image files under `images/`.
Each line in `dataset.jsonl` is a JSON object:

```json
{
  "id": "frame_0001",
  "split": "train",
  "image": "images/frame_0001.png",
  "width": 1280,
  "height": 720,
  "screen_states": ["modal_dimmed", "toast_visible"],
  "elements": [
    {
      "bbox": [120, 48, 220, 88],
      "role": "button",
      "states": ["loading_inline"],
      "text": "Save"
    }
  ],
  "meta": { "screenGroup": "/settings" }
}
```

- `split`: `"train"` | `"val"` | `"test"`
- `image`: Path relative to the dataset directory, with forward slashes. It can include subfolders.
- `bbox`: `[x1, y1, x2, y2]` in original raw image pixel coordinates (`0 <= x1 < x2 <= width`, `0 <= y1 < y2 <= height`). The capture tools write whole pixels.
- `role`: Must be a member of the lens's `roles` list.
- `states`: Subset of `["disabled", "active_selected", "loading_inline", "occluded_behind_modal"]`.
- `screen_states`: Subset of `["modal_dimmed", "toast_visible", "loading_global", "error_banner", "embedded_canvas", "empty_state"]`.
- `meta`: Optional. Ignored during training; `uilens-eval` reads `meta.screenGroup` (or top-level `screen_group`) for group-level bootstrap intervals and train/eval overlap checks. Where `finish` picks the splits, frames with the same `screenGroup` share one, unless the whole dataset is a single group.

The trainer accepts a UTF-8 byte order mark at the start of the file.

### Default Role Sets

1. **WebApp Preset (`webapp`, 12 roles)**:
   `["button", "icon_button", "link", "text_input", "checkbox_toggle", "tab", "menu_item", "card", "modal_close", "badge_chip", "toast", "spinner"]`
2. **Canvas NodeTrail Preset (`canvas-nodetrail`, 12 roles)**:
   `["node_1", "node_2", "node_3", "node_4", "node_5", "node_6", "node_7", "node_8", "node_9", "node_10", "node_visited", "action_button"]`
3. **Wayfare Preset (`wayfare_clean`, 11 roles)**:
   `["pin_pickup", "pin_dropoff", "pin_stop", "tier_wayfarex", "tier_comfort", "tier_black", "chip_curbside", "chip_quiet", "chip_bag", "toggle_priority", "btn_confirm"]`

### Custom Roles (`--roles a,b,c`)

- `uilens-capture generic|routes|record --roles` lists every role the dataset may contain. Any other role on a page stops the capture.
- `uilens-train --roles` replaces the roles of the preset. Pass the same list as for the capture. The order becomes the channel order of `hm`.
- Names must be unique, not empty, free of commas and without surrounding spaces.
- Synthetic rare-state augmentation defaults to on for custom roles only when they include `button`, `modal_close`, `toast` and `spinner`. When forced on, it draws only states whose roles exist.

### Canvas Labels (`window.__UILENS_CANVAS_GT__()`)

A page can describe its canvas by returning `{ screen_states, elements }` from this function.

| Capture | Page has the hook | With `--merge-canvas-hook` |
| --- | --- | --- |
| `routes`, `record`, Playwright collector | Only the labels from the hook | Labels from the hook and from the HTML |
| `generic` | The hook is ignored | Labels from the hook and from the HTML |

When both describe one control (IoU > 0.85), it is kept once: with the role and box from the hook, the states of both, and the text from the hook or else from the HTML. `--roles` must then cover both sources.

A web frame is saved only if the labels before and after the screenshot match and no box moved more than 4 px. After three failed attempts the frame is skipped.

### Replacing a Dataset (`--overwrite`)

1. New images go to `images/<prefix>-gen-<8 hex digits>/`, a folder that belongs to this run.
2. `dataset.jsonl.<prefix>-gen-<8 hex digits>.tmp` is written and flushed, then renamed to `dataset.jsonl`. This rename is the only step that touches the old dataset.
3. Images of the old dataset are deleted. Only names that the writer creates itself are removed.

A run that fails, is aborted or captures nothing leaves the old dataset as it was, and removes its own folder. Without `--overwrite`, an existing `dataset.jsonl` is an error.

### Pages Behind a Login (`routes --storage-state <path>`)

The file comes from Playwright's `context.storageState({ path })` and is checked before anything is written. Errors never quote it, because it holds session cookies. A Storybook index is read without it.

### Privacy

- **URLs**: `user:password@` and the values of credential parameters become `REDACTED` in capture logs, page/Storybook index errors and the screen groups of `routes`. This covers parameters in the query and behind `#`. Names are compared without case, `-` and `_`: `key`, `auth`, `passwd`, `session`, `sid`, `code`, `jwt`, and anything that ends in `token`, `secret`, `password`, `apikey` or `sessionid`.
- **Default screen groups** of the Playwright collector contain the path, with IDs replaced, and the query keys, never the values.
- **Password fields** on Android and iOS get an empty `text`. On iOS this covers `SecureTextField` in `type` or `kind`, nodes marked `password`, everything inside them, and any other node merged with them.
- **Screenshots are not redacted.** Whatever the screen shows is in the image.

### iOS `text_input` Rules

The accessibility tree reports every text field as editable, so these are treated as plain text and get no label:

- nodes with `editable: false`;
- text views that are not marked editable, or that UIKit has split into paragraphs (via `TextViewParagraph` or nested `TextView` nodes), or that contain `Link` children;
- disabled (`enabled: false`) non-focused, non-secure fields inside a list row without a distinct placeholder;
- text fields and text views that are the value of a row: at most 24 pt high, narrower than 40% of the row, and starting in its right half. A focused or secure field is always an input.

### Safety of Mobile Exploration

`android` and `ios` open rows and go back, up to three levels deep. In Android Settings, the capture also types three fixed words into the search field. `--no-explore` only captures and scrolls the current screen.

- Only `menu_item` and `card` elements are opened, and `tab` on the start screen. They need a title and no active state.
- A row is skipped when it is or contains a control that changes a value, such as a switch, slider, stepper or picker. On iOS, so are rows that cannot be hit and, below the start screen, rows of a list with a selected row.
- Labels on the blocklist are never opened. It covers data loss, power, connectivity, locks, credentials, language, accounts, payments and anything that reaches another person. Rows on the start screen of Android Settings are judged by their title alone, because they always open a page and their summaries list what is inside.
- The blocklist needs a known language: English on Android, English or Korean on iOS. Other languages are refused unless `--no-explore` is set.
- The only button it presses closes an iOS alert or sheet that it opened itself.
- A physical Android device is used only when `--serial` names it. Physical iOS devices are never used.
- The original light or dark mode is restored at the end, also after an interrupt. When Android does not report it, the capture says so.

---

## 3. Canonical Preprocessing & Tensor Contract (Python ↔ TypeScript Parity)

Both `trainer/` (Python) and `packages/runtime/` (TypeScript) MUST implement the **exact same deterministic preprocessing**:

1. **Dynamic Stride-32 Canvas (`computeDynamicCanvas(origW, origH, maxSide = 640, stride = 32)`)**:
   - `scale = maxSide / Math.max(origW, origH)` (always scale longest edge to `maxSide`; do not distort aspect ratio).
   - `resizedW = Math.max(1, Math.round(origW * scale))`
   - `resizedH = Math.max(1, Math.round(origH * scale))`
   - `canvasW = Math.max(stride, Math.ceil(resizedW / stride) * stride)`
   - `canvasH = Math.max(stride, Math.ceil(resizedH / stride) * stride)`
   - Note: Using `Math.ceil(resized / stride) * stride` guarantees `resizedW <= canvasW` and `resizedH <= canvasH` with zero cropping!
   - `Math.round` rounds halves up. Python must not use its own `round`, which rounds halves to even.
2. **Resize & Top-Left Pad**:
   - Convert input image to 8-bit RGB (`3` channels). Use the stored values: ignore the color profile, and drop alpha **before** resizing.
   - Resize to `(resizedW, resizedH)` using bilinear interpolation. When enlarging, align to pixel centers like PIL; when shrinking by more than 2×, Python passes `reducing_gap=2.0` to match `sharp`/libvips's integer pre-shrink on high-DPI mobile and 4K screens.
   - Place at `(0, 0)` (top-left) on a `(canvasW, canvasH)` RGB canvas filled with constant gray `(114, 114, 114)`.
3. **Normalize & Layout**:
   - Convert uint8 `[0..255]` to float32 `[0..1]` (`v / 255.0`).
   - ImageNet normalize per channel:
     - `mean = [0.485, 0.456, 0.406]`
     - `std  = [0.229, 0.224, 0.225]`
   - Output tensor: `image` with shape `[1, 3, canvasH, canvasW]` (`float32`, NCHW).
4. **Coordinate Un-mapping**:
   - Feature map stride `S = 4` (`featW = canvasW / 4`, `featH = canvasH / 4`).
   - Predicted center in canvas pixels: `cx = (gx + reg_x) * S`, `cy = (gy + reg_y) * S`.
   - Predicted box size in canvas pixels: `bw = wh_w * S`, `bh = wh_h * S`.
   - Map back to original image pixels:
     - `scaleX = resizedW / origW`, `scaleY = resizedH / origH`
     - `x1 = clamp((cx - bw / 2) / scaleX, 0, origW)`
     - `y1 = clamp((cy - bh / 2) / scaleY, 0, origH)`
     - `x2 = clamp((cx + bw / 2) / scaleX, 0, origW)`
     - `y2 = clamp((cy + bh / 2) / scaleY, 0, origH)`
5. **Padding Filter**: Drop a detection unless `0 <= cx < origW * scaleX` and `0 <= cy < origH * scaleY`. A center in the padding is not on the screen.
6. **Click Point**: `center = [min((x1 + x2) / 2, origW - 1), min((y1 + y2) / 2, origH - 1)]`. The right and bottom edges of a box are one past the last pixel, so the plain middle could lie outside the image.

Rules 1 to 6 are the same in both languages for whole images. PIL and libvips can still round single pixels differently when they resize; `benchmarks/verify-parity.mjs` measures what that does to the detections. The trainer has no `roi`; everything below is runtime only.

### Raw Pixels (`RawImageInput`)

`observe` takes encoded bytes, a file path or `{ data, width, height, channels }`:

- `data` is a `Buffer` or `Uint8Array` with 3 (RGB) or 4 (RGBA) bytes per pixel, row by row without padding. Its length must be exactly `width * height * channels`.
- Nothing is decoded, and alpha is ignored.
- `data` is read in place. Do not change it until `observe` resolves.

### Region of Interest (`roi`, `roiMinSize`)

1. Clamp `roi` to the image and widen it to whole pixels. A region without area inside the image is an error.
2. Place the crop at the top left of a gray `114` image that is at least `roiMinSize` large. The default is `[maxSide, maxSide]`, which never enlarges the crop.
3. Run steps 1 to 3 above on that image instead of the whole one.
4. Return boxes and centers in full image pixels, clamped to the crop. The padding filter uses the edges of the crop.

To keep elements at the scale the lens was trained on, set `roiMinSize` to the size of the training images. The padded crop may have at most `2^26` (67,108,864) pixels; a larger one is an error.

**Sub-lens regions** are resolved separately:

| Setting | First choice | Then | Then |
| --- | --- | --- | --- |
| Region | `subLensRoi` | `roi` | Whole image |
| Minimum size | `subLensRoiMinSize` | `roiMinSize` of the rule in `lens.json` | `[maxSide, maxSide]` of the sub-lens |

The main lens's `roiMinSize` is never passed on, because it fits another training size. A minimum size has no effect without a region. The image is decoded once for both lenses.

---

## 4. Model Architecture & ONNX Outputs

- **Backbone**: `timm` `mobilenetv4_conv_small.e2400_r224_in1k` (multi-scale feature maps at strides 4, 8, 16, 32).
- **Neck**: Lightweight top-down FPN merging C2..C5 into a stride-4 feature map `P2` with `fpn_channels = 64` (keeps FP32 ONNX under ~6–8 MB and 4-thread CPU latency ~20–35 ms).
- **Heads** (exported as named ONNX outputs, all `float32`, raw probabilities via sigmoid or positive softplus where noted):
  - `hm`: `[1, num_roles, H/4, W/4]` — sigmoid probabilities in `(0, 1)`
  - `wh`: `[1, 2, H/4, W/4]` — positive box width/height in stride-4 units (`softplus`)
  - `reg`: `[1, 2, H/4, W/4]` — sigmoid sub-pixel center offset in `(0, 1)`
  - `elem_state`: `[1, num_elem_states, H/4, W/4]` — sigmoid probabilities in `(0, 1)`
  - `screen_state`: `[1, num_screen_states]` — sigmoid probabilities in `(0, 1)` (average and max pooled from the C5 backbone feature map)
- **ONNX Dynamic Axes**: `image` has dynamic axes `{ 2: "height", 3: "width" }` (opset 17) so any aspect ratio (desktop 16:9, mobile 9:19.5, square) runs without padding waste.
- **Shape check**: The runtime compares every output with the manifest and fails on a mismatch.

### Lens Manifest (`lens.json`)

Every compiled lens directory contains `model.onnx` + `lens.json`:

```json
{
  "schemaVersion": 1,
  "name": "pulseboard-webapp",
  "version": "0.1.0",
  "maxSide": 640,
  "inputStride": 32,
  "outputStride": 4,
  "defaultThreshold": 0.35,
  "screenStateThreshold": 0.5,
  "elemStateThreshold": 0.5,
  "suppressOccluded": true,
  "roles": ["button", "icon_button", "link", "text_input", "checkbox_toggle", "tab", "menu_item", "card", "modal_close", "badge_chip", "toast", "spinner"],
  "elemStates": ["disabled", "active_selected", "loading_inline", "occluded_behind_modal"],
  "screenStates": ["modal_dimmed", "toast_visible", "loading_global", "error_banner", "embedded_canvas", "empty_state"],
  "subLenses": [
    {
      "triggerScreenState": "embedded_canvas",
      "lensDir": "../canvas-lens",
      "roiMinSize": [1280, 720]
    }
  ],
  "quantization": { "mode": "int8", "level": "balanced", "calibrationFrames": 64 }
}
```

- `version` is the version of the lens, not of uilens.
- `defaultThreshold` is calibrated during training: the value from 0.20 to 0.50 with the best strict F1 on `val`. It stays 0.35 with fewer than 10 scored `val` frames or 30 elements, or with `--no-calibrate-threshold`.
- `subLenses[].lensDir` is relative to this lens. `roiMinSize` is optional; the trainer writes it for `--sub-lens STATE=DIR@WxH`.
- `quantization` is optional and absent for FP32. It is a string or `{ mode, level?, calibrationFrames? }`. It is informational: the runtime checks its form and does not use it.

### INT8 Export (`uilens-export --quantize int8 --calib-dataset <dir>`)

Post-training quantization writes a mixed-precision QDQ model with per-channel `int8` weights and `uint8` activations.

| `--quantize-level` | Quantized | Kept in FP32 |
| --- | --- | --- |
| `balanced` (default) | Backbone and screen-state head | FPN and the `hm`, `wh`, `reg` and `elem_state` heads |
| `accurate` | Backbone except its 5 most sensitive convolutions | FPN, every output head and those 5 convolutions |

- **Calibration** takes `--calib-samples` frames (default 64) from `--calib-split` (`train` by default, or `val`). It takes turns between groups with the same image size and screen states, so rare states are represented.
- **Checks that fail the export**: FP32 parity with PyTorch (below `1e-3` for `wh` and `1e-4` for the other outputs), output shapes at three canvas sizes, and NaN or infinite values.
- **Report**: Differences from FP32, and the accuracy of both models on up to 200 `val` frames, go to stdout and `metrics.json`. A loss of accuracy does not fail the export, so check it.
- **Replacement**: The model and manifest are built in a temporary folder. A failed export leaves the previous `model.onnx` in place.

### Resuming (`uilens-train --resume <checkpoint>`)

`--steps` is the total, including the steps already done. Roles, states, `--fpn-channels` and `--max-side` must match the checkpoint.

1. The starting checkpoint, and a compatible `best.pt` already in `--out`, are scored on the **current** `val` split. Stored scores are ignored, because they may come from other data.
2. The better one is the baseline. A later step replaces it when it scores at least as high.
3. The best checkpoint is exported, even when that is the baseline. `metrics.json` records `resume_baseline` and `exported_step`.

| Option | Effect |
| --- | --- |
| `--adapt-schedule global` (default) | One learning rate schedule over all `--steps`, continued at the current step |
| `--adapt-schedule local` | A new warm-up and cosine schedule over the resumed steps only. Use it to adapt to a changed UI |
| `--reset-optimizer` | Fresh AdamW moments instead of those in the checkpoint |

### Pretraining (`uilens-pretrain`) and `--init-from`

`uilens-pretrain --datasets <dir> <dir> ... --out ui-base.pt` trains on the `train` split of every dataset. All roles are merged into one "control" heatmap, and every batch comes from one dataset, in even turns. Elements behind a modal are left out, and the state heads are not trained. A summary goes to `ui-base.json`.

The `.pt` file is a dictionary that loads with `weights_only=True`:

| Key | Value |
| --- | --- |
| `format`, `format_version` | `"uilens-ui-base"`, `1` |
| `backbone` | `timm` name of the backbone |
| `fpn_channels`, `max_side` | The values used for pretraining |
| `step`, `seed` | Steps trained and the random seed |
| `sources` | One `{ name, frames, dataset_sha256 }` per dataset: folder name, training frames and the first 16 hex digits of the SHA-256 of `dataset.jsonl`. No paths and no other keys |
| `model` | Exactly the weights under `backbone.`, `lateral.`, `smooth.`, `wh.` and `reg.`. No role or state heads |

`uilens-train --init-from <checkpoint>` takes such a file, or the `best.pt` or `last.pt` of any lens. It copies weights into a new network, and the optimizer, schedule and step count start fresh. ImageNet weights are not downloaded.

| `--init-scope` | Loaded | Random |
| --- | --- | --- |
| `geometry` (default) | Backbone, FPN, `wh` and `reg` | `hm`, `elem_state` and `screen_state` |
| `trunk` | Backbone and FPN | Every head |

- **Roles** do not have to match, because `hm` is never loaded.
- **Checks that stop the run** before `--out` is created: an unreadable file, an unknown `format` or `format_version`, a different backbone or `fpn_channels`, invalid `step` or `sources` metadata, missing or unexpected weights, wrong shapes or dtypes, quantized or sparse tensors, and NaN or infinite values.
- **`max_side` is not checked.** Boxes are learned in stride-4 units of the resized image, so use `trunk` when `--max-side` or the way boxes are drawn differs from the source.
- `--init-from` and `--resume` cannot be combined, and `--init-scope` needs `--init-from`.
- **Provenance:** `metrics.json` records `init_from`: the format, scope, backbone, `fpn_channels`, step, sources and number of loaded tensors, or `null`. `sources` is `null` when the weights come from a lens. `best.pt` and `last.pt` keep the same record in `config.init_from`, so it survives `--resume`. Without `--init-from` that key is absent.

### CoreML (`execution: "coreml"`)

The CPU is the default and the reference. CoreML compiles one session per canvas size, at most 4 per lens. Before a session is used, its first frame must pass these checks:

- CoreML runs at least one operator, and leaves at most 32 to the CPU. INT8 lenses leave about 115, so they run on the CPU.
- Every output is within 0.1 of the CPU result, relative for values above 1.

A frame that fails, or any later one with a wrong shape or NaN or infinite values, runs on the CPU instead. `execution` says what ran and `coremlError` says why. A canvas size that failed is not tried again.

---

## 5. Runtime Decode & Compact Summary Format

1. Apply 3×3 max-pooling NMS on `hm` per role (keep pixels where `hm[c, y, x] == max_3x3` and `>= threshold`). NaN neighbors are ignored.
2. Take Top-K candidates (`maxDetections = 64`), decode boxes & element states at `(gy, gx)`. Order them by descending score, then by ascending `(role, y, x)`. Then drop those with a center in the padding, without a positive finite size, with no area left after clamping, or with a NaN or infinite score or state. They still count towards `maxDetections`.
3. Run class-agnostic box IoU NMS (`iouThreshold = 0.45`) to avoid duplicate boxes across overlapping roles. A box is dropped when its IoU with a better one is strictly greater.
4. If `suppressOccluded` is true and an element's `occluded_behind_modal >= elemStateThreshold`, move that element out of interactive `elements` and increment `suppressedOccluded` (foreground modal elements remain visible even when `modal_dimmed` is active).
5. If any `subLenses` rule matches an active `screen_state` (e.g., `embedded_canvas`), automatically invoke the sub-lens on the same image and attach `subLensResult`. Only the first matching rule runs, and a sub-lens never triggers another. If it fails, `subLensError` is set and the main result stays valid.
6. **Compact Token-Efficient Text Output** (`formatCompactSummary`):
   Target **60–100 tokens** per screen (~15–20× fewer tokens than sending a screenshot image to a VLM). Dense screens need more:

```yaml
lens: pulseboard-webapp@0.1.0
latency_ms: 28.4
screen: [modal_dimmed, toast_visible]
suppressed_occluded: 6
elements:
  - e1 button [loading_inline] @(640,412) [580,392,700,432] 0.94
  - e2 modal_close @(824,210) [808,194,840,226] 0.96
```

When the result is too weak to act on, two lines follow `suppressed_occluded`:

```yaml
needs_fallback: true
fallback_reasons: [missing_role:modal_close]
```

A sub-lens adds an indented `sub_lens:` block with its own lens, fallback lines and elements, or a `sub_lens_error:` line.

### Fallback Reasons

`needsFallback` is true exactly when `fallbackReasons` is not empty. Each lens is checked on its own.

| Reason | Meaning |
| --- | --- |
| `non_finite_output` | The model returned NaN or infinite values. Affected elements and screen states are left out |
| `no_detections` | No interactive element, and `empty_state` is not active |
| `low_mean_confidence` | The mean score of the best 5 elements is below `fallbackThreshold` (0.5) |
| `missing_role:x`, `missing_state:x` | Nothing matches an entry of `requiredRoles` or `requiredStates` |
| `ambiguous_role:x` | More than one element matches an entry of `uniqueRoles` |
| `truncated_role:x` | At most one element matches, but `maxDetections` cut off another |

The role and state checks count elements with a score of at least `minTargetScore`, which defaults to `fallbackThreshold`.

### Truncated Candidates and `selectTarget`

`truncated` is present only when `maxDetections` cut something off. It holds `{ role, states, score }` for the best remaining candidate of each combination of role and states that overlaps none of the kept elements.

`selectTarget(observation, { role?, state?, minScore = 0.5, allowMultiple = false, rejectAmbiguousRivals = false })` returns the one matching element, or `null` with a reason. It never substitutes another element:

- `no_criteria`: neither `role` nor `state` was given.
- `missing_role:x`, `missing_state:x`: nothing matches.
- `ambiguous_role:x`, `ambiguous_state:x`: several elements match.
- `truncated_role:x`, `truncated_state:x`: one element matches, but another was cut off.

With `allowMultiple`, the best match is returned instead of the last two refusals. With `rejectAmbiguousRivals`, matches below `minScore` also count as `ambiguous_*` or `truncated_*` once one element qualifies. `allowMultiple` overrides it.

### Identical Frames (`skipIdentical`)

Off by default in the engine and CLI, on in the MCP server.

- A frame matches when its bytes, raw dimensions and options are all equal. The bytes are compared directly, not by hash.
- The last 4 results are kept, least recently used first out. A match returns a copy with `frameSkipped: true` and `ortLatencyMs: 0`.
- A match with a frame that is still running waits for its result, or its error, so the model runs once.
- `maxRecentBytes` (32 MiB) limits the kept input, separately for finished and running frames. A larger frame always runs.
- Results with a `subLensError` are not kept.

### CLI

```sh
uilens observe <image>... --lens <dir> [--format compact|json] [--roi x1,y1,x2,y2] [--target-role <role>] [--skip-identical] [--no-boxes]
uilens observe --batch --lens <dir> [same options] < imagePaths.txt
uilens bench <image> --lens <dir> [--runs 50] [--warmup 5] [--roi x1,y1,x2,y2]
```

- Several images, or `--batch`, load the lens once and write each result as soon as it is ready, in order.
  - `json`: one line per image, `{"imagePath": ..., <observation>}` or `{"imagePath": ..., "error": ...}`.
  - `compact`: `image: <path>`, the summary or `error: ...`, then a blank line.
- `--target-role` adds the result of `selectTarget`: `target: e5 modal_close @(341,286) 0.65` or `target: none (<reason>)`. In JSON it is `targetSelection`.
- Exit codes: `0` success, `1` when an image or the lens failed, `2` for wrong usage. A failed image does not stop the others.

### MCP Server (`uilens-mcp`)

**`observe_screen`** takes exactly one of `imagePath` and `imageBase64`, and optionally `lensDir`, `format`, `boxes` (off by default), `threshold`, `fallbackThreshold`, `requiredRoles`, `requiredStates`, `uniqueRoles`, `minTargetScore`, `roi`, `subLensRoi` and `target: { role, state, minScore, allowMultiple, rejectAmbiguousRivals, source }`. Unknown arguments are errors.

- **Scope**: By default the target is picked from the main lens, and the role and state checks apply to every lens that ran. With `target.source: "sub_lens"`, both apply to the sub-lens only. If it did not run, the reason is `sub_lens_not_triggered` or `sub_lens_error`.
- **Identical frames** are reused up to 8 MiB of encoded image. Larger ones always run.
- Latency, execution and token estimates are in `_meta`, so they cost the model no tokens.

**`list_lenses`** returns the configured lens and every lens loaded so far: `name`, `version`, `path`, `default`, `roles`, `elemStates`, `screenStates` and `subLenses`.

**Hot reload.** Each call compares the modification time and size of `model.onnx` and `lens.json`, for the lens and its sub-lenses.

1. Each lens loads one at a time. Parallel calls share the check and the load.
2. Sub-lenses that changed are loaded and run on a blank frame first. Unchanged ones are not checked, so one that was never installed does not block a reload.
3. The new engine replaces the old one only after it has loaded. The old one finishes its frames and is then released.
4. If a reload fails, the calls waiting for it fail too, so no agent acts on an outdated lens without knowing. The next call tries again. The old engine stays open and serves again if the files return to their earlier state.
5. While `model.onnx` or `lens.json` is missing, for example during an export, the loaded lens keeps serving.

**Transport.** Incoming stdio chunks are collected until a line is complete and joined once, so a large image costs O(N) copying however small the chunks are. The size limit is the one of the MCP SDK (10 MiB). Requests accepted before stdin closes are still answered.

---

## 6. Clean-Room & Security Invariants

- 100% clean-room implementation. Zero proprietary assets, internal URLs, secrets, or company data.
- All public benchmarks run exclusively against the clean-room demos in `demos/`, public third-party open-source assets and the Settings apps of Android and iOS.
- Images are read and analyzed locally. The code of the runtime and MCP server makes no network requests.
- Captures handle credentials, password fields and saved sessions as described under Privacy in Section 2.
