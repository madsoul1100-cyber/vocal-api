import { dbQuery } from '@/lib/db.js'

export const REPORTS_BLOCKED_ROLES = ['ground_worker', 'media_volunteer', 'legal_support']

export function canAccessReports(role: string | null | undefined): boolean {
  return !!role && !REPORTS_BLOCKED_ROLES.includes(role)
}

export interface ReportsSummary {
  total: number
  open: number
  closed: number
  criticalOpen: number
  resolutionRate: number
  stageCounts: Record<string, number>
  topCategories: Array<{ name: string; count: number }>
}

export async function getReportsSummary(orgId: string): Promise<ReportsSummary> {
  return getReportsSummaryPg(orgId)
}

async function getReportsSummaryPg(orgId: string): Promise<ReportsSummary> {
  const base = 'organization_id = $1'
  const [totalRes, openRes, closedRes, criticalRes, stageRes, catRes] = await Promise.all([
    dbQuery<{ c: string }>(`SELECT COUNT(*)::text AS c FROM tickets WHERE ${base}`, [orgId]),
    dbQuery<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM tickets WHERE ${base} AND stage <> 'closed'`,
      [orgId],
    ),
    dbQuery<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM tickets WHERE ${base} AND stage = 'closed'`,
      [orgId],
    ),
    dbQuery<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM tickets WHERE ${base} AND critical_flag = true AND stage <> 'closed'`,
      [orgId],
    ),
    dbQuery<{ stage: string; c: string }>(
      `SELECT stage, COUNT(*)::text AS c FROM tickets WHERE ${base} GROUP BY stage`,
      [orgId],
    ),
    dbQuery<{ name: string; c: string }>(
      `SELECT ic.name, COUNT(*)::text AS c
       FROM tickets t
       INNER JOIN issue_categories ic ON ic.id = t.category_id
       WHERE t.organization_id = $1
       GROUP BY ic.name
       ORDER BY COUNT(*) DESC
       LIMIT 8`,
      [orgId],
    ),
  ])

  const total = Number(totalRes.rows[0]?.c ?? 0)
  const closed = Number(closedRes.rows[0]?.c ?? 0)
  const stageCounts: Record<string, number> = {}
  for (const row of stageRes.rows) {
    stageCounts[row.stage] = Number(row.c)
  }

  return buildSummary({
    total,
    open: Number(openRes.rows[0]?.c ?? 0),
    closed,
    criticalOpen: Number(criticalRes.rows[0]?.c ?? 0),
    stageCounts,
    topCategories: catRes.rows.map((r) => ({ name: r.name, count: Number(r.c) })),
  })
}

function buildSummary(input: {
  total: number
  open: number
  closed: number
  criticalOpen: number
  stageCounts: Record<string, number>
  topCategories: Array<{ name: string; count: number }>
}): ReportsSummary {
  const resolutionRate =
    input.total > 0 ? Math.round((input.closed / input.total) * 100) : 0
  return {
    ...input,
    resolutionRate,
  }
}
