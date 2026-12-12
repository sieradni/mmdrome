#!/usr/bin/env bash
# Offline adapter verification target (NOT SHIPPED, not linked, not in any
# Package.swift). It type-checks the REAL `TrackFileLoader.swift` and
# `NetworkMonitor.swift` on a Linux host by providing stub modules for the exact
# Apple symbols those files use. Run it after any edit to either file.
#
#   ./verify.sh              # type-check + SILGen the real sources
#   ./verify.sh --self-test  # prove the harness fails when a stub is wrong
#
# Needs a Linux Swift toolchain on PATH (or SWIFT=/path/to/swift).
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
SWIFT="${SWIFT:-swift}"
IOS="$REPO/native/BackgroundAudio/ios"
CORE="$REPO/native/BackgroundAudioCore"
NOISE='no version information available'   # WSL toolchain libxml2 note

fail() { echo "FAIL: $*" >&2; exit 1; }

command -v "$SWIFT" >/dev/null 2>&1 || fail "no swift on PATH (set SWIFT=...)"
[ -f "$IOS/TrackFileLoader.swift" ] || fail "missing $IOS/TrackFileLoader.swift"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "== 1/4 build the pure core (the adapters import it; built in temp, no repo .build)"
cp -r "$CORE" "$WORK/core"; rm -rf "$WORK/core/.build"
(cd "$WORK/core" && "$SWIFT" build >"$WORK/core.log" 2>&1) || {
  grep -v "$NOISE" "$WORK/core.log" | tail -20; fail "core build"; }
CORE_INC="$(dirname "$(find "$WORK/core/.build" -name 'BackgroundAudioCore.swiftmodule' | head -1)")"
[ -n "$CORE_INC" ] || fail "core module not found"

compile_stubs() { # $1 = stub dir, $2 = module out dir
  mkdir -p "$2"
  for m in AVFoundation Accelerate Network; do
    "$SWIFT"c -emit-module -module-name "$m" \
      -emit-module-path "$2/$m.swiftmodule" "$1/$m.swift" \
      >"$WORK/stub-$m.log" 2>&1 || {
        grep -v "$NOISE" "$WORK/stub-$m.log" | tail -10; fail "stub module $m"; }
  done
}

typecheck() { # $1 = stub dir, $2 = module out dir, $3 = log
  "$SWIFT"c -typecheck -I "$2" -I "$CORE_INC" \
    "$IOS/TrackFileLoader.swift" "$IOS/NetworkMonitor.swift" \
    "$HERE/Stubs/PluginSupport.swift" 2>&1 | grep -v "$NOISE" > "$3"
  grep -c 'error:' "$3"
}

if [ "${1:-}" = "--self-test" ]; then
  echo "== self-test: a wrong stub MUST break the build"
  mkdir -p "$WORK/bad"
  cp "$HERE"/Stubs/*.swift "$WORK/bad/"
  # Rename the member the real file calls. The stub still compiles; the real
  # file must not. That is the only way to prove this harness has teeth.
  sed -i 's|public let length: AVAudioFramePosition|public let frameLength: AVAudioFramePosition|; s|        length = 0|        frameLength = 0|' \
    "$WORK/bad/AVFoundation.swift"
  compile_stubs "$WORK/bad" "$WORK/badmods" || fail "the renamed stub must still compile"
  n="$(typecheck "$WORK/bad" "$WORK/badmods" "$WORK/bad.log")"
  [ "$n" -gt 0 ] || fail "self-test did not fail — the harness proves nothing"
  echo "   harness detects a wrong stub: $n errors (expected). OK"
  exit 0
fi

echo "== 2/4 compile the stub modules"
compile_stubs "$HERE/Stubs" "$WORK/mods"

echo "== 3/4 type-check the REAL adapters"
errors="$(typecheck "$HERE/Stubs" "$WORK/mods" "$WORK/tc.log")"
warnings="$(grep -c 'warning:' "$WORK/tc.log")"
grep 'error:' "$WORK/tc.log" | head -20
echo "   errors=$errors warnings=$warnings"
[ "$errors" = "0" ] || fail "type-check of the real adapters"

echo "== 4/4 SILGen the REAL adapters (type checking + SIL generation)"
"$SWIFT"c -emit-silgen -I "$WORK/mods" -I "$CORE_INC" \
  "$IOS/TrackFileLoader.swift" "$IOS/NetworkMonitor.swift" \
  "$HERE/Stubs/PluginSupport.swift" >"$WORK/sil.log" 2>"$WORK/sil.err" \
  || { grep -v "$NOISE" "$WORK/sil.err" | tail -20; fail "SILGen"; }

echo "PASS: TrackFileLoader.swift + NetworkMonitor.swift are type-checked here."
