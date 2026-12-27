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
  printed, and `metrics.json` records `selection_split: "train"`.
- **Export fails** if PyTorch and ONNX Runtime differ by 1e-4 or more on any output.

- **Learning rate:** the default is `3e-4`. On the synthetic data in `tests/synth.py`, it reached
  control F1 0.99 on the test split in 1200 steps, and `--lr 1e-3` matched that in 600.

## Metrics

- `control_f1`, `precision`, `recall`: visible detections against elements not behind a modal,
  matched one to one at IoU >= 0.50 regardless of role. `center_hit` repeats this with "the detected
  center is inside the box" as the criterion.
- `role_accuracy`: share of those IoU matches with the right role.
- `behind_modal_fp`: unmatched visible detections that overlap (IoU >= 0.50) or are centered on an
  element behind a modal.
- `screen_state_f1`: macro average over the states that occur in the labels or predictions.
- `ort_latency_ms`: `session.run` only, after a warm-up for each canvas size.
