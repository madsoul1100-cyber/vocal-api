import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseAreaIds, parseHandles } from './directoryService.js'

const ID = '7e18a743-3a7b-48b9-ad86-41d924c5795c'

describe('parseAreaIds', () => {
  it('leaves the areas alone when not sent', () => assert.equal(parseAreaIds(undefined), undefined))
  it('accepts uuids and drops repeats', () => assert.deepEqual(parseAreaIds([ID, ID]), [ID]))
  it('rejects non-uuids and too many', () => {
    assert.ok('error' in (parseAreaIds(['nope']) as object))
    assert.ok('error' in (parseAreaIds(Array(11).fill(ID)) as object))
    assert.ok('error' in (parseAreaIds('x') as object))
  })
})

describe('parseHandles', () => {
  it('trims, drops blanks and case-insensitive repeats', () => {
    assert.deepEqual(parseHandles([' Street light ', '', 'street LIGHT', 'Water']), ['Street light', 'Water'])
  })
  it('rejects non-arrays', () => assert.ok('error' in (parseHandles('x') as object)))
})
