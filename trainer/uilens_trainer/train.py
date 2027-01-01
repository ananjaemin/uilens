"""Train a lens, keep the best checkpoint, export it to ONNX."""

from __future__ import annotations

import argparse
import json
import math
import os
import tempfile
import time
from collections import defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import numpy as np
import torch
from torch.utils.data import DataLoader
from tqdm import tqdm

from .dataset import CanvasBucketSampler, UiLensDataset, check_images, load_image
from .decode import decode
from .export_onnx import export_lens, parse_sub_lens
from .losses import FOCAL_DENOMS, UiLensLoss
from .metrics import MetricAccumulator
from .model import UiLensNet, activate, count_parameters
from .preprocess import CanvasSpec, preprocess_pil
from .presets import ELEM_STATES, PRESETS, SCREEN_STATES, build_manifest

# A checkpoint can only be resumed or compared when these config entries match.
ARCHITECTURE_KEYS = ("roles", "elem_states", "screen_states", "fpn_channels", "max_side")
VAL_BATCH_SIZE = 8
VAL_CACHE_BYTES = 128 * 2**20
THRESHOLD_GRID = (0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50)
# With fewer labels, the best threshold on the grid is mostly noise.
CALIBRATION_MIN_FRAMES = 10
CALIBRATION_MIN_ELEMENTS = 30


def pick_device(name: str) -> torch.device:
    if name != "auto":
        return torch.device(name)
    if torch.cuda.is_available():
        return torch.device("cuda")
    return torch.device("mps" if torch.backends.mps.is_available() else "cpu")


def check_args(args: argparse.Namespace) -> None:
    """Reject settings that would only fail, or be silently replaced, once training is running."""
    positive = ("steps", "batch_size", "lr", "eval_every", "eval_limit", "max_side", "fpn_channels")
    for key in positive:
        value = getattr(args, key)
        if key == "eval_every" and value is None:
            continue  # derived from --steps
        if not (math.isfinite(value) and value > 0):
            raise ValueError(f"--{key.replace('_', '-')} must be positive, got {value}")
    for key in ("workers", "fpn_channels"):
        value = getattr(args, key)
        if not isinstance(value, int) or value < 0:
            raise ValueError(f"--{key.replace('_', '-')} must be a whole number, got {value}")
    if not (math.isfinite(args.giou_weight) and args.giou_weight >= 0):
        raise ValueError(f"--giou-weight must not be negative, got {args.giou_weight}")
    # At 32, the stride-32 features are 1x1, and BatchNorm cannot train on one value per channel.
    if args.max_side < 64:
        raise ValueError(f"--max-side must be at least 64, got {args.max_side}")
    available = {"cuda": torch.cuda.is_available, "mps": torch.backends.mps.is_available}
    if args.device in available and not available[args.device]():
        raise ValueError(
            f"--device {args.device} is not available on this machine, use --device auto or cpu"
        )


def lr_at(step: int, total: int, base: float) -> float:
    """Linear warmup over 5% of the run (at most 100 steps), then cosine to 2% of the base rate."""
    warmup = max(1, min(100, total // 20))
    if step < warmup:
        return base * (step + 1) / warmup
    t = (step - warmup) / max(1, total - warmup)
    return base * (0.02 + 0.98 * 0.5 * (1 + math.cos(math.pi * min(t, 1.0))))


class ValidationBatches:
    """The validation subset as preprocessed batches that each share one canvas size.

    Batches are kept for later rounds until ``cache_bytes`` is used up. The rest are read again
    from disk every round, so memory stays bounded for any split.
    """

    def __init__(
        self, dataset: UiLensDataset, limit: int, cache_bytes: int = VAL_CACHE_BYTES
    ) -> None:
        self.dataset = dataset
        self.cache_bytes = cache_bytes
        self.cached_bytes = 0
        self._cache: dict[int, tuple[np.ndarray, list[CanvasSpec]]] = {}
        count = min(len(dataset), limit)
        buckets: dict[tuple[int, int], list[dict[str, Any]]] = defaultdict(list)
        for n in range(count):  # evenly spaced from the first to the last frame
            i = n * (len(dataset) - 1) // max(1, count - 1)
            buckets[dataset.canvas_size(i)].append(dataset.records[i])
        self.records = [
            bucket[i : i + VAL_BATCH_SIZE]
            for bucket in buckets.values()
            for i in range(0, len(bucket), VAL_BATCH_SIZE)
        ]

    def __iter__(self) -> Iterator[tuple[np.ndarray, list[CanvasSpec], list[dict[str, Any]]]]:
        for i, records in enumerate(self.records):
            if i in self._cache:
                images, specs = self._cache[i]
            else:
                root, max_side = self.dataset.root, self.dataset.max_side
                frames = [preprocess_pil(load_image(root, rec), max_side) for rec in records]
                images = np.concatenate([tensor for tensor, _ in frames])
                specs = [spec for _, spec in frames]
                if self.cached_bytes + images.nbytes <= self.cache_bytes:
                    self._cache[i] = images, specs
                    self.cached_bytes += images.nbytes
            yield images, specs, records


@contextmanager
def eval_mode(net: torch.nn.Module) -> Iterator[None]:
    """Evaluation mode inside the block, then whichever mode ``net`` was in before."""
    training = net.training
    net.eval()
    try:
        yield
    finally:
        net.train(training)


@torch.no_grad()
def predictions(
    net: UiLensNet, batches: ValidationBatches, device: torch.device
) -> Iterator[tuple[dict[str, np.ndarray], CanvasSpec, dict[str, Any]]]:
    """Activated batch-of-one outputs of every frame."""
    for images, specs, records in batches:
        out = activate(net(torch.from_numpy(images).to(device)))
        arrays = {k: v.cpu().numpy() for k, v in out.items()}
        for i, (spec, rec) in enumerate(zip(specs, records, strict=True)):
            yield {k: v[i : i + 1] for k, v in arrays.items()}, spec, rec


def validate(
    net: UiLensNet,
    dataset: UiLensDataset,
    manifest: dict[str, Any],
    device: torch.device,
    limit: int,
    batches: ValidationBatches | None = None,
) -> dict[str, Any]:
    """Score ``net``. Pass the same ``batches`` to every round to reuse decoded frames."""
    if batches is None:
        batches = ValidationBatches(dataset, limit, cache_bytes=0)
    acc = MetricAccumulator(manifest)
    with eval_mode(net):
        for outputs, spec, rec in predictions(net, batches, device):
            acc.add(decode(outputs, spec, manifest), rec)
    return acc.summary()


def calibrate_threshold(
    net: UiLensNet, batches: ValidationBatches, manifest: dict[str, Any], device: torch.device
) -> dict[str, Any]:
    """Pick the score threshold with the best strict F1. ``threshold`` is None on too few labels.

    Ties go to the threshold closest to the manifest's default, then to the higher one.
    """
    records = [rec for batch in batches.records for rec in batch]
    elements = sum(
        "occluded_behind_modal" not in el["states"] for rec in records for el in rec["elements"]
    )
    result = {"threshold": None, "frames": len(records), "elements": elements, "scores": []}
    if len(records) < CALIBRATION_MIN_FRAMES or elements < CALIBRATION_MIN_ELEMENTS:
        return result
    accs = {threshold: MetricAccumulator(manifest) for threshold in THRESHOLD_GRID}
    with eval_mode(net):
        for outputs, spec, rec in predictions(net, batches, device):
            for threshold, acc in accs.items():
                acc.add(decode(outputs, spec, manifest, threshold), rec)
    scores = {threshold: acc.summary()["strict_control_f1"] for threshold, acc in accs.items()}
    default = manifest["defaultThreshold"]
    result["threshold"] = max(scores, key=lambda t: (scores[t], -round(abs(t - default), 6), t))
    result["scores"] = [{"threshold": t, "strict_control_f1": f1} for t, f1 in scores.items()]
    return result


def write_checkpoint(path: Path, checkpoint: dict[str, Any]) -> None:
    with tempfile.TemporaryDirectory(prefix=".uilens-checkpoint-", dir=path.parent) as tmp:
        staged = Path(tmp) / path.name
        torch.save(checkpoint, staged)
        staged.replace(path)


def selection_score(metrics: dict[str, Any]) -> float:
    """Controls dominate. Screen states break near ties."""
    return metrics["control_f1"] + 0.25 * (metrics["screen_state_f1"] or 0.0)


def strict_selection_score(metrics: dict[str, Any]) -> float:
    """Strict F1 (box and role), plus ``0.005 * screen_state_accuracy`` to break near ties."""
    return metrics["strict_control_f1"] + 0.005 * (metrics["screen_state_accuracy"] or 0.0)


def optimizer_step(
    net: torch.nn.Module, optimizer: torch.optim.Optimizer, loss: torch.Tensor, step: int
) -> None:
    """Backpropagate ``loss`` and update ``net``, or raise before a non-finite value reaches it."""
    optimizer.zero_grad(set_to_none=True)
    loss.backward()
    norm = torch.nn.utils.clip_grad_norm_(net.parameters(), 10.0)
    # Both in one check, because reading a value back from the GPU makes the CPU wait for it.
    if not torch.isfinite(loss.detach() + norm):
        raise RuntimeError(
            f"non-finite loss or gradient at step {step} (loss {loss.item()}, gradient norm "
            f"{norm.item()}). The weights were not updated. Try a lower --lr"
        )
    optimizer.step()


def train(args: argparse.Namespace) -> dict[str, Any]:
    check_args(args)
    out = Path(args.out)
    torch.manual_seed(args.seed)
    device = pick_device(args.device)
    preset = PRESETS[args.preset]
    custom_roles = args.roles
    adapt_schedule = args.adapt_schedule
    reset_optimizer = args.reset_optimizer
    score_metrics = (
        selection_score if args.selection_metric == "legacy" else strict_selection_score
    )
    roles = preset["roles"] if custom_roles is None else custom_roles
    rare_aug = args.rare_aug
    if rare_aug is None:
        rare_aug = (
            preset["rare_aug"] if custom_roles is None
            else {"button", "modal_close", "toast", "spinner"}.issubset(roles)
        )
    config = {
        "name": args.name or f"uilens-{args.preset}",
        "preset": args.preset,
        "roles": roles,
        "elem_states": ELEM_STATES,
        "screen_states": SCREEN_STATES,
        "fpn_channels": args.fpn_channels,
        "max_side": args.max_side,
        "sub_lenses": args.sub_lens or [],
    }
    ckpt = None
    if args.resume:
        ckpt = torch.load(args.resume, map_location="cpu", weights_only=True)
        for key in ARCHITECTURE_KEYS:
            if ckpt["config"][key] != config[key]:
                raise ValueError(f"--resume checkpoint has a different {key}")
        if ckpt["step"] >= args.steps:
            raise ValueError(f"checkpoint is at step {ckpt['step']}, --steps must be larger")
        # Metadata that is not given on the command line carries over from the resumed run.
        if args.name is None:
            config["name"] = ckpt["config"]["name"]
        if args.sub_lens is None:
            config["sub_lenses"] = ckpt["config"].get("sub_lenses") or []
    manifest = build_manifest(config["name"], roles, max_side=args.max_side)

    train_set = UiLensDataset(
        args.dataset, "train", roles, args.max_side,
        augment=True, rare_aug=rare_aug, geom_aug=args.geom_aug,
    )
    val_set = UiLensDataset(args.dataset, "val", roles, args.max_side)
    val_split = "val"
    if not len(val_set):
        print("warning: no val split, selecting the checkpoint on training frames")
        val_set, val_split = UiLensDataset(args.dataset, "train", roles, args.max_side), "train"
    if not len(train_set):
        raise ValueError("the training split is empty")
    check_images(train_set.root, train_set.records)
    if val_split == "val":
        check_images(val_set.root, val_set.records)
    out.mkdir(parents=True, exist_ok=True)

    val_batches = ValidationBatches(val_set, args.eval_limit)

    net = UiLensNet(
        len(roles), fpn_channels=args.fpn_channels, pretrained=args.pretrained and not args.resume
    )
    start, best = 0, -1.0
    best_written = False
    history: list[dict[str, Any]] = []
    baseline = None
    best_path = out / "best.pt"
    if ckpt:
        start, history = ckpt["step"], list(ckpt["history"])

        def score_checkpoint(model: dict[str, torch.Tensor]) -> float:
            net.load_state_dict(model)
            net.to(device)
            metrics = validate(net, val_set, manifest, device, args.eval_limit, val_batches)
            score = score_metrics(metrics)
            return score if math.isfinite(score) else -1.0

        # Stored scores may come from other data, so every candidate is scored again on this split.
        if best_path.is_file() and not best_path.samefile(args.resume):
            prior = torch.load(best_path, map_location="cpu", weights_only=True)
            if all(prior["config"][k] == config[k] for k in ARCHITECTURE_KEYS):
                best = score_checkpoint(prior["model"])
                best_written = best >= 0
        baseline = {"step": start, "score": score_checkpoint(ckpt["model"])}
        if baseline["score"] > best:
            best = baseline["score"]
            if not (best_path.is_file() and best_path.samefile(args.resume)):
                write_checkpoint(
                    best_path,
                    {**ckpt, "best_score": best, "config": {**ckpt["config"], **config}},
                )
            best_written = True
    net.to(device).train()
    criterion = UiLensLoss(giou_weight=args.giou_weight, focal_denom=args.focal_denom).to(device)
    optimizer = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=1e-4)
    if ckpt and not reset_optimizer:
        optimizer.load_state_dict(ckpt["optimizer"])

    sampler = CanvasBucketSampler(train_set, args.batch_size, args.steps - start, args.seed + start)
    workers = 0 if os.name == "nt" else args.workers
    loader = DataLoader(
        train_set,
        batch_sampler=sampler,
        num_workers=workers,
        # macOS "spawn" workers take 5 s each to join when the loader closes; Windows lacks forkserver.
        multiprocessing_context="forkserver" if workers and os.name != "nt" else None,
    )
    print(
        f"device={device} params={count_parameters(net):,} train={len(train_set)} "
        f"{val_split}={len(val_set)} canvases={[*sampler.buckets]} rare_aug={rare_aug}"
    )

    def save(name: str, step: int) -> None:
        write_checkpoint(
            out / name,
            {
                "model": net.state_dict(),
                "optimizer": optimizer.state_dict(),
                "step": step,
                "best_score": best,
                "history": history,
                "config": config,
            },
        )

    eval_every = args.eval_every or max(1, args.steps // 6)
    began = time.perf_counter()
    running: dict[str, torch.Tensor] = {}
    since = 0
    schedule_start = start if adapt_schedule == "local" else 0
    for step, batch in enumerate(tqdm(loader, desc="train", mininterval=2), start + 1):
        for group in optimizer.param_groups:
            group["lr"] = lr_at(step - schedule_start - 1, args.steps - schedule_start, args.lr)
        batch = {k: v.to(device) for k, v in batch.items()}
        losses = criterion(net(batch["image"]), batch)
        optimizer_step(net, optimizer, losses["total"], step)
        for k, v in losses.items():
            running[k] = running.get(k, 0) + v.detach()
        since += 1

        if step % eval_every == 0 or step == args.steps:
            means = {k: float(v) / since for k, v in running.items()}
            running, since = {}, 0
            metrics = validate(
                net, val_set, manifest, device, args.eval_limit, val_batches
            )
            score = score_metrics(metrics)
            history.append({"step": step, "loss": means, val_split: metrics, "score": score})
            tqdm.write(
                f"step {step}: loss={means['total']:.3f} f1={metrics['control_f1']:.3f} "
                f"role_acc={metrics['role_accuracy']} screen_f1={metrics['screen_state_f1']}"
            )
            if score >= best:
                best = score
                save("best.pt", step)
                best_written = True
            save("last.pt", step)

    seconds = time.perf_counter() - began
    best_ckpt = best_path if best_written else out / "last.pt"
    selected = torch.load(best_ckpt, map_location="cpu", weights_only=True)
    calibration = None
    if args.calibrate_threshold and val_split == "val":
        net.load_state_dict(selected["model"])
        calibration = calibrate_threshold(net, val_batches, manifest, device)
    threshold = calibration["threshold"] if calibration else None
    if args.calibrate_threshold and threshold is None:
        print(
            f"warning: threshold not calibrated, it needs a val split with at least "
            f"{CALIBRATION_MIN_FRAMES} scored frames and {CALIBRATION_MIN_ELEMENTS} elements. "
            f"Keeping {manifest['defaultThreshold']}"
        )
    metadata = {
        "name": config["name"], "sub_lenses": config["sub_lenses"], "default_threshold": threshold
    }
    if any(selected["config"].get(k) != v for k, v in metadata.items()):
        # Later exports read their metadata from the checkpoint, so bring it up to date. It may be
        # an older best.pt that won, and a calibrated threshold is only known now.
        write_checkpoint(best_ckpt, {**selected, "config": {**selected["config"], **metadata}})
    parity_image = val_set.root / val_set.records[0]["image"]
    export = export_lens(
        best_ckpt, out, config["name"], config["sub_lenses"], parity_image=parity_image,
        default_threshold=threshold,
    )
    report = {
        "config": config,
        "device": str(device),
        "steps": args.steps,
        "batch_size": args.batch_size,
        "lr": args.lr,
        "adapt_schedule": adapt_schedule,
        "reset_optimizer": reset_optimizer,
        "rare_aug": rare_aug,
        "geom_aug": args.geom_aug,
        "giou_weight": args.giou_weight,
        "focal_denom": args.focal_denom,
        "selection_metric": args.selection_metric,
        "calibrated_threshold": threshold,
        "threshold_calibration": calibration,
        "selection_split": val_split,
        "best_score": best,
        "resume_baseline": baseline,
        "exported_checkpoint": best_ckpt.name,
        "exported_step": selected["step"],
        "train_seconds": seconds,
        "export": export,
        "history": history,
    }
    (out / "metrics.json").write_text(json.dumps(report, indent=2) + "\n")
    return report


def parse_roles(value: str) -> list[str]:
    roles = [role.strip() for role in value.split(",")]
    if not all(roles):
        raise argparse.ArgumentTypeError("expected a comma-separated list of non-empty roles")
    if len(set(roles)) != len(roles):
        raise argparse.ArgumentTypeError("roles must be unique")
    return roles


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Train a uilens lens and export it to ONNX.")
    p.add_argument("--dataset", required=True, help="directory containing dataset.jsonl")
    p.add_argument("--out", required=True, help="output lens directory")
    p.add_argument("--preset", choices=[*PRESETS], default="webapp")
    p.add_argument("--roles", type=parse_roles, help="comma-separated roles overriding the preset")
    p.add_argument("--name", help="lens name (default: the resumed one, or uilens-<preset>)")
    p.add_argument("--steps", type=int, default=1200, help="total steps, including resumed ones")
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--lr", type=float, default=3e-4)
    p.add_argument("--max-side", type=int, default=640)
    p.add_argument("--fpn-channels", type=int, default=64)
    p.add_argument("--resume", help="checkpoint to continue from, usually last.pt")
    p.add_argument(
        "--adapt-schedule", choices=["global", "local"], default="global",
        help="learning rate schedule over all steps or just the resumed run (default: global)",
    )
    p.add_argument(
        "--reset-optimizer", action="store_true", help="start fresh AdamW moments when resuming"
    )
    p.add_argument(
        "--rare-aug",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="synthetic modal, toast and spinner states (custom roles default on if all are supported)",
    )
    p.add_argument(
        "--geom-aug",
        action=argparse.BooleanOptionalAction,
        default=False,
        help="zoom and shift training frames inside their original size",
    )
    p.add_argument(
        "--giou-weight", type=float, default=1.0,
        help="weight of the GIoU box loss (default: 1.0, 0: off)",
    )
    p.add_argument(
        "--focal-denom", choices=FOCAL_DENOMS, default="batch",
        help="heatmap loss divisor: object centers, or at least the batch size (default: batch)",
    )
    p.add_argument(
        "--selection-metric", choices=["legacy", "strict"], default="strict",
        help="what picks the best checkpoint; strict also needs the right role (default: strict)",
    )
    p.add_argument(
        "--calibrate-threshold",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="export the defaultThreshold with the best strict F1 on the val split (default: on)",
    )
    p.add_argument("--pretrained", action=argparse.BooleanOptionalAction, default=True)
    p.add_argument("--sub-lens", type=parse_sub_lens, action="append", metavar="STATE=DIR")
    p.add_argument("--device", choices=["auto", "mps", "cuda", "cpu"], default="auto")
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--eval-every", type=int, help="steps between validations (default: steps/6)")
    p.add_argument("--eval-limit", type=int, default=200, help="max frames per validation")
    p.add_argument("--seed", type=int, default=0)
    return p


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        check_args(args)
    except ValueError as error:
        parser.error(str(error))
    report = train(args)
    print(json.dumps({"best_score": report["best_score"], **report["export"]}, indent=2))


if __name__ == "__main__":
    main()
