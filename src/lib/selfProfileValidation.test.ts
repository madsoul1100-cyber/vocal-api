import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parseSelfProfilePatch,
  SELF_FULL_NAME_MAX,
  validateFullName,
} from './selfProfileValidation.js'

describe('validateFullName', () => {
  it('trims and collapses whitespace', () => {
    assert.deepEqual(validateFullName('  Asha   Reddy  '), { ok: true, value: 'Asha Reddy' })
  })

  it('accepts Telugu names', () => {
    assert.deepEqual(validateFullName('రాము'), { ok: true, value: 'రాము' })
  })

  it('rejects empty, whitespace-only and non-strings', () => {
    for (const bad of ['', '   ', undefined, null, 42, {}]) {
      assert.equal(validateFullName(bad).ok, false)
    }
  })

  it('rejects control characters', () => {
    assert.equal(validateFullName('Asha\u0000Reddy').ok, false)
    assert.equal(validateFullName('Asha\nReddy').ok, false)
  })

  it('enforces the max length', () => {
    assert.equal(validateFullName('a'.repeat(SELF_FULL_NAME_MAX)).ok, true)
    assert.equal(validateFullName('a'.repeat(SELF_FULL_NAME_MAX + 1)).ok, false)
  })
})

describe('parseSelfProfilePatch', () => {
  it('accepts only full_name', () => {
    assert.deepEqual(parseSelfProfilePatch({ full_name: 'Asha' }), {
      ok: true,
      value: { full_name: 'Asha' },
    })
  })

  it('rejects privileged or identity fields explicitly', () => {
    for (const key of ['email', 'phone', 'role_id', 'active', 'organization_id', 'image_url']) {
      const r = parseSelfProfilePatch({ full_name: 'Asha', [key]: 'x' })
      assert.equal(r.ok, false, key)
    }
  })

  it('rejects missing or non-object bodies', () => {
    for (const bad of [undefined, null, 'x', [], 7]) {
      assert.equal(parseSelfProfilePatch(bad).ok, false)
    }
    assert.equal(parseSelfProfilePatch({}).ok, false)
  })
})
