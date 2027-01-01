"""Checkpoint to ``model.onnx`` + ``lens.json``, with a PyTorch/ONNX Runtime parity gate."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import tempfile
import warnings
from contextlib import redirect_stdout
from dataclasses import asdict
from pathlib import Path
from typing import Any

import numpy as np
import onnx
import onnxruntime as ort
import torch
from PIL import Image

from .decode import decode
from .model import OUTPUT_NAMES, UiLensNet, UiLensOnnxWrapper, count_parameters
from .preprocess import preprocess_pil
from .presets import build_manifest

OPSET = 17
PARITY_TOLERANCE = 1e-4
# `wh` is in unnormalized stride-4 units (up to ~160), so 1e-3 is < 0.004 px.
PARITY_TOLERANCES: dict[str, float] = {"wh": 1e-3}
PARITY_SHAPES = ((384, 640), (640, 384), (640, 640))  # (H, W)


def make_session(path: str | Path, threads: int = 4) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])


def run_session(session: ort.InferenceSession, tensor: np.ndarray) -> dict[str, np.ndarray]:
    return dict(zip(OUTPUT_NAMES, session.run(OUTPUT_NAMES, {"image": tensor}), strict=True))


def max_abs_diff(name: str, expected: np.ndarray, actual: np.ndarray) -> float:
    """Largest difference for one output. NaN and Inf raise, because ``max(0.0, nan)`` is 0.0."""
    for kind, value in (("reference", expected), ("exported", actual)):
        if not np.isfinite(value).all():
            raise RuntimeError(f"non-finite values in the {kind} output {name!r}")
    return float(np.abs(expected - actual).max())


def export_onnx(net: UiLensNet, path: str | Path) -> None:
    wrapper = UiLensOnnxWrapper(net).cpu().eval()
    dynamic = {name: {2: "out_h", 3: "out_w"} for name in OUTPUT_NAMES[:-1]}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        # The TorchScript exporter writes opset 17 directly into one file. The dynamo exporter
        # targets opset 18+ and would need a down-conversion.
        torch.onnx.export(
            wrapper,
            (torch.zeros(1, 3, 384, 640),),
            str(path),
            input_names=["image"],
            output_names=OUTPUT_NAMES,
            opset_version=OPSET,
            dynamic_axes={"image": {2: "height", 3: "width"}, **dynamic},
            dynamo=False,
        )
    onnx.checker.check_model(str(path))


@torch.no_grad()
def check_parity(
    net: UiLensNet, path: str | Path, inputs: list[np.ndarray] | None = None
) -> dict[str, float]:
    """Max absolute PyTorch vs ONNX Runtime difference for each output."""
    wrapper = UiLensOnnxWrapper(net).cpu().eval()
    session = make_session(path)
    if inputs is None:
        rng = np.random.default_rng(0)
        inputs = [rng.standard_normal((1, 3, h, w), np.float32) for h, w in PARITY_SHAPES]
    worst = dict.fromkeys(OUTPUT_NAMES, 0.0)
    for tensor in inputs:
        expected = wrapper(torch.from_numpy(tensor))
        actual = run_session(session, tensor)
        for name, exp in zip(OUTPUT_NAMES, expected, strict=True):
            worst[name] = max(worst[name], max_abs_diff(name, exp.numpy(), actual[name]))
    return worst


def write_parity_fixture(
    path: Path, onnx_path: Path, manifest: dict[str, Any], image_path: Path, lens_dir: Path
) -> None:
    """Expected preprocessing and decode results for the TypeScript parity test.

    The image is stored relative to ``lens_dir``, where the fixture ends up, not to ``path``.
    """
    with Image.open(image_path) as img:
        tensor, spec = preprocess_pil(img, manifest["maxSide"], manifest["inputStride"])
    result = decode(run_session(make_session(onnx_path), tensor), spec, manifest)

    def camel(key: str) -> str:
        head, *rest = key.split("_")
        return head + "".join(p.capitalize() for p in rest)

    def detection(d: dict[str, Any]) -> dict[str, Any]:
        return {camel(k): v for k, v in d.items()}

    fixture = {
        "image": os.path.relpath(image_path.resolve(), lens_dir.resolve()),
        "canvasSpec": {camel(k): v for k, v in asdict(spec).items()},
        "tensorShape": list(tensor.shape),
        "tensorChannelMeans": [float(v) for v in tensor[0].mean(axis=(1, 2), dtype=np.float64)],
        "threshold": manifest["defaultThreshold"],
        "detections": [detection(d) for d in result["elements"]],
        "suppressed": [detection(d) for d in result["suppressed"]],
        "screenStates": result["screen_states"],
        "screenScores": result["screen_scores"],
    }
    path.write_text(json.dumps(fixture, indent=2) + "\n")


def record_quantization(source: Path, target: Path, quantization: dict[str, Any]) -> None:
    """Write ``source`` (``metrics.json``) to ``target`` with the exported model's quantization.

    Nothing is written when there is no ``quantization`` section to add or remove.
    """
    metrics = json.loads(source.read_text()) if source.is_file() else {}
    if not quantization and "quantization" not in metrics:
        return
    metrics.pop("quantization", None)
    if quantization:
        details = {k: v for k, v in quantization.items() if k != "quantization"}
        metrics["quantization"] = {"mode": quantization["quantization"], **details}
    target.write_text(json.dumps(metrics, indent=2) + "\n")


def commit_files(staged: list[Path], out: Path) -> None:
    """Move ``staged`` files into ``out`` together. On an error, ``out`` is put back as it was.

    The staged files must be on the same filesystem as ``out``. Backups are kept next to them.
    """
    backups: dict[Path, Path | None] = {}
    for path in staged:
        with path.open("r+b") as file:
            os.fsync(file.fileno())
        target = out / path.name
        backups[target] = None
        if target.exists():
            backups[target] = path.with_name(f"{path.name}.bak")
            shutil.copy2(target, backups[target])
    touched: list[Path] = []
    try:
        for path in staged:
            touched.append(out / path.name)
            os.replace(path, touched[-1])
    except BaseException as error:
        for target in reversed(touched):
            backup = backups[target]
            try:
                if backup is None:
                    target.unlink(missing_ok=True)
                else:
                    os.replace(backup, target)
            except OSError as failure:  # Still restore the others.
                error.add_note(f"could not restore {target}: {failure}")
        raise


def load_checkpoint(path: str | Path) -> tuple[UiLensNet, dict[str, Any]]:
    ckpt = torch.load(path, map_location="cpu", weights_only=True)
    cfg = ckpt["config"]
    net = UiLensNet(
        len(cfg["roles"]),
        len(cfg["elem_states"]),
        len(cfg["screen_states"]),
        cfg["fpn_channels"],
        pretrained=False,
    )
    net.load_state_dict(ckpt["model"])
    return net.eval(), cfg


def export_lens(
    checkpoint: str | Path,
    out_dir: str | Path,
    name: str | None = None,
    sub_lenses: list[dict[str, str]] | None = None,
    parity_image: str | Path | None = None,
    *,
    quantize: str = "fp32",
    calib_dataset: str | Path | None = None,
    calib_split: str = "train",
    calib_samples: int = 64,
    quantize_level: str = "balanced",
    default_threshold: float | None = None,
) -> dict[str, Any]:
    """``default_threshold`` falls back to the one calibrated for the checkpoint, if any."""
    if quantize not in ("fp32", "int8"):
        raise ValueError(f"unknown quantization format: {quantize}")
    if quantize == "int8" and calib_dataset is None:
        raise ValueError("--quantize int8 requires --calib-dataset")

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    net, cfg = load_checkpoint(checkpoint)

    manifest = build_manifest(
        name or cfg["name"],
        cfg["roles"],
        cfg["elem_states"],
        cfg["screen_states"],
        cfg["max_side"],
        sub_lenses=cfg.get("sub_lenses") if sub_lenses is None else sub_lenses,
    )
    if default_threshold is None:
        default_threshold = cfg.get("default_threshold")
    if default_threshold is not None:
        manifest["defaultThreshold"] = default_threshold
    quantization = {}
    with tempfile.TemporaryDirectory(prefix=".uilens-export-", dir=out) as tmp:
        # Everything is built and checked here first, so a failure leaves the lens in `out` as it was.
        stage = Path(tmp)
        model_path = stage / "model.onnx"
        fp32_path = stage / "fp32.onnx" if quantize == "int8" else model_path
        export_onnx(net, fp32_path)
        diffs = check_parity(net, fp32_path)
        if parity_image:
            with Image.open(parity_image) as img:
                tensor, _ = preprocess_pil(img, manifest["maxSide"], manifest["inputStride"])
            real = check_parity(net, fp32_path, [tensor])
            diffs = {k: max(v, real[k]) for k, v in diffs.items()}
        exceeded = {
            k: v for k, v in diffs.items() if v >= PARITY_TOLERANCES.get(k, PARITY_TOLERANCE)
        }
        if exceeded:
            raise RuntimeError(f"PyTorch/ONNX parity exceeded tolerance: {exceeded} (all={diffs})")

        if quantize == "int8":
            from .quantize import quantize_onnx_model

            quantization = quantize_onnx_model(
                fp32_path, model_path, calib_dataset,
                calib_split=calib_split,
                calib_samples=calib_samples,
                level=quantize_level,
                max_side=manifest["maxSide"],
                input_stride=manifest["inputStride"],
                manifest=manifest,
            )
            manifest["quantization"] = {
                "mode": "int8",
                "level": quantize_level,
                "calibrationFrames": quantization["calib_samples"],
            }

        (stage / "lens.json").write_text(json.dumps(manifest, indent=2) + "\n")
        if parity_image:
            write_parity_fixture(
                stage / "parity_fixture.json", model_path, manifest, Path(parity_image), out
            )
        record_quantization(out / "metrics.json", stage / "metrics.json", quantization)
        parity_key = "fp32_parity_max_abs_diff" if quantize == "int8" else "parity_max_abs_diff"
        report = {
            "onnx": str(out / "model.onnx"),
            "onnx_size_mb": model_path.stat().st_size / 1e6,
            "parameters": count_parameters(net),
            "opset": OPSET,
            parity_key: diffs,
            **quantization,
        }
        names = ("model.onnx", "lens.json", "parity_fixture.json", "metrics.json")
        commit_files([stage / name for name in names if (stage / name).is_file()], out)
    return report


def parse_sub_lens(value: str) -> dict[str, Any]:
    state, sep, spec = value.partition("=")
    if not (state and sep and spec):
        raise argparse.ArgumentTypeError("expected SCREEN_STATE=LENS_DIR[@WxH]")
    lens_dir, at, size = spec.rpartition("@") if "@" in spec else (spec, "", "")
    if not lens_dir:
        raise argparse.ArgumentTypeError("expected SCREEN_STATE=LENS_DIR[@WxH]")
    rule: dict[str, Any] = {"triggerScreenState": state, "lensDir": lens_dir}
    if at:
        w_str, x, h_str = size.lower().partition("x")
        if not (w_str.isdigit() and x and h_str.isdigit() and int(w_str) > 0 and int(h_str) > 0):
            raise argparse.ArgumentTypeError(f"invalid roiMinSize {size!r}, expected WxH")
        rule["roiMinSize"] = [int(w_str), int(h_str)]
    return rule


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Export a uilens checkpoint to ONNX.")
    p.add_argument("--checkpoint", required=True)
    p.add_argument("--out", required=True, help="lens directory for model.onnx and lens.json")
    p.add_argument("--name", help="lens name (default: the name stored in the checkpoint)")
    p.add_argument(
        "--sub-lens",
        type=parse_sub_lens,
        action="append",
        metavar="STATE=DIR",
        help="e.g. embedded_canvas=../canvas-nodetrail (default: stored in the checkpoint)",
    )
    p.add_argument("--parity-image", help="also write parity_fixture.json for this image")
    p.add_argument("--quantize", choices=["fp32", "int8"], default="fp32")
    p.add_argument("--calib-dataset", help="dataset directory for INT8 calibration")
    p.add_argument("--calib-split", choices=["train", "val"], default="train")
    p.add_argument("--calib-samples", type=int, default=64)
    p.add_argument("--quantize-level", choices=["balanced", "accurate"], default="balanced")
    a = p.parse_args(argv)
    if a.quantize == "int8" and a.calib_dataset is None:
        p.error("--quantize int8 requires --calib-dataset")
    with redirect_stdout(sys.stderr):  # ORT calibration prints progress; keep stdout as JSON.
        report = export_lens(
            a.checkpoint, a.out, a.name, a.sub_lens, a.parity_image,
            quantize=a.quantize,
            calib_dataset=a.calib_dataset,
            calib_split=a.calib_split,
            calib_samples=a.calib_samples,
            quantize_level=a.quantize_level,
        )
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
