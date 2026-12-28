# uilens design system: Obsidian Viewfinder

`uilens` is a compiled perception lens for UI. The brand looks like the instrument it is: a precision
viewfinder that locks focus on one thing. This document is the source of truth for launch cards, docs
graphics and any future site. The reference implementation is
[`benchmarks/render-assets.mjs`](./benchmarks/render-assets.mjs).

## Principles

1. **One focal proof.** Each visual has one loupe or one headline number. Everything else is quieter.
2. **Amber means uilens.** If uilens did not detect it, produce it or win it, it is not amber.
3. **Open grid.** Hairlines separate content. No cards, no boxes in boxes, no rounded pills.
4. **Real evidence.** Reticles come from a live lens run or stored labels. Numbers come from `runs/*.json`.

## Color

| Token | Value | Use |
|---|---|---|
| Canvas | `#09090A` | Every background |
| Tonal surface | `#111113` | At most one highlighted band per visual, square corners |
| Hairline | `rgba(255,255,255,0.09)` | Dividers, slider tracks |
| Ruler tick | `rgba(255,255,255,0.22)` | Minor ticks; major ticks go up to `0.55` |
| Primary ink | `#F4F4F0` | Headlines, key values |
| Secondary ink | `#A1A1AA` | Supporting text, baseline values |
| Quiet titanium | `#787880` | Units, notes, indices. Smallest size is 16 px |
| Baseline bar | `#52525B` | Competitor bars and separators, never text |
| **Tungsten amber** | `#F59E0B` | Detections, focal locks, aperture accents, winning metrics |
| Amber highlight | `#FBBF24` | End tick of an amber slider |

There is no second accent. Blue, navy, mint, cyan, purple, gradients and glows are out. State is shown
with line style and ink: solid amber for found, dashed titanium for occluded.

## Typography

- **Display and labels:** `'Helvetica Neue', 'Avenir Next', sans-serif`
- **Telemetry and code:** `'JetBrainsMono Nerd Font', 'JetBrainsMono NF', 'SF Mono', monospace`
- Always `font-variant-numeric: tabular-nums`. Fonts are local; nothing is downloaded.

| Role | Size / weight / tracking (1600 × 900 canvas) |
|---|---|
| Monumental number | 190 / 300 / -0.065em, amber `×` |
| Headline word | 60 / 700 / -0.045em |
| Stat number | 42–104 / 300 / -0.045em, unit at 0.46× in titanium |
| Section title | 27–34 / 600–700 / -0.025em |
| Row label | 20 / 500 / -0.015em |
| Role name | mono 18 |
| Telemetry, notes, code | mono 16, the minimum size |

## Optical grammar

- **Frame:** 1 px corner marks 28 px from the edge, a ruler on top with a tick every 10 px, and an amber
  index at the center. Content lives between x 100–1500 and y 140–816; telemetry sits below.
- **Mark:** a three-blade optical iris whose negative space forms a pointer cursor — two bone-white blades and one tungsten-amber blade (`docs/assets/icon.svg`, light twin `icon-light.svg`, tactile avatar `icon-3d.jpg`) — paired with `uilens` in bold.
- **Aperture rings:** concentric circles and iris blades around the focal point, white at 0.05 opacity.
- **Reticle:** amber L-corners, 1.2 px. On bright screenshots use 1.7 px with a thin carbon edge. Never a full box.
- **Crosshair:** a hairline cross with an open center. If it would cover text, keep only its outer ends.
- **Callout:** a small dot, a 1 px leader line, then mono text outside the image. Leaders never cross text.
- **Loupe:** a circular magnifier with 120 focus ticks. One per visual, on the decisive detection.
- **Slider bar:** 4–6 px on a hairline track with a crisp end tick. Bars share one zero-based linear scale.
- **Ledger:** rows split by hairlines, numbers right-aligned, the uilens column last.

## Screenshots

Desaturate fully so amber is the only color. Light screens also get one uniform tone curve
(slope 1.08, offset -0.30) that lowers the page and keeps the modal readable. Do not retouch content,
move boxes or hide misses.

## Copy

- Titles: `SUBJECT · CLAIM` in mono capitals. Notes are fragments, not sentences.
- Telemetry states the test conditions: hardware, threads, tokenizer, network, training scope.
- Compare fairly. Say when a lens was trained on the app and a baseline was not. uilens does not read text,
  so never present boxes found as equal to labels found. Say "same architecture, separately trained",
  never "one model for everything".

## Building assets

```bash
node benchmarks/render-assets.mjs --all    # 4 cards at 3200×1800 and 2 README banners at 2400×560
```

The README banner is the one asset with a daylight twin, for GitHub's light theme: paper `#F7F6F2`,
ink `#09090A`, rules `rgba(9,9,10,0.10)`, amber `#D97706`. Same geometry, no other colors.

The script makes no external request. It fails and keeps the old PNG if text is under 16 px, overlaps,
leaves the frame, or touches a rule, a screenshot or the loupe. Leader lines are not covered by that check,
so look at every PNG before publishing.
