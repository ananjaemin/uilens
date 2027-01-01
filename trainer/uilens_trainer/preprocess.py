"""Deterministic preprocessing shared with the TypeScript runtime (docs/SPEC.md section 3)."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from PIL import Image

PAD_COLOR = (114, 114, 114)
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
# ``(v / 255 - MEAN) / STD`` for every channel and byte, like ``NORMALIZED`` in the runtime.
NORMALIZED = ((np.arange(256, dtype=np.float32) / 255.0)[None] - MEAN[:, None]) / STD[:, None]
OUTPUT_STRIDE = 4


@dataclass(frozen=True)
class CanvasSpec:
    orig_w: int
    orig_h: int
    resized_w: int
    resized_h: int
    canvas_w: int
    canvas_h: int
    scale_x: float
    scale_y: float


def _js_round(v: float) -> int:
    """``Math.round`` for non-negative numbers. Python's ``round`` rounds halves to even."""
    return math.floor(v + 0.5)


def compute_dynamic_canvas(
    orig_w: int, orig_h: int, max_side: int = 640, stride: int = 32
) -> CanvasSpec:
    if orig_w <= 0 or orig_h <= 0:
        raise ValueError(f"invalid image size {orig_w}x{orig_h}")
    scale = max_side / max(orig_w, orig_h)
    resized_w = max(1, _js_round(orig_w * scale))
    resized_h = max(1, _js_round(orig_h * scale))
    return CanvasSpec(
        orig_w=orig_w,
        orig_h=orig_h,
        resized_w=resized_w,
        resized_h=resized_h,
        canvas_w=max(stride, math.ceil(resized_w / stride) * stride),
        canvas_h=max(stride, math.ceil(resized_h / stride) * stride),
        scale_x=resized_w / orig_w,
        scale_y=resized_h / orig_h,
    )


def preprocess_pil(
    img: Image.Image, max_side: int = 640, stride: int = 32
) -> tuple[np.ndarray, CanvasSpec]:
    if img.mode != "RGB":
        img = img.convert("RGB")
    spec = compute_dynamic_canvas(img.width, img.height, max_side, stride)
    # `reducing_gap=2.0` matches sharp/libvips's integer pre-shrink on >=2x downscales (e.g. 3x mobile / 4K)
    # without changing <=2x resizes.
    resized = img.resize(
        (spec.resized_w, spec.resized_h), Image.Resampling.BILINEAR, reducing_gap=2.0
    )
    canvas = Image.new("RGB", (spec.canvas_w, spec.canvas_h), PAD_COLOR)
    canvas.paste(resized, (0, 0))
    pixels = np.asarray(canvas)
    tensor = np.empty((1, 3, spec.canvas_h, spec.canvas_w), np.float32)
    for channel, lut in enumerate(NORMALIZED):
        tensor[0, channel] = lut[pixels[..., channel]]
    return tensor, spec


def unmap_box(cx: float, cy: float, bw: float, bh: float, spec: CanvasSpec) -> list[float]:
    """Canvas-pixel center/size to ``[x1, y1, x2, y2]`` clamped to the original image."""

    def clamp(v: float, hi: int) -> float:
        return float(min(max(v, 0.0), hi))

    return [
        clamp((cx - bw / 2) / spec.scale_x, spec.orig_w),
        clamp((cy - bh / 2) / spec.scale_y, spec.orig_h),
        clamp((cx + bw / 2) / spec.scale_x, spec.orig_w),
        clamp((cy + bh / 2) / spec.scale_y, spec.orig_h),
    ]
