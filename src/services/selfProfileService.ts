/**
 * Staff self-service profile: change own display name and profile photo.
 *
 * Open to every authenticated staff role (unlike PATCH /v2/workers/:id, which is
 * manager-only). The target user is ALWAYS the authenticated user; ids are never
 * taken from the request body. Phone / email / role / active are not editable here.
 */
import { createDbClient } from '@/lib/dbClient.js'
import { STAFF_PROFILE_IMAGE_MAX_BYTES as PROFILE_PHOTO_MAX_BYTES } from '@/types/staffDocuments.js'
import { isDefaultStaffProfilePath } from '@/constants/staffProfileDefaults.js'
import { formatUserResponse } from '@/services/authService.js'
import { parseSelfProfilePatch } from '@/lib/selfProfileValidation.js'
import {
  createStaffPresignedUploadUrl,
  deleteStaffStorageObject,
  inspectStaffS3Object,
  isValidStaffStoragePathForOrg,
  normalizeStaffStorageRef,
  PROFILE_IMAGE_MIMES,
  signedUrlForStaffStorage,
  verifyStaffStorageObject,
  type StaffPresignedUploadResult,
} from '@/services/staffStorageService.js'

export type SelfUser = {
  id: string
  organization_id: string
  full_name?: string | null
  image_url?: string | null
}

type Failure = { error: string; status: number }

/**
 * Signed URLs live for 1 h; reuse one for 10 min per photo so `GET /me` (called often)
 * does not re-sign on every call.
 */
const SIGNED_URL_CACHE_MS = 10 * 60_000
const signedUrlCache = new Map<string, { url: string; expiresAt: number }>()

/** Signed photo URL, or null when the user has no photo / signing fails. */
export async function profileImageUrlFor(
  user: Pick<SelfUser, 'image_url'>,
): Promise<string | null> {
  const ref = typeof user.image_url === 'string' ? user.image_url.trim() : ''
  if (!ref) return null
  const now = Date.now()
  const hit = signedUrlCache.get(ref)
  if (hit && hit.expiresAt > now) return hit.url
  const url = await signedUrlForStaffStorage(ref)
  if (url) {
    if (signedUrlCache.size >= 2000) signedUrlCache.clear()
    signedUrlCache.set(ref, { url, expiresAt: now + SIGNED_URL_CACHE_MS })
  }
  return url
}

/** `GET /auth/me` payload: the existing fields plus `profile_image_url`. */
export async function formatSelfUserResponse(user: Record<string, unknown>) {
  return {
    ...formatUserResponse(user),
    profile_image_url: await profileImageUrlFor(user as Pick<SelfUser, 'image_url'>),
  }
}

async function writeAudit(
  user: SelfUser,
  eventType: string,
  oldValue: Record<string, unknown>,
  newValue: Record<string, unknown>,
): Promise<void> {
  try {
    const { error } = await createDbClient().from('audit_logs').insert({
      organization_id: user.organization_id,
      event_type: eventType,
      entity_type: 'user',
      entity_id: user.id,
      actor_type: 'user',
      actor_user_id: user.id,
      old_value_json: oldValue,
      new_value_json: newValue,
    })
    // The query client reports failures through `error` instead of throwing.
    if (error) console.error('[selfProfile] audit insert failed', error)
  } catch (err) {
    // Auditing must never fail the user's edit.
    console.error('[selfProfile] audit insert failed', err)
  }
}

export async function updateOwnFullName(
  user: SelfUser,
  body: unknown,
): Promise<{ ok: true; full_name: string } | ({ ok: false } & Failure)> {
  const parsed = parseSelfProfilePatch(body)
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error }

  const { error } = await createDbClient()
    .from('users')
    .update({
      full_name: parsed.value.full_name,
      updated_at: new Date().toISOString(),
    })
    .eq('id', user.id)
    .eq('organization_id', user.organization_id)
  if (error) return { ok: false, status: 500, error: 'Could not update profile' }

  await writeAudit(
    user,
    'staff_profile_self_updated',
    { full_name: user.full_name ?? null },
    { full_name: parsed.value.full_name },
  )
  return { ok: true, full_name: parsed.value.full_name }
}

export async function issueOwnPhotoUploadUrl(
  user: SelfUser,
  input: { file_name: string; mime_type: string; file_size_bytes: number },
): Promise<StaffPresignedUploadResult | Failure> {
  // A missing/NaN size would slip past the `< 1 || > max` range check downstream.
  if (!Number.isInteger(input.file_size_bytes) || input.file_size_bytes < 1) {
    return { status: 400, error: 'file_size_bytes must be a positive integer' }
  }
  const issued = await createStaffPresignedUploadUrl({
    orgId: user.organization_id,
    kind: 'profile',
    file_name: input.file_name,
    mime_type: input.mime_type,
    file_size_bytes: input.file_size_bytes,
  })
  if ('error' in issued) {
    return {
      error: issued.error,
      status: issued.code === 'storage_unconfigured' ? 503 : 400,
    }
  }
  return issued
}

/**
 * Stricter than `isValidStaffStoragePathForOrg`: that check lets `/` and `..` through
 * in the filename part, which a path-based reader could resolve to another file
 * (e.g. a KYC document). A self-uploaded photo key has no path separators after the
 * profile prefix.
 */
export function isSafeOwnPhotoPath(storagePath: string, orgId: string): boolean {
  if (storagePath.includes('..') || storagePath.includes('\\')) return false
  const prefix = `org/${orgId}/staff/profile/`
  const key = storagePath.startsWith('s3:') ? storagePath.slice(3) : storagePath
  if (!key.startsWith(prefix)) return false
  return !key.slice(prefix.length).includes('/')
}

/** Both spellings of one stored object (`s3:<key>` and the bare key) for DB lookups. */
function refForms(path: string): string[] {
  const canonical = normalizeStaffStorageRef(path)
  return [canonical, canonical.slice(3)]
}

/**
 * Delete the photo this user just replaced so it does not linger in storage.
 * Best-effort: never fails the edit. Only touches this org's own profile-photo keys,
 * never the shared default placeholder or a photo another user still references.
 */
async function removeReplacedPhoto(user: SelfUser, newPath: string): Promise<void> {
  const old = typeof user.image_url === 'string' ? user.image_url.trim() : ''
  if (!old || normalizeStaffStorageRef(old) === normalizeStaffStorageRef(newPath)) return
  if (isDefaultStaffProfilePath(old)) return
  if (!isSafeOwnPhotoPath(old, user.organization_id)) return
  try {
    const { data: others } = await createDbClient()
      .from('users')
      .select('id')
      .in('image_url', refForms(old))
      .neq('id', user.id)
      .limit(1)
    if (others && others.length > 0) return
    await deleteStaffStorageObject(old)
  } catch (err) {
    console.error('[selfProfile] could not delete replaced photo', err)
  }
}

export async function completeOwnPhotoUpload(
  user: SelfUser,
  input: { storage_path: string },
): Promise<
  { ok: true; image_url: string; profile_image_url: string | null } | ({ ok: false } & Failure)
> {
  const rawPath = input.storage_path?.trim()
  if (!rawPath) return { ok: false, status: 400, error: 'storage_path required' }
  // One canonical spelling (`s3:<key>`): a bare key must not alias an existing photo.
  const storage_path = normalizeStaffStorageRef(rawPath)
  if (!isValidStaffStoragePathForOrg(storage_path, user.organization_id, 'profile')) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid storage_path for profile upload',
    }
  }
  if (!isSafeOwnPhotoPath(storage_path, user.organization_id)) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid storage_path for profile upload',
    }
  }

  // Do not let one user adopt a photo that already belongs to someone else.
  const { data: owners, error: ownerErr } = await createDbClient()
    .from('users')
    .select('id')
    .in('image_url', refForms(storage_path))
    .neq('id', user.id)
    .limit(1)
  if (ownerErr) return { ok: false, status: 500, error: 'Could not update profile photo' }
  if (owners && owners.length > 0) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid storage_path for profile upload',
    }
  }

  if (!(await verifyStaffStorageObject(storage_path))) {
    return {
      ok: false,
      status: 400,
      error: 'File not found in storage — upload may have failed',
    }
  }

  // S3: check what was actually stored (the presign pinned type/length; this is defence in depth).
  const stored = await inspectStaffS3Object(storage_path)
  if (
    stored &&
    (!PROFILE_IMAGE_MIMES.has(stored.contentType) ||
      stored.size < 1 ||
      stored.size > PROFILE_PHOTO_MAX_BYTES)
  ) {
    return {
      ok: false,
      status: 400,
      error: 'Uploaded file is not an allowed profile image',
    }
  }

  const { error } = await createDbClient()
    .from('users')
    .update({ image_url: storage_path, updated_at: new Date().toISOString() })
    .eq('id', user.id)
    .eq('organization_id', user.organization_id)
  if (error) return { ok: false, status: 500, error: 'Could not update profile photo' }

  await removeReplacedPhoto(user, storage_path)

  await writeAudit(
    user,
    'staff_profile_photo_self_updated',
    { image_url: user.image_url ?? null },
    { image_url: storage_path },
  )
  return {
    ok: true,
    image_url: storage_path,
    profile_image_url: await signedUrlForStaffStorage(storage_path),
  }
}
