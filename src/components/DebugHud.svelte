<script lang="ts">
  import { onMount, onDestroy } from 'svelte'
  import { Capacitor } from '@capacitor/core'
  import { get } from 'svelte/store'
  import { currentTrack, playbackState, queue, currentTime, effectiveDuration, settings, library, loopMode, shuffleEnabled, autoQueueFilters, autoQueueSort, metadataCache, updateSetting, lastPushReport } from '../stores/appState'
  import { effectiveLowData, networkStatusStore, networkStabilitySnapshot } from '../lib/networkMode'
  import { transcodeParams } from '../lib/transcodePolicy'
  import { getCachedConfig } from '../lib/navidromeApi'
  import { offlineAvailableIds } from '../stores/offlineDownloads'
  import { getCachedLfmSession } from '../lib/lastfmAuth'
  import { BackgroundAudio, nativeEngine } from '../lib/nativePlugin'
  import {
    nativeBridgeTrailSnapshot,
    clearNativeBridgeTrail,
  } from '../lib/playbackCore/nativeBridgeTrail'
  import {
    jsDebugEventsSnapshot,
    clearJsDebugEvents,
    knownDomains,
    enabledDomainsList,
    setEnabledDomains,
    jsDebugSessionId,
    jsDebugDroppedCount,
  } from '../lib/debugLog'
  import { buildDiagnosticEnvelope, buildDiagnosticErrorSummary } from '../lib/diagnosticEnvelope'
  import { formatRingSaturationLine } from '../lib/ringSaturation'
  import { runStreamSelfTest, getLastStreamVerifyBundle } from '../lib/streamVerifyRunner'
  import { captureTransportSelfTest } from '../lib/transportSelfTestRunner'
  import { thumbLoaderDebugSnapshot } from '../lib/thumbLoader'
  import { fillProvenanceGroups } from '../lib/queueProvenance'
  import { matchesAutoQueueFilters } from '../lib/autoQueuePlan'
  import { coverStatsSummary } from '../lib/coverStats'
  import { audioManager } from '../lib/audioManager'
  import { appVersion, buildTime, commitHash } from '../lib/version'

  let { onclose }: { onclose?: () => void } = $props()

  /** The seekEpochs kill switch (2026-10-08, plan A1): the HUD is the
   *  deliberate home — an internal epoch rollback is not a product setting,
   *  but S4 and the §8 rollback promise need it reachable on a phone-only
   *  session. `as const` keeps `mode` the literal union the typed
   *  `updateSetting` requires. */
  const seekEpochModes = ['auto', 'off'] as const

  let nativeState: any = $state(null)
  let nativeDebug: any = $state(null)
  let nativePolledAtMs: number | null = $state(null)
  let jsTick = $state(0)
  let lastError = $state('')
  let lastTrackChanged = $state('')
  let errorLog: string[] = $state([])
  let expanded = $state(false)
  // 2026-09-17: section collapse state — the state dumps are bulky; the trail
  // and log are the diagnosis surfaces and stay open. Sections persist only
  // for the session (no Dexie: debug-only preference).
  let openSections = $state<Record<string, boolean>>({ js: false, native: true, trail: true, log: true, thumbs: false, covers: false, events: false, jsEvents: true, verify: false, transport: false })
  // Structured native events (2026-09-19): the engine's danger verdicts
  // (premature drops, evictions, aborts, stale drops) land here via the
  // incremental `getDebugEvents` poll — a bug that fired BEFORE the HUD was
  // opened is still in the native ring and arrives on the first pull.
  let nativeEvents: any[] = $state([])
  let nativeEventsDropped = $state(0)
  // Preserve missing fields: the formatter uses undefined to distinguish an
  // older native build from one that explicitly reports zero counters.
  let nativeCoalescedDebug = $state<number | undefined>(undefined)
  let nativeDebugEvictedForHeadroom = $state<number | undefined>(undefined)
  let nativeEventsSeq = 0 // watermark — non-reactive by design
  // Opt-in verbose domains (persisted in localStorage, pushed to the native
  // engine; the JS-side debugLog reads the same store).
  let domains = $state(enabledDomainsList())
  let poll: ReturnType<typeof setInterval> | null = null
  let jsPoll: ReturnType<typeof setInterval> | null = null
  let listeners: any[] = []

  function toggleSection(key: string) {
    openSections = { ...openSections, [key]: !openSections[key] }
  }

  // Streaming Self-Test (2026-10-02): one button that probes the real
  // transcode URL and (optionally) captures the native stream transcript,
  // then prints a per-assumption PASS/FAIL table. Replaces the manual
  // tap-wait-copy-eyeball loop for transcode streaming verification.
  let verifyBusy = $state(false)
  let verifyText = $state('')
  let verifyArmed = $state(false)

  async function runVerify() {
    if (verifyBusy) return
    verifyBusy = true
    verifyText = verifyArmed
      ? 'probing server + watching the event ring for 90s (play a transcoded track now)…'
      : 'probing server…'
    try {
      const bundle = await runStreamSelfTest({ captureMs: verifyArmed ? 90_000 : 0 })
      verifyText = bundle.text
      // Auto-copy: the whole point is paste-ready output.
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(bundle.text)
        ;(window as any).__streamSelfTestText = bundle.text
      } catch {}
      pushError(`self-test: ${bundle.report.summary} — report copied`)
    } catch (e: any) {
      verifyText = `self-test failed: ${String(e?.message ?? e)}`
    } finally {
      verifyBusy = false
    }
  }

  async function copyVerify() {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(verifyText)
      ;(window as any).__streamSelfTestText = verifyText
      pushError('self-test report copied')
    } catch {}
  }

  // Transport self-test (2026-10-22e) — the lock-screen play/pause report.
  // One-press CAPTURE that folds the native control transcript into verdicts
  // and copies them. Read-only: the graph-pause fix it was built to decide is
  // unconditional policy now, so there is no condition left to toggle.
  let transportBusy = $state(false)
  let transportText = $state('')
  let transportVerdict = $state('')

  async function runTransportTest() {
    if (transportBusy) return
    transportBusy = true
    transportText = 'reading the native control transcript…'
    try {
      const res = await captureTransportSelfTest()
      if (!res) {
        transportText = 'transport self-test: native bridge unavailable (web engine has no output graph)'
        return
      }
      transportText = res.report
      transportVerdict = res.verdict
      // Auto-copy: the whole point is paste-ready output.
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(res.report)
        ;(window as any).__transportSelfTestText = res.report
      } catch {}
      pushError(`transport self-test: ${res.verdict} — report copied`)
    } catch (e: any) {
      transportText = `transport self-test failed: ${String(e?.message ?? e)}`
    } finally {
      transportBusy = false
    }
  }

  /**
   * The Copy payload used to embed `settings` VERBATIM — a dump pasted into
   * an issue or chat shipped the Navidrome password, the WebDAV token and
   * the ListenBrainz token with it. Diagnostics only need PRESENCE, never
   * values. Whitelist the safe fields; logins/tokens are represented by
   * configured-boolean so "is this set up" stays answerable.
   */
  function scrubSettings(s: Record<string, unknown>) {
    return {
      replayGainMode: s.replayGainMode,
      crossfadeDuration: s.crossfadeDuration,
      crossfadeCurve: s.crossfadeCurve,
      iosAudioMixing: s.iosAudioMixing,
      // Not a secret: the epoch kill switch must be verifiable in a field dump
      // (Phase 2, 2026-10-07) — a report that says "the seek still waits" must
      // be able to prove whether `off` was in effect.
      seekEpochs: s.seekEpochs ?? 'auto',
      preloadTracks: s.preloadTracks,
      scrobbling: s.scrobbling,
      syncToNavidrome: s.syncToNavidrome,
      lastfmScrobbling: s.lastfmScrobbling,
      listenbrainzScrobbling: s.listenbrainzScrobbling,
      lowDataMode: s.lowDataMode,
      lowDataOnCellular: s.lowDataOnCellular,
      transcodeMode: s.transcodeMode,
      transcodeFormat: s.transcodeFormat,
      transcodeBitrate: s.transcodeBitrate,
      transcodeProbe: s.transcodeProbe,
      navidromeConfigured: !!s.navidromeUrl,
      webdavConfigured: !!s.webdavUrl,
      hasNavidromeCreds: !!(s.navidromeUser && s.navidromePassword),
      hasWebdavCreds: !!(s.webdavUser && s.webdavToken),
      hasListenbrainzToken: !!s.listenbrainzToken,
      // The Last.fm session is a Keychain-diverted secret (2026-09-17c) and
      // was NEVER part of the settings store's hydration list — reading
      // `s.lastfmSession` here always reported false. The live session lives
      // in lastfmAuth's module cache (`getCachedLfmSession`), restored at app
      // init; that is also what scrobbling actually keys on.
      hasLastfmSession: !!getCachedLfmSession(),
    }
  }

  function pushError(msg: string) {
    const line = `${new Date().toLocaleTimeString()} ${msg}`
    errorLog = [line, ...errorLog].slice(0, 40)
    lastError = msg
  }

  let osMajor: number | null = $state(null)

  async function refreshNative() {
    if (!Capacitor.isNativePlatform()) return
    try {
      const s = await BackgroundAudio.getState()
      nativeState = s
    } catch (e: any) {
      nativeState = { error: String(e?.message ?? e) }
    }
    // OS version for the dump (codec-probe context — the false-opus saga
    // proved verdict context matters; read once, never re-pollled).
    if (osMajor === null) {
      void nativeEngine
        .getOsVersion()
        .then((r) => (osMajor = r?.major ?? null))
        .catch(() => {})
    }
    // @ts-ignore optional
    if ((BackgroundAudio as any).getDebugState) {
      try {
        const d = await (BackgroundAudio as any).getDebugState()
        nativeDebug = d
        nativePolledAtMs = Date.now()
      } catch {}
    }      // Incremental native-event pull (danger/info always recorded natively;
      // `debug`-level only for the domains toggled below). The native ring is
      // 1000 — the first pull after a bug carries the whole history even from
      // a long session with the panel closed (the post-mortem contract).
    try {
      const page = await nativeEngine.getDebugEvents(nativeEventsSeq)
      if (page.events.length) nativeEvents = [...nativeEvents, ...page.events].slice(-1000)
      nativeEventsSeq = page.nextSeq
      nativeEventsDropped = page.dropped
      nativeCoalescedDebug = page.coalescedDebug
      nativeDebugEvictedForHeadroom = page.debugEvictedForHeadroom
    } catch {}
  }

  /** Toggles an opt-in verbose domain: persists locally (both the JS debugLog
   *  and the native engine read the same selection) and pushes to native. */
  function toggleDomain(d: string) {
    const next = domains.includes(d) ? domains.filter((x) => x !== d) : [...domains, d]
    domains = setEnabledDomains(next)
    void nativeEngine.setDebugDomains(domains)
  }

  onMount(() => {
    void (async () => {
      // Push the persisted domain selection so debug-level entries start
      // recording from boot rather than from the next toggle.
      void nativeEngine.setDebugDomains(domains)
      if (Capacitor.isNativePlatform()) {
        try {
          listeners.push(await BackgroundAudio.addListener('error', (d: any) => pushError(`error: ${d.message}`)))
          listeners.push(await BackgroundAudio.addListener('trackChanged', (d: any) => {
            lastTrackChanged = `${new Date().toLocaleTimeString()} trackChanged ${d.trackId}`
            pushError(`trackChanged ${d.trackId}`)
          }))
          listeners.push(await BackgroundAudio.addListener('playbackStateChanged', (d: any) => pushError(`playbackState ${d.playing ? 'playing' : 'paused'}`)))
          listeners.push(await BackgroundAudio.addListener('ended', () => pushError('ended')))
        } catch {}
        refreshNative()
        poll = setInterval(refreshNative, 500)
      }
    })()
    // tick for JS reactive values even without svelte effect
    jsPoll = setInterval(() => jsTick++, 500)

    // capture console.error
    const origError = console.error
    // @ts-ignore
    console.error = (...args: any[]) => {
      pushError(args.map(String).join(' '))
      origError(...args)
    }
  })

  onDestroy(() => {
    if (poll) clearInterval(poll)
    if (jsPoll) clearInterval(jsPoll)
    listeners.forEach((h) => h.remove?.())
  })

  function copy() {
    const q = get(queue)
    const ct = get(currentTrack)
    const st = get(playbackState)
    const lib = get(library)
    const st8 = get(settings)
    const queueFilters = get(autoQueueFilters)
    const queueMeta = get(metadataCache)
    // The manager's EXACT transcode decision (same pure function, same live
    // inputs) — "what the app believed the stream params were" for this copy.
    const tp = transcodeParams(
      {
        mode: st8.transcodeMode,
        lowDataActive: get(effectiveLowData),
        hasConfig: !!getCachedConfig(),
        probeFailed: st8.transcodeProbe?.[st8.transcodeFormat ?? 'opus'] === 'unsupported',
      },
      st8.transcodeFormat,
      st8.transcodeBitrate,
    )
    const nowMs = Date.now()
    const perfNow = typeof performance !== 'undefined' ? performance.now() : 0
    const jsEvs = jsDebugEventsSnapshot()
    const pushRep = get(lastPushReport)
    const verifyBundle = getLastStreamVerifyBundle()
    const envelope = buildDiagnosticEnvelope({
      capturedAtMs: nowMs,
      jsPerfNowMs: perfNow,
      jsSessionId: jsDebugSessionId(),
      appVersion,
      commitHash,
      buildTime,
      osMajor,
      nativeDebug,
      nativePolledAtMs,
      jsEventsCount: jsEvs.length,
      jsEventsDropped: jsDebugDroppedCount(),
      nativeEventsCount: nativeEvents.length,
      nativeEventsDropped,
      coalescedDebug: nativeCoalescedDebug,
      debugEvictedForHeadroom: nativeDebugEvictedForHeadroom,
      enabledDomains: domains,
      lastPushReport: pushRep,
      hasStreamVerifyReport: verifyBundle !== null,
    })
    const errorSummary = buildDiagnosticErrorSummary({
      jsEvents: jsEvs,
      nativeEvents,
      lastPushReport: pushRep,
      hudConsoleMirror: errorLog.slice(0, 20),
    })
    const payload = {
      time: envelope.capturedAtIso,
      build: { appVersion, buildTime, commitHash },
      envelope,
      errorSummary,
      js: {
        currentTrackId: ct?.trackId ?? null,
        currentTrackTitle: ct?.title ?? null,
        playbackState: st,
        currentTime: get(currentTime),
        effectiveDuration: get(effectiveDuration),
        activeIndex: q.activeIndex,
        combinedLen: [...q.userQueue, ...q.autoQueue].length,
        userQueueLen: q.userQueue.length,
        autoQueueLen: q.autoQueue.length,
        // Queue-model decision flags (2026-09-27): the first thing any
        // queue-replay report needs — loop-all wrap vs teleport vs fill
        // exhaustion are indistinguishable in a dump without these.
        loopMode: get(loopMode),
        shuffleEnabled: get(shuffleEnabled),
        // Fill tier provenance (2026-09-27): which auto-queue tier (1 fresh /
        // 2 cool-down / 3 rotation) admitted each current auto row at its most
        // recent fill, in queue order; `unknown` = entered the auto section
        // without a fill (Dexie restore, drag-convert — normal restored state,
        // never a fill defect). A tier-3-heavy dump is the exhausted-pool
        // signature. Read-only diagnostic mirror.
        queueProvenance: fillProvenanceGroups(q.autoQueue),
        queueProvenanceNote: 'unknown entries are restored or drag-converted auto rows, not a fill defect',
        queueContext: {
          filters: queueFilters,
          sort: get(autoQueueSort),
          eligibleCount: lib.filter(t => matchesAutoQueueFilters(t, queueFilters, queueMeta, get(offlineAvailableIds))).length,
          // IDs only: enough to attribute mutations/repeats, no URLs or credentials.
          userQueue: q.userQueue,
          autoQueue: q.autoQueue,
          recentTrackIds: q.recentTrackIds,
          atUserBoundary: q.activeIndex >= 0 && q.activeIndex === q.userQueue.length - 1,
        },
        activeId: q.activeIndex >=0 ? [...q.userQueue, ...q.autoQueue][q.activeIndex] : null,
        librarySize: lib.length,
        isNative: Capacitor.isNativePlatform(),
        isIOS: audioManager.isIOS,
        engineWidth: typeof (audioManager as any).webAudioReady !== 'undefined' ? (audioManager as any).webAudioReady : null,
        lowData: { effective: get(effectiveLowData), network: get(networkStatusStore), stability: networkStabilitySnapshot() },
        transcode: tp ?? 'original',
      },
      osMajor,
      nativeState,
      nativeDebug,
      lastError,
      lastTrackChanged,
      errorLogNote: 'HUD-only console.error + bridge transition mirror (includes routine trackChanged/playbackState lines); see errorSummary for structured danger vs recoverable verdicts',
      errorLog: errorLog.slice(0, 20),
      nativeBridgeTrail: nativeBridgeTrailSnapshot(),
      // The structured event logs: native danger/info history + JS-side
      // verbose entries. Both carry the FULL ring here (1000 entries each) —
      // truncating to the panel's display window silently discarded exactly
      // the pre-open evidence the dump exists to preserve (2026-09-21: a web
      // Copy carried 120 rows of a 1000-entry ring; the bug window was in the
      // discarded tail). Paste size is the user's call; missing evidence is not.
      nativeEvents: nativeEvents.slice(-1000),
      nativeRing: { dropped: nativeEventsDropped, coalescedDebug: nativeCoalescedDebug, debugEvictedForHeadroom: nativeDebugEvictedForHeadroom },
      jsEvents: jsDebugEventsSnapshot().slice(-1000),
      debugDomains: domains,
      // Streaming self-test: the last run's report (pure evaluation of the
      // HTTP probe + native transcript) so a dump carries the verdict, not
      // just the raw events it was derived from.
      streamVerify: getLastStreamVerifyBundle(),
      // Web-only (null on native): the engine's decision inputs — ctx state,
      // element error, crossfade/fade state, EQ branch — the getDebugState
      // parity so a web dump verifies the same assumptions a native one does.
      engineDebug: readEngineDebug(),
      thumbnails: getThumbDebug(),
      // Cover outcomes (P6): the post-arm half of the thumbnail story —
      // failures, ladder step-downs, mean latency, newest records. Counters
      // and timings only; no credential surface.
      covers: coverStats ? { ...coverStats, recent: coverStats.recent.slice(0, 20) } : null,
      // Durable WebDAV Push report (W-09): per-row stage/disposition/error
      // evidence so a field dump after a failed/partial push carries the
      // exact failure categories and HTTP/native error codes.
      lastPushReport: get(lastPushReport),
      settings: scrubSettings(st8 as unknown as Record<string, unknown>),
    }
    const text = JSON.stringify(payload, null, 2)
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => {})
    // fallback share
    try { (window as any).__debugHudText = text } catch {}
    pushError('copied to clipboard / window.__debugHudText')
  }

  function clearLog() {
    errorLog = []
    lastError = ''
    lastTrackChanged = ''
  }

  /** Thumb-queue counters for the HUD + Copy dump (counters only — no DOM or
   *  credential surface; same scrub posture as `scrubSettings`). */
  function getThumbDebug() {
    try {
      return thumbLoaderDebugSnapshot()
    } catch {
      return null
    }
  }

  async function clearAll() {
    clearLog()
    clearNativeBridgeTrail()
    clearJsDebugEvents()
    // 2026-10-02h: also restart the NATIVE retry-branch window so a fresh
    // field observation can begin without relaunching the app. No-op on web
    // (the branch is native-only); refresh so the counter line zeros at once.
    await nativeEngine.resetRetryBranch()
    await refreshNative()
  }

  let q = $derived(get(queue))
  // reactive read via jsTick
  let ct = $derived.by(() => { void jsTick; return get(currentTrack) })
  let ps = $derived.by(() => { void jsTick; return get(playbackState) })
  let ctime = $derived.by(() => { void jsTick; return get(currentTime) })
  let edur = $derived.by(() => { void jsTick; return get(effectiveDuration) })
  let combined = $derived.by(() => { void jsTick; const qq=get(queue); return [...qq.userQueue, ...qq.autoQueue] })
  // Live LDM + effective-stream readout (same decision the URL layer makes).
  let ldm = $derived.by(() => { void jsTick; return get(effectiveLowData) })
  let ldmWhy = $derived.by(() => {
    void jsTick
    const s = get(settings)
    const n = get(networkStatusStore)
    if (!get(effectiveLowData)) return 'off'
    if (s.lowDataMode) return 'man'
    if (n.osLowData) return 'os'
    return n.source === 'native' ? 'cell' : 'hint'
  })
  // Network-stability classifier readout (2026-10-02): the filtered metered
  // bit, whether the churn latch is pinning it, and the suppressed-flip
  // count — the field surface for tuning the constants and proving a churn
  // burst is being held instead of surfacing.
  let netStability = $derived.by(() => { void jsTick; return networkStabilitySnapshot() })
  let streamVariant = $derived.by(() => {
    void jsTick
    const s = get(settings)
    const tp = transcodeParams(
      {
        mode: s.transcodeMode,
        lowDataActive: get(effectiveLowData),
        hasConfig: !!getCachedConfig(),
        probeFailed: s.transcodeProbe?.[s.transcodeFormat ?? 'opus'] === 'unsupported',
      },
      s.transcodeFormat,
      s.transcodeBitrate,
    )
    return tp ? `${tp.format}@${tp.maxBitRate}` : 'original'
  })
  // Bridge trail sampled per tick like the other panels (the trail buffer
  // mutates in place; the snapshot array identity changes each poll).
  let bridgeTrail = $derived.by(() => {
    void jsTick
    return nativeBridgeTrailSnapshot()
  })
  // Native-events panel rows (precomputed — keeps the template parseable:
  // nested ternaries with comparison operators confused the Svelte parser).
  let nativeEventRows = $derived.by(() => {
    void jsTick
    const first = nativeEvents[0]?.t ?? 0
    return nativeEvents.slice(-120).map((e: any) => ({
      // The class string is precomputed: a `class:` directive name may not
      // contain a slash (`text-white/40` broke the Svelte parser).
      cls: e.level === 'danger' ? 'text-red-300' : e.level === 'debug' ? 'text-white/40' : '',
      line: `+${(e.t - first).toFixed(1)}s ${e.level === 'danger' ? '⚠' : e.level === 'info' ? '·' : ' '} [${e.domain}] ${e.msg}`,
    }))
  })
  // Header label for the events section (dropped-count marker). The D-03
  // hygiene counters ride the same persisted summary line in the template via
  // formatRingSaturationLine — this marker text itself is unchanged.
  let nativeEventsLabel = $derived.by(() => {
    void jsTick
    return nativeEventsDropped > 0 ? ` · ring dropped ${nativeEventsDropped}` : ''
  })
  let ringSaturationLine = $derived.by(() => {
    void jsTick
    return formatRingSaturationLine({ dropped: nativeEventsDropped, coalescedDebug: nativeCoalescedDebug, debugEvictedForHeadroom: nativeDebugEvictedForHeadroom })
  })
  // JS-side structured events (debugLog ring — the web engine's danger/info
  // verdicts + opt-in verbose entries), rendered with the SAME row shape as
  // the native events panel so a cross-platform dump reads identically.
  let jsEventRows = $derived.by(() => {
    void jsTick
    const events = jsDebugEventsSnapshot()
    const first = events[0]?.t ?? 0
    return events.slice(-120).map((e) => ({
      cls: e.level === 'danger' ? 'text-red-300' : e.level === 'debug' ? 'text-white/40' : '',
      line: `+${((e.t - first) / 1000).toFixed(1)}s ${e.level === 'danger' ? '⚠' : e.level === 'info' ? '·' : ' '} [${e.domain}] ${e.msg}`,
    }))
  })
  let jsEventsLabel = $derived.by(() => {
    void jsTick
    const events = jsDebugEventsSnapshot()
    const dangers = events.filter((e) => e.level === 'danger').length
    return dangers > 0 ? ` · ${dangers} danger` : ''
  })
  // Web engine snapshot (getEngineDebugState — the getDebugState parity). One
  // reader for both the panel (polled per tick) and the Copy dump: a dump is
  // EVIDENCE, so it must capture the engine at copy time rather than whatever
  // the last tick happened to see.
  function readEngineDebug() {
    try {
      return audioManager.getEngineDebugState()
    } catch {
      return null
    }
  }
  let engineDebug = $derived.by(() => {
    void jsTick
    return readEngineDebug()
  })
  // Retry-branch counters (2026-10-02g): the native ladder's branch decisions
  // plus the pools the loader actually rotated. Native-only (getDebugState
  // carries it); null on web, where the branch does not exist yet. The
  // DECISION vs ENACTMENT split is deliberate — an opaque-resume retry keeps
  // the shared session, so a fresh decision need not become an enactment.
  let retryBranch = $derived.by(() => {
    void jsTick
    return (nativeDebug?.retryBranch ?? null) as {
      scheduled: number
      freshConnectionSoon: number
      resumeAfterBackoff: number
      standard: number
      freshConnectionEnacted: number
      recent: string[]
    } | null
  })
  let retryBranchRecent = $derived.by(() => {
    void jsTick
    const label = (s: string) =>
      s === 'freshConnectionSoon' ? 'fresh' : s === 'resumeAfterBackoff' ? 'resume' : 'std'
    const recent = retryBranch?.recent ?? []
    return recent.slice(-8).map(label).join(',') || '—'
  })
  // Thumb loader counters sampled per tick (the snapshot is a plain read of
  // module state; identity changes each poll so the section re-renders).
  let thumbDebug = $derived.by(() => {
    void jsTick
    return getThumbDebug()
  })
  // Cover outcomes (P6): the THUMBS counters stop at arming; this section is
  // what happened after (latency, ladder step-downs, fallback give-ups).
  let coverStats = $derived.by(() => {
    void jsTick
    try {
      return coverStatsSummary()
    } catch {
      return null
    }
  })
</script>

<!--
  2026-09-17 non-blocking rework: the old panel was a full-height tap-eating
  card. The wrapper is now pointer-events-none (taps fall through to the app
  everywhere EXCEPT the ribbon itself), and the default state is a one-line
  ribbon: live status with zero interference while reproducing a bug.
-->
<div class="pointer-events-none fixed bottom-20 right-2 z-[70] w-[min(420px,calc(100vw-16px))]">
  <div class="pointer-events-auto flex items-center gap-2 rounded-lg bg-black/80 px-2 py-1 text-[10px] leading-none text-white shadow-lg ring-1 ring-white/20 backdrop-blur">
    <button onclick={() => (expanded = !expanded)} class="flex items-center gap-1 font-mono font-bold tracking-wide">
      <span>{expanded ? '▾' : '▸'}</span>
      <span class="text-yellow-300">DBG</span>
      <span class={ps === 'playing' ? 'text-green-300' : 'text-white/60'}>{ps}</span>
      <span class="text-white/40">{ctime.toFixed(0)}/{edur.toFixed(0)}s</span>
      <span class="text-white/40">#{q.activeIndex}/{combined.length}</span>
    </button>
    {#if lastTrackChanged}<span class="max-w-[110px] truncate text-green-300" title={lastTrackChanged}>{lastTrackChanged.split(' ').slice(-1)[0]}</span>{/if}
    <span class="flex-1"></span>
    <button onclick={copy} class="rounded bg-white/10 px-1.5 py-0.5 hover:bg-white/20">Copy</button>
    <button onclick={() => onclose?.()} class="rounded bg-white/10 px-1.5 py-0.5 hover:bg-white/20">×</button>
  </div>

  {#if expanded}
    <div class="pointer-events-auto mt-1 max-h-[60vh] overflow-auto rounded-lg bg-black/85 px-3 py-2 font-mono text-[11px] leading-tight text-white shadow-2xl ring-1 ring-white/20 backdrop-blur">
      <div class="mb-1 flex items-center justify-between">
        <span class="font-bold text-yellow-300">{Capacitor.isNativePlatform() ? 'NATIVE' : 'WEB'} · {combined.length} rows</span>
        <span class="flex gap-1">
          <button onclick={clearAll} class="rounded bg-white/10 px-1.5 py-0.5 hover:bg-white/20">Clear all</button>
          <button onclick={clearLog} class="rounded bg-white/10 px-1.5 py-0.5 hover:bg-white/20">Clear</button>
        </span>
      </div>

      <!-- JS summary (single compact block; the full dumps live behind toggles) -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <div>track: <span class="text-cyan-300">{ct?.trackId ?? 'null'}</span> {ct?.title ?? ''}</div>
        <div>state: {ps} time: {ctime.toFixed(2)} / {edur.toFixed(2)}</div>
        <div>activeIndex: {q.activeIndex} / {combined.length} (u:{q.userQueue.length} a:{q.autoQueue.length})</div>
        <div>activeId: {(combined[q.activeIndex] ?? '—')}</div>
        <div>ldm: {ldm ? `on-${ldmWhy}` : 'off'} stream: {streamVariant}</div>
        <div>{ringSaturationLine}</div>
        <div>net: {netStability.metered === null ? 'unknown' : netStability.metered ? 'metered' : 'open'}{netStability.latched ? ` LATCHED(${Math.ceil(netStability.latchedRemainingMs / 1000)}s)` : ''} sup: {netStability.suppressed} flips: {netStability.transitions}</div>
        {#if retryBranch}
          <div>retry: {retryBranch.scheduled} decided (fresh {retryBranch.freshConnectionSoon} / resume {retryBranch.resumeAfterBackoff} / std {retryBranch.standard}) · fresh enacted {retryBranch.freshConnectionEnacted} · recent {retryBranchRecent}</div>
        {/if}
        {#if lastTrackChanged}<div class="text-green-300">{lastTrackChanged}</div>{/if}
      </div>

      <!-- Bridge cmd/event trail (advance-bug diagnosis): cmds = JS positioned
           the engine (engage/refreshQueue@index); events = the engine moved
           itself (trackChanged/ended) or JS reacted (js*). Ordering + gaps
           between entries are the signal. -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('trail')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.trail ? '▾' : '▸'} BRIDGE TRAIL ({bridgeTrail.length})</span>
        </button>
        {#if openSections.trail}
          <div class="max-h-40 overflow-auto whitespace-pre-wrap break-words text-[10px]">
            {#each bridgeTrail as e}
              <div class="border-t border-white/5 py-0.5" class:text-orange-300={e.kind === 'cmd'}>
                +{((e.t - (bridgeTrail[0]?.t ?? e.t)) / 1000).toFixed(3)}s {e.kind === 'cmd' ? 'CMD' : 'EVT'} {e.name}
              </div>
            {:else}
              <div class="text-white/30">empty — Clear all resets it</div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Structured native events (2026-09-19): the engine's danger verdicts
           in one timeline — premature drops, evictions, aborts, stale drops,
           interruption decisions, artwork-guard drops (info, deduped). Level coloring:
           danger = red (a gate fired — read this first), info = default
           (state transition), debug = dim (verbose domain). -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('events')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.events ? '▾' : '▸'} NATIVE EVENTS ({nativeEvents.length}{nativeEventsLabel})</span>
        </button>
        {#if openSections.events}
          <div class="max-h-48 overflow-auto whitespace-pre-wrap break-words text-[10px]">
            {#each nativeEventRows as r}
              <div class="border-t border-white/5 py-0.5 {r.cls}">
                {r.line}
              </div>
            {:else}
              <div class="text-white/30">no events yet — pulls incrementally while open, full ring on first open</div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Structured JS events (2026-09-20): the web engine's verdicts in
           the SAME shape as NATIVE EVENTS — element errors, retry verdicts,
           ended-early evidence, bg handoff decisions, global catch-alls.
           On native this panel mirrors the few JS-side domain entries. -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('jsEvents')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.jsEvents ? '▾' : '▸'} JS EVENTS ({jsDebugEventsSnapshot().length}{jsEventsLabel})</span>
        </button>
        {#if openSections.jsEvents}
          <div class="max-h-48 overflow-auto whitespace-pre-wrap break-words text-[10px]">
            {#each jsEventRows as r}
              <div class="border-t border-white/5 py-0.5 {r.cls}">
                {r.line}
              </div>
            {:else}
              <div class="text-white/30">no events yet — web danger/info record always; verbose needs a domain toggle</div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Opt-in verbose domains: toggling persists to localStorage and
           pushes to the native engine's write-time gate. Danger + info are
           ALWAYS recorded — these chips only add the verbose `debug` flow
           (per-download detail, ramp internals, tag probes). -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <div class="mb-1 font-bold text-yellow-300">VERBOSE DOMAINS (opt-in)</div>
        <div class="flex flex-wrap gap-1">
          {#each knownDomains() as d}
            <button
              onclick={() => toggleDomain(d)}
              class="rounded px-1.5 py-0.5 {domains.includes(d) ? 'bg-cyan-500/40 text-white' : 'bg-white/10 text-white/60'}"
            >{d}</button>
          {/each}
        </div>
      </div>

      <!-- Streaming Self-Test (2026-10-02): probes the real transcode URL and
           (armed) captures the native stream transcript, then prints a
           per-assumption PASS/FAIL table. HTTP leg needs no playback; armed
           capture is passive (play a transcoded track normally). -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('verify')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.verify ? '▾' : '▸'} STREAM SELF-TEST</span>
        </button>
        {#if openSections.verify}
          <!-- seekEpochs kill switch (2026-10-08, plan A1): the field rollback
               for the epoch lane — the manager's settings subscription pushes
               the value live, so there is no new wiring here. -->
          <div class="mb-1 flex items-center gap-1 text-[10px]">
            <span class="text-white/50">seekEpochs</span>
            {#each seekEpochModes as mode}
              <button onclick={() => updateSetting('seekEpochs', mode)}
                class="rounded px-2 py-0.5 {($settings.seekEpochs ?? 'auto') === mode ? 'bg-cyan-500/40' : 'bg-white/10 hover:bg-white/20'}">{mode}</button>
            {/each}
          </div>
          <div class="mb-1 flex items-center gap-2">
            <button onclick={runVerify} disabled={verifyBusy} class="rounded bg-cyan-500/30 px-2 py-0.5 hover:bg-cyan-500/50 disabled:opacity-40">
              {verifyBusy ? 'running…' : 'Run test'}
            </button>
            <button onclick={copyVerify} disabled={!verifyText} class="rounded bg-white/10 px-2 py-0.5 hover:bg-white/20 disabled:opacity-30">Copy</button>
            <label class="flex items-center gap-1 text-[10px] text-white/60">
              <input type="checkbox" checked={verifyArmed} onchange={(e) => (verifyArmed = (e.currentTarget as HTMLInputElement).checked)} />
              + watch 90s
            </label>
          </div>
          {#if verifyText}
            <pre class="max-h-60 overflow-auto whitespace-pre-wrap break-words text-[9px]">{verifyText}</pre>
          {:else}
            <div class="text-[10px] text-white/30">
              Press Run test: probes the real transcode URL now and, with “watch 90s” ticked,
              captures the native stream events (a track already playing is still picked up).
              The report is copied to the clipboard automatically.
            </div>
          {/if}
        {/if}
      </div>

      <!-- Transport self-test (2026-10-22e): the lock-screen play/pause report.
           Capture folds the native control transcript into verdicts and copies
           them. Reproduce FIRST (pause, look at the lock screen, press the
           control) — the transcript is native-retained, so a bug that fired
           before the HUD was open is still there. No check here can see the
           glyph itself. -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('transport')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.transport ? '▾' : '▸'} TRANSPORT {transportVerdict ? `(${transportVerdict})` : ''}</span>
        </button>
        {#if openSections.transport}
          <div class="mb-1 flex items-center gap-2">
            <button onclick={runTransportTest} disabled={transportBusy} class="rounded bg-cyan-500/30 px-2 py-0.5 hover:bg-cyan-500/50 disabled:opacity-40">
              {transportBusy ? 'reading…' : 'Capture'}
            </button>
            <span class="text-[10px] text-white/40">{transportVerdict || 'not run'}</span>
          </div>
          {#if transportText}
            <pre class="max-h-60 overflow-auto whitespace-pre-wrap break-words text-[9px]">{transportText}</pre>
          {:else}
            <div class="text-[10px] text-white/30">
              Pause from the app, note the lock-screen button, press the system control,
              then press Capture. The report is copied automatically.
            </div>
          {/if}
        {/if}
      </div>

      <!-- Thumb loader (scroll-gating diagnosis): pending = queue depth,
           blocked = the velocity gate's verdict, visible = the nearest row
           is inside the holdout radius (arms even mid-gesture), armed/dropped
           = session totals. A flick should show visible:true for the
           on-screen rows while blocked holds the pre-roll, then a burst of
           arming when it settles. -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('thumbs')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.thumbs ? '▾' : '▸'} THUMBS {thumbDebug ? `(${thumbDebug.pending})` : ''}</span>
        </button>
        {#if openSections.thumbs && thumbDebug}
          <div class="text-[10px]">
            <div>pending: {thumbDebug.pending} state: {thumbDebug.blocked ? (thumbDebug.visibleTier ? 'VISIBLE (scrolling)' : 'BLOCKED (scrolling)') : 'open'}{thumbDebug.stationary ? ' · settled' : ''}</div>
            <div>armed: {thumbDebug.armedTotal} cached: {thumbDebug.cachedTotal} dropped: {thumbDebug.droppedTotal}</div>
            <div>last armed: {thumbDebug.lastArmedAt ? `${Math.floor((Date.now() - thumbDebug.lastArmedAt) / 1000)}s ago` : 'never'}</div>
          </div>
        {/if}
      </div>

      <!-- Cover fetch outcomes (P6): failures (app-icon fallback), ladder
           step-downs (first-choice URL errored), mean arm→onload latency and
           the newest per-cover records. The post-arm half of the thumbnail
           diagnosis — a THUMBS section that says armed but a COVERS section
           showing failures/latency answers "didn't load" without deduction. -->
      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('covers')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.covers ? '▾' : '▸'} COVERS{coverStats ? ` (fail ${coverStats.failed})` : ''}</span>
        </button>
        {#if openSections.covers && coverStats}
          <div class="text-[10px]">
            <div>loaded: {coverStats.loaded} failed: {coverStats.failed} step-downs: {coverStats.stepDowns} micro-failed: {coverStats.microFailed}</div>
            <div>mean load: {coverStats.meanLoadMs !== null ? `${coverStats.meanLoadMs} ms` : '—'}</div>
            {#each coverStats.recent.slice(0, 8) as ev (ev.seq)}
              <div class="border-t border-white/5 py-0.5 {ev.outcome === 'failed' ? 'text-red-300' : ev.outcome === 'micro-failed' ? 'text-white/40' : ''}">
                +{Math.max(0, Math.round((Date.now() - ev.t) / 1000))}s {ev.role} {ev.size || ''} {ev.outcome === 'ok' ? `ok ${ev.loadMs !== null ? `${Math.round(ev.loadMs)}ms` : ''}${ev.ladderStep > 0 ? ` step${ev.ladderStep}` : ''}` : ev.outcome}
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <div class="mb-1 rounded bg-white/5 p-2">
        <button onclick={() => toggleSection('log')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
          <span>{openSections.log ? '▾' : '▸'} LOG ({errorLog.length})</span>
        </button>
        {#if openSections.log}
          {#if lastError}<div class="mb-1 text-red-300">last: {lastError}</div>{/if}
          <div class="max-h-40 overflow-auto whitespace-pre-wrap break-words text-[10px]">
            {#each errorLog as line}
              <div class="border-t border-white/5 py-0.5">{line}</div>
            {:else}
              <div class="text-white/30">no errors</div>
            {/each}
          </div>
        {/if}
      </div>

      {#if Capacitor.isNativePlatform()}
        <div class="mb-1 rounded bg-white/5 p-2">
          <button onclick={() => toggleSection('native')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
            <span>{openSections.native ? '▾' : '▸'} NATIVE STATE</span>
          </button>
          {#if openSections.native}
            <pre class="whitespace-pre-wrap break-words text-[10px]">{JSON.stringify(nativeState, null, 1) ?? 'loading…'}</pre>
            <div class="mt-1 border-t border-white/10 pt-1"></div>
            <pre class="whitespace-pre-wrap break-words text-[10px]">{JSON.stringify(nativeDebug, null, 1)}</pre>
          {/if}
        </div>
      {:else}
        <div class="mb-1 rounded bg-white/5 p-2">
          <button onclick={() => toggleSection('native')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
            <span>{openSections.native ? '▾' : '▸'} WEB engine</span>
          </button>
          {#if openSections.native}
            {#if engineDebug}
              <div class="text-[10px]">
                <div>ctx: {engineDebug.ctxState ?? 'no ctx'} ready:{String(engineDebug.webAudioReady)} failed:{String(engineDebug.webAudioFailed)} sr:{engineDebug.sampleRate ?? '—'}</div>
                <div>active: {engineDebug.activeElement} src:{String(engineDebug.activeSrc)} paused:{String(engineDebug.activePaused)} ended:{String(engineDebug.activeEnded)}</div>
                <div>time: {engineDebug.activeTime} / {engineDebug.activeDuration} rs:{engineDebug.activeReadyState}{engineDebug.mediaError ? ` ⚠ ${engineDebug.mediaError}` : ''}</div>
                <div>fade: dur:{engineDebug.crossfadeDuration} armed:{String(engineDebug.transitionArmed)} inFlight:{String(engineDebug.fadeInFlight)} target:{String(engineDebug.nextTrackArmed)} seekSup:{String(engineDebug.seekSuppressed)}</div>
                <div>eq: {engineDebug.convolverActive ? 'convolver' : engineDebug.eqProcessorReady ? 'worklet' : 'biquad'} bands:{engineDebug.eqBandCount} bypass:{String(engineDebug.eqBypassed)} graphic:{String(engineDebug.graphicEqMode)}</div>
                <div>st: live:{String(engineDebug.soundTouchLive)} fallback:{String(engineDebug.soundTouchFallback)} speed:{engineDebug.speed} pitch:{engineDebug.pitchOctaves} tape:{String(engineDebug.tapeMode)}</div>
                <div>rg: {engineDebug.replayGainMode} latency: {engineDebug.pipelineLatency}s</div>
              </div>
            {:else}
              <div class="text-[10px] text-white/30">engine snapshot unavailable</div>
            {/if}
            <div class="mt-1 border-t border-white/10 pt-1"></div>
            <div>active: {audioManager.activeElement?.src ? 'src yes' : 'no src'} paused:{String(audioManager.activeElement?.paused)} ended:{String(audioManager.activeElement?.ended)} time:{audioManager.activeElement?.currentTime?.toFixed(2) ?? '—'}</div>
            <div>gainA:{audioManager.gainA?.gain.value.toFixed(2) ?? '—'} gainB:{audioManager.gainB?.gain.value.toFixed(2) ?? '—'} preamp:{audioManager.preamp?.gain.value.toFixed(2) ?? '—'}</div>
          {/if}
        </div>
      {/if}

      {#if openSections.js}
        <div class="mb-1 rounded bg-white/5 p-2">
          <button onclick={() => toggleSection('js')} class="mb-1 flex w-full items-center justify-between font-bold text-yellow-300">
            <span>▾ FULL JS QUEUE</span>
          </button>
          <div class="max-h-40 overflow-auto whitespace-pre-wrap break-words text-[10px]">{combined.map((id, i) => `${i === q.activeIndex ? '▶' : ' '} ${i} ${id}`).join('\n')}</div>
        </div>
      {/if}

      <div class="rounded bg-white/5 p-2 text-[10px] text-white/70">
        <button onclick={() => toggleSection('js')} class="mr-2 underline">{openSections.js ? 'hide' : 'show'} full JS queue</button>
        Multi-skip repro: clear queue → restart app → skip → let it play through, ribbon stays up the whole time; Copy right after the jump. TRAIL read: engine trackChanged events with NO cmd between them = engine advanced itself; a CMD (engage/refreshQueue) with a far index = JS positioned it.
      </div>
    </div>
  {/if}
</div>

<style>
  pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
