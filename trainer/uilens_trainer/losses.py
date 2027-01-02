"""Training losses on raw logits."""

from __future__ import annotations

import torch
import torch.nn.functional as F
from torch import nn

from .presets import ELEM_STATES

RARE_POS_WEIGHT = {"loading_inline": 4.0, "occluded_behind_modal": 3.0}
LOSS_WEIGHTS = {"hm": 1.0, "wh": 0.1, "reg": 1.0, "elem_state": 1.0, "screen_state": 1.0}


FOCAL_DENOMS = ("pos", "batch")


def focal_loss(
    logits: torch.Tensor, target: torch.Tensor, alpha=2, beta=4, denom: str = "batch"
) -> torch.Tensor:
    """CornerNet/CenterNet penalty-reduced focal loss, normalized by the number of centers.

    The default ``denom="batch"`` divides by at least the batch size, so that a batch of (nearly)
    empty frames does not weigh its background more than other batches do. ``"pos"`` divides by the
    number of centers alone.
    """
    if denom not in FOCAL_DENOMS:
        raise ValueError(f"unknown focal denominator: {denom}")
    p = torch.sigmoid(logits)
    pos = (target == 1).float()
    pos_loss = -((1 - p) ** alpha) * F.logsigmoid(logits) * pos
    neg_loss = -((1 - target) ** beta) * p**alpha * F.logsigmoid(-logits) * (1 - pos)
    floor = max(logits.shape[0], 1) if denom == "batch" else 1
    return (pos_loss.sum() + neg_loss.sum()) / pos.sum().clamp(min=floor)


def masked_giou_loss(
    wh: torch.Tensor,
    reg: torch.Tensor,
    target_wh: torch.Tensor,
    target_reg: torch.Tensor,
    mask: torch.Tensor,
) -> torch.Tensor:
    """Mean ``1 - GIoU`` at object centers, for sizes and center offsets in output cells.

    Both boxes of a cell are relative to that cell. Shapes stay static: indexing with the mask
    would make the CPU wait for the GPU.
    """
    dtype = torch.promote_types(
        torch.result_type(wh, target_wh),
        torch.promote_types(torch.result_type(reg, target_reg), torch.float32),
    )
    wh, reg = wh.to(dtype), reg.to(dtype)
    target_wh, target_reg, mask = target_wh.to(dtype), target_reg.to(dtype), mask.to(dtype)
    lo, hi = reg - 0.5 * wh, reg + 0.5 * wh
    gt_lo, gt_hi = target_reg - 0.5 * target_wh, target_reg + 0.5 * target_wh
    inter_wh = (torch.minimum(hi, gt_hi) - torch.maximum(lo, gt_lo)).clamp_min(0)
    cover_wh = torch.maximum(hi, gt_hi) - torch.minimum(lo, gt_lo)
    inter = inter_wh.prod(dim=1, keepdim=True)
    union = wh.prod(dim=1, keepdim=True) + target_wh.prod(dim=1, keepdim=True) - inter
    cover = cover_wh.prod(dim=1, keepdim=True)
    giou_map = (1.0 - inter / union.clamp_min(1e-6)) + (
        (cover - union).clamp_min(0) / cover.clamp_min(1e-6)
    )
    return (giou_map * mask).sum() / mask.sum().clamp_min(1)


class UiLensLoss(nn.Module):
    """The ``giou`` loss is computed and reported only when ``giou_weight`` is positive.

    ``state_losses=False`` leaves out both state heads, for data whose states are not labeled.
    """

    def __init__(
        self,
        elem_states: list[str] = ELEM_STATES,
        giou_weight: float = 1.0,
        focal_denom: str = "batch",
        state_losses: bool = True,
    ) -> None:
        super().__init__()
        if focal_denom not in FOCAL_DENOMS:
            raise ValueError(f"unknown focal denominator: {focal_denom}")
        self.giou_weight = giou_weight
        self.focal_denom = focal_denom
        self.state_losses = state_losses
        weight = torch.tensor([RARE_POS_WEIGHT.get(s, 2.0) for s in elem_states])
        self.register_buffer("elem_pos_weight", weight.view(1, -1, 1, 1))

    def forward(
        self, out: dict[str, torch.Tensor], target: dict[str, torch.Tensor]
    ) -> dict[str, torch.Tensor]:
        mask = target["mask"]  # [B, 1, H, W], 1 at object centers

        def at_centers(loss: torch.Tensor) -> torch.Tensor:
            return (loss * mask).sum() / (mask.sum().clamp(min=1) * loss.shape[1])

        # Box areas need full precision, also under autocast.
        wh, reg = F.softplus(out["wh"].float()), torch.sigmoid(out["reg"].float())
        losses = {
            "hm": focal_loss(out["hm"], target["hm"], denom=self.focal_denom),
            "wh": at_centers((wh - target["wh"]).abs()),
            "reg": at_centers((reg - target["reg"]).abs()),
        }
        if self.state_losses:
            losses["elem_state"] = at_centers(
                F.binary_cross_entropy_with_logits(
                    out["elem_state"],
                    target["elem_state"],
                    pos_weight=self.elem_pos_weight,
                    reduction="none",
                )
            )
            losses["screen_state"] = F.binary_cross_entropy_with_logits(
                out["screen_state"], target["screen_state"]
            )
        total = sum(LOSS_WEIGHTS[k] * v for k, v in losses.items())
        if self.giou_weight > 0:
            losses["giou"] = masked_giou_loss(
                wh, reg, target["wh"].float(), target["reg"].float(), mask.float()
            )
            total = total + self.giou_weight * losses["giou"]
        losses["total"] = total
        return losses
