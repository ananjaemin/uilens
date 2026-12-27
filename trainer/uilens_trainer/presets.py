"""Label vocabularies and the ``lens.json`` manifest (docs/SPEC.md sections 2 and 4)."""

from __future__ import annotations

from typing import Any

ELEM_STATES = ["disabled", "active_selected", "loading_inline", "occluded_behind_modal"]
SCREEN_STATES = [
    "modal_dimmed",
    "toast_visible",
    "loading_global",
    "error_banner",
    "embedded_canvas",
    "empty_state",
]

WEBAPP_ROLES = [
    "button",
    "icon_button",
    "link",
    "text_input",
    "checkbox_toggle",
    "tab",
    "menu_item",
    "card",
    "modal_close",
    "badge_chip",
    "toast",
    "spinner",
]
CANVAS_NODETRAIL_ROLES = [f"node_{i}" for i in range(1, 11)] + ["node_visited", "action_button"]
# Wayfare with ?mode=clean (demos/map-booking). One role per control, so a lens can follow a fixed
# tap order. Its frames only use "active_selected" (already set) and "embedded_canvas".
WAYFARE_CLEAN_ROLES = [
    "pin_pickup",
    "pin_dropoff",
    "pin_stop",
    "tier_wayfarex",
    "tier_comfort",
    "tier_black",
    "chip_curbside",
    "chip_quiet",
    "chip_bag",
    "toggle_priority",
    "btn_confirm",
]

PRESETS: dict[str, dict[str, Any]] = {
    "webapp": {"roles": WEBAPP_ROLES, "rare_aug": True},
    "canvas-nodetrail": {"roles": CANVAS_NODETRAIL_ROLES, "rare_aug": False},
    "wayfare_clean": {"roles": WAYFARE_CLEAN_ROLES, "rare_aug": False},
}

INPUT_STRIDE = 32
OUTPUT_STRIDE = 4


def build_manifest(
    name: str,
    roles: list[str],
    elem_states: list[str] = ELEM_STATES,
    screen_states: list[str] = SCREEN_STATES,
    max_side: int = 640,
    version: str = "0.1.0",
    sub_lenses: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "name": name,
        "version": version,
        "maxSide": max_side,
        "inputStride": INPUT_STRIDE,
        "outputStride": OUTPUT_STRIDE,
        "defaultThreshold": 0.35,
        "screenStateThreshold": 0.5,
        "elemStateThreshold": 0.5,
        "suppressOccluded": True,
        "roles": list(roles),
        "elemStates": list(elem_states),
        "screenStates": list(screen_states),
        "subLenses": list(sub_lenses or []),
    }
