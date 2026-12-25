<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { Capacitor, SystemBars, SystemBarType, SystemBarsStyle } from '@capacitor/core'
  import { currentTrack, queue, playbackState, initStores, settings, library, navidromeConnection, navidromeLoadStatus, metadataScanState, pushState, shuffleEnabled, currentTime, effectiveDuration, toggleShuffle, loopMode, sleepTimer } from './stores/appState'
  import { initEqStore } from './lib/eq/eqStore'
  import { startEqEngineSync } from './lib/eq/eqEngineSync'
  import { sleepTimerManager } from './lib/sleepTimer'
  import { loadLibraryFromNavidrome, showSavedLibrary } from './lib/syncEngine'
  import { ensureTagProbeAfterRestore, tagProbeState } from './lib/metadataScanner'
  import { deriveActivityStatus } from './lib/activityStatus'
  import { isHelperInput, shouldOpenShortcuts } from './lib/keyboardHelp'
  import { currentLayers, currentPage, goTo, initNavigation, navigate } from './lib/navigation'
  import { ICONS } from './lib/icons'
  import type { Tab } from './lib/navigationCore'
  import { clearSelection, selection } from './stores/selectionStore'
  import { tooltip } from './lib/tooltip'
  import ActivityStrip from './components/ActivityStrip.svelte'
  import { setCachedConfig } from './lib/navidromeApi'
  import { restoreLfmSession } from './lib/lastfmAuth'
  import { scrobbleFlushEngine } from './lib/scrobbleFlush'
  import { playbackManager } from './lib/playbackManager'
  import { audioManager } from './lib/audioManager'
  import { engine } from './lib/engineFacade'
  import { initNetworkMode, effectiveLowData } from './lib/networkMode'
  import { ensureFormatProbe } from './lib/formatProbe'
  import { installGlobalDebugCatches } from './lib/debugLog'
  import { get } from 'svelte/store'
  import SongsView from './views/SongsView.svelte'
  import AlbumsView from './views/AlbumsView.svelte'
  import ArtistsView from './views/ArtistsView.svelte'
  import SettingsView from './views/SettingsView.svelte'
  import QueueView from './views/QueueView.svelte'
  import TrackOptionsView from './views/TrackOptionsView.svelte'
  import PitchSpeedView from './views/PitchSpeedView.svelte'
  import EQView from './views/EQView.svelte'
  import VolumeView from './views/VolumeView.svelte'
  import DetailView from './views/DetailView.svelte'
  import DownloadsView from './views/DownloadsView.svelte'
  import { offlineNotice, offlineStats } from './stores/offlineDownloads'
  import { applyOfflineQueueFloorAtBoot, initOfflineDownloads, primeOfflineAvailability } from './lib/offlineManager'
  import { initServerFeedbackFlush } from './lib/serverFeedbackFlush'
  import LazyThumb from './components/LazyThumb.svelte'
  import LyricsView from './components/LyricsView.svelte'
  import { loadLyricsForTrack, lyricsState } from './lib/lyricsService'
  import DebugHud from './components/DebugHud.svelte'
  import ContextMenuHost from './components/ContextMenuHost.svelte'
  import ShortcutsHelp from './components/ShortcutsHelp.svelte'
  import TrackDetailsModal from './components/TrackDetailsModal.svelte'
  import { contextMenuTrigger } from './lib/contextMenuTrigger'
  import { closeContextMenu, contextMenuRequest, openContextMenu } from './lib/contextMenuStore'
  import EngineUnavailableBanner from './components/EngineUnavailableBanner.svelte'
  import SeekBar from './components/SeekBar.svelte'
  import TrackFeedback from './components/TrackFeedback.svelte'
  import BufferSpinner from './components/BufferSpinner.svelte'
  import PreloadSegments, { type PreloadSegment } from './components/PreloadSegments.svelte'
  import AppSlider from './components/AppSlider.svelte'
  import ClearableSearch from './components/ClearableSearch.svelte'
  import { bufferedRanges, preloadEntries } from './stores/loadStatus'
  import { currentLoadedFraction } from './lib/loadStatus'
  import { setupBufferMonitor } from './lib/bufferMonitor'
  import { advanceTargetIndex } from './lib/queueMutation'
  import { entryIdAt } from './lib/queueOccurrence'
  import { idleQueueLabel, transportToggleLabel } from './lib/transportLabels'
  import { loopToggleLabel } from './lib/loopLabel'
  import type { Track } from './stores/appState'

  // Where the user is lives in `lib/navigation.ts`: every open and close below
  // goes through it, so the system Back button does the same as ours.
  let view = $derived($currentPage.at)
  let topLayer = $derived($currentLayers.at(-1)?.at)
  /** The options sheets sit on the player; the queue replaces it. */
  let playerMounted = $derived(topLayer !== 'queue' && $currentLayers.some((l) => l.at === 'player'))
  /** Narrow-viewport Now Playing pane: artwork (false) vs lyrics (true).
   *  Reset per track when the new track has no lyrics (lyricsAvail). */
  let lyricsPaneMode = $state(false)
  /** Wide-viewport gate for the persistent lyrics/art split (matches md:). */
  let isWide = $state(false)
  /** Whether the current track has lyrics; gates the toggle and the wide split,
   *  so a song without them shows neither. While the next song's answer is on
   *  its way the last one stands: the pane must not blink or drop back to the
   *  artwork between two songs that both have lyrics. */
  let hasLyrics = $state(false)
  $effect(() => {
    if ($lyricsState.loading) return
    hasLyrics = $lyricsState.doc !== null
    if (!hasLyrics) lyricsPaneMode = false
  })
  // Loaded here and not by LyricsView: that view only exists once there are
  // lyrics, so a load of its own would never start. Only the track id is
  // reactive; the duration resolves later and must not start a second load.
  let lyricsTrackId = $derived(playerMounted ? $currentTrack?.trackId : undefined)
  $effect(() => {
    if (!lyricsTrackId) return
    loadLyricsForTrack(lyricsTrackId, { duration: get(effectiveDuration) || get(currentTrack)?.duration })
  })
  /** The track a PLAYER-surface context menu is showing details for. Uses the
   *  same modal as a library row, so the player does not grow a second details
   *  surface. */
  let playerDetailsTrack = $state<Track | null>(null)
  let searchQuery = $state('')
  let searchQueryDebounced = $state('')
  // Debounce the header search: every keystroke re-filters the active view,
  // so coalesce the burst (120ms) before it reaches the views.
  $effect(() => {
    const q = searchQuery
    const timer = setTimeout(() => { searchQueryDebounced = q }, 120)
    return () => clearTimeout(timer)
  })
  let initError = $state('')
  /** The failure is the LOCAL STORAGE layer — the banner then explains it and
   *  offers the Reload recovery (2026-10-13). */
  let storageBootFailed = $state(false)
  /** Set only after onMount's async boot chain resolves — the deterministic
   *  "ready" signal for the e2e smoke test (tests/e2e/smoke.spec.ts). Stays
   *  false on a boot failure, which the smoke test treats as a failed boot. */
  let appReady = $state(false)
  let debugHudEnabled = $state(false)

  /** Hard recovery from a boot-bricking failure: a reload creates a fresh
   *  document, and with it a fresh IndexedDB connection — the one reliable fix
   *  once WebKit has invalidated the handle (initStores' in-process reopen
   *  normally gets there first, see `storageHealth.ts`). Native playback is
   *  unaffected (the engine lives in the plugin, outside the webview) and the
   *  reloaded app re-adopts the playing track through the reload reconcile
   *  (E10). */
  function reloadApp() {
    try {
      window.location.reload()
    } catch {}
  }

  function checkDebugHud() {
    try {
      const params = new URLSearchParams(window.location.search)
      if (params.has('debug') || params.has('debugHud') || localStorage.getItem('mmdrome:debugHud') === '1') {
        debugHudEnabled = true
      }
    } catch {}
  }

  // global toggle for console / debug hud button
  if (typeof window !== 'undefined') {
    // @ts-ignore
    window.__toggleDebugHud = () => {
      debugHudEnabled = !debugHudEnabled
      try {
        if (debugHudEnabled) localStorage.setItem('mmdrome:debugHud', '1')
        else localStorage.removeItem('mmdrome:debugHud')
      } catch {}
    }
  }

  /** Ask the server for the current library, then start the background work
   *  that must see its answer. Never rejects. */
  async function refreshLibraryAtBoot(configured: boolean): Promise<void> {
    if (configured) {
      const s = $settings
      setCachedConfig({ baseUrl: s.navidromeUrl!, username: s.navidromeUser!, password: s.navidromePassword! })
      navidromeConnection.set({ connected: false, checking: true })
      navidromeLoadStatus.set({ loading: true, loaded: 0, failed: 0 })
      try {
        // Shared pipeline: connect → library + metadata seeding → server
        // lastScan → automatic incremental WebDAV scan when configured.
        const result = await loadLibraryFromNavidrome()
        navidromeConnection.set({ ...result.connection, checking: false })
        navidromeLoadStatus.set({
          loading: false,
          loaded: result.loadResult.loaded,
          failed: result.loadResult.failed,
          error: result.loadResult.error,
          cached: result.loadResult.cached,
          cancelled: result.loadResult.cancelled,
          failure: result.loadResult.failure,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        navidromeConnection.set({ connected: false, error: msg, checking: false })
        navidromeLoadStatus.set({ loading: false, loaded: 0, failed: 0, error: msg })
      }
      // Codec capability probe for the chosen transcode format, using a real
      // song id — a fake one would 404 and read as a decode failure. Verdicts
      // persist; a failed probe falls back to mp3 and says so in Settings.
      const probeTrack = $library.find((t) => t.trackId.startsWith('navidrome-'))
      if (probeTrack) {
        void ensureFormatProbe($settings.transcodeFormat ?? 'opus', probeTrack.trackId.replace(/^navidrome-/, '')).catch(() => {})
      }
    }

    // Restore the tag-evidence cache. Online reconnect scans already own the
    // lifecycle; the helper waits for that scan/tail and deduplicates through
    // the probe mutex. Offline startup is intentionally a no-op.
    if ($settings.webdavUrl && $settings.webdavUser && $settings.webdavToken
        && navigator.onLine !== false && !get(effectiveLowData)) {
      void ensureTagProbeAfterRestore().catch((err) => {
        console.warn('[metadata] restore tag probe failed:', err)
      })
    }

    // Offline downloads: verify stored bytes, reconcile against the library,
    // sync native pins. A storage failure degrades to "no downloads".
    void initOfflineDownloads()
      .then(() => {
        // SECOND, idempotent floor pass (2026-12-12): the reconcile above can
        // still mark a `ready` row stale (library-missing) or failed (its bytes
        // are gone), which the early boot trim could not know yet. Skipped once
        // the user has started something: the press owns the queue from then on.
        if (!get(currentTrack)) applyOfflineQueueFloorAtBoot()
      })
      .catch((err) => {
        console.warn('[offline] init failed:', err)
      })
  }

  onMount(async () => {
    initNavigation(dismissOverlay)
    checkDebugHud()
    // Lyrics/art split gate — keep in sync with the md: breakpoint (768px).
    const wideMq = window.matchMedia('(min-width: 768px)')
    isWide = wideMq.matches
    const onWideChange = (e: MediaQueryListEvent) => { isWide = e.matches }
    wideMq.addEventListener('change', onWideChange)
    if (Capacitor.isNativePlatform()) {
      // Light status bar content over the app's dark chrome (dynamic island area).
      SystemBars.setStyle({ style: SystemBarsStyle.Dark, bar: SystemBarType.StatusBar }).catch(() => {})
    }
    try {
      await initStores()
    } catch (err) {
      // A dead IndexedDB connection (iOS WebKit) that survived initStores'
      // own reopen-and-retry: the boot cannot continue — no settings means no
      // server, and no queue/metadata means an empty UI — so surface it with
      // the Reload affordance instead of a dead red line (2026-10-13).
      initError = 'Failed to initialize local storage: ' + (err instanceof Error ? err.message : String(err))
      storageBootFailed = true
      return
    }
    try {
      await initEqStore()
    } catch (err) {
      initError = 'Failed to initialize EQ settings: ' + (err instanceof Error ? err.message : String(err))
      return
    }

    // Network state FIRST (native: the plugin's NWPathMonitor snapshot; web:
    // the Network Information API hint) so every automatic operation below is
    // gated on the effective low-data mode before it can fire. Everything
    // above this line is local-only (Dexie + session restores).
    await initNetworkMode()

    // Cold offline start (2026-12-12): learn what THIS DEVICE can play before
    // anything reads the restored queue. The live preload store is fed by
    // engine/preloader events and is empty on a cold start, so without this
    // probe a cached row was refused as "not downloaded". Then, only when the
    // boot is CONFIRMED offline and the probe is KNOWN, the restored queue is
    // trimmed to those rows — a queue of streams that cannot open is not a
    // queue. Both steps are local-only and never block boot.
    await primeOfflineAvailability().catch((err) => {
      console.warn('[offline] boot probe failed:', err)
    })
    // Self-guarded: offline-only, and only when the probe is KNOWN.
    applyOfflineQueueFloorAtBoot()

    // Held rating/loved edits (2026-12-12): drain what a previous session
    // could not write while offline. Deferred when offline or the credentials
    // are parked, and re-run on the connection edge; never blocks boot.
    initServerFeedbackFlush()

    // Global catch-alls (2026-09-20): uncaught exceptions/rejections record
    // into the debug ring from now on — a crash-shaped failure is visible in
    // a Copy dump taken after the fact, without the HUD ever having been open.
    installGlobalDebugCatches()

    // Direct-scrobbler wiring: restore the Last.fm session before the playback
    // manager enables the tracker, and start the durable flush engine.
    await restoreLfmSession()
    scrobbleFlushEngine.init()
    // Low data mode suspends the automatic flush — the BOOT-TIME gate read
    // only (LDM may already be engaged when the engine inits). The engage/lift
    // TRANSITIONS live in the playback manager's LDM edge subscription, which
    // owns the flip + the one-kick-on-lift in the correct order.
    scrobbleFlushEngine.setAutoFlushEnabled(!get(effectiveLowData))

    // The library saved by the last load goes on screen first; the server is
    // asked afterwards. Playback starts only once the library is there: the
    // native reload reconcile PAUSES an engine that plays a track the library
    // does not know. With nothing saved there is nothing to show or play, so
    // the first load is waited for.
    const configured = Boolean($settings.navidromeUrl && $settings.navidromeUser && $settings.navidromePassword)
    const saved = configured && await showSavedLibrary().catch((err) => {
      console.warn('[sync] could not read the saved library:', err)
      return false
    })
    const refreshed = refreshLibraryAtBoot(configured)
    if (!saved) await refreshed

    await playbackManager.init()

    // EQ → engine LAST: the manager's init engaged the native engine and the
    // EQ session is already restored, so this subscription's boot push lands on
    // a live graph — and from here every EQ transition reaches the audio
    // through this one path instead of per-handler pushes (eqEngineSync).
    startEqEngineSync()

    if (navigator.storage?.persist) {
      navigator.storage.persist()
    }

    appReady = true
  })

  /** Close the top layer. With no track the sheets underneath have nothing to
   *  show, so everything closes. */
  function closeLayer() {
    if ($currentTrack || $currentLayers.length === 1) navigate.back()
    else navigate.closeLayers()
  }

  /** Put away the topmost menu, popover, dialog or selection. Back does this
   *  before it leaves a screen. */
  function dismissOverlay(): boolean {
    if ($contextMenuRequest) {
      closeContextMenu()
      return true
    }
    if (volOpen || sleepOpen) {
      volOpen = sleepOpen = false
      return true
    }
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (dialog) {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      return true
    }
    if ($selection.mode) {
      clearSelection()
      return true
    }
    return false
  }

  // Escape closes the layer on top. Menus, popovers, sliders and the selection
  // bar mark the key as handled; a dialog has its own Escape.
  $effect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || !topLayer) return
      if (document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && isHelperInput(event.target)) return
      event.preventDefault()
      closeLayer()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  // Focus follows the layers: into the one that opens, back to what opened it
  // when it closes. What a layer covers is `inert`, so focus left behind would
  // be nowhere.
  const openers: (Element | null)[] = []
  let layerDepth = 0
  $effect.pre(() => {
    const depth = $currentLayers.length
    if (depth === layerDepth) return
    const opening = depth > layerDepth
    layerDepth = depth
    if (opening) openers[depth - 1] = document.activeElement
    void tick().then(() => {
      const opener = opening ? null : openers[depth]
      const target = opener?.isConnected ? opener : document.querySelector('[data-layer]:not([inert])')
      if (target instanceof HTMLElement) target.focus({ preventScroll: true })
    })
  })

  function formatTime(sec: number): string {
    if (!isFinite(sec) || sec < 0) return '0:00'
    const m = Math.floor(sec / 60)
    const s = Math.floor(sec % 60)
    return `${m}:${s.toString().padStart(2, '0')}`
  }

  function toggleLoop() {
    loopMode.update((m) => m === 'none' ? 'one' : m === 'one' ? 'all' : 'none')
  }

  let volOpen = $state(false)
  let volValue = $state(engine.volume)
  let volTriggerEl = $state<HTMLButtonElement | null>(null)
  let shortcutsOpen = $state(false)
  let shortcutsTriggerEl = $state<HTMLButtonElement | null>(null)

  function openShortcuts(e: MouseEvent) {
    // Capture the trigger so ModalShell's focus return + closeShortcuts'
    // safety net land back on THIS button rather than on <body>.
    shortcutsTriggerEl = e.currentTarget as HTMLButtonElement
    if (!shortcutsOpen) shortcutsOpen = true
  }

  /** Keyboard path to openShortcuts: no click involved, so there is no
   *  trigger to capture — closeShortcuts' safety net is skipped and the
   *  dialog's native focus return handles it (the trigger is whatever
   *  element the `?` keydown came from). */
  function openShortcutsFromKeyboard() {
    if (!shortcutsOpen) shortcutsOpen = true
  }

  function closeShortcuts() {
    shortcutsOpen = false
    // ModalShell's own focus return is the primary path (it captured the
    // trigger on open); this is only a safety net if the sheet was opened
    // from a detached trigger.
    if (shortcutsTriggerEl?.isConnected) shortcutsTriggerEl.focus({ preventScroll: true })
  }

  // `?` opens the sheet from anywhere outside a text field. The gate lives
  // in the pure keyboardHelp module so the input/modifier rules stay
  // unit-testable (F2); this effect only owns the listener lifecycle.
  $effect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (shortcutsOpen) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (shouldOpenShortcuts(event, target)) {
        event.preventDefault()
        openShortcutsFromKeyboard()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  /** The volume button's click: capture the trigger for focus return (the
   *  popover effect reads volTriggerEl when the popover closes). */
  function toggleVolumePopover(e: MouseEvent) {
    e.stopPropagation()
    volTriggerEl = e.currentTarget as HTMLButtonElement
    sleepOpen = false
    volOpen = !volOpen
  }

  function updateVolumePopover() {
    engine.setMasterVolume(volValue)
  }

  $effect(() => {
    if (!volOpen) return
    volValue = engine.volume
    function handler(e: MouseEvent) {
      if (!(e.target as HTMLElement).closest('[data-volume-popover]')) {
        volOpen = false
        if (volTriggerEl?.isConnected) volTriggerEl.focus({ preventScroll: true })
      }
    }
    tick().then(() => {
      const first = document.querySelector<HTMLElement>('[data-volume-popover] [role="slider"]')
      first?.focus({ preventScroll: true })
    })
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        volOpen = false
        if (volTriggerEl?.isConnected) volTriggerEl.focus({ preventScroll: true })
        return
      }
      if (e.key === 'Tab') {
        // `role="dialog"` implies a focus trap: keep Tab cycling inside the
        // popover while it is open (Escape/blur still close it).
        const popover = document.querySelector<HTMLElement>('[data-volume-popover]')
        if (!popover) return
        const focusables = Array.from(popover.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]:not([tabindex="-1"])'))
          .filter((el) => !el.hasAttribute('disabled'))
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus({ preventScroll: true })
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus({ preventScroll: true })
        }
      }
    }
    document.addEventListener('click', handler)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', handler)
      document.removeEventListener('keydown', onKeyDown)
    }
  })

  let sleepOpen = $state(false)
  let sleepMinutes = $state(30)
  let sleepTriggerEl = $state<HTMLButtonElement | null>(null)

  function toggleSleepPopover(e: MouseEvent) {
    e.stopPropagation()
    sleepMinutes = $sleepTimer.minutes || 30
    sleepOpen = !sleepOpen
    volOpen = false
    sleepTriggerEl = e.currentTarget as HTMLButtonElement
  }

  function askSleepTimer() {
    sleepTimerManager.set('minutes', sleepMinutes, true)
    sleepOpen = false
  }

  function sleepEndOfTrack() {
    sleepTimerManager.set('endOfTrack', 0, true)
    sleepOpen = false
  }

  function cancelSleepTimer() {
    sleepTimerManager.set('minutes', sleepMinutes, false)
    sleepOpen = false
  }

  $effect(() => {
    if (!sleepOpen) return
    function handler(e: MouseEvent) {
      if (!(e.target as HTMLElement).closest('[data-sleep-popover]')) {
        sleepOpen = false
        if (sleepTriggerEl?.isConnected) sleepTriggerEl.focus({ preventScroll: true })
      }
    }
    tick().then(() => {
      const first = document.querySelector<HTMLElement>('[data-sleep-popover] input, [data-sleep-popover] button')
      first?.focus({ preventScroll: true })
    })
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        sleepOpen = false
        if (sleepTriggerEl?.isConnected) sleepTriggerEl.focus({ preventScroll: true })
        return
      }
      if (e.key === 'Tab') {
        // `role="dialog"` implies a focus trap: keep Tab cycling inside the
        // popover while it is open (Escape/blur still close it).
        const popover = document.querySelector<HTMLElement>('[data-sleep-popover]')
        if (!popover) return
        const focusables = Array.from(popover.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]:not([tabindex="-1"])'))
          .filter((el) => !el.hasAttribute('disabled'))
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus({ preventScroll: true })
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus({ preventScroll: true })
        }
      }
    }
    document.addEventListener('click', handler)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', handler)
      document.removeEventListener('keydown', onKeyDown)
    }
  })

  let sleepDisplay = $derived.by(() => {
    const t = $sleepTimer
    if (!t.active) return ''
    if (t.mode === 'endOfTrack') return 'End of track'
    const m = Math.ceil(t.remainingSeconds / 60)
    return `${m} min`
  })

 function seekValue(t: number) {
     playbackManager.seek(t)
   }

  /** Upcoming-window preload segments for Now Playing (at most 5 — ambient,
   *  the queue rows are the operable surface). Empty when preloading is off. */
  let preloadSegments = $derived.by((): PreloadSegment[] => {
    const n = $settings.preloadTracks ?? 0
    if (n <= 0) return []
    const q = $queue
    const ids = [...q.userQueue, ...q.autoQueue]
    const idx = advanceTargetIndex(q, ids, $currentTrack?.trackId)
    if (idx < 0 || idx >= ids.length) return []
    const entries = $preloadEntries
    const byId = new Map($library.map((t) => [t.trackId, t] as const))
    return ids.slice(idx, idx + Math.min(n, 5)).map((id, offset) => ({
      key: entryIdAt(q.userQueue, q.autoQueue, idx + offset)!,
      id,
      title: byId.get(id)?.title ?? id,
      entry: entries[id],
    }))
  })

  $effect(() => {
    if (Capacitor.isNativePlatform()) return
    const handler = () => currentTime.set(audioManager.playbackElement.currentTime)
    audioManager.a.addEventListener('timeupdate', handler)
    audioManager.b.addEventListener('timeupdate', handler)
    // Buffered-range mirror for the shared SeekBar (web HTMLAudio only —
    // native has no element, the store stays empty and the bar degrades).
    const teardownMonitor = setupBufferMonitor({
      getElements: () => [audioManager.a, audioManager.b],
      getActiveElement: () => audioManager.playbackElement,
      getDuration: () => get(effectiveDuration),
    })
    return () => {
      audioManager.a.removeEventListener('timeupdate', handler)
      audioManager.b.removeEventListener('timeupdate', handler)
      teardownMonitor()
    }
  })

  let sliderValue = $derived($currentTime)

  let sliderMax = $derived($effectiveDuration > 0 ? $effectiveDuration : 1)

  let queueSize = $derived($queue.userQueue.length)
  /** With no track and no rows the transport has nothing to act on. */
  let canPlay = $derived($currentTrack !== null || queueSize + $queue.autoQueue.length > 0)
  let idleLabel = $derived(idleQueueLabel(queueSize, $queue.autoQueue.length))

  /** Mini-player progress % (the island's bottom rail). Clamped to [0,100]. */
  let railPct = $derived(
    sliderMax > 0 ? Math.min(100, Math.max(0, (sliderValue / sliderMax) * 100)) : 0
  )

  /** The cached-fallback story the activity strip may tell. A CONNECTED
   *  connection is authoritative: without that gate a stale load-status error
   *  kept a rejected credential on screen after Test Connection succeeded
   *  (D-04 auth case — the strip must go quiet once the server answers). */
  let navFallback = $derived(
    $navidromeConnection.connected
      ? { error: undefined, failure: undefined }
      : {
          error: $navidromeConnection.error ?? $navidromeLoadStatus.error,
          failure: $navidromeConnection.failure ?? $navidromeLoadStatus.failure,
        }
  )

  let activityStatus = $derived(
    deriveActivityStatus({
      navChecking: $navidromeConnection.checking,
      navLoading: $navidromeLoadStatus.loading,
      navConnected: $navidromeConnection.connected,
      libraryEmpty: $library.length === 0,
      navCached: $navidromeLoadStatus.cached,
      navCancelled: $navidromeLoadStatus.cancelled,
      navError: navFallback.error,
      navFailure: navFallback.failure,
      scanStatus: $metadataScanState.status,
      scanScanned: $metadataScanState.progress.scanned,
      scanTotal: $metadataScanState.progress.total,
      probeActive: $tagProbeState.active,
      probeDone: $tagProbeState.done,
      probeRemaining: $tagProbeState.remaining,
      pushActive: $pushState.active,
      pushDone: $pushState.done,
      pushTotal: $pushState.total,
      offlineCount: $offlineStats.count,
    })
  )

  const sheetLabels = { trackOptions: 'Track options', pitchSpeed: 'Pitch and speed', eq: 'Equalizer', volume: 'Volume', detail: 'Track details' }

  const tabs: { id: Tab; label: string; icon: string }[] = [
    { id: 'songs', label: 'Songs', icon: 'M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z' },
    { id: 'albums', label: 'Albums', icon: ICONS.album },
    { id: 'artists', label: 'Artists', icon: ICONS.artist },
    { id: 'settings', label: 'Settings', icon: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 00.12-.61l-1.92-3.32a.488.488 0 00-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 00-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 00-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z' },
  ]

  /**
   * Hold / right-click on a PLAYER surface (mini player, expanded Now Playing)
   * targets the current track. Details opens the shared TrackDetailsModal —
   * the player surfaces get the row's command set instead of a second one.
   */
  function openCurrentTrackMenu(position: { x: number; y: number }, trigger: HTMLElement) {
    const track = $currentTrack
    if (!track) return
    openContextMenu({
      target: { kind: 'track', track, onDetails: () => { playerDetailsTrack = track } },
      x: position.x,
      y: position.y,
      trigger,
    })
  }
</script>

<div class="flex h-dvh flex-col bg-background text-primary safe-area-top safe-area-x" data-app-ready={appReady || undefined} inert={topLayer !== undefined}>
  <!-- ─── Sticky Header ─── -->
  {#if view !== 'settings' && view !== 'downloads'}
    <header class="sticky top-0 z-30 flex flex-col bg-background">
      <div class="flex items-center gap-2 px-4 py-1.5">
        <div class="relative flex-1">
          <!-- Icon-only search affordance (review 2026-09-11): no placeholder
               text; the magnifier rides inside the pill. -->
          <svg class="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
          <ClearableSearch
            bind:value={searchQuery}
            label="Fuzzy search tracks, artists, albums"
            class="h-11 rounded-full bg-white/5 py-2 pl-11 pr-11 text-sm text-primary outline-none ring-1 ring-white/10 transition-colors focus:ring-2 focus:ring-accent-ring-strong"
          />
        </div>
        <button
          type="button"
          use:tooltip
          onclick={() => navigate.to({ at: 'downloads' })}
          class="rounded-full p-2 text-muted transition-colors hover:text-primary"
          aria-label="Downloads"
          data-testid="open-downloads"
        >
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z" /></svg>
        </button>
        <!-- Not on touch-only devices, which have no keyboard to use them with.
             `?` still opens the sheet when one is attached. -->
        <button
          type="button"
          use:tooltip
          onclick={openShortcuts}
          class="hidden rounded-full p-2 any-pointer-fine:block text-muted transition-colors hover:text-primary"
          aria-label="Keyboard shortcuts"
          aria-keyshortcuts="?"
          aria-haspopup="dialog"
        >
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M18 14h.01M9 14h6"/></svg>
        </button>
      </div>
      <ActivityStrip status={activityStatus} onclick={() => { if (activityStatus) goTo.settings(activityStatus.targetTab) }} />
    </header>
  {/if}

  {#if initError}
    <div class="mx-4 mt-2 rounded-lg bg-red-900/40 px-4 py-3 text-xs text-red-300 ring-1 ring-red-800/50" role="alert">
      <p class="break-words">{initError}</p>
      {#if storageBootFailed}
        <p class="mt-1.5 text-red-200/80">
          iOS occasionally drops the local database connection under memory pressure. Reloading
          reconnects it — playback continues and your queue, settings and library are restored.
        </p>
      {/if}
      <button
        type="button"
        onclick={reloadApp}
        class="mt-2 rounded-full bg-red-300/20 px-3.5 py-1.5 font-semibold text-red-100 ring-1 ring-red-300/30 transition-colors hover:bg-red-300/30 active:scale-95"
      >
        Reload app
      </button>
    </div>
  {/if}

  {#if $offlineNotice && view !== 'downloads'}
    <div class="mx-4 mb-1 flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200 ring-1 ring-amber-500/25" role="status">
      <span class="flex-1">{$offlineNotice}</span>
      <button type="button" onclick={() => offlineNotice.set(null)} aria-label="Dismiss" class="text-amber-200/70 hover:text-amber-100">✕</button>
    </div>
  {/if}

  <!-- ─── Main View Container ─── -->
  <main class="flex min-h-0 flex-1 flex-col overflow-hidden">  {#if view === 'songs'}
    <SongsView searchQuery={searchQueryDebounced} />
  {:else if view === 'albums'}
      <AlbumsView searchQuery={searchQueryDebounced} openKey={$currentPage.open} />
    {:else if view === 'artists'}
      <ArtistsView searchQuery={searchQueryDebounced} openArtist={$currentPage.open} />
    {:else if view === 'downloads'}
      <DownloadsView onclose={navigate.back} />
    {:else if view === 'settings'}
      <SettingsView
        section={$currentPage.at === 'settings' ? $currentPage.open : undefined}
        oneqopen={() => navigate.layer('eq')}
        ondownloads={() => navigate.to({ at: 'downloads' })}
      />
    {/if}
  </main>

  <!-- ─── Bottom Bar: Mini Player + Tab Nav ─── -->
  <div class="flex flex-col overflow-hidden">
    <!-- Mini-player island: rounded card floating on a padded strip (matching
         the queue view's action island) instead of an edge-to-edge band. -->
    <div class="px-3 pb-2.5 pt-1">
    <!-- The play target is one real button stretched over the island; the
         transport buttons are its siblings above it. Nested in a button-role
         container they were invalid, and pressing one with the keyboard also
         opened the player. tabindex="-1" only lets the context menu return
         focus here. -->
    <div
      data-testid="mini-player"
      tabindex="-1"
      use:contextMenuTrigger={{ onOpen: openCurrentTrackMenu, disabled: !$currentTrack }}
      class="ui-island relative flex items-center gap-3 overflow-hidden px-3 py-2.5 transition-colors hover:bg-white/5"
    >
      <!-- Progress: a 2px accent bar INSET at the island's bottom (user
           request: bottom, not top; not clipped by the rounded corners). -->
      {#if $currentTrack}
        <div class="absolute inset-x-3 bottom-0 h-0.5 rounded-t-full bg-white/10" aria-hidden="true">
          <div class="h-full rounded-t-full bg-accent" style="width: {railPct}%;"></div>
        </div>
      {/if}
      <button
        type="button"
        onclick={() => navigate.layer('player')}
        class="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-md text-left after:absolute after:inset-0"
      >
      {#if $currentTrack}
      <LazyThumb track={$currentTrack} cssPx={48} wrapperClass="h-12 w-12 flex-shrink-0 rounded-md" />
        <div class="min-w-0 flex-1">
          <p class="truncate text-base font-medium text-primary">{$currentTrack.title}</p>
          <p class="truncate text-sm text-muted">{$currentTrack.artist}</p>
        </div>
      {:else}
        <div class="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-md bg-white/5">
          <svg class="h-6 w-6 text-muted" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
        </div>
        <div class="min-w-0 flex-1">
          <p class="truncate text-base font-medium text-primary">Not playing</p>
          <p class="truncate text-sm text-muted">{idleLabel}</p>
        </div>
      {/if}
      </button>
      <div class="relative flex flex-shrink-0 items-center gap-1">
        <button use:tooltip data-no-context-menu class="rounded-full p-2 text-muted transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-30" aria-label="Previous track" disabled={!canPlay} onclick={() => playbackManager.prev()}>
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/></svg>
        </button>
        <button use:tooltip data-no-context-menu class="rounded-full bg-neutral-300 p-2 text-black transition-transform hover:scale-105 disabled:pointer-events-none disabled:opacity-30" aria-label={transportToggleLabel($playbackState)} disabled={!canPlay} onclick={() => playbackManager.togglePlayPause()}>
          {#if $playbackState === 'playing' || $playbackState === 'buffering'}
            <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6zm8 0h4v16h-4z"/></svg>
          {:else}
            <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          {/if}
        </button>
        <button use:tooltip data-no-context-menu class="rounded-full p-2 text-muted transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-30" aria-label="Next track" disabled={!canPlay} onclick={() => playbackManager.next()}>
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zm10-12v12h2V6h-2z"/></svg>
        </button>
      </div>
    </div>
    </div>

    <nav class="flex bg-surface safe-area-bottom">
      {#each tabs as tab (tab.id)}
        <button
          onclick={() => navigate.tab(tab.id)}
          class="flex flex-1 flex-col items-center gap-1 py-3 text-xs font-medium transition-colors hover:text-primary"
          class:text-accent={view === tab.id}
          class:text-muted={view !== tab.id}
          aria-current={view === tab.id ? 'page' : undefined}
        >
          <!-- Active tab = solid accent icon+text, nothing else. -->
          <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor">
            <path d={tab.icon} />
          </svg>
          <span>{tab.label}</span>
        </button>
      {/each}
    </nav>
  </div>
</div>

<!-- ─── Full-Screen Now Playing Overlay ─── -->
{#if playerMounted}
  <div class="fixed inset-0 z-40 flex flex-col bg-background outline-none safe-area-full" role="region" aria-label="Player" tabindex="-1" data-layer="player" inert={topLayer !== 'player'}>
    <!-- Header -->
    <div class="flex items-center justify-between px-4 py-1.5">
      <button use:tooltip onclick={closeLayer} class="rounded-full p-2.5 text-muted transition-colors hover:text-primary" aria-label="Close player">
        <svg class="h-7 w-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5m7-7-7 7 7 7"/></svg>
      </button>
      <div class="flex items-center gap-1">
        <span class="text-sm font-medium text-muted">Now Playing</span>
      </div>
      <button use:tooltip onclick={() => navigate.layer('queue')} class="rounded-full p-2.5 text-muted transition-colors hover:text-primary" aria-label="Open queue">
        <svg class="h-7 w-7" viewBox="0 0 24 24" fill="currentColor"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>
      </button>
    </div>

    {#if $currentTrack}
      <!-- Lyrics + art split (user decision 2026-09-14): side-by-side on md+
           viewports; narrow viewports cannot fit both, so an explicit toggle
           chip swaps the pane (default = artwork) — the transport, seekbar and
           utility row stay visible in every case. -->
      <div class="relative flex min-h-0 flex-1 items-stretch gap-4 px-8 pt-2">
        <!-- Wide viewports show the split ONLY when there is something in the
             lyrics half (a loading spinner counts — it resolves in ms); a
             lyric-less track keeps the classic centred artwork, no dead panel. -->
        {#if (isWide && hasLyrics) || (!isWide && lyricsPaneMode)}
          <div class="min-h-0 flex-1">
            <LyricsView />
          </div>
        {/if}
        {#if isWide || !lyricsPaneMode}
          <div class="flex min-h-0 flex-1 items-center justify-center">
            <!-- Square by its HEIGHT, limited by the space there is both ways:
                 by width alone it covered the row below on a short screen. -->
            <div
              class="relative aspect-square h-[min(24rem,100%,calc(100vw-4rem))] overflow-hidden rounded-2xl bg-surface-hover shadow-2xl md:h-[min(24rem,100%,calc(50vw-3rem))]"
              use:contextMenuTrigger={{ onOpen: openCurrentTrackMenu }}
            >
              <LazyThumb track={$currentTrack} cssPx={384} surface="hero" wrapperClass="h-full w-full" />
              {#if $playbackState === 'buffering'}
                <!-- Absolute overlay: no layout impact. A soft scrim + ring keeps
                  it clearly visible without shouting over the artwork. -->
                <div class="absolute inset-0 flex items-center justify-center bg-black/35">
                  <BufferSpinner sizeClass="h-10 w-10" />
                </div>
              {/if}
            </div>
          </div>
        {/if}
        {#if !isWide && hasLyrics}
          <button
            onclick={() => (lyricsPaneMode = !lyricsPaneMode)}
            class="absolute right-2 top-0 flex items-center gap-1.5 rounded-full bg-surface/95 px-4 py-2 text-xs font-medium text-muted shadow-lg ring-1 ring-white/15 transition-colors hover:text-primary"
            aria-label={lyricsPaneMode ? 'Show artwork' : 'Show lyrics'}
          >
            <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              {#if lyricsPaneMode}
                <path d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/>
              {:else}
                <path d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/>
              {/if}
            </svg>
            {lyricsPaneMode ? 'Art' : 'Lyrics'}
          </button>
        {/if}
      </div>

      <!-- Utility Row: preload strip + Loop + Volume + Sleep. The strip is a
        fixed w-24 box pushed left (buttons stay end-anchored in both states),
        so fills never move the existing controls. -->
      <div class="flex w-full items-center gap-1 px-6 pt-2">
        {#if preloadSegments.length > 0}
          <div class="mr-auto w-24">
            <PreloadSegments segments={preloadSegments} />
          </div>
        {/if}
        <div class="ml-auto flex items-center gap-1">
        <button use:tooltip onclick={toggleLoop} class="rounded-full p-2 transition-colors" class:text-accent={$loopMode !== 'none'} class:text-muted={$loopMode === 'none'} aria-label={loopToggleLabel($loopMode)} aria-pressed={$loopMode !== 'none'}>
          <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor">
            <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/>
            {#if $loopMode === 'one'}
              <text x="12" y="16" text-anchor="middle" font-size="7" font-weight="bold" fill="currentColor">1</text>
            {:else if $loopMode === 'all'}
              <text x="12" y="16" text-anchor="middle" font-size="7" font-weight="bold" fill="currentColor">A</text>
            {/if}
          </svg>
        </button>
        <div class="relative" data-volume-popover>
          <button use:tooltip onclick={toggleVolumePopover} class="rounded-full p-2 text-muted transition-colors hover:text-primary" aria-label="Volume" aria-haspopup="dialog" aria-expanded={volOpen}>
            <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor">
              <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>
            </svg>
          </button>
          {#if volOpen}
            <div role="dialog" aria-label="Volume" class="absolute bottom-full right-0 z-50 mb-2 w-52 rounded-lg bg-surface px-3 py-3 shadow-xl ring-1 ring-white/10">
              <span class="mb-2 block min-w-[4ch] text-center text-xs tabular-nums text-muted">{(volValue * 100).toFixed(0)}%</span>
              <!-- Horizontal AppSlider (the popover already opens on tap): a
                   horizontal drag is more thumb-real-estate than the old
                   rotated 32px-wide track, and matches every other slider. -->
              <AppSlider
                bind:value={volValue}
                min={0}
                max={2}
                step={0.01}
                label="Volume"
                onInput={updateVolumePopover}
              />
            </div>
          {/if}
        </div>
        <div class="relative" data-sleep-popover>
          <button use:tooltip onclick={toggleSleepPopover} class="rounded-full p-2 transition-colors" class:text-accent={$sleepTimer.active} class:text-muted={!$sleepTimer.active} aria-label="Sleep timer" aria-haspopup="dialog" aria-expanded={sleepOpen}>
            <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 2a10 10 0 100 20 10 10 0 000-20zm.5 6a.5.5 0 011 0v4.25l3 1.8a.5.5 0 01-.25.93.5.5 0 01-.25-.07l-3.25-1.95a.5.5 0 01-.25-.43V8a.5.5 0 01.5-.5z"/>
            </svg>
          </button>
          {#if sleepOpen}
            <div role="dialog" aria-label="Sleep timer" class="absolute bottom-full right-0 z-50 mb-2 w-56 rounded-lg bg-surface p-3 shadow-xl ring-1 ring-white/10">
              <p class="mb-2 text-sm font-medium text-primary">Sleep Timer</p>
              {#if $sleepTimer.active}
                <p class="mb-2 text-sm text-muted">Active — {$sleepTimer.mode === 'endOfTrack' ? 'end of track' : sleepDisplay}</p>
              {/if}
              <div class="space-y-2">
                <div class="flex items-center gap-2">
                  <label for="sleep-minutes" class="sr-only">Minutes</label>
                  <input
                    id="sleep-minutes"
                    type="number"
                    min="1"
                    max="120"
                    bind:value={sleepMinutes}
                    class="w-20 rounded bg-surface-hover px-2 py-1.5 text-sm text-primary ring-1 ring-white/10 outline-none"
                  />
                  <span class="text-sm text-muted" aria-hidden="true">minutes</span>
                  <button onclick={askSleepTimer} class="btn-primary btn-sm">Start</button>
                </div>
                <div class="flex items-center gap-2">
                  <button onclick={sleepEndOfTrack} class="btn-secondary btn-sm flex-1">End of Track</button>
                  {#if $sleepTimer.active}
                    <button onclick={cancelSleepTimer} class="rounded-lg px-3 py-1.5 text-sm font-medium text-red-400 hover:bg-surface-hover">Cancel</button>
                  {/if}
                </div>
              </div>
            </div>
          {/if}
        </div>
        </div>
      </div>

      <!-- Track Info -->
      <div
        class="w-full min-w-0 px-6 pt-2"
        data-testid="now-playing-track"
        use:contextMenuTrigger={{ onOpen: openCurrentTrackMenu }}
      >
        <h2 class="truncate text-2xl font-bold text-primary">{$currentTrack.title}</h2>
        <!-- Names, not controls: they read as text and brighten like every
             other link in the app. Back returns to the player. -->
        <button type="button" class="block max-w-full truncate py-0.5 text-left text-base text-muted transition-colors hover:text-primary" aria-label="Go to artist {$currentTrack.artist}" onclick={() => goTo.artist($currentTrack)}>{$currentTrack.artist}</button>
        <button type="button" class="block max-w-full truncate py-0.5 text-left text-sm text-muted transition-colors hover:text-primary" aria-label="Go to album {$currentTrack.album}" onclick={() => goTo.album($currentTrack)}>{$currentTrack.album}</button>
        <TrackFeedback track={$currentTrack} />
      </div>

      <!-- Seek Bar -->
      <div class="px-6 pt-2">
        <div class="flex items-center gap-3">
          <span class="w-10 text-right text-xs tabular-nums text-muted">{formatTime(sliderValue)}</span>
          <div class="min-w-0 flex-1">
            <SeekBar
              value={sliderValue}
              max={sliderMax}
              buffered={$bufferedRanges}
              loadedFraction={currentLoadedFraction($preloadEntries[$currentTrack?.trackId ?? ''])}
              label="Seek"
              valueText="{formatTime(sliderValue)} of {formatTime($effectiveDuration)}"
              onSeek={seekValue}
            />
          </div>
          <span class="w-10 text-xs tabular-nums text-muted">{formatTime($effectiveDuration)}</span>
        </div>
      </div>
    {:else}
      <!-- Empty State -->
      <div class="flex flex-1 flex-col items-center justify-center gap-3 px-8">
        <div class="flex h-20 w-20 items-center justify-center rounded-full bg-surface-hover">
          <svg class="h-10 w-10 text-muted" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
        </div>
        <h2 class="text-xl font-bold text-primary">No track playing</h2>
        <p class="text-sm text-muted">{idleLabel}</p>
      </div>
    {/if}

    <!-- Controls: every transport button the SAME size (p-3 pad around a
         24/28/36px glyph); shuffle + options hang at the edges without
         shifting the centered play group. -->
    <div class="flex items-center justify-center gap-3 px-6 pt-4">
      <button use:tooltip onclick={() => { toggleShuffle() }} class="rounded-full p-3 transition-colors" class:text-accent={$shuffleEnabled} class:hover:text-accent={$shuffleEnabled} class:text-muted={!$shuffleEnabled} class:hover:text-primary={!$shuffleEnabled} aria-pressed={$shuffleEnabled} aria-label="Toggle shuffle" data-testid="shuffle-transport">
        <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
      </button>
      <button use:tooltip class="rounded-full p-3 text-muted transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-30" aria-label="Previous track" disabled={!canPlay} onclick={() => playbackManager.prev()}>
        <svg class="h-8 w-8" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/></svg>
      </button>
      <button use:tooltip class="rounded-full bg-neutral-300 p-3.5 text-black transition-colors hover:opacity-80 disabled:pointer-events-none disabled:opacity-30" aria-label={transportToggleLabel($playbackState)} disabled={!canPlay} onclick={() => playbackManager.togglePlayPause()}>
        {#if $playbackState === 'playing' || $playbackState === 'buffering'}
          <svg class="h-9 w-9" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6zm8 0h4v16h-4z"/></svg>
        {:else}
          <svg class="h-9 w-9" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
        {/if}
      </button>
      <button use:tooltip class="rounded-full p-2.5 text-muted transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-30" aria-label="Next track" disabled={!canPlay} onclick={() => playbackManager.next()}>
        <svg class="h-8 w-8" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zm10-12v12h2V6h-2z"/></svg>
      </button>
      <button
        use:tooltip
        onclick={() => navigate.layer('trackOptions')}
        disabled={!$currentTrack}
        class="rounded-full p-3 text-muted transition-colors disabled:cursor-not-allowed disabled:opacity-30 hover:text-primary"
        aria-label="Options"
      >
        <svg class="h-6 w-6" viewBox="0 0 24 24" fill="currentColor"><path d="M3 18h18v-2H3v2zm0-5h18v-2H3v2zm0-7v2h18V6H3z"/></svg>
      </button>
    </div>

    <div class="h-6"></div>
  </div>
{/if}

<!-- ─── Queue View ─── -->
{#if topLayer === 'queue'}
  <!-- Bottom inset NOT counted here: QueueView's action-island wrapper
       carries the single safe-area-bottom — a second one on the overlay
       double-counted the home-indicator inset on iOS, pushing the island
       ~2× the inset off the screen bottom (2026-09-11 iOS review). -->
  <div class="fixed inset-0 z-40 flex flex-col bg-background outline-none safe-area-top safe-area-x" role="region" aria-label="Queue" tabindex="-1" data-layer="queue">
    <QueueView onclose={closeLayer} oncloseall={navigate.closeLayers} onopenplayer={() => navigate.layer('player')} />
  </div>
{/if}

<!-- ─── Options sheets (Track Options, Pitch & Speed, EQ, Volume, Detail) ─── -->
{#if topLayer && topLayer !== 'player' && topLayer !== 'queue'}
  {#key topLayer}
    <div class="fixed inset-0 z-50 flex flex-col bg-background outline-none safe-area-full" role="region" aria-label={sheetLabels[topLayer]} tabindex="-1" data-layer={topLayer}>
      {#if topLayer === 'trackOptions'}
        <TrackOptionsView onclose={closeLayer} oncloseall={navigate.closeLayers} onnavigate={(to) => to === 'settings' ? navigate.to({ at: 'settings' }) : navigate.layer(to)} />
      {:else if topLayer === 'pitchSpeed'}
        <PitchSpeedView onback={closeLayer} oncloseall={navigate.closeLayers} />
      {:else if topLayer === 'eq'}
        <!-- Reached from Track Options and from Settings. Its X returns to
             whichever opened it; its home button always means the library. -->
        <EQView onback={closeLayer} oncloseall={() => navigate.tab('songs')} />
      {:else if topLayer === 'volume'}
        <VolumeView onback={closeLayer} oncloseall={navigate.closeLayers} />
      {:else}
        <DetailView onclose={closeLayer} oncloseall={navigate.closeLayers} />
      {/if}
    </div>
  {/key}
{/if}

{#if playerDetailsTrack}
  <TrackDetailsModal track={playerDetailsTrack} onclose={() => (playerDetailsTrack = null)} />
{/if}

<!-- Shortcuts sheet (opened by the header button or the `?` keydown listener
     above). ModalShell inside owns open/close focus handling. -->
{#if shortcutsOpen}
  <ShortcutsHelp onclose={closeShortcuts} />
{/if}

<!-- The ONE custom context menu (hold / right-click / Shift+F10) shared by
     every surface. Mounted last so its fixed layer paints above the view
     overlays; it is request-driven and renders nothing while closed. -->
<ContextMenuHost />

<!-- Native engine-unavailable restart affordance (2026-10-04). Renders only
     while the store is set, so it is inert on web and on a healthy engine. -->
<EngineUnavailableBanner />

{#if debugHudEnabled}
  <DebugHud onclose={() => { debugHudEnabled = false; try { localStorage.removeItem('mmdrome:debugHud') } catch {} }} />
{/if}
