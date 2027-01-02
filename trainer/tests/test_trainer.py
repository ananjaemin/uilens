from __future__ import annotations

import copy
import json
import math
import os
import random
from functools import partial
from pathlib import Path

import numpy as np
import onnx
import pytest
import torch
from onnxruntime.quantization import CalibrationMethod
from onnxruntime.quantization.calibrate import create_calibrator
from onnxruntime.quantization.shape_inference import quant_pre_process
from PIL import Image
from synth import draw_frame, write_dataset
from torchvision.ops import generalized_box_iou_loss

from uilens_trainer import dataset as dataset_module
from uilens_trainer import export_onnx as export_module
from uilens_trainer import model as model_module
from uilens_trainer import pretrain as pretrain_module
from uilens_trainer import quantize as quantize_module
from uilens_trainer import train as train_module
from uilens_trainer.augment import add_button_spinner, add_modal, add_toast, rare_state_augment
from uilens_trainer.augment import geometry_fixed_size
from uilens_trainer.dataset import CanvasBucketSampler, UiLensDataset, build_targets, load_records
from uilens_trainer.dataset import load_image
from uilens_trainer.decode import box_iou, decode
from uilens_trainer.eval import bootstrap_ci_95, evaluate_lens, split_overlap
from uilens_trainer.export_onnx import PARITY_SHAPES, check_parity, export_lens, export_onnx
from uilens_trainer.export_onnx import make_session, run_session
from uilens_trainer.losses import UiLensLoss, focal_loss, masked_giou_loss
from uilens_trainer.metrics import IOU_MATCH, MetricAccumulator, match
from uilens_trainer.model import BACKBONE, OUTPUT_NAMES, UiLensNet, activate, count_parameters
from uilens_trainer.preprocess import (
    MEAN,
    PAD_COLOR,
    STD,
    CanvasSpec,
    compute_dynamic_canvas,
    preprocess_pil,
    unmap_box,
)
from uilens_trainer.presets import CANVAS_NODETRAIL_ROLES, ELEM_STATES, SCREEN_STATES
from uilens_trainer.presets import WEBAPP_ROLES, build_manifest
from uilens_trainer.pretrain import GEOMETRY_PREFIXES, TRUNK_PREFIXES, MultiSourceBatchSampler
from uilens_trainer.pretrain import SourceDataset, load_init_weights, pretrain_ui_base
from uilens_trainer.quantize import _stratified_sample, quantize_onnx_model
from uilens_trainer.train import (
    ValidationBatches,
    build_parser,
    calibrate_threshold,
    check_args,
    lr_at,
    optimizer_step,
    selection_score,
    strict_selection_score,
    train,
    validate,
)

MANIFEST = build_manifest("test", WEBAPP_ROLES)


@pytest.fixture(scope="module")
def net() -> UiLensNet:
    torch.manual_seed(0)
    return UiLensNet(len(WEBAPP_ROLES), pretrained=False).eval()


# --- preprocessing -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("size", "resized", "canvas"),
    [
        ((1280, 720), (640, 360), (640, 384)),  # 16:9
        ((390, 845), (295, 640), (320, 640)),  # 9:19.5
        ((1000, 1000), (640, 640), (640, 640)),  # 1:1
        ((320, 240), (640, 480), (640, 480)),  # upscaled
        ((1280, 5), (640, 3), (640, 32)),  # 2.5 rounds up, as Math.round does
    ],
)
def test_dynamic_canvas(size, resized, canvas):
    spec = compute_dynamic_canvas(*size)
    assert (spec.resized_w, spec.resized_h) == resized
    assert (spec.canvas_w, spec.canvas_h) == canvas
    assert spec.scale_x == resized[0] / size[0]
    assert spec.scale_y == resized[1] / size[1]


@pytest.mark.parametrize("size", [(1280, 720), (390, 845), (1000, 1000)])
def test_unmap_box_round_trip_and_clamp(size):
    spec = compute_dynamic_canvas(*size)
    box = [30.0, 40.0, 210.0, 95.0]
    cx = (box[0] + box[2]) / 2 * spec.scale_x
    cy = (box[1] + box[3]) / 2 * spec.scale_y
    bw, bh = (box[2] - box[0]) * spec.scale_x, (box[3] - box[1]) * spec.scale_y
    assert unmap_box(cx, cy, bw, bh, spec) == pytest.approx(box)
    assert unmap_box(cx, cy, 9999, 9999, spec) == [0, 0, *size]


def test_preprocess_values_and_padding():
    tensor, spec = preprocess_pil(Image.new("RGB", (1280, 720), (255, 0, 0)))
    assert tensor.shape == (1, 3, 384, 640)
    assert tensor.dtype == np.float32
    np.testing.assert_allclose(
        tensor[0, :, 0, 0], [(1 - 0.485) / 0.229, -0.456 / 0.224, -0.406 / 0.225], rtol=1e-5
    )
    pad = 114 / 255
    np.testing.assert_allclose(
        tensor[0, :, spec.resized_h, 0],
        [(pad - 0.485) / 0.229, (pad - 0.456) / 0.224, (pad - 0.406) / 0.225],
        rtol=1e-4,
    )


def reference_preprocess(img):
    """The per-pixel arithmetic that the lookup table replaced."""
    img = img.convert("RGB")
    spec = compute_dynamic_canvas(*img.size)
    canvas = Image.new("RGB", (spec.canvas_w, spec.canvas_h), PAD_COLOR)
    canvas.paste(
        img.resize((spec.resized_w, spec.resized_h), Image.Resampling.BILINEAR, reducing_gap=2.0),
        (0, 0),
    )
    arr = (np.asarray(canvas, dtype=np.float32) / 255.0 - MEAN) / STD
    return np.ascontiguousarray(arr.transpose(2, 0, 1)[None]), spec


def test_preprocess_high_dpi_matches_reducing_gap():
    rng = np.random.default_rng(7)
    img = Image.fromarray(rng.integers(0, 256, (2622, 1206, 3), np.uint8))
    tensor, spec = preprocess_pil(img)
    expected = img.resize(
        (spec.resized_w, spec.resized_h), Image.Resampling.BILINEAR, reducing_gap=2.0
    )
    ref_arr = (np.asarray(expected, dtype=np.float32) / 255.0 - MEAN) / STD
    np.testing.assert_allclose(
        tensor[0, :, : spec.resized_h, : spec.resized_w],
        ref_arr.transpose(2, 0, 1),
        atol=1e-6,
    )


@pytest.mark.parametrize(
    "size",
    [(1280, 720), (1344, 2992), (3840, 2160), (390, 844), (640, 640), (320, 240), (1280, 5),
     (1, 1)],
)
def test_preprocess_is_bit_identical_to_the_float_formula(size):
    noise = np.random.default_rng(0).integers(0, 256, (size[1], size[0], 3), np.uint8)
    img = Image.fromarray(noise)
    expected, expected_spec = reference_preprocess(img)
    tensor, spec = preprocess_pil(img)
    assert spec == expected_spec
    assert tensor.dtype == np.float32 and tensor.shape == expected.shape
    assert tensor.flags.c_contiguous and tensor.flags.writeable
    assert tensor.tobytes() == expected.tobytes()
    assert np.array_equal(np.asarray(img), noise), "the input must not be mutated"


def test_preprocess_is_bit_identical_for_every_byte_and_mode():
    for value in range(256):
        img = Image.new("RGB", (32, 32), (value, 255 - value, 114))
        assert preprocess_pil(img)[0].tobytes() == reference_preprocess(img)[0].tobytes()
    source = Image.fromarray(np.random.default_rng(1).integers(0, 256, (90, 160, 4), np.uint8))
    for mode in ("RGBA", "RGB", "L", "P", "1"):
        img = source.convert(mode)
        assert preprocess_pil(img)[0].tobytes() == reference_preprocess(img)[0].tobytes()


# --- model and export --------------------------------------------------------------------------


@pytest.mark.parametrize(("h", "w"), [(384, 640), (640, 384)])
def test_forward_dynamic_shapes(net, h, w):
    with torch.no_grad():
        out = net(torch.zeros(2, 3, h, w))
    assert {k: tuple(v.shape) for k, v in out.items()} == {
        "hm": (2, 12, h // 4, w // 4),
        "wh": (2, 2, h // 4, w // 4),
        "reg": (2, 2, h // 4, w // 4),
        "elem_state": (2, 4, h // 4, w // 4),
        "screen_state": (2, 6),
    }


def test_model_stays_small(net):
    assert count_parameters(net) < 4_000_000


def test_onnx_dynamic_axes_and_parity(net, tmp_path):
    path = tmp_path / "model.onnx"
    export_onnx(net, path)
    model = onnx.load(path)
    assert model.opset_import[0].version == 17
    assert [o.name for o in model.graph.output] == OUTPUT_NAMES
    dims = model.graph.input[0].type.tensor_type.shape.dim
    assert [d.dim_param or d.dim_value for d in dims] == [1, 3, "height", "width"]
    assert path.stat().st_size < 15e6

    session = make_session(path)
    for h, w in ((384, 640), (640, 320), (640, 640)):
        out = run_session(session, np.zeros((1, 3, h, w), np.float32))
        assert out["hm"].shape == (1, 12, h // 4, w // 4)
        assert all(v.dtype == np.float32 for v in out.values())
        assert (out["wh"] > 0).all()
        for name in ("hm", "reg", "elem_state", "screen_state"):
            assert ((out[name] >= 0) & (out[name] <= 1)).all()
    assert max(check_parity(net, path).values()) < 1e-4


@pytest.mark.parametrize("bad", [np.nan, np.inf])
def test_parity_check_rejects_non_finite_outputs(net, tmp_path, monkeypatch, bad):
    path = tmp_path / "model.onnx"
    export_onnx(net, path)

    def broken(session, tensor):
        outputs = {k: v.copy() for k, v in run_session(session, tensor).items()}
        outputs["reg"].flat[3] = bad
        return outputs

    monkeypatch.setattr(export_module, "run_session", broken)
    with pytest.raises(RuntimeError, match="non-finite values in the exported output 'reg'"):
        check_parity(net, path)


def test_calibration_sample_covers_minority_buckets():
    def rec(width, height, states=()):
        return {"width": width, "height": height, "screen_states": list(states)}

    records = [rec(1280, 720) for _ in range(200)]
    records += [rec(768, 1024) for _ in range(10)]
    records += [rec(1280, 720, ["toast_visible", "modal_dimmed"]), {"width": 390, "height": 844}]
    records += [rec(1280, 720, ["modal_dimmed", "toast_visible"])]  # same bucket in any order

    sample = _stratified_sample(records, 24)
    assert len(sample) == len({id(r) for r in sample}) == 24
    # 2 + 1 frames exhaust the small buckets, and the other two share the remaining 21.
    assert sum(r["width"] == 768 for r in sample) == 10
    assert sum(r["width"] == 390 for r in sample) == 1
    assert sum(bool(r.get("screen_states")) for r in sample) == 2
    assert _stratified_sample(records, 24) == sample
    assert len(_stratified_sample(records, 1000)) == len(records)
    assert _stratified_sample(records, 1) == [records[0]]


def test_export_lens_int8(net, tmp_path):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 5})
    source, out = tmp_path / "source", tmp_path / "lens"
    source.mkdir()
    checkpoint = source / "best.pt"
    torch.save({
        "model": net.state_dict(),
        "config": {
            "name": "mixed-int8", "roles": WEBAPP_ROLES, "max_side": 256, "fpn_channels": 64,
            "elem_states": ELEM_STATES, "screen_states": SCREEN_STATES,
        },
    }, checkpoint)

    report = export_lens(checkpoint, out, quantize="int8", calib_dataset=root, calib_split="val",
                         calib_samples=3, parity_image=root / "images/val_0000.png")
    assert report["quantization"] == "int8"
    assert report["quantize_level"] == "balanced"
    assert "fp32_parity_max_abs_diff" in report and "parity_max_abs_diff" not in report
    assert report["calib_samples"] == 3
    assert report["sensitive_backbone_convs"] == []
    assert report["onnx_size_mb"] < report["fp32_size_mb"] * 0.6
    excluded = report["excluded_nodes"]
    assert {"/net/lateral.0/lateral.0.0/Conv", "/net/hm/hm.1/Conv"} <= set(excluded)
    assert all(not n.startswith(("/net/backbone/", "/net/screen_state/")) for n in excluded)
    assert (out / "parity_fixture.json").is_file()
    assert json.loads((out / "lens.json").read_text()) == {
        **build_manifest("mixed-int8", WEBAPP_ROLES, max_side=256),
        "quantization": {"mode": "int8", "level": "balanced", "calibrationFrames": 3},
    }
    validation = report["validation"]
    assert (validation["split"], validation["frames"]) == ("val", 5)
    assert set(validation["max_abs_diff"]) == set(OUTPUT_NAMES)
    assert all(np.isfinite(v) for v in validation["max_abs_diff"].values())
    assert max(validation["max_abs_diff"].values()) > 0
    for precision in ("fp32", "int8"):
        assert set(validation[precision]) == {
            "control_f1", "precision", "recall", "role_accuracy",
            "screen_state_f1", "screen_state_accuracy",
        }
        assert 0 <= validation[precision]["screen_state_accuracy"] <= 1
    saved = json.loads((out / "metrics.json").read_text())["quantization"]
    assert (saved["mode"], saved["validation"]) == ("int8", validation)

    path = out / "model.onnx"
    model = onnx.load(path)
    onnx.checker.check_model(model)
    ops = {n.op_type for n in model.graph.node}
    assert {"QuantizeLinear", "DequantizeLinear"} <= ops
    initializers = {item.name: item.data_type for item in model.graph.initializer}
    assert onnx.TensorProto.INT8 in initializers.values()
    assert onnx.TensorProto.UINT8 in initializers.values()
    for node in model.graph.node:
        if node.name in excluded and node.op_type == "Conv":
            assert initializers[node.input[1]] == onnx.TensorProto.FLOAT
    session = make_session(path)
    for h, w in PARITY_SHAPES:
        output = run_session(session, np.zeros((1, 3, h, w), dtype=np.float32))
        assert output["hm"].shape == (1, len(WEBAPP_ROLES), h // 4, w // 4)
        assert all(v.dtype == np.float32 and np.isfinite(v).all() for v in output.values())
    assert set(p.name for p in source.iterdir()) == {"best.pt"}
    lens_files = {"model.onnx", "lens.json", "parity_fixture.json", "metrics.json"}
    assert set(p.name for p in out.iterdir()) == lens_files

    fp32 = source / "model.onnx"
    export_onnx(net, fp32)
    accurate = quantize_onnx_model(fp32, out / "accurate.onnx", root, level="accurate",
                                  calib_samples=2, max_side=128)
    sensitive = accurate["sensitive_backbone_convs"]
    assert len(set(sensitive)) == 5 and all(n.startswith("/net/backbone/") for n in sensitive)
    # `accurate` also protects the screen-state head, which `balanced` quantizes.
    screen_nodes = {n.name for n in onnx.load(fp32).graph.node if "/screen_state/" in n.name}
    assert {f"/net/screen_state/screen_state.{i}/Gemm" for i in (0, 2)} <= screen_nodes
    assert set(accurate["excluded_nodes"]) == set(excluded) | set(sensitive) | screen_nodes
    for file, dtype in (("model", "INT8"), ("accurate", "FLOAT")):
        graph = onnx.load(out / f"{file}.onnx").graph
        types = {item.name: item.data_type for item in graph.initializer}
        # A quantized weight reaches the node through a DequantizeLinear.
        sources = {o: n.input[0] for n in graph.node if n.input for o in n.output}
        gemms = [n for n in graph.node if n.op_type == "Gemm"]
        assert len(gemms) == 2
        for gemm in gemms:
            weight = gemm.input[1]
            weight = weight if weight in types else sources[weight]
            assert types[weight] == getattr(onnx.TensorProto, dtype)
    # Without a manifest there is nothing to decode with, so only the differences are reported.
    assert set(accurate["validation"]) == {"split", "frames", "max_abs_diff"}
    assert accurate["onnx_size_mb"] < accurate["fp32_size_mb"]
    assert set(p.name for p in source.iterdir()) == {"best.pt", "model.onnx"}
    assert set(p.name for p in out.iterdir()) == lens_files | {"accurate.onnx"}

    # Going back to FP32 must not leave INT8 metadata behind.
    export_lens(checkpoint, out)
    assert "quantization" not in json.loads((out / "lens.json").read_text())
    assert "quantization" not in json.loads((out / "metrics.json").read_text())


@pytest.mark.parametrize("level", quantize_module.QUANTIZE_LEVELS)
def test_calibration_skips_excluded_tensors_and_keeps_ranges(net, tmp_path, level):
    export_onnx(net, tmp_path / "raw.onnx")
    model = tmp_path / "prepared.onnx"
    quant_pre_process(
        tmp_path / "raw.onnx", model, skip_optimization=True, skip_symbolic_shape=True
    )
    nodes = onnx.load(model).graph.node
    prefixes = quantize_module.QUANTIZED_PREFIXES[level]
    excluded = [n.name for n in nodes if not n.name.startswith(prefixes)]
    rng = np.random.default_rng(0)
    frames = [rng.standard_normal((1, 3, h, w), np.float32) for h, w in ((64, 96), (96, 64))]

    full = create_calibrator(
        model, quantize_module.OP_TYPES, tmp_path / "full.onnx", CalibrationMethod.Percentile,
        extra_options={"percentile": 99.99},
    )
    for frame in frames:
        full.collect_data(quantize_module._CalibrationReader((frame,)))
    expected = full.compute_data().data
    actual = quantize_module._percentile_ranges(
        model, frames, quantize_module.OP_TYPES, excluded
    ).data

    needed = {
        name for n in nodes
        if n.name not in excluded and n.op_type in quantize_module.OP_TYPES
        for name in (*n.input, *n.output)
    }
    assert set(actual) == set(expected) & needed
    assert len(actual) < len(expected)
    for name in actual:
        assert actual[name].range_value == expected[name].range_value, name


def test_sensitivity_ranking_does_not_depend_on_cores(net, tmp_path, monkeypatch):
    model = tmp_path / "model.onnx"
    export_onnx(net, model)
    convs = [n.name for n in onnx.load(model).graph.node
             if n.op_type == "Conv" and n.name.startswith(quantize_module.BACKBONE_PREFIX)][:8]
    frames = [np.random.default_rng(0).standard_normal((1, 3, 64, 64), np.float32)]
    pools, ranked = [], []
    executor = quantize_module.ThreadPoolExecutor

    def pool(workers):
        pools.append(workers)
        return executor(workers)

    monkeypatch.setattr(quantize_module, "ThreadPoolExecutor", pool)
    for cores in (1, None, 4, 64):
        monkeypatch.setattr(quantize_module.os, "cpu_count", lambda cores=cores: cores)
        ranked.append(quantize_module._sensitive_convs(model, convs, frames))
    assert pools == [1, 1, 4, quantize_module.MAX_WORKERS]
    assert len(ranked[0]) == 5 and all(r == ranked[0] for r in ranked)
    assert not list(tmp_path.glob("sensitivity*"))


@pytest.mark.parametrize("problem", ["empty split", "corrupt image", "corrupt model"])
def test_int8_rejects_bad_input_and_leaves_nothing_behind(net, tmp_path, problem):
    root = write_dataset(tmp_path / "data", {"train": 2})
    model, out = tmp_path / "model.onnx", tmp_path / "out"
    if problem == "corrupt model":
        model.write_bytes(b"not a model")
    else:
        export_onnx(net, model)
    if problem == "corrupt image":
        (root / "images/train_0001.png").write_bytes(b"not a png")
    split = "val" if problem == "empty split" else "train"
    with pytest.raises(Exception) as error:
        quantize_onnx_model(model, out / "int8.onnx", root, calib_split=split, level="accurate")
    if problem == "empty split":
        assert "is empty" in str(error.value)
    assert not out.exists() or not list(out.iterdir())


def lens_checkpoint(net, path):
    torch.save({
        "model": net.state_dict(),
        "config": {
            "name": "atomic", "roles": WEBAPP_ROLES, "max_side": 128, "fpn_channels": 64,
            "elem_states": ELEM_STATES, "screen_states": SCREEN_STATES,
        },
    }, path)
    return path


def fail_export_at(monkeypatch, step):
    """Make one export step raise. The ``replace`` steps fail when that file is committed."""
    def fail(*args, **kwargs):
        raise OSError(f"injected: {step}")

    if step == "parity":
        monkeypatch.setattr(export_module, "check_parity", fail)
    elif step == "int8 validation":
        monkeypatch.setattr(quantize_module, "_compare_models", fail)
    elif step == "parity fixture":
        monkeypatch.setattr(export_module, "write_parity_fixture", fail)
    elif step == "metrics":
        monkeypatch.setattr(export_module, "record_quantization", fail)
    elif step == "manifest write":
        write_text = Path.write_text

        def partial_write(path, text, *args, **kwargs):
            if path.name == "lens.json":
                write_text(path, text[:10])
                fail()
            return write_text(path, text, *args, **kwargs)

        monkeypatch.setattr(Path, "write_text", partial_write)
    else:
        replace, name = os.replace, step.removeprefix("replace ")

        def replace_or_fail(source, target):
            if Path(source).name == name and Path(target).parent.name == "lens":
                fail()
            replace(source, target)

        monkeypatch.setattr(export_module.os, "replace", replace_or_fail)


EXPORT_FAILURES = [
    (mode, step, existing)
    for mode in ("fp32", "int8")
    for step in (
        "parity", "int8 validation", "manifest write", "parity fixture", "metrics",
        "replace model.onnx", "replace lens.json", "replace parity_fixture.json",
        "replace metrics.json",
    )
    for existing in (True, False)
    if (mode, step) != ("fp32", "int8 validation")
    # A new FP32 lens has no metrics.json to replace.
    and (mode, step, existing) != ("fp32", "replace metrics.json", False)
]


@pytest.mark.parametrize(("mode", "step", "existing"), EXPORT_FAILURES)
def test_failed_export_leaves_the_lens_unchanged(net, tmp_path, monkeypatch, mode, step, existing):
    root = write_dataset(tmp_path / "data", {"train": 1, "val": 1})
    checkpoint, out = lens_checkpoint(net, tmp_path / "best.pt"), tmp_path / "lens"
    before = {}
    if existing:
        before = {
            "model.onnx": b"old model", "lens.json": b"old manifest",
            "parity_fixture.json": b"old fixture",
            "metrics.json": b'{"score": 1, "quantization": {"mode": "old"}}',
        }
    out.mkdir()
    for name, data in before.items():
        (out / name).write_bytes(data)

    fail_export_at(monkeypatch, step)
    with pytest.raises(OSError, match=f"injected: {step}"):
        export_lens(checkpoint, out, parity_image=root / "images/val_0000.png", quantize=mode,
                    calib_dataset=root, calib_samples=1)
    assert {p.name: p.read_bytes() for p in out.iterdir()} == before


def test_failed_int8_validation_keeps_the_existing_model(net, tmp_path, monkeypatch):
    root = write_dataset(tmp_path / "data", {"train": 1})
    model = tmp_path / "lens" / "model.onnx"
    model.parent.mkdir()
    export_onnx(net, model)
    before = model.read_bytes()
    fail_export_at(monkeypatch, "int8 validation")
    with pytest.raises(OSError, match="injected"):
        quantize_onnx_model(model, model, root, calib_samples=1, max_side=128)  # in place
    assert {p.name: p.read_bytes() for p in model.parent.iterdir()} == {"model.onnx": before}


# --- targets and decoding ----------------------------------------------------------------------


def as_outputs(targets):
    return {k: targets[k][None] for k in OUTPUT_NAMES}


def element(bbox, role="button", states=()):
    return {"bbox": bbox, "role": role, "states": list(states)}


@pytest.mark.parametrize("size", [(1280, 720), (390, 845), (1000, 1000)])
def test_targets_decode_back_to_ground_truth(size):
    spec = compute_dynamic_canvas(*size)
    elements = [
        element([20, 30, 120, 70], "button", ["loading_inline"]),
        element([200, 300, 232, 332], "modal_close"),
        element([15, 500, 330, 640], "card", ["occluded_behind_modal"]),
    ]
    targets = build_targets(elements, ["modal_dimmed"], spec, WEBAPP_ROLES)
    result = decode(as_outputs(targets), spec, MANIFEST, threshold=0.99)
    found = {d["role"]: d for d in result["elements"]}
    assert set(found) == {"button", "modal_close"}
    assert found["button"]["states"] == ["loading_inline"]
    assert found["button"]["bbox"] == pytest.approx([20, 30, 120, 70], abs=0.01)
    assert found["modal_close"]["bbox"] == pytest.approx([200, 300, 232, 332], abs=0.01)
    assert [d["role"] for d in result["suppressed"]] == ["card"]
    assert result["screen_states"] == ["modal_dimmed"]

    acc = MetricAccumulator(MANIFEST)
    acc.add(result, {"elements": elements, "screen_states": ["modal_dimmed"]})
    summary = acc.summary()
    assert summary["control_f1"] == summary["role_accuracy"] == summary["screen_state_f1"] == 1.0
    assert summary["behind_modal_fp"] == 0
    assert summary["elem_states"]["occluded_behind_modal"]["f1"] == 1.0


def test_smaller_element_owns_shared_center():
    spec = compute_dynamic_canvas(640, 640)
    elements = [element([280, 280, 360, 360]), element([100, 100, 540, 540], "card")]
    for order in (elements, elements[::-1]):
        targets = build_targets(order, [], spec, WEBAPP_ROLES)
        assert targets["mask"].sum() == 1
        assert targets["wh"][:, 80, 80].tolist() == [20, 20]


def blank_outputs(h=32, w=32):
    return {
        "hm": np.zeros((1, 12, h, w), np.float32),
        "wh": np.full((1, 2, h, w), 8, np.float32),
        "reg": np.zeros((1, 2, h, w), np.float32),
        "elem_state": np.zeros((1, 4, h, w), np.float32),
        "screen_state": np.zeros((1, 6), np.float32),
    }


def test_decode_nms_threshold_and_top_k():
    spec = CanvasSpec(128, 128, 128, 128, 128, 128, 1.0, 1.0)
    out = blank_outputs()
    out["hm"][0, 0, 10, 10] = 0.9
    out["hm"][0, 0, 10, 11] = 0.8  # not a 3x3 peak
    out["hm"][0, 1, 11, 11] = 0.7  # another role on the same box
    out["hm"][0, 2, 24, 24] = 0.35  # exactly at threshold
    out["hm"][0, 3, 4, 24] = 0.34
    # float32(0.35) is below the float64 literal, as in a Float32Array read by TypeScript.
    manifest = {**MANIFEST, "defaultThreshold": float(np.float32(0.35))}
    found = decode(out, spec, manifest)["elements"]
    assert [d["role"] for d in found] == ["button", "link"]
    assert found[0]["bbox"] == [24, 24, 56, 56]
    assert len(decode(out, spec, manifest, max_detections=1)["elements"]) == 1


@pytest.mark.parametrize(("size", "axis", "edge"), [((1280, 720), 1, 90), ((390, 844), 0, 74)])
def test_decode_drops_centers_in_the_padding(size, axis, edge):
    # The content ends at 360 of 384 px, or at 296 of 320 px: the first padding cell is `edge`.
    spec = compute_dynamic_canvas(*size)
    assert (spec.resized_w, spec.resized_h)[axis] == edge * 4

    def found(cell, reg):
        out = blank_outputs(spec.canvas_h // 4, spec.canvas_w // 4)
        gx, gy = (cell, 20) if axis == 0 else (20, cell)
        out["hm"][0, 0, gy, gx] = 0.9
        out["wh"][0, :, gy, gx] = 12  # reaches the image from either side of the edge
        out["reg"][0, axis, gy, gx] = reg
        return decode(out, spec, MANIFEST)["elements"]

    [inside] = found(edge - 1, 0.99)
    assert inside["bbox"][axis + 2] == size[axis]  # clamped to the image
    assert found(edge, 0.0) == found(edge - 1, 1.0) == found(edge + 1, 0.5) == []
    assert len(found(0, 0.0)) == 1
    assert found(0, -0.01) == []


@pytest.mark.parametrize(("key", "channel", "bad"), [
    ("wh", 0, 0.0), ("wh", 1, -3.0), ("wh", 0, np.nan), ("wh", 1, np.inf),
    ("reg", 0, np.nan), ("reg", 1, np.inf), ("elem_state", 3, np.nan), ("elem_state", 0, np.inf),
    ("hm", 0, np.nan), ("hm", 0, np.inf),
])
def test_decode_skips_only_the_invalid_candidate(key, channel, bad):
    spec = compute_dynamic_canvas(640, 640)
    out = blank_outputs(spec.canvas_h // 4, spec.canvas_w // 4)
    out["hm"][0, 0, 10, 10] = 0.9
    # The neighbor is no valid peak while the first candidate is, unless its own score is NaN.
    out["hm"][0, 0, 10, 11] = 0.8
    out["hm"][0, 1, 60, 60] = 0.7
    out["wh"][0] = 8
    roles = [WEBAPP_ROLES[0], WEBAPP_ROLES[1]]
    assert [d["role"] for d in decode(out, spec, MANIFEST)["elements"]] == roles
    out[key][0, channel, 10, 10] = bad
    found = decode(out, spec, MANIFEST)["elements"]
    if key == "hm" and np.isnan(bad):
        assert [(d["role"], round(d["score"], 2)) for d in found] == [(roles[0], 0.8), (roles[1], 0.7)]
    else:
        assert [d["role"] for d in found] == roles[1:]


def test_decode_center_stays_on_a_clickable_pixel():
    spec = compute_dynamic_canvas(1280, 720)
    out = blank_outputs(spec.canvas_h // 4, spec.canvas_w // 4)
    # A sliver at the bottom right corner of the image, and a control well inside it.
    out["hm"][0, 0, 89, 159] = out["hm"][0, 0, 20, 20] = 0.9
    out["reg"][0, :, 89, 159] = 0.99
    out["wh"][0, :, 89, 159] = 0.1
    inner, corner = decode(out, spec, MANIFEST)["elements"]
    assert inner["center"] == [160, 160]
    assert corner["bbox"][2:] == [1280, 720]
    assert corner["bbox"][0] > 1279 and corner["bbox"][1] > 719
    assert corner["center"] == [1279, 719]


def test_decode_ignores_non_finite_screen_states():
    spec = compute_dynamic_canvas(640, 640)
    out = blank_outputs(spec.canvas_h // 4, spec.canvas_w // 4)
    out["screen_state"][0, :3] = np.nan, np.inf, 0.9
    assert decode(out, spec, MANIFEST)["screen_states"] == [SCREEN_STATES[2]]


def test_modal_does_not_suppress_its_own_controls():
    spec = CanvasSpec(128, 128, 128, 128, 128, 128, 1.0, 1.0)
    out = blank_outputs()
    out["screen_state"][0, 0] = 0.9
    out["hm"][0, 0, 6, 6] = out["hm"][0, 8, 20, 20] = 0.9
    out["elem_state"][0, 3, 6, 6] = 0.8
    result = decode(out, spec, MANIFEST)
    assert [d["role"] for d in result["elements"]] == ["modal_close"]
    assert [d["role"] for d in result["suppressed"]] == ["button"]


def test_behind_modal_false_positive_is_counted():
    hidden = element([10, 10, 60, 40], "button", ["occluded_behind_modal"])
    front = element([200, 200, 260, 240])
    dets = [
        {**element([11, 11, 61, 41]), "score": 0.9},
        {**element([200, 200, 260, 240], "link"), "score": 0.8},
    ]
    acc = MetricAccumulator(MANIFEST)
    acc.add(
        {"elements": dets, "suppressed": [], "screen_states": []},
        {"elements": [hidden, front], "screen_states": ["modal_dimmed"]},
    )
    summary = acc.summary()
    assert (summary["behind_modal_fp"], summary["behind_modal_gt"]) == (1, 1)
    assert (summary["precision"], summary["recall"]) == (0.5, 1.0)
    assert summary["role_accuracy"] == 0.0
    assert summary["screen_state_f1"] == 0.0


def center_in(box, target):
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    return target[0] <= cx <= target[2] and target[1] <= cy <= target[3]


def reference_match(dets, gts, center_hit=False):
    """The scalar matcher that defines the expected pairs, order and tie-breaks."""
    pairs, free = [], set(range(len(gts)))
    for i in sorted(range(len(dets)), key=lambda i: -dets[i]["score"]):
        best, best_iou = None, -1.0
        for j in sorted(free):
            iou = box_iou(dets[i]["bbox"], gts[j]["bbox"])
            ok = center_in(dets[i]["bbox"], gts[j]["bbox"]) if center_hit else iou >= IOU_MATCH
            if ok and iou > best_iou:
                best, best_iou = j, iou
        if best is not None:
            free.remove(best)
            pairs.append((i, best))
    return pairs


def random_screen(rng, count, size=(1280, 720)):
    """Ground truth and jittered detections with score ties, duplicates and integer boxes."""
    gts = []
    for _ in range(count):
        x, y = rng.uniform(0, size[0] - 10), rng.uniform(0, size[1] - 10)
        box = [x, y, x + rng.uniform(5, 140), y + rng.uniform(5, 60)]
        if rng.random() < 0.5:
            box = [int(v) for v in box]
        states = ["occluded_behind_modal"] if rng.random() < 0.3 else []
        gts.append(element(box, rng.choice(WEBAPP_ROLES), states))
    gts += gts[: count // 8]
    dets = []
    for gt in gts:
        for _ in range(rng.choice([0, 1, 1, 2])):
            jitter = rng.choice([0, 0, 3, 12])
            box = [v + rng.uniform(-jitter, jitter) for v in gt["bbox"]]
            det = element(box, rng.choice([gt["role"], "button"]), rng.choice([[], gt["states"]]))
            dets.append({**det, "score": round(rng.random(), 1)})
    rng.shuffle(dets)
    return dets, gts


def test_match_equals_the_scalar_reference():
    rng = random.Random(0)
    screens = [random_screen(rng, rng.randint(0, 40), rng.choice([(1280, 720), (200, 150)]))
               for _ in range(200)]
    screens.append(random_screen(rng, 500))  # a very dense screen
    dets, gts = screens[-1]
    screens += [([], []), (dets[:3], []), ([], gts[:3])]
    for dets, gts in screens:
        for center_hit in (False, True):
            assert match(dets, gts, center_hit) == reference_match(dets, gts, center_hit)


def test_match_edge_boxes():
    def det(box, score=0.5):
        return {**element(box), "score": score}

    # Exactly at the threshold, just below it, only touching, and without any area.
    assert match([det([0, 0, 10, 10])], [element([0, 0, 10, 5])]) == [(0, 0)]
    assert match([det([0, 0, 10, 10])], [element([0, 0, 10, 4.999])]) == []
    assert match([det([0, 0, 10, 10])], [element([10, 0, 20, 10])], True) == []
    assert match([det([5, 5, 5, 5])], [element([5, 5, 5, 5])]) == []
    # A center hit counts even when a degenerate box makes the IoU zero.
    assert match([det([5, 5, 5, 5])], [element([0, 0, 10, 10])], True) == [(0, 0)]
    # Equal scores keep detection order. Equal IoUs take the first free ground truth.
    same = [0, 0, 10, 10]
    assert match([det(same), det(same)], [element(same)] * 3) == [(0, 0), (1, 1)]


def test_accumulator_equals_scalar_matching():
    rng = random.Random(1)
    acc = MetricAccumulator(MANIFEST)
    pairs = centers = stray = hidden = 0
    for _ in range(100):
        found, gts = random_screen(rng, rng.randint(0, 30))
        dets, suppressed = found[len(found) // 4 :], found[: len(found) // 4]
        acc.add({"elements": dets, "suppressed": suppressed, "screen_states": []},
                {"elements": gts, "screen_states": []})
        behind = [g for g in gts if g["states"]]
        front = [g for g in gts if not g["states"]]
        matched = reference_match(dets, front)
        pairs += len(matched)
        centers += len(reference_match(dets, front, True))
        hidden += len(behind)
        stray += sum(
            any(box_iou(d["bbox"], g["bbox"]) >= IOU_MATCH or center_in(d["bbox"], g["bbox"])
                for g in behind)
            for i, d in enumerate(dets) if i not in {i for i, _ in matched}
        )
    summary = acc.summary()
    assert (acc.iou[0], acc.center[0]) == (pairs, centers)
    assert (summary["behind_modal_fp"], summary["behind_modal_gt"]) == (stray, hidden)
    assert min(pairs, stray, hidden) > 0
    json.dumps(summary)  # reports must not contain NumPy scalars


def detection(bbox, role="button", score=0.9, states=()):
    return {**element(bbox, role, states), "score": score}


def score_frames(*frames, manifest=MANIFEST):
    """Accumulator over ``(dets, gts)`` or ``(dets, gts, extra result keys)`` frames."""
    acc = MetricAccumulator(manifest)
    for dets, gts, *extra in frames:
        result = {"elements": dets, "suppressed": [], "screen_states": []}
        acc.add({**result, **(extra[0] if extra else {})}, {"elements": gts, "screen_states": []})
    return acc


A, B, C = [0, 0, 40, 40], [100, 0, 140, 40], [200, 0, 240, 40]


def test_strict_metrics_require_the_role():
    gts = [element(A), element(B, "link")]
    summary = score_frames(([detection(A), detection(B, "tab")], gts)).summary()
    assert summary["control_f1"] == summary["center_hit"]["f1"] == 1.0
    assert summary["strict_control_f1"] == summary["strict_control"]["f1"] == 0.5
    for key in ("strict_control", "strict_center_hit"):
        assert [summary[key][k] for k in ("tp", "fp", "fn")] == [1, 1, 1]

    # A better scored box of the wrong role must not use up the ground truth.
    summary = score_frames(([detection(A, "link", 0.9), detection(A, "button", 0.6)], gts[:1])).summary()
    assert (summary["role_accuracy"], summary["strict_control"]["tp"]) == (0.0, 1)


def test_strict_center_and_iou75_measure_different_things():
    def scores(box):
        summary = score_frames(([detection(box)], [element(A)])).summary()
        center = summary["strict_center_hit"]["f1"]
        return summary["strict_control_f1"], summary["iou75_f1"], center

    assert scores([0, 0, 40, 30]) == (1.0, 1.0, 1.0)  # IoU is exactly 0.75
    assert scores([0, 0, 40, 29]) == (1.0, 0.0, 1.0)
    assert scores([10, 10, 20, 20]) == (0.0, 0.0, 1.0)  # a small box inside the control
    summary = score_frames(([detection(A, "link")], [element(A)])).summary()
    assert summary["iou75_f1"] == summary["strict_center_hit"]["f1"] == 0.0


def test_false_occluded_counts_only_lost_foreground():
    def lost(dets, suppressed, gts):
        return score_frames((dets, gts, {"suppressed": suppressed})).summary()["false_occluded"]

    hidden = element(A, states=["occluded_behind_modal"])
    assert lost([], [detection(A)], [element(A), element(B)]) == 1
    assert lost([detection(A)], [detection(A)], [element(A)]) == 0  # still found in `elements`
    assert lost([], [detection(C)], [element(A)]) == 0
    assert lost([], [detection(A)], [hidden]) == 0
    # The suppressed box belongs to the hidden element, although it overlaps the missed one too.
    assert lost([], [detection(A)], [element([0, 0, 40, 30]), hidden]) == 0


def test_high_confidence_false_positives():
    dets = [detection(A, score=0.95), detection(B, "tab", 0.7), detection(C, score=0.5),
            detection([300, 0, 340, 40], score=0.49)]
    summary = score_frames((dets, [element(A), element(B, "link")]), ([], [])).summary()
    assert summary["high_conf_fp"] == {"ge_0_5": 2, "ge_0_7": 1, "per_frame_0_5": 1.0}


def test_calibration():
    def calibration(*dets):
        return score_frames((list(dets), [element(A)])).summary()["calibration"]

    assert set(calibration().values()) == {None}
    # One bin: |0.9 - 1/2|. A positive bias means overconfident.
    over = calibration(detection(A, score=0.9), detection(B, score=0.9))
    assert over == pytest.approx(
        {"mean_score": 0.9, "strict_precision": 0.5, "signed_bias": 0.4, "ece": 0.4})
    under = calibration(detection(A, score=0.6))
    assert (under["signed_bias"], under["ece"]) == pytest.approx((-0.4, 0.4))
    # Opposite errors in two bins cancel in the bias but not in the ECE.
    mixed = calibration(detection(A, score=0.6), detection(B, score=0.4))
    assert (mixed["signed_bias"], mixed["ece"]) == pytest.approx((0.0, 0.4))
    assert calibration(detection(A, score=1.0))["ece"] == 0.0


def test_screen_state_accuracy():
    acc = score_frames(([], [], {"screen_states": [SCREEN_STATES[0]]}), ([], []))
    summary = acc.summary()
    assert summary["screen_state_f1"] == 0.0
    assert summary["screen_state_accuracy"] == pytest.approx(1 - 1 / (2 * len(SCREEN_STATES)))
    assert score_frames().summary()["screen_state_accuracy"] is None
    stateless = score_frames(([], []), manifest={**MANIFEST, "screenStates": []})
    assert stateless.summary()["screen_state_accuracy"] is None


def test_frame_reliability_and_fallback():
    good = ([detection(A)], [element(A)])
    weak_but_right = ([detection(A, score=0.44)], [element(A)])
    confidently_wrong = ([detection(B)], [element(A)])
    blind = ([], [element(A)])
    summary = score_frames(good, weak_but_right, confidently_wrong, blind, ([], [])).summary()
    assert summary["worst_frame_strict_f1"] == 0.0
    assert summary["macro_frame_strict_f1"] == 0.5  # the empty frame has no F1
    assert summary["frames_below_0_8"] == 2
    assert summary["fallback_eval"] == {
        "bad_frames": 2, "flagged_frames": 2, "caught_bad_frames": 1, "recall": 0.5, "precision": 0.5}

    def flagged(dets, **extra):
        frame = (dets, [element(A)], extra)
        return score_frames(frame).summary()["fallback_eval"]["flagged_frames"]

    assert flagged([], screen_states=["empty_state"]) == 0
    assert flagged([detection(A)], needs_fallback=True) == 1
    assert flagged([], needs_fallback=False) == 0
    # Only the best five count, in any order.
    dets = [detection(A, score=s) for s in (0.1, 0.1, 0.5, 0.5, 0.5, 0.5, 0.51)]
    assert flagged(dets) == 0

    empty = score_frames(([], [])).summary()
    assert empty["worst_frame_strict_f1"] is empty["macro_frame_strict_f1"] is None
    assert empty["fallback_eval"] == {
        "bad_frames": 0, "flagged_frames": 0, "caught_bad_frames": 0, "recall": None, "precision": None}


def test_target_safety():
    def acts(dets, gts):
        safety = score_frames((dets, gts)).summary()["target_safety"]
        assert safety["total_acts"] == safety["correct_acts"] + safety["unsafe_acts"]
        return safety["correct_acts"], safety["unsafe_acts"], safety["unsafe_rate"]

    assert acts([detection(A), detection(B, score=0.49)], [element(A)]) == (1, 0, 0.0)
    assert acts([detection(B)], [element(A)]) == (0, 1, 1.0)  # wrong click
    assert acts([detection(A)], [element(A, "link")]) == (0, 1, 1.0)  # wrong role
    assert acts([detection(A)], [element(A), element(B)]) == (0, 1, 1.0)  # missed ambiguity
    hidden = element(B, states=["occluded_behind_modal"])
    assert acts([detection(A)], [element(A), hidden]) == (1, 0, 0.0)
    assert acts([detection(B)], [element(A), hidden]) == (0, 1, 1.0)  # click behind the modal
    # Refusals are not acts: two candidates, a weak one, and none at all.
    assert acts([detection(A), detection(B)], [element(A)]) == (0, 0, None)
    assert acts([detection(A, score=0.49)], [element(A)]) == (0, 0, None)
    assert acts([], [element(A)]) == (0, 0, None)


def test_bootstrap_resamples_screen_groups():
    def frame(group, good):
        counts = {"tp": 10, "fp": 0, "fn": 0} if good else {"tp": 0, "fp": 10, "fn": 10}
        return {"group": group, **{f"iou_{k}": v for k, v in counts.items()},
                "strict_tp": 0, "strict_fp": 10, "strict_fn": 10}

    # 40 frames but only 2 independent screens: a resample often misses one of them entirely.
    frames = [frame(name, name == "a") for name in "ab" for _ in range(20)]
    grouped = bootstrap_ci_95(frames)
    assert grouped == bootstrap_ci_95(frames)
    assert grouped == {
        "control_f1": [0.0, 1.0], "strict_control_f1": [0.0, 0.0], "groups": 2, "unit": "screen_group"}

    for group, count in ((None, 0), ("", 0), ("only", 1)):
        single = bootstrap_ci_95([{**f, "group": group} for f in frames])
        low, high = single["control_f1"]
        assert 0.0 < low < 0.5 < high < 1.0
        assert (single["groups"], single["unit"]) == (count, "frame")


def test_split_overlap(tmp_path):
    root = write_dataset(tmp_path, {"train": 3, "test": 3})
    path = root / "dataset.jsonl"
    records = [json.loads(line) for line in path.read_text().splitlines()]
    for rec, group in zip(records, ["home", "billing", "", "home", "", "settings"], strict=True):
        rec["screen_group"] = group
    path.write_text("\n".join(map(json.dumps, records)))
    train_image, test_image = root / records[0]["image"], root / records[3]["image"]

    def overlap(split="test"):
        return split_overlap(root, split, [rec for rec in records if rec["split"] == split])

    assert overlap() == {"shared_screen_groups": ["home"], "exact_image_duplicates": 0}
    test_image.write_bytes(train_image.read_bytes())
    assert overlap()["exact_image_duplicates"] == 1
    # The same size is not enough.
    changed = bytearray(train_image.read_bytes())
    changed[-1] ^= 1
    test_image.write_bytes(changed)
    assert overlap()["exact_image_duplicates"] == 0
    assert overlap("train") is None
    train_image.unlink()
    assert overlap() == {"shared_screen_groups": ["home"], "exact_image_duplicates": None}
    path.write_text("\n".join(json.dumps(rec) for rec in records if rec["split"] == "test"))
    assert overlap() is None


def test_eval_reads_capture_meta_screen_group(tmp_path):
    root = write_dataset(tmp_path, {"train": 2, "test": 2})
    path = root / "dataset.jsonl"
    records = [json.loads(line) for line in path.read_text().splitlines()]
    for rec, group in zip(records, ["/home", "/billing", "/home", "/settings"], strict=True):
        rec["meta"] = {"screenGroup": group}
    path.write_text("\n".join(map(json.dumps, records)))

    test_records = [rec for rec in records if rec["split"] == "test"]
    assert split_overlap(root, "test", test_records) == {
        "shared_screen_groups": ["/home"],
        "exact_image_duplicates": 0,
    }
    acc = MetricAccumulator(MANIFEST)
    for rec in test_records:
        acc.add({"elements": [], "suppressed": [], "screen_states": []}, rec)
    assert [f["group"] for f in acc.frame_records] == ["/home", "/settings"]
    ci = bootstrap_ci_95(acc.frame_records)
    assert (ci["groups"], ci["unit"]) == (2, "screen_group")


# --- augmentation ------------------------------------------------------------------------------


@pytest.mark.parametrize("size", [(1280, 720), (390, 844), (200, 160)])
def test_rare_state_augmentation(size):
    seen = set()
    for seed in range(25):
        rng = random.Random(seed)
        img, elements = draw_frame(size, rng)
        before, pixels = copy.deepcopy(elements), img.tobytes()
        out_img, out, states = rare_state_augment(img, elements, [], rng, 0.7, 0.7, 0.7)
        assert (elements, img.tobytes()) == (before, pixels), "inputs must not be mutated"
        assert out_img.size == size
        seen.update(states)
        original = {tuple(e["bbox"]) for e in before}
        for el in out:
            x1, y1, x2, y2 = el["bbox"]
            assert 0 <= x1 < x2 <= size[0] and 0 <= y1 < y2 <= size[1]
            behind = "occluded_behind_modal" in el["states"]
            assert behind == ("modal_dimmed" in states and tuple(el["bbox"]) in original)
            seen.update(el["states"])
        roles = [e["role"] for e in out]
        assert ("modal_close" in roles) == ("modal_dimmed" in states)
        assert ("toast" in roles) == ("toast_visible" in states)
        assert ("spinner" in roles) == any("loading_inline" in e["states"] for e in out)
    assert {"modal_dimmed", "toast_visible"} <= seen


def test_each_overlay():
    rng = random.Random(0)
    img = Image.new("RGB", (1280, 720), "white")
    corner = element([10, 10, 130, 50])
    centered = element([600, 340, 680, 380])
    dimmed, out = add_modal(img, [corner, centered], rng)
    assert dimmed.getpixel((5, 5))[0] < 200
    assert out[0]["states"] == ["occluded_behind_modal"]
    assert centered["bbox"] not in [e["bbox"] for e in out], "fully covered elements are dropped"
    assert [e["role"] for e in out[1:]] == ["modal_close", "button"]

    _, out = add_button_spinner(img, [corner], rng)
    assert out[0]["states"] == ["loading_inline"]
    assert out[1]["role"] == "spinner"
    assert add_button_spinner(img, [element([0, 0, 10, 10])], rng)[1] == [element([0, 0, 10, 10])]

    _, out = add_toast(img, [centered], rng)
    assert [e["role"] for e in out] == ["button", "toast"]


@pytest.mark.parametrize(("roles", "synthetic", "states"), [
    (["slider", "knob"], set(), []),
    ({"modal_close", "spinner", "toast"}, {"toast"}, ["toast_visible"]),
    ({"button", "spinner"}, {"spinner"}, []),
    ({"button", "modal_close"}, {"modal_close", "button"}, ["modal_dimmed"]),
])
def test_rare_state_augmentation_only_adds_supported_roles(roles, synthetic, states):
    image = Image.new("RGB", (640, 384), "white")
    button = element([10, 10, 130, 50])
    _, result, screen = rare_state_augment(
        image, [button], [], random.Random(0), 1.0, 1.0, 1.0, roles=roles
    )
    assert {el["role"] for el in result if el["bbox"] != button["bbox"]} == synthetic
    assert screen == states


@pytest.mark.parametrize(("size", "button"), [
    ((1280, 720), [600, 340, 720, 380]),
    ((1280, 720), [601, 341, 665, 375]),
    ((1280, 720), [600.5, 340.25, 690.75, 379.5]),
    ((375, 812), [100, 400, 171, 433]),
    ((3840, 2160), [1801, 1000, 1951, 1060]),
])
def test_spinner_keeps_its_button_in_the_targets(size, button):
    img = Image.new("RGB", size, "white")
    spec = compute_dynamic_canvas(*size)

    def cell_of(el):
        x1, y1, x2, y2 = el["bbox"]
        return int((y1 + y2) / 2 * spec.scale_y / 4), int((x1 + x2) / 2 * spec.scale_x / 4)

    sides = set()
    for seed in range(50):
        _, out = add_button_spinner(img, [element(button)], random.Random(seed))
        assert [el["role"] for el in out] == ["button", "spinner"]
        targets = build_targets(out, [], spec, WEBAPP_ROLES)
        assert targets["mask"].sum() == 2
        for el, loading in zip(out, (1, 0), strict=True):
            gy, gx = cell_of(el)
            x1, y1, x2, y2 = el["bbox"]
            expected = [(x2 - x1) * spec.scale_x / 4, (y2 - y1) * spec.scale_y / 4]
            assert targets["wh"][:, gy, gx].tolist() == pytest.approx(expected)
            assert targets["hm"][WEBAPP_ROLES.index(el["role"]), gy, gx] == 1
            assert targets["elem_state"][ELEM_STATES.index("loading_inline"), gy, gx] == loading
        inner = out[1]["bbox"]
        assert button[0] - 1 <= inner[0] and inner[2] <= button[2]
        assert button[1] - 1 <= inner[1] and inner[3] <= button[3]
        sides.add(cell_of(out[1])[1] < cell_of(out[0])[1])
    assert sides == {True, False}


def test_spinner_skips_buttons_too_narrow_for_two_centers():
    img = Image.new("RGB", (1280, 720), "white")
    narrow = [element([100, 100, 126, 114])]  # centers would be 6 px apart, one cell is 8 px
    for seed in range(50):
        out_img, out = add_button_spinner(img, narrow, random.Random(seed))
        assert out_img is img and out is narrow


@pytest.mark.parametrize("max_side", [64, 320, 416, 640, 1280])
def test_spinner_never_shares_a_cell_with_its_button(max_side):
    img = Image.new("RGB", (1280, 720), "white")
    spec = compute_dynamic_canvas(*img.size, max_side)
    buttons = [[100, 100, 136, 120]]  # with seed 1, it shared a cell with its spinner at 320
    rng = random.Random(0)
    for _ in range(200):
        x, y, h = rng.uniform(0, 600), rng.uniform(0, 600), rng.uniform(14, 100)
        buttons.append([x, y, x + h * rng.uniform(1.8, 6), y + h])
    added = 0
    for button in buttons:
        for seed in range(5):
            _, out = add_button_spinner(img, [element(button)], random.Random(seed), max_side)
            targets = build_targets(out, [], spec, WEBAPP_ROLES)
            assert targets["mask"].sum() == len(out)
            loading = targets["elem_state"][ELEM_STATES.index("loading_inline")]
            assert loading.sum() == len(out) - 1
            added += len(out) - 1
    assert added


@pytest.mark.parametrize(("max_side", "spinners"), [(320, 0), (640, 1)])
def test_dataset_places_spinners_for_its_own_max_side(tmp_path, monkeypatch, max_side, spinners):
    (tmp_path / "images").mkdir()
    Image.new("RGB", (1280, 720), "white").save(tmp_path / "images/a.png")
    record = {"id": "a", "split": "train", "image": "images/a.png", "width": 1280, "height": 720,
              "elements": [element([100, 100, 136, 120])]}
    (tmp_path / "dataset.jsonl").write_text(json.dumps(record) + "\n")
    monkeypatch.setattr(dataset_module, "rare_state_augment", partial(
        rare_state_augment, p_modal=0.0, p_spinner=1.0, p_toast=0.0
    ))
    data = UiLensDataset(tmp_path, "train", WEBAPP_ROLES, max_side, augment=True, rare_aug=True)
    for _ in range(10):
        sample = data[0]
        assert sample["mask"].sum() == 1 + spinners
        assert (sample["hm"][WEBAPP_ROLES.index("spinner")] == 1).sum() == spinners
        assert sample["elem_state"][ELEM_STATES.index("loading_inline")].sum() == spinners


@pytest.mark.parametrize(("size", "modal", "toast"), [
    ((16, 16), False, False),
    ((32, 1280), False, False),
    ((1280, 32), False, False),
    ((375, 812), True, True),
])
def test_overlays_on_extreme_sizes(size, modal, toast):
    w, h = size
    img = Image.new("RGB", size, "white")
    elements = [element([1, 1, w - 1, h - 1], "card")]

    def assert_valid(found):
        for el in found:
            x1, y1, x2, y2 = el["bbox"]
            assert 0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h, el

    for seed in range(100):
        for add, drawn in ((add_modal, modal), (add_toast, toast)):
            out_img, out = add(img, elements, random.Random(seed))
            assert_valid(out)
            assert (out_img is not img) == (out is not elements) == drawn
            if add is add_modal and drawn:
                close, button = (el["bbox"] for el in out[-2:])
                assert close[3] <= button[1]
        _, out, states = rare_state_augment(
            img, elements, [], random.Random(seed), p_modal=1.0, p_spinner=1.0, p_toast=1.0
        )
        assert_valid(out)
        assert ("modal_dimmed" in states, "toast_visible" in states) == (modal, toast)


def test_overlays_stay_valid_on_any_size():
    rng = random.Random(0)
    drawn = 0
    for _ in range(400):
        w, h = (int(2 ** rng.uniform(0, 10.5)) for _ in range(2))
        _, out, states = rare_state_augment(
            Image.new("RGB", (w, h)), [], [], rng, p_modal=1.0, p_spinner=1.0, p_toast=1.0
        )
        for el in out:
            x1, y1, x2, y2 = el["bbox"]
            assert 0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h, (w, h, el)
        drawn += len(states)
    assert drawn > 50


@pytest.mark.parametrize(("toasts", "kept"), [
    ([[600, 340, 680, 380]], False),  # behind the modal
    ([[600, 340, 680, 380], [10, 10, 200, 50]], True),  # one is still visible
    ([], True),  # labelled without an element, so the modal says nothing about it
])
def test_modal_over_the_only_toast_clears_toast_visible(toasts, kept):
    img = Image.new("RGB", (1280, 720), "white")
    elements, screen = [element(box, "toast") for box in toasts], ["toast_visible"]
    for seed in range(20):
        _, out, states = rare_state_augment(
            img, elements, screen, random.Random(seed), p_modal=1.0, p_spinner=0.0, p_toast=0.0
        )
        assert ("toast_visible" in states) == kept
        assert "modal_dimmed" in states
        assert any(el["role"] == "toast" for el in out) == (kept and bool(toasts))
    assert screen == ["toast_visible"], "inputs must not be mutated"


# --- data loading and training -----------------------------------------------------------------


def test_bucketed_batches_share_one_canvas(tmp_path):
    root = write_dataset(tmp_path, {"train": 7})
    data = UiLensDataset(root, "train", WEBAPP_ROLES, augment=True, rare_aug=True)
    sampler = CanvasBucketSampler(data, batch_size=3, num_batches=10)
    batches = list(sampler)
    assert len(batches) == 10
    assert all(len(b) == 3 and len({data.canvas_size(i) for i in b}) == 1 for b in batches)
    assert {i for b in batches for i in b} == set(range(7))
    loader = torch.utils.data.DataLoader(data, batch_sampler=sampler)
    shapes = {tuple(b["image"].shape[2:]) for b in loader}
    assert shapes == {(384, 640), (640, 320), (640, 640)}


class PooledPixels(torch.nn.Module):
    """Stand-in network with many detections that depend on each frame's own pixels only."""

    def forward(self, image):
        cells = torch.nn.functional.avg_pool2d(image, 4)
        return {
            "hm": cells.repeat(1, 4, 1, 1) - 1.0,
            "wh": cells[:, :2].abs() + 8.0,
            "reg": cells[:, 1:],
            "elem_state": -cells[:, [0, 1, 2, 0]],
            "screen_state": image.mean(dim=(2, 3)).repeat(1, 2),
        }


def one_by_one(model, data, limit):
    acc = MetricAccumulator(MANIFEST)
    for i in np.linspace(0, len(data) - 1, min(len(data), limit), dtype=int):
        rec = data.records[i]
        tensor, spec = preprocess_pil(load_image(data.root, rec), data.max_side)
        with torch.no_grad():
            out = activate(model(torch.from_numpy(tensor)))
        acc.add(decode({k: v.numpy() for k, v in out.items()}, spec, MANIFEST), rec)
    return acc.summary()


@pytest.mark.parametrize("limit", [200, 7, 1])
def test_batched_validation_equals_single_frames(tmp_path, limit):
    # 19 frames of one canvas (two full batches and a rest) plus a singleton canvas.
    root = write_dataset(tmp_path, {"val": 19}, viewports=[(640, 384)])
    lines = (root / "dataset.jsonl").read_text()
    odd = write_dataset(tmp_path / "odd", {"val": 1}, viewports=[(390, 844)])
    rec = json.loads((odd / "dataset.jsonl").read_text())
    rec["image"] = "odd/" + rec["image"]
    (root / "dataset.jsonl").write_text(lines + json.dumps(rec) + "\n")
    data = UiLensDataset(root, "val", WEBAPP_ROLES, 320)

    model = PooledPixels().train()
    expected = one_by_one(model, data, limit)
    batches = ValidationBatches(data, limit)
    results = [validate(model, data, MANIFEST, torch.device("cpu"), limit)]
    for _ in range(2):
        results.append(validate(model, data, MANIFEST, torch.device("cpu"), limit, batches))
    assert all(result == expected for result in results)
    assert model.training
    assert expected["images"] == min(20, limit)
    assert sum(slot["tp"] + slot["fp"] for slot in expected["roles"].values()) > 0
    if limit == 200:
        assert [len(b) for b in batches.records] == [8, 8, 3, 1]


class SizesOnly:
    """The parts of a dataset that choosing validation frames needs, without any images."""

    def __init__(self, count):
        self.records = [{"id": i} for i in range(count)]

    def __len__(self):
        return len(self.records)

    def canvas_size(self, index):
        return [(640, 384), (320, 640)][index % 2]


@pytest.mark.parametrize(("count", "limit"), [
    (201, 200), (399, 200), (400, 200), (200, 200), (5, 200), (1000, 7), (9, 1), (1, 1),
])
def test_validation_uses_the_whole_limit(count, limit):
    batches = ValidationBatches(SizesOnly(count), limit)
    ids = sorted(rec["id"] for batch in batches.records for rec in batch)
    assert len(ids) == len(set(ids)) == min(count, limit)
    assert ids[0] == 0
    if limit > 1:
        assert ids[-1] == count - 1
        gaps = {b - a for a, b in zip(ids, ids[1:])}
        assert not gaps or max(gaps) - min(gaps) <= 1, "evenly spaced"


def test_batched_forward_matches_single_frames(net):
    images = torch.from_numpy(np.random.default_rng(0).standard_normal((5, 3, 96, 160), np.float32))
    with torch.no_grad():
        batched = activate(net(images))
        for i in range(len(images)):
            for name, value in activate(net(images[i : i + 1])).items():
                torch.testing.assert_close(batched[name][i : i + 1], value, atol=1e-4, rtol=1e-5)


def test_validation_cache_is_bounded(tmp_path, monkeypatch):
    root = write_dataset(tmp_path, {"val": 20}, viewports=[(640, 384)])
    data = UiLensDataset(root, "val", WEBAPP_ROLES, 128)
    frame = 3 * 96 * 128 * 4
    loads = []

    def counted(root, rec):
        loads.append(rec["id"])
        return load_image(root, rec)

    monkeypatch.setattr(train_module, "load_image", counted)

    def rounds(cache_bytes):
        batches = ValidationBatches(data, 200, cache_bytes)
        seen = []
        for _ in range(3):
            loads.clear()
            images = [images.copy() for images, _, _ in batches]
            seen.append((len(loads), images))
        for _, images in seen[1:]:
            assert all(np.array_equal(a, b) for a, b in zip(images, seen[0][1], strict=True))
        assert batches.cached_bytes <= cache_bytes
        return [count for count, _ in seen]

    assert rounds(20 * frame) == [20, 0, 0]
    assert rounds(20 * frame - 1) == [20, 4, 4]  # everything but the last batch fits
    assert rounds(8 * frame - 1) == [20, 16, 16]  # only the short batch fits
    assert rounds(0) == [20, 20, 20]


@pytest.mark.parametrize(
    "bad",
    [
        {"elements": [element([0, 0, 10, 10], "nope")]},
        {"elements": [element([0, 0, 200, 10])]},
        {"elements": [element([5, 0, 5, 10])]},
        {"elements": [element([0, 0, 10, 10], states=["nope"])]},
        {"screen_states": ["nope"]},
    ],
)
def test_contract_violations_are_rejected(tmp_path, bad):
    rec = {"split": "train", "image": "x.png", "width": 100, "height": 100, "elements": [], **bad}
    (tmp_path / "dataset.jsonl").write_text(json.dumps(rec))
    with pytest.raises(ValueError, match="dataset.jsonl:1"):
        load_records(tmp_path, "train", WEBAPP_ROLES)


@pytest.mark.parametrize("roles", ["", "  ", "slider, ,knob", "slider, slider"])
def test_roles_cli_rejects_empty_or_duplicate_names(roles):
    with pytest.raises(SystemExit) as error:
        build_parser().parse_args(["--dataset", "data", "--out", "lens", "--roles", roles])
    assert error.value.code == 2


def test_custom_roles_train_and_export_a_bom_dataset(tmp_path, monkeypatch):
    roles = ["slider", "knob", "play_btn"]
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 1})
    path = root / "dataset.jsonl"
    records = [json.loads(line) for line in path.read_text().splitlines()]
    for rec in records:
        for index, el in enumerate(rec["elements"]):
            el["role"] = roles[index % len(roles)]
    path.write_text("".join(json.dumps(rec) + "\n" for rec in records), encoding="utf-8-sig")
    assert load_records(root, "train", roles)[0]["id"] == "train_0000"

    # With rare augmentation explicitly on, none of the unsupported overlays may reach targets.
    monkeypatch.setattr(dataset_module, "rare_state_augment", partial(
        rare_state_augment, p_modal=1.0, p_spinner=1.0, p_toast=1.0
    ))
    sample = UiLensDataset(root, "train", roles, 128, augment=True, rare_aug=True)[0]
    assert sample["hm"].shape[0] == len(roles)
    assert not sample["screen_state"].any()

    out = tmp_path / "lens"
    args = build_parser().parse_args([
        "--dataset", str(root), "--out", str(out), "--roles", " slider, knob, play_btn ",
        "--steps", "1", "--batch-size", "2", "--max-side", "128",
        "--device", "cpu", "--workers", "0", "--no-pretrained",
    ])
    report = train(args)
    assert report["config"]["roles"] == roles
    assert report["rare_aug"] is False
    manifest = json.loads((out / "lens.json").read_text())
    assert manifest["roles"] == roles
    output = run_session(make_session(out / "model.onnx"), np.zeros((1, 3, 96, 128), np.float32))
    assert output["hm"].shape == (1, len(roles), 24, 32)


def test_five_steps_reduce_loss(tmp_path):
    root = write_dataset(tmp_path, {"train": 2}, viewports=[(640, 384)])
    data = UiLensDataset(root, "train", WEBAPP_ROLES, max_side=320)
    batch = torch.utils.data.default_collate([data[0], data[1]])
    torch.manual_seed(0)
    model, criterion = UiLensNet(len(WEBAPP_ROLES), pretrained=False).train(), UiLensLoss()
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3)
    losses = []
    for _ in range(6):  # the sixth forward measures the effect of the fifth step
        loss = criterion(model(batch["image"]), batch)["total"]
        optimizer.zero_grad()
        loss.backward()
        optimizer.step()
        losses.append(loss.item())
    assert np.isfinite(losses).all()
    assert losses[-1] < 0.8 * losses[0], losses


def test_heatmap_scores_escape_the_bias_prior(tmp_path):
    """Regression: with near-zero head weights, scores at true centers stuck at sigmoid(-2.19)."""
    root = write_dataset(tmp_path, {"train": 2}, viewports=[(640, 384)])
    data = UiLensDataset(root, "train", WEBAPP_ROLES, max_side=320)
    batch = torch.utils.data.default_collate([data[0], data[1]])
    torch.manual_seed(0)
    model, criterion = UiLensNet(len(WEBAPP_ROLES), pretrained=False).train(), UiLensLoss()
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3)
    for _ in range(40):  # old init reached 0.29 here, the default init 0.72
        out = model(batch["image"])
        optimizer.zero_grad()
        criterion(out, batch)["total"].backward()
        optimizer.step()
    assert out["hm"][batch["hm"] == 1].sigmoid().mean() > 0.5


def test_train_resume_export_eval_end_to_end(tmp_path, monkeypatch):
    root = write_dataset(tmp_path / "data", {"train": 4, "val": 2, "test": 2})
    out = tmp_path / "lens"

    def run(*extra):
        argv = ["--dataset", root, "--out", out, "--batch-size", 2, "--max-side", 256]
        argv += ["--device", "cpu", "--workers", 0, "--no-pretrained", *extra]
        return train(build_parser().parse_args([str(a) for a in argv]))

    first = run("--steps", 2, "--eval-every", 2)  # one validation, so best.pt is from step 2
    assert first["adapt_schedule"] == "global" and first["reset_optimizer"] is False
    # An unreachable score simulates resuming onto a harder dataset in the same directory.
    resume = out / "best.pt"
    checkpoint = torch.load(resume, map_location="cpu", weights_only=True)
    checkpoint["best_score"] = 2.0
    torch.save(checkpoint, resume)
    start = checkpoint["step"]
    local_lrs = []

    def record_lr(step, total, base):
        rate = lr_at(step, total, base)
        local_lrs.append((step, total, rate))
        return rate

    monkeypatch.setattr(train_module, "lr_at", record_lr)
    sub_lens = ["--sub-lens", "embedded_canvas=../canvas-nodetrail@960x640"]
    report = run("--steps", start + 4, "--resume", resume, "--adapt-schedule", "local",
                 "--reset-optimizer", *sub_lens)
    assert report["history"][:len(checkpoint["history"])] == checkpoint["history"]
    assert report["history"][-1]["step"] == start + 4
    assert report["best_score"] < 2.0 and report["exported_checkpoint"] == "best.pt"
    selected_step = torch.load(resume, map_location="cpu", weights_only=True)["step"]
    assert selected_step >= start
    assert report["adapt_schedule"] == "local" and report["reset_optimizer"] is True
    assert json.loads((out / "metrics.json").read_text())["reset_optimizer"] is True
    assert local_lrs == [(i, 4, lr_at(i, 4, report["lr"])) for i in range(4)]
    assert local_lrs[0][2] > lr_at(start, start + 4, report["lr"])
    last_optimizer = torch.load(out / "last.pt", map_location="cpu", weights_only=True)["optimizer"]
    assert {state["step"].item() for state in last_optimizer["state"].values()} == {4}
    for name in ("best.pt", "last.pt", "metrics.json", "model.onnx", "lens.json"):
        assert (out / name).exists(), name

    manifest = json.loads((out / "lens.json").read_text())
    assert manifest["maxSide"] == 256
    assert manifest["roles"] == WEBAPP_ROLES
    assert manifest["subLenses"] == [
        {
            "triggerScreenState": "embedded_canvas",
            "lensDir": "../canvas-nodetrail",
            "roiMinSize": [960, 640],
        }
    ]
    fixture = json.loads((out / "parity_fixture.json").read_text())
    assert (out / fixture["image"]).resolve() == (root / "images/val_0000.png").resolve()
    assert fixture["canvasSpec"]["canvasW"] == 256
    assert set(fixture["screenScores"]) == set(manifest["screenStates"])

    metrics = evaluate_lens(out, root, "test")
    assert metrics["images"] == 2
    assert metrics["ort_latency_ms"]["median"] > 0
    assert {"control_f1", "role_accuracy", "behind_modal_fp", "onnx_size_mb"} <= set(metrics)
    low, high = metrics["bootstrap_ci_95"]["control_f1"]
    assert 0.0 <= low <= high <= 1.0
    assert metrics["split_overlap"] == {"shared_screen_groups": [], "exact_image_duplicates": 0}
    json.dumps(metrics)

    # Same-dir resume preserves a better existing best.pt when resumed steps score lower.
    previous_best = resume.read_bytes()
    scores = iter([0.95, 0.60, 0.50])  # existing best.pt, resumed last.pt, new step
    monkeypatch.setattr(train_module, "strict_selection_score", lambda _: next(scores))
    preserved = run("--steps", start + 5, "--resume", out / "last.pt", *sub_lens)
    assert preserved["best_score"] == pytest.approx(0.95)
    assert preserved["exported_checkpoint"] == "best.pt"
    assert preserved["resume_baseline"] == {"step": start + 4, "score": 0.60}
    assert resume.read_bytes() == previous_best
    assert preserved["adapt_schedule"] == "global" and preserved["reset_optimizer"] is False
    assert local_lrs[4:] == [(start + 4, start + 5, lr_at(start + 4, start + 5, preserved["lr"]))]
    last_optimizer = torch.load(out / "last.pt", map_location="cpu", weights_only=True)["optimizer"]
    assert {state["step"].item() for state in last_optimizer["state"].values()} == {5}


def small_run(root, out, *extra):
    argv = ["--dataset", root, "--out", out, "--batch-size", 2, "--max-side", 128]
    argv += ["--device", "cpu", "--workers", 0, "--no-pretrained", *extra]
    return train(build_parser().parse_args([str(a) for a in argv]))


def test_resume_keeps_the_better_baseline_and_the_cli_metadata(tmp_path, monkeypatch):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 1})
    first, fresh = tmp_path / "first", tmp_path / "fresh"
    small_run(root, first, "--steps", 1, "--name", "old", "--sub-lens", "embedded_canvas=../old")
    resumed = torch.load(first / "last.pt", map_location="cpu", weights_only=True)

    def exported(out):
        manifest = json.loads((out / "lens.json").read_text())
        return manifest["name"], [rule["lensDir"] for rule in manifest["subLenses"]]

    def stored(out):
        return torch.load(out / "best.pt", map_location="cpu", weights_only=True)

    def assert_resumed_weights(checkpoint):
        assert checkpoint["step"] == 1
        for name, value in resumed["model"].items():
            assert torch.equal(value, checkpoint["model"][name]), name

    # A fresh --out has no best.pt, so the starting checkpoint itself is the one to beat.
    scores = iter([0.9, 0.2])
    monkeypatch.setattr(train_module, "strict_selection_score", lambda _: next(scores))
    report = small_run(root, fresh, "--steps", 2, "--resume", first / "last.pt",
                       "--name", "new", "--sub-lens", "embedded_canvas=../new")
    assert report["resume_baseline"] == {"step": 1, "score": 0.9}
    assert (report["best_score"], report["exported_step"]) == (0.9, 1)
    assert_resumed_weights(stored(fresh))
    assert torch.load(fresh / "last.pt", weights_only=True)["step"] == 2
    assert exported(fresh) == ("new", ["../new"])

    # An existing best.pt wins. It takes the new metadata too, as later exports read it from there.
    scores = iter([0.9, 0.3, 0.2])
    report = small_run(root, fresh, "--steps", 3, "--resume", fresh / "last.pt",
                       "--name", "newer", "--sub-lens", "embedded_canvas=../newer")
    assert (report["best_score"], report["exported_step"]) == (0.9, 1)
    assert_resumed_weights(stored(fresh))
    assert exported(fresh) == ("newer", ["../newer"])
    export_lens(fresh / "best.pt", tmp_path / "again")
    assert exported(tmp_path / "again") == ("newer", ["../newer"])

    # A better new step still wins, and metadata left off the command line carries over.
    scores = iter([0.1, 0.2, 0.8])
    report = small_run(root, fresh, "--steps", 4, "--resume", fresh / "last.pt")
    assert (report["best_score"], report["exported_step"]) == (0.8, 4)
    assert exported(fresh) == ("newer", ["../newer"])


@pytest.mark.parametrize("option", [
    ("--steps", "0"), ("--batch-size", "-1"), ("--lr", "0"), ("--lr", "nan"),
    ("--eval-every", "0"), ("--eval-limit", "0"), ("--max-side", "0"),
])
def test_preflight_rejects_non_positive_numbers(tmp_path, capsys, option):
    out = tmp_path / "lens"
    with pytest.raises(SystemExit) as error:
        train_module.main(["--dataset", "missing", "--out", str(out), "--device", "cpu", *option])
    assert error.value.code == 2
    assert f"{option[0]} must be positive" in capsys.readouterr().err
    assert not out.exists()


@pytest.mark.parametrize(("option", "message"), [
    (("--workers", "-1"), "--workers must be a whole number"),
    (("--fpn-channels", "0"), "--fpn-channels must be positive"),
    (("--max-side", "32"), "--max-side must be at least 64"),
    (("--max-side", "63"), "--max-side must be at least 64"),
])
def test_check_args_rejects_unusable_sizes(option, message):
    base = ["--dataset", "missing", "--out", "lens", "--device", "cpu"]
    check_args(build_parser().parse_args([*base, "--workers", "0", "--max-side", "64"]))
    with pytest.raises(ValueError, match=message):
        check_args(build_parser().parse_args([*base, *option]))


def test_smallest_max_side_trains_with_one_image_per_batch(tmp_path):
    root = write_dataset(tmp_path / "data", {"train": 1, "val": 1})
    small_run(root, tmp_path / "lens", "--steps", 1, "--batch-size", 1, "--max-side", 64)
    assert (tmp_path / "lens/model.onnx").exists()


@pytest.mark.parametrize("key", ["workers", "fpn_channels"])
def test_check_args_rejects_fractions(key):
    args = build_parser().parse_args(["--dataset", "missing", "--out", "lens", "--device", "cpu"])
    setattr(args, key, 1.5)
    with pytest.raises(ValueError, match="must be a whole number"):
        check_args(args)


@pytest.mark.parametrize("problem", ["gradient", "nan loss", "inf loss"])
def test_non_finite_step_leaves_the_weights_alone(problem):
    layer = torch.nn.Linear(2, 1)
    optimizer = torch.optim.AdamW(layer.parameters(), lr=0.1)
    optimizer_step(layer, optimizer, layer(torch.ones(1, 2)).sum(), 1)
    weights = copy.deepcopy(layer.state_dict())
    moments = copy.deepcopy(optimizer.state_dict()["state"])

    total = layer(torch.ones(1, 2)).sum()
    if problem == "gradient":
        loss = (total * 0).abs().sqrt()  # 0, but the slope of sqrt at 0 is infinite
        assert loss.item() == 0
    else:
        loss = total + (math.nan if problem == "nan loss" else math.inf)
    with pytest.raises(RuntimeError, match="non-finite loss or gradient at step 2"):
        optimizer_step(layer, optimizer, loss, 2)
    for name, value in layer.state_dict().items():
        assert torch.equal(value, weights[name]), name
    for index, state in optimizer.state_dict()["state"].items():
        assert all(torch.equal(value, moments[index][name]) for name, value in state.items())


def test_training_stops_at_the_first_non_finite_step(tmp_path, monkeypatch):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 1})

    class BrokenLoss(UiLensLoss):
        def forward(self, out, target):
            losses = super().forward(out, target)
            return {**losses, "total": losses["total"] * math.nan}

    monkeypatch.setattr(train_module, "UiLensLoss", BrokenLoss)
    with pytest.raises(RuntimeError, match="non-finite loss or gradient at step 1 "):
        small_run(root, tmp_path / "lens", "--steps", 3)
    assert not list((tmp_path / "lens").iterdir())


@pytest.mark.parametrize(("device", "module"), [
    ("cuda", torch.cuda), ("mps", torch.backends.mps),
])
def test_preflight_rejects_unavailable_devices(tmp_path, monkeypatch, device, module):
    monkeypatch.setattr(module, "is_available", lambda: False)
    with pytest.raises(ValueError, match=f"--device {device} is not available"):
        small_run("missing", tmp_path / "lens", "--device", device)


@pytest.mark.parametrize("split", ["train", "val"])
@pytest.mark.parametrize("damage", ["missing", "truncated", "resized"])
def test_preflight_rejects_unusable_images(tmp_path, monkeypatch, split, damage):
    root = write_dataset(tmp_path / "data", {"train": 1, "val": 1})
    image = root / f"images/{split}_0000.png"
    if damage == "missing":
        image.unlink()
    elif damage == "truncated":
        image.write_bytes(image.read_bytes()[:-200])
    else:
        Image.new("RGB", (10, 10)).save(image)
    monkeypatch.setattr(train_module, "UiLensNet", None)  # must fail before building the model
    with pytest.raises(ValueError, match=rf"1 unusable image.*\n  images/{split}_0000.png"):
        small_run(root, tmp_path / "lens", "--steps", 1)
    assert not (tmp_path / "lens").exists()


# --- training levers ---------------------------------------------------------------------------


def loss_inputs(boxes_per_image, size=(6, 8)):
    """Random logits and targets with the given number of centers in each image."""
    torch.manual_seed(0)
    b, (h, w) = len(boxes_per_image), size
    logits = {"hm": torch.randn(b, 3, h, w), "wh": torch.randn(b, 2, h, w) + 3,
              "reg": torch.randn(b, 2, h, w), "elem_state": torch.randn(b, 4, h, w),
              "screen_state": torch.randn(b, 6)}
    target = {k: torch.zeros_like(v) for k, v in logits.items()}
    target["mask"] = torch.zeros(b, 1, h, w)
    for i, count in enumerate(boxes_per_image):
        for n in range(count):
            target["mask"][i, 0, n, n] = target["hm"][i, n % 3, n, n] = 1
            target["wh"][i, :, n, n] = torch.rand(2) * 5 + 1
            target["reg"][i, :, n, n] = torch.rand(2)
    return logits, target


def test_giou_loss_gradients_and_values():
    logits, target = loss_inputs([2, 1], (3, 4))
    wh, reg = (logits[k].double().requires_grad_() for k in ("wh", "reg"))
    fixed = [target[k].double() for k in ("wh", "reg", "mask")]

    def loss(wh, reg, mask=fixed[2]):
        sizes, offsets = torch.nn.functional.softplus(wh), torch.sigmoid(reg)
        return masked_giou_loss(sizes, offsets, *fixed[:2], mask)

    assert torch.autograd.gradcheck(loss, (wh, reg))

    def boxes(sizes, offsets):  # at the centers, as [x1, y1, x2, y2]
        b, _, y, x = fixed[2].nonzero().T
        sizes, offsets = sizes[b, :, y, x], offsets[b, :, y, x]
        return torch.cat([offsets - sizes / 2, offsets + sizes / 2], dim=1)

    expected = generalized_box_iou_loss(
        boxes(torch.nn.functional.softplus(wh), torch.sigmoid(reg)), boxes(*fixed[:2]),
        reduction="mean",
    )
    torch.testing.assert_close(loss(wh, reg), expected, atol=1e-5, rtol=0)
    assert masked_giou_loss(*fixed[:2], *fixed).item() == pytest.approx(0, abs=1e-9)

    empty = loss(wh, reg, torch.zeros_like(fixed[2]))
    gradients = torch.autograd.grad(empty, (wh, reg))
    assert empty.item() == 0 and all((g == 0).all() for g in gradients)

    # Low-precision inputs must not overflow when multiplying large box dimensions (200x200, 256x256).
    for side in (200.0, 256.0):
        big_wh = torch.full((1, 2, 1, 1), side, dtype=torch.float16)
        big_reg = torch.full((1, 2, 1, 1), 0.5, dtype=torch.float16)
        big_mask = torch.ones((1, 1, 1, 1), dtype=torch.float16)
        same = masked_giou_loss(big_wh, big_reg, big_wh, big_reg, big_mask)
        assert torch.isfinite(same) and same.item() == pytest.approx(0.0, abs=1e-6)


def test_giou_is_a_default_extra_term():
    logits, target = loss_inputs([2, 0])
    default = UiLensLoss()(logits, target)
    off = UiLensLoss(giou_weight=0.0)(logits, target)
    half = UiLensLoss(giou_weight=0.5)(logits, target)
    assert default.keys() == off.keys() | {"giou"} and "giou" not in off
    assert all(torch.equal(default[k], v) for k, v in off.items() if k != "total")
    assert default["giou"] > 0
    torch.testing.assert_close(default["total"], off["total"] + default["giou"])
    torch.testing.assert_close(half["total"], off["total"] + 0.5 * default["giou"])


def test_focal_batch_denominator():
    def ratio(boxes_per_image):
        logits, target = loss_inputs(boxes_per_image)
        pos = focal_loss(logits["hm"], target["hm"], denom="pos")
        return (pos / focal_loss(logits["hm"], target["hm"])).item()  # "batch" is the default

    assert ratio([0, 0, 0, 0]) == pytest.approx(4)  # no centers: /1 against /4
    assert ratio([1, 0, 0, 0]) == pytest.approx(4)
    assert ratio([2, 0, 0, 0]) == pytest.approx(2)
    assert ratio([2, 2, 0, 0]) == 1
    assert ratio([3, 2, 1, 1]) == 1
    logits, target = loss_inputs([0, 0])
    for criterion, denom in ((UiLensLoss(), "batch"), (UiLensLoss(focal_denom="pos"), "pos")):
        expected = focal_loss(logits["hm"], target["hm"], denom=denom)
        assert torch.equal(criterion(logits, target)["hm"], expected)
    with pytest.raises(ValueError, match="unknown focal denominator"):
        UiLensLoss(focal_denom="mean")
    # Empty batch (B=0) must stay finite and zero for both denominators.
    empty_hm = torch.zeros(0, 2, 4, 4)
    for denom in ("batch", "pos"):
        val = focal_loss(empty_hm, empty_hm, denom=denom)
        assert torch.isfinite(val) and val.item() == 0.0


class FixedTransform:
    """Stands in for ``random.Random`` and always proposes one scale and shift."""

    def __init__(self, scale, dx=0.0, dy=0.0):
        self.values, self.calls = (scale, dx, dy), 0

    def random(self):
        return 0.0

    def uniform(self, low, high):
        value = self.values[self.calls % 3]
        assert low <= value <= high
        self.calls += 1
        return value


MARKERS = [(230, 25, 75), (0, 130, 200), (60, 180, 75), (145, 30, 180), (0, 0, 0), (245, 130, 48)]


@pytest.mark.parametrize("size", [(1280, 720), (390, 844), (800, 800), (1001, 333)])
def test_geometry_moves_boxes_with_their_pixels(size):
    w, h = size
    img, elements = Image.new("RGB", size, "white"), []
    for i, color in enumerate(MARKERS):  # one marker per cell of a 3x2 or 2x3 grid
        cols, rows = (3, 2) if w >= h else (2, 3)
        cw, ch = w // cols, h // rows
        x, y = i % cols * cw + cw // 12 + 3 * i, i // cols * ch + ch // 12 + 2 * i
        box = [x, y, x + cw // 2, y + ch // 2]
        img.paste(color, tuple(box))
        elements.append({**element(box), "text": str(i)})
    before, pixels = copy.deepcopy(elements), img.tobytes()
    spec = compute_dynamic_canvas(*size, 640)
    changed = 0
    for seed in range(12):
        out_img, out = geometry_fixed_size(img, elements, [], random.Random(seed), 640, p=1.0)
        assert out_img.size == size and compute_dynamic_canvas(*out_img.size, 640) == spec
        assert (elements, img.tobytes()) == (before, pixels), "inputs must not be mutated"
        if out is elements:
            assert out_img is img
            continue
        changed += 1
        array = np.asarray(out_img, np.int32)
        for el in out:
            x1, y1, x2, y2 = el["bbox"]
            assert 0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h
            color = MARKERS[int(el["text"])]
            ys, xs = np.nonzero(np.abs(array - color).sum(axis=2) < 60)
            assert (xs.min() + xs.max() + 1) / 2 == pytest.approx((x1 + x2) / 2, abs=1)
            assert (ys.min() + ys.max() + 1) / 2 == pytest.approx((y1 + y2) / 2, abs=1)
    assert changed >= 6


def test_geometry_fills_with_the_border_color():
    img = Image.new("RGB", (640, 384), (20, 30, 40))
    img.paste("white", (200, 100, 400, 200))
    out, _ = geometry_fixed_size(img, [], [], FixedTransform(0.9), p=1.0)
    assert out.getpixel((0, 0)) == out.getpixel((639, 383)) == (20, 30, 40)
    assert out.tobytes() != img.tobytes()


@pytest.mark.parametrize(("elements", "transform", "applied"), [
    ([element([100, 100, 140, 120])], (0.92,), True),
    # Too small to shrink (6 px), and controls that are too rare to lose detail.
    ([element([100, 100, 106, 106])], (0.92,), False),
    ([element([100, 100, 106, 106])], (0.96,), True),
    ([element([100, 100, 140, 140], "modal_close")], (0.92,), False),
    ([element([100, 100, 140, 140], "spinner")], (0.92,), False),
    # At the left edge, moved 12.8 px out of the frame: 68%, 79% and 87% stay visible.
    ([element([0, 300, 40, 340])], (1.0, -0.02), False),
    ([element([0, 300, 60, 340])], (1.0, -0.02), True),
    ([element([0, 300, 100, 340], "modal_close")], (1.0, -0.02), False),
    ([element([0, 300, 200, 340], "modal_close")], (1.0, -0.02), True),
    # Centers in neighboring cells that would meet in one, and ones that always shared a cell.
    ([element([100, 100, 140, 120]), element([104, 100, 144, 120])], (0.92,), False),
    ([element([100, 100, 140, 120]), element([90, 90, 150, 130])], (0.92,), True),
])
def test_geometry_guards(elements, transform, applied):
    img = Image.new("RGB", (640, 640), "white")
    rng = FixedTransform(*transform)
    out_img, out = geometry_fixed_size(img, elements, [], rng, 640, p=1.0)
    assert (out is not elements) == (out_img is not img) == applied
    assert rng.calls == (3 if applied else 18), "six attempts"
    assert len(out) == len(elements)


def test_geometry_removes_only_what_left_the_frame():
    img = Image.new("RGB", (640, 640), "white")
    gone, kept = element([0, 300, 20, 340]), element([300, 300, 400, 340])
    out = geometry_fixed_size(img, [gone, kept], [], FixedTransform(1.0, -0.035), p=1.0)[1]
    assert [el["bbox"] for el in out] == [pytest.approx([277.6, 300, 377.6, 340])]
    # Not when nothing would be left, and never a control that the lens rarely sees.
    for elements in ([gone], [{**gone, "role": "spinner"}, kept]):
        assert geometry_fixed_size(img, elements, [], FixedTransform(1.0, -0.035), p=1.0)[1] is elements


@pytest.mark.parametrize(("states", "p", "applied"), [
    ([], 1.0, True), ([], 0.0, False), (["empty_state"], 1.0, True),
    (["modal_dimmed"], 1.0, False), (["toast_visible"], 1.0, False),
    (["error_banner"], 1.0, False),
    (["empty_state", "embedded_canvas"], 1.0, False),
])
def test_geometry_skips_screens_with_unlabeled_regions(states, p, applied):
    img, elements = Image.new("RGB", (640, 640), "white"), [element([100, 100, 200, 200])]
    out_img, out = geometry_fixed_size(img, elements, states, FixedTransform(1.05), p=p)
    assert (out is not elements) == (out_img is not img) == applied


def test_geometry_in_the_dataset(tmp_path, monkeypatch):
    root = write_dataset(tmp_path, {"train": 6})
    calls = []
    for name in ("geometry_fixed_size", "rare_state_augment", "photometric"):
        def recorded(*args, _name=name, _real=getattr(dataset_module, name), **kwargs):
            calls.append(_name)
            return _real(*args, **kwargs)
        monkeypatch.setattr(dataset_module, name, recorded)
    options = {"augment": True, "rare_aug": True}
    UiLensDataset(root, "train", WEBAPP_ROLES, 320, **options)[0]
    assert calls == ["rare_state_augment", "photometric"], "off by default"
    calls.clear()
    data = UiLensDataset(root, "train", WEBAPP_ROLES, 320, **options, geom_aug=True)
    data[0]
    assert calls == ["geometry_fixed_size", "rare_state_augment", "photometric"]

    monkeypatch.setattr(dataset_module, "geometry_fixed_size", partial(geometry_fixed_size, p=1.0))
    sampler = CanvasBucketSampler(data, batch_size=3, num_batches=9)
    loader = torch.utils.data.DataLoader(data, batch_sampler=sampler)
    shapes = {tuple(batch["image"].shape) for batch in loader}
    assert shapes == {(3, 3, 192, 320), (3, 3, 320, 160), (3, 3, 320, 320)}


@pytest.mark.parametrize("training", [True, False])
def test_validate_restores_the_training_mode(tmp_path, monkeypatch, training):
    data = UiLensDataset(write_dataset(tmp_path, {"val": 1}), "val", WEBAPP_ROLES, 128)
    model = PooledPixels().train(training)
    validate(model, data, MANIFEST, torch.device("cpu"), 1)
    assert model.training == training

    def broken(*args):
        assert not model.training
        raise RuntimeError("decode failed")

    monkeypatch.setattr(train_module, "decode", broken)
    with pytest.raises(RuntimeError, match="decode failed"):
        validate(model, data, MANIFEST, torch.device("cpu"), 1)
    assert model.training == training


def test_strict_selection_score():
    metrics = {"control_f1": 0.8, "strict_control_f1": 0.6, "screen_state_f1": 0.5,
               "screen_state_accuracy": 0.9}
    assert selection_score(metrics) == pytest.approx(0.8 + 0.25 * 0.5)
    assert strict_selection_score(metrics) == pytest.approx(0.6 + 0.005 * 0.9)
    assert strict_selection_score({**metrics, "screen_state_accuracy": None}) == 0.6


class ConstantLogits(torch.nn.Module):
    """Answers every image with the same activated outputs."""

    def __init__(self, outputs):
        super().__init__()
        self.logits = {k: torch.from_numpy(v).clamp(1e-6, 1 - 1e-6).logit()
                       for k, v in outputs.items() if k != "wh"}
        self.logits["wh"] = torch.from_numpy(outputs["wh"]).clamp_min(1e-3).expm1().log()

    def forward(self, image):
        return {k: v.expand(len(image), *v.shape[1:]) for k, v in self.logits.items()}


@pytest.mark.parametrize(("frames", "true", "false", "expected"), [
    (10, 0.28, 0.22, 0.25),  # only 0.25 keeps the real controls and drops the false ones
    (10, 0.90, 0.38, 0.40),  # 0.40, 0.45 and 0.50 tie
    (10, 0.90, 0.10, 0.35),  # all tie
    (9, 0.28, 0.22, None),  # too few frames
])
def test_threshold_calibration(tmp_path, frames, true, false, expected):
    boxes = [[x, 40, x + 60, 80] for x in (20, 120, 220)]
    (tmp_path / "images").mkdir()
    Image.new("RGB", (320, 192), "white").save(tmp_path / "images/a.png")
    record = {"split": "val", "image": "images/a.png", "width": 320, "height": 192,
              "elements": [element(box) for box in boxes]}
    (tmp_path / "dataset.jsonl").write_text((json.dumps(record) + "\n") * frames)
    data = UiLensDataset(tmp_path, "val", WEBAPP_ROLES, 320)

    wrong = [element([x, 120, x + 60, 160]) for x in (20, 120)]
    targets = build_targets(
        record["elements"] + wrong, [], compute_dynamic_canvas(320, 192, 320), WEBAPP_ROLES
    )
    targets["hm"][:, :25] *= true
    targets["hm"][:, 25:] *= false
    model = ConstantLogits(as_outputs(targets)).train()
    result = calibrate_threshold(model, ValidationBatches(data, 200), MANIFEST, torch.device("cpu"))
    assert result["threshold"] == expected
    assert (result["frames"], result["elements"]) == (frames, 3 * frames)
    assert model.training
    if expected:
        scores = {s["threshold"]: s["strict_control_f1"] for s in result["scores"]}
        assert list(scores) == [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5]
        assert scores[expected] == max(scores.values()) == 1
    # Frames without enough foreground elements do not count either.
    data.records[0]["elements"][0]["states"] = ["occluded_behind_modal"]
    few = calibrate_threshold(model, ValidationBatches(data, 200), MANIFEST, torch.device("cpu"))
    assert few["threshold"] is None and few["scores"] == []


LEGACY_LEVERS = ("--no-calibrate-threshold", "--giou-weight", "0", "--focal-denom", "pos",
                 "--selection-metric", "legacy")


def test_default_levers_reach_the_lens(tmp_path, monkeypatch):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 10})
    out = tmp_path / "lens"

    def threshold(lens):
        return json.loads((lens / "lens.json").read_text())["defaultThreshold"]

    monkeypatch.setattr(train_module, "THRESHOLD_GRID", (0.25,))
    small_run(root, out, "--steps", 1)
    report = json.loads((out / "metrics.json").read_text())
    assert (report["giou_weight"], report["focal_denom"], report["selection_metric"]) == (
        1.0, "batch", "strict"
    )
    assert report["geom_aug"] is False
    assert threshold(out) == report["calibrated_threshold"] == 0.25
    assert json.loads((out / "parity_fixture.json").read_text())["threshold"] == 0.25
    assert [s["threshold"] for s in report["threshold_calibration"]["scores"]] == [0.25]
    assert report["threshold_calibration"]["elements"] >= 30
    entry = report["history"][-1]
    assert entry["score"] == strict_selection_score(entry["val"])
    assert entry["loss"]["giou"] > 0

    # Later exports of the checkpoint keep the threshold unless they are given another one.
    export_lens(out / "best.pt", tmp_path / "again")
    export_lens(out / "best.pt", tmp_path / "other", default_threshold=0.45)
    assert (threshold(tmp_path / "again"), threshold(tmp_path / "other")) == (0.25, 0.45)


def test_levers_can_be_switched_off(tmp_path, capsys):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 10})
    out = tmp_path / "lens"
    report = small_run(root, out, "--steps", 1, *LEGACY_LEVERS)
    assert (report["giou_weight"], report["focal_denom"], report["selection_metric"]) == (
        0.0, "pos", "legacy"
    )
    assert report["calibrated_threshold"] is report["threshold_calibration"] is None
    assert json.loads((out / "lens.json").read_text())["defaultThreshold"] == 0.35
    assert "threshold not calibrated" not in capsys.readouterr().out
    entry = report["history"][-1]
    assert entry["score"] == selection_score(entry["val"])
    assert "giou" not in entry["loss"]


@pytest.mark.parametrize("val", [0, 2])
def test_calibration_needs_a_real_val_split(tmp_path, capsys, val):
    root = write_dataset(tmp_path / "data", {"train": 12, "val": val})
    report = small_run(root, tmp_path / "lens", "--steps", 1)
    assert report["calibrated_threshold"] is None
    assert json.loads((tmp_path / "lens/lens.json").read_text())["defaultThreshold"] == 0.35
    assert "threshold not calibrated" in capsys.readouterr().out


def test_lever_defaults_and_opt_outs():
    base = ["--dataset", "missing", "--out", "lens", "--device", "cpu"]

    def levers(*options):
        args = build_parser().parse_args([*base, *options])
        check_args(args)
        return (args.giou_weight, args.focal_denom, args.selection_metric,
                args.calibrate_threshold, args.geom_aug)

    assert levers() == (1.0, "batch", "strict", True, False)
    assert levers(*LEGACY_LEVERS, "--geom-aug") == (0.0, "pos", "legacy", False, True)
    for weight in ("-1", "nan", "inf"):
        with pytest.raises(ValueError, match="--giou-weight"):
            levers("--giou-weight", weight)


def test_interrupted_resume_preserves_calibrated_threshold(tmp_path, monkeypatch):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 10})
    out = tmp_path / "lens"
    monkeypatch.setattr(train_module, "THRESHOLD_GRID", (0.25,))
    small_run(root, out, "--steps", 1)
    assert torch.load(out / "best.pt", weights_only=True)["config"]["default_threshold"] == 0.25

    def abort_step(*args, **kwargs):
        raise KeyboardInterrupt("simulated interrupt")

    monkeypatch.setattr(train_module, "optimizer_step", abort_step)
    with pytest.raises(KeyboardInterrupt):
        small_run(root, out, "--steps", 2, "--resume", out / "best.pt")
    assert torch.load(out / "best.pt", weights_only=True)["config"]["default_threshold"] == 0.25

    fresh = tmp_path / "fresh"
    with pytest.raises(KeyboardInterrupt):
        small_run(root, fresh, "--steps", 2, "--resume", out / "best.pt")
    assert torch.load(fresh / "best.pt", weights_only=True)["config"]["default_threshold"] == 0.25


# --- UI-Base pretraining -----------------------------------------------------------------------


def rewrite_records(root, change):
    path = root / "dataset.jsonl"
    records = [json.loads(line) for line in path.read_text().splitlines()]
    for rec in records:
        change(rec)
    path.write_text("".join(json.dumps(rec) + "\n" for rec in records))


def write_sources(root):
    """A webapp with modals, and a smaller canvas app that shares none of its roles."""
    web = write_dataset(root / "web", {"train": 9, "val": 1})
    canvas = write_dataset(root / "canvas", {"train": 2}, seed=1, viewports=[(960, 640)])

    def to_nodes(rec):
        for i, el in enumerate(rec["elements"]):
            el["role"] = CANVAS_NODETRAIL_ROLES[i % 3]

    rewrite_records(canvas, to_nodes)
    return [web, canvas]


def pretrain_args(sources, out, *extra):
    argv = ["--datasets", *sources, "--out", out, "--steps", 4, "--batch-size", 2]
    argv += ["--max-side", 128, "--device", "cpu", "--workers", 0, "--no-pretrained", *extra]
    return pretrain_module.build_parser().parse_args([str(a) for a in argv])


@pytest.fixture(scope="module")
def sources(tmp_path_factory):
    return write_sources(tmp_path_factory.mktemp("sources"))


@pytest.fixture(scope="module")
def ui_base(sources, tmp_path_factory):
    path = tmp_path_factory.mktemp("ui-base") / "ui-base.pt"
    pretrain_ui_base(pretrain_args(sources, path))
    return path


def test_sources_take_even_turns_with_one_canvas_per_batch(sources):
    data = [SourceDataset(root, 640) for root in sources]
    sampler = MultiSourceBatchSampler(data, batch_size=3, num_batches=11, seed=3)
    batches = list(sampler)
    assert len(batches) == len(sampler) == 11
    assert all(len(batch) == 3 for batch in batches)
    assert all(
        len({(s, data[s].canvas_size(i)) for s, i in batch}) == 1 for batch in batches
    )
    turns = [batch[0][0] for batch in batches]
    assert all({*turns[i : i + 2]} == {0, 1} for i in range(0, 10, 2))  # 9 frames against 2
    assert len({tuple(turns[i : i + 2]) for i in range(0, 10, 2)}) == 2  # in a changing order
    assert {i for batch in batches for s, i in batch if s == 0} == set(range(9))
    assert list(sampler) == batches
    assert list(MultiSourceBatchSampler(data, 3, 11, seed=4)) != batches
    with pytest.raises(ValueError, match="sources must not be empty"):
        MultiSourceBatchSampler([], batch_size=3, num_batches=11)


def test_pretraining_targets_merge_roles_and_leave_out_occluded_elements(sources):
    everything = load_records(sources[0], "train", WEBAPP_ROLES)
    data = SourceDataset(sources[0], 640)
    assert data.roles == sorted(data.roles) and len(data.roles) > 1
    assert SourceDataset(sources[1]).roles == ["node_1", "node_2", "node_3"]
    occluded = 0
    for i, rec in enumerate(everything):
        visible = [el for el in rec["elements"] if "occluded_behind_modal" not in el["states"]]
        occluded += len(rec["elements"]) - len(visible)
        spec = compute_dynamic_canvas(rec["width"], rec["height"], 640)
        controls = [{**el, "role": "control"} for el in visible]
        sample, expected = data[i], build_targets(controls, [], spec, ["control"])
        for key in ("hm", "wh", "reg", "mask"):
            np.testing.assert_array_equal(sample[key].numpy(), expected[key])
    assert occluded > 0


def test_pretraining_still_protects_roles_from_geometry(tmp_path, monkeypatch):
    root = write_sources(tmp_path)[0]
    seen = set()

    def record(img, elements, *args):
        seen.update(el["role"] for el in elements)
        return img, elements

    monkeypatch.setattr(dataset_module, "geometry_fixed_size", record)
    data = SourceDataset(root, 128, geom_aug=True)
    assert data[1]["hm"].shape[0] == 1
    assert "modal_close" in seen and "control" not in seen


def test_pretrain_end_to_end(sources, tmp_path, monkeypatch):
    shapes = []

    class RecordingLoss(UiLensLoss):
        def forward(self, out, target):
            assert out["hm"].shape == target["hm"].shape
            shapes.append(out["hm"].shape[1])
            return super().forward(out, target)

    monkeypatch.setattr(pretrain_module, "UiLensLoss", RecordingLoss)
    path = tmp_path / "new/dir/ui-base.pt"
    report = pretrain_ui_base(pretrain_args(sources, path))
    assert shapes == [1] * 4  # one shared heatmap, whatever roles a source has

    ckpt = torch.load(path, map_location="cpu", weights_only=True)
    assert (ckpt["format"], ckpt["format_version"]) == ("uilens-ui-base", 1)
    assert (ckpt["backbone"], ckpt["fpn_channels"], ckpt["max_side"]) == (BACKBONE, 64, 128)
    assert set(ckpt) == {"format", "format_version", "backbone", "fpn_channels", "max_side",
                         "step", "seed", "sources", "model"}
    assert (ckpt["step"], ckpt["seed"]) == (4, 0)
    assert [(s["name"], s["frames"]) for s in ckpt["sources"]] == [("web", 9), ("canvas", 2)]
    assert all(len(s["dataset_sha256"]) == 16 for s in ckpt["sources"])
    shapes = {k: v.shape for k, v in UiLensNet(1, pretrained=False).state_dict().items()}
    prefixes = TRUNK_PREFIXES + GEOMETRY_PREFIXES
    assert {k: v.shape for k, v in ckpt["model"].items()} == {
        k: shape for k, shape in shapes.items() if k.startswith(prefixes)
    }

    summary = path.with_suffix(".json").read_text()
    assert json.loads(summary) == report
    assert str(sources[0].parent) not in summary + repr(ckpt["sources"])
    assert str(tmp_path) not in summary
    assert [s["steps"] for s in report["sources"]] == [2, 2]
    assert report["history"][-1]["step"] == 4
    assert set(report["history"][-1]["loss"]) == {"hm", "wh", "reg", "giou", "total"}
    assert {p.name for p in path.parent.iterdir()} == {"ui-base.pt", "ui-base.json"}


@pytest.mark.parametrize(("option", "message"), [
    (("--steps", "0"), "--steps must be positive"),
    (("--batch-size", "0"), "--batch-size must be positive"),
    (("--lr", "nan"), "--lr must be positive"),
    (("--max-side", "32"), "--max-side must be at least 64"),
    (("--fpn-channels", "0"), "--fpn-channels must be positive"),
    (("--giou-weight", "-1"), "--giou-weight must not be negative"),
    (("--workers", "-1"), "--workers must be a whole number"),
    (("--out", "ui-base"), "--out must be a .pt file"),
])
def test_pretrain_preflight_rejects_options(sources, capsys, option, message):
    argv = ["--datasets", str(sources[0]), "--out", "missing/ui-base.pt", "--device", "cpu"]
    with pytest.raises(SystemExit) as error:
        pretrain_module.main([*argv, *option])
    assert error.value.code == 2
    assert message in capsys.readouterr().err


def test_pretrain_preflight_rejects_unusable_sources(tmp_path, monkeypatch):
    web, canvas = write_sources(tmp_path)
    monkeypatch.setattr(pretrain_module, "UiLensNet", None)  # must fail before building the model
    out = tmp_path / "out/ui-base.pt"

    def rejects(message, *roots, extra=()):
        with pytest.raises(ValueError, match=message):
            pretrain_ui_base(pretrain_args(roots, out, *extra))
        assert not out.parent.exists()

    rejects("has no dataset.jsonl", web, tmp_path / "missing")
    rejects("twice", web, canvas, tmp_path / "canvas/../web")
    (tmp_path / "link").symlink_to(web, target_is_directory=True)
    rejects("twice", web, canvas, tmp_path / "link")
    if (tmp_path / "WEB").exists():  # macOS and Windows ignore case
        rejects("twice", web, canvas, tmp_path / "WEB")
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    rejects("--device cuda is not available", web, extra=("--device", "cuda"))
    (canvas / "images/train_0001.png").unlink()
    rejects("1 unusable image", web, canvas)
    rewrite_records(canvas, lambda rec: rec["elements"][0].update(bbox=[0, 0, 5000, 10]))
    rejects("outside 960x640", web, canvas)
    rewrite_records(canvas, lambda rec: rec.update(elements=[]))
    rejects("no visible elements", web, canvas)
    rewrite_records(canvas, lambda rec: rec.update(split="test"))
    rejects("training split is empty", web, canvas)


def test_pretrain_stops_at_the_first_non_finite_step(sources, tmp_path, monkeypatch):
    class BrokenLoss(UiLensLoss):
        def forward(self, out, target):
            losses = super().forward(out, target)
            return {**losses, "total": losses["total"] * math.nan}

    monkeypatch.setattr(pretrain_module, "UiLensLoss", BrokenLoss)
    with pytest.raises(RuntimeError, match="non-finite loss or gradient at step 1 "):
        pretrain_ui_base(pretrain_args(sources, tmp_path / "ui-base.pt"))
    assert not list(tmp_path.iterdir())


# --- transfer initialization -------------------------------------------------------------------


def assert_only_loaded(before, after, source, prefixes):
    """``after`` has the ``source`` weights under ``prefixes`` and is ``before`` elsewhere."""
    for name, value in after.items():
        assert torch.equal(value, (source if name.startswith(prefixes) else before)[name]), name
    weight = "lateral.0.0.weight"  # random, unlike biases and BatchNorm
    assert not torch.equal(before[weight], source[weight])


@pytest.mark.parametrize(("scope", "prefixes"), [
    ("trunk", TRUNK_PREFIXES), ("geometry", TRUNK_PREFIXES + GEOMETRY_PREFIXES),
])
def test_init_scope_loads_only_its_weights(ui_base, scope, prefixes):
    source = torch.load(ui_base, map_location="cpu", weights_only=True)
    torch.manual_seed(1)
    fresh = UiLensNet(3, pretrained=False)
    before = copy.deepcopy(fresh.state_dict())
    meta = load_init_weights(fresh, ui_base, scope, expected_fpn_channels=64)
    assert_only_loaded(before, fresh.state_dict(), source["model"], prefixes)
    assert not torch.equal(before["wh.1.weight"], source["model"]["wh.1.weight"])
    assert meta == {
        "format": "uilens-ui-base", "scope": scope, "backbone": BACKBONE, "fpn_channels": 64,
        "step": 4, "sources": source["sources"],
        "loaded_tensors": sum(name.startswith(prefixes) for name in before),
    }


def test_init_scope_defaults_to_geometry(net, ui_base):
    assert load_init_weights(copy.deepcopy(net), ui_base)["scope"] == "geometry"
    args = build_parser().parse_args(["--dataset", "data", "--out", "lens"])
    assert (args.init_from, args.init_scope) == (None, None)


def record_starts(monkeypatch):
    """The weights and the optimizer of every run, from just before its first step."""
    starts = []

    def record(net, optimizer, loss, step):
        if step == 1:
            starts.append((copy.deepcopy(net.state_dict()), copy.deepcopy(optimizer.state_dict())))
        optimizer_step(net, optimizer, loss, step)

    monkeypatch.setattr(train_module, "optimizer_step", record)
    return starts


@pytest.mark.parametrize("scope", [None, "trunk"])
def test_train_from_ui_base_works_offline(ui_base, tmp_path, monkeypatch, scope):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 1})
    downloads, create_model = [], model_module.timm.create_model

    def offline(name, pretrained=False, **kwargs):
        downloads.append(pretrained)
        return create_model(name, pretrained=False, **kwargs)

    monkeypatch.setattr(model_module.timm, "create_model", offline)
    starts = record_starts(monkeypatch)
    out = tmp_path / "lens"
    options = ["--init-scope", scope] if scope else []
    small_run(root, out, "--steps", 1, "--pretrained", "--init-from", ui_base, *options)
    assert downloads and not any(downloads)  # for training, and again for the export
    source = torch.load(ui_base, map_location="cpu", weights_only=True)["model"]
    # The first forward pass has already moved the BatchNorm statistics.
    weights = [name for name in source if name.endswith((".weight", ".bias"))]
    start, optimizer = starts[0]
    assert all(torch.equal(start[k], source[k]) for k in weights if k.startswith(TRUNK_PREFIXES))
    assert torch.equal(start["wh.1.weight"], source["wh.1.weight"]) == (scope is None)
    assert not optimizer["state"]  # starts fresh

    metrics = (out / "metrics.json").read_text()
    assert str(ui_base.parent) not in metrics
    report = json.loads(metrics)
    assert report["init_from"]["format"] == "uilens-ui-base"
    assert report["init_from"]["scope"] == (scope or "geometry")


def test_training_without_init_from_is_unchanged(tmp_path, monkeypatch):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 1})
    monkeypatch.setattr(train_module, "load_init_weights", None)  # must not be called
    starts = record_starts(monkeypatch)
    report = small_run(root, tmp_path / "lens", "--steps", 1, "--seed", 5)
    assert report["init_from"] is None
    assert "init_from" not in report["config"]
    for name in ("best.pt", "last.pt"):
        config = torch.load(tmp_path / "lens" / name, weights_only=True)["config"]
        assert "init_from" not in config
    torch.manual_seed(5)
    expected = UiLensNet(len(WEBAPP_ROLES), pretrained=False)
    start, optimizer = starts[0]
    for name, value in expected.named_parameters():
        assert torch.equal(start[name], value), name
    (group,) = optimizer["param_groups"]
    assert len(group["params"]) == len([*expected.parameters()])
    assert (group["lr"], group["weight_decay"]) == (lr_at(0, 1, report["lr"]), 1e-4)


@pytest.mark.parametrize("winner", ["resumed", "new"])
def test_resume_keeps_the_init_from_provenance(ui_base, tmp_path, monkeypatch, winner):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 1})
    first, second = tmp_path / "first", tmp_path / "second"
    init_from = small_run(root, first, "--steps", 1, "--init-from", ui_base)["init_from"]
    assert init_from["sources"]

    def assert_recorded(out):
        report = json.loads((out / "metrics.json").read_text())
        assert report["init_from"] == report["config"]["init_from"] == init_from
        for name in ("best.pt", "last.pt"):
            config = torch.load(out / name, weights_only=True)["config"]
            assert config["init_from"] == init_from, name

    assert_recorded(first)
    scores = iter([0.9, 0.2] if winner == "resumed" else [0.2, 0.9])
    monkeypatch.setattr(train_module, "strict_selection_score", lambda _: next(scores))
    report = small_run(root, second, "--steps", 2, "--resume", first / "last.pt")
    assert report["exported_step"] == (1 if winner == "resumed" else 2)
    assert_recorded(second)


def test_a_lens_checkpoint_starts_one_with_other_roles(tmp_path):
    root = write_dataset(tmp_path / "data", {"train": 2, "val": 1})
    first = small_run(root, tmp_path / "first", "--steps", 1)
    assert first["init_from"] is None
    roles = ["slider", "knob"]

    def rename(rec):
        for i, el in enumerate(rec["elements"]):
            el["role"] = roles[i % 2]

    rewrite_records(root, rename)
    best = tmp_path / "first/best.pt"
    report = small_run(root, tmp_path / "second", "--steps", 1, "--roles", "slider,knob",
                       "--init-from", best)
    assert (report["init_from"]["format"], report["init_from"]["step"]) == ("uilens-train", 1)
    assert json.loads((tmp_path / "second/lens.json").read_text())["roles"] == roles

    torch.manual_seed(1)
    fresh = UiLensNet(2, pretrained=False)
    before = copy.deepcopy(fresh.state_dict())
    load_init_weights(fresh, best)
    source = torch.load(best, map_location="cpu", weights_only=True)["model"]
    assert_only_loaded(before, fresh.state_dict(), source, TRUNK_PREFIXES + GEOMETRY_PREFIXES)


def damage_model(name, change):
    def damage(ckpt):
        ckpt["model"][name] = change(ckpt["model"][name])
    return damage


def as_train_checkpoint(**config):
    def damage(ckpt):
        model = ckpt["model"]
        ckpt.clear()
        ckpt.update(model=model, config={"fpn_channels": 64, **config})
    return damage


def damage_source(**change):
    return lambda ckpt: ckpt["sources"][0].update(change)


BAD_SOURCES = [
    (lambda ckpt: ckpt.pop("sources"), "sources must be a non-empty list"),
    (lambda ckpt: ckpt.update(sources=[]), "sources must be a non-empty list"),
    (lambda ckpt: ckpt.update(sources={"name": "web"}), "sources must be a non-empty list"),
    (lambda ckpt: ckpt.update(sources=["web"]), "must have exactly the keys"),
    (lambda ckpt: ckpt["sources"][1].pop("frames"), "must have exactly the keys"),
    (damage_source(path="/Users/me/web"), "must have exactly the keys"),
    *[
        (damage_source(name=name), "name must be a folder name")
        for name in ("/Users/me/web", "a\\b", "..", ".", "", "a\0b", 3)
    ],
    *[
        (damage_source(frames=frames), "frames must be a positive")
        for frames in (0, True, 2.0, torch.tensor(9))
    ],
    *[
        (damage_source(dataset_sha256=digest), "dataset_sha256 must be 16")
        for digest in ("0" * 15, "A" * 16, "0" * 64, 16, None)
    ],
]


@pytest.mark.parametrize(("damage", "message"), [
    (lambda ckpt: ckpt.update(format="other"), "unknown checkpoint format"),
    (lambda ckpt: ckpt.update(format_version=2), "format_version 2"),
    (lambda ckpt: ckpt.update(format_version=True), "format_version True"),
    (lambda ckpt: ckpt.update(backbone="resnet18"), "backbone 'resnet18'"),
    (lambda ckpt: ckpt.update(fpn_channels=32), "fpn_channels 32, expected 64"),
    (lambda ckpt: ckpt.update(fpn_channels=torch.tensor(64)), "fpn_channels 64, expected 64"),
    (lambda ckpt: ckpt.update(step=torch.tensor(35)), r"step tensor\(35\)"),
    (lambda ckpt: ckpt.update(step=True), "step True"),
    (lambda ckpt: ckpt.update(step=-1), "step -1"),
    (lambda ckpt: ckpt.update(step="35"), "step '35'"),
    *BAD_SOURCES,
    (lambda ckpt: ckpt.pop("fpn_channels"), "does not record its fpn_channels"),
    (lambda ckpt: ckpt.pop("format"), "not a UI-Base or uilens-train checkpoint"),
    (lambda ckpt: ckpt.pop("model"), "not a UI-Base or uilens-train checkpoint"),
    (as_train_checkpoint(fpn_channels=32), "fpn_channels 32, expected 64"),
    (as_train_checkpoint(backbone="resnet18"), "backbone 'resnet18'"),
    (lambda ckpt: ckpt["model"].pop("smooth.0.0.0.weight"), "missing .*smooth.0.0.0.weight"),
    (lambda ckpt: ckpt["model"].update({"lateral.9.x": torch.ones(1)}), "unexpected .*lateral.9.x"),
    (lambda ckpt: ckpt["model"].update({"junk.foo": torch.ones(1)}), "unexpected .*junk.foo"),
    (lambda ckpt: ckpt["model"].update({7: torch.ones(1)}), "weights without a name"),
    (damage_model("lateral.0.0.weight", lambda t: t[:, :1]), "lateral.0.0.weight has shape"),
    (damage_model("lateral.0.0.weight", lambda t: t.tolist()), "is a list, expected a tensor"),
    (
        damage_model(
            "lateral.0.0.weight", lambda t: torch.quantize_per_tensor(t, 0.1, 0, torch.qint8)
        ),
        "is quantized",
    ),
    (damage_model("lateral.0.1.num_batches_tracked", torch.Tensor.to_sparse), "torch.sparse_coo"),
    (damage_model("lateral.0.1.num_batches_tracked", lambda t: t.to("meta")), "has no data"),
    (
        damage_model("lateral.0.0.weight", lambda t: torch.full_like(t.double(), 1e100)),
        "has dtype torch.float64",
    ),
    (
        damage_model("lateral.0.0.weight", lambda t: t.to(torch.complex64) * math.nan),
        "has dtype torch.complex64",
    ),
    (damage_model("lateral.0.0.weight", lambda t: t * math.nan), "non-finite values"),
    (damage_model("lateral.3.1.running_var", lambda t: t + math.inf), "non-finite values"),
])
def test_init_rejects_unfit_checkpoints_before_any_change(net, ui_base, tmp_path, damage, message):
    ckpt = torch.load(ui_base, map_location="cpu", weights_only=True)
    damage(ckpt)
    path = tmp_path / "damaged.pt"
    torch.save(ckpt, path)
    target = copy.deepcopy(net)
    with pytest.raises(ValueError, match=message):
        load_init_weights(target, path, expected_fpn_channels=64)
    for name, value in net.state_dict().items():
        assert torch.equal(value, target.state_dict()[name]), name


def test_init_always_checks_the_network_width(net, ui_base, tmp_path):
    ckpt = torch.load(ui_base, map_location="cpu", weights_only=True)
    path = tmp_path / "damaged.pt"
    torch.save({**ckpt, "fpn_channels": 13}, path)
    for expected in (None, 64):
        with pytest.raises(ValueError, match="has fpn_channels 13, expected 64"):
            load_init_weights(net, path, expected_fpn_channels=expected)
    with pytest.raises(ValueError, match="the network has fpn_channels 64, expected 13"):
        load_init_weights(net, path, expected_fpn_channels=13)


def test_trunk_scope_still_checks_all_names_in_a_ui_base_file(net, ui_base, tmp_path):
    path = tmp_path / "damaged.pt"
    for name, message in (("junk.foo", "unexpected .*junk.foo"), ("wh.1.bias", "missing .*wh.1")):
        ckpt = torch.load(ui_base, map_location="cpu", weights_only=True)
        if ckpt["model"].pop(name, None) is None:
            ckpt["model"][name] = torch.ones(1)
        torch.save(ckpt, path)
        with pytest.raises(ValueError, match=message):
            load_init_weights(net, path, "trunk")


def test_init_rejects_damaged_files_and_unknown_scopes(net, ui_base, tmp_path):
    path = tmp_path / "damaged.pt"
    for content in (b"", b"not a checkpoint", ui_base.read_bytes()[:-1000]):
        path.write_bytes(content)
        with pytest.raises(ValueError, match="not a readable checkpoint"):
            load_init_weights(net, path)
    with pytest.raises(FileNotFoundError):
        load_init_weights(net, tmp_path / "missing.pt")
    with pytest.raises(ValueError, match="unknown init scope: heads"):
        load_init_weights(net, ui_base, "heads")


def test_failed_init_leaves_no_output(ui_base, tmp_path):
    root = write_dataset(tmp_path / "data", {"train": 1, "val": 1})
    with pytest.raises(ValueError, match="fpn_channels 64, expected 32"):
        small_run(root, tmp_path / "lens", "--init-from", ui_base, "--fpn-channels", 32)
    assert not (tmp_path / "lens").exists()


@pytest.mark.parametrize(("options", "message"), [
    (("--init-from", "a.pt", "--resume", "b.pt"), "--init-from and --resume cannot be used"),
    (("--init-scope", "trunk"), "--init-scope requires --init-from"),
    (("--init-scope", "geometry"), "--init-scope requires --init-from"),
    (("--resume", "b.pt", "--init-scope", "trunk"), "--init-scope requires --init-from"),
    (("--init-from", ""), "--init-from needs a checkpoint path"),
    (("--init-from", " ", "--init-scope", "trunk"), "--init-from needs a checkpoint path"),
])
def test_preflight_rejects_misleading_init_options(capsys, options, message):
    argv = ["--dataset", "missing", "--out", "lens", "--device", "cpu", *options]
    with pytest.raises(SystemExit) as error:
        train_module.main(argv)
    assert error.value.code == 2
    assert message in capsys.readouterr().err
