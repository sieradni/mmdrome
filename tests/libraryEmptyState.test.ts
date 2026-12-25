import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CANCELLED_LOAD_LABEL,
  deriveLibraryEmptyState,
  noMatchLabel,
  sourceErrorLabel,
  type LibraryEmptyStateInput,
} from '../src/lib/libraryEmptyState'

function baseInput(over: Partial<LibraryEmptyStateInput> = {}): LibraryEmptyStateInput {
  return {
    libraryEmpty: true,
    loading: false,
    connected: false,
    cached: false,
    cancelled: false,
    error: undefined,
    failure: undefined,
    ...over,
  }
}

test('deriveLibraryEmptyState: nonempty libraries keep content rendering despite stale errors', () => {
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({
      libraryEmpty: false,
      loading: true,
      error: 'Network error',
      failure: 'unreachable',
    })),
    { kind: 'content' },
  )
})

test('deriveLibraryEmptyState: loading keeps precedence for an empty library', () => {
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({ loading: true, error: 'Network error' })),
    { kind: 'loading' },
  )
})

test('deriveLibraryEmptyState: a cancelled load is honest even after a connected ping or cached flag', () => {
  for (const over of [
    { cancelled: true, error: 'Load cancelled' },
    { cancelled: true, error: 'Load cancelled', connected: true },
    { cancelled: true, error: 'Load cancelled', cached: true },
  ]) {
    assert.deepEqual(
      deriveLibraryEmptyState(baseInput(over)),
      { kind: 'cancelled', label: CANCELLED_LOAD_LABEL },
    )
  }
})

test('deriveLibraryEmptyState: loading and nonempty content retain precedence over cancellation', () => {
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({ loading: true, cancelled: true, error: 'Load cancelled' })),
    { kind: 'loading' },
  )
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({ libraryEmpty: false, cancelled: true, error: 'Load cancelled' })),
    { kind: 'content' },
  )
})

test('deriveLibraryEmptyState: no-cache failures produce concise auth/unreachable source errors', () => {
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({ error: 'Wrong username or password', failure: 'auth' })),
    { kind: 'source-error', label: 'Sign-in failed' },
  )
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({ error: 'HTTP 503: Service Unavailable', failure: 'unreachable' })),
    { kind: 'source-error', label: 'Server unreachable' },
  )
})

test('deriveLibraryEmptyState: cached fallback and a successful connection do not become source errors', () => {
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({ cached: true, error: 'Network error' })),
    { kind: 'empty' },
  )
  assert.deepEqual(
    deriveLibraryEmptyState(baseInput({ connected: true, error: 'Network error' })),
    { kind: 'empty' },
  )
  assert.deepEqual(deriveLibraryEmptyState(baseInput()), { kind: 'empty' })
})

test('sourceErrorLabel: compact copy never exposes raw server error text', () => {
  assert.equal(sourceErrorLabel('auth'), 'Sign-in failed')
  assert.equal(sourceErrorLabel('unreachable'), 'Server unreachable')
  assert.equal(sourceErrorLabel(undefined), 'Server unreachable')
})

test('deriveLibraryEmptyState: with no server address the next step is setup, unless it is loading or connected', () => {
  const kind = (over: Partial<LibraryEmptyStateInput>) => deriveLibraryEmptyState(baseInput({ configured: false, ...over })).kind
  assert.equal(kind({}), 'setup')
  assert.equal(kind({ cancelled: true, error: 'Network error' }), 'setup')
  assert.equal(kind({ loading: true }), 'loading')
  assert.equal(kind({ connected: true }), 'empty')
  assert.equal(kind({ libraryEmpty: false }), 'content')
  assert.equal(kind({ configured: true }), 'empty')
})

test('noMatchLabel names what is hiding the rows', () => {
  assert.equal(noMatchLabel('songs', '', true), 'No songs match the current filters')
  assert.equal(noMatchLabel('albums', 'abba', false), 'No albums match “abba”')
  assert.equal(noMatchLabel('artists', 'abba', true), 'No artists match “abba” with the current filters')
})
