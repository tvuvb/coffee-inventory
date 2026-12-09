# Cafe Inventory & Weekly TvA Audit

Coffee shop inventory app: POS CSV ingestion -> theoretical usage -> weekly Theoretical-vs-Actual (TvA) audit.
Stack: Next.js (see AGENTS.md — read `node_modules/next/dist/docs/` before Next code), Drizzle ORM, Postgres (Docker `cafe-postgres`), Vitest.

## Non-negotiable rules

1. **Strict TypeScript.** `strict` and `noUncheckedIndexedAccess` stay on. No `any`, no `@ts-ignore`, no non-null `!` to silence the compiler.
2. **Quantities are integer micro-units.** Base units are `g`, `ml`, `ea`; 1 unit = 1,000,000 micro-units. Stored as BIGINT, handled as JS `number` (must be `Number.isSafeInteger`). Never use floats for quantities.
3. **Money is integer cents** (BIGINT). Never use floats for currency. When a ratio is unavoidable (qty × cost / pack size) use the BigInt helpers in `src/engine/money.ts` with explicit half-away-from-zero rounding.
4. **`inventory_ledger` is append-only.** Insert only. Corrections are new compensating rows. A DB trigger (`src/db/append-only.sql`) rejects UPDATE/DELETE; never work around it.
5. **Tests.** All math and ingestion logic must have Vitest unit tests in `tests/` (mirroring `src/`). Engine code in `src/engine/` is pure (no DB, no clock, no I/O) so it is testable. `npx vitest run` must pass before finishing any task.
6. **DB constraints mirror domain rules** (CHECKs, unique indexes). Idempotency keys: `(location_id, file_hash)` for batches, `(location_id, external_line_id)` for POS lines.

## Commands
- `npx vitest run` — tests
- `npx drizzle-kit push` — sync schema to local DB, then `npm run db:triggers`
- `npm run db:check` — verify DB connection
- Secrets live in `.env` (gitignored); keep `.env.example` current.
