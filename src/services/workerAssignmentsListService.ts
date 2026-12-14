import { dbQuery } from '@/lib/db.js'
import { PENDING_CLOSURE_SUB_STATUS } from '@/lib/ticketStatusCatalog.js'
import { TICKETS_V2_SLA_AT_RISK_HOURS } from '@/services/ticketQueries.js'
import {
  buildSlaFirstContactBlock,
  canWorkerRequestClosure,
  computeWorkerPrimaryAction,
  subStatusLabel,
  type WorkerPrimaryAction,
  type WorkerSlaFirstContact,
} from '@/lib/workerTicketCard.js'
import {
  categoryNameFromOfferCategory,
  loadAiSuggestedCategoryLabels,
  resolveOfferCategory,
  type WorkerOfferCategory,
} from '@/services/workerOfferFields.js'

export type WorkerAssignmentBucket = 'offered' | 'active' | 'closed' | 'raised'

export const WORKER_ASSIGNMENTS_DEFAULT_LIMIT = 20
export const WORKER_ASSIGNMENTS_MAX_LIMIT = 100

const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const
type Severity = (typeof SEVERITIES)[number]

export interface WorkerAssignmentsListOptions {
  limit: number
  offset: number
  keyword?: string
  severity?: Severity
  subStatus?: string
  slaBreached?: boolean
  slaFirstContactOverdue?: boolean
  slaResolutionOverdue?: boolean
  slaAtRisk?: boolean
  critical?: boolean
  sort: 'expires_at' | 'offered_at' | 'accepted_at' | 'updated_at' | 'closed_at' | 'created_at'
  order: 'asc' | 'desc'
}

export interface WorkerAssignmentsPagination {
  limit: number
  offset: number
  total: number
  hasNextPage: boolean
  hasPreviousPage: boolean
}

export interface WorkerTicketListItem {
  id: string
  ticket_number: string
  title: string | null
  original_issue_text: string | null
  location_text: string | null
  latitude?: number | null
  longitude?: number | null
  severity: string | null
  stage: string
  sub_status: string
  /** Human-readable sub-status for chips (active bucket). */
  sub_status_label?: string
  accepted_at: string | null
  first_contacted_at?: string | null
  updated_at?: string | null
  closed_at?: string | null
  outcome?: string | null
  /** True when worker requested closure; awaiting central support approval. */
  closure_pending?: boolean
  sla_first_contact_due_at: string | null
  sla_resolution_due_at: string | null
  citizen_phone: string | null
  /** Shown only when citizen identity is revealed (same gating as citizen_phone). */
  citizen_display_name: string | null
  critical_flag?: boolean
  category?: WorkerOfferCategory | null
  category_name?: string | null
  /** Active bucket: first-contact SLA block for card footer timer. */
  sla_first_contact?: WorkerSlaFirstContact | null
  /** Active bucket: suggested card primary button. */
  primary_action?: WorkerPrimaryAction
  /** Active bucket: true when POST /v2/tickets/request-closure is allowed. */
  can_request_closure?: boolean
  /** Raised bucket: CS triage still open (assignment may already exist in parallel). */
  needs_triage?: boolean
  created_at?: string | null
  /** Raised bucket: true when this worker owns an accepted / force-assigned assignment. */
  can_update_status?: boolean
}

export interface WorkerOfferedListItem {
  id: string
  offered_at: string
  expires_at: string
  ticket: WorkerTicketListItem | null
}

export type WorkerAssignmentsListItem = WorkerOfferedListItem | WorkerTicketListItem

export interface WorkerAssignmentsListResult {
  bucket: WorkerAssignmentBucket
  items: WorkerAssignmentsListItem[]
  pagination: WorkerAssignmentsPagination
  filters: Record<string, unknown>
}

export interface WorkerAssignmentsSummary {
  counts: { offered: number; active: number; closed: number; raised: number }
  telegramLinked: boolean
}

const WORKER_FILED_TICKET_EVENT = 'worker_filed_ticket'

function sanitizeKeyword(raw: string): string {
  return raw.replace(/[,()."'%_\\]/g, '').trim().slice(0, 100)
}

function parseBooleanQuery(value: unknown): boolean | undefined {
  if (value === 'true' || value === true || value === '1') return true
  if (value === 'false' || value === false || value === '0') return false
  return undefined
}

function parseBucket(raw: unknown): WorkerAssignmentBucket | null {
  const b = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (b === 'offered' || b === 'active' || b === 'closed' || b === 'raised') return b
  return null
}

function defaultSortForBucket(bucket: WorkerAssignmentBucket): WorkerAssignmentsListOptions['sort'] {
  if (bucket === 'offered') return 'expires_at'
  if (bucket === 'closed') return 'closed_at'
  if (bucket === 'raised') return 'created_at'
  return 'accepted_at'
}

function parseSort(
  raw: unknown,
  bucket: WorkerAssignmentBucket,
): WorkerAssignmentsListOptions['sort'] {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'expires' || s === 'expires_at') return 'expires_at'
  if (s === 'offered' || s === 'offered_at') return 'offered_at'
  if (s === 'accepted' || s === 'accepted_at') return 'accepted_at'
  if (s === 'updated' || s === 'updated_at') return 'updated_at'
  if (s === 'closed' || s === 'closed_at') return 'closed_at'
  if (s === 'created' || s === 'created_at') return 'created_at'
  return defaultSortForBucket(bucket)
}

export function parseWorkerAssignmentsListQuery(
  query: Record<string, unknown>,
  bucket: WorkerAssignmentBucket,
): WorkerAssignmentsListOptions {
  let limit =
    parseInt(String(query.limit ?? WORKER_ASSIGNMENTS_DEFAULT_LIMIT), 10) ||
    WORKER_ASSIGNMENTS_DEFAULT_LIMIT
  limit = Math.min(WORKER_ASSIGNMENTS_MAX_LIMIT, Math.max(1, limit))
  const offset = Math.max(0, parseInt(String(query.offset ?? '0'), 10) || 0)

  const keywordRaw =
    (typeof query.keyword === 'string' && query.keyword) ||
    (typeof query.search === 'string' && query.search) ||
    undefined
  const keyword = keywordRaw ? sanitizeKeyword(keywordRaw) : undefined

  const severityRaw = typeof query.severity === 'string' ? query.severity.trim() : ''
  const severity = SEVERITIES.includes(severityRaw as Severity)
    ? (severityRaw as Severity)
    : undefined

  const subStatus =
    typeof query.sub_status === 'string' && query.sub_status.trim()
      ? query.sub_status.trim()
      : undefined

  const orderExplicit =
    typeof query.order === 'string' && query.order.trim() ? query.order.trim() : undefined
  const defaultOrder: 'asc' | 'desc' =
    bucket === 'closed' || bucket === 'raised'
      ? 'desc'
      : bucket === 'offered'
        ? 'asc'
        : 'asc'
  const order =
    orderExplicit?.toLowerCase() === 'asc'
      ? 'asc'
      : orderExplicit?.toLowerCase() === 'desc'
        ? 'desc'
        : defaultOrder

  return {
    limit,
    offset,
    keyword: keyword || undefined,
    severity,
    subStatus,
    slaBreached: parseBooleanQuery(query.sla_breached),
    slaFirstContactOverdue: parseBooleanQuery(query.sla_first_contact_overdue),
    slaResolutionOverdue: parseBooleanQuery(query.sla_resolution_overdue),
    slaAtRisk: parseBooleanQuery(query.sla_at_risk),
    critical: parseBooleanQuery(query.critical),
    sort: parseSort(query.sort, bucket),
    order,
  }
}

export function parseWorkerAssignmentsBucketQuery(
  query: Record<string, unknown>,
): WorkerAssignmentBucket | null {
  return parseBucket(query.bucket)
}

function buildPagination(offset: number, limit: number, total: number): WorkerAssignmentsPagination {
  return {
    limit,
    offset,
    total,
    hasNextPage: offset + limit < total,
    hasPreviousPage: offset > 0,
  }
}

function filtersEcho(
  bucket: WorkerAssignmentBucket,
  opts: WorkerAssignmentsListOptions,
): Record<string, unknown> {
  return {
    bucket,
    limit: opts.limit,
    offset: opts.offset,
    sort: opts.sort,
    order: opts.order,
    ...(opts.keyword ? { keyword: opts.keyword } : {}),
    ...(opts.severity ? { severity: opts.severity } : {}),
    ...(opts.subStatus ? { sub_status: opts.subStatus } : {}),
    ...(opts.slaBreached !== undefined ? { sla_breached: opts.slaBreached } : {}),
    ...(opts.slaFirstContactOverdue !== undefined
      ? { sla_first_contact_overdue: opts.slaFirstContactOverdue }
      : {}),
    ...(opts.slaResolutionOverdue !== undefined
      ? { sla_resolution_overdue: opts.slaResolutionOverdue }
      : {}),
    ...(opts.slaAtRisk !== undefined ? { sla_at_risk: opts.slaAtRisk } : {}),
    ...(opts.critical !== undefined ? { critical: opts.critical } : {}),
  }
}

function slaAtRiskWindow(): { now: string; soon: string } {
  const now = new Date()
  const soon = new Date(now.getTime() + TICKETS_V2_SLA_AT_RISK_HOURS * 3600000)
  return { now: now.toISOString(), soon: soon.toISOString() }
}

function appendTicketFilters(
  where: string,
  params: unknown[],
  paramIndex: { i: number },
  opts: WorkerAssignmentsListOptions,
  alias = 't',
): string {
  let clause = where

  if (opts.severity) {
    clause += ` AND ${alias}.severity = $${paramIndex.i++}`
    params.push(opts.severity)
  }
  if (opts.subStatus) {
    clause += ` AND ${alias}.sub_status = $${paramIndex.i++}`
    params.push(opts.subStatus)
  }
  if (opts.critical === true) {
    clause += ` AND ${alias}.critical_flag = true`
  } else if (opts.critical === false) {
    clause += ` AND ${alias}.critical_flag = false`
  }
  if (opts.slaBreached === true) {
    clause += ` AND ${alias}.sla_breached_flag = true`
  } else if (opts.slaBreached === false) {
    clause += ` AND ${alias}.sla_breached_flag = false`
  }

  const nowIso = new Date().toISOString()

  if (opts.slaFirstContactOverdue === true) {
    clause += ` AND ${alias}.sla_first_contact_due_at IS NOT NULL
      AND ${alias}.sla_first_contact_due_at < $${paramIndex.i++}
      AND ${alias}.first_contacted_at IS NULL`
    params.push(nowIso)
  }

  if (opts.slaResolutionOverdue === true) {
    clause += ` AND ${alias}.sla_resolution_due_at IS NOT NULL
      AND ${alias}.sla_resolution_due_at < $${paramIndex.i++}
      AND ${alias}.closed_at IS NULL
      AND ${alias}.stage <> 'closed'`
    params.push(nowIso)
  }

  if (opts.slaAtRisk === true) {
    const { now, soon } = slaAtRiskWindow()
    clause += ` AND ${alias}.sla_breached_flag = false
      AND ${alias}.stage <> 'closed'
      AND (
        (
          ${alias}.sla_first_contact_due_at IS NOT NULL
          AND ${alias}.first_contacted_at IS NULL
          AND ${alias}.sla_first_contact_due_at >= $${paramIndex.i++}
          AND ${alias}.sla_first_contact_due_at <= $${paramIndex.i++}
        )
        OR (
          ${alias}.sla_resolution_due_at IS NOT NULL
          AND ${alias}.closed_at IS NULL
          AND ${alias}.sla_resolution_due_at >= $${paramIndex.i++}
          AND ${alias}.sla_resolution_due_at <= $${paramIndex.i++}
        )
      )`
    params.push(now, soon, now, soon)
  }

  if (opts.keyword) {
    const pattern = `%${opts.keyword}%`
    clause += ` AND (
      ${alias}.title ILIKE $${paramIndex.i}
      OR ${alias}.original_issue_text ILIKE $${paramIndex.i}
      OR ${alias}.ticket_number ILIKE $${paramIndex.i}
      OR ${alias}.location_text ILIKE $${paramIndex.i}
    )`
    params.push(pattern)
    paramIndex.i++
  }

  return clause
}

function orderSql(
  bucket: WorkerAssignmentBucket,
  sort: WorkerAssignmentsListOptions['sort'],
  order: 'asc' | 'desc',
  ticketAlias = 't',
  assignmentAlias = 'ta',
): string {
  const dir = order === 'asc' ? 'ASC' : 'DESC'
  if (bucket === 'offered' && sort === 'expires_at') {
    return `${assignmentAlias}.expires_at ${dir}`
  }
  if (bucket === 'offered' && sort === 'offered_at') {
    return `${assignmentAlias}.offered_at ${dir}`
  }
  if (sort === 'accepted_at') {
    return `${ticketAlias}.accepted_at ${dir} NULLS LAST, ${ticketAlias}.updated_at DESC`
  }
  if (sort === 'closed_at') {
    return `${ticketAlias}.closed_at ${dir} NULLS LAST, ${ticketAlias}.updated_at DESC`
  }
  if (sort === 'updated_at') {
    return `${ticketAlias}.updated_at ${dir}`
  }
  return `${ticketAlias}.created_at ${dir}`
}

async function loadCitizenPhones(
  rows: Array<{ citizen_id: string | null; citizen_identity_revealed_at: string | null }>,
): Promise<Record<string, string>> {
  const revealedIds = rows
    .filter((t) => t.citizen_id && t.citizen_identity_revealed_at)
    .map((t) => t.citizen_id as string)

  const phoneMap: Record<string, string> = {}
  if (revealedIds.length === 0) return phoneMap

  const phones = await dbQuery<{ citizen_id: string; phone: string }>(
    `SELECT citizen_id, phone FROM citizen_channel_identities
     WHERE citizen_id = ANY($1::uuid[]) AND phone IS NOT NULL`,
    [revealedIds],
  )
  for (const row of phones.rows) {
    if (!phoneMap[row.citizen_id]) phoneMap[row.citizen_id] = row.phone
  }
  return phoneMap
}

async function loadCitizenDisplayNames(
  rows: Array<{ citizen_id: string | null; citizen_identity_revealed_at: string | null }>,
): Promise<Record<string, string>> {
  const revealedIds = rows
    .filter((t) => t.citizen_id && t.citizen_identity_revealed_at)
    .map((t) => t.citizen_id as string)

  const nameMap: Record<string, string> = {}
  if (revealedIds.length === 0) return nameMap

  const names = await dbQuery<{ citizen_id: string; display_name: string | null }>(
    `SELECT id AS citizen_id, display_name
     FROM citizens
     WHERE id = ANY($1::uuid[])
       AND display_name IS NOT NULL`,
    [revealedIds],
  )
  for (const row of names.rows) {
    if (!nameMap[row.citizen_id] && row.display_name) nameMap[row.citizen_id] = row.display_name
  }
  return nameMap
}

async function loadRaisedCitizenPhones(citizenIds: string[]): Promise<Record<string, string>> {
  const uniqueIds = [...new Set(citizenIds.filter(Boolean))]
  const phoneMap: Record<string, string> = {}
  if (uniqueIds.length === 0) return phoneMap

  const phones = await dbQuery<{ citizen_id: string; phone: string }>(
    `SELECT citizen_id, phone FROM citizen_channel_identities
     WHERE citizen_id = ANY($1::uuid[]) AND phone IS NOT NULL`,
    [uniqueIds],
  )
  for (const row of phones.rows) {
    if (!phoneMap[row.citizen_id]) phoneMap[row.citizen_id] = row.phone
  }
  return phoneMap
}

async function loadRaisedCitizenDisplayNames(citizenIds: string[]): Promise<Record<string, string>> {
  const uniqueIds = [...new Set(citizenIds.filter(Boolean))]
  const nameMap: Record<string, string> = {}
  if (uniqueIds.length === 0) return nameMap

  const names = await dbQuery<{ citizen_id: string; display_name: string | null }>(
    `SELECT id AS citizen_id, display_name
     FROM citizens
     WHERE id = ANY($1::uuid[])
       AND display_name IS NOT NULL`,
    [uniqueIds],
  )
  for (const row of names.rows) {
    if (!nameMap[row.citizen_id] && row.display_name) nameMap[row.citizen_id] = row.display_name
  }
  return nameMap
}

function mapTicketRow(
  t: Record<string, unknown>,
  phoneMap: Record<string, string>,
  nameMap: Record<string, string>,
  includeClosedFields: boolean,
): WorkerTicketListItem {
  const citizenId = t.citizen_id as string | null
  const item: WorkerTicketListItem = {
    id: String(t.id),
    ticket_number: String(t.ticket_number),
    title: (t.title as string | null) ?? null,
    original_issue_text: (t.original_issue_text as string | null) ?? null,
    location_text: (t.location_text as string | null) ?? null,
    severity: (t.severity as string | null) ?? null,
    stage: String(t.stage),
    sub_status: String(t.sub_status),
    sub_status_label: subStatusLabel(String(t.sub_status)),
    accepted_at: (t.accepted_at as string | null) ?? null,
    first_contacted_at: (t.first_contacted_at as string | null) ?? undefined,
    updated_at: (t.updated_at as string | null) ?? undefined,
    sla_first_contact_due_at: (t.sla_first_contact_due_at as string | null) ?? null,
    sla_resolution_due_at: (t.sla_resolution_due_at as string | null) ?? null,
    citizen_phone: citizenId ? (phoneMap[citizenId] ?? null) : null,
    citizen_display_name: citizenId ? (nameMap[citizenId] ?? null) : null,
  }
  if (t.latitude !== undefined) {
    item.latitude = (t.latitude as number | null) ?? null
    item.longitude = (t.longitude as number | null) ?? null
  }
  if (includeClosedFields) {
    item.closed_at = (t.closed_at as string | null) ?? null
    item.outcome = (t.outcome as string | null) ?? null
    item.closure_pending = String(t.sub_status) === PENDING_CLOSURE_SUB_STATUS
  }
  return item
}

function mapRaisedTicketRow(
  row: Record<string, unknown>,
  phoneMap: Record<string, string>,
  nameMap: Record<string, string>,
  aiLabels: Map<string, string>,
  canUpdateStatus: boolean,
): WorkerTicketListItem {
  const catId = row.category_id as string | null | undefined
  const catName = row.category_name as string | null | undefined
  const ticketId = String(row.id)
  const category = resolveOfferCategory(ticketId, catId, catName, aiLabels)
  const citizenId = row.citizen_id as string | null
  const base = mapTicketRow(row, phoneMap, nameMap, true)
  return {
    ...base,
    citizen_phone: citizenId ? (phoneMap[citizenId] ?? null) : null,
    citizen_display_name: citizenId ? (nameMap[citizenId] ?? null) : null,
    critical_flag: row.critical_flag === true,
    category,
    category_name: categoryNameFromOfferCategory(category),
    needs_triage: row.needs_triage === true,
    created_at: (row.created_at as string | null) ?? null,
    can_update_status: canUpdateStatus,
  }
}

function enrichActiveWorkerCard(item: WorkerTicketListItem): WorkerTicketListItem {
  const first_contacted_at = item.first_contacted_at ?? null
  return {
    ...item,
    sla_first_contact: buildSlaFirstContactBlock({
      due_at: item.sla_first_contact_due_at,
      first_contacted_at,
    }),
    can_request_closure: canWorkerRequestClosure({
      stage: item.stage,
      sub_status: item.sub_status,
      first_contacted_at,
    }),
    primary_action: computeWorkerPrimaryAction({
      sub_status: item.sub_status,
      stage: item.stage,
      first_contacted_at,
      sla_first_contact_due_at: item.sla_first_contact_due_at,
    }),
  }
}

function mapActiveTicketRow(
  row: Record<string, unknown>,
  phoneMap: Record<string, string>,
  nameMap: Record<string, string>,
  aiLabels: Map<string, string>,
): WorkerTicketListItem {
  const catId = row.category_id as string | null | undefined
  const catName = row.category_name as string | null | undefined
  const ticketId = String(row.id)
  const category = resolveOfferCategory(ticketId, catId, catName, aiLabels)
  const base = mapTicketRow(row, phoneMap, nameMap, false)
  return enrichActiveWorkerCard({
    ...base,
    critical_flag: row.critical_flag === true,
    category,
    category_name: categoryNameFromOfferCategory(category),
  })
}

function mapOfferedTicketRow(
  row: Record<string, unknown>,
  phoneMap: Record<string, string>,
  nameMap: Record<string, string>,
  aiLabels: Map<string, string>,
): WorkerTicketListItem {
  const ticketId = String(row.ticket_id ?? row.id)
  const catId = row.category_id as string | null | undefined
  const catName = row.category_name as string | null | undefined
  const category = resolveOfferCategory(ticketId, catId, catName, aiLabels)
  const base = mapTicketRow(
    {
      id: ticketId,
      ticket_number: row.ticket_number,
      title: row.title,
      original_issue_text: row.original_issue_text,
      location_text: row.location_text,
      latitude: row.latitude,
      longitude: row.longitude,
      severity: row.severity,
      stage: row.stage,
      sub_status: row.sub_status,
      accepted_at: row.accepted_at,
      sla_first_contact_due_at: row.sla_first_contact_due_at,
      sla_resolution_due_at: row.sla_resolution_due_at,
      citizen_id: row.citizen_id,
      citizen_identity_revealed_at: row.citizen_identity_revealed_at,
    },
    phoneMap,
    nameMap,
    false,
  )
  return {
    ...base,
    critical_flag: row.critical_flag === true,
    category,
    category_name: categoryNameFromOfferCategory(category),
  }
}

async function listOfferedPg(
  workerId: string,
  opts: WorkerAssignmentsListOptions,
): Promise<WorkerAssignmentsListResult> {
  const nowISO = new Date().toISOString()
  const params: unknown[] = [workerId, nowISO]
  const paramIndex = { i: 3 }
  let where = `ta.worker_user_id = $1
    AND ta.is_current = true
    AND ta.status = 'offered'
    AND ta.expires_at > $2`
  where = appendTicketFilters(where, params, paramIndex, opts, 't')

  const countRes = await dbQuery<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM ticket_assignments ta
     INNER JOIN tickets t ON t.id = ta.ticket_id
     WHERE ${where}`,
    params,
  )
  const total = Number(countRes.rows[0]?.c ?? 0)

  const listParams = [...params, opts.limit, opts.offset]
  const limitParam = paramIndex.i++
  const offsetParam = paramIndex.i++
  const order = orderSql('offered', opts.sort, opts.order)

  const res = await dbQuery<Record<string, unknown>>(
    `SELECT ta.id, ta.offered_at, ta.expires_at,
            t.id AS ticket_id, t.ticket_number, t.title, t.original_issue_text,
            t.location_text, t.latitude, t.longitude, t.severity, t.stage, t.sub_status,
            t.accepted_at, t.sla_first_contact_due_at, t.sla_resolution_due_at,
            t.citizen_id, t.citizen_identity_revealed_at, t.critical_flag,
            ic.id AS category_id, ic.name AS category_name
     FROM ticket_assignments ta
     INNER JOIN tickets t ON t.id = ta.ticket_id
     LEFT JOIN issue_categories ic ON ic.id = t.category_id
     WHERE ${where}
     ORDER BY ${order}
     LIMIT $${limitParam} OFFSET $${offsetParam}`,
    listParams,
  )

  const phoneMap = await loadCitizenPhones(
    res.rows as Array<{ citizen_id: string | null; citizen_identity_revealed_at: string | null }>,
  )
  const nameMap = await loadCitizenDisplayNames(
    res.rows as Array<{ citizen_id: string | null; citizen_identity_revealed_at: string | null }>,
  )
  const ticketIds = res.rows.map((r) => String(r.ticket_id))
  const aiLabels = await loadAiSuggestedCategoryLabels(ticketIds)
  const items: WorkerOfferedListItem[] = res.rows.map((row) => ({
    id: String(row.id),
    offered_at: String(row.offered_at),
    expires_at: String(row.expires_at),
    ticket: mapOfferedTicketRow(row, phoneMap, nameMap, aiLabels),
  }))

  return {
    bucket: 'offered',
    items,
    pagination: buildPagination(opts.offset, opts.limit, total),
    filters: filtersEcho('offered', opts),
  }
}

async function listOwnedTicketsPg(
  workerId: string,
  bucket: 'active' | 'closed',
  opts: WorkerAssignmentsListOptions,
): Promise<WorkerAssignmentsListResult> {
  const params: unknown[] = [workerId]
  const paramIndex = { i: 2 }

  let where =
    bucket === 'active'
      ? `t.owner_user_id = $1
         AND t.stage IN ('in_progress', 'on_hold')
         AND t.sub_status <> 'assigned_awaiting_acceptance'
         AND t.sub_status <> '${PENDING_CLOSURE_SUB_STATUS}'`
      : `t.owner_user_id = $1
         AND (t.stage = 'closed' OR t.sub_status = '${PENDING_CLOSURE_SUB_STATUS}')`

  where = appendTicketFilters(where, params, paramIndex, opts)

  const countRes = await dbQuery<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM tickets t WHERE ${where}`,
    params,
  )
  const total = Number(countRes.rows[0]?.c ?? 0)

  const listParams = [...params, opts.limit, opts.offset]
  const limitParam = paramIndex.i++
  const offsetParam = paramIndex.i++
  const order = orderSql(bucket, opts.sort, opts.order)

  const res = await dbQuery<Record<string, unknown>>(
    `SELECT t.id, t.ticket_number, t.title, t.original_issue_text, t.location_text,
            t.latitude, t.longitude, t.severity, t.stage, t.sub_status,
            t.accepted_at, t.first_contacted_at, t.updated_at, t.closed_at, t.outcome,
            t.sla_first_contact_due_at, t.sla_resolution_due_at,
            t.citizen_id, t.citizen_identity_revealed_at, t.critical_flag,
            ic.id AS category_id, ic.name AS category_name
     FROM tickets t
     LEFT JOIN issue_categories ic ON ic.id = t.category_id
     WHERE ${where}
     ORDER BY ${order}
     LIMIT $${limitParam} OFFSET $${offsetParam}`,
    listParams,
  )

  const phoneMap = await loadCitizenPhones(
    res.rows as Array<{ citizen_id: string | null; citizen_identity_revealed_at: string | null }>,
  )
  const nameMap = await loadCitizenDisplayNames(
    res.rows as Array<{ citizen_id: string | null; citizen_identity_revealed_at: string | null }>,
  )
  const ticketIds = res.rows.map((r) => String(r.id))
  const aiLabels = await loadAiSuggestedCategoryLabels(ticketIds)
  const items =
    bucket === 'active'
      ? res.rows.map((row) => mapActiveTicketRow(row, phoneMap, nameMap, aiLabels))
      : res.rows.map((row) => mapTicketRow(row, phoneMap, nameMap, true))

  return {
    bucket,
    items,
    pagination: buildPagination(opts.offset, opts.limit, total),
    filters: filtersEcho(bucket, opts),
  }
}

function raisedTicketsJoinSql(workerIdParam = '$1'): string {
  return `INNER JOIN audit_logs al ON al.entity_id = t.id
    AND al.entity_type = 'ticket'
    AND al.event_type = '${WORKER_FILED_TICKET_EVENT}'
    AND al.actor_user_id = ${workerIdParam}`
}

async function loadTicketsWithActiveWorkerAssignment(
  workerId: string,
  ticketIds: string[],
): Promise<Set<string>> {
  if (ticketIds.length === 0) return new Set()

  const res = await dbQuery<{ ticket_id: string }>(
    `SELECT ticket_id FROM ticket_assignments
     WHERE worker_user_id = $1
       AND is_current = true
       AND status IN ('accepted', 'force_assigned')
       AND ticket_id = ANY($2::uuid[])`,
    [workerId, ticketIds],
  )
  return new Set(res.rows.map((r) => r.ticket_id))
}

function canUpdateRaisedTicket(
  workerId: string,
  row: Record<string, unknown>,
  activelyAssigned: Set<string>,
): boolean {
  const ticketId = String(row.id)
  return row.owner_user_id === workerId && activelyAssigned.has(ticketId)
}

async function listRaisedPg(
  workerId: string,
  opts: WorkerAssignmentsListOptions,
): Promise<WorkerAssignmentsListResult> {
  const params: unknown[] = [workerId]
  const paramIndex = { i: 2 }
  let where = `1=1`
  where = appendTicketFilters(where, params, paramIndex, opts)

  const countRes = await dbQuery<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM tickets t
     ${raisedTicketsJoinSql('$1')}
     WHERE ${where}`,
    params,
  )
  const total = Number(countRes.rows[0]?.c ?? 0)

  const listParams = [...params, opts.limit, opts.offset]
  const limitParam = paramIndex.i++
  const offsetParam = paramIndex.i++
  const order = orderSql('raised', opts.sort, opts.order)

  const res = await dbQuery<Record<string, unknown>>(
    `SELECT t.id, t.ticket_number, t.title, t.original_issue_text, t.location_text,
            t.latitude, t.longitude, t.severity, t.stage, t.sub_status,
            t.accepted_at, t.first_contacted_at, t.updated_at, t.closed_at, t.outcome,
            t.sla_first_contact_due_at, t.sla_resolution_due_at,
            t.citizen_id, t.citizen_identity_revealed_at, t.critical_flag,
            t.needs_triage, t.created_at, t.owner_user_id,
            ic.id AS category_id, ic.name AS category_name
     FROM tickets t
     ${raisedTicketsJoinSql('$1')}
     LEFT JOIN issue_categories ic ON ic.id = t.category_id
     WHERE ${where}
     ORDER BY ${order}
     LIMIT $${limitParam} OFFSET $${offsetParam}`,
    listParams,
  )

  const citizenIds = res.rows
    .map((r) => r.citizen_id as string | null)
    .filter((id): id is string => !!id)
  const phoneMap = await loadRaisedCitizenPhones(citizenIds)
  const nameMap = await loadRaisedCitizenDisplayNames(citizenIds)
  const ticketIds = res.rows.map((r) => String(r.id))
  const aiLabels = await loadAiSuggestedCategoryLabels(ticketIds)
  const activelyAssigned = await loadTicketsWithActiveWorkerAssignment(workerId, ticketIds)
  const items = res.rows.map((row) =>
    mapRaisedTicketRow(
      row,
      phoneMap,
      nameMap,
      aiLabels,
      canUpdateRaisedTicket(workerId, row, activelyAssigned),
    ),
  )

  return {
    bucket: 'raised',
    items,
    pagination: buildPagination(opts.offset, opts.limit, total),
    filters: filtersEcho('raised', opts),
  }
}

export async function listWorkerAssignmentsV2(
  workerId: string,
  bucket: WorkerAssignmentBucket,
  opts: WorkerAssignmentsListOptions,
): Promise<WorkerAssignmentsListResult> {
  if (bucket === 'offered') return listOfferedPg(workerId, opts)
  if (bucket === 'raised') return listRaisedPg(workerId, opts)
  return listOwnedTicketsPg(workerId, bucket, opts)
}

async function countOfferedPg(workerId: string): Promise<number> {
  const nowISO = new Date().toISOString()
  const res = await dbQuery<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM ticket_assignments ta
     WHERE ta.worker_user_id = $1 AND ta.is_current = true
       AND ta.status = 'offered' AND ta.expires_at > $2`,
    [workerId, nowISO],
  )
  return Number(res.rows[0]?.c ?? 0)
}

async function countActivePg(workerId: string): Promise<number> {
  const res = await dbQuery<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM tickets t
     WHERE t.owner_user_id = $1
       AND t.stage IN ('in_progress', 'on_hold')
       AND t.sub_status <> 'assigned_awaiting_acceptance'
       AND t.sub_status <> $2`,
    [workerId, PENDING_CLOSURE_SUB_STATUS],
  )
  return Number(res.rows[0]?.c ?? 0)
}

async function countClosedPg(workerId: string): Promise<number> {
  const res = await dbQuery<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM tickets t
     WHERE t.owner_user_id = $1
       AND (t.stage = 'closed' OR t.sub_status = $2)`,
    [workerId, PENDING_CLOSURE_SUB_STATUS],
  )
  return Number(res.rows[0]?.c ?? 0)
}

async function countRaisedPg(workerId: string): Promise<number> {
  const res = await dbQuery<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM tickets t
     ${raisedTicketsJoinSql('$1')}`,
    [workerId],
  )
  return Number(res.rows[0]?.c ?? 0)
}

export async function getWorkerAssignmentsSummary(workerId: string): Promise<WorkerAssignmentsSummary> {
  const [offered, active, closed, raised] = await Promise.all([
    countOfferedPg(workerId),
    countActivePg(workerId),
    countClosedPg(workerId),
    countRaisedPg(workerId),
  ])
  const userRes = await dbQuery<{ metadata_json: Record<string, unknown> | null }>(
    `SELECT metadata_json FROM users WHERE id = $1`,
    [workerId],
  )
  const meta = userRes.rows[0]?.metadata_json
  return {
    counts: { offered, active, closed, raised },
    telegramLinked: typeof meta?.telegram_chat_id === 'number',
  }
}
