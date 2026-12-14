import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { buildCasePush, pushEnabled, sendCasePush, setPushSenderForTests, type PushMessage, type PushSender, type PushStore } from './push.js'
import { parseRegisterBody, parseUnregisterBody } from './devices.js'

const TOKEN = 'x'.repeat(40)
const msg: PushMessage = { title: 'Bharosa', body: 'MY-1: update', data: { type: 'case_update', ticket_id: 't1' } }
const owner = { ownerType: 'citizen' as const, ownerId: 'c1', message: msg }

function store(tokens: string[]) {
  const removed: string[] = []
  const s: PushStore = { tokens: async () => tokens, remove: async (t) => { removed.push(...t) } }
  return { s, removed }
}

afterEach(() => setPushSenderForTests(null))

describe('buildCasePush', () => {
  it('builds title, short body and the data map the app reads', () => {
    const m = buildCasePush({ appName: 'Bharosa', ticketNumber: 'MY-2026-1', ticketId: 'abc', text: 'Your complaint\nwas verified.' })
    assert.deepEqual(m, { title: 'Bharosa', body: 'MY-2026-1: Your complaint was verified.', data: { type: 'case_update', ticket_id: 'abc' } })
  })

  it('truncates a long Telugu body to 160 characters', () => {
    const m = buildCasePush({ appName: 'Bharosa', ticketNumber: 'MY-1', ticketId: 'a', text: 'మీ ఫిర్యాదు '.repeat(40) })
    assert.equal(m.body.length, 160)
    assert.ok(m.body.endsWith('…'))
  })
})

describe('register body validation', () => {
  it('accepts a valid body and an optional language', () => {
    assert.deepEqual(parseRegisterBody({ token: TOKEN, platform: 'ios', language: 'te' }), { token: TOKEN, platform: 'ios', language: 'te' })
    assert.equal(parseRegisterBody({ token: TOKEN, platform: 'android' }).language, null)
    assert.equal(parseRegisterBody({ token: TOKEN, platform: 'web', language: 'hi' }).language, null)
  })

  it('rejects a bad platform and a token outside 20..4096 characters', () => {
    assert.throws(() => parseRegisterBody({ token: TOKEN, platform: 'tv' }), /platform/)
    assert.throws(() => parseRegisterBody({ token: 'short', platform: 'ios' }), /token/)
    assert.throws(() => parseRegisterBody({ token: 'x'.repeat(4097), platform: 'ios' }), /token/)
    assert.throws(() => parseUnregisterBody({}), /token/)
    assert.equal(parseUnregisterBody({ token: ` ${TOKEN} ` }).token, TOKEN)
  })
})

describe('sendCasePush', () => {
  it('is a silent no-op until Firebase is configured', async () => {
    const saved = [process.env.FIREBASE_SERVICE_ACCOUNT_JSON, process.env.GOOGLE_APPLICATION_CREDENTIALS]
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS
    try {
      assert.equal(pushEnabled(), false)
      const { s } = store([TOKEN])
      assert.equal(await sendCasePush(owner, s), 'disabled')
    } finally {
      if (saved[0] !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = saved[0]
      if (saved[1] !== undefined) process.env.GOOGLE_APPLICATION_CREDENTIALS = saved[1]
    }
  })

  it('sends to every token and deletes only the dead ones', async () => {
    const sender: PushSender = {
      sendEach: async (tokens) => tokens.map((token) => ({
        token,
        ok: token === 'good',
        code: token === 'gone' ? 'messaging/registration-token-not-registered' : token === 'bad' ? 'messaging/invalid-registration-token' : token === 'flaky' ? 'messaging/internal-error' : undefined,
      })),
    }
    setPushSenderForTests(sender)
    const { s, removed } = store(['good', 'gone', 'bad', 'flaky'])
    assert.deepEqual(await sendCasePush(owner, s), { sent: 1 })
    assert.deepEqual(removed, ['gone', 'bad'])
  })

  it('does nothing when the owner has no device', async () => {
    let called = false
    setPushSenderForTests({ sendEach: async () => { called = true; return [] } })
    assert.deepEqual(await sendCasePush(owner, store([]).s), { sent: 0 })
    assert.equal(called, false)
  })

  it('never throws when the sender fails', async () => {
    setPushSenderForTests({ sendEach: async () => { throw new Error('fcm down') } })
    assert.deepEqual(await sendCasePush(owner, store([TOKEN]).s), { sent: 0 })
  })
})
