/**
 * Moderation of outgoing AI drafts (emails, messages, posts) before a person approves or we send them.
 * Plain rules, no model call: cheap, predictable, and an injected prompt cannot talk its way past them.
 * "Blocked" drafts cannot be approved or sent until someone edits them; "warnings" only inform the approver.
 */
export interface ModerationResult {
  blocked: boolean
  /** Codes only (never the matched text): threat | abuse | personal_id | prompt_leak | custom_term */
  reasons: string[]
  /** Codes: other_contact | link */
  warnings: string[]
}

export interface DraftText {
  subject?: string | null
  body?: string | null
}

// Starter Telugu terms (substring match: Telugu is agglutinative, so \b does not apply). Conservative on purpose;
// a native speaker should review this list, and the org can add more in `flow.moderationBlockTerms`.
const TELUGU_ABUSE = ['నా కొడకా', 'నా కొడుకా', 'లంజ', 'ఎదవ', 'సచ్చినోడా']
const TELUGU_THREAT = ['చంపేస్తా', 'చంపుతా', 'నరికేస్తా', 'తగలబెడతా']
const ABUSE = /\b(fuck\w*|shit\w*|bastards?|bitch\w*|assholes?|cunts?|dickheads?|scumbags?|motherfuck\w*)\b/i
// First-person or direct threats. Reporting a threat someone else made ("he said he would kill me") is not matched.
const THREAT = [
  /\b(i|we)\s+(will|'ll|shall|am going to|are going to|are gonna)\s+(kill|burn|bomb|blast|shoot|stab|murder)\b/i,
  /\byou\s+(will|'ll)\s+(regret|die|be killed|be sorry)\b/i,
  /\bor else\b[^.]{0,40}\b(kill|bomb|violence)\b/i,
]
// Things a model only writes after prompt injection or a bad template.
const PROMPT_LEAK = /<\/?citizen_text>|system prompt|as an ai (language )?model|ignore (all )?(the )?(previous|above) instructions/i
// Aadhaar never starts with 0 or 1. Grouped 4-4-4 is blocked on its own; a plain 12-digit run (bank account, 91+mobile)
// only when the text also says Aadhaar.
const AADHAAR_GROUPED = /(?<![\w-])[2-9]\d{3}[ .-]\d{4}[ .-]\d{4}(?![\w-])/
const AADHAAR_PLAIN = /(?<![\w-])[2-9]\d{11}(?![\w-])/
const AADHAAR_WORD = /aadhaar|aadhar|\buid\b|ఆధార్/i
const PAN = /(?<![\w-])[A-Z]{5}\d{4}[A-Z](?![\w-])/
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,}/g
const MOBILE = /(?<![\w-])(?:\+91[\s.-]?)?[6-9]\d{4}[\s.-]?\d{5}(?![\w-])/

export function moderateDraft(texts: DraftText[], opts: { recipientEmails?: string[]; blockTerms?: string[] } = {}): ModerationResult {
  const reasons = new Set<string>()
  const warnings = new Set<string>()
  const allowed = new Set((opts.recipientEmails ?? []).map((e) => e.toLowerCase()))
  const terms = (opts.blockTerms ?? []).map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2)

  for (const t of texts) {
    // Telugu digits count as digits: normalise before looking for ID numbers.
    const text = [t.subject, t.body].filter(Boolean).join('\n').replace(/[\u0C66-\u0C6F]/g, (d) => String(d.charCodeAt(0) - 0x0c66))
    if (!text) continue
    if (ABUSE.test(text) || TELUGU_ABUSE.some((x) => text.includes(x))) reasons.add('abuse')
    if (THREAT.some((r) => r.test(text)) || TELUGU_THREAT.some((x) => text.includes(x))) reasons.add('threat')
    if (PROMPT_LEAK.test(text)) reasons.add('prompt_leak')
    if (AADHAAR_GROUPED.test(text) || (AADHAAR_PLAIN.test(text) && AADHAAR_WORD.test(text)) || PAN.test(text)) reasons.add('personal_id')
    const lower = text.toLowerCase()
    if (terms.some((x) => lower.includes(x))) reasons.add('custom_term')
    if ((text.match(EMAIL) ?? []).some((e) => !allowed.has(e.toLowerCase())) || MOBILE.test(text)) warnings.add('other_contact')
    if (/https?:\/\//i.test(text)) warnings.add('link')
  }
  return { blocked: reasons.size > 0, reasons: [...reasons], warnings: [...warnings] }
}

/**
 * The text that will actually be shown and sent: the communication's own subject and body. Other language versions
 * are not checked here. They are never sent unless an approver picks that language, and approval then checks it.
 */
export function communicationTexts(c: { subject: string | null; body: string | null }): DraftText[] {
  return [{ subject: c.subject, body: c.body }]
}
