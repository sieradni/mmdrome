# Documentation

Use this index to find the right guide without needing to know the repository layout.

## Using mmdrome

- [Install and update the iOS app with SideStore](../README.md#ios-app-sidestore)
- **[Run a build on a real host and read its logs](ON-DEVICE.md)** — one command for the web/phone path and the iOS simulator or device, the real-server exercise, and where the push report comes from.
- [Project overview and setup](../README.md)

## Shipping and operating releases

- **[Release operator guide](RELEASING.md)** — recommended command, required permissions, what CI does, objective shipped criteria, and how to recover an interrupted release.
- [Automated finalize design](plans/2026-09-22-release-finalize.md) — the incident history and invariants behind IPA-size backfill, Pages deployment, CDN propagation, and release verification.
- [iOS build and publish workflow](../.github/workflows/ios.yml) — executable CI source of truth.

## Engineering and maintenance

- **[Current field-reliability register](plans/2026-10-22-field-reliability-and-push-diagnostics.md)** - native control/pause fixes (`80d6adc`, `ba94fb8`) shipped and CI/device-confirmed (closed for development); WebDAV push outcomes/write safety, transfer diagnostics, and shared diagnostic envelope — all shipped in **1.4.0** (build 77). Bluetooth hardware issues are excluded.
- [Developer instructions](../AGENTS.md) — the short core every session loads, with an index of the rules per area.
- [Knowledge base](knowledge/) — architecture notes, design rules and test-enforced invariants, one file per area.
- [Queue & playback invariant matrix](QUEUE-INVARIANTS.md) — every intended queue/playback behavior with the test that pins it, the remaining gaps, and the Phase 3 playlist boundary decisions.
- [Queue & playlist target design](QUEUE-DESIGN.md) — the agreed queue rules (steps 1–6 shipped: occurrence identity, press semantics, skip exactness, fresh-context rebuild, tail rules + auto-off, repeat pass), the decision ledger, the implementation order, and the playlist/format contract (playlists still to build).
- [Developer log](DEVLOG.md) — dated implementation rationale and field findings.
- [Plans](plans/) — active and historical engineering plans.

## Release source-of-truth notes

The SideStore manifest is not installable while the newest entry is missing its `size`. CI stamps the exact published IPA byte size and verifies the GitHub Release, GitHub Pages manifest, and jsDelivr mirror. GitHub Pages is the recommended SideStore source; jsDelivr is a secondary mirror and may lag.
