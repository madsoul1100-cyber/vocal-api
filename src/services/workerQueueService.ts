import { dbQuery } from '@/lib/db.js'
import {
  categoryNameFromOfferCategory,
  loadAiSuggestedCategoryLabels,
  resolveOfferCategory,
  type WorkerOfferCategory,
} from '@/services/workerOfferFields.js'

export interface WorkerOfferTicket {
  id: string
  ticket_number: string
  title: string | null
  original_issue_text: string | null
  location_text: string | null
  latitude: number | null
  longitude: number | null
  severity: string | null
  stage: string
  sub_status: string
  critical_flag: boolean
  category: WorkerOfferCategory | null
  category_name: string | null
}

export interface WorkerCurrentOffer {
  assignment_id: string
  offered_at: string
  expires_at: string
  ticket: WorkerOfferTicket | null
}

export interface WorkerAssignmentsPayload {
  offered: {
    id: string
    offered_at: string
    expires_at: string
    ticket: WorkerOfferTicket | null
  } | null
  activeTickets: Array<{
    id: string
    ticket_number: string
    title: string | null
    original_issue_text: string | null
    location_text: string | null
    severity: string | null
    stage: string
    sub_status: string
    accepted_at: string | null
    sla_first_contact_due_at: string | null
    sla_resolution_due_at: string | null
    citizen_phone: string | null
  }>
  telegramLinked: boolean
}

function buildOfferTicket(
  row: {
    ticket_id: string
    ticket_number: string
    title: string | null
    original_issue_text: string | null
    location_text: string | null
    latitude?: number | null
    longitude?: number | null
    severity: string | null
    stage: string
    sub_status: string
    critical_flag: boolean
    category_id?: string | null
    category_name?: string | null
  },
  aiLabels: Map<string, string>,
): WorkerOfferTicket {
  const category = resolveOfferCategory(
    row.ticket_id,
    row.category_id,
    row.category_name,
    aiLabels,
  )
  return {
    id: row.ticket_id,
    ticket_number: row.ticket_number,
    title: row.title,
    original_issue_text: row.original_issue_text,
    location_text: row.location_text,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    severity: row.severity,
    stage: row.stage,
    sub_status: row.sub_status,
    critical_flag: row.critical_flag,
    category,
    category_name: categoryNameFromOfferCategory(category),
  }
}

type OfferAssignmentRow = {
  id: string
  offered_at: string
  expires_at: string
  ticket_id: string
  ticket_number: string
  title: string | null
  original_issue_text: string | null
  location_text: string | null
  latitude: number | null
  longitude: number | null
  severity: string | null
  stage: string
  sub_status: string
  critical_flag: boolean
  category_id: string | null
  category_name: string | null
}

const OFFER_TICKET_SELECT_PG = `
  ta.id, ta.offered_at, ta.expires_at,
  t.id AS ticket_id, t.ticket_number, t.title, t.original_issue_text,
  t.location_text, t.latitude, t.longitude, t.severity, t.stage, t.sub_status,
  t.critical_flag,
  ic.id AS category_id,
  ic.name AS category_name
`

const OFFER_TICKET_FROM_PG = `
  FROM ticket_assignments ta
  INNER JOIN tickets t ON t.id = ta.ticket_id
  LEFT JOIN issue_categories ic ON ic.id = t.category_id
`

async function fetchCurrentOfferRowPg(
  workerId: string,
  nowISO: string,
): Promise<OfferAssignmentRow | null> {
  const res = await dbQuery<OfferAssignmentRow>(
    `SELECT ${OFFER_TICKET_SELECT_PG}
     ${OFFER_TICKET_FROM_PG}
     WHERE ta.worker_user_id = $1
       AND ta.is_current = true
       AND ta.status = 'offered'
       AND ta.expires_at > $2
     LIMIT 1`,
    [workerId, nowISO],
  )
  return res.rows[0] ?? null
}

async function rowToCurrentOffer(row: OfferAssignmentRow): Promise<WorkerCurrentOffer> {
  const aiLabels = await loadAiSuggestedCategoryLabels([row.ticket_id])
  return {
    assignment_id: row.id,
    offered_at: row.offered_at,
    expires_at: row.expires_at,
    ticket: buildOfferTicket(row, aiLabels),
  }
}

export async function getWorkerAssignments(workerId: string): Promise<WorkerAssignmentsPayload> {
  return getWorkerAssignmentsPg(workerId)
}

async function getWorkerAssignmentsPg(workerId: string): Promise<WorkerAssignmentsPayload> {
  const nowISO = new Date().toISOString()
  const offeredRow = await fetchCurrentOfferRowPg(workerId, nowISO)

  let offered: WorkerAssignmentsPayload['offered'] = null
  if (offeredRow) {
    const o = await rowToCurrentOffer(offeredRow)
    offered = {
      id: o.assignment_id,
      offered_at: o.offered_at,
      expires_at: o.expires_at,
      ticket: o.ticket,
    }
  }

  const activeRes = await dbQuery<{
    id: string
    ticket_number: string
    title: string | null
    original_issue_text: string | null
    location_text: string | null
    severity: string | null
    stage: string
    sub_status: string
    accepted_at: string | null
    sla_first_contact_due_at: string | null
    sla_resolution_due_at: string | null
    citizen_id: string | null
    citizen_identity_revealed_at: string | null
  }>(
    `SELECT id, ticket_number, title, original_issue_text, location_text, severity,
            stage, sub_status, accepted_at, sla_first_contact_due_at, sla_resolution_due_at,
            citizen_id, citizen_identity_revealed_at
     FROM tickets
     WHERE owner_user_id = $1
       AND stage = 'in_progress'
       AND sub_status <> 'assigned_awaiting_acceptance'
     ORDER BY accepted_at ASC NULLS LAST`,
    [workerId],
  )

  const revealedIds = activeRes.rows
    .filter((t) => t.citizen_id && t.citizen_identity_revealed_at)
    .map((t) => t.citizen_id as string)

  const phoneMap: Record<string, string> = {}
  if (revealedIds.length > 0) {
    const phones = await dbQuery<{ citizen_id: string; phone: string }>(
      `SELECT citizen_id, phone FROM citizen_channel_identities
       WHERE citizen_id = ANY($1::uuid[]) AND phone IS NOT NULL`,
      [revealedIds],
    )
    for (const row of phones.rows) {
      if (!phoneMap[row.citizen_id]) phoneMap[row.citizen_id] = row.phone
    }
  }

  const userRes = await dbQuery<{ metadata_json: Record<string, unknown> | null }>(
    `SELECT metadata_json FROM users WHERE id = $1`,
    [workerId],
  )
  const meta = userRes.rows[0]?.metadata_json

  return {
    offered,
    activeTickets: activeRes.rows.map((t) => ({
      id: t.id,
      ticket_number: t.ticket_number,
      title: t.title,
      original_issue_text: t.original_issue_text,
      location_text: t.location_text,
      severity: t.severity,
      stage: t.stage,
      sub_status: t.sub_status,
      accepted_at: t.accepted_at,
      sla_first_contact_due_at: t.sla_first_contact_due_at,
      sla_resolution_due_at: t.sla_resolution_due_at,
      citizen_phone: t.citizen_id ? (phoneMap[t.citizen_id] ?? null) : null,
    })),
    telegramLinked: typeof meta?.telegram_chat_id === 'number',
  }
}

export async function getCurrentWorkerOffer(workerId: string): Promise<WorkerCurrentOffer | null> {
  const nowISO = new Date().toISOString()

  const row = await fetchCurrentOfferRowPg(workerId, nowISO)
  if (!row) return null
  return rowToCurrentOffer(row)
}
