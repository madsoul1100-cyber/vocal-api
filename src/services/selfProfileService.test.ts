import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSafeOwnPhotoPath } from './selfProfileService.js'

const ORG = '11111111-1111-4111-8111-111111111111'
const OK = `org/${ORG}/staff/profile/0b9c2a4e-5f3d-4c1a-9d2e-7a1b3c4d5e6f.png--me.png`

test('accepts a normal profile key, with or without the s3: scheme', () => {
  assert.equal(isSafeOwnPhotoPath(OK, ORG), true)
  assert.equal(isSafeOwnPhotoPath(`s3:${OK}`, ORG), true)
})

test('rejects path traversal into KYC or another org', () => {
  assert.equal(isSafeOwnPhotoPath(`${OK.replace('me.png', 'x/../../kyc/a.pdf')}`, ORG), false)
  assert.equal(isSafeOwnPhotoPath(`org/${ORG}/staff/profile/a.png--..`, ORG), false)
  assert.equal(isSafeOwnPhotoPath(`${OK}\\..\\x`, ORG), false)
})

test('rejects nested separators, other orgs and other kinds', () => {
  assert.equal(isSafeOwnPhotoPath(`${OK}/extra`, ORG), false)
  assert.equal(isSafeOwnPhotoPath(OK, '22222222-2222-4222-8222-222222222222'), false)
  assert.equal(isSafeOwnPhotoPath(OK.replace('/profile/', '/kyc/'), ORG), false)
})
