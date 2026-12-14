/** Pure selection of orphaned profile-photo objects (no I/O, unit-tested). */

export type StoredProfileObject = { key: string; lastModified: Date }

/** `s3:org/...` and bare `org/...` refer to the same object. */
export function normalizePhotoKey(ref: string): string {
  const t = ref.trim()
  return t.startsWith('s3:') ? t.slice(3) : t
}

/**
 * Objects safe to delete: not referenced by any user AND older than `minAgeMs`.
 * The age guard protects an upload that is in flight (presigned and PUT, but
 * `/me/photo/complete` not called yet).
 */
export function selectOrphanProfilePhotos(
  stored: StoredProfileObject[],
  referencedRefs: Iterable<string>,
  now: Date,
  minAgeMs: number,
): StoredProfileObject[] {
  const referenced = new Set<string>()
  for (const ref of referencedRefs) if (ref) referenced.add(normalizePhotoKey(ref))
  return stored.filter(
    (o) => !referenced.has(o.key) && now.getTime() - o.lastModified.getTime() >= minAgeMs,
  )
}
