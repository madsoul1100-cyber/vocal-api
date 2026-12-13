import { dbQuery } from '@/lib/db.js'
import { HttpError, oneOf, str } from '../common.js'
import type { PushOwner } from './push.js'

export const PLATFORMS = ['ios', 'android', 'web'] as const

function token(v: unknown): string {
  const t = typeof v === 'string' ? v.trim() : ''
  if (t.length < 20 || t.length > 4096) throw new HttpError(400, 'token must be 20 to 4096 characters')
  return t
}

export function parseRegisterBody(b: Record<string, unknown>) {
  const platform = oneOf(b.platform, PLATFORMS)
  if (!platform) throw new HttpError(400, `platform must be one of ${PLATFORMS.join(', ')}`)
  const language = oneOf(str(b.language, 2), ['en', 'te'] as const)
  return { token: token(b.token), platform, language }
}

export const parseUnregisterBody = (b: Record<string, unknown>) => ({ token: token(b.token) })

/** Upsert by token: a token that belonged to another owner moves to the caller. */
export async function registerDevice(a: { orgId: string; ownerType: PushOwner; ownerId: string; token: string; platform: string; language: string | null }) {
  await dbQuery(
    `INSERT INTO device_tokens (organization_id, owner_type, owner_id, token, platform, language)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (token) DO UPDATE SET organization_id = $1, owner_type = $2, owner_id = $3, platform = $5, language = $6, last_seen_at = now()`,
    [a.orgId, a.ownerType, a.ownerId, a.token, a.platform, a.language],
  )
}

/** Only the caller's own row; unknown tokens are fine (idempotent). */
export async function unregisterDevice(a: { ownerType: PushOwner; ownerId: string; token: string }) {
  await dbQuery(`DELETE FROM device_tokens WHERE token = $1 AND owner_type = $2 AND owner_id = $3`, [a.token, a.ownerType, a.ownerId])
}
