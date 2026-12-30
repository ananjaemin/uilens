from __future__ import annotations

import copy
import json
import random
from functools import partial

import numpy as np
import onnx
import pytest
import torch
from PIL import Image
from synth import draw_frame, write_dataset

from uilens_trainer import dataset as dataset_module
from uilens_trainer import train as train_module
from uilens_trainer.augment import add_button_spinner, add_modal, add_toast, rare_state_augment
from uilens_trainer.dataset import CanvasBucketSampler, UiLensDataset, build_targets, load_records
from uilens_trainer.decode import decode
from uilens_trainer.eval import evaluate_lens
from uilens_trainer.export_onnx import PARITY_SHAPES, check_parity, export_lens, export_onnx
from uilens_trainer.export_onnx import make_session, run_session
from uilens_trainer.losses import UiLensLoss
from uilens_trainer.metrics import MetricAccumulator
from uilens_trainer.model import OUTPUT_NAMES, UiLensNet, count_parameters
from uilens_trainer.preprocess import (
    CanvasSpec,
    compute_dynamic_canvas,
    preprocess_pil,
    unmap_box,
)
from uilens_trainer.presets import ELEM_STATES, SCREEN_STATES, WEBAPP_ROLES, build_manifest
from uilens_trainer.quantize import quantize_onnx_model
from uilens_trainer.train import build_parser, lr_at, train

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
    assert json.loads((out / "lens.json").read_text()) == build_manifest(
        "mixed-int8", WEBAPP_ROLES, max_side=256
    )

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
    assert set(p.name for p in out.iterdir()) == {"model.onnx", "lens.json", "parity_fixture.json"}

    fp32 = source / "model.onnx"
    export_onnx(net, fp32)
    accurate = quantize_onnx_model(fp32, out / "accurate.onnx", root, level="accurate",
                                  calib_samples=2, max_side=128)
    sensitive = accurate["sensitive_backbone_convs"]
    assert len(set(sensitive)) == 5 and all(n.startswith("/net/backbone/") for n in sensitive)
    assert set(accurate["excluded_nodes"]) == set(excluded) | set(sensitive)
    assert accurate["onnx_size_mb"] < accurate["fp32_size_mb"]
    assert set(p.name for p in source.iterdir()) == {"best.pt", "model.onnx"}
    assert set(p.name for p in out.iterdir()) == {
        "model.onnx", "lens.json", "parity_fixture.json", "accurate.onnx",
    }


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

    first = run("--steps", 2)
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

    # Same-dir resume preserves a better existing best.pt when resumed steps score lower.
    previous_best = resume.read_bytes()
    scores = iter([0.95, 0.50])
    monkeypatch.setattr(train_module, "selection_score", lambda _: next(scores))
    preserved = run("--steps", start + 5, "--resume", out / "last.pt", *sub_lens)
    assert preserved["best_score"] == pytest.approx(0.95)
    assert preserved["exported_checkpoint"] == "best.pt"
    assert resume.read_bytes() == previous_best
    assert preserved["adapt_schedule"] == "global" and preserved["reset_optimizer"] is False
    assert local_lrs[4:] == [(start + 4, start + 5, lr_at(start + 4, start + 5, preserved["lr"]))]
    last_optimizer = torch.load(out / "last.pt", map_location="cpu", weights_only=True)["optimizer"]
    assert {state["step"].item() for state in last_optimizer["state"].values()} == {5}
