"""Training losses on raw logits."""

from __future__ import annotations

import torch
import torch.nn.functional as F
from torch import nn

from .presets import ELEM_STATES

RARE_POS_WEIGHT = {"loading_inline": 4.0, "occluded_behind_modal": 3.0}
LOSS_WEIGHTS = {"hm": 1.0, "wh": 0.1, "reg": 1.0, "elem_state": 1.0, "screen_state": 1.0}


def focal_loss(logits: torch.Tensor, target: torch.Tensor, alpha=2, beta=4) -> torch.Tensor:
    """CornerNet/CenterNet penalty-reduced focal loss, normalized by the number of centers."""
    p = torch.sigmoid(logits)
    pos = (target == 1).float()
    pos_loss = -((1 - p) ** alpha) * F.logsigmoid(logits) * pos
    neg_loss = -((1 - target) ** beta) * p**alpha * F.logsigmoid(-logits) * (1 - pos)
    return (pos_loss.sum() + neg_loss.sum()) / pos.sum().clamp(min=1)


class UiLensLoss(nn.Module):
    def __init__(self, elem_states: list[str] = ELEM_STATES) -> None:
        super().__init__()
        weight = torch.tensor([RARE_POS_WEIGHT.get(s, 2.0) for s in elem_states])
        self.register_buffer("elem_pos_weight", weight.view(1, -1, 1, 1))

    def forward(
        self, out: dict[str, torch.Tensor], target: dict[str, torch.Tensor]
    ) -> dict[str, torch.Tensor]:
        mask = target["mask"]  # [B, 1, H, W], 1 at object centers

        def at_centers(loss: torch.Tensor) -> torch.Tensor:
            return (loss * mask).sum() / (mask.sum().clamp(min=1) * loss.shape[1])

        losses = {
            "hm": focal_loss(out["hm"], target["hm"]),
            "wh": at_centers((F.softplus(out["wh"]) - target["wh"]).abs()),
            "reg": at_centers((torch.sigmoid(out["reg"]) - target["reg"]).abs()),
            "elem_state": at_centers(
                F.binary_cross_entropy_with_logits(
                    out["elem_state"],
                    target["elem_state"],
                    pos_weight=self.elem_pos_weight,
                    reduction="none",
                )
            ),
            "screen_state": F.binary_cross_entropy_with_logits(
                out["screen_state"], target["screen_state"]
            ),
        }
        losses["total"] = sum(LOSS_WEIGHTS[k] * v for k, v in losses.items())
        return losses
