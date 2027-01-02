"""Training loop pieces shared by ``train`` and ``pretrain``."""

from __future__ import annotations

import argparse
import math
import os
import tempfile
from pathlib import Path
from typing import Any

import torch
from torch.utils.data import DataLoader, Dataset, Sampler


def pick_device(name: str) -> torch.device:
    if name != "auto":
        return torch.device(name)
    if torch.cuda.is_available():
        return torch.device("cuda")
    return torch.device("mps" if torch.backends.mps.is_available() else "cpu")


def check_run_args(args: argparse.Namespace, positive: tuple[str, ...]) -> None:
    """Check the options shared by training and pretraining, and that ``positive`` ones are."""
    for key in (*positive, "max_side", "fpn_channels"):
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


def make_loader(dataset: Dataset, sampler: Sampler, workers: int) -> DataLoader:
    workers = 0 if os.name == "nt" else workers
    return DataLoader(
        dataset,
        batch_sampler=sampler,
        num_workers=workers,
        # macOS "spawn" workers take 5 s each to join when the loader closes; Windows lacks forkserver.
        multiprocessing_context="forkserver" if workers and os.name != "nt" else None,
    )


def write_checkpoint(path: Path, checkpoint: dict[str, Any]) -> None:
    with tempfile.TemporaryDirectory(prefix=".uilens-checkpoint-", dir=path.parent) as tmp:
        staged = Path(tmp) / path.name
        torch.save(checkpoint, staged)
        staged.replace(path)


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
