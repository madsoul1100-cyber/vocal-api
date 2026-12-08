/**
 * Bridges an inbound WhatsApp message (via Telinfy) to the Bharosa guide chatbot
 * and sends the guide's reply back on WhatsApp.
 *
 *   wa number -> citizen (by phone) -> guide session (whatsapp_guide_sessions) -> handleGuideTurn -> reply
 */

import { dbQuery } from '@/lib/db.js'
import { findOrCreateCitizenByPhone } from '@/modules/bharosa/citizen/auth.js'
import { HttpError } from '@/modules/bharosa/common.js'
import { handleGuideTurn, type GuideTurn } from '@/modules/bharosa/guide/agent.js'
import type { GuideLang } from '@/modules/bharosa/guide/playbooks.js'
import { loadGuideSession } from '@/modules/bharosa/guide/store.js'
import { sendWhatsAppChoices, sendWhatsAppText, type InboundWhatsApp, type WaChoice } from './telinfy.js'

/** Reuse the same chat if the citizen wrote within this many hours; otherwise start fresh. */
function sessionTtlHours(): number {
  const n = Number(process.env.WHATSAPP_SESSION_TTL_HOURS)
  return Number.isFinite(n) && n > 0 ? n : 12
}

function maskWa(wa: string): string {
  return wa.length > 4 ? `***${wa.slice(-4)}` : '****'
}

const RESET_RE = /^\s*(new|restart|reset|start over|menu|కొత్త|नया)\s*[.!]*\s*$/i
const CONFIRM_RE = /^\s*(send|yes|y|confirm|ok send|okay send|हाँ|हां|भेजो|भेजें|అవును|పంపు|పంపండి)\s*[.!]*\s*$/i

function detectLang(text: string): GuideLang | null {
  if (/[\u0C00-\u0C7F]/.test(text)) return 'te'
  if (/[\u0900-\u097F]/.test(text)) return 'hi'
  if (/[A-Za-z]{2,}/.test(text)) return 'en'
  return null
}

const COPY: Record<
  GuideLang,
  { media: string; billPhotoHint: string; error: string; draftHint: string; draftHeader: string }
> = {
  en: {
    media: 'I can only read text messages here for now. Please type your problem in a few words.',
    billPhotoHint:
      'I received your photo. On WhatsApp I cannot open the image file yet — please type the units, total amount (Rs), and billing month from the bill (example: units 182 total 1450 period Sep 2026). Or open Bharosa Help on the web to upload the photo.',
    error: 'Sorry, something went wrong on our side. Please send your message again in a moment.',
    draftHeader: 'Draft email to the department',
    draftHint: 'Reply *SEND* to email this to the department, or tell me what to change.',
  },
  te: {
    media: 'ప్రస్తుతం ఇక్కడ టెక్స్ట్ సందేశాలు మాత్రమే చదవగలను. దయచేసి మీ సమస్యను కొన్ని మాటల్లో టైప్ చేయండి.',
    billPhotoHint:
      'ఫోటో వచ్చింది. WhatsAppలో ఇంకా చిత్రం తెరవలేను — బిల్లు నుంచి యూనిట్లు, మొత్తం (Rs), నెల టైప్ చేయండి (ఉదా: units 182 total 1450 period Sep 2026). లేదా వెబ్‌లో Bharosa Helpలో ఫోటో అప్‌లోడ్ చేయండి.',
    error: 'క్షమించండి, మా వైపు ఏదో సమస్య వచ్చింది. కాసేపటి తర్వాత మళ్లీ సందేశం పంపండి.',
    draftHeader: 'విభాగానికి డ్రాఫ్ట్ మెయిల్',
    draftHint: 'విభాగానికి పంపాలంటే *SEND* అని రిప్లై ఇవ్వండి, లేదా ఏం మార్చాలో చెప్పండి.',
  },
  hi: {
    media: 'अभी मैं यहाँ सिर्फ़ टेक्स्ट संदेश पढ़ सकती हूँ। कृपया अपनी समस्या कुछ शब्दों में लिखें।',
    billPhotoHint:
      'फोटो मिल गई। WhatsApp पर अभी चित्र नहीं खोल सकती — बिल से यूनिट, कुल रकम (Rs) और महीना टाइप करें (जैसे: units 182 total 1450 period Sep 2026)। या वेब पर Bharosa Help में फोटो अपलोड करें।',
    error: 'माफ़ कीजिए, हमारी तरफ़ कुछ गड़बड़ हुई। थोड़ी देर बाद फिर संदेश भेजें।',
    draftHeader: 'विभाग को ड्राफ़्ट ईमेल',
    draftHint: 'विभाग को भेजने के लिए *SEND* लिखें, या बताएँ क्या बदलना है।',
  },
}

// ---------------------------------------------------------------------------
// Tap-to-choose: turn the guide's case_choices / electricity actions into WhatsApp buttons,
// and turn a tapped button back into the same message the website sends for that button.
// ---------------------------------------------------------------------------

const CHOICE_COPY: Record<GuideLang, { prompt: string; listButton: string }> = {
  en: { prompt: 'Choose an option:', listButton: 'Options' },
  te: { prompt: 'ఒకటి ఎంచుకోండి:', listButton: 'ఎంపికలు' },
  hi: { prompt: 'एक विकल्प चुनें:', listButton: 'विकल्प' },
}

// Same mapping as vocal-web GuidePage electricityAction().
const ELECTRICITY_ACTION_MESSAGE: Record<string, string> = {
  correct: 'Looks correct, please explain',
  fix: 'Something is wrong',
  why_high: 'Why is the bill so high?',
  same_connection: 'Same connection',
  new_connection_history: 'New connection history',
  home: 'home',
  shop: 'shop',
  farm: 'farm',
}

type ChoiceWithMessage = WaChoice & { message: string }

function choicesForTurn(turn: GuideTurn): ChoiceWithMessage[] {
  const out: ChoiceWithMessage[] = []
  for (const c of turn.case_choices ?? []) {
    // Same mapping as vocal-web GuidePage pickCase().
    const message =
      c.kind === 'action'
        ? c.id === 'see_more'
          ? 'see more'
          : c.id === 'new_issue'
            ? '__case:action:new_issue'
            : c.title
        : `__case:${c.kind}:${c.id}`
    out.push({ id: message, title: c.title, description: c.status_label ?? undefined, message })
  }
  for (const a of turn.electricity?.actions ?? []) {
    const message = ELECTRICITY_ACTION_MESSAGE[a.id]
    if (message) out.push({ id: message, title: a.label, message })
  }
  return out.slice(0, 10)
}

/** Choices last offered to each number (in memory; a restart just falls back to typed replies). */
const offered = new Map<string, { at: number; byKey: Map<string, string> }>()
const OFFER_TTL_MS = 24 * 3_600_000
const tapKey = (s: string) => s.replace(/[…]+$/, '').replace(/\s+/g, ' ').trim().toLowerCase()

function rememberOffered(wa: string, choices: ChoiceWithMessage[]): void {
  if (!choices.length) {
    offered.delete(wa)
    return
  }
  const byKey = new Map<string, string>()
  for (const c of choices) {
    byKey.set(tapKey(c.id), c.message)
    byKey.set(tapKey(c.title), c.message)
    byKey.set(tapKey(c.title.slice(0, 19)), c.message) // button titles are clipped to 20 chars
    byKey.set(tapKey(c.title.slice(0, 23)), c.message) // list row titles are clipped to 24 chars
  }
  offered.set(wa, { at: Date.now(), byKey })
}

/** If the citizen tapped (or typed exactly) one of the offered choices, return the web message for it. */
function resolveTap(wa: string, text: string): string | null {
  const o = offered.get(wa)
  if (!o || Date.now() - o.at > OFFER_TTL_MS || !text) return null
  return o.byKey.get(tapKey(text)) ?? null
}

async function sendTurn(wa: string, turn: GuideTurn, prefix = ''): Promise<{ ok: boolean; error?: string; provider?: string }> {
  const text = `${prefix}${formatReply(turn)}`
  // While a draft email awaits SEND, keep it plain text (the SEND confirmation is typed).
  const choices = turn.draft && turn.status !== 'raised' ? [] : choicesForTurn(turn)
  rememberOffered(wa, choices)
  const c = CHOICE_COPY[turn.language]
  return choices.length
    ? sendWhatsAppChoices({ to: wa, text, choices, prompt: c.prompt, listButton: c.listButton })
    : sendWhatsAppText(wa, text)
}

/** Returns true the first time a provider message id is seen (webhooks are retried). */
async function claimMessage(provider: string, messageId: string, wa: string): Promise<boolean> {
  const res = await dbQuery(
    `INSERT INTO whatsapp_inbound_dedupe (provider, message_id, wa_id) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING message_id`,
    [provider, messageId, wa],
  )
  if (res.rows.length && Math.random() < 0.01) {
    dbQuery(`DELETE FROM whatsapp_inbound_dedupe WHERE created_at < now() - interval '14 days'`).catch(() => {})
  }
  return res.rows.length > 0
}

async function activeSessionId(orgId: string, wa: string): Promise<{ id: string; hasDraft: boolean } | null> {
  const res = await dbQuery<{ session_id: string; last_inbound_at: string }>(
    `SELECT session_id, last_inbound_at FROM whatsapp_guide_sessions WHERE organization_id = $1 AND wa_id = $2`,
    [orgId, wa],
  )
  const row = res.rows[0]
  if (!row) return null
  const ageMs = Date.now() - new Date(row.last_inbound_at).getTime()
  if (ageMs > sessionTtlHours() * 3_600_000) return null
  const session = await loadGuideSession(orgId, row.session_id)
  if (!session || session.status !== 'open') return null
  return { id: session.id, hasDraft: !!session.draft }
}

async function bindSession(orgId: string, wa: string, sessionId: string): Promise<void> {
  await dbQuery(
    `INSERT INTO whatsapp_guide_sessions (organization_id, wa_id, session_id, last_inbound_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (organization_id, wa_id)
     DO UPDATE SET session_id = EXCLUDED.session_id, last_inbound_at = now()`,
    [orgId, wa, sessionId],
  )
}

function formatReply(turn: GuideTurn): string {
  let text = turn.reply.replace(/\*\*(.+?)\*\*/g, '*$1*').trim()
  if (turn.draft && turn.status !== 'raised') {
    const c = COPY[turn.language]
    text += `\n\n— ${c.draftHeader} —\nTo: ${turn.draft.to}\nSubject: ${turn.draft.subject}\n\n${turn.draft.body}\n\n${c.draftHint}`
  }
  return text
}

export async function handleWhatsAppInbound(args: { orgId: string; msg: InboundWhatsApp }): Promise<void> {
  const { orgId, msg } = args
  const wa = msg.from
  const tag = `[whatsapp:guide] ${maskWa(wa)}`

  if (!(await claimMessage('telinfy', msg.messageId, wa))) {
    console.log(`${tag} duplicate ${msg.messageId} ignored`)
    return
  }

  let lang: GuideLang = detectLang(msg.text) ?? 'en'
  try {
    // Image without caption: start / continue bill flow with typed-value instructions.
    if (!msg.text && msg.hasImage) {
      const citizen = await findOrCreateCitizenByPhone({
        orgId,
        phoneRaw: wa,
        displayName: msg.name,
        channel: 'whatsapp',
      })
      const existing = await activeSessionId(orgId, wa)
      const turn = await handleGuideTurn({
        orgId,
        sessionId: existing?.id ?? null,
        language: existing ? null : ((citizen.preferred_language as GuideLang) ?? 'te'),
        message: 'Explain my electricity bill',
        confirmSend: false,
        citizenId: citizen.id,
        citizenName: citizen.display_name ?? msg.name,
        citizenPhone: citizen.phone_e164 ?? `+${wa}`,
        citizenEmail: citizen.email,
      })
      lang = turn.language
      await bindSession(orgId, wa, turn.session_id)
      const sent = await sendTurn(wa, turn, `${COPY[lang].billPhotoHint}\n\n`)
      if (!sent.ok) console.error(`${tag} send failed: ${sent.error}`)
      return
    }

    // Other media we can't read and no caption -> ask for text.
    if (!msg.text && !msg.location) {
      await sendWhatsAppText(wa, COPY[lang].media)
      return
    }

    const citizen = await findOrCreateCitizenByPhone({
      orgId,
      phoneRaw: wa,
      displayName: msg.name,
      channel: 'whatsapp',
    })

    // A tapped button arrives as its id or title; map it to what the website would send.
    const tapped = msg.text ? resolveTap(wa, msg.text) : null
    if (tapped) {
      console.log(`${tag} tapped choice`)
      msg.text = tapped
    }

    const reset = msg.text ? RESET_RE.test(msg.text) : false
    const existing = reset ? null : await activeSessionId(orgId, wa)
    const confirm = !!existing?.hasDraft && !!msg.text && CONFIRM_RE.test(msg.text)

    // Location pin with no text → treat as new-connection share when already in that flow,
    // otherwise pass location into the guide with a short prompt.
    const message =
      reset || confirm
        ? null
        : msg.text ||
          (msg.location ? 'New electricity connection' : null)

    const turn = await handleGuideTurn({
      orgId,
      sessionId: existing?.id ?? null,
      // Language is only chosen when a session starts; afterwards the guide follows the citizen's script.
      language: existing
        ? null
        : (detectLang(msg.text) ?? (citizen.preferred_language as GuideLang) ?? 'te'),
      message,
      confirmSend: confirm,
      citizenId: citizen.id,
      citizenName: citizen.display_name ?? msg.name,
      citizenPhone: citizen.phone_e164 ?? `+${wa}`,
      citizenEmail: citizen.email,
      location: msg.location ?? null,
    })
    lang = turn.language

    await bindSession(orgId, wa, turn.session_id)

    const sent = await sendTurn(wa, turn)
    if (!sent.ok) {
      console.error(`${tag} send failed: ${sent.error}`)
    } else {
      console.log(`${tag} replied (${sent.provider}) session=${turn.session_id.slice(0, 8)}`)
    }
  } catch (err) {
    if (err instanceof HttpError && err.status === 403) {
      console.warn(`${tag} blocked citizen — no reply`)
      return
    }
    console.error(`${tag} handler failed`, err)
    await sendWhatsAppText(wa, COPY[lang].error).catch(() => {})
  }
}
