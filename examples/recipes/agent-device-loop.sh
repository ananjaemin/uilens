#!/usr/bin/env bash
#
# One mobile QA step: screenshot -> uilens -> press.
#
#   agent-device open MyApp
#   LENS_DIR=runs/my-mobile-lens examples/recipes/agent-device-loop.sh modal_close
#
# Exit codes: 0 pressed, 3 the lens is unsure (send the screenshot to a VLM), 1 anything else.
#
# LENS_DIR      A lens compiled from your own app. The demo lenses only know the demo apps.
# COORD_SCALE   Screenshot pixels per press unit, default 1. iOS simulator screenshots are already
#               in points. If your device saves screenshots at a higher density, set it (e.g. 3).
# SHOT_PATH     Where to keep the screenshot, default runs/agent-device-screen.png.
#
# Where the time goes: ~25 ms is one inference with the lens already loaded. This script starts
# a new CLI per step, which adds Node startup and model loading. For long loops, keep the lens
# loaded with the MCP server or UiLensEngine. Device I/O is usually the largest part either way.

set -euo pipefail

ROLE="${1:?Usage: LENS_DIR=<dir> agent-device-loop.sh <role>   e.g. button, modal_close}"
LENS_DIR="${LENS_DIR:?Set LENS_DIR to a lens compiled from your app}"
COORD_SCALE="${COORD_SCALE:-1}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SHOT_PATH="${SHOT_PATH:-$ROOT/runs/agent-device-screen.png}"

now_ms() { perl -MTime::HiRes=time -e 'printf "%d", time * 1000'; }

mkdir -p "$(dirname "$SHOT_PATH")"

# 1. I/O: take a screenshot.
t0=$(now_ms)
agent-device screenshot "$SHOT_PATH" >/dev/null
t1=$(now_ms)

# 2. Perception: local CPU, no LLM tokens.
summary=$(node "$ROOT/packages/runtime/dist/cli.js" observe "$SHOT_PATH" --lens "$LENS_DIR" --no-boxes)
t2=$(now_ms)
inference_ms=$(sed -n 's/^latency_ms: //p' <<<"$summary")

echo "$summary"
echo
echo "screenshot  $((t1 - t0)) ms  (device I/O)"
echo "observe     $((t2 - t1)) ms  (CLI total, of which the lens took $inference_ms ms)"

# 3. Fallback: never press on a weak reading, from the lens or its sub-lens.
if grep -Eq '^ *needs_fallback: true$' <<<"$summary"; then
  echo "FALLBACK: the lens is unsure. Send $SHOT_PATH to your VLM, then label it for the next re-compile." >&2
  exit 3
fi

# 4. Decide: elements are sorted by score, so the first match is the most confident one.
#    Line format: "  - e3 modal_close [states] @(867,234) 0.84"
point=$(sed -nE "s/^ *- e[0-9]+ ${ROLE} .*@\(([0-9]+),([0-9]+)\).*/\1 \2/p" <<<"$summary" | head -n 1)
if [[ -z "$point" ]]; then
  echo "No '$ROLE' on this screen." >&2
  exit 1
fi
read -r x y < <(awk -v s="$COORD_SCALE" '{ printf "%.0f %.0f\n", $1 / s, $2 / s }' <<<"$point")

# 5. I/O: press it.
t3=$(now_ms)
agent-device press "$x" "$y"
t4=$(now_ms)
echo "press       $((t4 - t3)) ms  (device I/O, $ROLE at $x,$y)"
