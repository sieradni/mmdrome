# Offline adapter verification target

Not shipped. Not linked into the app. Not part of any `Package.swift`.

It exists for two reasons:

1. `native/BackgroundAudio/ios/TrackFileLoader.swift` and `NetworkMonitor.swift`
   only ever compiled inside Xcode, so a change to them could not be checked on
   this machine. This target compiles those two files **as they are** against
   small stub modules for the Apple symbols they use.
2. The 2026-12-12 dump showed an ORDER bug that type-checking cannot see: the
   engine asked "can this stream?" before the loader was asked "is the file
   here?". `Cases/main.swift` therefore **runs** the real loader through the
   same calls the two engine call sites make.

## Run it

```bash
# needs a Linux Swift toolchain (tested: 6.2.1 on Ubuntu 26.04)
bash native/OfflineVerify/verify.sh
bash native/OfflineVerify/verify.sh --self-test   # proves the harness can fail
```

Green means: `swiftc -typecheck` found 0 errors, `-emit-silgen` succeeded, and
every runtime case in `Cases/main.swift` passed against the real loader.

## The runtime cases

The device state is the dump's: no route (set through the real
`NetworkMonitor.noteTransferFailure` latch, not a flag), a durable download on
disk, a corrupt durable file, and rows with no bytes.

| Case | Call order (the engine's) | Asserted |
| --- | --- | --- |
| 0 | boot probe | the probe counts the downloaded row, does not claim a row with no bytes, and does not claim a durable file the serve gate rejects |
| A | `loadAndStart`: `streamDecision` → `prefetch` | the gate says NO; the durable file is the source; no writer; no error; no -1009 |
| B | `retryActiveLoad`: fresh connection → `streamDecision` → `prefetch` | the same file, the same answer, and no request was issued |
| C | no bytes, no route | one refusal in <100 ms with the `-1009` identity, no writer, and `AudioResponsePolicy.stopsQueue` is false |
| D | a row with no bytes | the no-route error is the ONLY skip evidence, and the probe never claimed that row |
| E | a `ready` row whose file is undersized | never claimed, refused by the ONE serve predicate, `hasLocalURL` false, the bad copy pruned, a fresh probe still refuses, the start gate takes the transfer path, a real play attempt delivers nothing and still gets the `-1009` identity |

Case E is the defect this pass closed: a stored download RECORD made JS claim,
probe and engage a row whose bytes the loader prunes, so every queue pass cost a
`-1009`, a pause and a skip. With the record out of the claim, the row is none of
those things — and because the prune happens on the probe, the skip has no claim
to land on.

`--self-test` proves the harness has teeth in three ways: a renamed stub member
must break the type-check; a copy of the real loader with the `streamDecision`
guard **deleted** must fail case A and case B with the dump's
`err=NSURLErrorDomain(-1009) kind=notConnected`; and a copy with the serve-gate
call replaced by `if true` (the stored record outranking the bytes, the
2026-12-12i defect) must fail case E on
`a ready row with an undersized file is never claimed`.

## What it does and does not prove

Proves: every name, signature, protocol conformance and call site in the two
real files type-check together with the real `BackgroundAudioCore`; and the
loader's own start decision serves an on-disk file while opening no transfer,
for both call orders, with no skip-producing error.

Does not prove: that the app links, renders audio, or that the engine reaches
those calls. `AVAudioFile` is a stub (`.length` is 0, nothing decodes), and
`AudioEngine.swift` (UIKit, Capacitor, the actual call sites) is outside this
target — the iOS CI job compiles it. The engine-side pause/advance behaviour is
reviewed in `docs/DEVLOG.md` 2026-12-12h; only a device can confirm playback.

## Stubs

- `Stubs/AVFoundation.swift`: `AVAudioFile(forReading:)`, `.length`,
  `.fileFormat.sampleRate` — the only AV symbols the loader uses.
- `Stubs/Accelerate.swift`: empty; the loader imports it and calls nothing.
- `Stubs/Network.swift`: `NWPathMonitor` and `NWPath`.
- `Stubs/PluginSupport.swift`: a copy of the plugin's `NativeTrack` (the loader
  builds one from a dictionary) and the Darwin resume-data key, which the Linux
  Foundation does not define.
