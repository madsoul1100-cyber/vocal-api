import { dbQuery, getPool } from '@/lib/db.js'

/** Serialises short actions on one AI case (answer, tick, convert, auto-close). Not the long review lock. */
export async function withActionLock<T>(ticketId: string, fn: () => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  const key = `aiflow-act:${ticketId}`
  let unlockError: Error | undefined
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [key])
    try {
      return await fn()
    } finally {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [key])
      } catch (err) {
        unlockError = err instanceof Error ? err : new Error(String(err))
      }
    }
  } finally {
    client.release(unlockError)
  }
}

/** True when a person owns the case (an open AI hand-over, or any other open escalation). */
export async function supportOwnsCase(ticketId: string): Promise<boolean> {
  const r = await dbQuery(
    `SELECT 1 FROM escalations WHERE ticket_id = $1 AND status IN ('open','acknowledged') LIMIT 1`, [ticketId])
  return (r.rowCount ?? 0) > 0
}

/** True while a review job holds the long per-case lock (see runCaseReview). */
export async function reviewRunning(ticketId: string): Promise<boolean> {
  const client = await getPool().connect()
  try {
    const r = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [`aiflow:${ticketId}`])
    if (r.rows[0]?.ok) await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`aiflow:${ticketId}`])
    return !r.rows[0]?.ok
  } finally {
    client.release()
  }
}
