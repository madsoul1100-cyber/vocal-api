import { dbQuery } from '@/lib/db.js'
import { sendEmail } from '../comms/emailProvider.js'
import { getBharosaSettings } from '../settings.js'
import { spentTodayUsd } from './budget.js'
import { HANDOVER_SQL } from './locks.js'

const emails = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.includes('@')) : [])
const BOT_AGENTS = ['safety', 'reviewer', 'planner', 'advisor', 'tracker']
const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0)

export interface Breach {
  key: string
  label: string
  value: number
  limit: number
}

/** Last-24-hours health of the AI flow for one organisation, plus which thresholds are currently breached. */
export async function getFlowMonitor(orgId: string) {
  const { flow } = await getBharosaSettings(orgId)
  const n = async (sql: string, params: unknown[] = []) => Number((await dbQuery<{ n: string }>(sql, [orgId, ...params])).rows[0]?.n ?? 0)
  const since = `now() - interval '24 hours'`
  const [created, open, handed, runs, failed, bounces, silent, blocked, openHandovers, autoClosed, reminders] = await Promise.all([
    n(`SELECT COUNT(*)::text AS n FROM tickets WHERE organization_id = $1 AND flow = 'ai' AND created_at >= ${since}`),
    n(`SELECT COUNT(*)::text AS n FROM tickets WHERE organization_id = $1 AND flow = 'ai' AND stage <> 'closed'`),
    // New cases (created in the window) that were handed to support: the same group `created` counts, so the rate is a real share.
    n(`SELECT COUNT(DISTINCT e.ticket_id)::text AS n FROM escalations e JOIN tickets t ON t.id = e.ticket_id
       WHERE e.organization_id = $1 AND t.flow = 'ai' AND t.created_at >= ${since}
         AND ${HANDOVER_SQL}`),
    n(`SELECT COUNT(*)::text AS n FROM ai_runs WHERE organization_id = $1 AND agent = ANY($2::text[]) AND created_at >= ${since}`, [BOT_AGENTS]),
    n(`SELECT COUNT(*)::text AS n FROM ai_runs WHERE organization_id = $1 AND agent = ANY($2::text[]) AND status IN ('failed','invalid_output') AND created_at >= ${since}`, [BOT_AGENTS]),
    n(`SELECT COUNT(*)::text AS n FROM escalations WHERE organization_id = $1 AND dedupe_key LIKE 'aiflow:bounce:%' AND created_at >= ${since}`),
    n(`SELECT COUNT(*)::text AS n FROM escalations WHERE organization_id = $1 AND dedupe_key LIKE 'aiflow:no_reply%' AND created_at >= ${since}`),
    n(`SELECT COUNT(*)::text AS n FROM escalations WHERE organization_id = $1 AND dedupe_key LIKE 'aiflow:draft_blocked:%' AND created_at >= ${since}`),
    n(`SELECT COUNT(*)::text AS n FROM escalations WHERE organization_id = $1 AND ${HANDOVER_SQL} AND status IN ('open','acknowledged')`),
    n(`SELECT COUNT(*)::text AS n FROM tickets WHERE organization_id = $1 AND flow = 'ai' AND outcome = 'citizen_unresponsive' AND closed_at >= ${since}`),
    n(`SELECT COUNT(*)::text AS n FROM case_events e JOIN tickets t ON t.id = e.ticket_id WHERE t.organization_id = $1 AND t.flow = 'ai' AND e.event_type = 'ai_reminder' AND e.created_at >= ${since}`),
  ])
  const oldest = await dbQuery<{ mins: string | null }>(
    `SELECT (EXTRACT(EPOCH FROM now() - min(created_at)) / 60)::int::text AS mins FROM escalations
     WHERE organization_id = $1 AND ${HANDOVER_SQL} AND status IN ('open','acknowledged')`,
    [orgId],
  )
  const spend = await spentTodayUsd(orgId)
  const a = flow.alerts
  const supportRate = Math.min(100, pct(handed, created))
  const failureRate = pct(failed, runs)
  const budgetPct = pct(spend, flow.dailyBudgetUsd)

  const breaches: Breach[] = []
  if (created >= a.minSample && supportRate >= a.supportRatePct) breaches.push({ key: 'support_rate', label: 'Share of new AI cases handed to support', value: supportRate, limit: a.supportRatePct })
  if (runs >= a.minSample && failureRate >= a.aiFailureRatePct) breaches.push({ key: 'ai_failure_rate', label: 'Share of bot runs that failed', value: failureRate, limit: a.aiFailureRatePct })
  if (budgetPct >= a.budgetPct) breaches.push({ key: 'budget', label: 'Share of the daily AI budget spent', value: budgetPct, limit: a.budgetPct })
  if (bounces >= a.bouncesPerDay) breaches.push({ key: 'bounces', label: 'Authority emails bounced', value: bounces, limit: a.bouncesPerDay })
  if (blocked >= a.blockedDraftsPerDay) breaches.push({ key: 'blocked_drafts', label: 'AI drafts blocked by the content rules', value: blocked, limit: a.blockedDraftsPerDay })

  return {
    window_hours: 24,
    generated_at: new Date().toISOString(),
    cases: { created, open, handed_to_support: handed, support_rate_pct: supportRate },
    ai: { runs, failed, failure_rate_pct: failureRate, spend_usd: Math.round(spend * 100) / 100, budget_usd: flow.dailyBudgetUsd, budget_pct: budgetPct },
    delivery: { bounced: bounces, silent_authorities: silent, blocked_drafts: blocked },
    support: { open_handovers: openHandovers, oldest_open_minutes: Number(oldest.rows[0]?.mins ?? 0) },
    citizens: { reminders_sent: reminders, auto_closed: autoClosed },
    thresholds: a,
    breaches,
  }
}

/** Daily threshold alert: one email per organisation per threshold per day. Never throws. */
export async function sendFlowThresholdAlerts(orgId: string): Promise<number> {
  try {
    const { flow } = await getBharosaSettings(orgId)
    if (!flow.aiOnly) return 0
    const to = emails(flow.escalationAlertEmails).length ? emails(flow.escalationAlertEmails) : emails(flow.supportAlertEmails)
    const m = await getFlowMonitor(orgId)
    if (m.breaches.length && !to.length) {
      // Do not use up today's slot: an address added later today should still get the alert.
      console.warn('[aiflow] thresholds breached but no flow.supportAlertEmails / escalationAlertEmails set:', m.breaches.map((x) => x.key).join(', '))
      return 0
    }
    let sent = 0
    for (const b of m.breaches) {
      // Claim today's slot first so two sweeps cannot both send it.
      const claim = await dbQuery(
        `INSERT INTO flow_alert_log (organization_id, alert_key, day, value) VALUES ($1,$2,(now() AT TIME ZONE 'Asia/Kolkata')::date,$3) ON CONFLICT DO NOTHING RETURNING 1`,
        [orgId, b.key, b.value],
      )
      if (!claim.rowCount) continue
      const r = await sendEmail({
        to,
        subject: `[Bharosa] AI flow alert: ${b.label}`,
        text: `${b.label}: ${b.value} (limit ${b.limit}) in the last 24 hours.\n\nOpen the Bharosa staff app, AI flow monitor, for the full numbers. This email has no citizen details on purpose.`,
        tags: { kind: 'ai_flow_threshold' },
      })
      if (r.ok) sent++
      else await dbQuery(`DELETE FROM flow_alert_log WHERE organization_id = $1 AND alert_key = $2 AND day = (now() AT TIME ZONE 'Asia/Kolkata')::date`, [orgId, b.key]) // retry on the next sweep
    }
    return sent
  } catch (err) {
    console.error('[aiflow] threshold alerts failed:', err instanceof Error ? err.message : err)
    return 0
  }
}
