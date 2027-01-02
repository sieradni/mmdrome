# mmdrome: instructions for developers and agents

mmdrome is a mobile-first music player for Navidrome. One Svelte 5 + TypeScript app ships as a PWA and, through Capacitor, as an iOS app whose audio runs in a Swift engine.

This file is loaded into every session, so it holds only what every task needs. The detail lives in `docs/knowledge/`, one file per area.

**Before you change code, read the file for its area.** Those rules exist because someone broke the thing they describe.

| Area | Read | Rules |
|------|------|-------|
| Web playback, crossfade, retry, low data mode, transcoding | [web-audio](docs/knowledge/web-audio.md) | A1 A2 A4–A8 A10 A12 A13 A23 A26–A29 |
| Swift engine, bridge, lock screen, streaming on iOS | [native-audio](docs/knowledge/native-audio.md) | A3 A13b A15–A17 E1–E4 E7–E10 E12–E15 |
| Downloads, preloading, playing with no connection, service worker | [offline](docs/knowledge/offline.md) | A14 A18–A22 A24 A25 |
| Queue, auto queue, shuffle, drag and drop | [queue](docs/knowledge/queue.md) | B1–B8 |
| Equalizer and sliders | [equalizer](docs/knowledge/equalizer.md) | G1–G13 |
| Songs, albums, artists, filters, search, covers, virtual lists | [library-views](docs/knowledge/library-views.md) | C3 C5 C11 C13 C16 D18 |
| Navigation, menus, dialogs, selection, visual design, accessibility | [interface](docs/knowledge/interface.md) | C4 C7 C8 C12 C14 E6 |
| Settings, IndexedDB, startup, credentials | [storage-and-security](docs/knowledge/storage-and-security.md) | C1 C2 C6 C9 C10 C15 |
| Navidrome sync, WebDAV, file tags, ratings, lyrics | [sync-and-tags](docs/knowledge/sync-and-tags.md) | D1–D17 D19 |
| Last.fm and ListenBrainz | [scrobbling](docs/knowledge/scrobbling.md) | A9 A11 |
| Debug HUD, event logs, self-tests | [diagnostics](docs/knowledge/diagnostics.md) | |
| iOS build, CI, releases | [ios-build-and-release](docs/knowledge/ios-build-and-release.md) | E5 E11 |
| Tests, module structure, shell and commit pitfalls | [testing](docs/knowledge/testing.md) | F1–F4 |

To find a rule by its number, search `docs/knowledge/` for `**B4 — `. Section numbers in older notes and comments (§2.5, §3.4) are kept in the headings of those files; §4 means the rules.

Also read [docs/QUEUE-INVARIANTS.md](docs/QUEUE-INVARIANTS.md) before changing what the queue does, and update its row together with the test.

## How the code is built

- **Logic goes in pure modules, adapters stay thin.** A decision lives in a module with no DOM, no Dexie and no real clock, so a Node test can pin it. Components, `audioManager` and the Swift plugin interpret that decision.
- **One owner per decision.** Before adding a predicate, comparator, menu, dialog or stored flag, find the existing owner and extend it. Two copies of one rule is the most common cause of bugs in this project's history.
- **No import cycles in `src/`.** The build fails on them (F2b).
- **Minimal UI.** Svelte reactivity, Tailwind and small CSS; no component libraries. Accent colour marks state, never decoration (C8).
- **Persistence** goes through `src/lib/db.ts` (Dexie), and credentials on iOS through the Keychain. Never log or export credentials.

## Rules that reach across areas

- A queue row is an **occurrence**, not a song: the same song may be queued twice. Address rows by `entryId`, never by `trackId` or a remembered index (B1).
- `track.duration` from the server is the only duration. The audio element's value is wrong often enough to end songs early (A1).
- Ratings and hearts are written only through `commitFeedback` (D6).
- "Can this play with no connection?" has one answer: `playableOfflineIds` (A20, A22).
- An album is `albumKeyOf(track)`, never its name (C13).
- Screens open and close only through `navigate` (C14).
- A new method on the Capacitor plugin must be listed in `pluginMethods`; an unlisted one fails silently.

## Checks

```bash
npm run check      # types: Svelte, app, node, tests
npm test           # unit tests (Node). Never pass a directory
npm run build      # after any change in src/
npm run test:e2e   # Playwright against the production build
```

Swift compiles only in CI (`.github/workflows/ios.yml`); there is no local toolchain on Windows. Say so when a Swift change is unverified.

Commit in small, working steps. Do not add a Codebuff footer to commit messages. Deploying (`npm run deploy`) and releasing (`npm run release:full`) are manual and are the maintainer's call.

## Keeping this true

- New finding: append a dated entry at the end of `docs/DEVLOG.md`, with the reason. The history behind every rule is there; search it on demand.
- New invariant that a later change could break: add a rule to the area file with the next free number, say **why**, and name the test (`[test-enforced: …]`) or write `[not test-pinned]`. Add the number to the table above.
- Changed the code a rule describes? Correct the rule in the same commit. Name functions and files, not line numbers.
- Check a claim against the source before writing it down.
- Keep this file short. Detail belongs in the area files. `tests/knowledgeBase.test.ts` checks its size, the table and the rule numbers.
- `README.md` is for users; do not put developer notes there.
