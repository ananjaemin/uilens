"""Evaluate a compiled lens with ONNX Runtime on CPU."""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path
from typing import Any

import numpy as np

from .dataset import load_image, load_records
from .decode import decode
from .export_onnx import make_session, run_session
from .metrics import MetricAccumulator
from .preprocess import preprocess_pil

MIN_LATENCY_RUNS = 50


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
