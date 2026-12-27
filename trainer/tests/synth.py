"""Tiny synthetic UI dataset for tests and smoke runs: ``python tests/synth.py OUT_DIR``."""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from uilens_trainer.augment import add_modal, add_toast

VIEWPORTS = [(1280, 720), (390, 844), (800, 800)]
WORDS = ["Save", "Open", "Billing", "Members", "Search", "Export", "Archive"]


def draw_frame(size: tuple[int, int], rng: random.Random):
    w, h = size
    img = Image.new("RGB", size, rng.choice([(248, 250, 252), (255, 255, 255), (241, 245, 249)]))
    draw = ImageDraw.Draw(img)
    font = ImageFont.load_default(size=16)
    elements = []
    cols = max(1, w // 260)
    for row in range(h // 110):
        for col in range(cols):
            if rng.random() < 0.3:
                continue
            role = rng.choice(["button", "text_input", "link", "checkbox_toggle"])
            bw, bh = {
                "button": (rng.randint(90, 170), rng.randint(34, 46)),
                "text_input": (rng.randint(170, 220), 40),
                "link": (80, 20),
                "checkbox_toggle": (24, 24),
            }[role]
            x = 20 + col * 260 + rng.randint(0, 15)
            y = 25 + row * 110 + rng.randint(0, 40)
            box = [x, y, min(x + bw, w - 1), min(y + bh, h - 1)]
            word, mid = rng.choice(WORDS), (box[1] + box[3]) / 2
            if role == "button":
                draw.rounded_rectangle(box, 6, fill=rng.choice([(37, 99, 235), (22, 163, 74)]))
                draw.text(((box[0] + box[2]) / 2, mid), word, "white", font, anchor="mm")
            elif role == "text_input":
                draw.rectangle(box, fill="white", outline=(100, 116, 139), width=2)
                draw.text((x + 10, mid), word, (148, 163, 184), font, anchor="lm")
            elif role == "link":
                draw.text((x, y), word, (37, 99, 235), font)
                draw.line([x, box[3] - 1, box[2], box[3] - 1], fill=(37, 99, 235))
            else:
                draw.rectangle(box, fill="white", outline=(17, 24, 39), width=2)
            elements.append({"bbox": box, "role": role, "states": [], "text": word})
    return img, elements


def write_dataset(root: Path, counts: dict[str, int], seed: int = 0, viewports=VIEWPORTS) -> Path:
    rng = random.Random(seed)
    (root / "images").mkdir(parents=True, exist_ok=True)
    lines = []
    for split, count in counts.items():
        for i in range(count):
            size = viewports[i % len(viewports)]
            img, elements = draw_frame(size, rng)
            states = []
            if i % 4 == 1:
                img, elements = add_modal(img, elements, rng)
                states.append("modal_dimmed")
            if i % 5 == 2:
                img, elements = add_toast(img, elements, rng)
                states.append("toast_visible")
            name = f"images/{split}_{i:04d}.png"
            img.save(root / name)
            lines.append(
                json.dumps(
                    {
                        "id": f"{split}_{i:04d}",
                        "split": split,
                        "image": name,
                        "width": size[0],
                        "height": size[1],
                        "screen_states": states,
                        "elements": elements,
                    }
                )
            )
    (root / "dataset.jsonl").write_text("\n".join(lines) + "\n")
    return root


if __name__ == "__main__":
    write_dataset(Path(sys.argv[1]), {"train": 160, "val": 30, "test": 30})
