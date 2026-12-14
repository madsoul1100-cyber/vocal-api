import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CITIZEN_TONES, PLATFORM_LIMIT, SOCIAL_PLATFORMS } from '../ai/contentAgent.js'
import { citizenTone } from '../citizen/cases.js'
import { socialHandoff } from './communications.js'

describe('socialHandoff', () => {
  it('X and WhatsApp carry the text in the share link', () => {
    assert.equal(socialHandoff('x', 'a b').share_url, 'https://x.com/intent/post?text=a%20b')
    assert.equal(socialHandoff('whatsapp', 'a b').share_url, 'https://wa.me/?text=a%20b')
  })
  it('Facebook and Instagram have no text link: the app copies the text and opens the site', () => {
    for (const p of ['facebook', 'instagram'] as const) {
      const h = socialHandoff(p, 'hello')
      assert.equal(h.share_url, null)
      assert.ok(h.open_url?.startsWith('https://www.'))
      assert.equal(h.text, 'hello')
    }
  })
  it('every platform has a length limit', () => {
    for (const p of SOCIAL_PLATFORMS) assert.ok(PLATFORM_LIMIT[p] > 0)
    assert.equal(PLATFORM_LIMIT.x, 280)
  })
})

describe('citizenTone', () => {
  it('accepts the neutral tones', () => {
    for (const t of CITIZEN_TONES) assert.equal(citizenTone(t), t)
  })
  it('never lets a citizen use the campaign tones', () => {
    for (const t of ['activist', 'opposition', 'public_shame', 'nonsense', undefined, 5]) assert.equal(citizenTone(t), 'neutral')
  })
})
