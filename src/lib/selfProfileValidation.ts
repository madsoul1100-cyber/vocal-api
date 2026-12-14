/** Pure validation for staff self profile edits (no I/O, unit-tested). */

export const SELF_FULL_NAME_MAX = 200

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** Trim, collapse inner whitespace, reject empty / too long / control characters. */
export function validateFullName(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') return { ok: false, error: 'full_name is required' }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'full_name contains invalid characters' }
  const value = raw.replace(/\s+/g, ' ').trim()
  if (!value) return { ok: false, error: 'full_name cannot be empty' }
  if (value.length > SELF_FULL_NAME_MAX) {
    return { ok: false, error: `full_name must be at most ${SELF_FULL_NAME_MAX} characters` }
  }
  return { ok: true, value }
}

/**
 * Self profile PATCH body: only `full_name` may be changed. Phone and email are login
 * identifiers / OTP destinations, and role/active are admin-controlled, so any other
 * key is rejected explicitly instead of being silently ignored.
 */
export function parseSelfProfilePatch(body: unknown): ValidationResult<{ full_name: string }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'JSON body required' }
  }
  const keys = Object.keys(body as Record<string, unknown>)
  const extra = keys.filter((k) => k !== 'full_name')
  if (extra.length > 0) {
    return { ok: false, error: `Only full_name can be updated (not: ${extra.join(', ')})` }
  }
  const name = validateFullName((body as Record<string, unknown>).full_name)
  if (!name.ok) return name
  return { ok: true, value: { full_name: name.value } }
}
