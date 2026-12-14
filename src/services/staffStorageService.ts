/**
 * Staff profile photo + KYC document storage.
 * S3 only (Floci locally). Refs are stored as `s3:<key>`; bare keys are treated as S3 keys.
 */

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_STAFF_PROFILE_STORAGE_PATH,
  isDefaultStaffProfilePath,
} from '@/constants/staffProfileDefaults.js'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { buildAwsClientConfig, toPublicPresignedUrl } from '@/lib/awsClientConfig.js'
import {
  STAFF_KYC_FILE_MAX_BYTES,
  STAFF_PROFILE_IMAGE_MAX_BYTES,
  type StaffKycDocument,
} from '@/types/staffDocuments.js'

const SIGNED_URL_TTL_SECONDS = 60 * 60
/** Presigned PUT TTL for browser direct upload (profile / KYC). */
export const STAFF_UPLOAD_URL_TTL_SECONDS = 15 * 60

export type StaffUploadKind = 'profile' | 'kyc'

export interface StaffPresignedUploadResult {
  upload_url: string
  storage_path: string
  method: 'PUT'
  headers: Record<string, string>
  expires_in: number
  kind: StaffUploadKind
  storage_backend: 's3'
  cors_required?: boolean
  cors_setup_doc?: string
}

const IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/gif',
])

/** Profile photos: formats every client can render (HEIC/HEIF/GIF stay KYC-only). */
export const PROFILE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp'])

const KYC_MIMES = new Set([
  ...IMAGE_MIMES,
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
])

function extFromMime(mime: string): string {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/heic': 'heic',
    'image/heif': 'heif',
    'image/gif': 'gif',
    'application/pdf': 'pdf',
  }
  return map[mime] ?? mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '').slice(0, 8) ?? 'bin'
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file'
}

function isS3Configured(): boolean {
  return !!(process.env.AWS_S3_BUCKET?.trim() && process.env.AWS_REGION?.trim())
}

function s3Client(): S3Client {
  return new S3Client(buildAwsClientConfig(process.env.AWS_REGION))
}

export function staffStoragePathPrefix(orgId: string, kind: StaffUploadKind): string {
  return `org/${orgId}/staff/${kind}/`
}

export function buildStaffObjectKey(
  orgId: string,
  kind: StaffUploadKind,
  mime: string,
  originalName: string,
): string {
  const uuid = crypto.randomUUID()
  const ext = extFromMime(mime)
  const safe = sanitizeFilename(originalName)
  return `org/${orgId}/staff/${kind}/${uuid}.${ext}--${safe}`
}

async function uploadToS3(
  key: string,
  body: Buffer,
  mime: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isS3Configured()) return { ok: false, error: S3_NOT_CONFIGURED }
  const bucket = process.env.AWS_S3_BUCKET!
  try {
    await s3Client().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: mime,
      }),
    )
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'S3 upload failed'
    return { ok: false, error: msg }
  }
}

/** Storage ref stored in the DB for an S3 object key. */
export function storageRef(key: string): string {
  return `s3:${key}`
}

/** Normalize DB paths so S3-backed refs always include the `s3:` prefix. */
export function normalizeStaffStorageRef(ref: string): string {
  const trimmed = ref.trim()
  if (!trimmed) return storageRef(DEFAULT_STAFF_PROFILE_STORAGE_PATH)
  return trimmed.startsWith('s3:') ? trimmed : `s3:${trimmed}`
}

export function resolveStaffProfileStoragePath(imageUrl: string | null | undefined): string {
  const trimmed = typeof imageUrl === 'string' ? imageUrl.trim() : ''
  return normalizeStaffStorageRef(trimmed || DEFAULT_STAFF_PROFILE_STORAGE_PATH)
}

function parseStorageRef(ref: string): { key: string } {
  return { key: normalizeStaffStorageRef(ref).slice(3) }
}

const S3_NOT_CONFIGURED = 'S3 storage is not configured (set AWS_S3_BUCKET and AWS_REGION)'

export async function uploadStaffProfileImage(args: {
  orgId: string
  buffer: Buffer
  mime: string
  originalName: string
}): Promise<{ storage_path: string } | { error: string }> {
  if (!PROFILE_IMAGE_MIMES.has(args.mime)) {
    return { error: 'Profile image must be JPEG, PNG, or WebP' }
  }
  if (args.buffer.length > STAFF_PROFILE_IMAGE_MAX_BYTES) {
    return { error: 'Profile image must be under 5 MB' }
  }

  const key = buildStaffObjectKey(args.orgId, 'profile', args.mime, args.originalName)
  const up = await uploadToS3(key, args.buffer, args.mime)
  if (!up.ok) return { error: up.error }
  return { storage_path: storageRef(key) }
}

export async function uploadStaffKycDocument(args: {
  orgId: string
  buffer: Buffer
  mime: string
  originalName: string
}): Promise<StaffKycDocument | { error: string }> {
  let mime = args.mime === 'application/octet-stream' ? 'application/pdf' : args.mime
  const lowerName = args.originalName.toLowerCase()
  if (mime === 'application/octet-stream') {
    if (lowerName.endsWith('.pdf')) mime = 'application/pdf'
    else if (lowerName.endsWith('.doc')) mime = 'application/msword'
    else if (lowerName.endsWith('.docx')) {
      mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    }
  }
  if (!KYC_MIMES.has(mime)) {
    return { error: `File type not allowed: ${args.mime}. Use PDF, Word, or images.` }
  }
  if (args.buffer.length > STAFF_KYC_FILE_MAX_BYTES) {
    return { error: 'Each KYC document must be under 20 MB' }
  }

  const key = buildStaffObjectKey(args.orgId, 'kyc', mime, args.originalName)
  const up = await uploadToS3(key, args.buffer, mime)
  if (!up.ok) return { error: up.error }

  return {
    storage_path: storageRef(key),
    file_name: args.originalName,
    mime_type: mime,
    size_bytes: args.buffer.length,
    uploaded_at: new Date().toISOString(),
  }
}

const DEFAULT_PROFILE_ASSET = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../assets/default-staff-profile.png',
)

/** Upload the bundled placeholder PNG if it is not already in storage. */
export async function ensureDefaultStaffProfileAsset(): Promise<
  { ok: true; storage_path: string } | { ok: false; error: string }
> {
  const key = DEFAULT_STAFF_PROFILE_STORAGE_PATH
  const storage_path = storageRef(key)
  const existing = await readStaffStorageObject(storage_path)
  if (existing) return { ok: true, storage_path }

  let buffer: Buffer
  try {
    buffer = await fs.readFile(DEFAULT_PROFILE_ASSET)
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Could not read default profile asset'
    return { ok: false, error: msg }
  }

  const up = await uploadToS3(key, buffer, 'image/png')
  if (!up.ok) return { ok: false, error: up.error }
  return { ok: true, storage_path }
}

/**
 * Objects confirmed to exist (key -> expiry). A positive cache only: a missing object is
 * re-checked every time, so an upload that completes a moment later is never hidden.
 */
const EXISTS_CACHE_MS = 10 * 60_000
const existsCache = new Map<string, number>()

async function staffObjectExistsCached(key: string): Promise<boolean> {
  const now = Date.now()
  const until = existsCache.get(key)
  if (until && until > now) return true
  try {
    await s3Client().send(new HeadObjectCommand({ Bucket: process.env.AWS_S3_BUCKET!, Key: key }))
  } catch {
    return false
  }
  if (existsCache.size >= 5000) existsCache.clear()
  existsCache.set(key, now + EXISTS_CACHE_MS)
  return true
}

/**
 * Presigned GET URL, or null when the object does not exist (e.g. an old row pointing at a
 * file that was never in S3) or signing fails. Callers fall back to the default avatar.
 */
export async function signedUrlForStaffStorage(
  storagePath: string | null | undefined,
): Promise<string | null> {
  if (!storagePath || !isS3Configured()) return null
  const { key } = parseStorageRef(storagePath)
  if (!(await staffObjectExistsCached(key))) return null
  try {
    return toPublicPresignedUrl(
      await getSignedUrl(
        s3Client(),
        new GetObjectCommand({ Bucket: process.env.AWS_S3_BUCKET!, Key: key }),
        { expiresIn: SIGNED_URL_TTL_SECONDS },
      ),
    )
  } catch {
    return null
  }
}

/** Read object bytes for API streaming. */
export async function readStaffStorageObject(
  storagePath: string,
): Promise<{ data: Buffer; contentType: string } | null> {
  if (!isS3Configured()) return null
  const { key } = parseStorageRef(storagePath)
  try {
    const res = await s3Client().send(
      new GetObjectCommand({ Bucket: process.env.AWS_S3_BUCKET!, Key: key }),
    )
    const body = res.Body
    if (!body) return null
    const bytes = await body.transformToByteArray()
    return {
      data: Buffer.from(bytes),
      contentType: res.ContentType ?? 'application/octet-stream',
    }
  } catch {
    return null
  }
}

export function isValidStaffStoragePathForOrg(
  storagePath: string,
  orgId: string,
  kind: StaffUploadKind,
): boolean {
  const normalized = normalizeStaffStorageRef(storagePath.trim())
  const key = normalized.startsWith('s3:') ? normalized.slice(3) : normalized
  const prefix = staffStoragePathPrefix(orgId, kind)
  if (!key.startsWith(prefix)) return false
  const tail = key.slice(prefix.length)
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[\w-]+--.+$/i.test(
    tail,
  )
}

export async function verifyStaffStorageObject(storagePath: string): Promise<boolean> {
  if (!isS3Configured()) return false
  const { key } = parseStorageRef(storagePath)
  try {
    await s3Client().send(new HeadObjectCommand({ Bucket: process.env.AWS_S3_BUCKET!, Key: key }))
    return true
  } catch {
    return false
  }
}

/** Stored size and content type from S3 HEAD, or null when the object is missing. */
export async function inspectStaffS3Object(
  storagePath: string,
): Promise<{ size: number; contentType: string } | null> {
  if (!isS3Configured()) return null
  const { key } = parseStorageRef(storagePath)
  try {
    const head = await s3Client().send(
      new HeadObjectCommand({ Bucket: process.env.AWS_S3_BUCKET!, Key: key }),
    )
    return {
      size: Number(head.ContentLength ?? 0),
      contentType: String(head.ContentType ?? '').toLowerCase(),
    }
  } catch {
    return null
  }
}

/** Best-effort delete of one stored object. Returns whether the delete call succeeded. */
export async function deleteStaffStorageObject(storagePath: string): Promise<boolean> {
  if (!isS3Configured()) return false
  const { key } = parseStorageRef(storagePath)
  try {
    await s3Client().send(new DeleteObjectCommand({ Bucket: process.env.AWS_S3_BUCKET!, Key: key }))
    return true
  } catch {
    return false
  }
}

/** Every stored profile-photo object for an org, with its last-modified time. */
export async function listStaffS3ProfileObjects(
  orgId: string,
): Promise<{ key: string; lastModified: Date }[]> {
  if (!isS3Configured()) return []
  const out: { key: string; lastModified: Date }[] = []
  let token: string | undefined
  do {
    const page = await s3Client().send(
      new ListObjectsV2Command({
        Bucket: process.env.AWS_S3_BUCKET!,
        Prefix: staffStoragePathPrefix(orgId, 'profile'),
        ContinuationToken: token,
      }),
    )
    for (const o of page.Contents ?? []) {
      if (o.Key && o.LastModified) out.push({ key: o.Key, lastModified: o.LastModified })
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (token)
  return out
}

function inferKycMime(mime: string, originalName: string): string {
  let resolved = mime === 'application/octet-stream' ? 'application/pdf' : mime
  const lowerName = originalName.toLowerCase()
  if (resolved === 'application/octet-stream') {
    if (lowerName.endsWith('.pdf')) resolved = 'application/pdf'
    else if (lowerName.endsWith('.doc')) resolved = 'application/msword'
    else if (lowerName.endsWith('.docx')) {
      resolved = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    }
  }
  return resolved
}

export async function createStaffPresignedUploadUrl(args: {
  orgId: string
  kind: StaffUploadKind
  file_name: string
  mime_type: string
  file_size_bytes: number
}): Promise<StaffPresignedUploadResult | { error: string; code?: 'storage_unconfigured' }> {
  const file_name = args.file_name.trim()
  const mime_type = args.mime_type.trim().toLowerCase()
  const size = args.file_size_bytes

  if (!file_name || !mime_type) {
    return { error: 'file_name and mime_type required' }
  }

  if (args.kind === 'profile') {
    if (!PROFILE_IMAGE_MIMES.has(mime_type)) {
      return { error: 'Profile image must be JPEG, PNG, or WebP' }
    }
    if (size < 1 || size > STAFF_PROFILE_IMAGE_MAX_BYTES) {
      return { error: `file_size_bytes must be 1–${STAFF_PROFILE_IMAGE_MAX_BYTES}` }
    }
  } else {
    const kycMime = inferKycMime(mime_type, file_name)
    if (!KYC_MIMES.has(kycMime)) {
      return { error: `File type not allowed: ${args.mime_type}` }
    }
    if (size < 1 || size > STAFF_KYC_FILE_MAX_BYTES) {
      return { error: `file_size_bytes must be 1–${STAFF_KYC_FILE_MAX_BYTES}` }
    }
  }

  if (!isS3Configured()) {
    return { code: 'storage_unconfigured', error: S3_NOT_CONFIGURED }
  }

  const mimeForKey =
    args.kind === 'kyc' ? inferKycMime(mime_type, file_name) : mime_type
  const objectKey = buildStaffObjectKey(args.orgId, args.kind, mimeForKey, file_name)
  const storage_path = storageRef(objectKey)
  const contentType = mimeForKey

  try {
    const upload_url = toPublicPresignedUrl(
      await getSignedUrl(
        s3Client(),
        new PutObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET!,
          Key: objectKey,
          ContentType: contentType,
          ContentLength: size,
        }),
        { expiresIn: STAFF_UPLOAD_URL_TTL_SECONDS },
      ),
    )
    return {
      upload_url,
      storage_path,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      expires_in: STAFF_UPLOAD_URL_TTL_SECONDS,
      kind: args.kind,
      storage_backend: 's3',
      cors_required: true,
      cors_setup_doc: 'docs/s3-cors-ticket-attachments.example.json',
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Presigned upload URL failed' }
  }
}

export async function enrichStaffMediaUrls<T extends {
  image_url: string | null
  kyc_documents: StaffKycDocument[]
}>(row: T): Promise<
  T & {
    profile_image_url: string | null
    kyc_documents: (StaffKycDocument & { download_url: string | null })[]
  }
> {
  const profilePath = resolveStaffProfileStoragePath(row.image_url)
  if (isDefaultStaffProfilePath(profilePath)) {
    await ensureDefaultStaffProfileAsset()
  }
  let profile_image_url = await signedUrlForStaffStorage(profilePath)
  if (!profile_image_url && !isDefaultStaffProfilePath(profilePath)) {
    // The user's own photo is missing from storage: show the default avatar instead.
    await ensureDefaultStaffProfileAsset()
    profile_image_url = await signedUrlForStaffStorage(
      resolveStaffProfileStoragePath(DEFAULT_STAFF_PROFILE_STORAGE_PATH),
    )
  }
  const kyc_documents = await Promise.all(
    row.kyc_documents.map(async (doc) => ({
      ...doc,
      download_url: await signedUrlForStaffStorage(doc.storage_path),
    })),
  )
  return { ...row, profile_image_url, kyc_documents }
}
