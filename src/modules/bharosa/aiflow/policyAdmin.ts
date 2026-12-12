import { dbQuery, getPool } from '@/lib/db.js'
import { HttpError } from '../common.js'
import { defaultRules, FLOW_BOTS, getActivePolicy, type BotPolicy, type FlowBot } from './policies.js'

const MAX_RULES = 12
const MAX_RULE_CHARS = 400
const MAX_TONE_CHARS = 200

/** One line, no control characters: a rule must not be able to start a fake "Rule:" / "Forbidden:" line in the prompt. */
const oneLine = (v: unknown, max: number): string => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)

function parseBot(v: unknown): FlowBot {
  if (!(FLOW_BOTS as readonly string[]).includes(String(v))) throw new HttpError(400, `bot must be one of ${FLOW_BOTS.join(', ')}`)
  return String(v) as FlowBot
}

function rulesFrom(body: Record<string, unknown>): BotPolicy['rules'] {
  const list = (k: 'acceptance' | 'never'): string[] => {
    const raw = body[k]
    if (raw === undefined) return []
    if (!Array.isArray(raw)) throw new HttpError(400, `${k} must be a list of text lines`)
    if (raw.length > MAX_RULES) throw new HttpError(400, `At most ${MAX_RULES} ${k} rules`)
    return raw.map((x) => oneLine(x, MAX_RULE_CHARS)).filter(Boolean)
  }
  const rules: BotPolicy['rules'] = { acceptance: list('acceptance'), never: list('never') }
  const tone = oneLine(body.tone, MAX_TONE_CHARS)
  if (tone) rules.tone = tone
  return rules
}

/** Every bot with its active rules, whether they are the built-in defaults, and recent versions. */
export async function listPolicies(orgId: string) {
  return Promise.all(
    FLOW_BOTS.map(async (bot) => {
      const [active, history] = await Promise.all([
        getActivePolicy(orgId, bot),
        dbQuery<{ version: number; active: boolean; created_at: string }>(
          `SELECT version, active, created_at FROM ai_policies WHERE organization_id = $1 AND bot = $2 ORDER BY version DESC LIMIT 5`,
          [orgId, bot],
        ),
      ])
      return { bot, version: active.version, is_default: active.version === 0, rules: active.rules, defaults: defaultRules(bot), history: history.rows }
    }),
  )
}

/** Save new rules as the next version and make it the active one. Old versions are kept. */
export async function savePolicy(orgId: string, userId: string | null, botRaw: unknown, body: Record<string, unknown>) {
  const bot = parseBot(botRaw)
  const rules = rulesFrom(body)
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    // Serialise saves per bot so two admins cannot both take the same version number.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`aipolicy:${orgId}:${bot}`])
    const next = Number((await client.query<{ n: string }>(`SELECT COALESCE(max(version), 0) + 1 AS n FROM ai_policies WHERE organization_id = $1 AND bot = $2`, [orgId, bot])).rows[0].n)
    await client.query(`UPDATE ai_policies SET active = false WHERE organization_id = $1 AND bot = $2 AND active`, [orgId, bot])
    await client.query(`INSERT INTO ai_policies (organization_id, bot, version, rules_json, active, created_by) VALUES ($1,$2,$3,$4::jsonb,true,$5)`, [orgId, bot, next, JSON.stringify(rules), userId])
    await client.query('COMMIT')
    return { bot, version: next, rules }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

/** Back to the built-in rules: no row is active. Versions stay as history. */
export async function resetPolicy(orgId: string, botRaw: unknown) {
  const bot = parseBot(botRaw)
  await dbQuery(`UPDATE ai_policies SET active = false WHERE organization_id = $1 AND bot = $2 AND active`, [orgId, bot])
  return { bot, version: 0, rules: defaultRules(bot) }
}
