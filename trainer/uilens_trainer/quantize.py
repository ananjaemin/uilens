"""Architecture-aware post-training quantization for a UiLens ONNX model."""

from __future__ import annotations

import os
import shutil
import tempfile
from collections import defaultdict
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import onnx
from onnxruntime.quantization import CalibrationDataReader, QuantType
from onnxruntime.quantization.calibrate import (
    PercentileCalibrater,
    TensorsData,
    create_calibrator,
)
from onnxruntime.quantization.qdq_quantizer import QDQQuantizer
from onnxruntime.quantization.quant_utils import load_model_with_shape_infer
from onnxruntime.quantization.shape_inference import quant_pre_process

from .dataset import iter_split_records, load_image, load_records
from .decode import decode
from .export_onnx import PARITY_SHAPES, make_session, max_abs_diff, run_session
from .metrics import MetricAccumulator
from .model import OUTPUT_NAMES
from .preprocess import OUTPUT_STRIDE, preprocess_pil
from .presets import INPUT_STRIDE

QUANTIZE_LEVELS = ("balanced", "accurate")
OP_TYPES = ["Conv", "Gemm", "Relu", "Add"]
BACKBONE_PREFIX = "/net/backbone/"
# Everything outside these scopes stays in FP32. `balanced` keeps the FPN and the detection heads.
# `accurate` keeps every output head, and also the most sensitive backbone Convs.
QUANTIZED_PREFIXES = {
    "balanced": (BACKBONE_PREFIX, "/net/screen_state/"),
    "accurate": (BACKBONE_PREFIX,),
}
SENSITIVITY_FRAMES = 8
SENSITIVE_CONVS = 5
VALIDATION_FRAMES = 200
MAX_WORKERS = 6


class _CalibrationReader(CalibrationDataReader):
    def __init__(self, frames: Iterable[np.ndarray]) -> None:
        self._inputs = ({"image": frame} for frame in frames)

    def get_next(self) -> dict[str, np.ndarray] | None:
        return next(self._inputs, None)


class _PercentileCalibrater(PercentileCalibrater):
    """Collects histograms only for tensors next to nodes that will be quantized.

    ORT's calibrators filter by op type alone, so excluded FPN and head tensors, the largest in
    the model, would be binned and then never used.
    """

    def __init__(self, model: Path, ops: list[str], excluded: Iterable[str]) -> None:
        super().__init__(
            model,
            op_types_to_calibrate=ops,
            augmented_model_path=model.parent / "augmented.onnx",
            symmetric=True,
            percentile=99.99,
        )
        self._excluded = set(excluded)
        self.augment_graph()
        self.create_inference_session()

    def select_tensors_to_calibrate(self, model: onnx.ModelProto) -> tuple[set[str], dict]:
        kept = onnx.ModelProto()
        kept.CopyFrom(model)
        del kept.graph.node[:]
        kept.graph.node.extend(n for n in model.graph.node if n.name not in self._excluded)
        return super().select_tensors_to_calibrate(kept)


def _sample_indices(length: int, count: int) -> list[int]:
    return np.linspace(0, length - 1, min(length, count), dtype=int).tolist()


def _stratified_sample(records: list[dict[str, Any]], count: int) -> list[dict[str, Any]]:
    """Take turns between the (width, height, screen states) buckets until ``count`` is reached.

    Larger buckets go first, so they are the ones covered when there are more buckets than frames.
    """
    buckets: dict[tuple[Any, ...], list[dict[str, Any]]] = defaultdict(list)
    for rec in records:
        states = tuple(sorted(rec.get("screen_states") or []))
        buckets[rec["width"], rec["height"], states].append(rec)
    groups = sorted(buckets.values(), key=len, reverse=True)
    quotas = [0] * len(groups)
    left = min(count, len(records))
    while left:
        for i, group in enumerate(groups):
            if left and quotas[i] < len(group):
                quotas[i] += 1
                left -= 1
    return [
        group[i]
        for group, quota in zip(groups, quotas, strict=True)
        for i in _sample_indices(len(group), quota)
    ]


def _frames(
    root: Path, records: Iterable[dict[str, Any]], max_side: int, input_stride: int
) -> Iterable[np.ndarray]:
    for rec in records:
        yield preprocess_pil(load_image(root, rec), max_side, input_stride)[0]


def _percentile_ranges(
    model: Path, frames: Iterable[np.ndarray], ops: list[str], excluded: Iterable[str]
) -> TensorsData:
    calibrator = _PercentileCalibrater(model, ops, excluded)
    # ORT stacks activations within collect_data. Separate calls merge the
    # histograms while allowing each frame to have its own H and W.
    for frame in frames:
        calibrator.collect_data(_CalibrationReader((frame,)))
    return calibrator.compute_data()


def _minmax_ranges(model: Path, frames: Iterable[np.ndarray], ops: list[str]) -> TensorsData:
    calibrator = create_calibrator(model, ops, model.parent / "augmented.onnx")
    # MinMax reduces activations inside the graph. A single pass collects the
    # scalar bounds and avoids ORT 1.18's broken incremental MinMax merge.
    calibrator.collect_data(_CalibrationReader(frames))
    return calibrator.compute_data()


def _write_qdq(
    source: onnx.ModelProto,
    target: Path,
    ranges: TensorsData,
    ops: list[str],
    *,
    only: list[str] | None = None,
    exclude: list[str] | None = None,
) -> None:
    # The QDQ backend of quantize_static accepts precomputed ranges, including on
    # ORT 1.18 where quantize_static has no calibration cache or strided collector.
    # The quantizer edits its model in place, so it gets a copy.
    model = onnx.ModelProto()
    model.CopyFrom(source)
    quantizer = QDQQuantizer(
        model,
        per_channel=True,
        reduce_range=False,
        weight_qType=QuantType.QInt8,
        activation_qType=QuantType.QUInt8,
        tensors_range=ranges,
        nodes_to_quantize=only or [],
        nodes_to_exclude=exclude or [],
        op_types_to_quantize=ops,
        extra_options={},
    )
    quantizer.quantize_model()
    quantizer.model.save_model_to_file(str(target))


def _sensitive_convs(model: Path, convs: list[str], frames: list[np.ndarray]) -> list[str]:
    names = ["hm", "wh", "reg", "elem_state"]
    session = make_session(model, threads=2)
    reference = [session.run(names, {"image": frame}) for frame in frames]
    ranges = _minmax_ranges(model, frames, ["Conv"])
    source = load_model_with_shape_infer(model)

    def score(item: tuple[int, str]) -> float:
        index, name = item
        target = model.parent / f"sensitivity-{index}.onnx"
        _write_qdq(source, target, ranges, ["Conv"], only=[name])
        session = make_session(target, threads=1)
        target.unlink()
        errors = [
            np.mean((actual - expected) ** 2, dtype=np.float64) / (expected.var() + 1e-12)
            for frame, outputs in zip(frames, reference, strict=True)
            for actual, expected in zip(session.run(names, {"image": frame}), outputs, strict=True)
        ]
        return float(np.mean(errors))

    # Sessions release the GIL and use one thread each, so workers scale with the cores.
    with ThreadPoolExecutor(min(MAX_WORKERS, os.cpu_count() or 1)) as pool:
        scores = dict(zip(convs, pool.map(score, enumerate(convs)), strict=True))
    return sorted(convs, key=scores.__getitem__, reverse=True)[:SENSITIVE_CONVS]


def _accuracy(acc: MetricAccumulator) -> dict[str, Any]:
    summary = acc.summary()
    states = summary["screen_states"].values()
    wrong = sum(s["fp"] + s["fn"] for s in states)
    keys = ("control_f1", "precision", "recall", "role_accuracy", "screen_state_f1")
    return {
        **{key: summary[key] for key in keys},
        "screen_state_accuracy": 1 - wrong / (acc.images * len(states)),
    }


def _compare_models(
    fp32: Path,
    int8: Path,
    root: Path,
    records: list[dict[str, Any]],
    max_side: int,
    input_stride: int,
    manifest: dict[str, Any] | None,
) -> dict[str, Any]:
    """FP32 vs INT8 on real frames. Accuracy needs labels, so it is skipped without a manifest."""
    sessions = {"fp32": make_session(fp32), "int8": make_session(int8)}
    scores = {key: MetricAccumulator(manifest) for key in sessions} if manifest else {}
    worst = dict.fromkeys(OUTPUT_NAMES, 0.0)
    for rec in records:
        tensor, spec = preprocess_pil(load_image(root, rec), max_side, input_stride)
        outputs = {key: run_session(session, tensor) for key, session in sessions.items()}
        for name in OUTPUT_NAMES:
            diff = max_abs_diff(name, outputs["fp32"][name], outputs["int8"][name])
            worst[name] = max(worst[name], diff)
        for key, acc in scores.items():
            acc.add(decode(outputs[key], spec, manifest), rec)
    return {
        "frames": len(records),
        "max_abs_diff": worst,
        **{key: _accuracy(acc) for key, acc in scores.items()},
    }


def quantize_onnx_model(
    model_path: str | Path,
    output_path: str | Path,
    calib_dataset: str | Path,
    *,
    calib_split: str = "train",
    calib_samples: int = 64,
    level: str = "balanced",
    max_side: int = 640,
    input_stride: int = INPUT_STRIDE,
    manifest: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Write a mixed-precision QDQ model and compare it with its UiLens FP32 export.

    The comparison runs on the ``val`` split, or on the calibration frames when there is none.
    With a ``manifest``, both models are also scored against the ``val`` labels.
    """
    if level not in QUANTIZE_LEVELS:
        raise ValueError(f"unknown quantization level: {level}")
    if calib_split not in ("train", "val"):
        raise ValueError(f"unknown calibration split: {calib_split}")
    if calib_samples < 1:
        raise ValueError("calib_samples must be at least 1")
    root = Path(calib_dataset)
    records = [rec for _, rec in iter_split_records(root, calib_split)]
    if not records:
        raise ValueError(f"calibration split {calib_split!r} is empty in {root}")
    records = _stratified_sample(records, calib_samples)
    # Read the labels now, so that a dataset for another lens fails before calibration.
    if manifest:
        val = load_records(
            root, "val", manifest["roles"], manifest["elemStates"], manifest["screenStates"]
        )
    else:
        val = [rec for _, rec in iter_split_records(root, "val")]
    val = [val[i] for i in _sample_indices(len(val), VALIDATION_FRAMES)] if val else []

    source, destination = Path(model_path), Path(output_path)
    fp32_size = source.stat().st_size
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".uilens-ptq-", dir=destination.parent) as tmp:
        work = Path(tmp)
        original, model, target = (work / name for name in ("fp32.onnx", "prepared.onnx", "int8.onnx"))
        shutil.copyfile(source, original)
        # Keep Torch export node scopes intact for architecture-aware exclusions.
        quant_pre_process(original, model, skip_optimization=True, skip_symbolic_shape=True)
        prepared = onnx.load(model)
        nodes = prepared.graph.node
        convs = [n.name for n in nodes if n.op_type == "Conv" and n.name.startswith(BACKBONE_PREFIX)]
        if not convs:
            raise ValueError("ONNX model has no UiLens backbone Conv nodes")
        excluded = [n.name for n in nodes if not n.name.startswith(QUANTIZED_PREFIXES[level])]
        sensitive = []
        if level == "accurate":
            sample = _stratified_sample(records, SENSITIVITY_FRAMES)
            frames = list(_frames(root, sample, max_side, input_stride))
            sensitive = _sensitive_convs(model, convs, frames)
            excluded.extend(sensitive)
        ranges = _percentile_ranges(
            model, _frames(root, records, max_side, input_stride), OP_TYPES, excluded
        )
        _write_qdq(prepared, target, ranges, OP_TYPES, exclude=excluded)

        onnx.checker.check_model(str(target))
        session = make_session(target)
        for h, w in PARITY_SHAPES:
            outputs = run_session(session, np.zeros((1, 3, h, w), dtype=np.float32))
            for name, value in outputs.items():
                expected_shape = () if name == "screen_state" else (
                    h // OUTPUT_STRIDE, w // OUTPUT_STRIDE
                )
                if value.shape[2:] != expected_shape or not np.isfinite(value).all():
                    raise RuntimeError(f"invalid INT8 ONNX output {name} at shape {(h, w)}")
        validation = {
            "split": "val" if val else calib_split,
            **_compare_models(
                original, target, root, val or records, max_side, input_stride,
                manifest if val else None,
            ),
        }
        int8_size = target.stat().st_size
        target.replace(destination)

    return {
        "quantization": "int8",
        "quantize_level": level,
        "fp32_size_mb": fp32_size / 1e6,
        "onnx_size_mb": int8_size / 1e6,
        "calib_samples": len(records),
        "excluded_nodes": excluded,
        "sensitive_backbone_convs": sensitive,
        "validation": validation,
    }
