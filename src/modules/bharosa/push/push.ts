import { dbQuery } from '@/lib/db.js'

export type PushOwner = 'citizen' | 'user'
export interface PushMessage { title: string; body: string; data: Record<string, string> }
export interface PushResult { token: string; ok: boolean; code?: string }
/** The only thing the app needs from Firebase; tests inject a fake. */
export interface PushSender { sendEach(tokens: string[], msg: PushMessage): Promise<PushResult[]> }
export interface PushStore {
  tokens(owner: PushOwner, ownerId: string): Promise<string[]>
  remove(tokens: string[]): Promise<void>
}

const DEAD_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'])
const BODY_MAX = 160

/** Short localized push for a case event: the app name as title, "ref: event text" as body. */
export function buildCasePush(a: { appName: string; ticketNumber: string; ticketId: string; text: string }): PushMessage {
  const body = `${a.ticketNumber}: ${a.text.replace(/\s+/g, ' ').trim()}`
  return {
    title: a.appName,
    body: body.length > BODY_MAX ? `${body.slice(0, BODY_MAX - 1)}…` : body,
    data: { type: 'case_update', ticket_id: a.ticketId },
  }
}

const dbStore: PushStore = {
  async tokens(owner, ownerId) {
    const r = await dbQuery<{ token: string }>(`SELECT token FROM device_tokens WHERE owner_type = $1 AND owner_id = $2`, [owner, ownerId])
    return r.rows.map((x) => x.token)
  },
  async remove(tokens) {
    if (tokens.length) await dbQuery(`DELETE FROM device_tokens WHERE token = ANY($1::text[])`, [tokens])
  },
}

let injected: PushSender | null = null
let adminSender: Promise<PushSender> | null = null
let loggedDisabled = false

/** Tests only: replace the Firebase sender (null restores the real one). */
export function setPushSenderForTests(s: PushSender | null) { injected = s }

/** True once Firebase credentials are configured. Until then every send is a silent no-op. */
export function pushEnabled(): boolean {
  return !!injected || !!(process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim())
}

/** Lazy: firebase-admin is only loaded (and initialised) when credentials exist. */
function firebaseSender(): Promise<PushSender> {
  adminSender ??= (async () => {
    const { initializeApp, cert, applicationDefault } = await import('firebase-admin/app')
    const { getMessaging } = await import('firebase-admin/messaging')
    const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()
    const messaging = getMessaging(initializeApp({ credential: json ? cert(JSON.parse(json)) : applicationDefault() }))
    return {
      async sendEach(tokens, msg) {
        const res = await messaging.sendEachForMulticast({ tokens, notification: { title: msg.title, body: msg.body }, data: msg.data })
        return res.responses.map((r, i) => ({ token: tokens[i], ok: r.success, code: r.error?.code }))
      },
    }
  })()
  return adminSender
}

/**
 * Push a case update to every device of one owner. Never throws: push is best effort and must not fail or
 * retry the caller. Tokens Firebase reports as dead are deleted.
 * shortcut: one multicast call (max 500 tokens per owner), upgrade if an owner can have more devices than that.
 */
export async function sendCasePush(
  a: { ownerType: PushOwner; ownerId: string; message: PushMessage },
  store: PushStore = dbStore,
): Promise<{ sent: number } | 'disabled'> {
  if (!pushEnabled()) {
    if (!loggedDisabled) {
      loggedDisabled = true
      console.info('[push] disabled: set FIREBASE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS to enable')
    }
    return 'disabled'
  }
  try {
    const tokens = (await store.tokens(a.ownerType, a.ownerId)).slice(0, 500)
    if (!tokens.length) return { sent: 0 }
    const results = await (injected ?? (await firebaseSender())).sendEach(tokens, a.message)
    const dead = results.filter((r) => !r.ok && r.code && DEAD_CODES.has(r.code)).map((r) => r.token)
    await store.remove(dead)
    return { sent: results.filter((r) => r.ok).length }
  } catch (err) {
    // Message only: never log tokens or credentials.
    console.error('[push] send failed:', err instanceof Error ? err.message : 'unknown error')
    return { sent: 0 }
  }
}
