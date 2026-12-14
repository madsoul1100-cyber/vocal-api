/**
 * Ground worker leaderboard for the web leadership dashboard.
 *
 * - **assigned**: distinct tickets created in range + territory where the worker was
 *   accepted/force-assigned and COALESCE(responded_at, offered_at) falls in [from, to].
 * - **resolved**: tickets created in range + territory, closed in [from, to], owner at close.
 * - **pending**: open tickets currently owned by worker (snapshot), territory scoped only.
 */

import { dbQuery } from '@/lib/db.js'
import {
  buildDashboardWebMeta,
  buildDashboardWebTerritorySqlClause,
  type ResolvedDashboardWebFilters,
} from '@/services/dashboardWebFiltersService.js'
import { isDefaultStaffProfilePath } from '@/constants/staffProfileDefaults.js'
import {
  ensureDefaultStaffProfileAsset,
  enrichStaffMediaUrls,
} from '@/services/staffStorageService.js'

export type WorkerLeaderboardMetric = 'overall' | 'assigned' | 'resolved' | 'pending'

export interface WorkerLeaderboardEntry {
  worker_id: string
  name: string
  /** Presigned HTTPS URL for profile photo (includes system default placeholder). */
  avatar_url: string | null
  assigned: number
  resolved: number
  pending: number
}

export interface WorkerLeaderboardResponse {
  chart_type: 'leaderboard'
  metric: WorkerLeaderboardMetric
  title: string
  entries: WorkerLeaderboardEntry[]
  meta: ReturnType<typeof buildDashboardWebMeta>
}

export function parseWorkerLeaderboardMetric(raw: unknown): WorkerLeaderboardMetric {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'assigned' || s === 'resolved' || s === 'pending') return s
  return 'overall'
}

function sortOrderSql(metric: WorkerLeaderboardMetric): string {
  switch (metric) {
    case 'assigned':
      return 'assigned DESC, resolved DESC, pending ASC, u.full_name ASC'
    case 'resolved':
      return 'resolved DESC, assigned DESC, pending ASC, u.full_name ASC'
    case 'pending':
      return 'pending DESC, resolved DESC, assigned DESC, u.full_name ASC'
    default:
      return 'resolved DESC, assigned DESC, pending ASC, u.full_name ASC'
  }
}

async function loadLeaderboardPg(
  orgId: string,
  resolved: ResolvedDashboardWebFilters,
  metric: WorkerLeaderboardMetric,
): Promise<WorkerLeaderboardEntry[]> {
  const { dateRange } = resolved
  const fromIso = dateRange.createdFrom.toISOString()
  const toIso = dateRange.createdTo.toISOString()

  const territory = buildDashboardWebTerritorySqlClause(resolved, 't', 4)
  if (territory.clause === 'FALSE') {
    return []
  }

  const params: unknown[] = [orgId, fromIso, toIso, ...territory.params, resolved.segmentLimit]
  const limitParam = `$${params.length}`

  const res = await dbQuery<{
    worker_id: string
    full_name: string
    image_url: string | null
    assigned: string
    resolved: string
    pending: string
  }>(
    `WITH scoped_tickets AS (
       SELECT t.id, t.owner_user_id, t.stage, t.closed_at
       FROM tickets t
       WHERE t.organization_id = $1
         AND t.created_at >= $2
         AND t.created_at <= $3
         AND ${territory.clause}
     ),
     assigned_counts AS (
       SELECT ta.worker_user_id, COUNT(DISTINCT ta.ticket_id)::int AS assigned
       FROM ticket_assignments ta
       INNER JOIN scoped_tickets st ON st.id = ta.ticket_id
       WHERE ta.status IN ('accepted', 'force_assigned')
         AND COALESCE(ta.responded_at, ta.offered_at) >= $2
         AND COALESCE(ta.responded_at, ta.offered_at) <= $3
       GROUP BY ta.worker_user_id
     ),
     resolved_counts AS (
       SELECT st.owner_user_id AS worker_user_id, COUNT(*)::int AS resolved
       FROM scoped_tickets st
       WHERE st.stage = 'closed'
         AND st.owner_user_id IS NOT NULL
         AND st.closed_at IS NOT NULL
         AND st.closed_at >= $2
         AND st.closed_at <= $3
       GROUP BY st.owner_user_id
     ),
     pending_counts AS (
       SELECT t.owner_user_id AS worker_user_id, COUNT(*)::int AS pending
       FROM tickets t
       WHERE t.organization_id = $1
         AND t.stage <> 'closed'
         AND t.owner_user_id IS NOT NULL
         AND ${territory.clause}
       GROUP BY t.owner_user_id
     )
     SELECT
       u.id AS worker_id,
       u.full_name,
       u.image_url,
       COALESCE(a.assigned, 0)::text AS assigned,
       COALESCE(r.resolved, 0)::text AS resolved,
       COALESCE(p.pending, 0)::text AS pending
     FROM users u
     INNER JOIN roles ro ON ro.id = u.role_id AND ro.name = 'ground_worker'
     LEFT JOIN assigned_counts a ON a.worker_user_id = u.id
     LEFT JOIN resolved_counts r ON r.worker_user_id = u.id
     LEFT JOIN pending_counts p ON p.worker_user_id = u.id
     WHERE u.organization_id = $1
       AND u.active = true
       AND (
         COALESCE(a.assigned, 0) > 0
         OR COALESCE(r.resolved, 0) > 0
         OR COALESCE(p.pending, 0) > 0
       )
     ORDER BY ${sortOrderSql(metric)}
     LIMIT ${limitParam}`,
    params,
  )

  return res.rows.map((row) => ({
    worker_id: row.worker_id,
    name: row.full_name,
    avatar_url: row.image_url,
    assigned: Number(row.assigned),
    resolved: Number(row.resolved),
    pending: Number(row.pending),
  }))
}

function ticketMatchesTerritory(
  territoryId: string | null,
  resolved: ResolvedDashboardWebFilters,
): boolean {
  const { territoryIds, includeNullTerritory } = resolved
  if (territoryIds.length === 0 && !includeNullTerritory) return false
  if (territoryId == null) return includeNullTerritory
  return territoryIds.includes(territoryId)
}

async function enrichLeaderboardAvatars(
  entries: WorkerLeaderboardEntry[],
): Promise<WorkerLeaderboardEntry[]> {
  if (entries.length === 0) return []

  const needsDefaultAsset = entries.some(
    (entry) => !entry.avatar_url || isDefaultStaffProfilePath(entry.avatar_url),
  )
  if (needsDefaultAsset) {
    await ensureDefaultStaffProfileAsset()
  }

  return Promise.all(
    entries.map(async (entry) => {
      const { profile_image_url } = await enrichStaffMediaUrls({
        image_url: entry.avatar_url,
        kyc_documents: [],
      })
      return { ...entry, avatar_url: profile_image_url }
    }),
  )
}

export async function getWorkerLeaderboard(
  orgId: string,
  resolved: ResolvedDashboardWebFilters,
  metric: WorkerLeaderboardMetric,
): Promise<WorkerLeaderboardResponse> {
  const rawEntries = await loadLeaderboardPg(orgId, resolved, metric)

  const entries = await enrichLeaderboardAvatars(rawEntries)

  return {
    chart_type: 'leaderboard',
    metric,
    title: 'Ground worker leaderboard',
    entries,
    meta: buildDashboardWebMeta(orgId, resolved, { metric }),
  }
}
