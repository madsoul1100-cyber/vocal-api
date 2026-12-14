/**
 * Floci (local AWS emulator) end-to-end checks that the in-process AI-flow suite fakes:
 *   1. live-mode email really goes through SES on Floci (not the console), and gets a provider message id
 *   2. a delivered authority email can then bounce: escalation raised, citizen told (AI case)
 * S3 evidence upload against Floci is already covered in test-ai-flow.ts ("evidence success path").
 * Run: npm run test:floci   (Floci must be up; refuses anything but a local AWS endpoint; stop the :3003 API first)
 */
import '../src/loadEnv.js'
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

const endpoint = process.env.AWS_ENDPOINT_URL ?? ''
if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+/.test(endpoint)) {
  console.error('AWS_ENDPOINT_URL must be a local Floci endpoint. Refusing to run.')
  process.exit(1)
}
process.env.EMAIL_DELIVERY_MODE = 'live'

const { dbQuery, getPool } = await import('../src/lib/db.js')
const comms = await import('../src/modules/bharosa/comms/communications.js')
const { sendEmail } = await import('../src/modules/bharosa/comms/emailProvider.js')
const { createTicket } = await import('../src/services/ticketService.js')

let orgId = ''
let citizenId = ''
const ticketIds: string[] = []
const q = async <T extends Record<string, unknown>>(sql: string, p: unknown[] = []) => (await dbQuery<T>(sql, p)).rows

before(async () => {
  for (const port of [3003, 3013]) {
    const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) }).then(() => true, () => false)
    if (up) throw new Error(`Stop the API on :${port} first (~/bin/ml-local.sh stop-api)`)
  }
  const org = (await q<{ id: string }>(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`))[0]
  orgId = org.id
  citizenId = (await q<{ id: string }>(`SELECT id FROM citizens WHERE organization_id = $1 LIMIT 1`, [orgId]))[0].id
})

after(async () => {
  // Also sweeps tickets an earlier failed run of this file left behind (the text below is unique to this test).
  const left = await q<{ id: string }>(`SELECT id FROM tickets WHERE original_issue_text = 'Streetlight off for a week on Main Road'`)
  const ids = [...new Set([...ticketIds, ...left.map((r) => r.id)])]
  if (ids.length) {
    await q(`DELETE FROM case_ai_messages WHERE ticket_id = ANY($1::uuid[])`, [ids])
    await q(`DELETE FROM escalations WHERE ticket_id = ANY($1::uuid[])`, [ids])
    await q(`DELETE FROM communications WHERE ticket_id = ANY($1::uuid[])`, [ids])
    await q(`DELETE FROM jobs WHERE payload->>'ticket_id' = ANY($1::text[])`, [ids])
    // case_events is append-only by trigger; lift it for this teardown only (local DB, endpoint guarded above).
    const c = await getPool().connect()
    try {
      await c.query(`ALTER TABLE case_events DISABLE TRIGGER case_events_no_update`)
      await c.query(`DELETE FROM tickets WHERE id = ANY($1::uuid[])`, [ids])
    } finally {
      await c.query(`ALTER TABLE case_events ENABLE TRIGGER case_events_no_update`)
      c.release()
    }
  }
  process.exit(0)
})

describe('Floci SES', () => {
  it('sends a real SES message to Floci in live mode', async () => {
    const r = await sendEmail({ to: ['officer@example.gov'], subject: 'Floci check', text: 'Hello from the local test' })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.ok(r.ok && r.provider === 'aws-ses' && r.messageId.length > 5, 'went through SES, not the console')
  })

  it('delivers an approved authority email via SES, then a bounce raises an escalation and tells the citizen', async () => {
    const created = await createTicket({
      organizationId: orgId, sourceChannel: 'web', citizenId, anonymousFlag: false,
      originalIssueText: 'Streetlight off for a week on Main Road', title: 'Streetlight off', locationText: 'Main Road',
      createdBySystem: true, createdByUserId: null, stageHistoryReason: 'floci test',
    })
    assert.ok(created.success, created.error)
    const ticketId = created.ticketId as string
    ticketIds.push(ticketId)
    await q(`UPDATE tickets SET flow = 'ai', language = 'en' WHERE id = $1`, [ticketId])

    const comm = (await q<{ id: string }>(
      `INSERT INTO communications (organization_id, ticket_id, channel, direction, purpose, status, approval_by, language, subject, body, recipients_json, delivery_mode, created_by_citizen_id, thread_key)
       VALUES ($1,$2,'email','outbound','authority_complaint','approved','citizen','en','Street light','Please repair the street light on Main Road.',
         '[{"name":"Officer","office":"Electricity Dept","email":"office@example.gov","kind":"to"}]'::jsonb,'platform',$3,$4) RETURNING id`,
      [orgId, ticketId, citizenId, `floci${Date.now()}`],
    ))[0]

    const out = await comms.deliverCommunication(orgId, comm.id)
    assert.equal(out.status, 'sent', JSON.stringify(out))
    const row = (await q<{ status: string; provider_message_id: string | null }>(`SELECT status, provider_message_id FROM communications WHERE id = $1`, [comm.id]))[0]
    assert.ok(row.provider_message_id && !row.provider_message_id.startsWith('console-'), `real SES id, got ${row.provider_message_id}`)

    await comms.recordProviderEvent({
      provider: 'ses', providerMessageId: row.provider_message_id, eventType: 'bounced',
      bouncedRecipients: ['office@example.gov'], providerEventId: `floci-${Date.now()}`, permanent: true,
    })
    assert.equal((await q(`SELECT 1 FROM escalations WHERE ticket_id = $1 AND dedupe_key LIKE 'aiflow:bounce:%'`, [ticketId])).length, 1)
    assert.ok((await q(`SELECT 1 FROM case_ai_messages WHERE ticket_id = $1`, [ticketId])).length >= 1, 'the citizen was told')
  })
})
