"""Evaluate a compiled lens with ONNX Runtime on CPU."""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path
from typing import Any

import numpy as np

from .dataset import iter_split_records, load_image, load_records
from .decode import decode
from .export_onnx import make_session, run_session
from .metrics import MetricAccumulator, screen_group_of
from .preprocess import preprocess_pil

MIN_LATENCY_RUNS = 50
BOOTSTRAP_RESAMPLES = 500


def bootstrap_ci_95(frames: list[dict[str, Any]]) -> dict[str, Any]:
    """Percentile bootstrap of the micro F1 scores over ``MetricAccumulator.frame_records``.

    Frames of one ``screen_group`` look alike, so whole groups are resampled. A frame without a group
    stands for itself, and with fewer than two groups every frame does.
    """
    groups = {f["group"] for f in frames if f["group"]}
    grouped = len(groups) >= 2
    units: dict[Any, np.ndarray] = {}
    for i, f in enumerate(frames):
        counts = [f[f"{m}_{k}"] for m in ("iou", "strict") for k in ("tp", "fp", "fn")]
        key = (f["group"],) if grouped and f["group"] else i
        units[key] = units.get(key, 0) + np.array(counts, np.int64)
    totals = np.stack(list(units.values()))
    picks = np.random.default_rng(0).integers(len(totals), size=(BOOTSTRAP_RESAMPLES, len(totals)))
    tp, fp, fn = totals[picks].sum(axis=1).reshape(-1, 2, 3).transpose(2, 0, 1)
    f1 = 2 * tp / np.maximum(2 * tp + fp + fn, 1)
    low, high = np.percentile(f1, [2.5, 97.5], axis=0).tolist()
    return {
        "control_f1": [low[0], high[0]],
        "strict_control_f1": [low[1], high[1]],
        "groups": len(groups),
        "unit": "screen_group" if grouped else "frame",
    }


def split_overlap(
    dataset: str | Path, split: str, records: list[dict[str, Any]]
) -> dict[str, Any] | None:
    """What ``records`` share with the training split. None when there is nothing to compare."""
    train = [] if split == "train" else [rec for _, rec in iter_split_records(dataset, "train")]
    if not train:
        return None

    def groups(recs: list[dict[str, Any]]) -> set[str]:
        return {group for rec in recs if (group := screen_group_of(rec))}

    def sha256(path: Path) -> bytes:
        with path.open("rb") as file:
            return hashlib.file_digest(file, "sha256").digest()

    root = Path(dataset)
    images = [root / rec["image"] for rec in records]
    sizes = {path.stat().st_size for path in images}
    try:
        # Equal files have equal sizes, so only those need hashing.
        candidates = {root / rec["image"] for rec in train}
        seen = {sha256(path) for path in candidates if path.stat().st_size in sizes}
        duplicates = sum(sha256(path) in seen for path in images) if seen else 0
    except FileNotFoundError:  # evaluation itself does not need the training images
        duplicates = None
    return {
        "shared_screen_groups": sorted(groups(train) & groups(records)),
        "exact_image_duplicates": duplicates,
    }


def evaluate_lens(
    lens_dir: str | Path,
    dataset: str | Path,
    split: str = "test",
    threads: int = 4,
    threshold: float | None = None,
) -> dict[str, Any]:
    lens = Path(lens_dir)
    manifest = json.loads((lens / "lens.json").read_text())
    session = make_session(lens / "model.onnx", threads)
    records = load_records(
        dataset, split, manifest["roles"], manifest["elemStates"], manifest["screenStates"]
    )
    if not records:
        raise ValueError(f"split {split!r} of {dataset} is empty")

    acc = MetricAccumulator(manifest)
    latencies: list[float] = []
    warmed: set[tuple[int, ...]] = set()
    repeats = -(-MIN_LATENCY_RUNS // len(records))
    for rec in records:
        tensor, spec = preprocess_pil(
            load_image(dataset, rec), manifest["maxSide"], manifest["inputStride"]
        )
        if tensor.shape not in warmed:
            warmed.add(tensor.shape)
            for _ in range(3):
                run_session(session, tensor)
        for _ in range(repeats):
            start = time.perf_counter()
            outputs = run_session(session, tensor)
            latencies.append((time.perf_counter() - start) * 1000)
        acc.add(decode(outputs, spec, manifest, threshold), rec)

    return {
        "lens": f"{manifest['name']}@{manifest['version']}",
        "split": split,
        "threshold": manifest["defaultThreshold"] if threshold is None else threshold,
        **acc.summary(),
        "bootstrap_ci_95": bootstrap_ci_95(acc.frame_records),
        "split_overlap": split_overlap(dataset, split, records),
        "ort_latency_ms": {
            "median": float(np.median(latencies)),
            "p95": float(np.percentile(latencies, 95)),
            "runs": len(latencies),
            "threads": threads,
        },
        "onnx_size_mb": (lens / "model.onnx").stat().st_size / 1e6,
    }


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Evaluate a uilens ONNX lens on CPU.")
    p.add_argument("--lens", required=True, help="directory with model.onnx and lens.json")
    p.add_argument("--dataset", required=True)
    p.add_argument("--split", choices=["val", "test"], default="test")
    p.add_argument("--threads", type=int, default=4)
    p.add_argument("--threshold", type=float, help="override defaultThreshold")
    p.add_argument("--out", help="also write the JSON report here")
    a = p.parse_args(argv)
    report = json.dumps(evaluate_lens(a.lens, a.dataset, a.split, a.threads, a.threshold), indent=2)
    if a.out:
        Path(a.out).write_text(report + "\n")
    print(report)


if __name__ == "__main__":
    main()
