# uilens-trainer

Trains a uilens lens from `dataset.jsonl`, exports it to `model.onnx` + `lens.json`, and evaluates
it with ONNX Runtime on CPU. Tensor and data contracts are defined in [`docs/SPEC.md`](../docs/SPEC.md).

```bash
uv sync --python 3.12
uv run pytest -v

# Train on MPS, CUDA or CPU. The best checkpoint is exported to runs/my-app at the end.
uv run uilens-train --dataset data/my-app --out runs/my-app --preset webapp

# Continue from a checkpoint. --steps is the total, including the steps already done.
uv run uilens-train --dataset data/my-app --out runs/my-app --resume runs/my-app/last.pt --steps 2400

# Start from weights pretrained on other apps instead of ImageNet. See "Pretraining" below.
uv run uilens-train --dataset data/my-app --out runs/my-app --init-from runs/ui-base.pt

# Export INT8, calibrated on the training split and compared with FP32 on the val split.
uv run uilens-export --checkpoint runs/my-app/best.pt --out lenses/my-app-int8 \
  --quantize int8 --calib-dataset data/my-app

# Re-export, and write parity_fixture.json for the TypeScript runtime.
uv run uilens-export --checkpoint runs/my-app/best.pt --out lenses/my-app --parity-image shot.png

# Evaluate on 4 CPU threads.
uv run uilens-eval --lens runs/my-app --dataset data/my-app --split test
```

To route canvas frames to a second lens, add `--sub-lens embedded_canvas=../canvas-nodetrail`.

## Behavior worth knowing

- **Mixed viewports:** each batch contains frames of one canvas size, so nothing is padded beyond
  what the runtime does. Small groups are topped up by resampling.
- **Rare-state augmentation** is on for `webapp` and off for `canvas-nodetrail`
  (`--rare-aug/--no-rare-aug`). It draws modals, toasts and button spinners. An element hidden by an
  overlay is dropped from the labels. One that is still visible behind the modal is tagged
  `occluded_behind_modal`. The modal surface itself gets no box.
- **Checkpoint selection** uses the `val` split. Without one, training frames are used, a warning is
  printed, and `metrics.json` records `selection_split: "train"`. The score is
  `strict_control_f1 + 0.005 * screen_state_accuracy`, where a box only counts with the right role
  (`--selection-metric legacy` for the old score).
- **Threshold calibration** then sets `defaultThreshold` in `lens.json` to the value with the best
  strict F1 on `val`. It needs 10 frames and 30 elements. `--no-calibrate-threshold` keeps 0.35.
- **Resuming** scores the starting checkpoint, and any `best.pt` already in `--out`, on the current
  `val` split first. If no later step matches the better one, that one is exported. `--name` and
  `--sub-lens` always apply to the exported lens. Leave them out to keep the resumed values.
- **Checks before training** cover the numeric options, the requested device, and whether every
  `train` and `val` image exists, is readable and has the recorded size.
- **Export fails** if the FP32 ONNX model and PyTorch differ by 1e-4 or more on `hm`, `reg`,
  `elem_state` or `screen_state`, or by 1e-3 or more on `wh`, or if any output is NaN or infinite.
  `wh` is in stride-4 cells and reaches about 160, so 1e-3 is less than 0.004 px. All files are
  built and checked in a temporary folder first. After an error, the previous lens is unchanged.
- **INT8 export** takes calibration frames in turn from each combination of image size and screen
  states. `--quantize-level balanced` keeps the FPN and detection heads in FP32. `accurate` also
  keeps the screen-state head and the 5 most sensitive backbone convolutions. The differences from
  FP32, and the accuracy of both models on `val`, are reported and written to `metrics.json`. They
  do not fail the export, so check them. `lens.json` records the mode, level and frame count.
- **Learning rate:** the default is `3e-4`. On the synthetic data in `tests/synth.py`, it reached
  control F1 0.99 on the test split in 1200 steps, and `--lr 1e-3` matched that in 600.

## Pretraining on other apps

`uilens-pretrain` trains the backbone, FPN and box heads on several apps at once. It learns where
controls are and how large they are, not their roles or states. `uilens-train --init-from` then starts
a lens from that file, `UI-Base`, in place of ImageNet weights. The `best.pt` or `last.pt` of another
lens works too, even with other roles.

No `UI-Base` file is published. This builds the one from the benchmarks with the six demos in this
repo. Run it from the repo root. The training part took 79.3 s on an M1 Max with MPS.

```bash
node packages/capture/dist/cli.js canvas --out data/canvas --count 400
node packages/capture/dist/cli.js studio --out data/studio --count 540
node packages/capture/dist/cli.js webapp --out data/webapp --count 400
node benchmarks/capture-map-booking.mjs --mode clean      # data/map-booking-clean
node benchmarks/capture-mobile-canvas.mjs                 # data/mobile-canvas
npm install --prefix demos/rive-demo
node benchmarks/capture-rive-demo.mjs                     # data/rive-demo

uv run --project trainer uilens-pretrain --out runs/ui-base.pt --datasets \
  data/canvas data/studio data/map-booking-clean data/mobile-canvas data/rive-demo data/webapp

uv run --project trainer uilens-train --dataset data/my-app --out runs/my-app --preset webapp \
  --init-from runs/ui-base.pt --batch-size 8 --steps 300
```

**When to use it.** ImageNet stays the default, because `UI-Base` does not help everywhere. These are
mean strict F1 scores over 3 seeds, ImageNet against `UI-Base`:

- **Try it** with few labeled frames and a short run on native mobile screens. Android Settings with 20
  frames and 300 steps went from 0.3732 to 0.5295, and iOS Settings with 30 frames and 300 steps from
  0.2790 to 0.7925.
- **Expect little** once there are enough frames and steps. On 45 iOS frames and 600 steps the two are
  level (0.8467 and 0.8514). Excalidraw gained 1.11 points with 20 frames and nothing with 40.
- **Stay with ImageNet** for galleries of isolated components. Carbon Storybook got worse on its full
  112 frames, from 0.2050 to 0.1365.

Train both ways and compare them on your own `val` split if you can. All results and caveats are in
[the benchmarks](../docs/BENCHMARKS.md#ui-base).

**`--init-scope`** sets what is loaded. `geometry`, the default, takes the backbone, FPN and the box
heads. `trunk` leaves out the box heads. Use it when your `--max-side` differs from the pretraining, or
when your labels draw boxes differently, for example around the text instead of the whole button. The
role and state heads always start fresh.

`--init-from` is for a new lens. To continue the same lens, use `--resume`. They cannot be combined.
The file format is in [`docs/SPEC.md`](../docs/SPEC.md).

## Metrics

- `control_f1`, `precision`, `recall`: visible detections against elements not behind a modal,
  matched one to one at IoU >= 0.50 regardless of role. `center_hit` repeats this with "the detected
  center is inside the box" as the criterion.
- `role_accuracy`: share of those IoU matches with the right role.
- `behind_modal_fp`: unmatched visible detections that overlap (IoU >= 0.50) or are centered on an
  element behind a modal.
- `screen_state_f1`: macro average over the states that occur in the labels or predictions.
- `ort_latency_ms`: `session.run` only, after a warm-up for each canvas size.
