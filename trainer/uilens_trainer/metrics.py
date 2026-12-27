"""Detection and state metrics shared by in-training validation and ``uilens-eval``."""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from .decode import box_iou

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


def _center_in(box: list[float], target: list[float]) -> bool:
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    return target[0] <= cx <= target[2] and target[1] <= cy <= target[3]


def match(dets: list[dict], gts: list[dict], center_hit: bool = False) -> list[tuple[int, int]]:
    """Role-agnostic one-to-one matching: best score first, each taking its best free IoU."""
    pairs, free = [], set(range(len(gts)))
    for i in sorted(range(len(dets)), key=lambda i: -dets[i]["score"]):
        best, best_iou = None, -1.0
        for j in sorted(free):
            iou = box_iou(dets[i]["bbox"], gts[j]["bbox"])
            ok = _center_in(dets[i]["bbox"], gts[j]["bbox"]) if center_hit else iou >= IOU_MATCH
            if ok and iou > best_iou:
                best, best_iou = j, iou
        if best is not None:
            free.remove(best)
            pairs.append((i, best))
    return pairs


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
        behind = [e for e in rec["elements"] if "occluded_behind_modal" in e["states"]]
        front = [e for e in rec["elements"] if "occluded_behind_modal" not in e["states"]]

        pairs = match(dets, front)
        for slot, n in ((self.iou, len(pairs)), (self.center, len(match(dets, front, True)))):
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
        matched = {i for i, _ in pairs}
        self.behind_modal_gt += len(behind)
        self.behind_modal_fp += sum(
            any(
                box_iou(d["bbox"], g["bbox"]) >= IOU_MATCH or _center_in(d["bbox"], g["bbox"])
                for g in behind
            )
            for i, d in enumerate(dets)
            if i not in matched
        )

        # Element states are scored before suppression, otherwise occlusion is never measured.
        everything = dets + result["suppressed"]
        for i, j in match(everything, rec["elements"]):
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
