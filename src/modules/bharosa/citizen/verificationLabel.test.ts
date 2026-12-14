import { projectCitizenStatus } from '../cases/events.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { citizenStageLabel, verificationLabel } from '../cases/events.js'

describe('verificationLabel', () => {
  it('says Verified once a person verified the case', () => {
    assert.equal(verificationLabel({ verification_status: 'verified', flow: 'human' }, 'en'), 'Verified')
  })
  it('keeps Being verified while verification is still open', () => {
    assert.equal(verificationLabel({ verification_status: 'in_verification', flow: 'human' }, 'en'), 'Being verified')
  })
  it('keeps Being verified for AI cases, which are verified at lodge', () => {
    assert.equal(verificationLabel({ verification_status: 'verified', flow: 'ai' }, 'en'), 'Being verified')
  })
})

describe('citizenStageLabel', () => {
  it('uses the verified wording for the verification stage only', () => {
    const t = { verification_status: 'verified', flow: 'human' }
    assert.equal(citizenStageLabel('in_verification', t, 'te'), 'ధృవీకరించబడింది')
    assert.equal(citizenStageLabel('in_progress', t, 'en'), 'In progress')
  })
})

describe('projectCitizenStatus: support review', () => {
  it('shows Being verified while a person checks a case the AI handed over', () => {
    for (const sub_status of ['suspected_fake_spam_review', 'support_required_from_specialist']) {
      assert.equal(projectCitizenStatus({ stage: 'on_hold', sub_status, verification_status: 'verified' }), 'in_verification')
    }
  })
  it('keeps other on-hold cases on hold', () => {
    assert.equal(projectCitizenStatus({ stage: 'on_hold', sub_status: 'awaiting_citizen_response' }), 'on_hold')
  })
})
