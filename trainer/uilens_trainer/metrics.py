"""Detection and state metrics shared by in-training validation and ``uilens-eval``."""

from __future__ import annotations

from collections import defaultdict
from typing import Any

import numpy as np

IOU_MATCH = 0.5


def prf(tp: int, fp: int, fn: int) -> dict[str, float | int]:
    return {
        "precision": tp / (tp + fp) if tp + fp else 0.0,
        "recall": tp / (tp + fn) if tp + fn else 0.0,
        "f1": 2 * tp / (2 * tp + fp + fn) if tp + fp + fn else 0.0,
        "tp": tp,
        "fp": fp,
        "fn": fn,
    }


def _overlaps(dets: list[dict], gts: list[dict]) -> tuple[np.ndarray, np.ndarray]:
    """``[len(dets), len(gts)]`` IoU and center-inside matrices, bit-identical to ``box_iou``."""
    a = np.array([d["bbox"] for d in dets], np.float64).reshape(-1, 4).T[:, :, None]
    b = np.array([g["bbox"] for g in gts], np.float64).reshape(-1, 4).T[:, None, :]
    iw = np.minimum(a[2], b[2]) - np.maximum(a[0], b[0])
    ih = np.minimum(a[3], b[3]) - np.maximum(a[1], b[1])
    inter = np.where((iw > 0) & (ih > 0), iw * ih, 0.0)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    iou = np.divide(inter, union, out=np.zeros_like(inter), where=union > 0)
    cx, cy = (a[0] + a[2]) / 2, (a[1] + a[3]) / 2
    return iou, (b[0] <= cx) & (cx <= b[2]) & (b[1] <= cy) & (cy <= b[3])


def _assign(dets: list[dict], iou: np.ndarray, ok: np.ndarray) -> list[tuple[int, int]]:
    """Greedy one-to-one matching over the ``ok`` pairs. IoU ties go to the first ground truth."""
    pairs = []
    if not iou.size:
        return pairs
    left = np.where(ok, iou, -1.0)
    for i in sorted(range(len(dets)), key=lambda i: -dets[i]["score"]):
        j = int(left[i].argmax())
        if left[i, j] >= 0:
            left[:, j] = -1.0
            pairs.append((i, j))
    return pairs


def match(dets: list[dict], gts: list[dict], center_hit: bool = False) -> list[tuple[int, int]]:
    """Role-agnostic one-to-one matching: best score first, each taking its best free IoU."""
    iou, centered = _overlaps(dets, gts)
    return _assign(dets, iou, centered if center_hit else iou >= IOU_MATCH)


class MetricAccumulator:
    """Scores the interactive ``elements`` list against ground truth that is not behind a modal."""

    def __init__(self, manifest: dict[str, Any]) -> None:
        self.manifest = manifest
        self.iou = [0, 0, 0]
        self.center = [0, 0, 0]
        self.role_correct = 0
        self.images = 0
        self.behind_modal_fp = 0
        self.behind_modal_gt = 0
        self.roles = defaultdict(lambda: [0, 0, 0])
        self.elem = {s: [0, 0, 0] for s in manifest["elemStates"]}
        self.screen = {s: [0, 0, 0] for s in manifest["screenStates"]}

    @staticmethod
    def _count(slot: list[int], predicted: bool, actual: bool) -> None:
        if predicted and actual:
            slot[0] += 1
        elif predicted:
            slot[1] += 1
        elif actual:
            slot[2] += 1

    def add(self, result: dict[str, Any], rec: dict[str, Any]) -> None:
        self.images += 1
        dets = result["elements"]
        everything = dets + result["suppressed"]
        front = [e for e in rec["elements"] if "occluded_behind_modal" not in e["states"]]
        behind = np.array(["occluded_behind_modal" in e["states"] for e in rec["elements"]], bool)

        # One overlap matrix serves every matching below.
        iou, centered = _overlaps(everything, rec["elements"])
        hit = iou >= IOU_MATCH
        shown = iou[: len(dets), ~behind]
        pairs = _assign(dets, shown, hit[: len(dets), ~behind])
        centers = _assign(dets, shown, centered[: len(dets), ~behind])
        for slot, n in ((self.iou, len(pairs)), (self.center, len(centers))):
            slot[0] += n
            slot[1] += len(dets) - n
            slot[2] += len(front) - n

        for i, j in pairs:
            same = dets[i]["role"] == front[j]["role"]
            self.role_correct += same
            if same:
                self.roles[front[j]["role"]][0] += 1
        for e in dets:
            self.roles[e["role"]][1] += 1
        for e in front:
            self.roles[e["role"]][2] += 1

        # Conservative: a stray detection counts if it overlaps or is centered on a hidden element.
        stray = (hit | centered)[: len(dets), behind].any(axis=1)
        stray[[i for i, _ in pairs]] = False
        self.behind_modal_gt += int(behind.sum())
        self.behind_modal_fp += int(stray.sum())

        # Element states are scored before suppression, otherwise occlusion is never measured.
        for i, j in _assign(everything, iou, hit):
            for s, slot in self.elem.items():
                self._count(slot, s in everything[i]["states"], s in rec["elements"][j]["states"])
        for s, slot in self.screen.items():
            self._count(slot, s in result["screen_states"], s in rec["screen_states"])

    def summary(self) -> dict[str, Any]:
        iou = prf(*self.iou)
        seen = {s: prf(*v) for s, v in self.screen.items() if any(v)}
        return {
            "images": self.images,
            "control_f1": iou["f1"],
            "precision": iou["precision"],
            "recall": iou["recall"],
            "iou_threshold": IOU_MATCH,
            "center_hit": prf(*self.center),
            "role_accuracy": self.role_correct / self.iou[0] if self.iou[0] else None,
            "behind_modal_fp": self.behind_modal_fp,
            "behind_modal_gt": self.behind_modal_gt,
            # Macro average over states that occur in the labels or in the predictions.
            "screen_state_f1": sum(m["f1"] for m in seen.values()) / len(seen) if seen else None,
            "screen_states": {s: prf(*v) for s, v in self.screen.items()},
            "elem_states": {s: prf(*v) for s, v in self.elem.items()},
            "roles": {
                r: prf(tp, n_det - tp, n_gt - tp)
                for r in self.manifest["roles"]
                if r in self.roles
                for tp, n_det, n_gt in [self.roles[r]]
            },
        }
