"""Pure NumPy reference decoder (docs/SPEC.md section 5, steps 1 to 4).

Details the TypeScript port must copy:
* candidates are ordered by descending score, ties by ascending (role, y, x)
* before NMS, a candidate is dropped when its score, size or any state is NaN or infinite, when its
  size is not positive, when its center is not finite or lies in the canvas padding, outside
  ``[0, resizedW) x [0, resizedH)``, or when clamping leaves its box no area
* dropped candidates still count towards ``max_detections``
* NMS drops a box when its IoU with a kept box is strictly greater than ``iou_threshold``
* suppression is per element, on ``occluded_behind_modal >= elemStateThreshold``. An active
  ``modal_dimmed`` alone suppresses nothing, because the modal's own controls are on that screen.
* ``center`` is the click point. It is the middle of the clamped box, at most the last pixel.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from .preprocess import OUTPUT_STRIDE, CanvasSpec, unmap_box


def _peaks(hm: np.ndarray, threshold: float) -> np.ndarray:
    """Mask of 3x3 local maxima at or above the threshold. ``hm`` is ``[C, H, W]``."""
    h, w = hm.shape[1:]
    padded = np.pad(hm, ((0, 0), (1, 1), (1, 1)), constant_values=-np.inf)
    # fmax ignores NaN neighbors, like the runtime's comparisons do.
    local_max = np.fmax.reduce(
        [padded[:, dy : dy + h, dx : dx + w] for dy in range(3) for dx in range(3)], axis=0
    )
    # float64 scalar: compare like JavaScript does, not after rounding the threshold to float32.
    return (hm == local_max) & (hm >= np.float64(threshold))


def box_iou(a: list[float], b: list[float]) -> float:
    iw = min(a[2], b[2]) - max(a[0], b[0])
    ih = min(a[3], b[3]) - max(a[1], b[1])
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def decode(
    outputs: dict[str, np.ndarray],
    spec: CanvasSpec,
    manifest: dict[str, Any],
    threshold: float | None = None,
    max_detections: int = 64,
    iou_threshold: float = 0.45,
) -> dict[str, Any]:
    """Decode activated batch-of-one outputs into original-image detections."""
    hm, wh, reg, elem = (outputs[k][0] for k in ("hm", "wh", "reg", "elem_state"))
    threshold = manifest["defaultThreshold"] if threshold is None else threshold
    state_thr = manifest["elemStateThreshold"]
    elem_states = manifest["elemStates"]

    roles, ys, xs = np.nonzero(_peaks(hm, threshold))
    scores = hm[roles, ys, xs]
    order = np.argsort(-scores, kind="stable")[:max_detections]

    # Same operand order as the runtime, so that both round the content edge alike.
    content_w, content_h = spec.orig_w * spec.scale_x, spec.orig_h * spec.scale_y

    kept: list[dict[str, Any]] = []
    for i in order:
        c, gy, gx = int(roles[i]), int(ys[i]), int(xs[i])
        cx = (gx + float(reg[0, gy, gx])) * OUTPUT_STRIDE
        cy = (gy + float(reg[1, gy, gx])) * OUTPUT_STRIDE
        w, h = (float(v) * OUTPUT_STRIDE for v in wh[:, gy, gx])
        score = float(scores[i])
        state_scores = {s: float(elem[j, gy, gx]) for j, s in enumerate(elem_states)}
        # A NaN state must not pass for "not occluded".
        if not all(map(math.isfinite, (score, w, h, *state_scores.values()))):
            continue
        # Written so that a NaN center fails too. A center in the padding is not on the screen.
        if not (0 <= cx < content_w and 0 <= cy < content_h):
            continue
        if w <= 0 or h <= 0:
            continue
        bbox = unmap_box(cx, cy, w, h, spec)
        if bbox[2] <= bbox[0] or bbox[3] <= bbox[1]:
            continue
        if any(box_iou(bbox, k["bbox"]) > iou_threshold for k in kept):
            continue
        kept.append(
            {
                "role": manifest["roles"][c],
                "score": score,
                "bbox": bbox,
                # The right and bottom edges are one past the last pixel, which cannot be clicked.
                "center": [
                    min((bbox[0] + bbox[2]) / 2, spec.orig_w - 1),
                    min((bbox[1] + bbox[3]) / 2, spec.orig_h - 1),
                ],
                "states": [s for s, v in state_scores.items() if v >= state_thr],
                "state_scores": state_scores,
            }
        )

    screen_scores = {
        s: float(v)
        for s, v in zip(manifest["screenStates"], outputs["screen_state"][0], strict=True)
    }
    suppress = manifest["suppressOccluded"]
    hidden = [d for d in kept if suppress and "occluded_behind_modal" in d["states"]]
    return {
        "elements": [d for d in kept if d not in hidden],
        "suppressed": hidden,
        "screen_states": [
            s for s, v in screen_scores.items()
            if math.isfinite(v) and v >= manifest["screenStateThreshold"]
        ],
        "screen_scores": screen_scores,
    }
