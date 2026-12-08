/**
 * Usage summary + next-bill estimate from bills the user actually supplied.
 * Forecast uses a labelled recent-average only — never invents tariff rates.
 */

import type { GuideLang } from '../guide/playbooks.js'
import type { BillEstimate, BillMonthPoint, BillReading } from './types.js'

/** Need at least this many confirmed months before a labelled estimate. */
export const MIN_HISTORY_FOR_ESTIMATE = 3

/**
 * Labelled estimate is ON by default (challenge #13).
 * Set ELECTRICITY_BILL_FORECAST_ENABLED=0 to withhold.
 */
export function forecastEnabled(): boolean {
  const v = process.env.ELECTRICITY_BILL_FORECAST_ENABLED
  if (v === '0' || v === 'false') return false
  return true
}

export function normalizeServiceNo(raw: string | null | undefined): string | null {
  if (!raw) return null
  const digits = raw.replace(/\D/g, '')
  return digits.length >= 6 ? digits : raw.replace(/\s+/g, '').toUpperCase() || null
}

/** All normalized IDs known for a reading (SC + USC / alts). */
export function readingServiceIds(reading: Pick<BillReading, 'service_no'> & { alt_service_nos?: string[] | null }): string[] {
  const ids = [normalizeServiceNo(reading.service_no), ...(reading.alt_service_nos || []).map(normalizeServiceNo)]
  return [...new Set(ids.filter((x): x is string => !!x))]
}

function hamming(a: string, b: string): number {
  if (a.length !== b.length) return Math.max(a.length, b.length)
  let d = 0
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++
  return d
}

/**
 * Compare connection identity across bills.
 * - same: any ID overlaps (SC matched USC, etc.)
 * - near: one-digit typo / same length Hamming ≤ 2 — ask user
 * - different: clearly different accounts
 * - unknown: missing IDs on one side — allow merge, do not invent
 */
export function compareServiceIdentity(
  existingIds: string[],
  incomingIds: string[],
): 'same' | 'near' | 'different' | 'unknown' {
  const a = existingIds.filter(Boolean)
  const b = incomingIds.filter(Boolean)
  if (!a.length || !b.length) return 'unknown'
  for (const x of a) if (b.includes(x)) return 'same'
  // Suffix / containment (SC embedded in a longer misread)
  for (const x of a) {
    for (const y of b) {
      if (x.length >= 8 && y.length >= 8 && (x.endsWith(y) || y.endsWith(x) || x.includes(y) || y.includes(x))) {
        return 'same'
      }
    }
  }
  let best = Infinity
  for (const x of a) {
    for (const y of b) {
      if (Math.abs(x.length - y.length) > 1) continue
      best = Math.min(best, hamming(x, y))
    }
  }
  if (best <= 2) return 'near'
  return 'different'
}

export function readingToHistoryPoint(reading: BillReading): BillMonthPoint | null {
  if (reading.units == null || reading.total_inr == null) return null
  if (!Number.isFinite(reading.units) || !Number.isFinite(reading.total_inr)) return null
  const period = (reading.billing_period || 'This bill').trim().slice(0, 40)
  const ids = readingServiceIds(reading)
  return {
    period,
    units: reading.units,
    total_inr: reading.total_inr,
    service_no: ids[0] ?? normalizeServiceNo(reading.service_no),
  }
}

export type HistoryMergeResult =
  | { ok: true; history: BillMonthPoint[]; service_no: string | null }
  | { ok: false; reason: 'different_service' | 'near_service'; existing: string; incoming: string }

export function mergeHistoryForService(
  existing: BillMonthPoint[],
  activeService: string | null,
  point: BillMonthPoint,
  incomingAlts: string[] = [],
): HistoryMergeResult {
  const incomingIds = [...new Set([point.service_no, ...incomingAlts.map(normalizeServiceNo)].filter((x): x is string => !!x))]
  const histIds = [
    ...new Set(
      [activeService, ...existing.map((h) => h.service_no)].filter((x): x is string => !!x).map((x) => normalizeServiceNo(x) || x),
    ),
  ]
  const cmp = compareServiceIdentity(histIds, incomingIds)
  if (cmp === 'different') {
    return {
      ok: false,
      reason: 'different_service',
      existing: histIds[0]!,
      incoming: incomingIds[0]!,
    }
  }
  if (cmp === 'near') {
    return {
      ok: false,
      reason: 'near_service',
      existing: histIds[0]!,
      incoming: incomingIds[0]!,
    }
  }
  const histSvc = histIds[0] ?? activeService
  // Prefer existing canonical service so a USC misread does not rename the thread
  const canonical = histSvc ?? incomingIds[0] ?? null
  const key = `${canonical ?? ''}::${point.period.toLowerCase()}`
  const without = existing.filter((p) => `${p.service_no ?? ''}::${p.period.toLowerCase()}` !== key)
  return {
    ok: true,
    history: [...without, { ...point, service_no: canonical }].slice(-12),
    service_no: canonical,
  }
}

/** Force-merge using the active history service (user confirmed same connection). */
export function forceMergeSameConnection(
  existing: BillMonthPoint[],
  activeService: string | null,
  point: BillMonthPoint,
): { history: BillMonthPoint[]; service_no: string | null } {
  const canonical = activeService ?? point.service_no
  const keyed = { ...point, service_no: canonical }
  const key = `${canonical ?? ''}::${keyed.period.toLowerCase()}`
  const without = existing.filter((p) => `${p.service_no ?? ''}::${p.period.toLowerCase()}` !== key)
  return { history: [...without, keyed].slice(-12), service_no: canonical }
}

/** @deprecated prefer mergeHistoryForService */
export function mergeHistory(existing: BillMonthPoint[], point: BillMonthPoint): BillMonthPoint[] {
  const r = mergeHistoryForService(existing, null, point)
  return r.ok ? r.history : existing
}

export function usageChangeSentence(history: BillMonthPoint[], lang: GuideLang): string {
  if (history.length < 2) {
    return lang === 'te'
      ? 'ఇప్పటివరకు ఒక బిల్లు మాత్రమే ఉంది. వాడకం పోలికకు మునుపటి బిల్లులు కూడా పంపండి.'
      : lang === 'hi'
        ? 'अभी सिर्फ़ एक बिल है। इस्तेमाल की तुलना के लिए पिछले बिल भी भेजें।'
        : 'Only one bill is available so far. Send previous bills if you want a usage comparison.'
  }
  const prev = history[history.length - 2]!
  const curr = history[history.length - 1]!
  const delta = curr.units - prev.units
  if (delta === 0) {
    return lang === 'te'
      ? `మీరు గత నెలలా ${curr.units} యూనిట్లు వాడారు.`
      : lang === 'hi'
        ? `आपने पिछले महीने जितनी ही ${curr.units} यूनिट इस्तेमाल की।`
        : `You used the same ${curr.units} units as last month.`
  }
  if (delta > 0) {
    return lang === 'te'
      ? `మీరు ఈ నెల ${curr.units} యూనిట్లు వాడారు — గత నెల కంటే ${delta} ఎక్కువ.`
      : lang === 'hi'
        ? `आपने इस महीने ${curr.units} यूनिट इस्तेमाल की — पिछले महीने से ${delta} ज़्यादा।`
        : `You used ${curr.units} units this month, ${delta} more than last month.`
  }
  const less = Math.abs(delta)
  return lang === 'te'
    ? `మీరు ఈ నెల ${curr.units} యూనిట్లు వాడారు — గత నెల కంటే ${less} తక్కువ.`
    : lang === 'hi'
      ? `आपने इस महीने ${curr.units} यूनिट इस्तेमाल की — पिछले महीने से ${less} कम।`
      : `You used ${curr.units} units this month, ${less} fewer than last month.`
}

/** Multi-month comparison blurb (manager Example B style). */
export function multiMonthSummary(history: BillMonthPoint[], lang: GuideLang): string {
  if (history.length < 2) return ''
  const lines = history.map((h) => `${h.period}: ${h.units} units — Rs ${Math.round(h.total_inr)}`).join('; ')
  const peak = history.reduce((a, b) => (b.units > a.units ? b : a))
  if (lang === 'te') {
    return `మీ బిల్లులు: ${lines}. అత్యధిక వాడకం ${peak.period} (${peak.units} యూనిట్లు).`
  }
  if (lang === 'hi') {
    return `आपके बिल: ${lines}. सबसे ज़्यादा इस्तेमाल ${peak.period} (${peak.units} यूनिट)।`
  }
  return `Your bills: ${lines}. Highest usage was ${peak.period} (${peak.units} units).`
}

export function chartAscii(history: BillMonthPoint[]): string {
  if (!history.length) return ''
  const max = Math.max(...history.map((h) => h.units), 1)
  return history
    .map((h) => {
      const bars = Math.max(1, Math.round((h.units / max) * 12))
      return `${h.period}: ${'▓'.repeat(bars)} ${h.units} units (Rs ${Math.round(h.total_inr)})`
    })
    .join('\n')
}

/**
 * Labelled next-bill estimate from the user's own recent bills (no tariff invention).
 * Range = min..max of recent totals (transparent uncertainty).
 */
export function estimateNextBill(history: BillMonthPoint[]): BillEstimate | null {
  if (!forecastEnabled()) return null
  if (history.length < MIN_HISTORY_FOR_ESTIMATE) return null
  const recent = history.slice(-6)
  const totals = recent.map((h) => h.total_inr).filter((n) => Number.isFinite(n) && n > 0)
  const units = recent.map((h) => h.units).filter((n) => Number.isFinite(n) && n > 0)
  if (totals.length < MIN_HISTORY_FOR_ESTIMATE) return null
  const low = Math.floor(Math.min(...totals))
  const high = Math.ceil(Math.max(...totals))
  const avgUnits = units.length ? Math.round(units.reduce((a, b) => a + b, 0) / units.length) : null
  return {
    low_inr: low,
    high_inr: high,
    avg_units: avgUnits,
    basis_months: totals.length,
    labelled: true,
    method_note: 'recent_bill_range',
  }
}

export function estimateSentence(estimate: BillEstimate | null, lang: GuideLang, history: BillMonthPoint[] = []): string {
  if (!forecastEnabled()) {
    if (history.length) {
      const lines = history.map((h) => `${h.period}: ${h.units} u / Rs ${Math.round(h.total_inr)}`).join('; ')
      return lang === 'te'
        ? `గత బిల్లులు: ${lines}. తదుపరి బిల్లు అంచనా ప్రస్తుతం ఆపి ఉంది.`
        : lang === 'hi'
          ? `पिछले बिल: ${lines}. अगले बिल का अनुमान अभी बंद है।`
          : `Past bills: ${lines}. Next-bill estimate is currently turned off.`
    }
    return lang === 'te'
      ? 'తదుపరి బిల్లు అంచనా ఇంకా చెప్పలేను. మునుపటి బిల్లులు పంపండి.'
      : lang === 'hi'
        ? 'अगले बिल का अनुमान अभी नहीं। कृपया पिछले बिल भेजें।'
        : 'I cannot estimate the next bill yet. Please send your previous bills.'
  }
  if (!estimate) {
    if (history.length < MIN_HISTORY_FOR_ESTIMATE) {
      return lang === 'te'
        ? `అంచనాకు కనీసం ${MIN_HISTORY_FOR_ESTIMATE} నెలల బిల్లులు కావాలి — ఇంకా ${history.length} ఉన్నాయి. మరిన్ని పంపండి.`
        : lang === 'hi'
          ? `अनुमान के लिए कम से कम ${MIN_HISTORY_FOR_ESTIMATE} महीने के बिल चाहिए — अभी ${history.length} हैं। और भेजें।`
          : `I need at least ${MIN_HISTORY_FOR_ESTIMATE} months of bills for an estimate — I have ${history.length} so far. Send more.`
    }
    return lang === 'te'
      ? 'తదుపరి బిల్లు అంచనా ఇంకా చెప్పలేను.'
      : lang === 'hi'
        ? 'अगले बिल का अनुमान अभी नहीं।'
        : 'I cannot estimate the next bill yet.'
  }
  const low = Math.round(estimate.low_inr)
  const high = Math.round(estimate.high_inr)
  const unitsBit =
    estimate.avg_units != null
      ? lang === 'te'
        ? ` సగటు వాడకం ~${estimate.avg_units} యూనిట్లు.`
        : lang === 'hi'
          ? ` औसत इस्तेमाल ~${estimate.avg_units} यूनिट।`
          : ` Average use ~${estimate.avg_units} units.`
      : ''
  if (lang === 'te') {
    return `తదుపరి బిల్లు అంచనా: Rs ${low} – Rs ${high}.${unitsBit} ఇది మీ గత ${estimate.basis_months} బిల్లుల కనిష్ట–గరిష్టం — అధికారిక బిల్లు కాదు, సీజనల్ అంచనా కాదు.`
  }
  if (lang === 'hi') {
    return `अगले बिल का अनुमान: Rs ${low} – Rs ${high}.${unitsBit} यह आपके पिछले ${estimate.basis_months} बिलों का न्यून–अधिक है — आधिकारिक बिल नहीं, मौसमी पूर्वानुमान नहीं।`
  }
  return `Next-bill estimate: Rs ${low} – Rs ${high}.${unitsBit} This is the min–max of your last ${estimate.basis_months} bills for this connection — not an official bill, and not a seasonal forecast.`
}
