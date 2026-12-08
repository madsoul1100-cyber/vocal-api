/**
 * Read electricity bill fields from a photo (vision) or pasted text.
 * Unclear fields are flagged — never guessed. Labels canonicalized via KB.
 */

import { allKnownLabels, canonicalizeLabel, matchKbRecord } from './kb.js'
import type { BillCharge, BillReading } from './types.js'

const OPENROUTER_BASE_URL = process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1'
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY ?? ''
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL ?? 'google/gemini-2.5-flash'
const OPENROUTER_VISION_MODEL = process.env.OPENROUTER_VISION_MODEL ?? OPENROUTER_MODEL

const KNOWN = allKnownLabels().join(', ')

/** Charge KB ids that are real line items (not totals / structural noise). */
const RECONCILE_CHARGE_IDS = new Set([
  'kb-energy-charges',
  'kb-fixed-charges',
  'kb-customer-charges',
  'kb-electricity-duty',
  'kb-ed-interest',
  'kb-fsa-fca',
  'kb-surcharge',
  'kb-dps',
  'kb-arrears',
  'kb-acd-due',
  'kb-acd-surcharges',
  'kb-int-on-acd',
  'kb-int-on-sd',
  'kb-true-up',
  'kb-addl-charges',
  'kb-loss-gain',
])

const SYSTEM = `You extract fields from a Telangana (India) TGSPDCL/TGNPDCL electricity bill photo or text.
Return ONLY valid JSON:
{
  "is_electricity_bill": boolean,
  "service_no": string|null,
  "usc_no": string|null,
  "all_service_numbers": string[],
  "consumer_name": string|null,
  "billing_period": string|null,
  "units": number|null,
  "total_inr": number|null,
  "due_date": string|null,
  "category": string|null,
  "contracted_load_kw": number|null,
  "discom": "TGSPDCL"|"TGNPDCL"|"unknown"|null,
  "charges": [{"label": string, "amount_inr": number|null, "clear": boolean}],
  "unclear_fields": string[],
  "photo_rotated": boolean,
  "notes": string|null
}
Rules:
- If blurry/rotated/unreadable, put fields in unclear_fields, set values null, set clear:false on those charges. NEVER guess.
- photo_rotated=true when the bill is sideways or upside-down.
- service_no: prefer SC NO / SERVICE CONNECTION NO / CONSUMER NO (typically ~10 digits). Do NOT prefer USC when SC is readable.
- usc_no: USC / UKSC / Unique Service number when printed (often 9 digits).
- all_service_numbers: every SC/USC/UKSC-looking number printed, exactly as digits.
- Prefer exact printed labels from this list when possible: ${KNOWN}
- Never invent ACD/BCD/RCD — copy the printed letters carefully.
- ELECTRICITY DUTY and ED INTEREST / EDINT are different lines.
- total_inr = BILL AMOUNT or NET BILL AMOUNT / TOTAL DUE as printed (prefer BILL AMOUNT if both).
- For charge lines you cannot read clearly: amount_inr null and clear false — do not invent plausible amounts.
- category like "1 Domestic" or "2B". contracted_load_kw from CONTRACTED LOAD.
- amounts are INR without commas.`

function emptyReading(partial?: Partial<BillReading>): BillReading {
  return {
    service_no: null,
    alt_service_nos: [],
    consumer_name: null,
    billing_period: null,
    units: null,
    total_inr: null,
    due_date: null,
    category: null,
    contracted_load_kw: null,
    discom: null,
    charges: [],
    unclear_fields: [],
    not_a_bill: false,
    photo_rotated: false,
    reconciliation_warning: null,
    raw_notes: null,
    ...partial,
  }
}

function asNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const n = Number(v.replace(/,/g, '').replace(/[^\d.-]/g, ''))
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** Parse a correction value without gluing "310 not 301" into 310301. */
export function parseCorrectionNumber(value: string): number | null {
  const t = value.trim()
  if (!t) return null
  const notPat = t.match(/(-?[\d,]+(?:\.\d+)?)\s*,?\s*(?:not|కాదు|नहीं)\b/i)
  if (notPat) return asNum(notPat[1])
  const first = t.match(/-?[\d,]+(?:\.\d+)?/)
  return first ? asNum(first[0]) : null
}

function asStr(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t ? t.slice(0, 120) : null
}

function parseCharges(raw: unknown): BillCharge[] {
  if (!Array.isArray(raw)) return []
  const out: BillCharge[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const labelRaw = asStr(r.label)
    if (!labelRaw) continue
    const label = canonicalizeLabel(labelRaw)
    const rec = matchKbRecord(label)
    const amount = asNum(r.amount_inr)
    const clear = r.clear !== false && amount != null
    out.push({
      label: (rec?.match_labels[0] ?? label).slice(0, 80),
      amount_inr: clear ? amount : amount != null && r.clear === false ? null : amount,
      clear,
      code: rec?.id,
    })
  }
  return out.slice(0, 24)
}

function collectAltNos(parsed: Record<string, unknown>, primary: string | null): string[] {
  const alts: string[] = []
  const usc = asStr(parsed.usc_no)
  if (usc) alts.push(usc)
  if (Array.isArray(parsed.all_service_numbers)) {
    for (const x of parsed.all_service_numbers) {
      const s = asStr(x)
      if (s) alts.push(s)
    }
  }
  return [...new Set(alts.filter((x) => x !== primary))]
}

/** Flag only genuine arithmetic disagreement (Issue 5). */
export function reconcileReading(reading: BillReading): BillReading {
  const next = { ...reading, charges: [...reading.charges], unclear_fields: [...reading.unclear_fields] }
  const known = next.charges.filter((c) => {
    if (!c.clear || c.amount_inr == null || c.amount_inr === 0) return false
    const id = matchKbRecord(c.label)?.id
    if (!id) return false
    if (id === 'kb-totals' || id === 'kb-advance-payment' || id === 'kb-subsidy' || id === 'kb-gruha-jyothi') return false
    return RECONCILE_CHARGE_IDS.has(id) || id.startsWith('kb-')
  })
  const energy = known.find((c) => matchKbRecord(c.label)?.id === 'kb-energy-charges')
  const credits = next.charges.filter(
    (c) => c.clear && c.amount_inr != null && /subsidy|gruha/i.test(c.label),
  )
  const positiveSum = known
    .filter((c) => !/subsidy|gruha/i.test(c.label))
    .reduce((s, c) => s + Math.abs(c.amount_inr!), 0)
  const creditSum = credits.reduce((s, c) => s + Math.abs(c.amount_inr!), 0)
  const sum = positiveSum - creditSum

  next.reconciliation_warning = null

  if (next.total_inr != null && energy?.amount_inr != null && energy.amount_inr > next.total_inr * 1.01) {
    // Energy alone above payable — almost always a misread; suppress presenting it as fact
    next.reconciliation_warning = `energy_${Math.round(energy.amount_inr)}_gt_total_${Math.round(next.total_inr)}`
    const idx = next.charges.findIndex((c) => matchKbRecord(c.label)?.id === 'kb-energy-charges')
    if (idx >= 0) {
      next.charges[idx] = { ...next.charges[idx]!, clear: false, amount_inr: null }
    }
    if (!next.unclear_fields.includes('energy')) next.unclear_fields.push('energy')
    return next
  }

  if (next.total_inr != null && known.length >= 2) {
    const diff = Math.abs(sum - next.total_inr)
    // Tight gate: only large absolute AND relative gaps (Issue 5 false positives)
    if (diff > Math.max(80, next.total_inr * 0.2)) {
      next.reconciliation_warning = `charge_sum_${Math.round(sum)}_vs_total_${Math.round(next.total_inr)}`
      if (!next.unclear_fields.includes('charges')) next.unclear_fields.push('charges')
    }
  }
  return next
}

export function parseBillOcrJson(parsed: Record<string, unknown>): BillReading {
  const isBill = parsed.is_electricity_bill !== false
  const unclear = Array.isArray(parsed.unclear_fields)
    ? parsed.unclear_fields
        .filter((x): x is string => typeof x === 'string')
        .map((s) => s.replace(/total_inr/g, 'total').slice(0, 40))
    : []
  const discomRaw = asStr(parsed.discom)
  const discom =
    discomRaw === 'TGSPDCL' || discomRaw === 'TGNPDCL' || discomRaw === 'unknown' ? discomRaw : null

  const serviceNo = asStr(parsed.service_no)
  const notes = asStr(parsed.notes)
  const rotated =
    parsed.photo_rotated === true ||
    /\b(rotat|sideways|upside|tilted|skew)/i.test(notes || '')

  let reading = emptyReading({
    not_a_bill: !isBill,
    service_no: serviceNo,
    alt_service_nos: collectAltNos(parsed, serviceNo),
    consumer_name: asStr(parsed.consumer_name),
    billing_period: asStr(parsed.billing_period),
    units: asNum(parsed.units),
    total_inr: asNum(parsed.total_inr),
    due_date: asStr(parsed.due_date),
    category: asStr(parsed.category),
    contracted_load_kw: asNum(parsed.contracted_load_kw),
    discom,
    charges: parseCharges(parsed.charges),
    unclear_fields: unclear,
    photo_rotated: rotated,
    raw_notes: notes,
  })

  for (const key of ['units', 'total'] as const) {
    const field = key === 'total' ? 'total_inr' : key
    if (reading[field] == null && isBill && !reading.unclear_fields.includes(key)) {
      reading.unclear_fields.push(key)
    }
  }
  reading = reconcileReading(reading)
  return reading
}

/**
 * Parse typed corrections / pasted bill lines without vision.
 */
export function parseBillTextFallback(text: string): BillReading | null {
  const t = text.trim()
  if (!t) return null
  const looksBill =
    /bill|units?|kwh|uksc|usc|sc\s*no|total|tgspdcl|tgnpdcl|energy\s*charg|బిల్లు|యూనిట్|बिल|यूनिट/i.test(t) ||
    /\d+\s*(?:units?|kwh)/i.test(t)
  if (!looksBill && !/\bunits?\s*[:=]?\s*\d+/i.test(t)) return null

  // Correction-only sentences are not new bills
  if (parseCorrectionMessage(t) && !/\b(energy\s*charg|fixed\s*charg|total\s*[:=]|bill\s*amount)/i.test(t)) {
    return null
  }

  const units =
    asNum(t.match(/\bunits?\s*[:=]?\s*([\d,.]+)/i)?.[1]) ??
    asNum(t.match(/([\d,.]+)\s*(?:units?|kwh)\b/i)?.[1])
  const total =
    asNum(t.match(/\b(?:bill\s*amount|net\s*bill\s*amount|amount\s*payable|total\s*due|total\s*amount\s*due)\s*[:=]?\s*(?:rs\.?|₹)?\s*([\d,.]+)/i)?.[1]) ??
    asNum(t.match(/\b(?:total|payable)\s*[:=]?\s*(?:rs\.?|₹)?\s*([\d,.]+)/i)?.[1]) ??
    asNum(t.match(/(?:rs\.?|₹)\s*([\d,.]+)\s*(?:total|payable)?/i)?.[1])
  // Prefer BILL AMOUNT over NET 0 when both printed
  const billAmount = asNum(t.match(/\bbill\s*amount\s*[:=]?\s*(?:rs\.?|₹)?\s*([\d,.]+)/i)?.[1])
  const totalFinal = billAmount != null && billAmount > 0 ? billAmount : total
  const period =
    asStr(t.match(/\b(?:period|month|billing)\s*[:=]?\s*([A-Za-z]{3,9}\s*\d{2,4}|\d{1,2}[\/\-]\d{4})/i)?.[1]) ??
    asStr(t.match(/\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})\b/i)?.[1])
  const service =
    asStr(t.match(/\b(?:sc\s*no|service\s*(?:no|number|connection))\s*[:=]?\s*([A-Za-z0-9\-\/]+)/i)?.[1])
  const usc =
    asStr(t.match(/\b(?:ukscno|uksc|usc\s*no\.?|usc)\s*[:=]?\s*([A-Za-z0-9\-\/]+)/i)?.[1])
  const category = asStr(t.match(/\b(?:cat(?:egory)?)\s*[:=]?\s*([^\n,;]{2,40})/i)?.[1])
  const load = asNum(t.match(/\b(?:contracted\s*load|load)\s*[:=]?\s*([\d,.]+)\s*k?w?/i)?.[1])
  const due = asStr(
    t.match(/\b(?:due\s*date|గడువు)\s*[:=]?\s*([0-9]{1,2}[\/\-][0-9]{1,2}[\/\-][0-9]{2,4}|\d{1,2}\s*\w+)/i)?.[1],
  )

  const charges: BillCharge[] = []
  const chargeRe =
    /(energy\s*charges?|fixed\s*charges?|electricity\s*duty|interest\s*on\s*ed|ed\s*interest|edint|customer\s*charges?|cust\.?\s*charges?|fsa\/?fca(?:\s*charges?)?|surcharge|arrears?(?:\s+after[^:\n]*)?|acd\s*due|acd\s*surcharges?|int\.?\s*on\s*acd|int\.?\s*on\s*sd|gruha\s*jyothi(?:\s*subsidy)?|subsidy|true-?up\s*charges?|addl\.?\s*charges?|loss\/?gain|lpsc|dps|delayed\s*payment\s*surcharge|gross\s*bill|net\s*current\s*bill|amount\s*payable|advance\s*payment)\s*[:=]?\s*(-)?\s*(?:rs\.?|₹)?\s*([\d,.]+)/gi
  let m: RegExpExecArray | null
  while ((m = chargeRe.exec(t))) {
    const label = canonicalizeLabel(m[1]!)
    const sign = m[2] === '-' ? -1 : 1
    const amount = asNum(m[3])
    charges.push({
      label: matchKbRecord(label)?.match_labels[0] ?? label,
      amount_inr: amount != null ? amount * sign : null,
      clear: true,
      code: matchKbRecord(label)?.id,
    })
  }

  if (units == null && totalFinal == null && !charges.length) return null

  const unclear: string[] = []
  if (units == null) unclear.push('units')
  if (totalFinal == null) unclear.push('total')

  return reconcileReading(
    emptyReading({
      service_no: service ?? usc,
      alt_service_nos: [service, usc].filter((x): x is string => !!x && x !== (service ?? usc)),
      billing_period: period,
      units,
      total_inr: totalFinal,
      due_date: due,
      category,
      contracted_load_kw: load,
      charges,
      unclear_fields: unclear,
      not_a_bill: false,
      raw_notes: 'parsed_from_text',
    }),
  )
}

export type CorrectionIntent = { field: string; value: string }

/** Robust correction parser — Issue 2. Never treats a multi-line bill paste as a correction. */
export function parseCorrectionMessage(text: string): CorrectionIntent | null {
  const t = text.trim()
  if (!t) return null
  // Full bill pastes / OCR dumps are not corrections
  if (t.length > 120 || (t.match(/\n/g) || []).length >= 2) return null
  if (looksLikeBillPaste(t)) return null

  const fixCmd = t.match(/^\s*fix\s+([a-z_ ]+?)\s*[:=]?\s*(.+)$/i)
  if (fixCmd) {
    return { field: normalizeCorrectionField(fixCmd[1]!), value: fixCmd[2]!.trim() }
  }

  // "service number is 111120611 not 111170611" / "service number 111120611, not …"
  const svc = t.match(
    /^\s*(?:service\s*(?:no\.?|number|num)?|usc(?:\s*no\.?)?|sc(?:\s*no\.?)?|uksc(?:\s*no\.?)?)\s*(?:should\s*be|is|are|=|:)?\s*([A-Za-z0-9]{6,})(?:\s*,?\s*(?:not|కాదు|नहीं)\s*[A-Za-z0-9]+)?\s*$/i,
  )
  if (svc) {
    return { field: 'service', value: svc[1]!.replace(/\s+/g, '') }
  }

  // "units 310 not 301" / "units should be 310" / "total is 16325"
  const fieldVal = t.match(
    /^\s*(units?|unit|total|amount|period|month|due(?:\s*date)?)\s*(?:should\s*be|is|are|=|:)?\s*(.+)$/i,
  )
  if (fieldVal) {
    return { field: normalizeCorrectionField(fieldVal[1]!), value: fieldVal[2]!.trim() }
  }

  return null
}

function normalizeCorrectionField(raw: string): string {
  const k = raw.toLowerCase().replace(/\s+/g, '_')
  if (/^units?$|^unit$/.test(k)) return 'units'
  if (/total|amount/.test(k)) return 'total'
  if (/period|month/.test(k)) return 'period'
  if (/due/.test(k)) return 'due'
  if (/service|usc|sc|uksc/.test(k)) return 'service'
  return k
}

/** True when the text looks like a pasted multi-line bill, not a question/correction. */
export function looksLikeBillPaste(text: string): boolean {
  const t = text.trim()
  if (t.length < 40) return false
  if ((t.match(/\n/g) || []).length >= 2 && /\bunits?\b/i.test(t)) return true
  const hits = [
    /energy\s*charg/i.test(t),
    /fixed\s*charg/i.test(t),
    /bill\s*amount|total\s*(due|amount)?/i.test(t),
    /\bunits?\b/i.test(t),
    /tgspdcl|tgnpdcl|electricity\s*bill/i.test(t),
  ].filter(Boolean).length
  return hits >= 2
}

async function callVisionOrText(
  userContent:
    | string
    | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>,
  useVision: boolean,
): Promise<{ ok: true; reading: BillReading } | { ok: false; error: string }> {
  if (!OPENROUTER_API_KEY) {
    return { ok: false, error: 'Bill reading is not configured (OPENROUTER_API_KEY missing)' }
  }
  const model = useVision ? OPENROUTER_VISION_MODEL : OPENROUTER_MODEL
  try {
    const response = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        'HTTP-Referer': 'https://bharosa.local',
        'X-Title': 'Bharosa Electricity Bill OCR',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: userContent },
        ],
        temperature: 0,
        max_tokens: 1400,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(useVision ? 45_000 : 25_000),
    })
    if (!response.ok) {
      const errText = await response.text()
      return { ok: false, error: `Bill OCR failed (${response.status}): ${errText.slice(0, 200)}` }
    }
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content
    if (!content) return { ok: false, error: 'Bill OCR returned empty response' }
    const parsed = JSON.parse(content) as Record<string, unknown>
    return { ok: true, reading: parseBillOcrJson(parsed) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Bill OCR failed' }
  }
}

export async function readBillFromImage(args: {
  buffer: Buffer
  mimetype: string
}): Promise<{ ok: true; reading: BillReading } | { ok: false; error: string }> {
  const mime = args.mimetype.toLowerCase().split(';')[0]?.trim() || 'image/jpeg'
  const safe = mime === 'image/jpg' ? 'image/jpeg' : mime
  if (!safe.startsWith('image/')) {
    return { ok: false, error: 'Please send a photo of the bill (image file).' }
  }
  const dataUrl = `data:${safe};base64,${args.buffer.toString('base64')}`
  return callVisionOrText(
    [
      {
        type: 'text',
        text: 'Extract the electricity bill fields. Prefer SC NO for service_no; also return usc_no and all_service_numbers. If rotated/blurry, set photo_rotated and mark unclear charges clear:false with null amounts — never guess.',
      },
      { type: 'image_url', image_url: { url: dataUrl } },
    ],
    true,
  )
}

export async function readBillFromText(
  text: string,
): Promise<{ ok: true; reading: BillReading } | { ok: false; error: string }> {
  const local = parseBillTextFallback(text)
  if (local && (local.units != null || local.total_inr != null || local.charges.length)) {
    return { ok: true, reading: local }
  }
  return callVisionOrText(`Bill text / typed values:\n\n${text.slice(0, 4000)}`, false)
}

/** Patch one field; keep every other confirmed value (TC-04 / Issue 2). */
export function applyBillCorrection(reading: BillReading, field: string, value: string): BillReading {
  const next: BillReading = {
    ...reading,
    charges: reading.charges.map((c) => ({ ...c })),
    unclear_fields: [...reading.unclear_fields],
    alt_service_nos: [...(reading.alt_service_nos || [])],
  }
  const key = field.toLowerCase().replace(/\s+/g, '_')
  const num = parseCorrectionNumber(value)
  if (key === 'units' || key === 'unit') {
    next.units = num
    next.unclear_fields = next.unclear_fields.filter((f) => f !== 'units')
  } else if (key === 'total' || key === 'total_inr' || key === 'amount') {
    next.total_inr = num
    next.unclear_fields = next.unclear_fields.filter((f) => f !== 'total' && f !== 'total_inr')
  } else if (key === 'period' || key === 'billing_period' || key === 'month') {
    // Strip trailing "not …" if present
    next.billing_period = value.replace(/\s*,?\s*(?:not|కాదు|नहीं)\s+.+$/i, '').trim().slice(0, 40) || null
    next.unclear_fields = next.unclear_fields.filter((f) => f !== 'billing_period' && f !== 'period')
  } else if (key === 'service' || key === 'service_no' || key === 'ukscno' || key === 'usc' || key === 'sc') {
    const prefer = value.match(/([A-Za-z0-9]{6,})/)?.[1] || value.replace(/\s*,?\s*(?:not|కాదు|नहीं)\s+.+$/i, '').trim()
    const cleaned = prefer.replace(/\s+/g, '')
    if (next.service_no && next.service_no !== cleaned) {
      next.alt_service_nos = [...new Set([...(next.alt_service_nos || []), next.service_no])]
    }
    next.service_no = cleaned.slice(0, 40) || null
    next.unclear_fields = next.unclear_fields.filter((f) => f !== 'service' && f !== 'service_no')
  } else if (key === 'due' || key === 'due_date') {
    next.due_date = value.replace(/\s*,?\s*(?:not|కాదు|नहीं)\s+.+$/i, '').trim().slice(0, 40) || null
  } else {
    const parts = value.split(/[=:]/)
    if (parts.length >= 2) {
      const label = canonicalizeLabel(parts[0]!.trim())
      const amount = parseCorrectionNumber(parts.slice(1).join(':'))
      const idx = next.charges.findIndex((c) => canonicalizeLabel(c.label) === label)
      if (idx >= 0) next.charges[idx] = { ...next.charges[idx]!, amount_inr: amount, clear: amount != null }
      else
        next.charges.push({
          label: matchKbRecord(label)?.match_labels[0] ?? label,
          amount_inr: amount,
          clear: amount != null,
        })
    }
  }
  next.reconciliation_warning = null
  return reconcileReading(next)
}
