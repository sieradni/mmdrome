import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deriveActivityStatus, type ActivityStatusInput } from '../src/lib/activityStatus'
import { CANCELLED_LOAD_LABEL } from '../src/lib/libraryEmptyState'

function baseInput(over: Partial<ActivityStatusInput> = {}): ActivityStatusInput {
  return {
    navChecking: false,
    navLoading: false,
    navConnected: false,
    libraryEmpty: true,
    navCached: false,
    navCancelled: false,
    navError: undefined,
    scanStatus: 'idle',
    scanScanned: 0,
    scanTotal: 0,
    probeActive: false,
    probeDone: 0,
    probeRemaining: 0,
    pushActive: false,
    pushDone: 0,
    pushTotal: 0,
    ...over,
  }
}

test('deriveActivityStatus: returns null when idle and healthy', () => {
  assert.equal(deriveActivityStatus(baseInput()), null)
})

test('deriveActivityStatus: pushActive takes highest precedence with progress', () => {
  const res = deriveActivityStatus(baseInput({
    pushActive: true,
    pushDone: 3,
    pushTotal: 10,
    scanStatus: 'scanning',
    scanScanned: 5,
    scanTotal: 20,
  }))
  assert.deepEqual(res, {
    kind: 'pushing',
    label: 'Writing tags to files (3/10)…',
    progressPct: 30,
    targetTab: 'library',
  })
})

test('deriveActivityStatus: navChecking and navLoading report server/library loading', () => {
  assert.deepEqual(
    deriveActivityStatus(baseInput({ navChecking: true })),
    {
      kind: 'loading-library',
      label: 'Connecting to server…',
      progressPct: null,
      targetTab: 'sources',
    },
  )
  assert.deepEqual(
    deriveActivityStatus(baseInput({ navLoading: true })),
    {
      kind: 'loading-library',
      label: 'Loading library…',
      progressPct: null,
      targetTab: 'sources',
    },
  )
})

test('deriveActivityStatus: scanning reports progress and percentage', () => {
  assert.deepEqual(
    deriveActivityStatus(baseInput({ scanStatus: 'scanning', scanScanned: 25, scanTotal: 100 })),
    {
      kind: 'scanning',
      label: 'Scanning file tags (25/100)…',
      progressPct: 25,
      targetTab: 'library',
    },
  )
})

test('deriveActivityStatus: background tag probe reports done / total', () => {
  assert.deepEqual(
    deriveActivityStatus(baseInput({ probeActive: true, probeDone: 15, probeRemaining: 45 })),
    {
      kind: 'probing',
      label: 'Reading file tags (15/60)…',
      progressPct: 25,
      targetTab: 'library',
    },
  )
})

test('deriveActivityStatus: cached fallback with connection error reports offline cached state', () => {
  assert.deepEqual(
    deriveActivityStatus(baseInput({ navCached: true, navError: 'Network error' })),
    {
      kind: 'cached-offline',
      label: 'Offline — browsing cached library',
      progressPct: null,
      targetTab: 'sources',
    },
  )
})

test('deriveActivityStatus: a rejected credential is not reported as offline', () => {
  // The D-04 auth case: one strip slot, the label naming which failure put the
  // cached library in front of the user — the user whose password changed must
  // not be told to check their network.
  assert.deepEqual(
    deriveActivityStatus(baseInput({ navCached: true, navError: 'Wrong username or password', navFailure: 'auth' })),
    {
      kind: 'cached-offline',
      label: 'Sign-in failed — browsing cached library',
      progressPct: null,
      targetTab: 'sources',
    },
  )
  assert.equal(
    deriveActivityStatus(baseInput({ navCached: true, navError: 'Network request failed', navFailure: 'unreachable' }))?.label,
    'Offline — browsing cached library',
    'an unreachable server keeps the offline wording',
  )
})

test('deriveActivityStatus: loading keeps precedence over a no-cache source error', () => {
  assert.deepEqual(
    deriveActivityStatus(baseInput({
      navLoading: true,
      navError: 'Wrong username or password',
      navFailure: 'auth',
    })),
    {
      kind: 'loading-library',
      label: 'Loading library…',
      progressPct: null,
      targetTab: 'sources',
    },
  )
})

test('deriveActivityStatus: cancellation is not a source error after a connected ping or cached flag', () => {
  for (const over of [
    { navCancelled: true, navError: 'Load cancelled' },
    { navCancelled: true, navError: 'Load cancelled', navConnected: true },
    { navCancelled: true, navError: 'Load cancelled', navCached: true },
  ]) {
    assert.deepEqual(
      deriveActivityStatus(baseInput(over)),
      {
        kind: 'cancelled',
        label: CANCELLED_LOAD_LABEL,
        progressPct: null,
        targetTab: 'sources',
      },
    )
  }
})

test('deriveActivityStatus: loading keeps precedence over a cancelled load', () => {
  assert.deepEqual(
    deriveActivityStatus(baseInput({ navLoading: true, navCancelled: true, navError: 'Load cancelled' })),
    {
      kind: 'loading-library',
      label: 'Loading library…',
      progressPct: null,
      targetTab: 'sources',
    },
  )
})

test('deriveActivityStatus: an empty uncached library reports concise auth and unreachable source errors', () => {
  assert.deepEqual(
    deriveActivityStatus(baseInput({ navError: 'Wrong username or password', navFailure: 'auth' })),
    {
      kind: 'source-error',
      label: 'Sign-in failed',
      progressPct: null,
      targetTab: 'sources',
    },
  )
  assert.deepEqual(
    deriveActivityStatus(baseInput({ navError: 'HTTP 503: Service Unavailable', navFailure: 'unreachable' })),
    {
      kind: 'source-error',
      label: 'Server unreachable',
      progressPct: null,
      targetTab: 'sources',
    },
  )
})

test('deriveActivityStatus: source errors never hide active scan or probe progress', () => {
  const scanning = deriveActivityStatus(baseInput({
    navError: 'Network error',
    scanStatus: 'scanning',
    scanScanned: 5,
    scanTotal: 10,
  }))
  assert.equal(scanning?.kind, 'scanning')
  assert.equal(scanning?.progressPct, 50)

  const probing = deriveActivityStatus(baseInput({
    navError: 'Network error',
    probeActive: true,
    probeDone: 2,
    probeRemaining: 3,
  }))
  assert.equal(probing?.kind, 'probing')
  assert.equal(probing?.progressPct, 40)
})

test('deriveActivityStatus: active scan and probe progress retain precedence over cancellation', () => {
  const scanning = deriveActivityStatus(baseInput({
    navCancelled: true,
    navError: 'Load cancelled',
    scanStatus: 'scanning',
    scanScanned: 5,
    scanTotal: 10,
  }))
  assert.equal(scanning?.kind, 'scanning')
  assert.equal(scanning?.progressPct, 50)

  const probing = deriveActivityStatus(baseInput({
    navCancelled: true,
    navError: 'Load cancelled',
    probeActive: true,
    probeDone: 2,
    probeRemaining: 3,
  }))
  assert.equal(probing?.kind, 'probing')
  assert.equal(probing?.progressPct, 40)
})

test('deriveActivityStatus: cached fallback, nonempty libraries, and connected state keep their existing behavior', () => {
  assert.equal(
    deriveActivityStatus(baseInput({ navCached: true, navError: 'Wrong username or password', navFailure: 'auth' }))?.kind,
    'cached-offline',
  )
  assert.equal(deriveActivityStatus(baseInput({ libraryEmpty: false, navError: 'Network error' })), null)
  assert.equal(deriveActivityStatus(baseInput({ libraryEmpty: false, navCancelled: true, navError: 'Load cancelled' })), null)
  assert.equal(deriveActivityStatus(baseInput({ navConnected: true, navCached: true, navError: 'Network error' })), null)
})

test('deriveActivityStatus: a connection that drops in the middle of a session is said, and leads to Downloads', () => {
  const lost = baseInput({ navConnected: true, libraryEmpty: false, deviceOffline: true, offlineCount: 900 })
  assert.deepEqual(deriveActivityStatus(lost), {
    kind: 'cached-offline',
    label: 'Offline — 900 songs available',
    progressPct: null,
    targetTab: 'downloads',
  })
  assert.equal(deriveActivityStatus({ ...lost, deviceOffline: false }), null)
})
