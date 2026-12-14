import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizePhotoKey, selectOrphanProfilePhotos } from './orphanProfilePhotos.js'

const NOW = new Date('2026-12-12T12:00:00Z')
const H = 3_600_000
const obj = (key: string, hoursAgo: number) => ({
  key,
  lastModified: new Date(NOW.getTime() - hoursAgo * H),
})

test('normalizes the s3: scheme', () => {
  assert.equal(normalizePhotoKey('s3:org/a/staff/profile/x.png--x'), 'org/a/staff/profile/x.png--x')
  assert.equal(normalizePhotoKey(' org/a/x '), 'org/a/x')
})

test('keeps referenced photos, deletes old unreferenced ones', () => {
  const stored = [
    obj('org/o/staff/profile/keep.png--a', 100),
    obj('org/o/staff/profile/orphan.png--b', 100),
  ]
  const out = selectOrphanProfilePhotos(stored, ['s3:org/o/staff/profile/keep.png--a'], NOW, 24 * H)
  assert.deepEqual(
    out.map((o) => o.key),
    ['org/o/staff/profile/orphan.png--b'],
  )
})

test('never selects a recent upload that may still be in flight', () => {
  const stored = [
    obj('org/o/staff/profile/new.png--a', 1),
    obj('org/o/staff/profile/old.png--b', 24),
  ]
  const out = selectOrphanProfilePhotos(stored, [], NOW, 24 * H)
  assert.deepEqual(
    out.map((o) => o.key),
    ['org/o/staff/profile/old.png--b'],
  )
})

test('ignores empty references and handles no objects', () => {
  assert.deepEqual(selectOrphanProfilePhotos([], ['', 's3:'], NOW, H), [])
})
