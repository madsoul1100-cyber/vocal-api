# Local dev users

> **LOCAL DEV ONLY.** These are dummy credentials for the local Docker Postgres (`vocal-api-postgres-1`, host port **5434**). Never use them on RDS, staging, or prod. The seeder (`scripts/seed-dev-users.ts`) refuses any `DATABASE_URL` whose host is not local.

Source of truth: `scripts/seed-dev-users.ts` (`STAFF` and `CITIZENS` arrays). This page mirrors those arrays.

## How to (re)seed

Requires the local stack and `.env.local` (see [DATABASE.md](../DATABASE.md) → Local stack).

```bash
cd vocal-api
npm run dev:stack:up          # start postgres + floci
npm run dev:bootstrap         # schema, seeds (includes seed:dev-users), S3 bucket, SES check
# or, when the DB is already bootstrapped:
npm run seed:dev-users
```

The seed is idempotent. Users are matched by email, so re-running updates the same rows, resets the staff password, and resets each user's territory links.

## Staff (17)

Password for **all staff**: `Vocal!Test2026` (override at seed time with `SEED_PASSWORD`).

Grouped by role in hierarchy order. `media_volunteer` and `legal_support` are **placeholder roles with no UI in V1**.

| Role slug | Display name | Email | Phone | Password | Territory scope |
|-----------|--------------|-------|-------|----------|-----------------|
| `super_admin` | Asha Reddy (Super Admin) | vocal-test-super1@example.com | +919000000001 | `Vocal!Test2026` | None (no territory link) |
| `super_admin` | Ravi Kumar (Super Admin) | vocal-test-super2@example.com | +919000000002 | `Vocal!Test2026` | None (no territory link) |
| `central_support` | Lakshmi Devi (Central Support) | vocal-test-cs1@example.com | +919000000011 | `Vocal!Test2026` | None (no territory link) |
| `central_support` | Suresh Babu (Central Support) | vocal-test-cs2@example.com | +919000000012 | `Vocal!Test2026` | None (no territory link) |
| `state_leader` | Venkat Rao (State Leader) | vocal-test-state1@example.com | +919000000021 | `Vocal!Test2026` | Telangana |
| `state_leader` | Sunitha Rani (State Leader) | vocal-test-state2@example.com | +919000000022 | `Vocal!Test2026` | Telangana |
| `district_leader` | Mahesh Goud (District Leader, Hyderabad) | vocal-test-district1@example.com | +919000000031 | `Vocal!Test2026` | Hyderabad |
| `district_leader` | Padma Latha (District Leader, Karimnagar) | vocal-test-district2@example.com | +919000000032 | `Vocal!Test2026` | Karimnagar |
| `district_leader` | Srinivas Yadav (District Leader, Khammam) | vocal-test-district3@example.com | +919000000033 | `Vocal!Test2026` | Khammam |
| `ground_worker` | Anil Kumar (Ground Worker, Charminar) | vocal-test-worker1@example.com | +919000000041 | `Vocal!Test2026` | Charminar |
| `ground_worker` | Divya Sri (Ground Worker, Golconda) | vocal-test-worker2@example.com | +919000000042 | `Vocal!Test2026` | Golconda |
| `ground_worker` | Naresh Goud (Ground Worker, Karimnagar) | vocal-test-worker3@example.com | +919000000043 | `Vocal!Test2026` | Karimnagar Municipal Corporation |
| `ground_worker` | Swathi Reddy (Ground Worker, Khammam) | vocal-test-worker4@example.com | +919000000044 | `Vocal!Test2026` | Khammam Municipal Corporation |
| `media_volunteer` | Kiran Teja (Media Volunteer) | vocal-test-media1@example.com | +919000000051 | `Vocal!Test2026` | Telangana |
| `media_volunteer` | Harika Chowdary (Media Volunteer) | vocal-test-media2@example.com | +919000000052 | `Vocal!Test2026` | Telangana |
| `legal_support` | Adv. Ramesh Naidu (Legal Support) | vocal-test-legal1@example.com | +919000000061 | `Vocal!Test2026` | Telangana |
| `legal_support` | Adv. Bhavani Prasad (Legal Support) | vocal-test-legal2@example.com | +919000000062 | `Vocal!Test2026` | Telangana |

## Citizens (4)

Citizens have **no password**. They sign in with an OTP (see below).

| Name | Email | Phone | Language |
|------|-------|-------|----------|
| Ramulu (Citizen) | vocal-test-citizen1@example.com | +919000010001 | Telugu (`te`) |
| Sita Mahalakshmi (Citizen) | vocal-test-citizen2@example.com | +919000010002 | Telugu (`te`) |
| John Paul (Citizen) | vocal-test-citizen3@example.com | +919000010003 | English (`en`) |
| Fatima Begum (Citizen) | vocal-test-citizen4@example.com | +919000010004 | English (`en`) |

### Citizen OTP login

Citizen routes live under `/v2/public/auth/otp/request` and `/v2/public/auth/otp/verify`.

OTP delivery is set by `OTP_DELIVERY_MODE`:

- `console` (default when `NODE_ENV=development`): the code is logged, and the API response includes `dev_code`. Use that value to verify.
- `live`: OTPs go out through AWS SES (email, which goes to Floci locally) and Twilio SMS. **If Twilio credentials are set, Twilio sends a REAL SMS.**

For local dev, set `OTP_DELIVERY_MODE=console` in `.env.local`. Do not rely on the default when `NODE_ENV` is not `development`.

Citizen OTP login was **not tested yet** when this doc was written.

## Quick login test (staff)

The API runs on port **3003** locally (`PORT=3003`).

```bash
curl -s -X POST http://localhost:3003/v2/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"vocal-test-super1@example.com","password":"Vocal!Test2026"}'
```

The response contains a JWT `token` and a `user` object with `role` (the role slug).

To run the Flutter app against the local API:

```bash
fvm flutter run --dart-define=USE_LOCAL_API=true --dart-define=API_BASE_URL_LOCAL=http://localhost:3003/v2
```

## Territory seed

Only the **68-node Telangana sample** is seeded: 1 state, 33 districts, 28 mandals / municipal bodies, and 6 wards.

Ground workers are scoped to: Charminar, Golconda, Karimnagar Municipal Corporation, and Khammam Municipal Corporation.

## Status

- All **17 staff logins** were verified against the local API on **2026-12-12**. Each returned the expected role.
- Citizen OTP login: **not tested yet**.
