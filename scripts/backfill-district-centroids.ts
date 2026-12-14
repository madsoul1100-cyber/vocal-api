/**
 * Backfill district centroid_lat / centroid_lng from TELANGANA_DISTRICT_CENTROIDS_BY_CODE.
 *
 * Usage:
 *   ORG_ID=<uuid> npm run backfill:district-centroids
 */
import '../src/loadEnv.js'
import { dbQuery } from '../src/lib/db.js'
import { TELANGANA_DISTRICT_CENTROIDS_BY_CODE } from '../src/data/telanganaDistrictCentroids.js'
import { invalidateTerritoryTreeCache } from '../src/services/territoryService.js'

const ORG_ID = process.env.ORG_ID?.trim()
if (!ORG_ID) {
  console.error('ORG_ID is required in .env.local')
  process.exit(1)
}

async function main() {
  let updated = 0

  for (const [code, coords] of Object.entries(TELANGANA_DISTRICT_CENTROIDS_BY_CODE)) {
    const res = await dbQuery(
      `UPDATE territories t
       SET centroid_lat = $3, centroid_lng = $4, updated_at = now()
       FROM territory_level_definitions tld
       WHERE t.level_definition_id = tld.id
         AND t.organization_id = $1
         AND t.active = true
         AND tld.level_order = 2
         AND t.code = $2
         AND (t.centroid_lat IS NULL OR t.centroid_lng IS NULL)`,
      [ORG_ID, code, coords.lat, coords.lng],
    )
    updated += res.rowCount ?? 0
  }

  invalidateTerritoryTreeCache(ORG_ID)
  console.log(`Backfilled district centroids: ${updated} row(s) updated`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
