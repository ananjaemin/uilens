"""UiLensNet: MobileNetV4-small backbone, light top-down FPN, CenterNet-style heads."""

from __future__ import annotations

import timm
import torch
import torch.nn.functional as F
from torch import nn

BACKBONE = "mobilenetv4_conv_small.e2400_r224_in1k"
EXPECTED_STRIDES = [4, 8, 16, 32]
OUTPUT_NAMES = ["hm", "wh", "reg", "elem_state", "screen_state"]


def _conv_bn_relu(c_in: int, c_out: int, k: int = 1, groups: int = 1) -> nn.Sequential:
    return nn.Sequential(
        nn.Conv2d(c_in, c_out, k, padding=k // 2, groups=groups, bias=False),
        nn.BatchNorm2d(c_out),
        nn.ReLU(inplace=True),
    )


def _dw_separable(c: int) -> nn.Sequential:
    return nn.Sequential(_conv_bn_relu(c, c, 3, groups=c), _conv_bn_relu(c, c))


def _head(c: int, c_out: int, bias: float) -> nn.Sequential:
    out = nn.Conv2d(c, c_out, 1)
    # Keep the default weight init. With near-zero weights the background loss turns every heatmap
    # weight negative, the features go silent at object centers, and scores stick at sigmoid(bias).
    nn.init.constant_(out.bias, bias)
    return nn.Sequential(_dw_separable(c), out)


class UiLensNet(nn.Module):
    """Returns raw logits. Input height and width must be divisible by 32."""

    def __init__(
        self,
        num_roles: int,
        num_elem_states: int = 4,
        num_screen_states: int = 6,
        fpn_channels: int = 64,
        pretrained: bool = True,
    ) -> None:
        super().__init__()
        self.backbone = timm.create_model(
            BACKBONE, pretrained=pretrained, features_only=True, out_indices=(1, 2, 3, 4)
        )
        strides = list(self.backbone.feature_info.reduction())
        if strides != EXPECTED_STRIDES:
            raise RuntimeError(f"{BACKBONE} strides {strides}, expected {EXPECTED_STRIDES}")
        channels = list(self.backbone.feature_info.channels())

        c = fpn_channels
        self.lateral = nn.ModuleList(_conv_bn_relu(ch, c) for ch in channels)
        self.smooth = nn.ModuleList(_dw_separable(c) for _ in channels[:-1])
        self.hm = _head(c, num_roles, bias=-2.19)  # prior of ~0.1 keeps the focal loss stable
        self.wh = _head(c, 2, bias=8.0)  # softplus(8) ~ 8 cells, a typical 32 px control
        self.reg = _head(c, 2, bias=0.0)
        self.elem_state = _head(c, num_elem_states, bias=-2.19)
        self.screen_state = nn.Sequential(
            nn.Linear(2 * channels[-1], 128),
            nn.ReLU(inplace=True),
            nn.Linear(128, num_screen_states),
        )

    def forward(self, image: torch.Tensor) -> dict[str, torch.Tensor]:
        feats = self.backbone(image)
        p = self.lateral[-1](feats[-1])
        for i in range(len(feats) - 2, -1, -1):
            # Every level is exactly 2x the next because H and W are divisible by 32, so a constant
            # scale keeps the ONNX graph free of Shape/Slice subgraphs.
            p = self.smooth[i](
                self.lateral[i](feats[i]) + F.interpolate(p, scale_factor=2.0, mode="nearest")
            )
        # Average pooling sees global states such as dimming but dilutes a small toast to nothing,
        # so max pooling is concatenated.
        c5 = feats[-1]
        pooled = torch.cat([c5.mean(dim=(2, 3)), c5.amax(dim=(2, 3))], dim=1)
        return {
            "hm": self.hm(p),
            "wh": self.wh(p),
            "reg": self.reg(p),
            "elem_state": self.elem_state(p),
            "screen_state": self.screen_state(pooled),
        }


def activate(out: dict[str, torch.Tensor]) -> dict[str, torch.Tensor]:
    """Raw logits to the activated outputs of docs/SPEC.md section 4."""
    return {k: F.softplus(v) if k == "wh" else torch.sigmoid(v) for k, v in out.items()}


class UiLensOnnxWrapper(nn.Module):
    def __init__(self, net: UiLensNet) -> None:
        super().__init__()
        self.net = net

    def forward(self, image: torch.Tensor) -> tuple[torch.Tensor, ...]:
        out = activate(self.net(image))
        return tuple(out[name] for name in OUTPUT_NAMES)


def count_parameters(model: nn.Module) -> int:
    return sum(p.numel() for p in model.parameters())
