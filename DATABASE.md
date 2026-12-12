# PostgreSQL (RDS) setup

vocal-api uses **direct PostgreSQL** via `DATABASE_URL` (required) and **S3** for files. Supabase is no longer used.

## Local stack (default for dev)

Local development uses Docker Postgres 16 and the Floci AWS emulator (S3 and SES) instead of RDS. RDS is for **staging/prod only**; do not point local dev at it.

Defined in `docker-compose.dev.yml`: Postgres on host port `localhost:5434` (db `vocal_dev`, dev-only `postgres`/`postgres`) and Floci on `localhost:4566`.

Local dev seed logins (staff and citizens): [docs/LOCAL_DEV_USERS.md](docs/LOCAL_DEV_USERS.md).

```bash
cd vocal-api
npm run dev:stack:up                       # 1. start postgres + floci
cp env.local-stack.example .env.local      # 2. copy template (merge if .env.local exists; keep JWT_SECRET and ORG_ID)
npm run dev:bootstrap                      # 3. schema, seeds, S3 bucket + CORS, SES sender check
npm run db:check                           # 4. confirm DB connection
npm run dev                                # 5. API on http://localhost:3003
```

- Ports: Postgres is host `5434` and the API is `PORT=3003`, so the stack runs alongside Jai Telangana (3001) and Dugout (3002). Copy `PORT` and `DATABASE_URL` from `env.local-stack.example` into `.env.local`, replacing any existing `PORT` / `DATABASE_URL` lines or commenting them out.
- `dev:bootstrap` refuses to run unless `DATABASE_URL` points at `localhost`, so it cannot reach RDS.
- Stop the stack with `npm run dev:stack:down`.
- Android emulator attachments: set `AWS_PUBLIC_ENDPOINT_URL=http://10.0.2.2:4566` in `.env.local` so presigned URLs are reachable from the emulator.
- Run unit tests with `npm run test:unit`.

## 1. Environment (RDS, staging/prod)

In `vocal-api/.env.local` for RDS:

```bash
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@database-1.crk26mqsmlsa.eu-north-1.rds.amazonaws.com:5432/postgres
DATABASE_SSL=true
```

Also set `JWT_SECRET` (min 32 characters) and `ORG_ID`.

## 2. Run schema migrations

### Fresh empty database (all tables in one step)

```bash
cd vocal-api
npm install
npm run db:check        # test connection
npm run db:build-schema # build db/schema.sql from migrations (optional; committed file)
npm run db:setup        # applies full schema.sql, records all migrations
```

Or apply the SQL file directly in pgAdmin or psql:

```bash
psql "$DATABASE_URL" -f db/schema.sql
```

`schema.sql` includes a stub `auth.uid()` function so the RLS policies inherited from the original migrations apply on plain RDS Postgres. vocal-api connects as the DB owner and bypasses RLS.

### Incremental migrations (existing workflow)

```bash
npm run db:migrate    # applies db/migrations/*.sql (skips already recorded)

# One migration only (e.g. DB already has schema but schema_migrations is empty):
npm run db:migrate:one -- 012_ticket_closure_review.sql
```

### Database already has tables but schema_migrations is incomplete

```bash
npm run db:setup -- --migrate   # apply only pending migration files
npm run db:setup -- --sync      # mark all migrations applied without running SQL
```

## 3. Seed test users and passwords

Staff users from monolith seed; set login passwords for vocal-api:

```bash
cd ../vocal-app
npm run seed:test-users
```

Then run `npm run seed:passwords` in vocal-api (`DATABASE_URL` in `.env.local`, migration `007_user_password_auth.sql`).

## 4. Attachments

**v2 presigned upload (dashboard):** set `AWS_S3_BUCKET` + `AWS_REGION` (and credentials). Flow:

1. `POST /v2/tickets/:id/attachments/upload-url` — get presigned PUT URL + `storage_path`
2. Browser `PUT` file to `upload_url` with `Content-Type` header from response
3. `POST /v2/tickets/:id/attachments/complete` — register `ticket_attachments` row

S3 is required for all files (locally, Floci provides it). Without `AWS_S3_BUCKET` and `AWS_REGION`, presigned upload fails and server-side uploads return an error.

Citizen webhook media (Telegram/WhatsApp) is uploaded to S3 by the server.

## Notes

- **JWT auth** uses `users.password_hash` — only the database host changed.
- Fix typos in passwords (`passowrd` → `password`) if connection fails.
