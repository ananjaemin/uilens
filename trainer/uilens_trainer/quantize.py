"""Architecture-aware post-training quantization for a UiLens ONNX model."""

from __future__ import annotations

import shutil
import tempfile
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import numpy as np
import onnx
from onnxruntime.quantization import CalibrationDataReader, CalibrationMethod, QuantType
from onnxruntime.quantization.calibrate import TensorsData, create_calibrator
from onnxruntime.quantization.qdq_quantizer import QDQQuantizer
from onnxruntime.quantization.shape_inference import quant_pre_process

from .dataset import iter_split_records, load_image
from .export_onnx import PARITY_SHAPES, make_session, run_session
from .preprocess import OUTPUT_STRIDE, preprocess_pil
from .presets import INPUT_STRIDE

QUANTIZE_LEVELS = ("balanced", "accurate")
OP_TYPES = ["Conv", "Gemm", "Relu", "Add"]
BACKBONE_PREFIX = "/net/backbone/"
QUANTIZED_PREFIXES = (BACKBONE_PREFIX, "/net/screen_state/")
SENSITIVITY_FRAMES = 8
SENSITIVE_CONVS = 5


class _CalibrationReader(CalibrationDataReader):
    def __init__(self, frames: Iterable[np.ndarray]) -> None:
        self._inputs = ({"image": frame} for frame in frames)

    def get_next(self) -> dict[str, np.ndarray] | None:
        return next(self._inputs, None)


def _sample_indices(length: int, count: int) -> list[int]:
    return np.linspace(0, length - 1, min(length, count), dtype=int).tolist()


def _frames(
    root: Path, records: Iterable[dict[str, Any]], max_side: int, input_stride: int
) -> Iterable[np.ndarray]:
    for rec in records:
        yield preprocess_pil(load_image(root, rec), max_side, input_stride)[0]


def _collect_ranges(
    model: Path,
    frames: Iterable[np.ndarray],
    method: CalibrationMethod,
    ops: list[str],
) -> TensorsData:
    calibrator = create_calibrator(
        model,
        op_types_to_calibrate=ops,
        augmented_model_path=model.parent / "augmented.onnx",
        calibrate_method=method,
        extra_options={"percentile": 99.99},
    )
    if method == CalibrationMethod.Percentile:
        # ORT stacks activations within collect_data. Separate calls merge the
        # histograms while allowing each frame to have its own H and W.
        for frame in frames:
            calibrator.collect_data(_CalibrationReader((frame,)))
    else:
        # MinMax reduces activations inside the graph. A single pass collects the
        # scalar bounds and avoids ORT 1.18's broken incremental MinMax merge.
        calibrator.collect_data(_CalibrationReader(frames))
    return calibrator.compute_data()


def _write_qdq(
    source: Path,
    target: Path,
    ranges: TensorsData,
    ops: list[str],
    *,
    only: list[str] | None = None,
    exclude: list[str] | None = None,
) -> None:
    # The QDQ backend of quantize_static accepts precomputed ranges, including on
    # ORT 1.18 where quantize_static has no calibration cache or strided collector.
    quantizer = QDQQuantizer(
        onnx.load(source),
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
    ranges = _collect_ranges(model, frames, CalibrationMethod.MinMax, ["Conv"])
    target = model.parent / "sensitivity.onnx"
    scores = {}
    for name in convs:
        _write_qdq(model, target, ranges, ["Conv"], only=[name])
        session = make_session(target, threads=2)
        errors = [
            np.mean((actual - expected) ** 2, dtype=np.float64) / (expected.var() + 1e-12)
            for frame, outputs in zip(frames, reference, strict=True)
            for actual, expected in zip(session.run(names, {"image": frame}), outputs, strict=True)
        ]
        scores[name] = float(np.mean(errors))
    return sorted(convs, key=scores.__getitem__, reverse=True)[:SENSITIVE_CONVS]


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
) -> dict[str, Any]:
    """Write and validate a mixed-precision QDQ model from a UiLens FP32 export."""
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
    records = [records[i] for i in _sample_indices(len(records), calib_samples)]

    source, destination = Path(model_path), Path(output_path)
    fp32_size = source.stat().st_size
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".uilens-ptq-", dir=destination.parent) as tmp:
        work = Path(tmp)
        original, model, target = (work / name for name in ("fp32.onnx", "prepared.onnx", "int8.onnx"))
        shutil.copyfile(source, original)
        # Keep Torch export node scopes intact for architecture-aware exclusions.
        quant_pre_process(original, model, skip_optimization=True, skip_symbolic_shape=True)
        nodes = onnx.load(model).graph.node
        convs = [n.name for n in nodes if n.op_type == "Conv" and n.name.startswith(BACKBONE_PREFIX)]
        if not convs:
            raise ValueError("ONNX model has no UiLens backbone Conv nodes")
        # `balanced` keeps the FPN and detection heads in FP32 while quantizing the backbone
        # and screen-state head; `accurate` also keeps the 5 most sensitive backbone Convs in FP32.
        excluded = [n.name for n in nodes if not n.name.startswith(QUANTIZED_PREFIXES)]
        sensitive = []
        if level == "accurate":
            sample = (records[i] for i in _sample_indices(len(records), SENSITIVITY_FRAMES))
            frames = list(_frames(root, sample, max_side, input_stride))
            sensitive = _sensitive_convs(model, convs, frames)
            excluded.extend(sensitive)
        ranges = _collect_ranges(
            model, _frames(root, records, max_side, input_stride), CalibrationMethod.Percentile, OP_TYPES
        )
        _write_qdq(model, target, ranges, OP_TYPES, exclude=excluded)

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
    }
