/** Human vs AI flow side by side, for the same date range and territory (ignores ?flow). */
import { dbQuery } from '@/lib/db.js'
import {
  buildDashboardWebMeta,
  buildDashboardWebTerritorySqlClause,
  type ResolvedDashboardWebFilters,
} from '@/services/dashboardWebFiltersService.js'

export interface FlowStats {
  created: number
  open: number
  closed: number
  resolved_by_org: number
  avg_hours_to_close: number | null
  reopened: number
  /** AI flow only: cases handed to customer support. */
  handed_to_support: number
}

const empty = (): FlowStats => ({ created: 0, open: 0, closed: 0, resolved_by_org: 0, avg_hours_to_close: null, reopened: 0, handed_to_support: 0 })

export async function getDashboardWebFlowComparison(orgId: string, resolved: ResolvedDashboardWebFilters) {
  const flows: Record<'human' | 'ai', FlowStats> = { human: empty(), ai: empty() }
  const territory = buildDashboardWebTerritorySqlClause({ ...resolved, flow: null }, 't', 4)
  if (territory.clause !== 'FALSE') {
    const res = await dbQuery<Record<string, string | null>>(
      `SELECT t.flow,
              COUNT(*)::text AS created,
              COUNT(*) FILTER (WHERE t.stage IN ('to_do','in_progress','on_hold'))::text AS open,
              COUNT(*) FILTER (WHERE t.stage = 'closed')::text AS closed,
              COUNT(*) FILTER (WHERE t.outcome = 'resolved_by_org')::text AS resolved_by_org,
              AVG(EXTRACT(EPOCH FROM (t.closed_at - t.created_at)) / 3600) FILTER (WHERE t.stage = 'closed' AND t.closed_at IS NOT NULL)::text AS avg_hours,
              COUNT(*) FILTER (WHERE t.reopened_count > 0)::text AS reopened,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM escalations e WHERE e.ticket_id = t.id AND e.dedupe_key LIKE 'aiflow:%' AND e.dedupe_key NOT LIKE 'aiflow:bounce:%' AND e.dedupe_key NOT LIKE 'aiflow:no_reply%'))::text AS handed
       FROM tickets t
       WHERE t.organization_id = $1 AND t.created_at >= $2 AND t.created_at <= $3 AND ${territory.clause}
       GROUP BY t.flow`,
      [orgId, resolved.dateRange.createdFrom.toISOString(), resolved.dateRange.createdTo.toISOString(), ...territory.params],
    )
    for (const r of res.rows) {
      if (r.flow !== 'ai' && r.flow !== 'human') continue
      const avg = r.avg_hours == null ? null : Math.round(Number(r.avg_hours) * 10) / 10
      flows[r.flow] = {
        created: Number(r.created), open: Number(r.open), closed: Number(r.closed), resolved_by_org: Number(r.resolved_by_org),
        avg_hours_to_close: avg, reopened: Number(r.reopened), handed_to_support: r.flow === 'ai' ? Number(r.handed) : 0,
      }
    }
  }
  return {
    chart_type: 'flow_comparison' as const,
    title: 'Human flow vs AI flow',
    flows,
    meta: buildDashboardWebMeta(orgId, resolved, undefined, { omitLimit: true }),
  }
}
