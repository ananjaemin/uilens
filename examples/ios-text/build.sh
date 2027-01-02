#!/usr/bin/env bash
# Build the demo app for the iOS Simulator with the Xcode command-line tools only (no project file).
# Usage: bash examples/ios-text/build.sh LENS.mlpackage LENS_DIR [OUTPUT.app]   (default: runs/UiLensText.app)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
[ $# -ge 2 ] || { sed -n '2,3p' "$0" >&2; exit 2; }
MODEL="$1" LENS_DIR="$2" OUT="${3:-$REPO/runs/UiLensText.app}"
[[ "$OUT" == *.app ]] || { echo "error: the output must end in .app" >&2; exit 2; }

BUILD="$(mktemp -d)"
trap 'rm -rf "$BUILD"' EXIT
APP="$BUILD/UiLensText.app"
mkdir -p "$APP/Wayfare"

xcrun -sdk iphonesimulator swiftc -O -swift-version 5 -parse-as-library -enable-bare-slash-regex -target "$(uname -m)-apple-ios18.0-simulator" \
  -o "$APP/UiLensText" "$HERE"/Sources/*.swift
cp -R "$MODEL" "$BUILD/Lens.mlpackage"
xcrun coremlcompiler compile "$BUILD/Lens.mlpackage" "$APP" >/dev/null
cp "$LENS_DIR/lens.json" "$APP/"
cp "$REPO"/demos/map-booking/public/{index.html,app.js} "$APP/Wayfare/"
cp "$HERE/Info.plist" "$APP/"
codesign --force --sign - "$APP"

mkdir -p "$(dirname "$OUT")"
rm -rf "$OUT"
mv "$APP" "$OUT"
echo "built $OUT ($(du -sh "$OUT" | cut -f1 | tr -d ' '))"
