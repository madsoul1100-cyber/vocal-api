import { dbQuery } from '@/lib/db.js'

export interface Subtask {
  id: string
  title: string
  status: 'open' | 'done' | 'skipped'
  who: string
  steps: string[]
  uncertain: boolean
}

const STATUS = { closed: 'done', cancelled: 'skipped' } as const

type Text = { title?: string; steps?: string[] }
interface SubtaskRow { id: string; title: string; status: string; solution_json: { who?: string; steps?: string[]; uncertain?: boolean; i18n?: Record<string, Text> } | null }

/** Older plans have no i18n: fall back to the language the plan was written in. */
export function toSubtask(t: SubtaskRow, lang?: 'en' | 'te'): Subtask {
  const alt = lang ? t.solution_json?.i18n?.[lang] : undefined
  return {
    id: t.id, title: alt?.title || t.title, status: STATUS[t.status as keyof typeof STATUS] ?? 'open',
    who: t.solution_json?.who ?? 'citizen', steps: alt?.steps?.length ? alt.steps : t.solution_json?.steps ?? [], uncertain: t.solution_json?.uncertain ?? true,
  }
}

/** The Planner's subtasks for a case, in plan order. */
export async function listSubtasks(ticketId: string, lang?: 'en' | 'te'): Promise<Subtask[]> {
  const r = await dbQuery<SubtaskRow>(
    `SELECT t.id, t.title, t.status, t.solution_json FROM tasks t JOIN task_tickets tt ON tt.task_id = t.id
     WHERE tt.ticket_id = $1 AND t.created_by_agent = 'planner' ORDER BY t.sort_order, t.created_at`,
    [ticketId],
  )
  return r.rows.map((t) => toSubtask(t, lang))
}

/** Done and skipped subtasks both count as finished. */
export function progressOf(subtasks: Subtask[]) {
  const finished = subtasks.filter((s) => s.status !== 'open').length
  return { done: finished, total: subtasks.length, percent: subtasks.length ? Math.round((100 * finished) / subtasks.length) : 0 }
}

export type StepUpdate = { step: number; status: 'done' | 'skipped' | 'open' }

/** Maps the Tracker's 1-based step numbers to subtask ids. Unknown numbers, repeats and no-ops are dropped. */
export function resolveStepUpdates(subtasks: Subtask[], updates: StepUpdate[]): { id: string; status: StepUpdate['status'] }[] {
  const seen = new Set<number>()
  const out: { id: string; status: StepUpdate['status'] }[] = []
  for (const u of updates) {
    const s = subtasks[u.step - 1]
    if (!s || seen.has(u.step) || s.status === u.status) continue
    seen.add(u.step)
    out.push({ id: s.id, status: u.status })
  }
  return out
}

/** Applies the Tracker's step changes. Returns how many steps changed. */
export async function applyStepUpdates(ticketId: string, updates: StepUpdate[]): Promise<number> {
  const changes = resolveStepUpdates(await listSubtasks(ticketId), updates)
  const dbStatus = { done: 'closed', skipped: 'cancelled', open: 'in_progress' } as const
  for (const c of changes) {
    await dbQuery(
      `UPDATE tasks SET status = $3, closed_at = CASE WHEN $3 = 'closed' THEN now() ELSE NULL END, updated_at = now()
       WHERE id = $1 AND created_by_agent = 'planner' AND id IN (SELECT task_id FROM task_tickets WHERE ticket_id = $2)`,
      [c.id, ticketId, dbStatus[c.status]],
    )
  }
  return changes.length
}

/** True from the moment the AI asks "is this resolved?" until the citizen answers. */
export async function resolutionPending(ticketId: string): Promise<boolean> {
  const r = await dbQuery<{ asked: string | null; answered: string | null }>(
    `SELECT max(created_at) FILTER (WHERE event_type = 'ai_resolution_asked') AS asked,
            max(created_at) FILTER (WHERE event_type = 'ai_resolution_answered') AS answered
     FROM case_events WHERE ticket_id = $1`,
    [ticketId],
  )
  const { asked, answered } = r.rows[0] ?? {}
  return !!asked && (!answered || new Date(answered) < new Date(asked))
}
