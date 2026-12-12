/**
 * Bootstrap the local dev stack: schema -> seeds -> Floci bucket/SES.
 *
 * Safety: the child scripts load `.env` then `.env.local` (override), so we load
 * them in the same order here and REFUSE to continue unless DATABASE_URL points
 * at localhost. This prevents running db:setup against the hosted RDS.
 */
import { spawnSync } from 'node:child_process'
import dotenv from 'dotenv'
import pg from 'pg'

dotenv.config()
dotenv.config({ path: '.env.local', override: true })

function assertLocalDatabase(): void {
  const raw = process.env.DATABASE_URL?.trim()
  if (!raw) throw new Error('DATABASE_URL is not set. Copy env.local-stack.example into .env.local.')
  let host = ''
  try {
    host = new URL(raw).hostname
  } catch {
    throw new Error('DATABASE_URL is not a valid URL.')
  }
  if (!['localhost', '127.0.0.1', '::1', 'host.docker.internal'].includes(host)) {
    throw new Error(
      `Refusing to bootstrap: DATABASE_URL host "${host}" is not local. ` +
        'Point .env.local at the local stack (see env.local-stack.example).',
    )
  }
}

/** db:setup only works on an empty DB; on reruns apply pending migrations instead. */
async function schemaStep(): Promise<string[]> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    const r = await client.query("select to_regclass('public.organizations') as t")
    // Empty DB: build from the incremental migrations. schema.sql is an older snapshot
    // (no Bharosa tables such as `jobs`), so `db:setup` alone leaves the API broken.
    return r.rows[0]?.t ? ['run', 'db:migrate'] : ['run', 'db:setup', '--', '--migrate']
  } finally {
    await client.end()
  }
}

/** The seed scripts expect ORG_ID to exist; a fresh local DB has no org, so create it. */
async function ensureOrganization(): Promise<void> {
  const orgId = process.env.ORG_ID?.trim()
  if (!orgId) throw new Error('ORG_ID is not set in .env.local.')
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    await client.query(
      `insert into organizations (id, name, slug) values ($1, 'My Leader (local dev)', 'my-leader-local')
       on conflict (id) do nothing`,
      [orgId],
    )
    await client.query(
      'insert into organization_settings (organization_id) values ($1) on conflict (organization_id) do nothing',
      [orgId],
    )
    console.log('\nLocal organization ensured.')
  } finally {
    await client.end()
  }
}

/** Steps that legitimately do nothing on an empty database. */
const OPTIONAL_STEPS = new Set(['seed:directory-categories'])

const SEED_STEPS: string[][] = [
  ['run', 'seed:territories', '--', 'data/territories/telangana.json'],
  ['run', 'seed:directory-categories'],
  ['run', 'seed:dev-users'],
  ['run', 'seed:passwords'],
  // Bucket must exist before the placeholder image is uploaded to it.
  ['exec', 'tsx', 'scripts/floci-init.ts'],
  ['run', 'seed:staff-profile-placeholder'],
]

async function main(): Promise<void> {
  assertLocalDatabase()
  const schema = await schemaStep()
  console.log(`\n==> npm ${schema.join(' ')}`)
  const s = spawnSync('npm', schema, { stdio: 'inherit' })
  if (s.status !== 0) process.exit(s.status ?? 1)
  await ensureOrganization()
  for (const step of SEED_STEPS) {
    console.log(`\n==> npm ${step.join(' ')}`)
    const r = spawnSync('npm', step, { stdio: 'inherit' })
    if (r.status !== 0 && OPTIONAL_STEPS.has(step[1])) {
      console.warn(`Skipped (optional, nothing to process on a fresh DB): npm ${step.join(' ')}`)
      continue
    }
    if (r.status !== 0) {
      console.error(`Step failed: npm ${step.join(' ')}`)
      process.exit(r.status ?? 1)
    }
  }
  console.log('\nLocal stack ready. Run `npm run db:check`, then `npm run dev`.')
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
