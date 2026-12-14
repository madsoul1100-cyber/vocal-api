# Bharosa / vocal-api — Agent Rules

**Source of truth for AI agents.** Cursor rules under `.cursor/rules/` point here. Keep them in sync when this file changes.

## Hard limits

- Work on **`dev` only** (or short-lived branches from `dev`). **`main` is production** — never commit/push there unless the owner asks for a release. No force-push, no `--no-verify`, no amend unless asked.
- **Never** open, print, or commit secrets: `.env`, `.env.*`, `.env.local`, credentials, keys, or similar.
- **Never run migrations, seeds, or DB setup against a non-local database.** If `DATABASE_URL` points at RDS, staging, or production — do not migrate. Prefer local Postgres; ask the owner before any remote DB write.
- Tests and checks must use **local Postgres, mocks, or pure offline scripts** — never real AWS, Twilio, Sarvam, or production APIs from the agent.
- Scope: only files needed for the task. No drive-by refactors.

## Stack

- **Language:** TypeScript (ESM, `"type": "module"`).
- **Runtime:** Node.js via **Express** (`src/app.ts`, `src/index.ts`).
- **Validation:** Zod. Auth: JWT (`jsonwebtoken`) + bcrypt.
- **DB:** Prefer **`DATABASE_URL`** (PostgreSQL / RDS) via `pg` and `src/lib/db.ts`. Queries go through the query-builder style client in `src/lib/dbClient.ts` (PostgreSQL adapter); `DATABASE_URL` is required.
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

- Every DB / migration / seed / import / backfill script needs **Sumukha's OK** first.
- **Never** point `DATABASE_URL` at a non-local DB from Claude. Prefer local Postgres only.
- Package scripts: `npm run db:*` (includes `db:migrate`, `db:setup`, `db:check`), `seed:*`, `backfill:*`, `import:*`.
- Never point evals at production (`GUIDE_BASE` defaults to `http://localhost:3001`).

## Testing

Safe offline checks (default for agents):

```bash
npm run typecheck
npx tsx scripts/guide-unit-checks.ts
npx tsx scripts/electricity-unit-checks.ts
```

Needs **Sumukha's OK** first:

- Any DB / migration / seed / import / backfill (`npm run db:*`, `seed:*`, `backfill:*`, `import:*`, `scripts/test-user-relations.ts`, …)
- Anything calling **Sarvam** or other live APIs (`scripts/sarvam-hello.mjs` is denied in Claude settings)
- Guide HTTP evals (`node scripts/guide-conversation-evals.mjs`)

There is no `npm test` / `npm run lint` yet — use typecheck + the two offline unit-check scripts.

## Cursor rules

`.cursor/rules/*.mdc` must stay aligned with this file. Prefer pointing here over duplicating policy.
