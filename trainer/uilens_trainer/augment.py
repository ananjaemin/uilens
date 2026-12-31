"""Augmentations in original image pixels. Nothing here moves or resizes an existing box."""

from __future__ import annotations

import io
import random
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFont

Element = dict[str, Any]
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


def _covered(el: Element, box: list[int]) -> bool:
    """True when an opaque ``box`` hides the element's center or more than half of its area."""
    x1, y1, x2, y2 = el["bbox"]
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    if box[0] <= cx <= box[2] and box[1] <= cy <= box[3]:
        return True
    iw = max(0, min(x2, box[2]) - max(x1, box[0]))
    ih = max(0, min(y2, box[3]) - max(y1, box[1]))
    return iw * ih > 0.5 * (x2 - x1) * (y2 - y1)


def _element(box: list[int], role: str, states: list[str] | None = None) -> Element:
    return {"bbox": list(box), "role": role, "states": states or []}


def _luma(c: tuple[int, ...]) -> float:
    return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]


def _is_dark(img: Image.Image) -> bool:
    return _luma(img.resize((1, 1), Image.Resampling.BOX).getpixel((0, 0))) < 110


def add_modal(
    img: Image.Image, elements: list[Element], rng: random.Random
) -> tuple[Image.Image, list[Element]]:
    """Dim the frame and draw a modal. Elements still visible around it become occluded."""
    w, h = img.size
    u = max(w, h) / 1280  # UI scale relative to a 1280 px desktop frame
    dark = _is_dark(img)
    img = Image.blend(img, Image.new("RGB", img.size, (0, 0, 0)), rng.uniform(0.35, 0.65))

    mw = int(min(w * 0.9, rng.uniform(320, 600) * u))
    mh = int(min(h * 0.8, rng.uniform(180, 420) * u))
    mx = int((w - mw) / 2 + rng.uniform(-0.04, 0.04) * w)
    my = int((h - mh) / 2 + rng.uniform(-0.08, 0.08) * h)
    mx, my = min(max(mx, 0), w - mw), min(max(my, 0), h - mh)
    modal = [mx, my, mx + mw, my + mh]

    surface = (31, 41, 55) if dark else (255, 255, 255)
    ink = (243, 244, 246) if dark else (17, 24, 39)
    muted = (107, 114, 128) if dark else (203, 208, 216)
    pad = max(4, int(20 * u))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(modal, radius=int(rng.uniform(0, 18) * u), fill=surface)
    title_font = ImageFont.load_default(size=max(8, int(18 * u)))
    draw.text((mx + pad, my + pad), rng.choice(MODAL_TITLES), fill=ink, font=title_font)

    close = max(10, int(rng.uniform(24, 34) * u))
    cx2, cy1 = mx + mw - pad // 2, my + pad // 2
    close_box = [cx2 - close, cy1, cx2, cy1 + close]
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

    bw = int(min(mw * 0.45, rng.uniform(80, 160) * u))
    bh = max(12, int(rng.uniform(32, 44) * u))
    button_box = [mx + mw - pad - bw, my + mh - pad - bh, mx + mw - pad, my + mh - pad]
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
    w, h = img.size
    u = max(w, h) / 1280
    tw, th = int(min(w * 0.9, rng.uniform(220, 380) * u)), max(14, int(rng.uniform(40, 64) * u))
    margin = int(rng.uniform(8, 28) * u)
    x = rng.choice([margin, (w - tw) // 2, w - tw - margin])
    y = rng.choice([margin, h - th - margin])
    x, y = min(max(x, 0), w - tw), min(max(y, 0), h - th)
    box = [x, y, x + tw, y + th]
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
    img: Image.Image, elements: list[Element], rng: random.Random
) -> tuple[Image.Image, list[Element]]:
    """Turn one idle foreground button into a loading one. No-op when none is large enough."""
    blocked = {"loading_inline", "occluded_behind_modal", "disabled"}
    candidates = []
    for i, el in enumerate(elements):
        x1, y1, x2, y2 = el["bbox"]
        if (
            el["role"] == "button"
            and not blocked & set(el["states"])
            and y2 - y1 >= 14
            and x2 - x1 >= 1.8 * (y2 - y1)
        ):
            candidates.append(i)
    if not candidates:
        return img, elements
    index = rng.choice(candidates)
    x1, y1, x2, y2 = (int(v) for v in elements[index]["bbox"])
    size = max(8, int((y2 - y1) * rng.uniform(0.4, 0.6)))
    pad = (y2 - y1 - size) // 2
    sx = x1 + pad if rng.random() < 0.6 else (x1 + x2 - size) // 2
    box = [sx, y1 + pad, sx + size, y1 + pad + size]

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
) -> tuple[Image.Image, list[Element], list[str]]:
    """Synthesize states that small captures rarely contain. Inputs are not mutated."""
    states = list(screen_states)
    allowed = {"modal_close", "button", "spinner", "toast"} if roles is None else set(roles)
    if (
        {"modal_close", "button"} <= allowed
        and "modal_dimmed" not in states
        and rng.random() < p_modal
    ):
        img, elements = add_modal(img, elements, rng)
        states.append("modal_dimmed")
    if {"button", "spinner"} <= allowed and rng.random() < p_spinner:
        img, elements = add_button_spinner(img, elements, rng)
    if "toast" in allowed and "toast_visible" not in states and rng.random() < p_toast:
        img, elements = add_toast(img, elements, rng)
        states.append("toast_visible")
    return img, elements, states
