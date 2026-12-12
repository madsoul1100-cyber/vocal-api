import { createDbClient } from '@/lib/dbClient.js'
import { dbQuery } from '@/lib/db.js'
import { expireStaleAssignments } from '@/services/assignmentService.js'

export const JOBS_ALLOWED_ROLES = ['super_admin', 'central_support']

export function canAccessJobs(role: string | null | undefined): boolean {
  return !!role && JOBS_ALLOWED_ROLES.includes(role)
}

export interface JobRunRow {
  id: string
  created_at: string
  actor_name: string
  payload: Record<string, unknown> | null
}

export interface ExpireJobResult {
  ok: true
  ran_at: string
  expired: number
  reoffered: number
  escalated: number
  sla_breached: number
}

export async function listExpireJobRuns(orgId: string): Promise<JobRunRow[]> {
  return listExpireJobRunsPg(orgId)
}

async function listExpireJobRunsPg(orgId: string): Promise<JobRunRow[]> {
  const res = await dbQuery<{
    id: string
    created_at: string
    new_value_json: Record<string, unknown> | null
    users: { full_name: string } | null
  }>(
    `SELECT
       a.id, a.created_at, a.new_value_json,
       CASE WHEN u.id IS NOT NULL THEN jsonb_build_object('full_name', u.full_name) END AS users
     FROM audit_logs a
     LEFT JOIN users u ON u.id = a.actor_user_id
     WHERE a.organization_id = $1
       AND a.event_type = 'job_expire_assignments_run'
     ORDER BY a.created_at DESC
     LIMIT 50`,
    [orgId],
  )

  return res.rows.map((r) => ({
    id: r.id,
    created_at: r.created_at,
    actor_name: r.users?.full_name ?? '—',
    payload: r.new_value_json,
  }))
}

export async function runExpireAssignmentsJob(user: {
  id: string
  organization_id: string
}): Promise<ExpireJobResult | { ok: false; error: string }> {
  const startedAt = new Date()
  const dbClient = createDbClient()

  try {
    const summary = await expireStaleAssignments()

    await dbClient.from('audit_logs').insert({
      organization_id: user.organization_id,
      event_type: 'job_expire_assignments_run',
      entity_type: 'job',
      entity_id: null,
      actor_type: 'user',
      actor_user_id: user.id,
      new_value_json: {
        ...summary,
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
        ok: true,
      },
    })

    return {
      ok: true,
      ran_at: startedAt.toISOString(),
      ...summary,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await dbClient.from('audit_logs').insert({
      organization_id: user.organization_id,
      event_type: 'job_expire_assignments_run',
      entity_type: 'job',
      entity_id: null,
      actor_type: 'user',
      actor_user_id: user.id,
      new_value_json: {
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
        ok: false,
        error: message,
      },
    })
    return { ok: false, error: message }
  }
}
