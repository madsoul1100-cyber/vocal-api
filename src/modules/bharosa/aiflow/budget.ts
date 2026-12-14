import { dbQuery } from '@/lib/db.js'

/** AI spend logged today (server time) for an organisation, in USD. */
export async function spentTodayUsd(orgId: string): Promise<number> {
  const res = await dbQuery<{ s: string | null }>(
    `SELECT COALESCE(SUM(cost_usd), 0)::text AS s FROM ai_runs
     WHERE organization_id = $1 AND created_at >= date_trunc('day', now())`,
    [orgId],
  )
  return Number(res.rows[0]?.s ?? 0)
}

export async function budgetExceeded(orgId: string, dailyBudgetUsd: number): Promise<boolean> {
  return (await spentTodayUsd(orgId)) >= dailyBudgetUsd
}
