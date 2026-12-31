#!/usr/bin/env python3
"""Fair apples-to-apples benchmark comparing Universal AetherUI v6 (minpeter/aether)
against App-Compiled uilens on the exact same unseen clean-room webapp test split.

Run from trainer/ venv (after installing aether-ui):
  uv run python ../benchmarks/compare-aether.py \
    --dataset ../data/webapp \
    --uilens ../runs/webapp-lens \
    --models aether-v6-nano aether-v6-s \
    --out ../runs/benchmark-comparison.json
"""

from __future__ import annotations

import argparse
import inspect
import json
import sys
import time
from pathlib import Path

import numpy as np

# Import uilens_trainer's exact MetricAccumulator & dataset loader so metrics are 100% identical.
from uilens_trainer.dataset import load_image, load_records
from uilens_trainer.decode import decode
from uilens_trainer.eval import evaluate_lens
from uilens_trainer.export_onnx import make_session, run_session
from uilens_trainer.metrics import MetricAccumulator
from uilens_trainer.preprocess import preprocess_pil


def measure_uilens_py_e2e(lens_dir: Path, dataset: Path, manifest: dict, split: str = "test", threads: int = 4) -> dict:
    """Measure full Python E2E (preprocess + ORT + decode) to match AetherDetector.detect() scope."""
    session = make_session(lens_dir / "model.onnx", threads)
    records = load_records(
        dataset, split, manifest["roles"], manifest["elemStates"], manifest["screenStates"]
    )
    latencies: list[float] = []
    # Warmup
    first_img = load_image(dataset, records[0])
    for _ in range(3):
        tensor, spec = preprocess_pil(first_img, manifest["maxSide"], manifest["inputStride"])
        decode(run_session(session, tensor), spec, manifest)
    for rec in records:
        img = load_image(dataset, rec)
        t0 = time.perf_counter()
        tensor, spec = preprocess_pil(img, manifest["maxSide"], manifest["inputStride"])
        outputs = run_session(session, tensor)
        decode(outputs, spec, manifest)
        latencies.append((time.perf_counter() - t0) * 1000)
    return {
        "median": float(np.median(latencies)),
        "p95": float(np.percentile(latencies, 95)),
        "runs": len(latencies),
        "threads": threads,
        "note": "Python full E2E (preprocess_pil + ORT + decode), apples-to-apples with AetherDetector.detect()",
    }


def load_aether_detector(model_id: str, threads: int):
    """The detector on CPU, and what is known about its ONNX Runtime thread count.

    ONNX Runtime fixes the thread count when a session is created, so it can only be passed to the
    constructor. ``applied`` is read back from the live session. It is None when the installed
    aether-ui does not expose one, because then nothing confirms the setting.
    """
    from aether_ui import AetherDetector

    accepts_threads = "threads" in inspect.signature(AetherDetector.__init__).parameters
    options = {"threads": threads} if accepts_threads else {}
    detector = AetherDetector(model_id, providers=["CPUExecutionProvider"], **options)

    session = getattr(detector, "session", None)
    effective = None
    if hasattr(session, "get_session_options"):
        effective = session.get_session_options().intra_op_num_threads  # 0 is ORT's own default
    report = {
        "requested": threads,
        "passed_to_constructor": accepts_threads,
        "session_intra_op_num_threads": effective,
        "applied": None if effective is None else effective == threads,
    }
    if not report["applied"]:
        print(f"[warn] {model_id}: {threads} threads not confirmed: {report}", file=sys.stderr)
    return detector, report


def evaluate_aether_model(
    model_id: str,
    dataset: Path,
    manifest: dict,
    split: str = "test",
    threads: int = 4,
) -> dict:
    detector, thread_report = load_aether_detector(model_id, threads)

    records = load_records(
        dataset, split, manifest["roles"], manifest["elemStates"], manifest["screenStates"]
    )
    acc = MetricAccumulator(manifest)
    latencies: list[float] = []

    # Warmup on first image
    first_img = load_image(dataset, records[0])
    for _ in range(3):
        detector.detect(first_img)

    for rec in records:
        img = load_image(dataset, rec)
        t0 = time.perf_counter()
        dets = detector.detect(img)
        latencies.append((time.perf_counter() - t0) * 1000)

        elements = [
            {
                "role": getattr(d, "role", "button") or "button",
                "bbox": [float(d.x1), float(d.y1), float(d.x2), float(d.y2)],
                "center": [float((d.x1 + d.x2) / 2.0), float((d.y1 + d.y2) / 2.0)],
                "score": float(d.score),
                "states": [],
            }
            for d in dets
        ]
        pred = {
            "elements": elements,
            "suppressed": [],
            "screen_states": [],
            "screen_scores": {},
        }
        acc.add(pred, rec)

    summary = acc.summary()
    model_size_mb = None
    for attr in ("model_path", "onnx_path"):
        p = getattr(detector, attr, None)
        if p and Path(p).exists():
            model_size_mb = Path(p).stat().st_size / 1e6
            break

    return {
        "model": f"minpeter/aether:{model_id}",
        "type": "universal_zero_shot_sota",
        "split": split,
        "control_f1": summary["control_f1"],
        "precision": summary["precision"],
        "recall": summary["recall"],
        "center_hit_f1": summary["center_hit"]["f1"],
        "behind_modal_fp": summary["behind_modal_fp"],
        "latency_ms": {
            "median": float(np.median(latencies)),
            "p95": float(np.percentile(latencies, 95)),
            "runs": len(latencies),
            "threads": thread_report,
            "note": "AetherDetector.detect() full E2E (preprocess + ORT + decode)",
        },
        "onnx_size_mb": model_size_mb,
    }


THREADS = 4


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--dataset", required=True)
    p.add_argument("--uilens", required=True)
    p.add_argument("--split", default="test")
    p.add_argument("--models", nargs="+", default=["aether-v6-nano", "aether-v6-s"])
    p.add_argument("--out", help="Output JSON path")
    args = p.parse_args()

    dataset = Path(args.dataset)
    lens_dir = Path(args.uilens)
    manifest = json.loads((lens_dir / "lens.json").read_text())

    uilens_res = evaluate_lens(lens_dir, dataset, split=args.split, threads=THREADS)
    uilens_res["py_e2e_latency_ms"] = measure_uilens_py_e2e(lens_dir, dataset, manifest, split=args.split, threads=THREADS)
    results = {
        "dataset": str(dataset),
        "split": args.split,
        "uilens": uilens_res,
        "baselines": [],
    }

    had_error = False
    for m in args.models:
        try:
            res = evaluate_aether_model(m, dataset, manifest, split=args.split, threads=THREADS)
            results["baselines"].append(res)
        except Exception as exc:
            had_error = True
            print(f"[error] Failed evaluating {m}: {exc}", file=sys.stderr)
            results["baselines"].append({"model": m, "error": str(exc)})

    out_text = json.dumps(results, indent=2)
    print(out_text)
    if args.out:
        Path(args.out).write_text(out_text + "\n")
    if had_error:
        sys.exit(1)


if __name__ == "__main__":
    main()
