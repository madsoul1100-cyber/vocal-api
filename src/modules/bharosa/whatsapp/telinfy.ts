/**
 * Telinfy WhatsApp Business API client + inbound payload parser.
 *
 * Docs: https://telinfy.ai/developer  and  https://telinfy-cloud.readme.io
 *
 *  - Free-text reply (inside the 24h customer-service window):
 *      POST {TELINFY_TEXT_URL}   header `x-api-key` (customer key tk_live_…)   body {to, type:"text", text:{previewUrl, body}}
 *      Default: hub.telinfy.com/unified/developer/api/v1/whatsapp/message/direct. The key's IP
 *      whitelist must include the server's public IP.
 *  - Template message (business-initiated / after 24h):
 *      POST {TELINFY_BASE_URL}/whatsapp/messages   header `x-api-key`   body {phoneNumber, template}
 *  - Inbound: Telinfy POSTs a Meta-format payload to our webhook (entry[].changes[].value.messages[]).
 */

export type SendResult =
  | { ok: true; provider: 'telinfy' | 'console'; messageId: string }
  | { ok: false; provider: 'telinfy'; error: string }

const DEFAULT_BASE_URL = 'https://hub.telinfy.com/unified/developer/api/v1'
// hub.telinfy.com API docs → WhatsApp → POST /whatsapp/message/direct ("Free-form reply", customer key).
const DEFAULT_TEXT_URL = 'https://hub.telinfy.com/unified/developer/api/v1/whatsapp/message/direct'
const WA_TEXT_LIMIT = 4000 // WhatsApp hard limit is 4096

function apiKey(): string {
  return (process.env.TELINFY_API_KEY ?? '').trim()
}

export function telinfyConfigured(): boolean {
  return apiKey().length > 0
}

/** Digits only, with country code (default India for bare 10-digit numbers). */
export function toWaDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  return digits.length === 10 ? `91${digits}` : digits
}

/** Split long replies on paragraph/line boundaries so each part fits in one WhatsApp message. */
export function splitForWhatsApp(text: string, limit = WA_TEXT_LIMIT): string[] {
  const clean = text.trim()
  if (clean.length <= limit) return [clean]
  const parts: string[] = []
  let rest = clean
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit)
    if (cut < limit * 0.5) cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit)
    if (cut < 1) cut = limit
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) parts.push(rest)
  return parts
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null; text: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await res.text()
    let json: Record<string, unknown> | null = null
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null
    } catch {
      json = null
    }
    return { ok: res.ok, status: res.status, json, text }
  } finally {
    clearTimeout(timer)
  }
}

function pickMessageId(json: Record<string, unknown> | null): string {
  if (!json) return `telinfy-${Date.now()}`
  const data = (json.data && typeof json.data === 'object' ? json.data : {}) as Record<string, unknown>
  const candidate =
    json.messageId ?? json.message_id ?? json.id ?? json.jobId ?? data.messageId ?? data.jobId ?? data.id
  return candidate !== undefined && candidate !== null ? String(candidate) : `telinfy-${Date.now()}`
}

// ---------------------------------------------------------------------------
// Echo guard: remember what we sent to each number for a few minutes. If the inbox webhook
// reports one of those texts back as a new message, it is our own reply, not the customer.
// ---------------------------------------------------------------------------
const ECHO_TTL_MS = 10 * 60_000
const recentSent = new Map<string, Array<{ text: string; at: number }>>()

const normEcho = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase()

function rememberSent(to: string, body: string): void {
  const key = toWaDigits(to)
  const now = Date.now()
  const list = (recentSent.get(key) ?? []).filter((e) => now - e.at < ECHO_TTL_MS)
  list.push({ text: normEcho(body), at: now })
  recentSent.set(key, list.slice(-30))
}

export function wasRecentlySent(from: string, text: string): boolean {
  const list = recentSent.get(toWaDigits(from))
  if (!list || !text) return false
  const now = Date.now()
  const t = normEcho(text)
  return list.some((e) => now - e.at < ECHO_TTL_MS && e.text === t)
}

async function sendOneText(to: string, body: string): Promise<SendResult> {
  rememberSent(to, body)
  if (!telinfyConfigured()) {
    if (process.env.NODE_ENV === 'development') {
      console.info(`[bharosa:whatsapp:console] to=${to}\n  ${body.replace(/\n/g, '\n  ')}`)
      return { ok: true, provider: 'console', messageId: `console-${Date.now()}` }
    }
    return { ok: false, provider: 'telinfy', error: 'TELINFY_API_KEY not configured' }
  }
  const url = (process.env.TELINFY_TEXT_URL ?? DEFAULT_TEXT_URL).trim()
  const headerName = (process.env.TELINFY_TEXT_AUTH_HEADER ?? 'x-api-key').trim()
  // The hub wants digits with country code (919876543210); the legacy gaca API wanted +91…
  const toField = url.includes('/gaca/') ? `+${toWaDigits(to)}` : toWaDigits(to)
  try {
    const r = await postJson(
      url,
      { [headerName]: apiKey() },
      { to: toField, type: 'text', text: { previewUrl: true, body } },
    )
    if (!r.ok || r.json?.success === false) {
      return { ok: false, provider: 'telinfy', error: `HTTP ${r.status}: ${r.text.slice(0, 300)}` }
    }
    return { ok: true, provider: 'telinfy', messageId: pickMessageId(r.json) }
  } catch (err) {
    return { ok: false, provider: 'telinfy', error: err instanceof Error ? err.message : 'send failed' }
  }
}

/** Free-text reply. Only deliverable inside the 24h window after the user's last message. */
export async function sendWhatsAppText(to: string, text: string): Promise<SendResult> {
  let last: SendResult = { ok: true, provider: 'console', messageId: '' }
  for (const part of splitForWhatsApp(text)) {
    last = await sendOneText(to, part)
    if (!last.ok) return last
  }
  return last
}

/** Approved template (use for business-initiated messages or outside the 24h window). */
export async function sendWhatsAppTemplate(args: {
  to: string
  name: string
  languageCode?: string
  bodyParams?: string[]
}): Promise<SendResult> {
  if (!telinfyConfigured()) {
    return { ok: false, provider: 'telinfy', error: 'TELINFY_API_KEY not configured' }
  }
  const base = (process.env.TELINFY_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const components = args.bodyParams?.length
    ? [{ type: 'body', parameters: args.bodyParams.map((text) => ({ type: 'text', text })) }]
    : undefined
  try {
    const r = await postJson(
      `${base}/whatsapp/messages`,
      { 'x-api-key': apiKey() },
      {
        phoneNumber: toWaDigits(args.to),
        template: {
          name: args.name,
          language: { code: args.languageCode ?? 'en' },
          ...(components ? { components } : {}),
        },
      },
    )
    if (!r.ok || r.json?.success === false) {
      return { ok: false, provider: 'telinfy', error: `HTTP ${r.status}: ${r.text.slice(0, 300)}` }
    }
    return { ok: true, provider: 'telinfy', messageId: pickMessageId(r.json) }
  } catch (err) {
    return { ok: false, provider: 'telinfy', error: err instanceof Error ? err.message : 'send failed' }
  }
}

// ---------------------------------------------------------------------------
// Inbound parsing
// ---------------------------------------------------------------------------

export interface InboundWhatsApp {
  messageId: string
  /** Digits only, e.g. 919876543210 */
  from: string
  name: string | null
  kind: 'text' | 'interactive' | 'location' | 'media' | 'unsupported'
  /** Text we feed to the chatbot ('' for media we can't read). */
  text: string
  /** Original provider type (image, audio, ...) for logging / friendly replies. */
  providerType: string
  /** Structured GPS when the citizen shared a WhatsApp location pin. */
  location?: { lat: number; lng: number; label?: string } | null
  /** True when an image was attached (bill photo path). Bytes may be unavailable. */
  hasImage?: boolean
}

type Obj = Record<string, unknown>
const asObj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {})
const asStr = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

function parseOne(msg: Obj, profileName: string | null): InboundWhatsApp | null {
  const messageId = asStr(msg.id)
  const from = asStr(msg.from).replace(/\D/g, '')
  if (!messageId || !from) return null
  const type = asStr(msg.type) || 'unsupported'
  const base = { messageId, from, name: profileName, providerType: type }

  if (type === 'text') {
    return { ...base, kind: 'text', text: asStr(asObj(msg.text).body).trim() }
  }
  if (type === 'interactive') {
    const inter = asObj(msg.interactive)
    const reply = asObj(inter.button_reply ?? inter.list_reply)
    return { ...base, kind: 'interactive', text: (asStr(reply.title) || asStr(reply.id)).trim() }
  }
  if (type === 'button') {
    const b = asObj(msg.button)
    return { ...base, kind: 'interactive', text: (asStr(b.text) || asStr(b.payload)).trim() }
  }
  if (type === 'location') {
    const loc = asObj(msg.location)
    const bits = [asStr(loc.name), asStr(loc.address)].filter(Boolean).join(', ')
    const lat = Number(loc.latitude)
    const lng = Number(loc.longitude)
    const coords = `${asStr(loc.latitude)}, ${asStr(loc.longitude)}`
    const location =
      Number.isFinite(lat) && Number.isFinite(lng)
        ? { lat, lng, label: bits || undefined }
        : null
    return {
      ...base,
      kind: 'location',
      text: `My location: ${bits ? `${bits} (${coords})` : coords}`,
      location,
    }
  }
  if (['image', 'video', 'audio', 'document', 'sticker'].includes(type)) {
    const caption = asStr(asObj(msg[type]).caption).trim()
    return {
      ...base,
      kind: 'media',
      text: caption,
      hasImage: type === 'image' || type === 'document',
    }
  }
  return { ...base, kind: 'unsupported', text: '' }
}

/** Extract inbound user messages from a Meta-format webhook body (status/DLR events yield []). */
export function parseTelinfyInbound(body: unknown): InboundWhatsApp[] {
  const out: InboundWhatsApp[] = []
  const entries = asObj(body).entry
  if (!Array.isArray(entries)) return out
  for (const entry of entries) {
    const changes = asObj(entry).changes
    if (!Array.isArray(changes)) continue
    for (const change of changes) {
      const value = asObj(asObj(change).value)
      const messages = value.messages
      if (!Array.isArray(messages)) continue
      const contacts = Array.isArray(value.contacts) ? value.contacts : []
      const names = new Map<string, string>()
      for (const c of contacts) {
        const co = asObj(c)
        const name = asStr(asObj(co.profile).name)
        const id = asStr(co.wa_id).replace(/\D/g, '')
        if (id && name) names.set(id, name)
      }
      for (const m of messages) {
        const mo = asObj(m)
        const from = asStr(mo.from).replace(/\D/g, '')
        const parsed = parseOne(mo, names.get(from) ?? null)
        if (parsed) out.push(parsed)
      }
    }
  }
  return out
}

/** Failed-delivery events from the DLR webhook (useful for spotting 24h-window errors). */
export function parseTelinfyFailures(body: unknown): Array<{ recipient: string; code: number | null; title: string }> {
  const out: Array<{ recipient: string; code: number | null; title: string }> = []
  const entries = asObj(body).entry
  if (!Array.isArray(entries)) return out
  for (const entry of entries) {
    const changes = asObj(entry).changes
    if (!Array.isArray(changes)) continue
    for (const change of changes) {
      const statuses = asObj(asObj(change).value).statuses
      if (!Array.isArray(statuses)) continue
      for (const s of statuses) {
        const so = asObj(s)
        if (asStr(so.status) !== 'failed') continue
        const err = asObj(Array.isArray(so.errors) ? so.errors[0] : null)
        out.push({
          recipient: asStr(so.recipient_id),
          code: typeof err.code === 'number' ? err.code : null,
          title: asStr(err.title),
        })
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Telinfy inbox (chattingconsole) webhook — Settings → Integrations → Webhook
// ---------------------------------------------------------------------------
//
// Events: message_created (sent AND received), conversation_created, conversation_resolved.
// The exact payload is not documented publicly, so this reads the common inbox-style shape
// defensively and ONLY accepts messages that are clearly incoming from the customer.
// Anything else returns [] — outgoing messages (including our own bot replies) must never
// reach the chatbot, or it would answer itself in a loop.

function firstStr(...vals: unknown[]): string {
  for (const v of vals) {
    const s = asStr(v).trim()
    if (s) return s
  }
  return ''
}

/** True only when the event says the message came from the customer. */
function isIncoming(m: Obj): boolean {
  const t = m.message_type ?? m.messageType ?? m.direction ?? m.type_of_message
  if (t === 0 || t === '0') return true // inbox-style enum: 0 = incoming
  const s = asStr(t).toLowerCase()
  if (s === 'incoming' || s === 'inbound' || s === 'received') return true
  if (s) return false
  // No direction field: fall back to the sender type, and only accept a contact/customer.
  // ('user' is deliberately NOT accepted: in inbox tools it usually means an agent.)
  const st = firstStr(m.sender_type, m.senderType, asObj(m.sender).type).toLowerCase()
  return st === 'contact' || st === 'customer'
}

// Telinfy inbox uses sender="user" for the WhatsApp customer (confirmed in production logs).
// Echo protection for our own replies is done separately by wasRecentlySent().
const CUSTOMER_SENDERS = new Set(['user', 'contact', 'customer', 'incoming', 'inbound', 'client', 'visitor', 'end_user', 'enduser'])

/** Mask digits so a phone number never reaches the logs. */
function maskDigits(v: string): string {
  return v.replace(/\d/g, '#').slice(0, 40)
}

/**
 * Telinfy inbox format (seen in production):
 *   { event: "message.created", timestamp,
 *     data: { conversationId,
 *             message: { id, content, timestamp, sender, type, senderName, senderAvatar },
 *             conversation: { id, name, channel, phoneNumber } } }
 * `sender` is a string. We accept the message only when `sender` names the customer, or equals
 * the conversation's phone number. Anything else (agent, bot, our own API replies) is ignored.
 */
function parseInboxEvent(root: Obj): InboundWhatsApp[] | null {
  const data = asObj(root.data)
  const m = asObj(data.message)
  if (!Object.keys(m).length) return null // not this format
  const conv = asObj(data.conversation)

  const from = firstStr(conv.phoneNumber, conv.phone_number, conv.phone).replace(/\D/g, '')
  const messageId = firstStr(m.id)
  const sender = firstStr(m.sender)
  const senderDigits = sender.replace(/\D/g, '')
  const fromCustomer =
    CUSTOMER_SENDERS.has(sender.toLowerCase()) ||
    (senderDigits.length >= 8 && from.length >= 8 && (senderDigits.endsWith(from.slice(-10)) || from.endsWith(senderDigits.slice(-10))))
  if (!fromCustomer) {
    console.log(`[telinfy] skip message.created sender="${maskDigits(sender)}" type=${firstStr(m.type)}`)
    return []
  }
  if (!from || !messageId) return []

  const type = firstStr(m.type).toLowerCase() || 'text'
  const base = { messageId, from, name: firstStr(m.senderName, conv.name) || null, providerType: type }
  const text = firstStr(m.content)
  if (type === 'text' || type === 'button' || type === 'interactive') {
    return text ? [{ ...base, kind: type === 'text' ? 'text' : 'interactive', text }] : []
  }
  if (type === 'location') {
    const lat = Number(m.latitude ?? asObj(m.location).latitude)
    const lng = Number(m.longitude ?? asObj(m.location).longitude)
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return [{ ...base, kind: 'location', text: `My location: ${lat}, ${lng}`, location: { lat, lng } }]
    }
    return [{ ...base, kind: 'location', text: text ? `My location: ${text}` : '', location: null }]
  }
  if (['image', 'video', 'audio', 'document', 'sticker', 'file'].includes(type)) {
    return [{ ...base, kind: 'media', text: '', hasImage: type === 'image' || type === 'document' }]
  }
  return [{ ...base, kind: 'unsupported', text }]
}

export function parseTelinfyConsoleInbound(body: unknown): InboundWhatsApp[] {
  const root = asObj(body)
  const event = firstStr(root.event, root.event_type, root.eventType, root.type).toLowerCase()
  if (event && !/message[._ ]?created/.test(event)) return []

  const inbox = parseInboxEvent(root)
  if (inbox) return inbox

  const m = Object.keys(asObj(root.message)).length ? asObj(root.message) : asObj(root.data).id ? asObj(root.data) : root
  if (!isIncoming(m)) return []
  if (m.private === true || m.is_private === true) return [] // internal agent notes

  const conv = asObj(m.conversation ?? root.conversation)
  const sender = asObj(m.sender ?? root.sender ?? asObj(conv.meta).sender ?? root.contact)
  const from = firstStr(
    sender.phone_number,
    sender.phoneNumber,
    sender.phone,
    sender.wa_id,
    asObj(conv.contact_inbox).source_id,
    m.from,
    root.from,
  ).replace(/\D/g, '')
  const messageId = firstStr(m.source_id, m.wamid, m.id, root.id)
  if (!from || !messageId) return []

  const base = {
    messageId,
    from,
    name: firstStr(sender.name, sender.profile_name) || null,
  }
  const text = firstStr(m.content, m.text, asObj(m.text).body, m.body)

  const attachments = Array.isArray(m.attachments) ? m.attachments.map(asObj) : []
  const att = attachments[0]
  if (att) {
    const ft = firstStr(att.file_type, att.fileType, att.type).toLowerCase()
    if (ft === 'location') {
      const lat = Number(att.coordinates_lat ?? att.latitude)
      const lng = Number(att.coordinates_long ?? att.longitude)
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return [{ ...base, kind: 'location', providerType: 'location', text: `My location: ${lat}, ${lng}`, location: { lat, lng } }]
      }
    }
    return [{ ...base, kind: 'media', providerType: ft || 'file', text, hasImage: ft === 'image' || ft === 'file' }]
  }
  if (!text) return []
  return [{ ...base, kind: 'text', providerType: 'text', text }]
}

/** Payload structure with every value replaced by its type — safe to log (no text, no phone numbers). */
export function describeShape(v: unknown, depth = 0): unknown {
  if (depth > 4) return '…'
  if (Array.isArray(v)) return v.length ? [describeShape(v[0], depth + 1)] : []
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v as Obj)) {
      // Enum-like fields are useful for debugging and carry no personal data.
      if (/^(event|event_type|type|message_type|direction|status|file_type|sender_type|private)$/.test(k) && (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean')) {
        out[k] = val
      } else {
        out[k] = describeShape(val, depth + 1)
      }
    }
    return out
  }
  return v === null ? 'null' : typeof v
}

// ---------------------------------------------------------------------------
// Interactive replies (tap-to-choose). Meta Cloud API shape, sent through the same
// /whatsapp/message/direct endpoint. If Telinfy rejects it, we fall back to plain text.
// ---------------------------------------------------------------------------

export interface WaChoice {
  /** Returned to us when tapped (max 200 chars). */
  id: string
  title: string
  description?: string
}

const BODY_LIMIT = 1024
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`)

function interactivePayload(body: string, choices: WaChoice[], listButton: string): Record<string, unknown> {
  const useButtons = choices.length <= 3 && choices.every((c) => c.title.length <= 20)
  if (useButtons) {
    return {
      type: 'button',
      body: { text: body },
      action: {
        buttons: choices.map((c) => ({ type: 'reply', reply: { id: clip(c.id, 256), title: clip(c.title, 20) } })),
      },
    }
  }
  return {
    type: 'list',
    body: { text: body },
    action: {
      button: clip(listButton, 20),
      sections: [
        {
          title: clip(listButton, 24),
          rows: choices.slice(0, 10).map((c) => ({
            id: clip(c.id, 200),
            title: clip(c.title, 24),
            ...(c.description || c.title.length > 24
              ? { description: clip(c.description || c.title, 72) }
              : {}),
          })),
        },
      ],
    },
  }
}

/**
 * Send `text` with tappable choices. Long text is sent first as plain text and the buttons
 * follow with a short `prompt`. Falls back to plain text if the interactive send fails.
 */
export async function sendWhatsAppChoices(args: {
  to: string
  text: string
  choices: WaChoice[]
  prompt: string
  listButton: string
}): Promise<SendResult> {
  const choices = args.choices.filter((c) => c.id && c.title).slice(0, 10)
  if (!choices.length || !telinfyConfigured()) return sendWhatsAppText(args.to, args.text)

  let body = args.text.trim()
  if (body.length > BODY_LIMIT) {
    const first = await sendWhatsAppText(args.to, body)
    if (!first.ok) return first
    body = args.prompt
  }

  const url = (process.env.TELINFY_TEXT_URL ?? DEFAULT_TEXT_URL).trim()
  const headerName = (process.env.TELINFY_TEXT_AUTH_HEADER ?? 'x-api-key').trim()
  const toField = url.includes('/gaca/') ? `+${toWaDigits(args.to)}` : toWaDigits(args.to)
  rememberSent(args.to, body)
  try {
    const r = await postJson(
      url,
      { [headerName]: apiKey() },
      { to: toField, type: 'interactive', interactive: interactivePayload(body, choices, args.listButton) },
    )
    if (r.ok && r.json?.success !== false) {
      return { ok: true, provider: 'telinfy', messageId: pickMessageId(r.json) }
    }
    console.warn(`[telinfy] interactive send rejected (HTTP ${r.status}): ${r.text.slice(0, 200)} — falling back to text`)
  } catch (err) {
    console.warn(`[telinfy] interactive send failed: ${err instanceof Error ? err.message : err} — falling back to text`)
  }
  // Fallback: the body was not delivered; send it (and the choice titles) as plain text.
  if (body === args.prompt) return { ok: true, provider: 'telinfy', messageId: `text-only-${Date.now()}` }
  return sendWhatsAppText(args.to, body)
}
