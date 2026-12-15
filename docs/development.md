# Trove Development Guide

Practical contributor guide for setting up Trove locally, running PostgreSQL and the test suites, authoring migrations, and staying within the repository guardrails.

> **Looking for system internals?** See [Technical Architecture & Internals](architecture.md) for the 3-layer data model, HNSW retrieval/metadata filtering pipeline, write reconciliation, Hybrid Dreaming, `LISTEN/NOTIFY` outbox, auth/multi-tenancy, and LLM/embedding resolution. For end-user setup, see [README](../README.md) and [Quickstart](quickstart.md).

---

## Prerequisites

- **Node.js 22+** and `npm`
- **Docker** (for local PostgreSQL with `pgvector/pgvector:pg18`)

Install root and web dashboard dependencies (`postinstall` automatically installs `web/`):

```bash
npm install
```

---

## Local Setup & Database

Start the local Postgres database (mapped to host port `5433` by default to avoid colliding with a system Postgres on `5432`; override with `TROVE_PG_PORT`), bootstrap the schema, and apply all migrations in one step:

```bash
npm run setup
```

Equivalently, run each step explicitly:

```bash
docker compose up -d --wait postgres
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run db:schema   # fresh installs only
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run db:migrate
```

Create a local `.env` from the template:

```bash
cp .env.example .env
```

In local development (`NODE_ENV` unset), leaving both `TROVE_SERVICE_TOKENS` and Clerk keys unset runs with authentication disabled automatically. Without `DATABASE_URL`, the server and stdio MCP fall back to an ephemeral in-memory store (`TROVE_STORE=memory`).

Useful database helpers:

```bash
npm run db:logs        # tail Postgres container logs
npm run db:reset       # wipe local Postgres volume and re-run setup
```

---

## Running Locally

### API Server & Web Dashboard

```bash
# API server with watch reload on :8787
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run dev

# Web dashboard (Vite HMR on :5173, proxying /v1 to :8787)
npm run web:dev

# Or run both together
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run dev:all
```

To build the web bundle once and serve it directly from the API server at `http://localhost:8787`:

```bash
npm run web:build
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm start
```

When static token auth is enabled, the dashboard reads a bearer token from `localStorage.trove_token`.

### Full Docker Compose Stack

```bash
export TROVE_SERVICE_TOKENS='local-dev-token|local-agent|graph:admin'
docker compose --profile app up -d --build app
curl http://localhost:8787/ready
```

### MCP Server, CLI & Utility Scripts

```bash
# Local stdio MCP server (hosted Streamable HTTP is at http://localhost:8787/mcp)
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run mcp

# CLI against local or remote server
TROVE_BASE_URL=http://localhost:8787 TROVE_SERVICE_TOKEN=local-dev-token \
  npm run cli -- query Trove --limit 5

# Manually drain background jobs (the server also drains automatically via LISTEN/NOTIFY + 30s poll)
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run jobs:run

# Import / export an Obsidian markdown vault
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run import:vault -- ~/path/to/vault
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run export:obsidian -- exports/obsidian
```

For full command and protocol contracts, see [cli.md](cli.md), [mcp.md](mcp.md), and [agent-api.md](agent-api.md).

---

## Testing & Quality Checks

Tests live under `tests/` and run on Node's built-in test runner (`node:test`).

```bash
npm test              # run all unit & integration suites once
npm run test:watch    # re-run tests on file changes
npm run typecheck     # TypeScript typecheck (tsc --noEmit)
npm run lint          # lint src/, scripts/, and tests/ via oxlint
npm run check         # typecheck + lint
npm run web:build     # verify web/ TypeScript + production Vite bundle
```

### Running Store Suites Against PostgreSQL

By default, `npm test` runs store-backed suites against the fast in-memory store. Export `DATABASE_URL` to run the full suite against Postgres (matching CI, including Postgres-only suites such as `user-keys`, `isolation`, and `query-plans`):

```bash
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm test
```

Running against a real database writes test rows; clean up smoke/test artifacts afterward with:

```bash
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run db:clean:smoke -- --apply
```

### End-to-End Suites

End-to-end tests (`auth`, `mcp-http`) require a running server and opt in via `TROVE_E2E=1`:

```bash
# Start the server with matching read/write/admin tokens first, then:
TROVE_READ_TOKEN=read-token TROVE_WRITE_TOKEN=write-token TROVE_ADMIN_TOKEN=admin-token \
  npm run test:e2e
```

---

## Authoring Database Migrations

`db/migrations/*.sql` is the authoritative schema history; `db/schema.sql` is the bootstrap snapshot for fresh databases.

Rules enforced by [`src/migrate.ts`](../src/migrate.ts):

1. **Number sequentially**: add `db/migrations/NNN_short_description.sql` (zero-padded 3 digits) and keep `db/schema.sql` aligned for fresh installs.
2. **Never edit an applied migration**: `src/migrate.ts` stores each filename and its SHA-256 checksum in `schema_migrations`. Changing an already-applied file fails server boot.
3. **Make migrations idempotent where possible**: use `IF NOT EXISTS` / `IF EXISTS` so fresh databases bootstrapped from `db/schema.sql` apply cleanly.
4. **Concurrent indexes**: each file runs in its own transaction unless line 1 is exactly:
   ```sql
   -- trove:no-transaction
   ```
   Use this for single-statement `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...` migrations.
5. **Apply locally**: run `DATABASE_URL=... npm run db:migrate` (containers run `npm run db:migrate:prod` automatically on startup under a Postgres advisory lock).

Additional maintenance scripts:

- `npm run db:backfill:search` — backfill stored `search_tsv` columns on legacy databases.
- `npm run db:convert:embeddings` — convert legacy `embedding` storage layout (`vector` → `halfvec` / `tenant_id` backfill).

---

## Environment Surface Guardrail (`tests/env-surface.test.ts`)

`npm test` runs [`tests/env-surface.test.ts`](../tests/env-surface.test.ts), which strictly governs environment variables across the repo:

- **Every deployment variable read in `src/` must be documented in `.env.example`**, and every variable in `.env.example` must be read by `src/` (except `LANGFUSE_BASE_URL`, which is consumed directly by the Langfuse SDK).
- **Hard cap of 38 documented variables** (`MAX_DOCUMENTED = 38`). Only secrets, endpoints, identity, topology, and feature switches belong in `.env.example`.
- **No tuning knobs in env**: timeouts, intervals, retention windows, budgets, embedding dimensions, and calibrated thresholds must be **named constants** next to the code they govern so changes are reviewable in git.
- **Test seams stay out of `.env.example`**: test/GitOps-only overrides (currently only `TROVE_POLICY_FILE`) must be declared in `TEST_SEAMS` inside `tests/env-surface.test.ts` and never documented as operator config.
- **Use `src/flags.ts` for feature switches**:
  - `featureEnabled(value)` for default-on features (only `0`/`false`/`no`/`off` turns them off).
  - `optedIn(value)` for strict opt-in features (only `1`/`true`/`yes`/`on` turns them on).

---

## Repository Map

| Path | Contents |
|---|---|
| `src/` | Hono HTTP API (`server.ts`), MCP server & tools (`mcpServer.ts`, `mcpTools.ts`), Postgres & memory stores (`pgStore.ts`, `store.ts`), retrieval/packing (`recall.ts`, `rerank.ts`), reconciliation & dreaming (`reconcile.ts`, `dream.ts`, `dreamModel.ts`), outbox/worker (`pgNotify.ts`, `jobWorker.ts`, `liveEvents.ts`), auth & providers (`auth.ts`, `llmProvider.ts`, `embeddings.ts`) |
| `web/` | Vite + React + shadcn dashboard (Overview KPIs, interactive Graph explorer, Graph Chat, Admin/Settings) |
| `db/` | `schema.sql` bootstrap snapshot and incremental `migrations/*.sql` |
| `scripts/` | CLI (`trove.ts`), migration runner (`applyMigrations.ts`), job runner (`runJobs.ts`), vault import/export, calibration and maintenance scripts |
| `tests/` | `node:test` unit, Postgres integration, query-plan, metadata/provenance, env-surface, and e2e test suites |
| `docs/` | User guides (`quickstart.md`, `agent-usage.md`, `agent-api.md`, `mcp.md`, `cli.md`, `deployment.md`), optional SaaS guides (`billing.md`, `lifecycle.md`, `oauth.md`), and [architecture & technical reports](architecture.md) |
