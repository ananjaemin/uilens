"""Checkpoint to ``model.onnx`` + ``lens.json``, with a PyTorch/ONNX Runtime parity gate."""

from __future__ import annotations

import argparse
import json
import os
import warnings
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
            worst[name] = max(worst[name], float(np.abs(exp.numpy() - actual[name]).max()))
    return worst


def write_parity_fixture(
    path: Path, onnx_path: Path, manifest: dict[str, Any], image_path: Path
) -> None:
    """Expected preprocessing and decode results for the TypeScript parity test."""
    with Image.open(image_path) as img:
        tensor, spec = preprocess_pil(img, manifest["maxSide"], manifest["inputStride"])
    result = decode(run_session(make_session(onnx_path), tensor), spec, manifest)

    def camel(key: str) -> str:
        head, *rest = key.split("_")
        return head + "".join(p.capitalize() for p in rest)

    def detection(d: dict[str, Any]) -> dict[str, Any]:
        return {camel(k): v for k, v in d.items()}

    fixture = {
        "image": os.path.relpath(image_path.resolve(), path.resolve().parent),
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
) -> dict[str, Any]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    net, cfg = load_checkpoint(checkpoint)
    onnx_path = out / "model.onnx"
    export_onnx(net, onnx_path)

    manifest = build_manifest(
        name or cfg["name"],
        cfg["roles"],
        cfg["elem_states"],
        cfg["screen_states"],
        cfg["max_side"],
        sub_lenses=cfg.get("sub_lenses") if sub_lenses is None else sub_lenses,
    )
    (out / "lens.json").write_text(json.dumps(manifest, indent=2) + "\n")

    diffs = check_parity(net, onnx_path)
    if parity_image:
        with Image.open(parity_image) as img:
            tensor, _ = preprocess_pil(img, cfg["max_side"])
        real = check_parity(net, onnx_path, [tensor])
        diffs = {k: max(v, real[k]) for k, v in diffs.items()}
        write_parity_fixture(out / "parity_fixture.json", onnx_path, manifest, Path(parity_image))
    report = {
        "onnx": str(onnx_path),
        "onnx_size_mb": onnx_path.stat().st_size / 1e6,
        "parameters": count_parameters(net),
        "opset": OPSET,
        "parity_max_abs_diff": diffs,
    }
    exceeded = {
        k: v for k, v in diffs.items() if v >= PARITY_TOLERANCES.get(k, PARITY_TOLERANCE)
    }
    if exceeded:
        raise RuntimeError(f"PyTorch/ONNX parity exceeded tolerance: {exceeded} (all={diffs})")
    return report


def parse_sub_lens(value: str) -> dict[str, str]:
    state, sep, lens_dir = value.partition("=")
    if not (state and sep and lens_dir):
        raise argparse.ArgumentTypeError("expected SCREEN_STATE=LENS_DIR")
    return {"triggerScreenState": state, "lensDir": lens_dir}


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
    a = p.parse_args(argv)
    report = export_lens(a.checkpoint, a.out, a.name, a.sub_lens, a.parity_image)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
