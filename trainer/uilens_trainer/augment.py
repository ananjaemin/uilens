"""Augmentations in original image pixels.

Only ``geometry_fixed_size`` moves or resizes existing boxes. Nothing changes the image size.
"""

from __future__ import annotations

import io
import random
from itertools import combinations
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFont

from .preprocess import OUTPUT_STRIDE, CanvasSpec, compute_dynamic_canvas

Element = dict[str, Any]
REGION_STATES = {"modal_dimmed", "toast_visible", "error_banner", "embedded_canvas"}
ACCENTS = [(37, 99, 235), (79, 70, 229), (22, 163, 74), (220, 38, 38), (17, 24, 39), (234, 88, 12)]
MODAL_TITLES = ["Delete item?", "Edit details", "Confirm changes", "Invite people", "Settings"]
MODAL_ACTIONS = ["Save", "Confirm", "Delete", "Continue", "Done"]
TOAST_TEXTS = ["Changes saved", "Copied to clipboard", "Upload complete", "Something went wrong"]


def photometric(img: Image.Image, rng: random.Random) -> Image.Image:
    for enhancer in (ImageEnhance.Brightness, ImageEnhance.Contrast, ImageEnhance.Color):
        img = enhancer(img).enhance(rng.uniform(0.88, 1.12))
    if rng.random() < 0.3:
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=rng.randint(55, 92))
        img = Image.open(buf).convert("RGB")
    if rng.random() < 0.3:
        noise = np.random.default_rng(rng.getrandbits(32)).normal(
            0, rng.uniform(1, 4), (img.height, img.width, 1)
        )
        arr = np.asarray(img, dtype=np.float32) + noise
        img = Image.fromarray(arr.clip(0, 255).astype(np.uint8))
    return img


def _center_cell(bbox: list[float], spec: CanvasSpec) -> tuple[int, int]:
    """The output cell that owns ``bbox``, with the same arithmetic as ``build_targets``."""
    x1, y1, x2, y2 = bbox
    return (
        min(int((x1 + x2) / 2 * spec.scale_x / OUTPUT_STRIDE), spec.canvas_w // OUTPUT_STRIDE - 1),
        min(int((y1 + y2) / 2 * spec.scale_y / OUTPUT_STRIDE), spec.canvas_h // OUTPUT_STRIDE - 1),
    )


def _shared_cells(boxes: dict[int, list[float]], spec: CanvasSpec) -> set[tuple[int, int]]:
    """Pairs of keys whose boxes have their centers in one output cell."""
    cells: dict[tuple[int, int], list[int]] = {}
    for i, box in boxes.items():
        cells.setdefault(_center_cell(box, spec), []).append(i)
    return {pair for members in cells.values() for pair in combinations(members, 2)}


def _warp_boxes(
    elements: list[Element], size: tuple[int, int], s: float, dx: float, dy: float, fragile: set[int]
) -> dict[int, list[float]] | None:
    """Scaled, shifted and clipped boxes by element index, without those that left the frame.

    None when the labels would no longer describe what is visible. ``fragile`` elements must stay.
    """
    w, h = size
    if fragile and s < 0.95:
        return None
    boxes = {}
    for i, el in enumerate(elements):
        x1, x2 = (s * (x - w / 2) + w / 2 + dx for x in el["bbox"][::2])
        y1, y2 = (s * (y - h / 2) + h / 2 + dy for y in el["bbox"][1::2])
        box = [max(x1, 0.0), max(y1, 0.0), min(x2, float(w)), min(y2, float(h))]
        bw, bh = box[2] - box[0], box[3] - box[1]
        if bw <= 0 or bh <= 0:
            if i in fragile:
                return None
            continue
        visible = bw * bh / ((x2 - x1) * (y2 - y1))
        centered = 0 <= (x1 + x2) / 2 <= w and 0 <= (y1 + y2) / 2 <= h
        if visible < (0.9 if i in fragile else 0.7) or not centered or bw < 2 or bh < 2:
            return None
        boxes[i] = box
    return boxes if boxes or not elements else None


def _border_color(img: Image.Image) -> tuple[int, ...]:
    """Median color of the outermost pixels."""
    px = np.asarray(img)
    edge = np.concatenate([px[0], px[-1], px[:, 0], px[:, -1]])
    return tuple(int(v) for v in np.median(edge, axis=0))


def geometry_fixed_size(
    img: Image.Image,
    elements: list[Element],
    screen_states: list[str],
    rng: random.Random,
    max_side: int = 640,
    p: float = 0.35,
) -> tuple[Image.Image, list[Element]]:
    """Zoom and shift the screen inside a frame of unchanged size. Inputs are not mutated.

    The size must stay, because batches are grouped by canvas size before images are loaded.
    Returns both inputs unchanged when skipped or when no sampled transform keeps the labels true:
    nothing mostly cut off, no tiny or rare control lost or shrunk, and no two centers moved into
    one output cell. ``max_side`` is the training resolution, which sets the cell size.
    """
    # The extent of these regions is not labeled, so it is unknown what a shift would cut off.
    if rng.random() >= p or not REGION_STATES.isdisjoint(screen_states):
        return img, elements
    w, h = img.size
    spec = compute_dynamic_canvas(w, h, max_side)

    def projected_side(el: Element) -> float:
        x1, y1, x2, y2 = el["bbox"]
        return min((x2 - x1) * spec.scale_x, (y2 - y1) * spec.scale_y)

    fragile = {
        i for i, el in enumerate(elements)
        if el["role"] in ("modal_close", "spinner") or projected_side(el) < 8
    }
    shared = _shared_cells({i: el["bbox"] for i, el in enumerate(elements)}, spec)
    for _ in range(6):
        s = rng.uniform(0.90, 1.12)
        dx, dy = rng.uniform(-0.04, 0.04) * w, rng.uniform(-0.04, 0.04) * h
        boxes = _warp_boxes(elements, (w, h), s, dx, dy, fragile)
        if boxes is None or not _shared_cells(boxes, spec) <= shared:
            continue
        # Pillow wants the inverse, from output to input coordinates.
        inverse = (1 / s, 0, w / 2 - (w / 2 + dx) / s, 0, 1 / s, h / 2 - (h / 2 + dy) / s)
        warped = img.transform(
            (w, h),
            Image.Transform.AFFINE,
            inverse,
            resample=Image.Resampling.BILINEAR,
            fillcolor=_border_color(img),
        )
        return warped, [{**elements[i], "bbox": box} for i, box in boxes.items()]
    return img, elements


def _covered(el: Element, box: list[int]) -> bool:
    """True when an opaque ``box`` hides the element's center or more than half of its area."""
    x1, y1, x2, y2 = el["bbox"]
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    if box[0] <= cx <= box[2] and box[1] <= cy <= box[3]:
        return True
    iw = max(0, min(x2, box[2]) - max(x1, box[0]))
    ih = max(0, min(y2, box[3]) - max(y1, box[1]))
    return iw * ih > 0.5 * (x2 - x1) * (y2 - y1)


def _inside(box: list[int], outer: list[int]) -> bool:
    """True when ``box`` is not empty and lies fully within ``outer``."""
    return outer[0] <= box[0] < box[2] <= outer[2] and outer[1] <= box[1] < box[3] <= outer[3]


def _element(box: list[int], role: str, states: list[str] | None = None) -> Element:
    return {"bbox": list(box), "role": role, "states": states or []}


def _luma(c: tuple[int, ...]) -> float:
    return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]


def _is_dark(img: Image.Image) -> bool:
    return _luma(img.resize((1, 1), Image.Resampling.BOX).getpixel((0, 0))) < 110


def add_modal(
    img: Image.Image, elements: list[Element], rng: random.Random
) -> tuple[Image.Image, list[Element]]:
    """Dim the frame and draw a modal. Elements still visible around it become occluded.

    Returns both inputs unchanged when the frame is too small or narrow for a modal.
    """
    w, h = img.size
    u = max(w, h) / 1280  # UI scale relative to a 1280 px desktop frame
    mw = int(min(w * 0.9, rng.uniform(320, 600) * u))
    mh = int(min(h * 0.8, rng.uniform(180, 420) * u))
    mx = int((w - mw) / 2 + rng.uniform(-0.04, 0.04) * w)
    my = int((h - mh) / 2 + rng.uniform(-0.08, 0.08) * h)
    mx, my = min(max(mx, 0), w - mw), min(max(my, 0), h - mh)
    modal = [mx, my, mx + mw, my + mh]

    pad = max(4, int(20 * u))
    close = max(10, int(rng.uniform(24, 34) * u))
    cx2, cy1 = mx + mw - pad // 2, my + pad // 2
    close_box = [cx2 - close, cy1, cx2, cy1 + close]
    bw = int(min(mw * 0.45, rng.uniform(80, 160) * u))
    bh = max(12, int(rng.uniform(32, 44) * u))
    button_box = [mx + mw - pad - bw, my + mh - pad - bh, mx + mw - pad, my + mh - pad]
    if not (
        _inside(modal, [0, 0, w, h])
        and _inside(close_box, modal)
        and _inside(button_box, [mx + pad, close_box[3], mx + mw, my + mh])
        and bw >= bh
    ):
        return img, elements

    dark = _is_dark(img)
    img = Image.blend(img, Image.new("RGB", img.size, (0, 0, 0)), rng.uniform(0.35, 0.65))
    surface = (31, 41, 55) if dark else (255, 255, 255)
    ink = (243, 244, 246) if dark else (17, 24, 39)
    muted = (107, 114, 128) if dark else (203, 208, 216)
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(modal, radius=int(rng.uniform(0, 18) * u), fill=surface)
    title_font = ImageFont.load_default(size=max(8, int(18 * u)))
    draw.text((mx + pad, my + pad), rng.choice(MODAL_TITLES), fill=ink, font=title_font)

    if rng.random() < 0.3:
        draw.rounded_rectangle(close_box, radius=close // 4, fill=muted)
    inset, line = close * 0.3, max(1, int(2 * u))
    x1, y1, x2, y2 = (
        close_box[0] + inset,
        close_box[1] + inset,
        close_box[2] - inset,
        close_box[3] - inset,
    )
    draw.line([x1, y1, x2, y2], fill=ink, width=line)
    draw.line([x1, y2, x2, y1], fill=ink, width=line)

    draw.rounded_rectangle(button_box, radius=int(6 * u), fill=rng.choice(ACCENTS))
    draw.text(
        ((button_box[0] + button_box[2]) / 2, (button_box[1] + button_box[3]) / 2),
        rng.choice(MODAL_ACTIONS),
        fill=(255, 255, 255),
        font=ImageFont.load_default(size=max(8, int(14 * u))),
        anchor="mm",
    )

    text_y = my + pad + int(40 * u)
    while text_y < button_box[1] - int(16 * u):
        bar_w = int((mw - 2 * pad) * rng.uniform(0.5, 1.0))
        draw.rectangle(
            [mx + pad, text_y, mx + pad + bar_w, text_y + max(2, int(8 * u))], fill=muted
        )
        text_y += max(6, int(22 * u))

    behind = [
        {**el, "states": sorted({*el["states"], "occluded_behind_modal"})}
        for el in elements
        if not _covered(el, modal)
    ]
    return img, behind + [_element(close_box, "modal_close"), _element(button_box, "button")]


def add_toast(
    img: Image.Image, elements: list[Element], rng: random.Random
) -> tuple[Image.Image, list[Element]]:
    """Draw a toast. Returns both inputs unchanged when the frame is too small for one."""
    w, h = img.size
    u = max(w, h) / 1280
    tw, th = int(min(w * 0.9, rng.uniform(220, 380) * u)), max(14, int(rng.uniform(40, 64) * u))
    margin = int(rng.uniform(8, 28) * u)
    x = rng.choice([margin, (w - tw) // 2, w - tw - margin])
    y = rng.choice([margin, h - th - margin])
    x, y = min(max(x, 0), w - tw), min(max(y, 0), h - th)
    box = [x, y, x + tw, y + th]
    if tw < th or not _inside(box, [0, 0, w, h]):
        return img, elements
    fill = rng.choice([(17, 24, 39), (255, 255, 255), (22, 101, 52), (153, 27, 27)])
    ink = (17, 24, 39) if _luma(fill) > 128 else (255, 255, 255)
    img = img.copy()
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(
        box, radius=int(rng.uniform(2, 14) * u), fill=fill, outline=(148, 163, 184)
    )
    dot = th * 0.18
    draw.ellipse(
        [x + th / 2 - dot, y + th / 2 - dot, x + th / 2 + dot, y + th / 2 + dot],
        fill=rng.choice(ACCENTS[:4]),
    )
    draw.text(
        (x + th * 0.85, y + th / 2),
        rng.choice(TOAST_TEXTS),
        fill=ink,
        font=ImageFont.load_default(size=max(8, int(14 * u))),
        anchor="lm",
    )
    return img, [el for el in elements if not _covered(el, box)] + [_element(box, "toast")]


def add_button_spinner(
    img: Image.Image, elements: list[Element], rng: random.Random, max_side: int = 640
) -> tuple[Image.Image, list[Element]]:
    """Turn one idle foreground button into a loading one. No-op when none is large enough.

    The spinner goes to the left or right end of the button. In the middle, both would share one
    output cell, and the spinner would replace the button's size and states in the targets.
    ``max_side`` must be the one the targets are built with, because it sets the cell size.
    """
    spec = compute_dynamic_canvas(*img.size, max_side)
    # One output cell in image pixels. Centers further apart than this differ.
    cell = max(OUTPUT_STRIDE / spec.scale_x, 1)

    blocked = {"loading_inline", "occluded_behind_modal", "disabled"}
    candidates = []
    for i, el in enumerate(elements):
        x1, y1, x2, y2 = el["bbox"]
        if (
            el["role"] == "button"
            and not blocked & set(el["states"])
            and y2 - y1 >= 14
            and x2 - x1 >= 1.8 * (y2 - y1)
            and (x2 - x1 - (y2 - y1)) / 2 >= cell
        ):
            candidates.append(i)
    if not candidates:
        return img, elements
    index = rng.choice(candidates)
    x1, y1, x2, y2 = (int(v) for v in elements[index]["bbox"])
    size = max(8, int((y2 - y1) * rng.uniform(0.4, 0.6)))
    pad = (y2 - y1 - size) // 2
    sx = x1 + pad if rng.random() < 0.6 else x2 - pad - size
    box = [sx, y1 + pad, sx + size, y1 + pad + size]
    if _center_cell(box, spec) == _center_cell(elements[index]["bbox"], spec):  # rounding of fractional boxes
        return img, elements

    img = img.copy()
    background = img.getpixel((min(x1 + 3, x2 - 1), (y1 + y2) // 2))
    ink = (17, 24, 39) if _luma(background) > 150 else (255, 255, 255)
    draw = ImageDraw.Draw(img)
    draw.rectangle([box[0] - 1, box[1] - 1, box[2] + 1, box[3] + 1], fill=background)
    start = rng.randrange(360)
    draw.arc(box, start, start + rng.randint(200, 300), fill=ink, width=max(2, size // 8))

    out = list(elements)
    out[index] = {**out[index], "states": [*out[index]["states"], "loading_inline"]}
    return img, out + [_element(box, "spinner")]


def rare_state_augment(
    img: Image.Image,
    elements: list[Element],
    screen_states: list[str],
    rng: random.Random,
    p_modal: float = 0.3,
    p_spinner: float = 0.25,
    p_toast: float = 0.2,
    roles: set[str] | list[str] | None = None,
    max_side: int = 640,
) -> tuple[Image.Image, list[Element], list[str]]:
    """Synthesize states that small captures rarely contain. Inputs are not mutated.

    ``max_side`` is the training resolution, see ``add_button_spinner``.
    """
    states = list(screen_states)
    allowed = {"modal_close", "button", "spinner", "toast"} if roles is None else set(roles)
    if (
        {"modal_close", "button"} <= allowed
        and "modal_dimmed" not in states
        and rng.random() < p_modal
    ):
        had_toast = any(el["role"] == "toast" for el in elements)
        before = img
        img, elements = add_modal(img, elements, rng)
        if img is not before:
            states.append("modal_dimmed")
        if had_toast and not any(el["role"] == "toast" for el in elements):
            states = [state for state in states if state != "toast_visible"]
    if {"button", "spinner"} <= allowed and rng.random() < p_spinner:
        img, elements = add_button_spinner(img, elements, rng, max_side)
    if "toast" in allowed and "toast_visible" not in states and rng.random() < p_toast:
        before = img
        img, elements = add_toast(img, elements, rng)
        if img is not before:
            states.append("toast_visible")
    return img, elements, states
