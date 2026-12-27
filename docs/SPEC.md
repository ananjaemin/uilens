# uilens — Architecture & Contract Specification (v0.1.0)

> **Stop paying a 100B+ VLM to stare at screenshots of your own app.**
> Compile your application's UI into a ~5 MB local CPU-first ONNX perception lens (~30 ms/frame, ~80 tokens/screen).

## 1. Thesis & Inspiration

`uilens` is an Apache-2.0 clean-room toolkit that applies **App-Specialized Micro-Perception ("Intentional Overfitting for QA")** to automated UI and canvas testing:

- **Inspiration & Credits**: Strongly inspired by [`minpeter/aether`](https://huggingface.co/minpeter/aether) (AetherUI v6, Apache-2.0), which proved that pure Apache-2.0 CPU-first dynamic aspect-ratio ONNX detectors can outperform heavy GPU-bound pipelines for GUI perception.
- **Complementary Layer**: AetherUI solves the *universal* cross-OS zero-shot problem. `uilens` builds on that insight for teams running continuous QA against *their own app*: compile your app's exact UI roles, element states (disabled, active, inline-loading, behind-modal occlusion), global screen states (dimmed modal, toast, loading, error banner, embedded canvas), and DOM-less canvas regions into a tiny ~5 MB ONNX lens.
- **Cognitive Tiering**:
  1. **Micro-Eye (`uilens` ONNX, ~30 ms CPU, 0 LLM tokens)**: Detects foreground elements, states, and global screen flags. Automatically routes `embedded_canvas` frames to a specialized sub-lens.
  2. **Deterministic Hands (Code/Playwright/Rule runner, 0 LLM tokens)**: Handles repetitive and real-time canvas/UI interactions.
  3. **Frontier Brain (LLM/VLM, sparse calls)**: Used only for initial exploration, planning, hard judgment, or one-time auto-labeling (*"Pay Frontier VLM once, run locally forever"*).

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
  ]
}
```

- `split`: `"train"` | `"val"` | `"test"`
- `bbox`: `[x1, y1, x2, y2]` in original raw image pixel coordinates (`0 <= x1 < x2 <= width`, `0 <= y1 < y2 <= height`).
- `role`: Must be a member of the lens's `roles` list.
- `states`: Subset of `["disabled", "active_selected", "loading_inline", "occluded_behind_modal"]`.
- `screen_states`: Subset of `["modal_dimmed", "toast_visible", "loading_global", "error_banner", "embedded_canvas", "empty_state"]`.

### Default Role Sets

1. **WebApp Preset (`webapp`, 12 roles)**:
   `["button", "icon_button", "link", "text_input", "checkbox_toggle", "tab", "menu_item", "card", "modal_close", "badge_chip", "toast", "spinner"]`
2. **Canvas NodeTrail Preset (`canvas-nodetrail`, 12 roles)**:
   `["node_1", "node_2", "node_3", "node_4", "node_5", "node_6", "node_7", "node_8", "node_9", "node_10", "node_visited", "action_button"]`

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
2. **Resize & Top-Left Pad**:
   - Convert input image to 8-bit RGB (`3` channels).
   - Resize to `(resizedW, resizedH)` using bilinear interpolation.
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

---

## 4. Model Architecture & ONNX Outputs

- **Backbone**: `timm` `mobilenetv4_conv_small.e2400_r224_in1k` (multi-scale feature maps at strides 4, 8, 16, 32).
- **Neck**: Lightweight top-down FPN merging C2..C5 into a stride-4 feature map `P2` with `fpn_channels = 64` (keeps FP32 ONNX under ~6–8 MB and 4-thread CPU latency ~20–35 ms).
- **Heads** (exported as named ONNX outputs, all `float32`, raw probabilities via sigmoid or positive softplus where noted):
  - `hm`: `[1, num_roles, H/4, W/4]` — sigmoid probabilities in `(0, 1)`
  - `wh`: `[1, 2, H/4, W/4]` — positive box width/height in stride-4 units (`softplus` / `relu`)
  - `reg`: `[1, 2, H/4, W/4]` — sigmoid sub-pixel center offset in `(0, 1)`
  - `elem_state`: `[1, num_elem_states, H/4, W/4]` — sigmoid probabilities in `(0, 1)`
  - `screen_state`: `[1, num_screen_states]` — sigmoid probabilities in `(0, 1)` (pooled from C5 backbone feature map)
- **ONNX Dynamic Axes**: `image` has dynamic axes `{ 2: "height", 3: "width" }` (opset 17) so any aspect ratio (desktop 16:9, mobile 9:19.5, square) runs without padding waste.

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
      "lensDir": "../canvas-lens"
    }
  ]
}
```

---

## 5. Runtime Decode & Compact Summary Format

1. Apply 3×3 max-pooling NMS on `hm` per role (keep pixels where `hm[c, y, x] == max_3x3` and `>= threshold`).
2. Take Top-K candidates (`maxDetections = 64`), decode boxes & element states at `(gy, gx)`.
3. Run class-agnostic box IoU NMS (`iouThreshold = 0.45`) to avoid duplicate boxes across overlapping roles.
4. If `suppressOccluded` is true and an element's `occluded_behind_modal >= elemStateThreshold`, move that element out of interactive `elements` and increment `suppressedOccluded` (foreground modal elements remain visible even when `modal_dimmed` is active).
5. If any `subLenses` rule matches an active `screen_state` (e.g., `embedded_canvas`), automatically invoke the sub-lens on the same image and attach `subLensResult`.
6. **Compact Token-Efficient Text Output** (`formatCompactSummary`):
   Target **60–100 tokens** per screen (~15–20× fewer tokens than sending a screenshot image to a VLM):

```yaml
lens: pulseboard-webapp@0.1.0
latency_ms: 28.4
screen: [modal_dimmed, toast_visible]
suppressed_occluded: 6
elements:
  - e1 button [loading_inline] @(640,412) [580,392,700,432] 0.94
  - e2 modal_close @(824,210) [808,194,840,226] 0.96
```

---

## 6. Clean-Room & Security Invariants

- 100% clean-room implementation. Zero proprietary assets, internal URLs, secrets, or company data.
- All public benchmarks run exclusively against the clean-room demos (`demos/webapp-target`, `demos/canvas-bench`) and/or public third-party open-source apps.
