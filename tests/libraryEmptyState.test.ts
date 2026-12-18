import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deriveLibraryEmptyState,
  sourceErrorLabel,
  type LibraryEmptyStateInput,
} from '../src/lib/libraryEmptyState'

function baseInput(over: Partial<LibraryEmptyStateInput> = {}): LibraryEmptyStateInput {
  return {
    libraryEmpty: true,
    loading: false,
    connected: false,
    cached: false,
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
