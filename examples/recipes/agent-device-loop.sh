#!/usr/bin/env bash
#
# One mobile QA step: screenshot -> uilens -> press.
#
#   agent-device open MyApp
#   LENS_DIR=runs/my-mobile-lens examples/recipes/agent-device-loop.sh modal_close
#
# It presses only when exactly one enabled element has the role. Exit codes:
#   0  pressed
#   3  not pressed, the lens is unsure or several elements match: send the screenshot to a VLM
#   1  not pressed, the role is missing or disabled, or something failed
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
observation=$(node "$ROOT/packages/runtime/dist/cli.js" observe "$SHOT_PATH" --lens "$LENS_DIR" --format json)
t2=$(now_ms)

# 3. Decide: print the summary to stderr and one point to stdout, or refuse with an exit code.
point=$(ROOT="$ROOT" ROLE="$ROLE" COORD_SCALE="$COORD_SCALE" SHOT_PATH="$SHOT_PATH" \
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const { ROOT, ROLE: role, COORD_SCALE, SHOT_PATH } = process.env;
    const runtime = pathToFileURL(`${ROOT}/packages/runtime/dist/index.js`).href;
    const { formatCompactSummary, selectTarget } = await import(runtime);

    const refuse = (code, message) => {
      console.error(message);
      process.exit(code);
    };
    const unsure = (why) =>
      refuse(3, `FALLBACK: ${why}. Send ${SHOT_PATH} to your VLM, then label it for the next re-compile.`);

    const main = JSON.parse(readFileSync(0, "utf8"));
    console.error(formatCompactSummary(main, { boxes: false }) + "\n");

    // Never press on a weak reading, from the lens or its sub-lens.
    if (main.subLensError) unsure(`the sub-lens failed (${main.subLensError})`);
    const lenses = main.subLensResult ? [main, main.subLensResult] : [main];
    const weak = lenses.find((lens) => lens.needsFallback);
    if (weak) unsure(`${weak.lens.name} is unsure (${weak.fallbackReasons.join(", ")})`);

    // Search both lenses at once, so a match in each counts as ambiguous.
    const { element, reason } = selectTarget(
      {
        elements: lenses.flatMap((lens) => lens.elements),
        truncated: lenses.flatMap((lens) => lens.truncated ?? []),
      },
      { role },
    );
    if (!element && reason.startsWith("missing_")) refuse(1, `No "${role}" on this screen.`);
    if (!element) unsure(`more than one "${role}" (${reason})`);
    if (element.states.includes("disabled")) refuse(1, `"${role}" is disabled.`);

    const scale = Number(COORD_SCALE);
    if (!(scale > 0)) refuse(1, "COORD_SCALE must be a positive number.");
    console.log(...element.center.map((v) => Math.round(v / scale)));
  ' <<<"$observation")
read -r x y <<<"$point"

echo "screenshot  $((t1 - t0)) ms  (device I/O)"
echo "observe     $((t2 - t1)) ms  (CLI total, mostly Node startup and model loading)"

# 4. I/O: press it.
t3=$(now_ms)
agent-device press "$x" "$y"
t4=$(now_ms)
echo "press       $((t4 - t3)) ms  (device I/O, $ROLE at $x,$y)"
