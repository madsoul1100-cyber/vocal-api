# vocal-api

Express backend for My Leader. Migrated from the Next.js monolith (`vocal-app`).

## Git branches

Only **`dev`** and **`main`** are long-lived; **`main` is production**. Create feature branches from `dev`, merge them back into `dev`, then delete them. Merge `dev` into `main` only for an approved release. See `.cursor/rules/branching.mdc`.

## Local development

### Local stack (default for dev)

Local dev uses Docker Postgres and the Floci AWS emulator (S3, SES). RDS is staging/prod only. Full details in [DATABASE.md](DATABASE.md#local-stack-default-for-dev).

```bash
cd vocal-api
npm install
npm run dev:stack:up                       # start postgres (5434) + floci (4566)
cp env.local-stack.example .env.local      # merge if .env.local exists; keep JWT_SECRET and ORG_ID
npm run dev:bootstrap                      # schema, seeds, S3 bucket, SES check
npm run db:check
npm run dev
```

Stop the stack with `npm run dev:stack:down`.

API runs at **http://localhost:3003** (local stack `PORT=3003`; see [DATABASE.md](DATABASE.md#local-stack-default-for-dev))

| Version | Base path | Source |
|---------|-----------|--------|
| **v2 (primary)** | `/v2/*` | `src/routes/v2/` — Flutter / Bharosa clients |
| v1 (legacy) | `/v1/*` | `src/routes/v1/` — kept for vocal-web until migrated |

Business logic stays in `src/services/`. Prefer **v2** for all new work.

### v2 directory (paginated)

`GET /v2/directory` — pagination and filters. Also `GET /v2/directory/catalogs` and `GET /v2/directory/catalogs/:id` (published board directories).

| Query param | Description |
|-------------|-------------|
| `limit` | Page size (default `20`, max `100`) |
| `offset` | Rows to skip (default `0`) |
| `keyword` or `search` | Search name, org, role, email, phone |
| `category` | Filter by `directory_contact_tags` where `tag_type=category` (partial match) |
| `status` | `verified`, `unverified`, `outdated`, or `all` |

Response includes `pagination` (`limit`, `offset`, `total`, `hasNextPage`, `hasPreviousPage`), `filters`, and each contact has a `categories` array.

### v2 tickets (paginated)

`GET /v2/tickets` — v1 unchanged; v2 adds pagination, sort, and SLA filters.

| Query param | Description |
|-------------|-------------|
| `limit` | Page size (default `20`, max `100`) |
| `offset` | Rows to skip (default `0`) |
| `sort` | `created` (default), `updated`, or `accepted` |
| `order` | `asc` or `desc` (default `desc`) |
| `keyword` or `search` | Search title, issue text, ticket number |
| `stage` | `to_do`, `in_progress`, `on_hold`, `closed` |
| `severity` | `critical`, `high`, `medium`, `low` |
| `needs_triage` | `true` / `false` |
| `source_channel` | `whatsapp`, `manual`, `telegram`, `web` |
| `needs_closure_review` | `true` / `false` — worker-requested closure queue for central support |
| `sub_status` | Filter by sub-status code (e.g. `pending_closure_approval`) |
| `has_location` | `true` / `false` |
| `critical` | `true` / `false` |
| `owner_id` | Filter by owner user UUID |
| `sla_breached` | `true` / `false` — `sla_breached_flag` |
| `sla_first_contact_overdue` | `true` — first-contact due passed, not contacted |
| `sla_resolution_overdue` | `true` — resolution due passed, not closed |
| `sla_at_risk` | `true` — SLA due within 24h, not breached, still open |

Response includes `pagination` and echoed `filters` (same shape as v2 directory).

| Endpoint | Description |
|----------|-------------|
| `GET /v2/dashboard` | Insight dashboard stats (`super_admin`, `central_support`, `state_leader` only). Others get `403` with optional `redirect` (`ground_worker` → `/my-assignments`, `district_leader` → `/tickets`). Response: `action_required`, `pipeline`, `operational_health`, `recent_tickets`, `meta`. |
| `GET /v2/dashboard/territories/bootstrap` | Leadership dashboard cascade filters — same JSON as `GET /v2/workers/territories/bootstrap` (state + paginated districts). Roles: `super_admin`, `central_support`, `state_leader`, `district_leader` (scoped). |
| `GET /v2/dashboard/territories/children?parent_id=` | Mandals (etc.) under a district — same JSON as workers territory children. |
| `GET /v2/dashboard/web/charts/ticket-categories` | Donut chart — tickets by top-level category (`from`, `to`, optional `territory_id`, `include_descendants`). See [`docs/DASHBOARD_WEB_CHARTS.md`](docs/DASHBOARD_WEB_CHARTS.md). |
| `GET /v2/dashboard/web/charts/tickets-by-region-stage` | Stacked bar — top territories by ticket count, stacked by current stage (`limit` default 5). Same filters as category chart. |
| `GET /v2/dashboard/web/charts/worker-leaderboard` | Ground worker leaderboard (`metric`: overall/assigned/resolved/pending; `limit` default 10). Same filters. |
| `GET /v2/dashboard/web/kpis` | KPI row — tickets created/closed, open pipeline, needs action. All metrics respect `from`/`to` (pipeline/action cohort on `created_at`). Period trend on all four. See [`docs/DASHBOARD_WEB_CHARTS.md`](docs/DASHBOARD_WEB_CHARTS.md). |
| `GET /v2/dashboard/web/charts/tickets-by-category-monthly` | Stacked bar time series — tickets by **issue category** per calendar month (`months` default 6). Territory only; no date filter. |
| `GET /v2/dashboard/web/charts/tickets-by-stage-monthly` | Grouped bar time series — tickets by **pipeline stage** at month-end snapshot. Territory only; no date filter. |
| `GET /v2/dashboard/web/charts/territory-heatmap` | District heat map — counts per Telangana district (`metric` + `period`; no dashboard filters). |
| `GET /v2/tickets/:id` | Ticket detail; `classification`, `sla`, `citizen_identity`, `status_history`; `current_assignment`, `assignable_worker_count`, `can_assign`, `can_respond_to_offer`; `has_notes_or_attachments` → skip `GET .../attachments` when `false` |
| `GET /v2/tickets/:id/assignable-workers` | Paginated assign dropdown (`super_admin` / `central_support`); `limit`/`offset`/`keyword`/`territory_id`; `in_ticket_territory=true` filters to ticket territory |
| `POST /v2/tickets/assign` | Offer ticket to worker (`super_admin` / `central_support`); body `{ ticket_id, worker_id }` → `{ ok, assignment_id, expires_at }` |
| `POST /v2/tickets/auto-assign` | Territory-hierarchy auto-pick + direct assign (`super_admin` / `central_support`); round-robin when multiple workers share a level |
| `GET /v2/tickets/status-options` | Status picker catalog for current role (`groups`, `sub_statuses_requiring_worker`, `worker_allowed_sub_statuses`) |
| `POST /v2/tickets/status` | Update sub-status; body `{ ticket_id, sub_status }`. For `assigned_awaiting_acceptance` also send `worker_id` (same as assign). Close requires `citizen_contacted` in history + closure note (422) |
| `POST /v2/tickets/request-closure` | Worker soft-close: body `{ ticket_id, note }` → `pending_closure_approval` + closure note; `stage` stays non-`closed` until CS approves via `/status` |
| `POST /v2/tickets/assign` | Offer to worker; body `{ ticket_id, worker_id }` (preferred for assign; `/status` with `worker_id` still supported) |
| `POST /v2/tickets/accept` | Worker accepts current offer; body `{ ticket_id }` |
| `POST /v2/tickets/reject` | Worker rejects offer; body `{ ticket_id, reason }` |
| `GET /v2/tickets/:id/attachments` | Paginated `notes` + `attachments` (same `limit`/`offset` each); `preview_url` when `can_preview_media` (S3/Supabase signed URL, or `/v2/tickets/:id/attachments/:attachmentId/media` on local RDS) |
| `GET /v2/tickets/:id/attachments/:attachmentId/media` | Stream attachment file (Bearer JWT). Use when `preview_url` is a `/tickets/.../media` path. |
| `POST /v2/tickets/:id/attachments/upload-url` | **Presigned upload (step 1):** body `{ file_name, mime_type, file_size_bytes }` → `{ upload_url, storage_path, method: "PUT", headers, expires_in, storage_backend }`. Client `PUT`s the file to `upload_url`, then calls `complete`. **S3 bucket CORS required** for browser/Flutter web — see [`docs/S3_CORS_SETUP.md`](docs/S3_CORS_SETUP.md). |
| `POST /v2/tickets/:id/attachments/complete` | **Presigned upload (step 2):** body `{ storage_path, file_name, mime_type, file_size_bytes, content?, note_type?, is_internal? }` → `{ note, attachment }` with `preview_url`. |
| `POST /v2/tickets/:id/attachments` | Legacy multipart: optional `content`, optional `file` (at least one); optional `note_type` |
| `GET /v2/tickets/:id/ai-suggestion` | Pending AI suggestion (`super_admin` / `central_support` only; latest completed, unconfirmed, or `null`) |
| `POST /v2/tickets/confirm-ai` | Apply AI suggestion to empty ticket fields; body `{ ticket_id, suggestion_id }`; same roles only |
| `PATCH /v2/tickets/:id/severity` | Set or change severity; body `{ severity }` (`critical` \| `high` \| `medium` \| `low`); `super_admin` / `central_support` only |

### v2 worker / My Assignments (`ground_worker`)

| Endpoint | Description |
|----------|-------------|
| `GET /v2/worker/assignments` (no query) | Legacy: `{ offered, activeTickets, telegramLinked }` |
| `GET /v2/worker/assignments/summary` | Tab counts: `{ counts: { offered, active, closed, raised }, telegramLinked }` |
| `GET /v2/worker/assignments?bucket=…` | Paginated tab list (see below) |
| `GET /v2/worker/current-offer` | Poll single pending offer (`offered_at`, `expires_at`, ticket with `category` / `category_name`, `critical_flag`) |
| `POST /v2/worker/tickets` | File ticket on behalf of citizen (`multipart/form-data`). Required: `citizen_name`, `citizen_phone`, `address`, `description`. Optional: `latitude`, `longitude`, `files` (max 5). Creates `source_channel=manual`, `needs_triage=true` — **CS approval only** (no worker offer at create). Filter CS queue: `GET /v2/tickets?needs_triage=true&source_channel=manual` |
| `POST /v2/tickets/accept` / `reject` / `status` | Accept offer, reject, update sub-status (`status` optional `contact_channel`: `call`, `sms`, `in_person`, `visit`, `other`) |

**Buckets** (`bucket` required for paginated list):

| `bucket` | Rows |
|----------|------|
| `offered` | Current assignment offer (`status=offered`, not expired); items `{ id, offered_at, expires_at, ticket }` — ticket includes `category` (`{ id, name, source: confirmed \| ai_suggestion }`), `category_name`, `critical_flag` |
| `active` | Owned tickets `in_progress` or `on_hold`, excluding `assigned_awaiting_acceptance`. Each item includes `sub_status_label`, `citizen_display_name`, `citizen_phone`, `category` / `category_name`, `sla_first_contact` (timer footer), `primary_action` (suggested card button), `can_request_closure` |
| `closed` | Owned tickets with `stage=closed` **or** `sub_status=pending_closure_approval` (`closure_pending: true` on pending items) |
| `raised` | Tickets filed by this worker (`worker_filed_ticket` audit). Includes all stages. Citizen name/phone shown. Tickets are territory auto-assigned at intake. `can_update_status` is `true` once this worker owns an accepted / force-assigned assignment. |

| Query param | Description |
|-------------|-------------|
| `limit` / `offset` | Page size (default `20`, max `100`) |
| `keyword` or `search` | Title, issue text, ticket number, location |
| `severity` | `critical`, `high`, `medium`, `low` |
| `sub_status` | Filter by sub-status |
| `critical` | `true` / `false` |
| `sla_breached` | `true` / `false` |
| `sla_first_contact_overdue` | `true` |
| `sla_resolution_overdue` | `true` |
| `sla_at_risk` | `true` — due within 24h |
| `sort` | `offered`: `expires_at` (default), `offered_at`. `active`: `accepted_at` (default). `closed`: `closed_at` (default). `raised`: `created_at` (default). Also `updated_at`, `created_at` |
| `order` | `asc` or `desc` (default `desc` for closed/raised, `asc` for offered/active) |

Paginated response: `{ bucket, items, pagination, filters }`.

### v2 workers (paginated)

`GET /v2/workers` — `super_admin`, `central_support`, `state_leader`, `district_leader`. Response includes `can_approve_staff` (`true` only for super admin / central support). v1 unchanged (returns first 200 workers + 50 pending).

| Query param | Description |
|-------------|-------------|
| `limit` | Page size (default `20`, max `100`) |
| `offset` | Rows to skip (default `0`) |
| `sort` | `name` (default), `created`, or `last_login` |
| `order` | `asc` or `desc` (default `asc` for name, `desc` for dates) |
| `active` | `true` / `false` — filter by account active flag |
| `keyword` or `search` | Search `full_name`, `email`, `phone`, and linked **territory name** |
| `role` | Filter by `roles.name` (e.g. `ground_worker`) |
| `role_id` | Filter by role UUID |
| `territory_id` | Filter to users linked to this territory UUID |
| `territory` or `territory_name` | Filter by partial territory **name** (ignored if `territory_id` is set) |
| `include_pending` | `false` to omit pending activation rows (default `true`) |
| `pending_limit` | Pending table page size (default `20`, max `50`) |
| `pending_offset` | Pending rows to skip |

Response: `workers`, `pagination`, `pending`, `pending_pagination`, `summary` (`active` / `inactive` / `total` for org), `territories`, `roles`, echoed `filters`. Each worker (and pending row) includes `image_url` (storage path) and `profile_image_url` (presigned URL for the UI).

| Endpoint | Description |
|----------|-------------|
| `GET /v2/workers/:id` | Staff detail (`role_id`, `territories`) |
| `POST /v2/workers/uploads/profile/upload-url` | **Profile presign (step 1)** — `{ file_name, mime_type, file_size_bytes }` (max 5 MB; JPEG/PNG/WebP) |
| `POST /v2/workers/uploads/profile/complete` | **Profile presign (step 2)** — `{ storage_path, file_name, mime_type, file_size_bytes, apply_to_worker_id? }` → `{ image_url, profile_image_url }`. Omit `apply_to_worker_id` on create; pass `image_url` in `POST /v2/workers`. |
| `POST /v2/workers/uploads/kyc/upload-url` | **KYC presign (step 1)** — max 10 MB; PDF/images/Word |
| `POST /v2/workers/uploads/kyc/complete` | **KYC presign (step 2)** — returns `{ document }`; append to `kyc_documents` on create, or use `/:id/...` routes to auto-apply |
| `POST /v2/workers/:id/uploads/profile/upload-url` | Profile presign for existing worker; `complete` auto-updates `image_url` |
| `POST /v2/workers/:id/uploads/profile/complete` | Same body as org-level complete; `apply_to_worker_id` = `:id` |
| `POST /v2/workers/:id/uploads/kyc/upload-url` | KYC presign for existing worker |
| `POST /v2/workers/:id/uploads/kyc/complete` | Appends one KYC doc to worker (max 10) |
| `GET /v2/workers/:id/media/profile` | Stream profile bytes (JWT) if presigned GET unavailable |
| `GET /v2/workers/:id/media/kyc/:docIndex` | Stream KYC doc by index in `kyc_documents` |
| `POST /v2/workers` | Create org user (legacy multipart `profile_image` / `kyc_documents` still supported) |
| `PATCH /v2/workers/:id` | Update staff (legacy multipart still supported) |
| `DELETE /v2/workers/:id` | Soft-deactivate (`active=false`) |
| `POST /v2/workers/activation/:id` | Approve or reject pending activation (`{ action, note? }`) |

**v2 territory picker** (cascade on worker create/edit; v1 routes unchanged — no pagination):

| Endpoint | Description |
|----------|-------------|
| `GET /v2/workers/territories/bootstrap` | Telangana `state` + paginated `districts`; includes `levels` |
| `GET /v2/workers/territories/levels` | Level definitions (State, District, …) |
| `GET /v2/workers/territories/children?parent_id=` | Children of parent (`parent_id` omitted = state root) |
| `GET /v2/workers/territories/:territoryId/descendants` | Paginated descendant `nodes` + `territory_ids` |

Shared query params: `limit` (default `50`, max `200`), `offset` (default `0`), `keyword` or `search` (matches `name` / `code`). Descendants also: `include_self` (`true` default).

Responses include `pagination` (`limit`, `offset`, `total`, `has_more`) and echoed `filters`.

**Presigned staff uploads** use the same S3 bucket CORS rules as ticket attachments — see [`docs/S3_CORS_SETUP.md`](docs/S3_CORS_SETUP.md).

`POST /v2/workers` body (create): `full_name`, `role_id`, `email`, `password` (min 8), optional `phone`, `active`, `territory_id`, `metadata_json`, optional `image_url` (from profile complete), optional `kyc_documents` (array from KYC complete).

AI suggestions are created asynchronously when a citizen files via Telegram (`telegramFlow` → OpenRouter → `ai_ticket_suggestions`). Clients should use these v2 endpoints rather than querying `ai_ticket_suggestions` directly.

Backfill for an existing ticket (requires `OPENROUTER_API_KEY` in `.env.local`):

```bash
npm run generate:ai-suggestion -- <ticket-uuid>
npm run generate:ai-suggestion -- <ticket-uuid> --force   # if a pending row already exists
```

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Health check (`auth: jwt`) |
| `POST /v2/auth/login` | Email + password → JWT (`{ token, user }`) |
| `GET /v2/auth/me` | Current user (Bearer JWT); includes `profile_image_url` (presigned, or `null`) |
| `PATCH /v2/auth/me` | Self-edit `{ full_name }` only (other keys → 400); audit `staff_profile_self_updated` |
| `POST /v2/auth/me/photo/upload-url` | Own profile photo presign `{ file_name, mime_type, file_size_bytes }` (JPEG/PNG/WebP, max 5 MB) |
| `POST /v2/auth/me/photo/complete` | Own profile photo complete `{ storage_path }` → `{ image_url, profile_image_url }`; audit `staff_profile_photo_self_updated`; the replaced photo is deleted from storage (best-effort) |
| `GET /v2/me` | Same as `/v2/auth/me` (compat) |
| `GET /v2/tickets` | Ticket list |
| `GET /v2/tickets/:id` | Ticket detail |
| `GET /v2/directory/catalogs` | Published board directory catalogs |
| `POST /webhooks/telegram` | Citizen bot webhook |
| `POST /webhooks/telegram-worker` | Worker bot webhook |

## Auth

JWT issued by `POST /v2/auth/login` (email + `users.password_hash`). Protected routes require `Authorization: Bearer <token>`.

Set `JWT_SECRET` (min 32 characters) and `DATABASE_URL` in `.env.local`. Apply migration `007_user_password_auth.sql`, then seed passwords:

```bash
npm run seed:passwords
npm run seed:staff-profile-placeholder   # upload default avatar + backfill users without image_url
```

Default test password: `Vocal!Test2026` (see `scripts/seed-passwords.ts`).

### Local dev without JWT (`npm run dev`)

`npm run dev` sets `NODE_ENV=development`, which enables **dev auth bypass** only when a request has **no** `Authorization: Bearer` header. With a JWT, the signed-in user is used. Without a token, the API impersonates a user from the DB (`DEV_USER_ID`, else first `super_admin` in `ORG_ID`, else any active user).

- Disable: `DEV_BYPASS_AUTH=false` in `.env.local`
- Force on (e.g. `npm start`): `DEV_BYPASS_AUTH=true` (never in production)
- Pick user: `DEV_USER_ID=<uuid>`

`GET /health` returns `"auth": "dev-bypass"` when this mode is active.

### CORS (Flutter web / vocal-web)

In development, any `http://localhost:<port>` and `http://127.0.0.1:<port>` origin is allowed (e.g. Flutter `flutter run -d chrome`).

Defaults also include `http://localhost:5173`, `3000`, and `8080`. Add more in `.env.local`:

```bash
CORS_ORIGINS=http://localhost:8080,http://localhost:54321
```

## Telegram webhook (local)

Use a tunnel (cloudflared / ngrok) pointing to port 3003 (local stack API):

```
https://<tunnel>/webhooks/telegram
https://<tunnel>/webhooks/telegram-worker
```

## Pair with vocal-web

Start **vocal-api** on `:3003` and **vocal-web** on `:5173`. See `../LOCAL_DEV.md`.

### Orphaned profile photos

Abandoned presigned uploads (PUT done, `/me/photo/complete` never called) stay in S3. Sweep them with
`npm run sweep:profile-photos` (dry run; add `-- --apply` to delete, `-- --min-age-hours=N` to change the
24 h in-flight guard). S3 storage only; safe to run from cron.
