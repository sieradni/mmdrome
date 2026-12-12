# Offline adapter verification target

Not shipped. Not linked into the app. Not part of any `Package.swift`.

It exists for one reason: `native/BackgroundAudio/ios/TrackFileLoader.swift` and
`NetworkMonitor.swift` only ever compiled inside Xcode, so a change to them could
not be checked on this machine. This target type-checks those two files, as they
are, against small stub modules for the Apple symbols they use.

## Run it

```bash
# needs a Linux Swift toolchain (tested: 6.2.1 on Ubuntu 26.04)
bash native/OfflineVerify/verify.sh
bash native/OfflineVerify/verify.sh --self-test   # proves the harness can fail
```

Green means: `swiftc -typecheck` found 0 errors, and `-emit-silgen` succeeded.

## What it does and does not prove

Proves: every name, signature, protocol conformance and call site in the two real
files type-check together with the real `BackgroundAudioCore` and the stub Apple
modules. The files are compiled unmodified — the only source change made for this
was a `#if canImport(FoundationNetworking)` import in `TrackFileLoader.swift`,
because a non-Apple host keeps `URLSession` in that module. That import does
nothing on Apple platforms.

Does not prove: that the app links or runs. The stubs model no AVFoundation or
Network behavior (`AVAudioFile.length` is always 0), and `AudioEngine.swift`,
`UIImage`, `UIKit` and Capacitor are outside this target. The iOS CI job and a
real device remain the only check for those.

## Stubs

- `Stubs/AVFoundation.swift`: `AVAudioFile(forReading:)`, `.length`,
  `.fileFormat.sampleRate` — the only AV symbols the loader uses.
- `Stubs/Accelerate.swift`: empty; the loader imports it and calls nothing.
- `Stubs/Network.swift`: `NWPathMonitor` and `NWPath`.
- `Stubs/PluginSupport.swift`: a copy of the plugin's `NativeTrack` (the loader
  builds one from a dictionary) and the Darwin resume-data key, which the Linux
  Foundation does not define.
