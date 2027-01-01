"""Detection and state metrics shared by in-training validation and ``uilens-eval``."""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from typing import Any

import numpy as np

IOU_MATCH = 0.5
IOU_TIGHT = 0.75
# A frame whose strict F1 is below this should have been handed to a VLM.
BAD_FRAME_F1 = 0.8
# Default `minScore` of the runtime's `selectTarget`.
TARGET_MIN_SCORE = 0.5
# Matches the runtime's default `fallbackThreshold` in docs/SPEC.md.
FALLBACK_MEAN_SCORE = 0.5
FALLBACK_TOP_N = 5
CALIBRATION_BINS = 10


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


def screen_group_of(rec: dict[str, Any]) -> str | None:
    """Screen group from ``meta.screenGroup`` (written by ``@uilens/capture``) or ``screen_group``."""
    meta = rec.get("meta")
    group = meta.get("screenGroup") if isinstance(meta, dict) else None
    if not group:
        group = rec.get("screen_group")
    return group if isinstance(group, str) and group else None


def needs_fallback(result: dict[str, Any]) -> bool:
    """The decoder's own verdict when it has one, else the runtime's rule on detections alone."""
    if "needs_fallback" in result:
        return bool(result["needs_fallback"])
    top = sorted((e["score"] for e in result["elements"]), reverse=True)[:FALLBACK_TOP_N]
    if not top:
        return "empty_state" not in result["screen_states"]
    return sum(top) / len(top) < FALLBACK_MEAN_SCORE


class MetricAccumulator:
    """Scores the interactive ``elements`` list against ground truth that is not behind a modal.

    "Strict" means that the role must match too, as an agent picks its click target by role.
    """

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
        self.strict = [0, 0, 0]
        self.strict_center = [0, 0, 0]
        self.strict_tight = [0, 0, 0]
        self.false_occluded = 0
        self.scored: list[tuple[float, bool]] = []  # every detection: score, strictly matched
        self.fallback = {"bad_frames": 0, "flagged_frames": 0, "caught_bad_frames": 0}
        self.acts = {"total_acts": 0, "correct_acts": 0, "unsafe_acts": 0}
        self.frame_records: list[dict[str, Any]] = []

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
        same_role = (
            np.array([e["role"] for e in dets], str)[:, None]
            == np.array([e["role"] for e in front], str)[None]
        )
        on_target = centered[: len(dets), ~behind] & same_role
        strict = _assign(dets, shown, hit[: len(dets), ~behind] & same_role)
        for slot, n in (
            (self.iou, len(pairs)),
            (self.center, len(centers)),
            (self.strict, len(strict)),
            (self.strict_center, len(_assign(dets, shown, on_target))),
            (self.strict_tight, len(_assign(dets, shown, (shown >= IOU_TIGHT) & same_role))),
        ):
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

        # Hidden elements compete for the suppressed boxes, so a correct suppression never counts.
        missed = ~behind
        missed[np.flatnonzero(~behind)[[j for _, j in pairs]]] = False
        lost = _assign(result["suppressed"], iou[len(dets) :], hit[len(dets) :] & (missed | behind))
        self.false_occluded += sum(bool(missed[j]) for _, j in lost)

        self._add_reliability(result, rec, front, len(pairs), {i for i, _ in strict}, on_target)

        # Element states are scored before suppression, otherwise occlusion is never measured.
        for i, j in _assign(everything, iou, hit):
            for s, slot in self.elem.items():
                self._count(slot, s in everything[i]["states"], s in rec["elements"][j]["states"])
        for s, slot in self.screen.items():
            self._count(slot, s in result["screen_states"], s in rec["screen_states"])

    def _add_reliability(
        self,
        result: dict[str, Any],
        rec: dict[str, Any],
        front: list[dict],
        iou_tp: int,
        strict: set[int],
        on_target: np.ndarray,
    ) -> None:
        """Per-frame statistics. ``strict`` holds the indices of the strictly matched detections."""
        dets = result["elements"]
        self.scored += [(float(e["score"]), i in strict) for i, e in enumerate(dets)]
        frame = {"group": screen_group_of(rec)}
        for name, tp in (("strict", len(strict)), ("iou", iou_tp)):
            frame[f"{name}_tp"] = tp
            frame[f"{name}_fp"] = len(dets) - tp
            frame[f"{name}_fn"] = len(front) - tp
        self.frame_records.append(frame)

        if dets or front:
            bad = self._strict_f1(frame) < BAD_FRAME_F1
            flagged = needs_fallback(result)
            self.fallback["bad_frames"] += bad
            self.fallback["flagged_frames"] += flagged
            self.fallback["caught_bad_frames"] += bad and flagged

        # What `selectTarget({ role })` would click: it acts only on a single confident detection.
        confident = [i for i, e in enumerate(dets) if e["score"] >= TARGET_MIN_SCORE]
        found = Counter(dets[i]["role"] for i in confident)
        actual = Counter(e["role"] for e in front)
        for i in confident:
            role = dets[i]["role"]
            if found[role] == 1:
                # With several real candidates, the click was a guess even if it hit one of them.
                correct = actual[role] == 1 and bool(on_target[i].any())
                self.acts["total_acts"] += 1
                self.acts["correct_acts" if correct else "unsafe_acts"] += 1

    @staticmethod
    def _strict_f1(frame: dict[str, Any]) -> float:
        return prf(frame["strict_tp"], frame["strict_fp"], frame["strict_fn"])["f1"]

    def _calibration(self) -> dict[str, float | None]:
        n = len(self.scored)
        if not n:
            return dict.fromkeys(("mean_score", "strict_precision", "signed_bias", "ece"))
        bins = defaultdict(list)
        for score, correct in self.scored:
            index = min(max(int(score * CALIBRATION_BINS), 0), CALIBRATION_BINS - 1)
            bins[index].append(score - correct)
        # fsum, so that the order of the frames does not change the result.
        mean_score = math.fsum(score for score, _ in self.scored) / n
        precision = self.strict[0] / n
        return {
            "mean_score": mean_score,
            "strict_precision": precision,
            "signed_bias": mean_score - precision,  # positive when overconfident
            "ece": math.fsum(abs(math.fsum(gaps)) for gaps in bins.values()) / n,
        }

    def _reliability(self) -> dict[str, Any]:
        strict = prf(*self.strict)
        false_scores = [score for score, correct in self.scored if not correct]
        confident_fp = sum(s >= 0.5 for s in false_scores)
        # Frames with nothing to find and nothing found have no F1.
        frames = [
            self._strict_f1(f)
            for f in self.frame_records
            if f["strict_tp"] + f["strict_fp"] + f["strict_fn"]
        ]
        bad, flagged, caught = self.fallback.values()
        acts = self.acts["total_acts"]
        return {
            "strict_control_f1": strict["f1"],
            "strict_control": strict,
            "strict_center_hit": prf(*self.strict_center),
            "iou75_f1": prf(*self.strict_tight)["f1"],
            "false_occluded": self.false_occluded,
            "high_conf_fp": {
                "ge_0_5": confident_fp,
                "ge_0_7": sum(s >= 0.7 for s in false_scores),
                "per_frame_0_5": confident_fp / self.images if self.images else 0.0,
            },
            "calibration": self._calibration(),
            "worst_frame_strict_f1": min(frames, default=None),
            "macro_frame_strict_f1": math.fsum(frames) / len(frames) if frames else None,
            "frames_below_0_8": sum(f1 < BAD_FRAME_F1 for f1 in frames),
            "fallback_eval": {
                **self.fallback,
                "recall": caught / bad if bad else None,
                "precision": caught / flagged if flagged else None,
            },
            "target_safety": {
                **self.acts,
                "unsafe_rate": self.acts["unsafe_acts"] / acts if acts else None,
            },
        }

    def summary(self) -> dict[str, Any]:
        iou = prf(*self.iou)
        screen_cells = self.images * len(self.screen)
        screen_wrong = sum(fp + fn for _, fp, fn in self.screen.values())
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
            # Rare states make the macro F1 jump, so read it next to the plain accuracy.
            "screen_state_accuracy": 1 - screen_wrong / screen_cells if screen_cells else None,
            "screen_states": {s: prf(*v) for s, v in self.screen.items()},
            "elem_states": {s: prf(*v) for s, v in self.elem.items()},
            "roles": {
                r: prf(tp, n_det - tp, n_gt - tp)
                for r in self.manifest["roles"]
                if r in self.roles
                for tp, n_det, n_gt in [self.roles[r]]
            },
            **self._reliability(),
        }
