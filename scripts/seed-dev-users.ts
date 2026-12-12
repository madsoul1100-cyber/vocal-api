/**
 * Seed local dev users for every role (7 staff roles + citizens).
 *
 *   npm run seed:dev-users
 *
 * LOCAL ONLY: refuses to run unless DATABASE_URL points at localhost.
 * Idempotent: re-running updates the same users (matched by email) and resets the password.
 * Credentials are documented in docs/LOCAL_DEV_USERS.md.
 *
 * Staff password: Vocal!Test2026 (override with SEED_PASSWORD).
 * Citizens have no password; they sign in with an OTP (see the doc).
 */
import bcrypt from 'bcryptjs'
import dotenv from 'dotenv'
import pg from 'pg'

dotenv.config()
dotenv.config({ path: '.env.local', override: true })

const PASSWORD = process.env.SEED_PASSWORD ?? 'Vocal!Test2026'

type StaffSeed = {
  email: string
  name: string
  phone: string
  role: string
  /** Territory names (any level) the user is assigned to; first is primary. */
  territories: string[]
}

const STAFF: StaffSeed[] = [
  { email: 'vocal-test-super1@example.com', name: 'Asha Reddy (Super Admin)', phone: '+919000000001', role: 'super_admin', territories: [] },
  { email: 'vocal-test-super2@example.com', name: 'Ravi Kumar (Super Admin)', phone: '+919000000002', role: 'super_admin', territories: [] },

  { email: 'vocal-test-cs1@example.com', name: 'Lakshmi Devi (Central Support)', phone: '+919000000011', role: 'central_support', territories: [] },
  { email: 'vocal-test-cs2@example.com', name: 'Suresh Babu (Central Support)', phone: '+919000000012', role: 'central_support', territories: [] },

  { email: 'vocal-test-state1@example.com', name: 'Venkat Rao (State Leader)', phone: '+919000000021', role: 'state_leader', territories: ['Telangana'] },
  { email: 'vocal-test-state2@example.com', name: 'Sunitha Rani (State Leader)', phone: '+919000000022', role: 'state_leader', territories: ['Telangana'] },

  { email: 'vocal-test-district1@example.com', name: 'Mahesh Goud (District Leader, Hyderabad)', phone: '+919000000031', role: 'district_leader', territories: ['Hyderabad'] },
  { email: 'vocal-test-district2@example.com', name: 'Padma Latha (District Leader, Karimnagar)', phone: '+919000000032', role: 'district_leader', territories: ['Karimnagar'] },
  { email: 'vocal-test-district3@example.com', name: 'Srinivas Yadav (District Leader, Khammam)', phone: '+919000000033', role: 'district_leader', territories: ['Khammam'] },

  { email: 'vocal-test-worker1@example.com', name: 'Anil Kumar (Ground Worker, Charminar)', phone: '+919000000041', role: 'ground_worker', territories: ['Charminar'] },
  { email: 'vocal-test-worker2@example.com', name: 'Divya Sri (Ground Worker, Golconda)', phone: '+919000000042', role: 'ground_worker', territories: ['Golconda'] },
  { email: 'vocal-test-worker3@example.com', name: 'Naresh Goud (Ground Worker, Karimnagar)', phone: '+919000000043', role: 'ground_worker', territories: ['Karimnagar Municipal Corporation'] },
  { email: 'vocal-test-worker4@example.com', name: 'Swathi Reddy (Ground Worker, Khammam)', phone: '+919000000044', role: 'ground_worker', territories: ['Khammam Municipal Corporation'] },

  { email: 'vocal-test-media1@example.com', name: 'Kiran Teja (Media Volunteer)', phone: '+919000000051', role: 'media_volunteer', territories: ['Telangana'] },
  { email: 'vocal-test-media2@example.com', name: 'Harika Chowdary (Media Volunteer)', phone: '+919000000052', role: 'media_volunteer', territories: ['Telangana'] },

  { email: 'vocal-test-legal1@example.com', name: 'Adv. Ramesh Naidu (Legal Support)', phone: '+919000000061', role: 'legal_support', territories: ['Telangana'] },
  { email: 'vocal-test-legal2@example.com', name: 'Adv. Bhavani Prasad (Legal Support)', phone: '+919000000062', role: 'legal_support', territories: ['Telangana'] },
]

type CitizenSeed = { email: string; name: string; phone: string; lang: 'te' | 'en' }

const CITIZENS: CitizenSeed[] = [
  { email: 'vocal-test-citizen1@example.com', name: 'Ramulu (Citizen)', phone: '+919000010001', lang: 'te' },
  { email: 'vocal-test-citizen2@example.com', name: 'Sita Mahalakshmi (Citizen)', phone: '+919000010002', lang: 'te' },
  { email: 'vocal-test-citizen3@example.com', name: 'John Paul (Citizen)', phone: '+919000010003', lang: 'en' },
  { email: 'vocal-test-citizen4@example.com', name: 'Fatima Begum (Citizen)', phone: '+919000010004', lang: 'en' },
]

function assertLocalDatabase(): void {
  const raw = process.env.DATABASE_URL?.trim()
  if (!raw) throw new Error('DATABASE_URL is not set.')
  const host = new URL(raw).hostname
  if (!['localhost', '127.0.0.1', '::1', 'host.docker.internal'].includes(host)) {
    throw new Error(`Refusing to seed dev users: DATABASE_URL host "${host}" is not local.`)
  }
}

async function main() {
  assertLocalDatabase()
  const orgId = process.env.ORG_ID?.trim()
  if (!orgId) throw new Error('ORG_ID is not set.')

  const hash = await bcrypt.hash(PASSWORD, 12)
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    await client.query('begin')

    const org = await client.query('select 1 from organizations where id = $1', [orgId])
    if (org.rowCount === 0) throw new Error(`Organization ${orgId} not found. Run npm run dev:bootstrap first.`)

    const roles = await client.query<{ id: string; name: string }>('select id, name from roles')
    const roleId = new Map(roles.rows.map((r) => [r.name, r.id]))

    const terr = await client.query<{ id: string; name: string }>(
      'select id, name from territories where organization_id = $1',
      [orgId],
    )
    const territoryId = new Map(terr.rows.map((t) => [t.name, t.id]))

    for (const u of STAFF) {
      const rid = roleId.get(u.role)
      if (!rid) throw new Error(`Role not found: ${u.role}`)
      const res = await client.query<{ id: string }>(
        `insert into users (organization_id, full_name, phone, email, role_id, active, approved_at, password_hash)
         values ($1, $2, $3, $4, $5, true, now(), $6)
         on conflict (lower(trim(both from email))) where email is not null and trim(both from email) <> ''
         do update set full_name = excluded.full_name, phone = excluded.phone, role_id = excluded.role_id,
                       active = true, approved_at = coalesce(users.approved_at, now()),
                       password_hash = excluded.password_hash, updated_at = now()
         returning id`,
        [orgId, u.name, u.phone, u.email, rid, hash],
      )
      const userId = res.rows[0].id
      await client.query('delete from user_territories where user_id = $1', [userId])
      for (const [i, tname] of u.territories.entries()) {
        const tid = territoryId.get(tname)
        if (!tid) {
          console.warn(`  ! territory not found for ${u.email}: ${tname}`)
          continue
        }
        await client.query(
          'insert into user_territories (user_id, territory_id, is_primary) values ($1, $2, $3)',
          [userId, tid, i === 0],
        )
      }
      console.log(`✓ ${u.role.padEnd(16)} ${u.email}`)
    }

    for (const c of CITIZENS) {
      await client.query(
        `insert into citizens (organization_id, display_name, email, phone_e164, preferred_language,
                               verified, phone_verified_at, email_verified_at)
         values ($1, $2, $3, $4, $5, true, now(), now())
         on conflict (organization_id, lower(email)) where email is not null
         do update set display_name = excluded.display_name, phone_e164 = excluded.phone_e164,
                       preferred_language = excluded.preferred_language, verified = true, updated_at = now()`,
        [orgId, c.name, c.email, c.phone, c.lang],
      )
      console.log(`✓ ${'citizen'.padEnd(16)} ${c.email}`)
    }

    await client.query('commit')
    console.log(`\nSeeded ${STAFF.length} staff + ${CITIZENS.length} citizens. Staff password: ${PASSWORD}`)
  } catch (err) {
    await client.query('rollback')
    throw err
  } finally {
    await client.end()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
