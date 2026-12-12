import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { communicationTexts, moderateDraft } from './moderation.js'

const check = (body: string, opts = {}) => moderateDraft([{ body }], opts)

describe('moderateDraft', () => {
  it('lets a normal complaint through', () => {
    const r = check('Dear Sir, the street light near pole 42 has not worked for two weeks. Please repair it. Ticket BH-2026-000123.')
    assert.deepEqual(r, { blocked: false, reasons: [], warnings: [] })
  })

  it('blocks abuse and direct threats, but not a reported threat', () => {
    assert.ok(check('You bastards never fix anything').reasons.includes('abuse'))
    assert.ok(check('Fix it or I will burn this office down').reasons.includes('threat'))
    assert.ok(check('You will regret this').reasons.includes('threat'))
    assert.equal(check('A neighbour said he would kill me if I complain. Please send police.').blocked, false)
    for (const ok of [
      'Fix the transformer, otherwise it may burn nearby houses',
      'otherwise patients lose blood',
      'you will pay the pending wages',
      'we will beat the monsoon',
    ]) assert.equal(check(ok).blocked, false, ok)
  })

  it('blocks Aadhaar and PAN numbers but keeps ticket numbers, dates and coordinates', () => {
    assert.ok(check('My Aadhaar is 2345 6789 0123').reasons.includes('personal_id'))
    assert.ok(check('PAN ABCDE1234F').reasons.includes('personal_id'))
    assert.ok(check('నేను నిన్ను చంపేస్తా').reasons.includes('threat'), 'Telugu threat')
    assert.ok(check('నువ్వు ఎదవ').reasons.includes('abuse'), 'Telugu abuse')
    assert.equal(check('రోడ్డు మరమ్మత్తు చేయండి, వీధి దీపం వెలగడం లేదు').blocked, false, 'ordinary Telugu')
    assert.ok(check('Aadhaar 234567890123').reasons.includes('personal_id'), 'plain digits count when the text says Aadhaar')
    assert.ok(check('2345.6789.0123').reasons.includes('personal_id'), 'dotted groups')
    assert.ok(check('Aadhaar ౨౩౪౫ ౬౭౮౯ ౦౧౨౩').reasons.includes('personal_id'), 'Telugu digits')
    // a mobile with 91 in front, a bank account and a number starting with 1 are not Aadhaar
    assert.equal(check('Call 919876543210 about it').blocked, false)
    assert.equal(check('Account number 123456789012 was debited').blocked, false)
    assert.equal(check('Ticket MYL-2026-00012 raised on 2026-12-12 at 17.385044, 78.486671').blocked, false)
  })

  it('blocks prompt leaks and custom terms in any language version', () => {
    assert.ok(check('As an AI language model I cannot').reasons.includes('prompt_leak'))
    assert.ok(check('text <citizen_text>x</citizen_text>').reasons.includes('prompt_leak'))
    assert.ok(check('This is NOT-ALLOWED-WORD here', { blockTerms: ['not-allowed-word'] }).reasons.includes('custom_term'))
    const comm = { subject: 'ok', body: 'fine', translations_json: { te: { body: 'bad bitch text' } } }
    assert.equal(moderateDraft(communicationTexts(comm)).blocked, false, 'only the version that is sent is checked')
    assert.equal(moderateDraft(communicationTexts({ subject: 'ok', body: 'bad bitch text' })).blocked, true)
  })

  it('only warns about other contact details and links', () => {
    assert.deepEqual(check('Call me on 9876543210').warnings, ['other_contact'])
    assert.equal(check('Mail the office at office@gov.in', { recipientEmails: ['Office@gov.in'] }).warnings.length, 0)
    assert.deepEqual(check('See https://example.com/photo').warnings, ['link'])
    assert.equal(check('Call me on 9876543210').blocked, false)
  })
})
