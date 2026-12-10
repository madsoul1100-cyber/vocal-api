# Bharosa / vocal-api — Agent Rules

**Source of truth for AI agents.** Cursor rules under `.cursor/rules/` point here. Keep them in sync when this file changes.

## Hard limits

- Work on **`dev` only** (or short-lived branches from `dev`). **`main` is production** — never commit/push there unless the owner asks for a release. No force-push, no `--no-verify`, no amend unless asked.
- **Never** open, print, or commit secrets: `.env`, `.env.*`, `.env.local`, credentials, keys, or similar.
- **Never run migrations, seeds, or DB setup against a non-local database.** If `DATABASE_URL` / Supabase points at RDS, staging, or production — do not migrate. Prefer local Postgres; ask the owner before any remote DB write.
- Tests and checks must use **local Postgres, mocks, or pure offline scripts** — never real Supabase, AWS, Twilio, Sarvam, or production APIs from the agent.
- Scope: only files needed for the task. No drive-by refactors.

## Stack

- **Language:** TypeScript (ESM, `"type": "module"`).
- **Runtime:** Node.js via **Express** (`src/app.ts`, `src/index.ts`).
- **Validation:** Zod. Auth: JWT (`jsonwebtoken`) + bcrypt.
- **DB:** Prefer **`DATABASE_URL`** (PostgreSQL / RDS) via `pg` and `src/lib/db.ts`. Legacy path: Supabase JS (`src/lib/supabase.ts`) when `DATABASE_URL` is unset.
- **Other integrations:** AWS S3/SES, Twilio, Sarvam, WhatsApp/Telegram webhooks — do not call live remotes from agent-driven checks.
- Tooling: `tsx`, `tsc` / `tsc-alias`. No Jest/Vitest in-repo today.

## Layout

| Path | Role |
|------|------|
| `src/routes/v2/` | Primary HTTP API (Flutter / Bharosa) |
| `src/routes/v1/` | Legacy (vocal-web); do not add new v1 surface |
| `src/services/` | Business logic |
| `src/lib/` | DB, auth helpers, shared libs |
| `src/modules/` | Domain modules (e.g. Bharosa guide/electricity) |
| `scripts/` | Migrate, seed, offline unit checks, evals |
| `docs/` | Deploy, handoffs, regression suite |

## API conventions

- **v2 only for new work.** Citizens: `/v2/public/*`. Staff: `/v2/*`, `/v2/bharosa/*`.
- Match existing route shapes; keep logic in `services/`, thin handlers in `routes/`.
- Document contract changes for the Flutter app (`docs/` / handoff notes) in the same change when behaviour shifts.

## Migrations & data

- Migrate/seed commands (`npm run db:migrate`, `db:setup`, `seed:*`, import scripts): **ask first**, and only against **local** Postgres.
- `npm run db:check` hits whatever `DATABASE_URL` is configured — treat as dangerous if that URL is remote; do not run it casually.
- Never point evals at production (`GUIDE_BASE` defaults to `http://localhost:3001`).

## Tests / checks (no formal test runner)

Offline (safe default for agents):

```bash
npx tsx scripts/guide-unit-checks.ts
npx tsx scripts/electricity-unit-checks.ts
npm run typecheck
```

Needs local API / may hit LLM or configured DB — **ask** before running:

- `node scripts/guide-conversation-evals.mjs` (HTTP to `GUIDE_BASE`)
- `node scripts/guide-mock-chats.mjs` (localhost API)
- `scripts/test-user-relations.ts`, `db:check`, seeds, backfills (use env DB — can be remote)
- `scripts/sarvam-hello.mjs` (live Sarvam API)

There is no `npm test` / `npm run lint` yet — use **typecheck** + offline unit-check scripts.

## Cursor rules

`.cursor/rules/*.mdc` must stay aligned with this file. Prefer pointing here over duplicating policy.
