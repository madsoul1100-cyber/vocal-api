/**
 * First-message shape + charge explanations from the KB (manager §4 / §5).
 */

import type { GuideLang } from '../guide/playbooks.js'
import { explainFromKb, matchKbRecord } from './kb.js'
import type { BillCharge, BillMonthPoint, BillReading } from './types.js'

function money(n: number, lang: GuideLang): string {
  const v = Math.round(n * 100) / 100
  return lang === 'te' || lang === 'hi' ? `₹${v}` : `Rs ${v}`
}

export function classifyCharges(charges: BillCharge[], lang: GuideLang, units: number | null, loadKw: number | null) {
  const energy: Array<{ charge: BillCharge; text: string }> = []
  const lump: Array<{ charge: BillCharge; title: string; amount: number }> = []
  const attention: Array<{ charge: BillCharge; text: string }> = []
  const explained: string[] = []

  for (const c of charges) {
    // Never present unclear OCR lines as fact (Issue 4)
    if (!c.clear || c.amount_inr == null) continue

    const ex = explainFromKb(c.label, c.amount_inr, lang, { units, loadKw })
    const rec = matchKbRecord(c.label)

    if (rec?.id === 'kb-energy-charges' || /energy/i.test(c.label)) {
      energy.push({ charge: c, text: ex.body })
      explained.push(`${ex.title}${c.amount_inr != null ? ` (${money(c.amount_inr, lang)})` : ''}: ${ex.body}`)
      continue
    }
    // Totals / payable lines are stated once at the top — don't spam
    if (rec?.id === 'kb-totals') continue
    // Zero advance is noise
    if (rec?.id === 'kb-advance-payment' && (c.amount_inr == null || c.amount_inr === 0)) continue
    // Zero-value lines clutter the first reply (Issue 6)
    if (c.amount_inr === 0) continue

    explained.push(`${ex.title}${c.amount_inr != null ? ` (${money(c.amount_inr, lang)})` : ''}: ${ex.body}`)

    if (ex.attention || ex.status === 'unverified' || ex.status === 'disabled' || ex.status === 'unknown' || ex.status === 'partial') {
      // Only call out non-zero attention items
      if ((c.amount_inr ?? 0) !== 0) attention.push({ charge: c, text: ex.body })
      continue
    }
    if (ex.lumpable && c.amount_inr != null) {
      lump.push({ charge: c, title: ex.title, amount: c.amount_inr })
      continue
    }
    if ((c.amount_inr ?? 0) !== 0) attention.push({ charge: c, text: ex.body })
  }

  return { energy, lump, attention, explained }
}

/** Manager §4 / Example A — 3–4 plain sentences; no charge dump (Issue 6). */
export function buildFirstBillReply(args: {
  reading: BillReading
  history: BillMonthPoint[]
  lang: GuideLang
}): string {
  const { reading, history, lang } = args
  const total = reading.total_inr
  const due = reading.due_date
  const units = reading.units
  const loadKw = reading.contracted_load_kw
  const period = reading.billing_period
  const { energy, lump, attention } = classifyCharges(reading.charges, lang, units, loadKw)

  const energyAmt = energy[0]?.charge.amount_inr
  const lumpSum = lump.reduce((s, x) => s + x.amount, 0)
  const residual =
    total != null && energyAmt != null ? Math.round((total - energyAmt) * 100) / 100 : lumpSum || null
  const parts: string[] = []

  if (lang === 'te') {
    parts.push(
      `${period ? period + ' బిల్లు' : 'ఈ నెల బిల్లు'} ${total != null ? money(total, lang) : 'స్పష్టం కాలేదు'}${due ? `, కట్టాల్సిన తేదీ ${due}` : ''}.`,
    )
    if (units != null && energyAmt != null) {
      parts.push(`ఈ నెల ${units} యూనిట్లు — వాటి ఛార్జీ ${money(energyAmt, lang)}.`)
    } else if (units != null) {
      parts.push(`యూనిట్లు: ${units}.`)
    }
    if (residual != null && residual > 0 && lump.length) {
      const names = lump.map((x) => x.title).join(', ')
      parts.push(`మిగతా ${money(residual, lang)} — ${names} కలిపి.`)
    } else if (residual != null && residual > 0) {
      parts.push(`మిగతా ${money(residual, lang)} ఇతర ఛార్జీలు.`)
    }
    parts.push('ఏదైనా ఛార్జీ వివరాలు కావాలంటే అడగండి.')
  } else if (lang === 'hi') {
    parts.push(
      `${period ? period + ' बिल' : 'इस महीने का बिल'} ${total != null ? money(total, lang) : 'साफ़ नहीं'}${due ? `, नियत तारीख ${due}` : ''}.`,
    )
    if (units != null && energyAmt != null) {
      parts.push(`इस महीने ${units} यूनिट — उनका शुल्क ${money(energyAmt, lang)}.`)
    } else if (units != null) {
      parts.push(`यूनिट: ${units}.`)
    }
    if (residual != null && residual > 0 && lump.length) {
      const names = lump.map((x) => x.title).join(', ')
      parts.push(`बाकी ${money(residual, lang)} — ${names} मिलाकर.`)
    } else if (residual != null && residual > 0) {
      parts.push(`बाकी ${money(residual, lang)} अन्य शुल्क.`)
    }
    parts.push('किसी शुल्क का विवरण चाहिए तो पूछें।')
  } else {
    parts.push(
      `${period ? `Your ${period} bill` : 'Your bill this month'} is ${total != null ? money(total, lang) : 'not clear'}${due ? `, due ${due}` : ''}.`,
    )
    if (units != null && energyAmt != null) {
      parts.push(`You used ${units} units — that charge is ${money(energyAmt, lang)}.`)
    } else if (units != null) {
      parts.push(`Units: ${units}.`)
    }
    if (residual != null && residual > 0 && lump.length) {
      const names = lump.map((x) => x.title).join(', ')
      parts.push(`The remaining ${money(residual, lang)} covers ${names}.`)
    } else if (residual != null && residual > 0) {
      parts.push(`The remaining ${money(residual, lang)} is other charges.`)
    }
    parts.push('Ask if you want any charge in detail.')
  }

  // Only flag non-zero items that need attention — never dump every line
  for (const a of attention.slice(0, 2)) {
    parts.push(a.text)
  }

  if (history.length >= 2) {
    const prev = history[history.length - 2]!
    const curr = history[history.length - 1]!
    const dUnits = curr.units - prev.units
    const dTotal = Math.round(curr.total_inr - prev.total_inr)
    if (lang === 'te') {
      parts.push(
        `${prev.period} నుంచి: యూనిట్లు ${dUnits >= 0 ? dUnits + ' ఎక్కువ' : Math.abs(dUnits) + ' తక్కువ'}, బిల్లు ${money(Math.abs(dTotal), lang)} ${dTotal >= 0 ? 'పెరిగింది' : 'తగ్గింది'}.`,
      )
    } else if (lang === 'hi') {
      parts.push(
        `${prev.period} से: यूनिट ${dUnits >= 0 ? dUnits + ' ज़्यादा' : Math.abs(dUnits) + ' कम'}, बिल ${money(Math.abs(dTotal), lang)} ${dTotal >= 0 ? 'बढ़ा' : 'घटा'}.`,
      )
    } else {
      parts.push(
        `From ${prev.period}: units ${dUnits >= 0 ? dUnits + ' more' : Math.abs(dUnits) + ' fewer'}, bill ${money(Math.abs(dTotal), lang)} ${dTotal >= 0 ? 'higher' : 'lower'}.`,
      )
    }
  }

  parts.push(
    lang === 'te'
      ? 'ఇది సమాచారం మాత్రమే — భరోసా ఫిర్యాదు ఫైల్ చేయదు.'
      : lang === 'hi'
        ? 'यह केवल जानकारी है — भरोसा शिकायत दर्ज नहीं करता।'
        : 'This is information only — Bharosa does not file a complaint from this flow.',
  )

  return parts.filter(Boolean).join('\n')
}

export function answerChargeQuestion(
  text: string,
  reading: BillReading | null,
  lang: GuideLang,
  resumeConfirm = false,
): string | null {
  const q =
    /(?:what|whats|what's|explain|tell\s*me|ఏంటి|ఏమిటి|क्या|मतलब).{0,40}(fixed|energy|duty|customer|cust|surcharge|arrears|acd|fsa|fca|subsidy|gruha|lpsc|dps|ఫిక్స్|ఎనర్జీ|డ్యూటీ|సర్.?ఛార్జ్|बकाया|फिक्स्ड|ऊर्जा)/i.test(
      text,
    ) ||
    /^(fixed|energy|duty|customer|lpsc|dps)\s*(charges?)?\??$/i.test(text.trim())
  if (!q) return null

  const pick =
    /fixed|ఫిక్స్|फिक्स्ड/i.test(text)
      ? 'FIXED CHARGES'
      : /energy|ఎనర్జీ|ऊर्जा|కరెంట్ ఛార్జ్/i.test(text)
        ? 'ENERGY CHARGES'
        : /duty|డ్యూటీ|ड्यूटी|\bed\b/i.test(text)
          ? 'ELECTRICITY DUTY'
          : /customer|cust|కస్టమర్|कस्टमर/i.test(text)
            ? 'CUSTOMER CHARGES'
            : /arrears|బకాయి|बकाया/i.test(text)
              ? 'ARREARS'
              : /acd/i.test(text)
                ? 'ACD DUE'
                : /fsa|fca/i.test(text)
                  ? 'FSA/FCA'
                  : /gruha|గృహ|गृह/i.test(text)
                    ? 'GRUHA JYOTHI'
                    : /subsidy|సబ్సిడీ|सब्सिडी/i.test(text)
                      ? 'SUBSIDY'
                      : /lpsc|dps|surcharge|సర్.?ఛార్జ్|सरचार्ज/i.test(text)
                        ? 'LPSC'
                        : null

  if (!pick) return null
  const fromBill = reading?.charges.find(
    (c) =>
      matchKbRecord(c.label)?.match_labels.some((m) => m.includes(pick.split(' ')[0]!)) ||
      canonicalizeIncludes(c.label, pick),
  )
  const amount = fromBill?.clear ? fromBill.amount_inr : fromBill?.amount_inr ?? null
  const ex = explainFromKb(pick, amount, lang, {
    units: reading?.units ?? null,
    loadKw: reading?.contracted_load_kw ?? null,
  })
  const resume =
    lang === 'te'
      ? '\n\nబిల్లు కొనసాగింపు: సరియైతే సాధారణంగా చెప్పండి, మార్పు ఉంటే విలువ టైప్ చేయండి.'
      : lang === 'hi'
        ? '\n\nबिल जारी: सही हो तो आम भाषा में कहें, बदलाव हो तो मान टाइप करें।'
        : '\n\nBack to your bill: say it looks right in normal words, or type the corrected value.'
  return `${ex.body}${resumeConfirm ? resume : ''}`
}

function canonicalizeIncludes(label: string, pick: string): boolean {
  return label.toUpperCase().includes(pick.split(' ')[0]!.toUpperCase())
}

/** Map internal keys → user-facing names (TC-04). */
export function userFacingField(key: string, lang: GuideLang): string {
  const k = key.toLowerCase().replace(/\s+/g, '_')
  const map: Record<string, Record<GuideLang, string>> = {
    units: { en: 'units', te: 'యూనిట్లు', hi: 'यूनिट' },
    total: { en: 'total', te: 'మొత్తం', hi: 'कुल' },
    total_inr: { en: 'total', te: 'మొత్తం', hi: 'कुल' },
    amount: { en: 'total', te: 'మొత్తం', hi: 'कुल' },
    period: { en: 'billing period', te: 'బిల్లింగ్ కాలం', hi: 'बिलिंग अवधि' },
    billing_period: { en: 'billing period', te: 'బిల్లింగ్ కాలం', hi: 'बिलिंग अवधि' },
    service: { en: 'service number', te: 'సర్వీస్ నంబర్', hi: 'सर्विस नंबर' },
    service_no: { en: 'service number', te: 'సర్వీస్ నంబర్', hi: 'सर्विस नंबर' },
    ukscno: { en: 'service number', te: 'సర్వీస్ నంబర్', hi: 'सर्विस नंबर' },
    due_date: { en: 'due date', te: 'గడువు', hi: 'नियत तारीख' },
    energy: { en: 'energy charges', te: 'ఎనర్జీ ఛార్జీ', hi: 'ऊर्जा शुल्क' },
    charges: { en: 'some charge lines', te: 'కొన్ని ఛార్జీ లైన్లు', hi: 'कुछ शुल्क पंक्तियाँ' },
  }
  return map[k]?.[lang] ?? key.replace(/_/g, ' ')
}
