# Local setup (Mac or Windows)

Prerequisites: Docker Desktop, Node 22 (20 or newer works), npm.

1. Start Postgres (dev only, localhost:5432):

        docker compose up -d

2. Create your env file. The example values already match docker-compose.yml (dev-only credentials).

        cp .env.example .env

3. Install and set up the database:

        npm ci
        npm run db:push
        npm run db:triggers
        npm run db:test:setup
        npm run db:seed

4. Run the app and tests:

        npm run dev
        npm test

Notes:
- DATABASE_URL_TEST must point at a database whose name ends in _test (cafe_inventory_test); db:test:setup creates it.
- db:reset refuses to run when NODE_ENV=production.
- Do not copy node_modules between machines; run npm ci on each one.
- The older Downloads/coffee-inventory copy (drizzle/ migrations folder) is a different, earlier schema workflow. This repo uses drizzle-kit push plus db:triggers.