# Deployment

Trove can run as a compiled Node service or as a Docker Compose app service.

## Runtime Contract

Required to boot:

- `DATABASE_URL` (or `TROVE_STORE=memory` for an ephemeral in-process store)
- **One authentication mode**:
  - `TROVE_ALLOW_UNAUTHENTICATED=1` — localhost-only solo use (required in Docker / `NODE_ENV=production`; local dev with `NODE_ENV` unset runs unauthenticated automatically when no auth keys are set)
  - `TROVE_SERVICE_TOKENS` — static scoped bearer tokens for single-tenant or agent-only deployments
  - `CLERK_SECRET_KEY` + `CLERK_PUBLISHABLE_KEY` — multi-tenant Clerk auth (dashboard sign-in, per-user API keys, teams, and the claude.ai OAuth connector)

Optional:

- `PORT`, default `8787`
- `TROVE_ADMIN_EMAILS`, comma-separated admin emails for Clerk deployments
- `TROVE_SERVICE_OWNER_EMAIL`, optional Clerk account that env service tokens write as
- **AI & embeddings** (lexical search works with zero keys):
  - `OPENAI_API_KEY` — all-in-one key that automatically enables 1536-dim pgvector embeddings (`text-embedding-3-small`), graph chat answers, recall reranking, and write-time reconciliation
  - `TROVE_EMBEDDING_API_KEY` (plus optional `TROVE_EMBEDDING_BASE_URL`) — enables semantic embeddings alone without activating LLM chat/rerank/reconcile calls, or pairs OpenAI embeddings with a custom LLM gateway
  - `TROVE_EMBEDDING_PROVIDER` — `openai` (default when a key is set) or `none` to disable embeddings
  - `OPENAI_BASE_URL`, `TROVE_CHAT_MODEL`, `OPENROUTER_API_KEY`, `BASETEN_API_KEY`, `TROVE_LLM_PROVIDER` — configure LLM provider and model
  - `TROVE_RECALL_RERANK=0` / `TROVE_RECONCILE_JUDGE=0` — disable default-on AI features; `TROVE_DREAM=1` — enable background consolidation every 6h
- **Hosted SaaS integrations** (leave unset for self-hosting):
  - Dodo Payments billing (`DODO_PAYMENTS_*`, `TROVE_PRO_*_PRODUCT_ID`) — see [billing.md](billing.md)
  - R2 / S3 media storage (`RAW_BLOB_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`)
  - Lifecycle emails & alerts (`LOOPS_API_KEY`, `TROVE_SLACK_WEBHOOK_URL`, `TROVE_WAITLIST`) — see [lifecycle.md](lifecycle.md)
  - Observability & analytics (`LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`, `POSTHOG_PROJECT_TOKEN`)

`.env.example` is the complete list of what a deployment sets, and
`tests/env-surface.test.ts` enforces that: secrets, endpoints, identity,
topology, and the switches that decide which features are on. Nothing else is an
environment variable. Timeouts, intervals, retention windows, budgets, embedding
dimensions, and calibrated thresholds are named constants beside the code they
govern.

One resolver (`src/llmProvider.ts`) picks the endpoint for every LLM call —
graph chat, recall reranking, the reconcile judge, and dreaming. Set
`TROVE_LLM_PROVIDER` (`baseten` | `openrouter` | `openai`) to choose explicitly;
when unset, `BASETEN_API_KEY` wins, then `OPENROUTER_API_KEY` (unless both
`OPENAI_API_KEY` and `OPENAI_BASE_URL` are explicitly set), then
`OPENAI_API_KEY`. On custom OpenAI-compatible gateways (`OPENAI_BASE_URL` set to
Ollama, vLLM, DeepSeek, etc.), utility calls fall back to `TROVE_CHAT_MODEL`.
**Embeddings deliberately stay separate** (`src/embeddings.ts`, fixed at
`text-embedding-3-small` / 1536 dimensions): the vectors already stored were
produced by one model at one width, so pointing them elsewhere corrupts a column
rather than switching providers.

Service tokens use:

```text
token|actor_id|scope,scope
```

Example:

```bash
TROVE_SERVICE_TOKENS='agent-token|agent|graph:read,graph:write,graph:export;admin-token|admin-agent|graph:admin'
```

## Self-Hosted Multi-Tenant (Clerk)

You can run Trove for a team or multiple users straight from the prebuilt
`ghcr.io/anunay999/trove:latest` image with **zero rebuild**:

1. Set `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, and `TROVE_ADMIN_EMAILS` as
   runtime environment variables (and remove or set `TROVE_ALLOW_UNAUTHENTICATED=0`).
2. Leave all Dodo Payments variables unset.

Trove serves `CLERK_PUBLISHABLE_KEY` (and optional `POSTHOG_PROJECT_TOKEN`) to
the web dashboard at runtime via `GET /v1/config`. With billing keys unset:

- Billing, pricing UI, plan limits, and per-user SaaS rate limits are disabled
  (every account is unlimited).
- Clerk sign-ups are open by default (set `TROVE_WAITLIST=1` only if you want
  new accounts held for `/admin` approval).
- In-app Clerk organization creation is enabled in the team switcher.
- The claude.ai / Claude Desktop OAuth connector works out of the box (see
  [oauth.md](oauth.md)).

## Health Checks

- `GET /health` checks that the process is alive and reports store/auth mode.
- `GET /ready` checks that the backing store is reachable.
- `GET /v1/config` returns public runtime UI configuration (`clerkPublishableKey`, `billingEnabled`, `posthogToken`, `allowOrgCreation`, `selfHosted`).

Use `/ready` for load balancer and container health checks.

## Local Production Build

`docker-compose.yml` binds Postgres to host port `5433` by default (override with `TROVE_PG_PORT`):

```bash
npm ci
npm run build
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run db:migrate:prod
TROVE_SERVICE_TOKENS='agent-token|agent|graph:read,graph:write,graph:export;admin-token|admin-agent|graph:admin' \
  DATABASE_URL=postgres://trove:trove@localhost:5433/trove \
  npm run start:prod
```

## Docker Compose

For a ready-to-run self-hosted stack using the published multi-arch image, use
`docker-compose.selfhost.yml`:

```bash
docker compose -f docker-compose.selfhost.yml up -d
```

For local source builds via `docker-compose.yml`, start Postgres only:

```bash
docker compose up -d postgres
```

Or build and run the app service:

```bash
export TROVE_SERVICE_TOKENS='local-dev-token|local-agent|graph:admin'
docker compose --profile app up -d --build app
```

The container entrypoint (`Dockerfile`) runs:

```bash
node dist/scripts/applyMigrations.js && exec node dist/src/server.js
```

Using `exec` hands PID 1 directly to `node` once migrations succeed so `SIGTERM` shuts down the server and job worker cleanly. The runner (`src/migrate.ts`) records each applied file in `schema_migrations` with its checksum, so a migration runs once per database and later boots skip it; concurrent starts serialise on an advisory lock. Postgres readiness is handled by the Compose health check.

Verify:

```bash
curl http://localhost:8787/ready
TROVE_SERVICE_TOKEN=local-dev-token TROVE_MCP_URL=http://localhost:8787/mcp npm run test:e2e
```

## Worker

Graph writes enqueue durable `graph_job` rows for:

- `refresh_obsidian_projection`
- `lint_graph`
- `refresh_embeddings`
- `reconcile_node` (write-time reconciliation; conservative heuristic by default — the LLM judge runs once an LLM key exists, and `TROVE_RECONCILE_JUDGE=0` turns it off. Cost is bounded by construction: candidates beyond the calibrated `SKIP_DISTANCE` (0.45, a constant in `src/reconcile.ts`) are gated out, survivors are judged in one batched call per write, and an in-process per-owner-per-hour budget constant (`DEFAULT_RECONCILE_JUDGE_BUDGET = 100` in `src/reconcile.ts`) backstops bursts. Each worker tracks its own window and it resets on restart, so the distance gate — not the budget — is the real cost bound)
- `recall_self_test` (daily per owner)
- `dream` (offline consolidation, see `src/dream.ts`): at most every 6h when `TROVE_DREAM=1` (works in both single-tenant and multi-tenant modes). It writes supersedes edges and entity pages, never deletes, and retires unused notes only when a run's payload asks for it. Anyone can run it on demand with `enqueue_job` kind `dream`.

The API server runs an inline background worker by default (disable by passing `--no-autorun-jobs` to the server). To run a bounded one-off worker pass (default 10 jobs; pass a number to override):

```bash
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run jobs:run
# or with a custom limit:
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run jobs:run -- 25
```

In production, you can also run `npm run jobs:run:prod` from a cron, platform scheduled job, or separate worker process. The worker claims pending jobs with database row locking, so multiple workers can run safely. Embedding jobs report missing coverage when no provider is configured; with `OPENAI_API_KEY` or `TROVE_EMBEDDING_API_KEY` set (and `TROVE_EMBEDDING_PROVIDER` not `"none"`), they batch missing node revisions and **text chunks** into `pgvector`.

Stop only the app:

```bash
docker compose --profile app stop app
```

## Embedding Storage

The vector index is built on `text_chunk`, not `text_unit`: a chunk is a contiguous run of text units inside one section, capped by `CHUNK_TARGET_CHARS` (1200) and embedded with a written context prefix. Text units remain the citation grain — a semantic hit expands back to the units its chunk covers. One vector per line was 98% of the vector bytes and the direct cause of the 3 September disk-full outage.

### 1. Chunk backfill — no window needed

Nothing to run by hand. Every `refresh_embeddings` job chunks up to 50 un-chunked sources, embeds what is missing, then retires up to 500 per-line vectors whose source is fully chunked and embedded. The background worker drains it; watch `chunkedSources`, `embedded.textChunks` and `retiredTextUnitVectors` in the job results and wait for them to reach zero. Measured on the 188-file Scribe vault: 13,756 embeddable lines become 3,184 chunks, 76.9% fewer vectors.

Deleting rows does not shrink the table. The space comes back with the rewrite in step 2.

### 2. halfvec + tenant conversion — maintenance window

`scripts/convertEmbeddingStorage.ts` converts `embedding.embedding` to `halfvec(1536)` and stamps `embedding.tenant_id` on every row. Measured on 5,000 real-shaped 1536-dimension vectors: 16,669 → 8,404 bytes per row including the index, HNSW build 17.5 s → 7.6 s, recall unchanged. It is not a migration because the rewrite plus the HNSW rebuild cannot finish inside Railway's 120-second healthcheck window, and a retried boot would restart it.

**Run it after step 1 has drained** — the conversion is proportional to row count, so converting the smaller table is the whole point of the ordering.

```bash
# 1. Deploy first. Migration 021 adds the empty tenant_id column (catalog-only,
#    milliseconds), so every new vector is stamped from that moment on and the
#    script only has history to backfill.
# 2. Stop writers: pause the worker, put the API in maintenance.
# 3. Dry run — prints the plan, changes nothing.
DATABASE_URL=... npm run db:convert:embeddings
# 4. Apply.
DATABASE_URL=... npm run db:convert:embeddings -- --apply --parallel=2
```

What it does, and what it locks:

| Step | Lock | Notes |
| --- | --- | --- |
| `drop index embedding_hnsw_idx` | `ACCESS EXCLUSIVE`, instant | Semantic search falls back to an exact scan for the rest of the window: correct, just slower, and after step 1 the table is small enough to bear it. Migration 016 measured the tenant backfill *with* the index in place at 176 s, and the index doubling 481 MB → 996 MB with no way back but a REINDEX. Dropping first avoids both, and the index has to be rebuilt at the end regardless. |
| batched `update … set tenant_id` | row locks only | Resumable: the predicate (`tenant_id is null`) is the progress marker, so an interrupted run continues rather than restarting. `--batch=N`, default 5000. |
| `alter column … type halfvec(1536)` | `ACCESS EXCLUSIVE` for the whole rewrite | The long step. One pass reclaims the dead tuples the batch update just made *and* the space left by the per-line vectors step 1 retired. |
| `create index … halfvec_cosine_ops` | `ACCESS EXCLUSIVE` | ~18k vectors rebuild in seconds. `analyze` follows. |

Sizing the rebuild: an HNSW build wants `maintenance_work_mem` (`--maintenance-work-mem=`, default `256MB`) and, for parallel workers, shared memory. **The Trove container has only 62 MB of `/dev/shm`, so a build there needs `max_parallel_maintenance_workers = 0`** — the script's default. Production is Supabase, not the container, and has room; `--parallel=2` is safe there.

Safe to re-run: every step checks the catalog first, so a second run reports `already converted` and changes nothing.

### Before the script has run

Nothing breaks. `PgGraphStore` reads the embedding column's type and whether every row is stamped from the catalog at startup (`EmbeddingLayout` in `src/pgStore.ts`) and builds its probes to match: `::vector` with the tenant filter reached through the owning row before, `::halfvec` with a filter on `embedding.tenant_id` after. It re-checks an unconverted layout at most once a minute, so a server that was up while the script ran picks the conversion up without a restart. A fresh database (local, CI, a new deployment) is born converted: migration 021 does the same rewrite when the table is empty, where it is catalog-only.

## Production Notes

- Put the service behind TLS.
- Replace local service tokens with managed secrets.
- Keep Postgres backups and point-in-time recovery enabled.
- Use `GET /v1/export/obsidian` or `npm run export:obsidian` for Obsidian projections; do not sync generated markdown as canonical truth.
- Agents should use MCP Streamable HTTP at `/mcp`.
- Use `GET /v1/jobs`, `POST /v1/jobs`, `POST /v1/jobs/run`, or the MCP job tools for maintenance visibility and admin operations.
- Interfaces should use `GET /v1/events?afterCursor=...` or `events` for incremental sync checkpoints.
