# Equalizer and sliders

Read before changing: `src/lib/eq/`, `EQView.svelte`, `Eq*.svelte`, `AppSlider.svelte`, `native/EqConvolver/`. The design and its reasons: [plan of 2026-12-23](../plans/2026-12-23-equalizer-two-modes.md).

## Architecture

```
Bands ─ bandsOps ───────────────┐
                                ├─ EqOp[] ─┬─ eqResponse ─ curve and headroom
Config ─ files ─ runApoConfig ──┘          └─ eqCompile ── EqImpulse ─ WebEqNode or EqConvolverUnit
```

- **Two modes.** Bands: ten fixed gains. Config: Equalizer APO text. Each has its own draft in `eqSession`; the open tab is the one that is heard.
- **Reading a config**: `apoLine` (one line to values, or why not), `apoExpression` (`If`, `Eval` and inline expressions), `apoProgram` (files, device and stage to steps, plus one row for every line), `apoLineEdit` (one value back into its line), `apoDescribe` (rows in words), `eqFiles` (picked files to a config), `eqWav` (the files of `Convolution`).
- **Sound**: `eqBiquad`, `eqGraphic` and `eqFft` are the maths, `eqCompile` makes the impulse response, `eqSound` is what screens and engines ask.
- **Engines**: `webEqNode` (one `ConvolverNode`, a second one during a fade) and `native/EqConvolver` (C core and `AUAudioUnit`), fed by `nativeEqSender`.
- **Saving**: `eqStore` owns the rows `eq_session`, `eq_preset_*`, `eq_bypassed` and `eq_headroom`. `eqLegacy` reads what the equalizer before 1.14 stored.

## Rules

- **G1 — One impulse response, made in one place**: everything the equalizer can do is linear, so a setting compiles to one response in TypeScript and the engines only play it. Never teach an engine about a filter type, a preset or a command. Before this there were four engines, and the same file sounded up to 8 dB apart on web and iOS. `[test-enforced: tests/eqCompile.test.ts, tests/eqSound.test.ts, tests/e2e/eqconfig.spec.ts]`
- **G2 — One path to the engine**: `eqEngineSync` subscribes to the session, the switch and headroom, and calls `engine.applyEq`. No handler pushes to an engine itself. The 2026-10 audit found a preset switch that moved the controls while the engine kept the old preset until the next song. `[test-enforced: tests/eqEngineSync.test.ts, tests/e2e/eqbands.spec.ts]`
- **G3 — The text is the config**: it is stored exactly as it came, with its line breaks. An edit on the screen rewrites one value in one line. A line that cannot be applied stays, and its row says why; nothing is dropped silently and one bad line never costs the rest. `[test-enforced: tests/apoLineEdit.test.ts, tests/apoProgram.test.ts, tests/e2e/eqconfig.spec.ts]`
- **G4 — Values are replaced, never changed in place**: programs, responses and file spectra are remembered by the identity of `files`, `gains`, `ops` and the bytes of a file. Pushing into one of these arrays plays the old sound. `[test-enforced: tests/eqSound.test.ts, tests/eqSession.test.ts]`
- **G5 — Two limits that belong together**: `LONGEST_SECONDS` in `eqCompile.ts` and `kLongestSeconds` in `EqConvolverUnit.m`. The unit reserves its memory before it knows the response and cuts off what is longer, so raising only the first loses the end of a sound on iOS. `[test-enforced: tests/eqCompile.test.ts for the web side; the pair is not test-pinned]`
- **G6 — The curve is drawn before headroom**: headroom only moves the curve, and its own row has the number. Levels come from `eqResponse` alone, so the graph, the headroom and the debug panel cannot disagree. A config without `Copy` is a sum of curves in dB; only `Copy` needs the finished response measured, because only it lets one side depend on the other. `[test-enforced: tests/eqResponse.test.ts, tests/eqCompile.test.ts]`
- **G7 — Follow Equalizer APO, not common sense**: names are case-sensitive, `Fc 8.000 Hz` is 8000, selected channels keep the order of the device, a `Channel` line inside an included file ends with that file, and a broken `If` takes its `Else` with it. Each was checked against the original. It is GPLv2 and mmdrome is Apache 2.0: read it for behaviour, never copy code. The one deliberate difference is a `Convolution` file of another sample rate: Equalizer APO passes over it, mmdrome converts it, because nobody can choose the rate of a phone. `[test-enforced: tests/apoLine.test.ts, tests/apoExpression.test.ts, tests/apoProgram.test.ts, tests/eqWav.test.ts]`
- **G8 — Switching applies and asks first**: picking a preset, loading a config or `New` drops the draft of that mode, so `EQView` asks when it holds unsaved work. The native select cannot be cancelled and is put back on what is open. Carrying the edits over was tried in 2026-09 and confused everyone. Saving offers both "into this preset" and "as new". `[test-enforced: tests/eqSession.test.ts, tests/e2e/eqmodals.spec.ts]`
- **G9 — An edit waits, a decision does not**: `canWait` lets edits be written 600 ms after the last one. Another preset, a load, a mode or a reset is written at once, and a page that is hidden writes what waits. `[test-enforced: tests/eqStore.test.ts]`
- **G10 — Old rows are read once and left alone**: `migrateLegacy` writes presets and session in one transaction and never deletes `eq_user_preset_*`, `current_eq_state` or `active_eq_preset`, so an older version still finds its settings. Old presets become configs that sound as they did on the web. `[test-enforced: tests/eqLegacy.test.ts, tests/eqStore.test.ts]`
- **G11 — The graph holds still under a finger**: the level axis changes only through its + and − buttons and fits itself once per loaded setting (`fit`), never while something is dragged. Dots sit on the drawn curve. The first pixels of a drag count for nothing (`pastSlop`), the end of a drag never opens the editor, and `setPointerCapture` stays in its try/catch: it throws for a pointer that was just released, and that would end the gesture. `[test-enforced: tests/eqGraph.test.ts, tests/e2e/eqconfig.spec.ts]`
- **G12 — Dialogs go through `EqSheetModal`**, which is a title, a body and buttons on the app's one `ModalShell`. No inline panels, which moved the page, and no overlay of its own, which left the background reachable. A dot takes the focus when it is pressed, so that closing the editor can give it back; `ModalShell` therefore accepts an `SVGElement`. `[test-enforced: tests/e2e/eqmodals.spec.ts]`
- **G13 — One screen, two ways in**: Settings → Playback, which also works with nothing playing, and the options of Now Playing. Both open the one `EQView` as a layer (C14). `[test-enforced: tests/e2e/eqentry.spec.ts]`

## Spectrum behind the curve

- `spectrumCore.ts` turns bins into 48 log-spaced bands with a fast attack and a slow release. The same constants are in `BackgroundAudioCore/SpectrumBands.swift`; change both. `[test-enforced: tests/spectrumCore.test.ts, SpectrumBandsTests.swift]`
- `spectrumSampler.ts` owns the only animation loop, and only while the screen is open. It reads every frame on the web and 20 times a second on iOS. Without data the bars fall; they never freeze.
- Web: an `AnalyserNode` beside the audio path, after the preamp. iOS: `spectrumTap`, in line after the preamp, whose callback only copies samples; the transform runs on the main thread when asked. `getSpectrum` has to stay in `pluginMethods`.

## Sliders

- There is no `input[type="range"]` in the app. Browsers do not fill the part before a styled thumb, and its 16 px are too small for a finger. Horizontal sliders are `AppSlider.svelte`: the whole strip is the control, pressing jumps there, `onInput` follows a drag and `onCommit` its end.
- The ten bands are one SVG in `EqBands.svelte` with a real `role="slider"` for each knob: arrow keys, double tap for 0, and one finger per band.
