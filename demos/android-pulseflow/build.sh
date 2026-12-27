#!/usr/bin/env bash
# Build the PulseFlow WebView APK with the Android SDK command-line tools only (no Gradle).
# Usage: bash demos/android-pulseflow/build.sh [output.apk]   (default: runs/pulseflow-mobile.apk)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD="$HERE/build"
OUT="${1:-$REPO/runs/pulseflow-mobile.apk}"

die() { echo "error: $*" >&2; exit 1; }

# --- Android SDK: newest stable build-tools and newest platform that has an android.jar
SDK=""
for dir in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
  if [ -n "$dir" ] && [ -d "$dir/build-tools" ] && [ -d "$dir/platforms" ]; then SDK="$dir"; break; fi
done
[ -n "$SDK" ] || die "Android SDK not found; set ANDROID_HOME"

TOOLS_VERSION="$(ls "$SDK/build-tools" | grep -E '^[0-9]+(\.[0-9]+)*$' | sort -V | tail -n 1 || true)"
[ -n "$TOOLS_VERSION" ] || die "no build-tools installed in $SDK"
TOOLS="$SDK/build-tools/$TOOLS_VERSION"

PLATFORM="$(for jar in "$SDK"/platforms/android-*/android.jar; do
  if [ -f "$jar" ]; then basename "$(dirname "$jar")"; fi
done | grep -E '^android-[0-9]+(\.[0-9]+)*$' | sort -V | tail -n 1 || true)"
[ -n "$PLATFORM" ] || die "no platforms/android-* installed in $SDK"
ANDROID_JAR="$SDK/platforms/$PLATFORM/android.jar"

# --- JDK: JAVA_HOME, then PATH, then the newest asdf install (its shims fail when no version is set)
if [ -n "${JAVA_HOME:-}" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
if ! javac -version >/dev/null 2>&1 && command -v asdf >/dev/null 2>&1; then
  ASDF_JAVA_VERSION="$(asdf list java 2>/dev/null | tr -d ' *' | sort -V | tail -n 1 || true)"
  export ASDF_JAVA_VERSION
fi
javac -version >/dev/null 2>&1 || die "no working JDK found; set JAVA_HOME"

echo "build-tools $TOOLS_VERSION, $PLATFORM, $(javac -version 2>&1)"

# The keystore stays in build/ so rebuilds keep one signature and can be installed over each other.
rm -rf "$BUILD/classes" "$BUILD/dex"
mkdir -p "$BUILD/classes" "$BUILD/dex" "$(dirname "$OUT")"

# --- Resources and manifest
"$TOOLS/aapt2" compile --dir "$HERE/res" -o "$BUILD/res.zip"
"$TOOLS/aapt2" link -I "$ANDROID_JAR" --manifest "$HERE/AndroidManifest.xml" \
  -o "$BUILD/unaligned.apk" "$BUILD/res.zip"

# --- Java -> dex
find "$HERE/src" -name '*.java' -exec \
  javac --release 11 -encoding UTF-8 -Xlint:all -classpath "$ANDROID_JAR" -d "$BUILD/classes" {} +
find "$BUILD/classes" -name '*.class' -exec \
  "$TOOLS/d8" --release --min-api 26 --lib "$ANDROID_JAR" --output "$BUILD/dex" {} +

# --- Package, align, sign
(cd "$BUILD/dex" && zip -q -X "$BUILD/unaligned.apk" classes.dex)
"$TOOLS/zipalign" -f -p 4 "$BUILD/unaligned.apk" "$BUILD/aligned.apk"

if [ ! -f "$BUILD/debug.keystore" ]; then
  keytool -genkeypair -keystore "$BUILD/debug.keystore" -storetype PKCS12 \
    -storepass android -keypass android -alias debug -dname "CN=Local Debug" \
    -keyalg RSA -keysize 2048 -validity 10000 >/dev/null 2>&1 || die "keytool failed"
fi
"$TOOLS/apksigner" sign --ks "$BUILD/debug.keystore" --ks-pass pass:android \
  --v4-signing-enabled false --out "$OUT" "$BUILD/aligned.apk"

# --- Verify
"$TOOLS/zipalign" -c -p 4 "$OUT"
"$TOOLS/apksigner" verify --verbose "$OUT"
"$TOOLS/aapt2" dump badging "$OUT" | grep -E '^(package|minSdkVersion|targetSdkVersion|launchable-activity)'
echo "built $OUT ($(wc -c < "$OUT" | tr -d ' ') bytes)"
