/**
 * Delete profile-photo objects in S3 that no user references (abandoned presigned
 * uploads, photos replaced before replace-cleanup existed).
 *
 * Dry run by default; nothing is deleted without --apply.
 *
 * Usage (from vocal-api):
 *   npm run sweep:profile-photos                 # list what would be deleted
 *   npm run sweep:profile-photos -- --apply      # delete
 *   npm run sweep:profile-photos -- --min-age-hours=48
 *
 * Optional: ORG_ID=<uuid> to limit to one organization.
 * Requires DATABASE_URL and AWS_S3_BUCKET (S3 storage only).
 */
import dotenv from 'dotenv'
import pg from 'pg'
import { selectOrphanProfilePhotos } from '../src/lib/orphanProfilePhotos.js'
import {
  deleteStaffStorageObject,
  listStaffS3ProfileObjects,
} from '../src/services/staffStorageService.js'

dotenv.config()
dotenv.config({ path: '.env.local', override: true })

const apply = process.argv.includes('--apply')
const ageArg = process.argv.find((a) => a.startsWith('--min-age-hours='))
const minAgeHours = ageArg ? Number(ageArg.split('=')[1]) : 24
if (!Number.isFinite(minAgeHours) || minAgeHours < 1) {
  throw new Error('--min-age-hours must be a number >= 1 (protects in-flight uploads)')
}

async function main() {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) throw new Error('DATABASE_URL is required')
  if (!process.env.AWS_S3_BUCKET) throw new Error('AWS_S3_BUCKET is required (S3 storage only)')

  const pool = new pg.Pool({
    connectionString: url,
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  })
  try {
    const only = process.env.ORG_ID?.trim()
    const orgs = only
      ? [only]
      : (await pool.query<{ id: string }>('SELECT id FROM organizations')).rows.map((r) => r.id)

    let found = 0
    let deleted = 0
    for (const orgId of orgs) {
      const stored = await listStaffS3ProfileObjects(orgId)
      if (stored.length === 0) continue
      const refs = (
        await pool.query<{ image_url: string }>(
          `SELECT image_url FROM users WHERE organization_id = $1 AND image_url IS NOT NULL`,
          [orgId],
        )
      ).rows.map((r) => r.image_url)

      const orphans = selectOrphanProfilePhotos(stored, refs, new Date(), minAgeHours * 3_600_000)
      found += orphans.length
      console.log(`org ${orgId}: ${stored.length} stored, ${orphans.length} orphaned`)
      for (const o of orphans) {
        if (!apply) {
          console.log(`  would delete ${o.key} (${o.lastModified.toISOString()})`)
          continue
        }
        if (await deleteStaffStorageObject(`s3:${o.key}`)) deleted++
        else console.error(`  FAILED to delete ${o.key}`)
      }
    }
    console.log(
      apply
        ? `Deleted ${deleted}/${found} orphaned profile photos.`
        : `Dry run: ${found} orphaned profile photos. Re-run with --apply to delete.`,
    )
  } finally {
    await pool.end()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
