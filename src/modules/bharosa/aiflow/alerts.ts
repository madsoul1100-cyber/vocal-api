import { dbQuery } from '@/lib/db.js'
import { sendEmail } from '../comms/emailProvider.js'
import { getBharosaSettings } from '../settings.js'

const emails = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.includes('@')) : [])
const FOOTER = 'Open the Bharosa staff app and go to Escalations to handle it. This email has no citizen contact details on purpose.'

/** Email customer support when a case is handed to them. Never throws: the escalation is the source of truth. */
export async function sendSupportAlert(orgId: string, ticketId: string, escalationId: string, trigger: string, reason: string): Promise<boolean> {
  try {
    const { flow } = await getBharosaSettings(orgId)
    const to = emails(flow.supportAlertEmails)
    if (!to.length) {
      console.warn('[aiflow] no flow.supportAlertEmails set: support is not emailed about new hand-overs')
      return false
    }
    const t = (await dbQuery<{ ticket_number: string }>(`SELECT ticket_number FROM tickets WHERE id = $1`, [ticketId])).rows[0]
    const sent = await sendEmail({
      to,
      subject: `[Bharosa] Case ${t?.ticket_number ?? ''} needs a person (${trigger})`,
      text: `The AI assistant handed case ${t?.ticket_number ?? ticketId} to customer support.\nWhy: ${reason}\n\n${FOOTER}`,
      tags: { kind: 'ai_support_alert' },
    })
    if (sent.ok) await dbQuery(`UPDATE escalations SET alerted_at = now() WHERE id = $1`, [escalationId])
    else console.error('[aiflow] support alert email failed:', sent.error)
    return sent.ok
  } catch (err) {
    console.error('[aiflow] support alert failed:', err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * Two follow-ups for AI hand-overs: (1) a first alert that failed to send is retried after 5 minutes;
 * (2) cases nobody has opened after `reAlertAfterMinutes` get one digest email, once per case.
 */
export async function realertStaleAiEscalations(orgId: string): Promise<number> {
  const { flow } = await getBharosaSettings(orgId)
  const support = emails(flow.supportAlertEmails)
  const to = emails(flow.escalationAlertEmails).length ? emails(flow.escalationAlertEmails) : support
  if (!to.length) return 0
  const mins = Math.floor(Number(flow.reAlertAfterMinutes))
  const afterMinutes = Number.isFinite(mins) && mins > 0 ? mins : 60

  if (support.length) {
    const unsent = await dbQuery<{ id: string; ticket_id: string; trigger_type: string; reason: string }>(
      `SELECT id, ticket_id, trigger_type, reason FROM escalations
       WHERE organization_id = $1 AND dedupe_key LIKE 'aiflow:%' AND status = 'open' AND alerted_at IS NULL
         AND created_at < now() - interval '5 minutes' AND created_at > now() - interval '2 days'
       ORDER BY created_at LIMIT 20`,
      [orgId],
    )
    for (const r of unsent.rows) await sendSupportAlert(orgId, r.ticket_id, r.id, r.trigger_type, r.reason)
  }

  const stale = await dbQuery<{ id: string; trigger_type: string; reason: string; ticket_number: string }>(
    `SELECT e.id, e.trigger_type, e.reason, t.ticket_number
     FROM escalations e JOIN tickets t ON t.id = e.ticket_id
     WHERE e.organization_id = $1 AND e.dedupe_key LIKE 'aiflow:%' AND e.status = 'open' AND e.realerted_at IS NULL
       AND e.created_at < now() - make_interval(mins => $2::int)
     ORDER BY e.created_at LIMIT 50`,
    [orgId, afterMinutes],
  )
  if (!stale.rowCount) return 0
  const lines = stale.rows.map((r) => `- ${r.ticket_number}: ${r.trigger_type} (${r.reason.slice(0, 120)})`).join('\n')
  const sent = await sendEmail({
    to,
    subject: `[Bharosa] ${stale.rowCount} AI hand-over(s) still waiting for a person`,
    text: `These cases were handed to customer support more than ${afterMinutes} minutes ago and are still open:\n${lines}\n\n${FOOTER}`,
    tags: { kind: 'ai_support_realert' },
  })
  if (!sent.ok) {
    console.error('[aiflow] re-alert email failed:', sent.error)
    return 0
  }
  await dbQuery(`UPDATE escalations SET realerted_at = now() WHERE id = ANY($1::uuid[])`, [stale.rows.map((r) => r.id)])
  return stale.rowCount ?? 0
}
