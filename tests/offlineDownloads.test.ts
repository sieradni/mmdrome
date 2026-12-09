// Pins the offline DOWNLOAD STORE's derivations (2026-12-07):
//  - `offlineAvailableIds` contains READY rows only (a failed/stale/queued row
//    must never steer playback to a file that cannot play);
//  - `offlineStats` separates bytes (ready + stale) from transient states;
//  - the store is the single session view: adding/removing a row updates every
//    derived consumer without a Dexie read.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import {
  offlineAvailableIds,
  offlineRows,
  offlineStats,
  removeOfflineRow,
  setOfflineRow,
} from '../src/stores/offlineDownloads'
import { settings } from '../src/stores/appState'
import type { OfflineRow } from '../src/lib/offline/types'

function row(trackId: string, overrides: Partial<OfflineRow> = {}): OfflineRow {
  return {
    trackId,
    state: 'ready',
    title: trackId,
    artist: 'artist',
    album: 'album',
    duration: 200,
    variant: 'raw',
    serverBaseKey: 'base',
    bytes: 1000,
    attempts: 0,
    addedAt: 1,
    ...overrides,
  }
}

beforeEach(() => {
  offlineRows.set({})
  settings.set({})
})

test('availability contains ready rows only', () => {
  setOfflineRow(row('a'))
  setOfflineRow(row('b', { state: 'stale' }))
  setOfflineRow(row('c', { state: 'failed' }))
  setOfflineRow(row('d', { state: 'downloading' }))
  setOfflineRow(row('e', { state: 'queued' }))
  const ids = get(offlineAvailableIds)
  assert.equal(ids.has('a'), true)
  assert.deepEqual([...ids].sort(), ['a'])
})

test('stats count bytes for ready + stale, and separate transient states', () => {
  setOfflineRow(row('a', { bytes: 500 }))
  setOfflineRow(row('b', { state: 'stale', bytes: 250 }))
  setOfflineRow(row('c', { state: 'failed', bytes: 9 }))
  setOfflineRow(row('d', { state: 'downloading' }))
  setOfflineRow(row('e', { state: 'queued' }))
  const stats = get(offlineStats)
  assert.equal(stats.count, 1)
  assert.equal(stats.usedBytes, 750)
  assert.equal(stats.failed, 1)
  assert.equal(stats.stale, 1)
  assert.equal(stats.active, 2)
  // Default cap when the setting is absent.
  assert.equal(stats.limitBytes, 2 * 1024 * 1024 * 1024)
})

test('stats read the user cap from settings', () => {
  settings.set({ offlineByteLimit: 5 * 1024 * 1024 * 1024 })
  assert.equal(get(offlineStats).limitBytes, 5 * 1024 * 1024 * 1024)
})

test('removing a row drops it from every derived view', () => {
  setOfflineRow(row('a'))
  removeOfflineRow('a')
  assert.equal(get(offlineRows).a, undefined)
  assert.equal(get(offlineAvailableIds).has('a'), false)
  assert.equal(get(offlineStats).count, 0)
})
