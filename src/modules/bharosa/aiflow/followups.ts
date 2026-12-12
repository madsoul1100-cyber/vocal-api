import { dbQuery } from '@/lib/db.js'
import { recordCaseEvent } from '../cases/events.js'
import { withActionLock } from './locks.js'
import { closeCase, postFlowMessage } from './orchestrator.js'

const DAY_MS = 86_400_000
export const REMIND_AFTER_DAYS = [3, 7] as const
export const AUTO_CLOSE_AFTER_DAYS = 14

const REMINDER = {
  en: (days: number) => `We have not heard from you for ${days} days. Reply here or tick your steps if you still need help. If we hear nothing, this case will close automatically after ${AUTO_CLOSE_AFTER_DAYS} days (you can reopen it later).`,
  te: (days: number) => `${days} రోజులుగా మీ నుండి సమాచారం లేదు. ఇంకా సహాయం కావాలంటే ఇక్కడ సమాధానం ఇవ్వండి లేదా మీ దశలను గుర్తించండి. సమాధానం లేకపోతే ${AUTO_CLOSE_AFTER_DAYS} రోజుల తర్వాత ఈ కేసు ఆటోమేటిక్‌గా మూసివేయబడుతుంది (తర్వాత తిరిగి తెరవవచ్చు).`,
} as const
const CLOSED = {
  en: 'We closed this case because we did not hear from you. You can reopen it any time within 30 days.',
  te: 'మీ నుండి సమాధానం రానందున ఈ కేసును మూసివేశాము. 30 రోజులలోపు ఎప్పుడైనా తిరిగి తెరవవచ్చు.',
} as const

/**
 * Citizen has gone quiet on an AI case: reminders at day 3 and 7, auto-close at day 14.
 * Cases handed to support are left alone (a person owns them). Safe to run every sweep: each reminder is sent once.
 */
export async function followUpQuietAiCases(orgId: string, now = Date.now()): Promise<{ reminded: number; closed: number }> {
  const quiet = await dbQuery<{ id: string; language: string | null; last_citizen: string; reminders: string }>(
    `SELECT t.id, t.language, la.last_citizen,
            (SELECT COUNT(*)::text FROM case_events e WHERE e.ticket_id = t.id AND e.event_type = 'ai_reminder' AND e.created_at > la.last_citizen) AS reminders
     FROM tickets t
     CROSS JOIN LATERAL (
       SELECT GREATEST(t.created_at,
         COALESCE((SELECT max(m.created_at) FROM case_ai_messages m WHERE m.ticket_id = t.id AND m.role IN ('citizen','support')), t.created_at),
         COALESCE((SELECT max(k.updated_at) FROM tasks k JOIN task_tickets tt ON tt.task_id = k.id WHERE tt.ticket_id = t.id AND k.created_by_agent = 'planner'), t.created_at),
         COALESCE((SELECT max(e.created_at) FROM case_events e WHERE e.ticket_id = t.id AND e.event_type IN ('ai_resolution_answered','case_reopened','ai_converted_to_human')), t.created_at)
       ) AS last_citizen
     ) la
     WHERE t.organization_id = $1 AND t.flow = 'ai' AND t.stage <> 'closed'
       AND NOT EXISTS (SELECT 1 FROM escalations x WHERE x.ticket_id = t.id AND x.status IN ('open','acknowledged'))
       -- the bot owes a reply (e.g. its job failed): not the citizen's silence
       AND COALESCE((SELECT m.role FROM case_ai_messages m WHERE m.ticket_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1), 'bot') <> 'citizen'
       AND la.last_citizen < now() - interval '3 days'
     LIMIT 200`,
    [orgId],
  )
  let reminded = 0
  let closed = 0
  for (const t of quiet.rows) {
    const days = Math.floor((now - new Date(t.last_citizen).getTime()) / DAY_MS)
    const lang = t.language === 'en' ? 'en' : 'te'
    if (days >= AUTO_CLOSE_AFTER_DAYS) {
      // Re-check under the case lock: a reply that landed since the SELECT must win.
      const did = await withActionLock(t.id, async () => {
        const again = await dbQuery<{ ok: boolean }>(
          `SELECT (t.stage <> 'closed' AND NOT EXISTS (SELECT 1 FROM escalations x WHERE x.ticket_id = t.id AND x.status IN ('open','acknowledged'))
                   AND NOT EXISTS (SELECT 1 FROM case_ai_messages m WHERE m.ticket_id = t.id AND m.role IN ('citizen','support') AND m.created_at > $2)
                   AND NOT EXISTS (SELECT 1 FROM case_events e WHERE e.ticket_id = t.id AND e.event_type IN ('ai_resolution_answered','case_reopened') AND e.created_at > $2)) AS ok
           FROM tickets t WHERE t.id = $1`,
          [t.id, t.last_citizen],
        )
        if (!again.rows[0]?.ok) return false
        await closeCase(t.id, 'citizen_unresponsive_closed', 'citizen_unresponsive', 'No reply from the citizen for 14 days')
        await postFlowMessage({ orgId, ticketId: t.id, role: 'bot', bot: 'tracker', body: CLOSED[lang], language: lang })
        return true
      })
      if (did) closed++
    } else if (Number(t.reminders) < REMIND_AFTER_DAYS.filter((d) => days >= d).length) {
      await postFlowMessage({ orgId, ticketId: t.id, role: 'bot', bot: 'tracker', body: REMINDER[lang](days), language: lang })
      await recordCaseEvent({ orgId, ticketId: t.id, type: 'ai_reminder', actorType: 'ai_agent', actorLabel: 'tracker', visibility: 'internal', reason: `Reminder after ${days} days`, data: { days } })
      reminded++
    }
  }
  return { reminded, closed }
}
