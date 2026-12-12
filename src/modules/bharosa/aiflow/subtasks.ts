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

/** The Planner's subtasks for a case, in plan order. */
export async function listSubtasks(ticketId: string): Promise<Subtask[]> {
  const r = await dbQuery<{ id: string; title: string; status: string; solution_json: { who?: string; steps?: string[]; uncertain?: boolean } | null }>(
    `SELECT t.id, t.title, t.status, t.solution_json FROM tasks t JOIN task_tickets tt ON tt.task_id = t.id
     WHERE tt.ticket_id = $1 AND t.created_by_agent = 'planner' ORDER BY t.sort_order, t.created_at`,
    [ticketId],
  )
  return r.rows.map((t) => ({
    id: t.id, title: t.title, status: STATUS[t.status as keyof typeof STATUS] ?? 'open',
    who: t.solution_json?.who ?? 'citizen', steps: t.solution_json?.steps ?? [], uncertain: t.solution_json?.uncertain ?? true,
  }))
}

/** Done and skipped subtasks both count as finished. */
export function progressOf(subtasks: Subtask[]) {
  const finished = subtasks.filter((s) => s.status !== 'open').length
  return { done: finished, total: subtasks.length, percent: subtasks.length ? Math.round((100 * finished) / subtasks.length) : 0 }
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
