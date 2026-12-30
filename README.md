# Coffee Inventory

[Read the pilot plan and stop criteria](PLAN.md). The first experiment is a printable weekly café review.

Run `npm ci --legacy-peer-deps` and `npm run dev`, then open http://localhost:3000. Try the example or paste tab-separated rows from a spreadsheet without a header. The review runs in browser memory. Print to PDF before refreshing. Do not commit café records.

Use one location and one consistent weekly cutoff. Each row contains item, unit, opening count, received, logged waste, usage predicted by sales and recipes, closing count and dollars per unit. Use the same unit across each row. Enter zero only when confirmed. Leave an uncertain value blank, including usage if a modifier is unmapped. Exclude transfers and production until reconciled. This manual preview does not read the database, import raw POS exports, verify inputs or submit orders.

See [engineering notes](CLAUDE.md) for the separate Postgres audit workflow and tests. Run `npm run typecheck`, `npm run lint` and `npx vitest run tests/engine` for local checks. Full tests require a disposable test database and `npm run db:test:setup`.
