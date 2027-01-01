"""``dataset.jsonl`` loading, CenterNet targets and canvas-bucketed batching."""

from __future__ import annotations

import json
import math
import random
from collections import defaultdict
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import torch
from PIL import Image
from torch.utils.data import Dataset, Sampler

from .augment import geometry_fixed_size, photometric, rare_state_augment
from .preprocess import OUTPUT_STRIDE, CanvasSpec, compute_dynamic_canvas, preprocess_pil
from .presets import ELEM_STATES, SCREEN_STATES


def iter_split_records(root: str | Path, split: str) -> Iterator[tuple[int, dict[str, Any]]]:
    with (Path(root) / "dataset.jsonl").open(encoding="utf-8-sig") as source:
        for line_no, line in enumerate(source, 1):
            if line.strip():
                rec = json.loads(line)
                if rec["split"] == split:
                    yield line_no, rec


def load_records(
    root: str | Path,
    split: str,
    roles: list[str],
    elem_states: list[str] = ELEM_STATES,
    screen_states: list[str] = SCREEN_STATES,
) -> list[dict[str, Any]]:
    """Read one split and reject records that break the data contract."""
    path = Path(root) / "dataset.jsonl"
    records = []
    for line_no, rec in iter_split_records(root, split):
        where = f"{path}:{line_no}"
        w, h = rec["width"], rec["height"]
        rec["screen_states"] = rec.get("screen_states") or []
        if unknown := set(rec["screen_states"]) - set(screen_states):
            raise ValueError(f"{where}: unknown screen_states {sorted(unknown)}")
        for el in rec["elements"]:
            el["states"] = el.get("states") or []
            x1, y1, x2, y2 = el["bbox"]
            if el["role"] not in roles:
                raise ValueError(f"{where}: role {el['role']!r} is not in the lens roles")
            if unknown := set(el["states"]) - set(elem_states):
                raise ValueError(f"{where}: unknown element states {sorted(unknown)}")
            if not (0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h):
                raise ValueError(f"{where}: bbox {el['bbox']} is outside {w}x{h} or empty")
        records.append(rec)
    return records


def load_image(root: str | Path, rec: dict[str, Any]) -> Image.Image:
    with Image.open(Path(root) / rec["image"]) as img:
        img = img.convert("RGB")
    if img.size != (rec["width"], rec["height"]):
        raise ValueError(
            f"{rec['image']} is {img.size}, record says {rec['width']}x{rec['height']}"
        )
    return img


def check_images(root: str | Path, records: list[dict[str, Any]]) -> None:
    """Reject missing, corrupt or wrongly sized images without decoding any pixels."""

    def problem(rec: dict[str, Any]) -> str | None:
        try:
            with Image.open(Path(root) / rec["image"]) as img:
                size = img.size
                img.verify()  # PNG checksums also reveal truncated files
        except Exception as error:  # Pillow plugins raise many types, SyntaxError included
            return f"{rec['image']}: {type(error).__name__}: {error}"
        if size != (rec["width"], rec["height"]):
            return f"{rec['image']} is {size}, record says {rec['width']}x{rec['height']}"
        return None

    with ThreadPoolExecutor(8) as pool:
        problems = [p for p in pool.map(problem, records) if p]
    if problems:
        shown = "\n  ".join(problems[:5])
        raise ValueError(f"{len(problems)} unusable image(s) in {root}, first ones:\n  {shown}")


def gaussian_radius(w: float, h: float, min_overlap: float = 0.7) -> int:
    """Largest corner shift keeping IoU >= ``min_overlap`` (CornerNet), never below 2 cells."""
    s, a = w + h, w * h
    t = min_overlap
    r1 = (s - math.sqrt(s * s - 4 * a * (1 - t) / (1 + t))) / 2
    r2 = (2 * s - math.sqrt(4 * s * s - 16 * (1 - t) * a)) / 8
    r3 = (-2 * t * s + math.sqrt(4 * t * t * s * s + 16 * t * (1 - t) * a)) / (8 * t)
    return max(2, int(min(r1, r2, r3)))


def draw_gaussian(hm: np.ndarray, gx: int, gy: int, radius: int) -> None:
    h, w = hm.shape
    x0, x1 = max(0, gx - radius), min(w, gx + radius + 1)
    y0, y1 = max(0, gy - radius), min(h, gy + radius + 1)
    sigma = (2 * radius + 1) / 6
    dx = np.arange(x0, x1) - gx
    dy = np.arange(y0, y1)[:, None] - gy
    patch = np.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma)).astype(np.float32)
    np.maximum(hm[y0:y1, x0:x1], patch, out=hm[y0:y1, x0:x1])


def build_targets(
    elements: list[dict[str, Any]],
    screen_states: list[str],
    spec: CanvasSpec,
    roles: list[str],
    elem_state_names: list[str] = ELEM_STATES,
    screen_state_names: list[str] = SCREEN_STATES,
) -> dict[str, np.ndarray]:
    fh, fw = spec.canvas_h // OUTPUT_STRIDE, spec.canvas_w // OUTPUT_STRIDE
    hm = np.zeros((len(roles), fh, fw), np.float32)
    wh = np.zeros((2, fh, fw), np.float32)
    reg = np.zeros((2, fh, fw), np.float32)
    elem = np.zeros((len(elem_state_names), fh, fw), np.float32)
    mask = np.zeros((1, fh, fw), np.float32)

    def area(el: dict[str, Any]) -> float:
        x1, y1, x2, y2 = el["bbox"]
        return (x2 - x1) * (y2 - y1)

    # Largest first, so the smaller control owns a center cell shared with its container.
    for el in sorted(elements, key=area, reverse=True):
        x1, y1, x2, y2 = el["bbox"]
        w = (x2 - x1) * spec.scale_x / OUTPUT_STRIDE
        h = (y2 - y1) * spec.scale_y / OUTPUT_STRIDE
        cx = (x1 + x2) / 2 * spec.scale_x / OUTPUT_STRIDE
        cy = (y1 + y2) / 2 * spec.scale_y / OUTPUT_STRIDE
        gx, gy = min(int(cx), fw - 1), min(int(cy), fh - 1)
        draw_gaussian(hm[roles.index(el["role"])], gx, gy, gaussian_radius(w, h))
        wh[:, gy, gx] = w, h
        reg[:, gy, gx] = cx - gx, cy - gy
        elem[:, gy, gx] = [name in el["states"] for name in elem_state_names]
        mask[0, gy, gx] = 1
    screen = np.array([name in screen_states for name in screen_state_names], np.float32)
    return {
        "hm": hm,
        "wh": wh,
        "reg": reg,
        "elem_state": elem,
        "mask": mask,
        "screen_state": screen,
    }


class UiLensDataset(Dataset):
    def __init__(
        self,
        root: str | Path,
        split: str,
        roles: list[str],
        max_side: int = 640,
        augment: bool = False,
        rare_aug: bool = False,
        geom_aug: bool = False,
    ) -> None:
        self.root = Path(root)
        self.roles = list(roles)
        self.max_side = max_side
        self.augment = augment
        self.rare_aug = rare_aug
        self.geom_aug = geom_aug
        self.records = load_records(root, split, self.roles)

    def __len__(self) -> int:
        return len(self.records)

    def canvas_size(self, index: int) -> tuple[int, int]:
        rec = self.records[index]
        spec = compute_dynamic_canvas(rec["width"], rec["height"], self.max_side)
        return spec.canvas_w, spec.canvas_h

    def __getitem__(self, index: int) -> dict[str, torch.Tensor]:
        rec = self.records[index]
        img, elements, screen = load_image(self.root, rec), rec["elements"], rec["screen_states"]
        if self.augment:
            # Seeded from torch, which gives every DataLoader worker its own stream.
            rng = random.Random(int(torch.randint(2**31, (1,))))
            if self.geom_aug:
                img, elements = geometry_fixed_size(img, elements, screen, rng, self.max_side)
            if self.rare_aug:
                img, elements, screen = rare_state_augment(
                    img, elements, screen, rng, roles=self.roles, max_side=self.max_side
                )
            img = photometric(img, rng)
        tensor, spec = preprocess_pil(img, self.max_side)
        targets = build_targets(elements, screen, spec, self.roles)
        return {k: torch.from_numpy(v) for k, v in {"image": tensor[0], **targets}.items()}


class CanvasBucketSampler(Sampler[list[int]]):
    """Yields ``num_batches`` batches whose samples all share one canvas size.

    Batching equal canvases mixes viewports without padding, so training tensors stay identical
    to what the runtime feeds the model. Short buckets are topped up by resampling.
    """

    def __init__(
        self, dataset: UiLensDataset, batch_size: int, num_batches: int, seed: int = 0
    ) -> None:
        self.batch_size = batch_size
        self.num_batches = num_batches
        self.seed = seed
        self.buckets: dict[tuple[int, int], list[int]] = defaultdict(list)
        for i in range(len(dataset)):
            self.buckets[dataset.canvas_size(i)].append(i)
        if not self.buckets:
            raise ValueError("the training split is empty")

    def __len__(self) -> int:
        return self.num_batches

    def _epoch(self, rng: random.Random) -> list[list[int]]:
        batches = []
        for bucket in self.buckets.values():
            order = rng.sample(bucket, len(bucket))
            for i in range(0, len(order), self.batch_size):
                batch = order[i : i + self.batch_size]
                batches.append(batch + rng.choices(bucket, k=self.batch_size - len(batch)))
        rng.shuffle(batches)
        return batches

    def __iter__(self) -> Iterator[list[int]]:
        rng = random.Random(self.seed)
        remaining = self.num_batches
        while remaining > 0:
            for batch in self._epoch(rng)[:remaining]:
                yield batch
                remaining -= 1
