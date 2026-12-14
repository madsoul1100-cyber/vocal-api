import { dbQuery } from '@/lib/db.js'
import { postFlowMessage } from './orchestrator.js'

/** Is this an AI-flow ticket? Only those get thread messages and support-alert escalations from the delivery sweeps. */
export async function isAiTicket(ticketId: string): Promise<boolean> {
  const r = await dbQuery<{ flow: string }>(`SELECT flow FROM tickets WHERE id = $1`, [ticketId])
  return r.rows[0]?.flow === 'ai'
}

type Trouble = 'bounce' | 'silent_escalated' | 'silent_support'

const MSG: Record<Trouble, { en: (o: string) => string; te: (o: string) => string }> = {
  bounce: {
    en: (o) => `Our email to ${o} could not be delivered. Customer support has been told. They will fix the contact and send it again. You do not need to do anything.`,
    te: (o) => `${o}కు మా ఇమెయిల్ చేరలేదు. కస్టమర్ సపోర్ట్‌కు తెలియజేశాము. వారు సంప్రదింపు వివరాలు సరిచేసి మళ్లీ పంపుతారు. మీరు ఏమీ చేయనవసరం లేదు.`,
  },
  silent_escalated: {
    en: (o) => `${o} has not replied after our follow-ups. We wrote a note to a more senior officer. Please open the case and approve it so we can send it.`,
    te: (o) => `మా ఫాలో-అప్‌ల తర్వాత కూడా ${o} నుండి సమాధానం రాలేదు. ఉన్నతాధికారికి లేఖ సిద్ధం చేశాము. పంపడానికి దయచేసి కేసును తెరిచి ఆమోదించండి.`,
  },
  silent_support: {
    en: (o) => `${o} has not replied after our follow-ups and we have no senior contact to write to. Customer support has been told and will decide the next step.`,
    te: (o) => `మా ఫాలో-అప్‌ల తర్వాత కూడా ${o} నుండి సమాధానం రాలేదు, రాయడానికి ఉన్నతాధికారి వివరాలు లేవు. కస్టమర్ సపోర్ట్‌కు తెలియజేశాము, వారు తదుపరి చర్య నిర్ణయిస్తారు.`,
  },
}

/** Tell the citizen, in their language, what is happening with the authority email. Never throws. */
export async function tellCitizenAuthorityTrouble(orgId: string, ticketId: string, kind: Trouble, office: string | null): Promise<void> {
  try {
    const t = await dbQuery<{ language: string | null }>(`SELECT language FROM tickets WHERE id = $1`, [ticketId])
    const lang = t.rows[0]?.language === 'en' ? 'en' : 'te'
    const who = office?.trim() || (lang === 'en' ? 'the authority' : 'సంబంధిత అధికారి')
    await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'tracker', body: MSG[kind][lang](who), language: lang })
  } catch (err) {
    console.error('[aiflow] could not tell the citizen about the authority email:', err instanceof Error ? err.message : err)
  }
}
