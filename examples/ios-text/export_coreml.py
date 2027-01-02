"""Convert the `best.pt` of a lens to Core ML and compare it with the lens's `model.onnx`.

    uv run --project trainer --with coremltools==9.0 --with torch==2.7.0 --with torchvision==0.22.0 \\
        examples/ios-text/export_coreml.py runs/map-booking-lens OUT.mlpackage [IMAGE ...]

The input has one fixed size, 320x640, which fits every iPhone without a home button in portrait.
"""

import sys
from pathlib import Path

import coremltools as ct
import numpy as np
import torch
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "trainer"))
from uilens_trainer.export_onnx import load_checkpoint, make_session, run_session
from uilens_trainer.model import OUTPUT_NAMES
from uilens_trainer.preprocess import preprocess_pil

WIDTH, HEIGHT = 320, 640
# Scores may differ by this much. `wh` is a size in cells of 4 px, and `reg` an offset in them.
TOLERANCE = {"hm": 0.02, "elem_state": 0.05, "screen_state": 0.05, "wh": 0.25, "reg": 0.05}


class Wrapper(torch.nn.Module):
    """The activated outputs, as in `UiLensOnnxWrapper`.

    Core ML computes in 16 bits, where the exponential in its softplus overflows for sizes above 44 px.
    This form of softplus gives the same values and cannot overflow.
    """

    def __init__(self, net: torch.nn.Module) -> None:
        super().__init__()
        self.net = net

    def forward(self, image: torch.Tensor) -> tuple[torch.Tensor, ...]:
        out = self.net(image)
        size = out["wh"]
        out = {name: torch.sigmoid(value) for name, value in out.items()}
        out["wh"] = torch.relu(size) + torch.log(1 + torch.exp(-torch.abs(size)))
        return tuple(out[name] for name in OUTPUT_NAMES)


def main() -> None:
    lens, out, *images = map(Path, sys.argv[1:])
    net, _ = load_checkpoint(lens / "best.pt")
    example = torch.zeros(1, 3, HEIGHT, WIDTH)
    model = ct.convert(
        torch.jit.trace(Wrapper(net).eval(), example),
        inputs=[ct.TensorType("image", example.shape)],
        outputs=[ct.TensorType(name) for name in OUTPUT_NAMES],
        minimum_deployment_target=ct.target.iOS17,
    )
    model.save(str(out))

    session = make_session(lens / "model.onnx")
    worst = dict.fromkeys(OUTPUT_NAMES, 0.0)
    for path in images:
        with Image.open(path) as image:
            tensor, _ = preprocess_pil(image, 640, 32)
        if tensor.shape != tuple(example.shape):
            raise SystemExit(f"{path} gives a {tensor.shape} input, not {tuple(example.shape)}")
        expected, actual = run_session(session, tensor), model.predict({"image": tensor})
        # The heads only mean something where there is an element.
        cells = expected["hm"][0].max(axis=0) >= 0.35
        for name in OUTPUT_NAMES:
            diff = np.abs(expected[name] - actual[name])
            if name not in ("hm", "screen_state"):
                diff = diff[0][:, cells]
            worst[name] = max(worst[name], float(diff.max(initial=0)))
    if images:
        print(f"largest difference to model.onnx on {len(images)} images:", {k: round(v, 4) for k, v in worst.items()})
        if bad := [name for name in worst if not worst[name] <= TOLERANCE[name]]:
            raise SystemExit(f"too different: {', '.join(bad)}")


if __name__ == "__main__":
    main()
