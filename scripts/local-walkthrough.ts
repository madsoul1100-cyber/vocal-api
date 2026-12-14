/**
 * Walk one complaint through the RUNNING local API (:3003) the way the app does, with the real model:
 * citizen OTP login (console mode) -> submission -> AI structuring -> confirm with AI consent -> bots plan the case
 * -> citizen ticks a step, writes a message, answers "resolved" -> a staff user reads the thread, the monitor and the dashboard.
 * Needs: API up (npm run dev / ml-local.sh up), flow.aiOnly = true, OTP_DELIVERY_MODE=console. Local database only.
 * Costs a few cents of real model calls. Run: npm run walkthrough   (LANG_CODE=te for a Telugu complaint, KEEP=1 to keep the data)
 */
import '../src/loadEnv.js'
import crypto from 'node:crypto'

const dbUrl = process.env.DATABASE_URL ?? ''
if (!/(localhost|127\.0\.0\.1|@postgres[:/]|@host\.docker\.internal)/.test(dbUrl)) {
  console.error('DATABASE_URL is not local. Refusing to run.')
  process.exit(1)
}
const { dbQuery, getPool } = await import('../src/lib/db.js')
const { hashPassword } = await import('../src/services/authService.js')

const base = process.env.WALK_BASE ?? 'http://127.0.0.1:3003'
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(base)) { console.error('Only a local API.'); process.exit(1) }
const lang = process.env.LANG_CODE === 'te' ? 'te' : 'en'
const text = lang === 'te'
  ? 'సిద్దిపేట బస్ స్టాండ్ ముందు ప్రధాన రోడ్డులో పెద్ద గుంత ఉంది. గత వారం రెండు బైకులు పడిపోయాయి.'
  : 'There is a large pothole on the main road in front of the Siddipet bus stand. Two bikes fell last week.'

type J = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async (token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; json: J }> => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}),
  })
  const t = await res.text()
  let json: J = {}
  try { json = JSON.parse(t) } catch { /* not json */ }
  return { status: res.status, json }
}
const step = (n: string, ok: boolean, detail = '') => { console.log(`${ok ? 'OK  ' : 'FAIL'} ${n}${detail ? ` - ${detail}` : ''}`); if (!ok) failures.push(n) }
const failures: string[] = []
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json() as Promise<J>, () => null)
if (!health) { console.error('The API is not running on :3003 (~/bin/ml-local.sh up).'); process.exit(1) }
console.log(`API up, otp mode: ${health.otp_delivery?.mode}`)
if (health.otp_delivery?.mode !== 'console') { console.error('OTP_DELIVERY_MODE must be console for this walkthrough.'); process.exit(1) }

const orgId = (await dbQuery<{ id: string }>(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`)).rows[0].id
const flag = (await dbQuery<{ v: string | null }>(`SELECT settings_json->'bharosa'->'flow'->>'aiOnly' AS v FROM organization_settings WHERE organization_id = $1`, [orgId])).rows[0]?.v
step('flow.aiOnly is on', flag === 'true', `value=${flag}`)

// --- citizen
const phone = `+9155500${Math.floor(10000 + Math.random() * 89999)}`
const req = await call(null, 'POST', '/v2/public/auth/otp/request', { phone })
const code = req.json.dev_code as string | undefined
step('citizen OTP requested (console)', req.status === 200 && !!code, `status=${req.status}`)
const ver = await call(null, 'POST', '/v2/public/auth/otp/verify', { phone, code, display_name: 'Walkthrough Citizen', language: lang })
step('citizen signed in', ver.status === 200 && !!ver.json.token, `status=${ver.status}`)
const ct = ver.json.token as string
const citizenId = ver.json.citizen?.id as string

const sub = await call(ct, 'POST', '/v2/public/submissions', { description: text, language: lang, channel: 'web', idempotency_key: crypto.randomUUID() })
const subId = (sub.json.submission?.id ?? sub.json.id) as string
step('submission created', sub.status === 201 && !!subId, `status=${sub.status}`)
const str = await call(ct, 'POST', `/v2/public/submissions/${subId}/structure`)
const structured = str.json.structured ?? {}
step('AI structured the complaint', str.status === 200 && !!structured.title, `title=${JSON.stringify(structured.title)?.slice(0, 80)} ai_fallback=${str.json.ai_fallback}`)
const conf = await call(ct, 'POST', `/v2/public/submissions/${subId}/confirm`, {
  consents: [{ type: 'terms', granted: true }, { type: 'privacy', granted: true }, { type: 'ai_assistant', granted: true }],
})
const ticketId = (conf.json.ticket_id ?? conf.json.result?.ticket_id) as string
step('confirmed, case created', conf.status < 300 && !!ticketId, `status=${conf.status} number=${conf.json.ticket_number ?? ''}`)
const flowRow = (await dbQuery<{ flow: string }>(`SELECT flow FROM tickets WHERE id = $1`, [ticketId])).rows[0]
step('case is in the AI flow', flowRow?.flow === 'ai', `flow=${flowRow?.flow}`)

// --- the worker (inside the running API) runs the bots with the real model
let thread: J = {}
for (let i = 0; i < 40; i++) {
  await sleep(3000)
  thread = (await call(ct, 'GET', `/v2/public/cases/${ticketId}/thread`)).json
  if ((thread.subtasks ?? []).length) break
}
const bots = (thread.messages ?? []).filter((m: J) => m.role !== 'citizen')
step('bots replied in the thread', bots.length > 0, `${bots.length} message(s)`)
step('Planner made steps', (thread.subtasks ?? []).length > 0, `${(thread.subtasks ?? []).length} step(s)`)
for (const m of bots) console.log(`     [${m.bot ?? m.role}] ${String(m.body ?? m.text).replace(/\s+/g, ' ').slice(0, 200)}`)
for (const s of thread.subtasks ?? []) console.log(`     * ${s.title}`)

// --- citizen acts
const first = (thread.subtasks ?? [])[0]
if (first) {
  const done = await call(ct, 'POST', `/v2/public/cases/${ticketId}/subtasks/${first.id}`, { status: 'done' })
  step('citizen ticked the first step', done.status === 200, `status=${done.status}`)
}
const msg = await call(ct, 'POST', `/v2/public/cases/${ticketId}/messages`, { text: lang === 'te' ? 'నేను ఫోటో తీశాను.' : 'I took a photo of it.' })
step('citizen wrote a message', msg.status === 200 || msg.status === 201, `status=${msg.status}`)
const detail = await call(ct, 'GET', `/v2/public/cases/${ticketId}`)
const dStatus = (detail.json.case ?? detail.json).status
step('case detail loads', detail.status === 200 && !!dStatus?.code, `status.code=${dStatus?.code}`)
const sugg = await call(ct, 'GET', `/v2/public/cases/${ticketId}/authority-suggestions`)
step('authority suggestions load', sugg.status === 200, `status=${sugg.status} count=${(sugg.json.suggestions ?? sugg.json.candidates ?? []).length}`)

// --- staff (throwaway users, deactivated afterwards)
const password = `Walk-${crypto.randomBytes(9).toString('base64url')}!1`
const hash = await hashPassword(password)
const staffIds: string[] = []
const tokens: Record<string, string> = {}
for (const [i, role] of ['super_admin', 'central_support'].entries()) {
  const email = `walk-${role}@example.test`
  const row = (await dbQuery<{ id: string }>(
    `INSERT INTO users (organization_id, full_name, phone, email, role_id, active, approved_at, password_hash)
     VALUES ($1,$2,$3,$4,(SELECT id FROM roles WHERE name = $5),true,now(),$6)
     ON CONFLICT (lower(trim(both from email))) WHERE email IS NOT NULL AND trim(both from email) <> ''
     DO UPDATE SET active = true, role_id = EXCLUDED.role_id, password_hash = EXCLUDED.password_hash, updated_at = now() RETURNING id`,
    [orgId, `Walkthrough ${role}`, `+1555001${i}000`, email, role, hash])).rows[0]
  staffIds.push(row.id)
  const login = await call(null, 'POST', '/v2/auth/login', { email, password })
  tokens[role] = String(login.json.token)
  step(`staff login (${role})`, login.status === 200, `status=${login.status}`)
}
const sc = tokens.central_support
const sthread = await call(sc, 'GET', `/v2/bharosa/ai-cases/${ticketId}/thread`)
step('support sees the AI thread', sthread.status === 200 && (sthread.json.messages ?? []).length > 0, `${(sthread.json.messages ?? []).length} message(s)`)
const mon = await call(sc, 'GET', '/v2/bharosa/ai-flow/monitor')
step('monitor loads', mon.status === 200, `cases.created=${mon.json.cases?.created} ai.runs=${mon.json.ai?.runs} breaches=${(mon.json.breaches ?? []).length}`)
const pol = await call(tokens.super_admin, 'GET', '/v2/bharosa/ai-policies')
step('bot rules load (super admin)', pol.status === 200 && (pol.json.policies ?? []).length === 5)
const set = await call(tokens.super_admin, 'GET', '/v2/bharosa/settings')
step('settings load', set.status === 200)
const range = `from=${new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 864e5).toISOString().slice(0, 10)}`
for (const path of [`/v2/dashboard/web/kpis?flow=ai&${range}`, `/v2/dashboard/web/kpis?flow=human&${range}`, `/v2/dashboard/web/charts/flow-comparison?${range}`, `/v2/dashboard/web/charts/ticket-categories?flow=ai&${range}`, `/v2/dashboard/web/charts/territory-heatmap?metric=created&period=90d`]) {
  const r = await call(tokens.super_admin, 'GET', path)
  step(`dashboard ${path.replace('/v2/dashboard/web', '')}`, r.status === 200, `status=${r.status}`)
}

const runs = (await dbQuery<{ agent: string; status: string; n: string; usd: string }>(
  `SELECT agent, status, count(*)::text AS n, COALESCE(sum(cost_usd),0)::text AS usd FROM ai_runs WHERE ticket_id = $1 GROUP BY agent, status ORDER BY agent`, [ticketId])).rows
console.log('     AI runs:', runs.map((r) => `${r.agent}:${r.status}x${r.n}`).join(' '), `cost $${runs.reduce((a, r) => a + Number(r.usd), 0).toFixed(4)}`)
step('no AI run failed', runs.every((r) => r.status === 'succeeded'))

// --- clean up (set KEEP=1 to leave the case in the app for a manual look)
if (process.env.KEEP !== '1') {
  const ids = [ticketId]
  for (const t of ['case_ai_messages', 'escalations', 'communications', 'ai_runs']) await dbQuery(`DELETE FROM ${t} WHERE ticket_id = ANY($1::uuid[])`, [ids])
  await dbQuery(`DELETE FROM jobs WHERE payload->>'ticket_id' = ANY($1::text[])`, [ids])
  await dbQuery(`DELETE FROM tasks WHERE id IN (SELECT task_id FROM task_tickets WHERE ticket_id = ANY($1::uuid[]))`, [ids])
  await dbQuery(`DELETE FROM submissions WHERE citizen_id = $1`, [citizenId]).catch(() => undefined)
  const c = await getPool().connect()
  try {
    await c.query(`ALTER TABLE case_events DISABLE TRIGGER case_events_no_update`)
    await c.query(`DELETE FROM tickets WHERE id = ANY($1::uuid[])`, [ids])
  } finally {
    await c.query(`ALTER TABLE case_events ENABLE TRIGGER case_events_no_update`)
    c.release()
  }
}
await dbQuery(`UPDATE users SET active = false, password_hash = NULL WHERE id = ANY($1::uuid[])`, [staffIds])
console.log(failures.length ? `\n${failures.length} step(s) FAILED: ${failures.join(', ')}` : '\nAll steps passed.')
process.exit(failures.length ? 1 : 0)
