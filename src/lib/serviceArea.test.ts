import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isInsideTelangana } from './serviceArea.js'

describe('isInsideTelangana', () => {
  it('accepts Hyderabad, Warangal and Karimnagar', () => {
    assert.ok(isInsideTelangana(17.385, 78.4867))
    assert.ok(isInsideTelangana(17.9689, 79.5941))
    assert.ok(isInsideTelangana(18.4386, 79.1288))
  })
  it('rejects Bengaluru, Chennai, Mumbai and Vijayawada', () => {
    assert.equal(isInsideTelangana(12.9716, 77.5946), false)
    assert.equal(isInsideTelangana(13.0827, 80.2707), false)
    assert.equal(isInsideTelangana(19.076, 72.8777), false)
    assert.equal(isInsideTelangana(16.5062, 80.648), false)
  })
})
