#!/usr/bin/env bash
# Offline adapter verification target (NOT SHIPPED, not linked, not in any
# Package.swift). It compiles the REAL `TrackFileLoader.swift` and
# `NetworkMonitor.swift` on a Linux host by providing stub modules for the exact
# Apple symbols those files use, and then RUNS the real loader through the
# offline start path in `Cases/main.swift`.
#
#   ./verify.sh               # type-check + SILGen + run the runtime cases
#   ./verify.sh --self-test   # also prove the harness can FAIL (two ways)
#
# Needs a Linux Swift toolchain on PATH (or SWIFT=/path/to/swift).
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
SWIFT="${SWIFT:-swift}"
IOS="$REPO/native/BackgroundAudio/ios"
CORE="$REPO/native/BackgroundAudioCore"
NOISE='no version information available'   # WSL toolchain libxml2 note
GUARD='guard localURL(for: track) == nil else { return false }'
# The ONE serve predicate's call in the durable branch. Reverting it is how the
# "a stored record outranks the bytes" ordering comes back.
GATE='if ServeGate.mayServe(size: size, recorded: size, served: .raw, announcedBytes: announcedBytes) {'

fail() { echo "FAIL: $*" >&2; exit 1; }

command -v "$SWIFT" >/dev/null 2>&1 || fail "no swift on PATH (set SWIFT=...)"
[ -f "$IOS/TrackFileLoader.swift" ] || fail "missing $IOS/TrackFileLoader.swift"
grep -qF "$GUARD" "$IOS/TrackFileLoader.swift" \
  || fail "the start-ordering guard is missing from streamDecision (was it reverted?)"
grep -qF "$GATE" "$IOS/TrackFileLoader.swift" \
  || fail "the serve-gate call is missing from servableFile (was it reverted?)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "== 1/5 build the pure core module (from its real sources, in temp)"
# The core is compiled as a shared module here rather than through SPM: `swift
# build` emits no archive for a library product that nothing links, and the
# adapters need `import BackgroundAudioCore`. Same sources, same module name.
CORE_MODS="$WORK/coremods"; mkdir -p "$CORE_MODS"
"$SWIFT"c -emit-library -emit-module -module-name BackgroundAudioCore \
  -emit-module-path "$CORE_MODS/BackgroundAudioCore.swiftmodule" \
  "$CORE"/Sources/Core/*.swift -o "$CORE_MODS/libBackgroundAudioCore.so" \
  >"$WORK/core.log" 2>&1 || {
  grep -v "$NOISE" "$WORK/core.log" | tail -20; fail "core module build"; }
CORE_INC="$CORE_MODS"
CORE_LIB_DIR="$CORE_MODS"

compile_stubs() { # $1 = stub dir, $2 = module out dir
  mkdir -p "$2"
  for m in AVFoundation Accelerate Network; do
    # A library, not just a module: type-checking needs only the .swiftmodule,
    # but the runtime cases must LINK these symbols.
    "$SWIFT"c -emit-library -emit-module -module-name "$m" \
      -emit-module-path "$2/$m.swiftmodule" "$1/$m.swift" \
      -o "$2/lib$m.so" >"$WORK/stub-$m.log" 2>&1 || {
        grep -v "$NOISE" "$WORK/stub-$m.log" | tail -10; fail "stub module $m"; }
  done
}

typecheck() { # $1 = stub dir, $2 = module out dir, $3 = log
  "$SWIFT"c -typecheck -I "$2" -I "$CORE_INC" \
    "$IOS/TrackFileLoader.swift" "$IOS/NetworkMonitor.swift" \
    "$HERE/Stubs/PluginSupport.swift" 2>&1 | grep -v "$NOISE" > "$3"
  grep -c 'error:' "$3"
}

build_cases() { # $1 = loader source, $2 = executable, $3 = label
  "$SWIFT"c -Onone -I "$WORK/mods" -I "$CORE_INC" \
    "$1" "$IOS/NetworkMonitor.swift" "$HERE/Stubs/PluginSupport.swift" \
    "$HERE/Cases/main.swift" \
    -L "$CORE_LIB_DIR" -L "$WORK/mods" \
    -lBackgroundAudioCore -lAVFoundation -lAccelerate -lNetwork \
    -Xlinker -rpath -Xlinker "$CORE_LIB_DIR" \
    -Xlinker -rpath -Xlinker "$WORK/mods" -o "$2" 2>&1 \
    | grep -v "$NOISE" > "$WORK/build-$3.log"
  [ -x "$2" ] || { tail -20 "$WORK/build-$3.log"; fail "runtime cases did not link ($3)"; }
}

# Every run gets its own home so the loader's Application Support directory and
# UserDefaults start empty (the loader reads a durable manifest at init).
run_cases() { # $1 = executable, $2 = label
  local home="$WORK/home-$2"
  mkdir -p "$home"
  HOME="$home" XDG_DATA_HOME="$home/.local/share" XDG_CONFIG_HOME="$home/.config" \
    LD_LIBRARY_PATH="$CORE_LIB_DIR" "$1" 2>&1 | grep -v "$NOISE" > "$WORK/run-$2.log"
  echo "${PIPESTATUS[0]}"
}

echo "== 2/5 compile the stub modules"
compile_stubs "$HERE/Stubs" "$WORK/mods"

echo "== 3/5 type-check the REAL adapters"
errors="$(typecheck "$HERE/Stubs" "$WORK/mods" "$WORK/tc.log")"
warnings="$(grep -c 'warning:' "$WORK/tc.log")"
grep 'error:' "$WORK/tc.log" | head -20
echo "   errors=$errors warnings=$warnings"
[ "$errors" = "0" ] || fail "type-check of the real adapters"

echo "== 4/5 SILGen the REAL adapters (type checking + SIL generation)"
"$SWIFT"c -emit-silgen -I "$WORK/mods" -I "$CORE_INC" \
  "$IOS/TrackFileLoader.swift" "$IOS/NetworkMonitor.swift" \
  "$HERE/Stubs/PluginSupport.swift" >"$WORK/sil.log" 2> "$WORK/sil.err" \
  || { grep -v "$NOISE" "$WORK/sil.err" | tail -20; fail "SILGen"; }

echo "== 5/5 run the offline start cases against the REAL loader"
build_cases "$IOS/TrackFileLoader.swift" "$WORK/cases" real
status="$(run_cases "$WORK/cases" real)"
cat "$WORK/run-real.log"
[ "$status" = "0" ] || fail "offline start cases"

echo
echo "PASS: adapters compile, and the real loader serves offline downloaded rows"
echo "      from disk through BOTH call sites while an absent row fails once."

if [ "${1:-}" = "--self-test" ]; then
  echo
  echo "== self-test 1: a wrong stub MUST break the build"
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

  echo "== self-test 2: the REVERTED start ordering MUST fail the runtime cases"
  mkdir -p "$WORK/reverted"
  # The pre-2026-12-12g gate: streamDecision answered stream eligibility only, so
  # a downloaded row opened a network writer and died -1009. Reproduce it by
  # deleting exactly that one guard from a COPY of the real file.
  sed "s|$GUARD|// reverted by --self-test|" "$IOS/TrackFileLoader.swift" \
    > "$WORK/reverted/TrackFileLoader.swift"
  grep -qF "$GUARD" "$WORK/reverted/TrackFileLoader.swift" \
    && fail "self-test could not revert the guard"
  build_cases "$WORK/reverted/TrackFileLoader.swift" "$WORK/cases-reverted" reverted
  reverted_status="$(run_cases "$WORK/cases-reverted" reverted)"
  cat "$WORK/run-reverted.log"
  [ "$reverted_status" != "0" ] \
    || fail "the reverted ordering PASSED — the runtime cases prove nothing"
  grep -q "REVERTED-ORDERING" "$WORK/run-reverted.log" \
    || fail "the reverted run did not show the dump's failure"
  echo "   reverted ordering fails the cases, with the dump's -1009 (expected). OK"

  echo "== self-test 3: a stored RECORD that outranks the bytes MUST fail the cases"
  mkdir -p "$WORK/record"
  # The durable branch returns the manifest's file without asking the gate, i.e.
  # the download row outranks the evidence again (2026-12-12i's defect).
  sed "s|$GATE|if true { // reverted by --self-test|" "$IOS/TrackFileLoader.swift" \
    > "$WORK/record/TrackFileLoader.swift"
  grep -qF "$GATE" "$WORK/record/TrackFileLoader.swift" \
    && fail "self-test could not revert the serve gate"
  build_cases "$WORK/record/TrackFileLoader.swift" "$WORK/cases-record" record
  record_status="$(run_cases "$WORK/cases-record" record)"
  cat "$WORK/run-record.log"
  [ "$record_status" != "0" ] \
    || fail "the record-over-bytes ordering PASSED — the case proves nothing"
  grep -q "FAIL a ready row with an undersized file is never claimed" "$WORK/run-record.log" \
    || fail "the reverted run did not name the record-over-bytes case"
  echo "   record-over-bytes fails its named case (expected). OK"

  echo
  echo "PASS (self-test): the harness fails on a wrong stub, on the reverted ordering,"
  echo "      and on a stored record outranking the bytes."
fi
