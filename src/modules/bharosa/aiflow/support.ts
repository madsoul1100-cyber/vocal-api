import { dbQuery } from '@/lib/db.js'
import { updateTicketStage } from '@/services/ticketService.js'
import { HttpError, str, type Language } from '../common.js'
import { recordCaseEvent } from '../cases/events.js'
import { updateEscalationStatus } from '../cases/escalations.js'
import { enqueueJob } from '../jobs/queue.js'
import { getBharosaSettings } from '../settings.js'
import { reviewRunning, withActionLock } from './locks.js'
import { postFlowMessage } from './orchestrator.js'

interface Staff { id: string; organization_id: string }

async function loadAiTicket(orgId: string, ticketId: string) {
  const r = await dbQuery<{ id: string; stage: string; language: string | null; ticket_number: string; flow: string }>(
    `SELECT id, stage, language, ticket_number, flow FROM tickets WHERE id = $1 AND organization_id = $2`,
    [ticketId, orgId],
  )
  const t = r.rows[0]
  if (!t) throw new HttpError(404, 'Case not found')
  if (t.flow !== 'ai') throw new HttpError(409, 'This case is not on the AI flow', 'NOT_AI_FLOW')
  return t
}

/** Everything support needs to take over: the full conversation (all roles) and the open hand-overs. */
export async function getThreadForSupport(staff: Staff, ticketId: string, lang?: Language) {
  const t = await loadAiTicket(staff.organization_id, ticketId)
  const [msgs, escs] = await Promise.all([
    dbQuery(
      `SELECT * FROM (SELECT id, role, bot, body, body_i18n, language, attachments_json AS attachments, created_at
         FROM case_ai_messages WHERE ticket_id = $1 ORDER BY created_at DESC LIMIT 200) m ORDER BY created_at`,
      [t.id],
    ),
    dbQuery(
      `SELECT id, trigger_type, reason, status, created_at FROM escalations
       WHERE ticket_id = $1 AND dedupe_key LIKE 'aiflow:%' ORDER BY created_at DESC LIMIT 10`,
      [t.id],
    ),
  ])
  // body_i18n only feeds the language pick; it is not part of the response.
  const messages = msgs.rows.map(({ body_i18n, ...m }: Record<string, any>) => (lang && body_i18n?.[lang] ? { ...m, body: body_i18n[lang], language: lang } : m))
  return { ticket_id: t.id, ticket_number: t.ticket_number, stage: t.stage, messages, escalations: escs.rows }
}

/** Support answers the citizen in the same thread. The AI stays out while a hand-over is open. */
export async function supportReply(staff: Staff, ticketId: string, body: Record<string, unknown>) {
  const t = await loadAiTicket(staff.organization_id, ticketId)
  const { flow } = await getBharosaSettings(staff.organization_id)
  const text = str(body.text, flow.maxMessageChars * 3 + 1)
  if (!text) throw new HttpError(400, 'text is required')
  if (text.length > flow.maxMessageChars * 3) throw new HttpError(400, 'Message is too long', 'MESSAGE_TOO_LONG')
  const id = await postFlowMessage({ orgId: staff.organization_id, ticketId: t.id, role: 'support', body: text, language: t.language })
  // Picking the case up: every open hand-over for it is now acknowledged.
  const open = await dbQuery<{ id: string }>(
    `SELECT id FROM escalations WHERE ticket_id = $1 AND dedupe_key LIKE 'aiflow:%' AND status = 'open'`,
    [t.id],
  )
  for (const e of open.rows) await updateEscalationStatus({ orgId: staff.organization_id, id: e.id, userId: staff.id, status: 'acknowledged', note: 'Support replied' })
  await recordCaseEvent({
    orgId: staff.organization_id, ticketId: t.id, type: 'ai_support_reply', actorType: 'user', actorUserId: staff.id,
    visibility: 'internal', reason: 'Customer support replied in the AI thread', data: { message_id: id },
  })
  return { id }
}

/**
 * Take the case out of the AI flow: from now on it follows the normal human route (triage, verification, workers).
 * The citizen is told in the thread, and every open AI hand-over is resolved.
 */
export const convertToHuman = (staff: Staff, ticketId: string, body: Record<string, unknown>) =>
  withActionLock(ticketId, () => convertToHumanLocked(staff, ticketId, body))

async function convertToHumanLocked(staff: Staff, ticketId: string, body: Record<string, unknown>) {
  const t = await loadAiTicket(staff.organization_id, ticketId)
  if (t.stage === 'closed') throw new HttpError(409, 'Case is closed. Reopen it first.', 'CASE_CLOSED')
  const note = str(body.note, 1000)
  // A review running right now could overwrite the new stage; ask support to retry in a moment.
  if (await reviewRunning(t.id)) throw new HttpError(409, 'The AI is working on this case right now. Try again in a minute.', 'AI_BUSY')
  await dbQuery(`UPDATE tickets SET flow = 'human', needs_triage = true WHERE id = $1`, [t.id])
  // Plan steps belong to the AI flow only: close them so they do not linger on a human case.
  await dbQuery(`UPDATE tasks SET status = 'cancelled', updated_at = now() WHERE created_by_agent = 'planner' AND status = 'in_progress' AND id IN (SELECT task_id FROM task_tickets WHERE ticket_id = $1)`, [t.id])
  const moved = await updateTicketStage(t.id, 'to_do', 'new_awaiting_triage', staff.id, `Converted from AI flow to human by support${note ? `: ${note}` : ''}`, false)
  if (!moved.success) throw new HttpError(500, 'Could not move the case to the human queue')
  const open = await dbQuery<{ id: string }>(`SELECT id FROM escalations WHERE ticket_id = $1 AND dedupe_key LIKE 'aiflow:%' AND status IN ('open','acknowledged')`, [t.id])
  for (const e of open.rows) await updateEscalationStatus({ orgId: staff.organization_id, id: e.id, userId: staff.id, status: 'resolved', note: 'Converted to the human flow' })
  await postFlowMessage({
    orgId: staff.organization_id, ticketId: t.id, role: 'system', language: t.language,
    body: t.language === 'te'
      ? 'మీ కేసును ఇప్పుడు మా సపోర్ట్ బృందం సభ్యులు నేరుగా నిర్వహిస్తారు.'
      : 'A member of our support team will now handle your case directly.',
  })
  await recordCaseEvent({
    orgId: staff.organization_id, ticketId: t.id, type: 'ai_converted_to_human', actorType: 'user', actorUserId: staff.id,
    visibility: 'internal', reason: note ?? 'Converted to the human flow', data: {},
  })
  await enqueueJob({
    type: 'post_case_create', orgId: staff.organization_id,
    payload: { ticket_id: t.id, force_verification_call: false }, idempotencyKey: `post_case_create:${t.id}`,
  })
  return { ok: true }
}
