import type { Language } from './common.js'

/** Staff `?lang=`: only an explicit en/te counts. undefined means "as written", so existing callers see no change. */
export function optionalLanguage(v: unknown): Language | undefined {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return s === 'en' || s === 'te' ? s : undefined
}

/** A case's title or summary in `lang` from structured_facts_json ({title: {en, te}, summary: {en, te}}), else the stored text. */
export function factsText<T extends string | null>(facts: unknown, field: 'title' | 'summary', lang: Language | undefined, fallback: T): string | T {
  const byLang = lang && (facts as Record<string, Record<string, string> | undefined> | null)?.[field]
  return (byLang && byLang[lang]) || fallback
}
