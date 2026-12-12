import { dbQuery } from '@/lib/db.js'
import {
  createTicketAttachmentUploadUrl,
  isValidTicketAttachmentStoragePath,
  headTicketAttachmentObject,
  stripStoredImageMetadata,
} from '@/services/attachmentService.js'
import { InvalidImageError } from '@/lib/jpegMetadata.js'
import { HttpError, num, str, uuid } from '../common.js'
import { enqueueJob } from '../jobs/queue.js'
import { getBharosaSettings } from '../settings.js'
import type { CitizenRow } from '../citizen/auth.js'
import { withActionLock, supportOwnsCase } from './locks.js'
import { closeCase, handOverRoundsExhausted, postFlowMessage } from './orchestrator.js'
import { listSubtasks, progressOf, resolutionPending } from './subtasks.js'
import { recordCaseEvent } from '../cases/events.js'

const GENERIC_TYPES = new Set(['application/octet-stream', 'binary/octet-stream'])
const baseType = (m: string | null | undefined) => (m ?? '').split(';')[0].trim().toLowerCase()

/**
 * The file type is whatever S3 stored. A client claiming a different, specific type is rejected; a generic
 * stored type (no Content-Type on upload) falls back to the client's claim.
 */
export function resolveStoredMime(clientMime: string | null, storedMime: string | null): string | null {
  const stored = baseType(storedMime)
  const client = baseType(clientMime)
  if (!stored || GENERIC_TYPES.has(stored)) return client || null
  if (client && client !== stored) return null
  return stored
}

interface OwnTicket {
  id: string
  organization_id: string
  flow: string
  stage: string
  language: string | null
}

async function loadOwnAiTicket(citizen: CitizenRow, ticketId: string): Promise<OwnTicket> {
  if (!uuid(ticketId)) throw new HttpError(400, 'Invalid case id')
  const res = await dbQuery<OwnTicket>(
    `SELECT id, organization_id, flow, stage, language FROM tickets WHERE id = $1 AND citizen_id = $2 AND organization_id = $3`,
    [ticketId, citizen.id, citizen.organization_id],
  )
  const t = res.rows[0]
  if (!t) throw new HttpError(404, 'Case not found')
  if (t.flow !== 'ai') throw new HttpError(409, 'This case is not handled by the AI assistant', 'NOT_AI_FLOW')
  return t
}

export async function getThread(citizen: CitizenRow, ticketId: string) {
  const t = await loadOwnAiTicket(citizen, ticketId)
  const msgs = await dbQuery<{ id: string; role: string; bot: string | null; body: string; language: string | null; attachments_json: unknown; created_at: string }>(
    `SELECT * FROM (SELECT id, role, bot, body, language, attachments_json, created_at FROM case_ai_messages WHERE ticket_id = $1 ORDER BY created_at DESC LIMIT 200) m ORDER BY created_at`,
    [t.id],
  )
  const last = msgs.rows[msgs.rows.length - 1]
  const subtasks = await listSubtasks(t.id)
  return {
    ticket_id: t.id,
    subtasks,
    progress: progressOf(subtasks),
    // True while the AI is asking "is this resolved?"; answer with POST /cases/:id/resolution.
    resolution_pending: t.stage !== 'closed' && (await resolutionPending(t.id)),
    messages: msgs.rows.map((m) => ({ id: m.id, role: m.role, bot: m.bot, body: m.body, language: m.language, attachments: m.attachments_json, created_at: m.created_at })),
    // True while the AI is waiting for the citizen to answer.
    awaiting_citizen: t.stage !== 'closed' && !!last && last.role !== 'citizen',
    closed: t.stage === 'closed',
  }
}

export async function postMessage(citizen: CitizenRow, ticketId: string, body: Record<string, unknown>) {
  const t = await loadOwnAiTicket(citizen, ticketId)
  if (t.stage === 'closed') throw new HttpError(409, 'Case is closed. Reopen it instead.', 'CASE_CLOSED')
  const { flow } = await getBharosaSettings(t.organization_id)
  const text = str(body.text, flow.maxMessageChars + 1)
  if (!text) throw new HttpError(400, 'text is required')
  if (text.length > flow.maxMessageChars) throw new HttpError(400, `Message is too long (max ${flow.maxMessageChars} characters)`, 'MESSAGE_TOO_LONG')
  const today = await dbQuery<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM case_ai_messages WHERE ticket_id = $1 AND created_at >= date_trunc('day', now())`,
    [t.id],
  )
  if (Number(today.rows[0].n) >= flow.maxMessagesPerTicketPerDay) {
    throw new HttpError(429, 'Too many messages on this case today. Please try again tomorrow.', 'MESSAGE_LIMIT')
  }
  const id = await postFlowMessage({ orgId: t.organization_id, ticketId: t.id, role: 'citizen', body: text, language: t.language })
  await enqueueJob({ type: 'ai_case_review', orgId: t.organization_id, payload: { ticket_id: t.id, message_id: id }, idempotencyKey: `ai_case_review:msg:${id}` })
  return { id }
}

export async function issueThreadEvidenceUploadUrl(citizen: CitizenRow, ticketId: string, body: Record<string, unknown>) {
  const t = await loadOwnAiTicket(citizen, ticketId)
  if (t.stage === 'closed') throw new HttpError(409, 'Case is closed', 'CASE_CLOSED')
  const count = await dbQuery<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ticket_attachments WHERE ticket_id = $1`, [t.id])
  if (Number(count.rows[0].n) >= 20) throw new HttpError(400, 'Maximum 20 files per complaint')
  const result = await createTicketAttachmentUploadUrl({
    org_id: t.organization_id, ticket_id: t.id,
    file_name: str(body.file_name, 200) ?? 'evidence', mime_type: str(body.mime_type, 100) ?? '', file_size_bytes: num(body.file_size_bytes) ?? 0,
  })
  if ('error' in result) throw new HttpError(400, result.error)
  return result
}

export async function completeThreadEvidence(citizen: CitizenRow, ticketId: string, body: Record<string, unknown>) {
  const t = await loadOwnAiTicket(citizen, ticketId)
  if (t.stage === 'closed') throw new HttpError(409, 'Case is closed', 'CASE_CLOSED')
  const storagePath = str(body.storage_path, 500)
  if (!storagePath || !isValidTicketAttachmentStoragePath(storagePath, t.organization_id, t.id)) throw new HttpError(400, 'Invalid storage_path')
  // Same caps as messages: a file costs a review, so it counts against the daily limit too.
  const { flow } = await getBharosaSettings(t.organization_id)
  const [files, msgs, dup] = await Promise.all([
    dbQuery<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ticket_attachments WHERE ticket_id = $1`, [t.id]),
    dbQuery<{ n: string }>(`SELECT COUNT(*)::text AS n FROM case_ai_messages WHERE ticket_id = $1 AND created_at >= date_trunc('day', now())`, [t.id]),
    dbQuery(`SELECT 1 FROM ticket_attachments WHERE ticket_id = $1 AND storage_path = $2`, [t.id, storagePath]),
  ])
  if (dup.rowCount) throw new HttpError(409, 'This file is already attached', 'DUPLICATE_FILE')
  if (Number(files.rows[0].n) >= 20) throw new HttpError(400, 'Maximum 20 files per complaint')
  if (Number(msgs.rows[0].n) >= flow.maxMessagesPerTicketPerDay) throw new HttpError(429, 'Too many messages on this case today. Please try again tomorrow.', 'MESSAGE_LIMIT')
  const head = await headTicketAttachmentObject(storagePath)
  if (!head) throw new HttpError(400, 'Upload not found in storage')
  const mime = resolveStoredMime(str(body.mime_type, 100), head.contentType)
  if (!mime) throw new HttpError(400, 'File type does not match the uploaded file', 'MIME_MISMATCH')
  const name = str(body.file_name, 200) ?? 'evidence'
  let size = head.sizeBytes
  try {
    size = (await stripStoredImageMetadata(storagePath, mime)) ?? size
  } catch (err) {
    if (err instanceof InvalidImageError) throw new HttpError(400, 'This image file is damaged or not a valid image', 'INVALID_IMAGE')
    throw err // storage trouble: a 5xx so the app retries
  }
  const res = await dbQuery<{ id: string }>(
    `INSERT INTO ticket_attachments (ticket_id, file_name, storage_path, mime_type, file_size_bytes, attachment_type, visibility, sha256, provenance)
     VALUES ($1,$2,$3,$4,$5,
       CASE WHEN $4 LIKE 'image/%' THEN 'image' WHEN $4 LIKE 'video/%' THEN 'video' WHEN $4 LIKE 'audio/%' THEN 'audio'
            WHEN $4 = 'application/pdf' THEN 'document' ELSE 'other' END,
       'citizen', $6, 'citizen_web_upload') RETURNING id`,
    [t.id, name, storagePath, mime, size ?? num(body.file_size_bytes), str(body.sha256, 64)],
  )
  const id = await postFlowMessage({
    orgId: t.organization_id, ticketId: t.id, role: 'citizen', body: name, language: t.language,
    attachments: [{ attachment_id: res.rows[0].id, file_name: name, mime_type: mime }],
  })
  await enqueueJob({ type: 'ai_case_review', orgId: t.organization_id, payload: { ticket_id: t.id, message_id: id }, idempotencyKey: `ai_case_review:msg:${id}` })
  return { id: res.rows[0].id }
}

const ASK = {
  en: 'All the steps are marked done. Is your problem resolved?',
  te: 'అన్ని దశలు పూర్తయినట్లు గుర్తించబడ్డాయి. మీ సమస్య పరిష్కారమైందా?',
} as const
const THANKS = { en: 'Glad it is resolved. Thank you for using Bharosa.', te: 'సమస్య పరిష్కారమైనందుకు సంతోషం. భరోసా ఉపయోగించినందుకు ధన్యవాదాలు.' } as const
const STILL_OPEN = { en: 'This is still not resolved.', te: 'ఇది ఇంకా పరిష్కారం కాలేదు.' } as const

/** The citizen ticks a subtask done, skipped or open again. When none are left open, the AI asks if the problem is resolved. */
export const setSubtaskStatus = (citizen: CitizenRow, ticketId: string, taskId: string, body: Record<string, unknown>) =>
  withActionLock(ticketId, () => setSubtaskStatusLocked(citizen, ticketId, taskId, body))

async function setSubtaskStatusLocked(citizen: CitizenRow, ticketId: string, taskId: string, body: Record<string, unknown>) {
  const t = await loadOwnAiTicket(citizen, ticketId)
  if (t.stage === 'closed') throw new HttpError(409, 'Case is closed', 'CASE_CLOSED')
  const wanted = { done: 'closed', skipped: 'cancelled', open: 'in_progress' }[String(body.status)]
  if (!wanted) throw new HttpError(400, 'status must be done | skipped | open')
  if (!uuid(taskId)) throw new HttpError(400, 'Invalid subtask id')
  const upd = await dbQuery(
    `UPDATE tasks SET status = $3, closed_at = CASE WHEN $3 = 'closed' THEN now() ELSE NULL END, updated_at = now()
     WHERE id = $1 AND created_by_agent = 'planner' AND id IN (SELECT task_id FROM task_tickets WHERE ticket_id = $2)`,
    [taskId, t.id, wanted],
  )
  if (!upd.rowCount) throw new HttpError(404, 'Subtask not found')
  const subtasks = await listSubtasks(t.id)
  // Do not ask while a person owns the case, or while a citizen message is still waiting for its reply.
  const last = await dbQuery<{ role: string }>(`SELECT role FROM case_ai_messages WHERE ticket_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [t.id])
  const waitingOnBot = last.rows[0]?.role === 'citizen'
  if (subtasks.length && subtasks.every((s) => s.status !== 'open') && !waitingOnBot && !(await supportOwnsCase(t.id)) && !(await resolutionPending(t.id))) {
    const lang = t.language === 'en' ? 'en' : 'te'
    await postFlowMessage({ orgId: t.organization_id, ticketId: t.id, role: 'bot', bot: 'tracker', body: ASK[lang], language: lang })
    await recordCaseEvent({ orgId: t.organization_id, ticketId: t.id, type: 'ai_resolution_asked', actorType: 'ai_agent', actorLabel: 'tracker', visibility: 'internal', reason: 'All subtasks finished', data: {} })
  }
  return { subtasks, progress: progressOf(subtasks) }
}

/** Answer to "is this resolved?". Yes closes the case; No gives the AI two more rounds, then a person. */
export const answerResolution = (citizen: CitizenRow, ticketId: string, body: Record<string, unknown>) =>
  withActionLock(ticketId, () => answerResolutionLocked(citizen, ticketId, body))

async function answerResolutionLocked(citizen: CitizenRow, ticketId: string, body: Record<string, unknown>) {
  const t = await loadOwnAiTicket(citizen, ticketId)
  if (t.stage === 'closed' || !(await resolutionPending(t.id))) throw new HttpError(409, 'There is no open question to answer', 'NO_RESOLUTION_PENDING')
  if (typeof body.resolved !== 'boolean') throw new HttpError(400, 'resolved must be true or false')
  const rating = body.rating === undefined ? null : Number(body.rating)
  if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) throw new HttpError(400, 'rating must be 1-5')
  const { flow } = await getBharosaSettings(t.organization_id)
  const comment = str(body.comment, flow.maxMessageChars)
  const lang = t.language === 'en' ? 'en' : 'te'
  const orgId = t.organization_id
  await recordCaseEvent({ orgId, ticketId: t.id, type: 'ai_resolution_answered', actorType: 'citizen', actorCitizenId: citizen.id, visibility: 'internal', reason: body.resolved ? 'Resolved' : 'Not resolved', data: { rating } })

  if (body.resolved) {
    await dbQuery(`UPDATE tickets SET citizen_feedback_json = $2 WHERE id = $1`, [t.id, JSON.stringify({ rating, resolved: true, comment, at: new Date().toISOString() })])
    await closeCase(t.id, 'resolved_by_organization', 'resolved_by_org', 'Citizen confirmed the problem is resolved')
    await dbQuery(`UPDATE escalations SET status = 'resolved', handled_at = now(), resolution_note = 'Citizen confirmed the problem is resolved' WHERE ticket_id = $1 AND dedupe_key LIKE 'aiflow:%' AND status IN ('open','acknowledged')`, [t.id])
    await postFlowMessage({ orgId, ticketId: t.id, role: 'bot', bot: 'tracker', body: THANKS[lang], language: lang })
    return { closed: true }
  }
  await recordCaseEvent({ orgId, ticketId: t.id, type: 'ai_resolution_declined', actorType: 'citizen', actorCitizenId: citizen.id, visibility: 'internal', reason: comment ?? 'Not resolved', data: {} })
  const declined = await dbQuery<{ n: string }>(`SELECT COUNT(*)::text AS n FROM case_events WHERE ticket_id = $1 AND event_type = 'ai_resolution_declined'
     AND created_at > COALESCE((SELECT max(created_at) FROM case_events WHERE ticket_id = $1 AND event_type IN ('case_reopened','ai_rounds_reset')), 'epoch')`, [t.id])
  if (Number(declined.rows[0].n) >= 2) {
    await handOverRoundsExhausted(orgId, t.id, lang)
    return { closed: false, handed_to_support: true }
  }
  const id = await postFlowMessage({ orgId, ticketId: t.id, role: 'citizen', body: comment ?? STILL_OPEN[lang], language: t.language })
  await enqueueJob({ type: 'ai_case_review', orgId, payload: { ticket_id: t.id, message_id: id }, idempotencyKey: `ai_case_review:msg:${id}` })
  return { closed: false, handed_to_support: false }
}
