/**
 * Signed-in HTTP pass over the whole API, with a FAKE model (no real LLM, no cost) and Floci for AWS.
 * Creates three throwaway staff users (random password, never printed) and removes them afterwards.
 *   - every route as super_admin, central_support and ground_worker: no 5xx
 *   - role gates: monitor (GRO), bot rules (super_admin only), AI case thread (GRO)
 *   - bot rules save / reset over HTTP, support reply and hand-over on an AI case over HTTP
 * Run: npm run test:e2e   (stop the :3003 API first; local database and Floci only)
 */
import '../src/loadEnv.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

const dbUrl = process.env.DATABASE_URL ?? ''
if (!/(localhost|127\.0\.0\.1|@postgres[:/]|@host\.docker\.internal)/.test(dbUrl)) {
  console.error('DATABASE_URL is not local. Refusing to run.')
  process.exit(1)
}
if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+/.test(process.env.AWS_ENDPOINT_URL ?? '')) {
  console.error('AWS_ENDPOINT_URL must be a local Floci endpoint. Refusing to run.')
  process.exit(1)
}

// Fake OpenRouter: every bot gets a valid canned answer, embeddings are toy vectors.
const REPLY: Record<string, unknown> = {
  safety: { verdict: 'ok', category: 'none', reason: '', confidence: 0.9 },
  reviewer: { decision: 'accept', reply: { en: 'Thanks, your complaint is accepted.', te: 'ధన్యవాదాలు, మీ ఫిర్యాదు స్వీకరించబడింది.' }, questions: [], needs_evidence: false, reason: 'complete', confidence: 0.9 },
  planner: { subtasks: [{ title: 'Photograph the problem', description: 'Take one clear photo.', who: 'citizen' }, { title: 'Tell the department', description: 'Report to the local office.', who: 'authority' }] },
  advisor: { advice: [{ index: 0, steps: ['Take one photo.'], uncertain: false }, { index: 1, steps: ['Ask for a complaint number.'], uncertain: true }] },
  tracker: { reply: 'Please start with the photo.', needs_human: false, reason: '' },
}
let modelCalls = 0
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    res.setHeader('content-type', 'application/json')
    if (req.url?.endsWith('/embeddings')) {
      const input = (JSON.parse(raw || '{}') as { input: string[] }).input
      res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }))
      return
    }
    modelCalls++
    const agent = String(req.headers['x-title'] ?? '').replace('Bharosa ', '')
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(REPLY[agent] ?? REPLY.reviewer) } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 } }))
  })
})
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
process.env.OPENROUTER_API_KEY = 'fake-key'
process.env.EMAIL_DELIVERY_MODE = 'console'

const { dbQuery, getPool } = await import('../src/lib/db.js')
const { hashPassword } = await import('../src/services/authService.js')
const { createTicket } = await import('../src/services/ticketService.js')
const { runCaseReview } = await import('../src/modules/bharosa/aiflow/orchestrator.js')
const { default: app } = await import('../src/app.js')

type Layer = { route?: { path: string; methods: Record<string, boolean> }; name?: string; handle?: { stack?: Layer[] }; regexp?: RegExp; keys?: { name: string }[] }
const routes: { method: string; path: string }[] = []
const mountPath = (l: Layer): string => {
  const m = (l.regexp?.source ?? '').replace('\\/?(?=\\/|$)', '').replace(/^\^/, '').replace(/\\\//g, '/').replace(/\$$/, '')
  let i = 0
  return m.replace(/\(\?:\(\[\^\\\/]\+\?\)\)/g, () => `:${l.keys?.[i++]?.name ?? 'x'}`)
}
const walk = (stack: Layer[], prefix: string) => {
  for (const l of stack) {
    if (l.route) for (const m of Object.keys(l.route.methods)) routes.push({ method: m.toUpperCase(), path: prefix + l.route.path })
    else if (l.name === 'router' && l.handle?.stack) walk(l.handle.stack, prefix + mountPath(l))
  }
}
walk((app as unknown as { _router: { stack: Layer[] } })._router.stack, '')

const server = app.listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const q = async <T extends Record<string, unknown>>(sql: string, p: unknown[] = []) => (await dbQuery<T>(sql, p)).rows
const ID = '00000000-0000-0000-0000-000000000000'
const password = `E2e-${crypto.randomBytes(9).toString('base64url')}!1`
const staff: Record<string, { email: string; id: string; token: string }> = {}
const ticketIds: string[] = []
let orgId = ''

const call = async (token: string | null, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json }
}

before(async () => {
  for (const port of [3003, 3013]) {
    const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) }).then(() => true, () => false)
    if (up) throw new Error(`Stop the API on :${port} first (~/bin/ml-local.sh stop-api)`)
  }
  orgId = (await q<{ id: string }>(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`))[0].id
  const hash = await hashPassword(password)
  for (const role of ['super_admin', 'central_support', 'ground_worker']) {
    // Fixed users, re-armed with a new random password each run and switched off afterwards (audit logs keep them from being deleted).
    const email = `e2e-${role}@example.test`
    const phone = `+1555000${['super_admin', 'central_support', 'ground_worker'].indexOf(role) + 1}000`
    const row = (await q<{ id: string }>(
      `INSERT INTO users (organization_id, full_name, phone, email, role_id, active, approved_at, password_hash)
       VALUES ($1,$2,$3,$4,(SELECT id FROM roles WHERE name = $5),true,now(),$6)
       ON CONFLICT (lower(trim(both from email))) WHERE email IS NOT NULL AND trim(both from email) <> ''
       DO UPDATE SET active = true, role_id = EXCLUDED.role_id, password_hash = EXCLUDED.password_hash, updated_at = now()
       RETURNING id`,
      [orgId, `E2E ${role}`, phone, email, role, hash],
    ))[0]
    const login = await call(null, 'POST', '/v2/auth/login', { email, password })
    assert.equal(login.status, 200, `login as ${role}: ${JSON.stringify(login.json)}`)
    staff[role] = { email, id: row.id, token: String(login.json.token) }
  }
})

after(async () => {
  if (ticketIds.length) {
    for (const t of ['case_ai_messages', 'escalations', 'communications', 'ai_runs']) await q(`DELETE FROM ${t} WHERE ticket_id = ANY($1::uuid[])`, [ticketIds])
    await q(`DELETE FROM jobs WHERE payload->>'ticket_id' = ANY($1::text[])`, [ticketIds])
    await q(`DELETE FROM tasks WHERE id IN (SELECT task_id FROM task_tickets WHERE ticket_id = ANY($1::uuid[]))`, [ticketIds])
    const c = await getPool().connect()
    try {
      await c.query(`ALTER TABLE case_events DISABLE TRIGGER case_events_no_update`)
      await c.query(`DELETE FROM tickets WHERE id = ANY($1::uuid[])`, [ticketIds])
    } finally {
      await c.query(`ALTER TABLE case_events ENABLE TRIGGER case_events_no_update`)
      c.release()
    }
  }
  const ids = Object.values(staff).map((s) => s.id)
  if (ids.length) {
    await q(`DELETE FROM ai_policies WHERE created_by = ANY($1::uuid[])`, [ids])
    await q(`UPDATE users SET active = false, password_hash = NULL WHERE id = ANY($1::uuid[])`, [ids])
  }
  server.close()
  fake.close()
  process.exit(0)
})

describe('signed-in API pass', () => {
  for (const role of ['super_admin', 'central_support', 'ground_worker']) {
    it(`every route as ${role}: no server errors`, async () => {
      const bad: string[] = []
      const seen: Record<string, number> = {}
      for (const r of routes) {
        if (/\/v2\/auth\/(login|logout)|\/otp\//.test(r.path)) continue // sessions and OTP are not part of this sweep
        const res = await call(staff[role].token, r.method, r.path.replace(/:[A-Za-z_]+/g, ID))
        const bucket = `${Math.floor(res.status / 100)}xx`
        seen[bucket] = (seen[bucket] ?? 0) + 1
        if (res.status >= 500 && !(res.status === 503 && res.json.code)) bad.push(`${r.method} ${r.path} -> ${res.status} ${JSON.stringify(res.json).slice(0, 120)}`)
      }
      console.log(`  ${role}: ${routes.length} routes`, seen)
      assert.deepEqual(bad, [])
    })
  }

  it('role gates: AI monitor for GRO, bot rules for super_admin only', async () => {
    assert.equal((await call(staff.super_admin.token, 'GET', '/v2/bharosa/ai-flow/monitor')).status, 200)
    assert.equal((await call(staff.central_support.token, 'GET', '/v2/bharosa/ai-flow/monitor')).status, 200)
    assert.equal((await call(staff.ground_worker.token, 'GET', '/v2/bharosa/ai-flow/monitor')).status, 403)
    assert.equal((await call(null, 'GET', '/v2/bharosa/ai-flow/monitor')).status, 401)
    assert.equal((await call(staff.super_admin.token, 'GET', '/v2/bharosa/ai-policies')).status, 200)
    assert.equal((await call(staff.central_support.token, 'GET', '/v2/bharosa/ai-policies')).status, 403)
    assert.equal((await call(staff.central_support.token, 'PUT', '/v2/bharosa/ai-policies/planner', { acceptance: ['x'] })).status, 403)
  })

  it('bot rules over HTTP: save makes version 1, reset returns to the built-in rules', async () => {
    const t = staff.super_admin.token
    const saved = await call(t, 'PUT', '/v2/bharosa/ai-policies/planner', { acceptance: ['Keep it to two steps.'], never: ['Never name a contractor.'], tone: 'Short' })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.version, 1)
    const list = (await call(t, 'GET', '/v2/bharosa/ai-policies')).json.policies as Array<{ bot: string; version: number; is_default: boolean }>
    assert.equal(list.length, 5)
    assert.equal(list.find((p) => p.bot === 'planner')?.version, 1)
    assert.equal((await call(t, 'PUT', '/v2/bharosa/ai-policies/nope', { acceptance: [] })).status, 400)
    const reset = await call(t, 'POST', '/v2/bharosa/ai-policies/planner/reset')
    assert.equal(reset.status, 200)
    assert.equal(((await call(t, 'GET', '/v2/bharosa/ai-policies')).json.policies as Array<{ bot: string; is_default: boolean }>).find((p) => p.bot === 'planner')?.is_default, true)
  })

  it('AI case: bots run (fake model), support reads the thread, replies and takes over, a worker cannot', async () => {
    const citizenId = (await q<{ id: string }>(`SELECT id FROM citizens WHERE organization_id = $1 LIMIT 1`, [orgId]))[0].id
    const created = await createTicket({
      organizationId: orgId, sourceChannel: 'web', citizenId, anonymousFlag: false,
      originalIssueText: 'E2E: water pipe leaking on Gandhi Road since Monday', title: 'E2E water leak', locationText: 'Gandhi Road',
      createdBySystem: true, createdByUserId: null, stageHistoryReason: 'e2e test',
    })
    assert.ok(created.success, created.error)
    const id = created.ticketId as string
    ticketIds.push(id)
    await q(`UPDATE tickets SET flow = 'ai', language = 'en' WHERE id = $1`, [id])
    const before = modelCalls
    await runCaseReview(orgId, id)
    assert.ok(modelCalls > before, 'the bots ran against the fake model')

    const c = staff.central_support.token
    const thread = await call(c, 'GET', `/v2/bharosa/ai-cases/${id}/thread`)
    assert.equal(thread.status, 200, JSON.stringify(thread.json))
    assert.ok(Array.isArray(thread.json.messages) && (thread.json.messages as unknown[]).length >= 1, 'bot messages are visible to support')
    assert.equal((await call(staff.ground_worker.token, 'GET', `/v2/bharosa/ai-cases/${id}/thread`)).status, 403)

    const reply = await call(c, 'POST', `/v2/bharosa/ai-cases/${id}/messages`, { text: 'We have noted this and will look into it.' })
    assert.ok(reply.status === 200 || reply.status === 201, JSON.stringify(reply.json))
    const human = await call(c, 'POST', `/v2/bharosa/ai-cases/${id}/convert-to-human`, { note: 'e2e hand-over' })
    assert.equal(human.status, 200, JSON.stringify(human.json))
    assert.equal((await q<{ flow: string }>(`SELECT flow FROM tickets WHERE id = $1`, [id]))[0].flow, 'human')
  })
})
