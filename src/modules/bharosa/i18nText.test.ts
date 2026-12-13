import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { factsText, optionalLanguage } from './i18nText.js'

const facts = { title: { en: 'No water', te: 'నీరు లేదు' }, summary: { en: 'Three days', te: 'మూడు రోజులు' } }

describe('staff language helpers', () => {
  it('reads only an explicit en or te', () => {
    assert.equal(optionalLanguage('EN'), 'en')
    assert.equal(optionalLanguage('te'), 'te')
    assert.equal(optionalLanguage('hi'), undefined)
    assert.equal(optionalLanguage(undefined), undefined)
  })

  it('picks the title and summary for the language', () => {
    assert.equal(factsText(facts, 'title', 'en', 'x'), 'No water')
    assert.equal(factsText(facts, 'summary', 'te', 'x'), 'మూడు రోజులు')
  })

  it('keeps the stored text with no language, no facts, or a missing language', () => {
    assert.equal(factsText(facts, 'title', undefined, 'x'), 'x')
    assert.equal(factsText(null, 'title', 'en', 'x'), 'x')
    assert.equal(factsText({ title: { te: 'నీరు' } }, 'title', 'en', null), null)
  })
})
