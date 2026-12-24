# Equalizer: two modes, one engine

Status: agreed with the maintainer on 2026-12-23, in progress on the `equalizer-two-modes` branch.

## Why

The old equalizer had one editor for two different jobs and four engines behind it (a worklet, a `BiquadFilterNode` fallback, a convolver, and `AVAudioUnitEQ` on iOS). They did not agree:

- An imported Equalizer APO file lost filters. A real file with 15 peaks and a `GraphicEQ` line played up to 8 dB away from what Equalizer APO plays.
- iOS stopped at 24 bands and ±12 dB and has no `GraphicEQ`, so the same file sounded different on the phone.
- The ten sliders overlapped. A band shown at +5 dB was heard at +9.9 dB.
- Every change restarted the worklet's filters, which clicks.

## What the user gets

**Bands.** Ten fixed bands (31, 62, 125, 250, 500, 1k, 2k, 4k, 8k, 16k), ±12 dB in steps of 0.5. The line through the knobs is what you hear. Presets, Save, Reset. No Q, no filter types, no extra bands. "Open as config" carries the curve over to the other mode with the same sound.

**Config.** An Equalizer APO config. The text is the source of truth and is stored exactly as pasted.

- Paste text, or pick one or more `.txt` files. A picked `config.txt` brings its `Include` files with it.
- The lines are listed with a switch each. Off adds `#`, on removes it. Tapping a line edits its values and rewrites only that line. Dragging a dot in the graph does the same.
- A line that cannot be applied says so on its own row, with the reason. Nothing is skipped silently.
- One `Device` name applies everywhere. With several, the app asks which to use.
- Copy or export gives the text back.

**Headroom.** On by default in both modes. It lowers the level by however far the curve rises above 0 dB, on top of the file's own `Preamp`, and shows the number. Off is Equalizer APO's own level.

Each mode keeps its own settings when the user switches.

## Supported commands

| Command | |
| --- | --- |
| `Preamp`, `Filter` (all types, `IIR` included), `GraphicEQ` | applied |
| `Channel`, `Copy`, `Delay` | applied, for stereo |
| `Include`, `Device`, `Stage` | applied. `Stage: capture` lines are for recording and stay out |
| `Convolution`, `If`, `ElseIf`, `Else`, `EndIf`, `Eval`, inline `` `expressions` `` | second part of this plan |
| `VSTPlugin`, `LoudnessCorrection`, registry functions | shown as not supported |

The rules follow Equalizer APO's own source, read for behaviour only. It is GPLv2 and mmdrome is Apache 2.0: this is an independent implementation, no code is copied.

Rules that are easy to get wrong:

- A line is split at the first colon. Command names are case-sensitive. `Filter` may carry a number, which is ignored.
- `Fc 8.000 Hz` means 8000: a value of five or more characters with a dot fourth from the end is a thousands separator. Lines we write never use three decimals.
- Decimal commas are read as points. In `GraphicEQ` only when the line has no point at all.
- `LS`/`HS` with a Q or a slope give the corner frequency, `LSC`/`HSC` and a bare `LS`/`HS` the centre. Without Q or slope a shelf has S = 0.9.
- Missing Q: 0.7071 for low-pass, high-pass and band-pass, 30 for a notch. A peak or all-pass without Q or `BW Oct` is not valid.
- `GraphicEQ` is linear in dB over log frequency, holds its end values, and is a 16,384-sample minimum-phase filter with a falling half-Hann window.
- `Channel` lasts until the next `Channel` line. After an `Include` the selection from before it is back. `Copy` ignores the selection, reads every source before it writes, and can create channels.
- `Device` skips the rest of its file until the next `Device` line that matches.

## How it works

```
Bands ─ one GraphicEQ line ─┐
                            ├─ lines ─ operations ─┬─ curve (graph, headroom)
Config ─ text files ────────┘                      └─ impulse response ─ engine
```

Every supported command is linear, so a whole config is one stereo impulse response. One TypeScript compiler makes it. The web and iOS engines only play it back, so they cannot disagree about what a config means.

| Module (`src/lib/eq/`) | Owns |
| --- | --- |
| `apoLine` | one line of text to values, and why a line is not valid |
| `apoLineEdit` | writing one changed value back into its line |
| `apoProgram` | files and device to an ordered list of operations, and the state of every line |
| `eqBiquad`, `eqGraphic`, `eqFft` | the maths of one filter |
| `eqResponse` | operations to the curve, its peak and the headroom |
| `eqCompile` | operations to the impulse response |
| `eqModel`, `eqSession`, `eqStore` | presets, the working copy, saving |
| `eqEngineSync` | the one path from the session to the engine |
| `webEqNode` | two `ConvolverNode` slots and the fade between them |

All but the last two are pure and tested in Node.

**Impulse response.** 16,384 samples up to 48 kHz, in proportion above that. A narrow filter in the bass rings longer, so the length doubles, up to four times, until cutting it off costs less than 0.1 dB at the filter's centre. Delays add their own length. One path when both sides are equal, two when left and right differ, four when `Copy` mixes them.

**Web.** The browser's `ConvolverNode`. A change goes into the idle slot and fades in over 30 ms, so nothing clicks. With the equalizer off, or a flat curve, no convolver runs.

**iOS.** `native/EqConvolver`: a small convolver in C (no allocation, no locks and no added delay on the audio thread) inside an `AUAudioUnit` that takes the place of `AVAudioUnitEQ`. JavaScript sends the impulse for 44.1 and 48 kHz, so the unit can follow the engine's rate while JavaScript sleeps in the background.

## Saved settings

- Built-in presets keep their numbers and become Bands presets. They sound milder, because the bands no longer add up.
- Saved presets become configs that sound as they do on the web today.
- Files imported before this were already altered on import. They have to be imported again to match Equalizer APO.
- The old rows stay in the database, so going back to an older version finds them.

## Proof

1. The compiler against Equalizer APO's own output: at most 0.3 dB apart, 20 Hz to 20 kHz.
2. The drawn curve against the compiled impulse response.
3. The C convolver against direct convolution, for any block size, during fades too. It also runs in CI inside a real `AVAudioEngine`.
4. The browser: the impulse the engine holds is measured and compared with the screen.

## Order

1. Parser, line editor, compiler, and their tests.
2. Web engine.
3. iOS audio unit and bridge.
4. Presets, session, migration, both screens.
5. Old code out, rules and docs updated.
6. `Convolution`, then `If` and `Eval`.
