"""Pretrain the shared trunk on many apps (``UI-Base``) and start lenses from its weights."""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import torch
from torch.utils.data import Dataset, Sampler
from tqdm import tqdm

from .dataset import CanvasBucketSampler, UiLensDataset, check_images, iter_split_records
from .loop import check_run_args, lr_at, make_loader, optimizer_step, pick_device, write_checkpoint
from .losses import FOCAL_DENOMS, UiLensLoss
from .model import BACKBONE, UiLensNet, count_parameters

TRUNK_PREFIXES = ("backbone.", "lateral.", "smooth.")
GEOMETRY_PREFIXES = ("wh.", "reg.")
INIT_SCOPES = ("geometry", "trunk")
UI_BASE_FORMAT = "uilens-ui-base"
UI_BASE_VERSION = 1
SOURCE_KEYS = {"name", "frames", "dataset_sha256"}
TARGET_KEYS = ("image", "hm", "wh", "reg", "mask")


def _scope_prefixes(scope: str) -> tuple[str, ...]:
    return TRUNK_PREFIXES + GEOMETRY_PREFIXES if scope == "geometry" else TRUNK_PREFIXES


def _is_count(value: Any, minimum: int) -> bool:
    """A plain ``int``. Checkpoints can also hold booleans and tensors that compare like one."""
    return type(value) is int and value >= minimum


def check_sources(sources: Any) -> list[dict[str, Any]]:
    """Copy ``sources`` metadata, or raise unless it has only names, counts and digests."""
    if not isinstance(sources, list) or not sources:
        raise ValueError("sources must be a non-empty list")
    checked = []
    for i, source in enumerate(sources):
        if not isinstance(source, dict) or source.keys() != SOURCE_KEYS:
            raise ValueError(f"sources[{i}] must have exactly the keys {sorted(SOURCE_KEYS)}")
        name, frames, digest = source["name"], source["frames"], source["dataset_sha256"]
        if (
            not isinstance(name, str) or name in ("", ".", "..")
            or any(char in name for char in "/\\\0")
        ):
            raise ValueError(f"sources[{i}] name must be a folder name without a path")
        if not _is_count(frames, 1):
            raise ValueError(f"sources[{i}] frames must be a positive whole number")
        if (
            not isinstance(digest, str) or len(digest) != 16
            or not set(digest) <= set("0123456789abcdef")
        ):
            raise ValueError(f"sources[{i}] dataset_sha256 must be 16 lowercase hex digits")
        checked.append({"name": name, "frames": frames, "dataset_sha256": digest})
    return checked


def _tensor_problem(value: Any, expected: torch.Tensor) -> str | None:
    """Why ``value`` cannot be copied into ``expected`` exactly, or None if it can."""
    if not isinstance(value, torch.Tensor):
        return f"is a {type(value).__name__}, expected a tensor"
    if value.is_quantized or value.layout != expected.layout:
        return f"is quantized or has layout {value.layout}, expected a plain {expected.layout}"
    if value.is_meta:
        return "has no data"
    if value.dtype != expected.dtype:
        return f"has dtype {value.dtype}, expected {expected.dtype}"
    if value.shape != expected.shape:
        return f"has shape {list(value.shape)}, expected {list(expected.shape)}"
    if value.is_floating_point() and not torch.isfinite(value).all():
        return "has non-finite values"
    return None


def load_init_weights(
    net: UiLensNet,
    path: str | Path,
    scope: str = "geometry",
    expected_fpn_channels: int | None = None,
) -> dict[str, Any]:
    """Copy the trunk of a checkpoint, and unless ``scope="trunk"`` its box heads, into ``net``.

    Takes ``UI-Base`` and ``uilens-train`` checkpoints. Everything is checked before ``net``
    changes, and all other heads keep their weights. Returns metadata without local paths.
    """
    if scope not in INIT_SCOPES:
        raise ValueError(f"unknown init scope: {scope}")
    try:
        ckpt = torch.load(path, map_location="cpu", weights_only=True)
    except OSError:
        raise
    except Exception as error:  # damaged files raise many types, UnpicklingError included
        raise ValueError(f"{path} is not a readable checkpoint: {error}") from error
    if not isinstance(ckpt, dict) or not isinstance(ckpt.get("model"), dict):
        raise ValueError(f"{path} is not a UI-Base or uilens-train checkpoint")
    if "format" in ckpt:
        if ckpt["format"] != UI_BASE_FORMAT:
            raise ValueError(f"{path} has an unknown checkpoint format: {ckpt['format']!r}")
        version = ckpt.get("format_version")
        if type(version) is not int or version != UI_BASE_VERSION:
            raise ValueError(f"{path} has format_version {version}, expected {UI_BASE_VERSION}")
        source_format, config = UI_BASE_FORMAT, ckpt
        backbone = ckpt.get("backbone")
    else:
        source_format, config = "uilens-train", ckpt.get("config")
        if not isinstance(config, dict):
            raise ValueError(f"{path} is not a UI-Base or uilens-train checkpoint")
        backbone = config.get("backbone", BACKBONE)
    if backbone != BACKBONE:
        raise ValueError(f"{path} has backbone {backbone!r}, expected {BACKBONE!r}")
    fpn_channels = config.get("fpn_channels")
    if fpn_channels is None:
        raise ValueError(f"{path} does not record its fpn_channels")
    net_fpn_channels = int(net.lateral[0][0].out_channels)
    if expected_fpn_channels is not None and expected_fpn_channels != net_fpn_channels:
        raise ValueError(
            f"the network has fpn_channels {net_fpn_channels}, expected {expected_fpn_channels}"
        )
    if not _is_count(fpn_channels, 1) or fpn_channels != net_fpn_channels:
        raise ValueError(f"{path} has fpn_channels {fpn_channels}, expected {net_fpn_channels}")
    step = ckpt.get("step")
    if step is not None and not _is_count(step, 0):
        raise ValueError(f"{path} has step {step!r}, expected a whole number")
    sources = ckpt.get("sources")
    if sources is not None or source_format == UI_BASE_FORMAT:
        try:
            sources = check_sources(sources)
        except ValueError as error:
            raise ValueError(f"{path}: {error}") from None

    model, state = ckpt["model"], net.state_dict()
    if not all(isinstance(name, str) for name in model):
        raise ValueError(f"{path} has weights without a name")
    prefixes = _scope_prefixes(scope)
    if source_format == UI_BASE_FORMAT:  # holds exactly these weights, whatever the scope
        stored, required = model.keys(), _scope_prefixes("geometry")
    else:  # also has heads that are never loaded
        stored, required = {name for name in model if name.startswith(prefixes)}, prefixes
    fitting = {name for name in state if name.startswith(required)}
    if stored != fitting:
        raise ValueError(
            f"{path} does not fit the network: missing {sorted(fitting - stored)[:5]}, "
            f"unexpected {sorted(stored - fitting)[:5]}"
        )
    selected = {name: value for name, value in model.items() if name.startswith(prefixes)}
    for name, value in selected.items():
        if problem := _tensor_problem(value, state[name]):
            raise ValueError(f"{path}: {name} {problem}")
    net.load_state_dict(selected, strict=False)
    return {
        "format": source_format,
        "scope": scope,
        "backbone": BACKBONE,
        "fpn_channels": fpn_channels,
        "step": step,
        "loaded_tensors": len(selected),
        "sources": sources,
    }


class SourceDataset(UiLensDataset):
    """The augmented training split of one app, with every control merged into one heatmap.

    Elements behind a modal are dropped, as pretraining has no head that marks them as occluded.
    Synthetic overlays stay off, as most sources never show any.
    """

    def __init__(self, root: str | Path, max_side: int = 640, geom_aug: bool = False) -> None:
        roles = {
            el["role"] for _, rec in iter_split_records(root, "train") for el in rec["elements"]
        }
        super().__init__(root, "train", sorted(roles), max_side, augment=True, geom_aug=geom_aug)
        if not self.records:
            raise ValueError(f"{root}: the training split is empty")
        for rec in self.records:
            rec["elements"] = [
                el for el in rec["elements"] if "occluded_behind_modal" not in el["states"]
            ]
        self.roles = sorted({el["role"] for rec in self.records for el in rec["elements"]})
        if not self.roles:
            raise ValueError(f"{root}: the training split has no visible elements")

    def __getitem__(self, index: int) -> dict[str, torch.Tensor]:
        sample = super().__getitem__(index)
        # The same target as with one shared role, because centers are merged by maximum. The
        # augmentation still sees the real roles, some of which it protects.
        sample["hm"] = sample["hm"].amax(dim=0, keepdim=True)
        return sample


class CombinedPretrainDataset(Dataset):
    """All sources behind ``(source_idx, local_idx)`` indices."""

    def __init__(self, sources: list[SourceDataset]) -> None:
        self.sources = sources

    def __len__(self) -> int:
        return sum(len(source) for source in self.sources)

    def __getitem__(self, index: tuple[int, int]) -> dict[str, Any]:
        source_idx, local_idx = index
        sample = self.sources[source_idx][local_idx]
        return {"source_idx": source_idx, **{k: sample[k] for k in TARGET_KEYS}}


class MultiSourceBatchSampler(Sampler[list[tuple[int, int]]]):
    """Yields ``num_batches`` batches that each have one source and one canvas size.

    Every round visits each source once in a new order, so a large app gets no more steps than a
    small one.
    """

    def __init__(
        self, sources: list[SourceDataset], batch_size: int, num_batches: int, seed: int = 0
    ) -> None:
        if not sources:
            raise ValueError("sources must not be empty")
        self.num_batches = num_batches
        self.seed = seed
        self.samplers = [
            CanvasBucketSampler(source, batch_size, num_batches, seed + i)
            for i, source in enumerate(sources)
        ]

    def __len__(self) -> int:
        return self.num_batches

    def __iter__(self) -> Iterator[list[tuple[int, int]]]:
        rng = random.Random(self.seed)
        batches = [iter(sampler) for sampler in self.samplers]
        remaining = self.num_batches
        while remaining > 0:
            for source_idx in rng.sample(range(len(batches)), len(batches))[:remaining]:
                yield [(source_idx, i) for i in next(batches[source_idx])]
                remaining -= 1


def check_pretrain_args(args: argparse.Namespace) -> None:
    """Reject settings that would only fail once pretraining is running."""
    check_run_args(args, ("steps", "batch_size", "lr"))
    if not args.datasets:
        raise ValueError("--datasets needs at least one directory")
    seen = set()
    for root in args.datasets:
        if not (Path(root) / "dataset.jsonl").is_file():
            raise ValueError(f"--datasets {root} has no dataset.jsonl")
        stat = Path(root).stat()  # also equal for symlinks and other spellings of the same path
        if (identity := (stat.st_dev, stat.st_ino)) in seen:
            raise ValueError(f"--datasets lists {root} twice")
        seen.add(identity)
    if Path(args.out).suffix != ".pt" or Path(args.out).is_dir():
        raise ValueError(f"--out must be a .pt file, got {args.out}")


def describe_source(source: SourceDataset) -> dict[str, Any]:
    """Identifies a source without its local path."""
    digest = hashlib.sha256((source.root / "dataset.jsonl").read_bytes()).hexdigest()
    return {
        "name": source.root.resolve().name, "frames": len(source), "dataset_sha256": digest[:16]
    }


def pretrain_ui_base(args: argparse.Namespace) -> dict[str, Any]:
    """Write ``--out`` for ``uilens-train --init-from``, and a summary next to it as JSON."""
    check_pretrain_args(args)
    out = Path(args.out)
    torch.manual_seed(args.seed)
    device = pick_device(args.device)
    sources = [SourceDataset(root, args.max_side, args.geom_aug) for root in args.datasets]
    for source in sources:
        check_images(source.root, source.records)
    described = check_sources([describe_source(source) for source in sources])

    net = UiLensNet(1, fpn_channels=args.fpn_channels, pretrained=args.pretrained)
    net.to(device).train()
    criterion = UiLensLoss(
        giou_weight=args.giou_weight, focal_denom=args.focal_denom, state_losses=False
    ).to(device)
    optimizer = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=1e-4)
    sampler = MultiSourceBatchSampler(sources, args.batch_size, args.steps, args.seed)
    loader = make_loader(CombinedPretrainDataset(sources), sampler, args.workers)
    out.parent.mkdir(parents=True, exist_ok=True)
    print(
        f"device={device} params={count_parameters(net):,} "
        f"sources={[(d['name'], d['frames']) for d in described]}"
    )

    log_every = max(1, args.steps // 6)
    began = time.perf_counter()
    history: list[dict[str, Any]] = []
    source_steps = [0] * len(sources)
    running: dict[str, torch.Tensor] = {}
    since = 0
    for step, batch in enumerate(tqdm(loader, desc="pretrain", mininterval=2), 1):
        for group in optimizer.param_groups:
            group["lr"] = lr_at(step - 1, args.steps, args.lr)
        source_steps[int(batch.pop("source_idx")[0])] += 1
        batch = {k: v.to(device) for k, v in batch.items()}
        losses = criterion(net(batch["image"]), batch)
        optimizer_step(net, optimizer, losses["total"], step)
        for k, v in losses.items():
            running[k] = running.get(k, 0) + v.detach()
        since += 1
        if step % log_every == 0 or step == args.steps:
            means = {k: float(v) / since for k, v in running.items()}
            running, since = {}, 0
            history.append({"step": step, "loss": means})
            tqdm.write(f"step {step}: loss={means['total']:.3f}")

    metadata = {
        "format": UI_BASE_FORMAT,
        "format_version": UI_BASE_VERSION,
        "backbone": BACKBONE,
        "fpn_channels": args.fpn_channels,
        "max_side": args.max_side,
        "step": args.steps,
        "seed": args.seed,
        "sources": described,
    }
    # The box heads are always stored, so that one file serves both --init-scope values.
    prefixes = _scope_prefixes("geometry")
    weights = {k: v.cpu() for k, v in net.state_dict().items() if k.startswith(prefixes)}
    write_checkpoint(out, {**metadata, "model": weights})
    report = {
        **metadata,
        "sources": [
            {**entry, "roles": source.roles, "steps": steps}
            for entry, source, steps in zip(described, sources, source_steps, strict=True)
        ],
        "device": str(device),
        "batch_size": args.batch_size,
        "lr": args.lr,
        "giou_weight": args.giou_weight,
        "focal_denom": args.focal_denom,
        "geom_aug": args.geom_aug,
        "pretrained": args.pretrained,
        "train_seconds": time.perf_counter() - began,
        "history": history,
    }
    out.with_suffix(".json").write_text(json.dumps(report, indent=2) + "\n")
    return report


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Pretrain UI-Base weights on several apps for uilens-train --init-from."
    )
    p.add_argument(
        "--datasets", nargs="+", required=True, help="directories containing dataset.jsonl"
    )
    p.add_argument("--out", required=True, help="output .pt file, its summary goes next to it")
    p.add_argument("--steps", type=int, default=900, help="total steps, shared evenly by datasets")
    p.add_argument("--batch-size", type=int, default=4)
    p.add_argument("--lr", type=float, default=3e-4)
    p.add_argument("--max-side", type=int, default=640)
    p.add_argument("--fpn-channels", type=int, default=64)
    p.add_argument(
        "--giou-weight", type=float, default=1.0,
        help="weight of the GIoU box loss (default: 1.0, 0: off)",
    )
    p.add_argument(
        "--focal-denom", choices=FOCAL_DENOMS, default="batch",
        help="heatmap loss divisor: object centers, or at least the batch size (default: batch)",
    )
    p.add_argument(
        "--geom-aug",
        action=argparse.BooleanOptionalAction,
        default=False,
        help="zoom and shift training frames inside their original size",
    )
    p.add_argument("--pretrained", action=argparse.BooleanOptionalAction, default=True)
    p.add_argument("--device", choices=["auto", "mps", "cuda", "cpu"], default="auto")
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--seed", type=int, default=0)
    return p


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        check_pretrain_args(args)
    except ValueError as error:
        parser.error(str(error))
    report = pretrain_ui_base(args)
    print(json.dumps({"steps": report["step"], "loss": report["history"][-1]["loss"]}, indent=2))


if __name__ == "__main__":
    main()
