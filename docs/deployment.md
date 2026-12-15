# Deployment & Self-Hosting

Run Trove on your own server, Docker host, or Railway using the prebuilt multi-arch image (`ghcr.io/anunay999/trove:latest` — `linux/amd64` and `linux/arm64`, API + Web UI bundled together) or from source.

> Looking for deep technical internals (outbox worker mechanics, HNSW query plans, vector indexing, or database schema)? See **[docs/architecture.md](architecture.md)**.

---

## 1. Quick Pick: Choose Your Auth Mode

Trove requires **one** authentication mode at startup. In Docker or `NODE_ENV=production`, Trove refuses to boot unauthenticated unless you explicitly opt in.

| Mode | Best for | What to set |
|---|---|---|
| **A. Unauthenticated (Localhost)** | Solo local use bound to `127.0.0.1` | `TROVE_ALLOW_UNAUTHENTICATED=1` |
| **B. Static Bearer Tokens** | Single-tenant server or agent-only deployments | `TROVE_SERVICE_TOKENS` (and remove/set `TROVE_ALLOW_UNAUTHENTICATED=0`) |
| **C. Multi-Tenant Clerk** | Teams, dashboard login, per-user API keys, claude.ai OAuth | `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `TROVE_ADMIN_EMAILS` |

### Mode A — Localhost-Only Unauthenticated

Default in `docker-compose.selfhost.yml` (safe **only** while bound to `127.0.0.1`):

```bash
TROVE_ALLOW_UNAUTHENTICATED=1
```

*(In local dev with `NODE_ENV` unset, leaving both `TROVE_SERVICE_TOKENS` and Clerk keys unset automatically runs with auth disabled.)*

### Mode B — Static Bearer Tokens

Generate a token with `openssl rand -hex 16` and pass semicolon-separated `token|actor_id|scope,scope` entries:

```bash
TROVE_ALLOW_UNAUTHENTICATED=0
TROVE_SERVICE_TOKENS='trove_<agent-token>|my-agent|graph:read,graph:write,graph:export;trove_<admin-token>|admin|graph:admin'
```

Available scopes: `graph:read`, `graph:write`, `graph:export`, `graph:admin`.

### Mode C — Multi-Tenant Clerk Auth (Teams & Dashboard Login)

Run multi-user Trove straight from the prebuilt `ghcr.io/anunay999/trove:latest` image with **zero image rebuild**:

```bash
TROVE_ALLOW_UNAUTHENTICATED=0
CLERK_SECRET_KEY=sk_live_...
CLERK_PUBLISHABLE_KEY=pk_live_...
TROVE_ADMIN_EMAILS=you@example.com
```

How runtime Clerk self-hosting works:
- Trove delivers `CLERK_PUBLISHABLE_KEY` to the Web UI at runtime via `GET /v1/config` — no frontend rebuild needed.
- Leave all Dodo Payments variables unset, and Trove automatically keeps **billing, pricing UI, plan limits, and SaaS rate limits OFF** (every account is unlimited).
- **Sign-ups stay open** by default (set `TROVE_WAITLIST=1` only if you want new users held for `/admin` approval).
- **In-app organization creation** is enabled in the dashboard team switcher so users can create teams and invite members directly (see [docs/workspaces.md](workspaces.md)).
- The **claude.ai / Claude Desktop OAuth connector** works out of the box (see [docs/oauth.md](oauth.md)).

---

## 2. Environment Variables Reference

[`.env.example`](../.env.example) is the complete list of environment variables Trove reads (enforced by `tests/env-surface.test.ts`). Operational constants like timeouts, intervals, and calibrated thresholds live beside the code they govern rather than as env vars.

### Required to Boot & Auth

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | Postgres connection string (with `pgvector`). Required unless `TROVE_STORE=memory`. |
| `TROVE_STORE` | `postgres` (if `DATABASE_URL` set) else `memory` | Storage driver: `postgres` for persistent data, or `memory` for an ephemeral in-process store. |
| `PORT` | `8787` | HTTP port for API, MCP (`/mcp`), and Web UI. |
| `TROVE_ALLOW_UNAUTHENTICATED` | unset | Set to `1` to allow unauthenticated localhost-only access in Docker / `NODE_ENV=production`. |
| `TROVE_SERVICE_TOKENS` | unset | Static bearer tokens (`token\|actor_id\|scope,scope;...`). |
| `CLERK_SECRET_KEY` | unset | Clerk backend secret key (enables Mode C multi-tenant auth). |
| `CLERK_PUBLISHABLE_KEY` | unset | Clerk frontend publishable key (served at runtime via `GET /v1/config`). |
| `TROVE_ADMIN_EMAILS` | unset | Comma-separated admin email addresses for Clerk deployments. |
| `TROVE_SERVICE_OWNER_EMAIL` | unset | Optional Clerk account email that `TROVE_SERVICE_TOKENS` write on behalf of. |

### Optional — AI, Embeddings & Search

Keyword search, regex `grep`, metadata filtering, and graph traversal work with **zero AI keys**. Add any of the variables below to enable semantic search or LLM features:

| Variable | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | unset | All-in-one key: enables 1536-dim embeddings, Graph Chat, recall reranking, and write reconciliation. |
| `OPENAI_BASE_URL` | OpenAI default | Custom OpenAI-compatible gateway URL (Ollama, vLLM, DeepSeek, etc.). |
| `TROVE_CHAT_MODEL` | provider default | Chat / utility model name (used on custom gateways and Graph Chat). |
| `OPENROUTER_API_KEY` | unset | OpenRouter API key for LLM calls. |
| `BASETEN_API_KEY` | unset | Baseten API key for LLM calls. |
| `TROVE_LLM_PROVIDER` | auto | Force LLM provider: `baseten`, `openrouter`, or `openai`. |
| `TROVE_EMBEDDING_API_KEY` | unset | Dedicated OpenAI key for embeddings only (does not turn on LLM chat/rerank/reconcile). |
| `TROVE_EMBEDDING_BASE_URL` | `https://api.openai.com/v1` | Base URL for the embeddings endpoint. |
| `TROVE_EMBEDDING_PROVIDER` | auto when key set | `openai` or `none` (use `none` to disable embeddings even when `OPENAI_API_KEY` is set). |
| `TROVE_RECALL_RERANK` | on when LLM key set | Set to `0` (`false`/`off`) to disable read-time LLM reranking. |
| `TROVE_RECONCILE_JUDGE` | on when LLM key set | Set to `0` (`false`/`off`) to disable write-time LLM supersession checks. |
| `TROVE_DREAM` | off | Set to `1` to enable background graph consolidation (runs at most every 6 hours). |

### Optional — Hosted SaaS Integrations (Leave Unset for Self-Hosting)

You do **not** need any of these for self-hosting:

| Group | Variables | Purpose |
|---|---|---|
| **Billing (Dodo Payments)** | `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_ENVIRONMENT` (`test_mode`\|`live_mode`), `TROVE_PRO_PRODUCT_ID`, `TROVE_PRO_ANNUAL_PRODUCT_ID`, `TROVE_PRO_FOUNDING_PRODUCT_ID` | Optional SaaS plans & quotas (off unless API key, webhook key, and Pro product ID are all set). See [billing.md](billing.md). |
| **Binary Media Storage (R2 / S3)** | `RAW_BLOB_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Optional object storage for PDF, image, and audio uploads (returns `501 storage_not_configured` when unset). |
| **Lifecycle Emails, Alerts & Waitlist** | `LOOPS_API_KEY`, `TROVE_SLACK_WEBHOOK_URL`, `TROVE_WAITLIST` | Optional Loops transactional/lifecycle events, Slack alerts, and signup approval waitlist (`TROVE_WAITLIST=1`). See [lifecycle.md](lifecycle.md). |
| **Observability & Analytics** | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`, `POSTHOG_PROJECT_TOKEN` | Optional Langfuse LLM tracing and runtime PostHog analytics (served via `/v1/config` and proxied through `/pulse/*`). |

---

## 3. Copy-Paste AI & Embeddings Recipes

Embeddings always use `text-embedding-3-small` (1536 dimensions) to match the `pgvector` column width, and stay intentionally separate from your chat LLM provider.

### Recipe A — OpenAI All-in-One (Simplest)

Turns on semantic search, Graph Chat, recall reranking, and write reconciliation in one line:

```bash
OPENAI_API_KEY=sk-...
```

### Recipe B — Semantic Embeddings Only (Zero LLM Spend)

Turns on 1536-dim semantic search without enabling Graph Chat, recall reranking, or write-time LLM reconciliation:

```bash
TROVE_EMBEDDING_API_KEY=sk-...
```

### Recipe C — OpenRouter or Baseten + OpenAI Embeddings

Use OpenRouter (or Baseten) for Graph Chat / reranking / reconciliation while keeping OpenAI for 1536-dim embeddings:

```bash
OPENROUTER_API_KEY=sk-or-...
# or: BASETEN_API_KEY=...
# optional explicit override: TROVE_LLM_PROVIDER=openrouter
TROVE_EMBEDDING_API_KEY=sk-...
```

### Recipe D — Custom Gateway (Ollama, vLLM, DeepSeek)

Point LLM calls at any OpenAI-compatible gateway and pick your model. Either pair with OpenAI embeddings or disable embeddings with `TROVE_EMBEDDING_PROVIDER=none`:

```bash
OPENAI_API_KEY=ollama
OPENAI_BASE_URL=http://host.docker.internal:11434/v1
TROVE_CHAT_MODEL=llama3.1

# Option 1: Pair with OpenAI embeddings
TROVE_EMBEDDING_API_KEY=sk-...
TROVE_EMBEDDING_BASE_URL=https://api.openai.com/v1

# Option 2: No embeddings (lexical search + local LLM chat only)
# TROVE_EMBEDDING_PROVIDER=none
```

*(See [docs/architecture.md](architecture.md) for the exact LLM provider precedence order.)*

---

## 4. Running in Production

### Docker Compose (Recommended)

Use `docker-compose.selfhost.yml` to run the prebuilt `ghcr.io/anunay999/trove:latest` image alongside `pgvector/pgvector:pg18`:

```bash
curl -fsSLO https://raw.githubusercontent.com/anunay999/trove/main/docker-compose.selfhost.yml
# Edit auth mode & optional AI keys in docker-compose.selfhost.yml, then start:
docker compose -f docker-compose.selfhost.yml up -d
```

To build from a local source checkout instead:

```bash
# Postgres only (binds to host port 5433 by default)
docker compose up -d postgres

# Or build and run the app container
export TROVE_SERVICE_TOKENS='trove_<token>|my-agent|graph:admin'
docker compose --profile app up -d --build app
```

### Railway

Trove includes [`railway.json`](../railway.json) preconfigured to build from `Dockerfile` and poll `/ready` (120-second healthcheck timeout).

1. Create a new Railway project from this repository and attach a **Postgres** service with the `pgvector` extension enabled.
2. Set `DATABASE_URL` (linked from Postgres), your chosen auth variables (`TROVE_SERVICE_TOKENS` or Clerk keys), and any optional AI keys.
3. Deploy — migrations run automatically on boot before the HTTP server starts accepting traffic.

### Compiled Node Build (Bare Metal / VM)

```bash
npm ci
npm run build
DATABASE_URL=postgres://trove:trove@localhost:5433/trove npm run db:migrate:prod
TROVE_SERVICE_TOKENS='trove_<token>|agent|graph:read,graph:write,graph:export' \
  DATABASE_URL=postgres://trove:trove@localhost:5433/trove \
  npm run start:prod
```

---

## 5. Migrations, Health Checks, Jobs & Backups

### Automatic Database Migrations

The Docker container entrypoint runs:

```bash
node dist/scripts/applyMigrations.js && exec node dist/src/server.js
```

- Each migration is checksummed in `schema_migrations` and serialized with a Postgres advisory lock, so concurrent restarts are safe and already-applied migrations are skipped.
- `exec` hands PID 1 directly to `node` so `SIGTERM` drains the HTTP server and background worker cleanly.
- To run migrations manually outside Docker: `DATABASE_URL=... npm run db:migrate:prod`.

### Health Checks & Runtime Config

| Endpoint | Purpose |
|---|---|
| `GET /ready` | **Use for load balancers & containers.** Verifies the backing database is reachable. |
| `GET /health` | Process liveness check plus active store and auth mode. |
| `GET /v1/config` | Public runtime UI config (`clerkPublishableKey`, `billingEnabled`, `posthogToken`, `allowOrgCreation`, `selfHosted`). |

Quick post-deploy verification:

```bash
curl http://localhost:8787/ready
TROVE_SERVICE_TOKEN=<your-admin-token> TROVE_MCP_URL=http://localhost:8787/mcp npm run test:e2e
```

### Background Worker

The API server runs an inline background worker by default (embedding new writes, linting, write-time reconciliation, and optional `TROVE_DREAM=1` consolidation).

- To run workers separately (cron or dedicated container), start the API with `--no-autorun-jobs` and execute:
  ```bash
  DATABASE_URL=... npm run jobs:run:prod
  # Or pass a custom batch limit in dev:
  DATABASE_URL=... npm run jobs:run -- 25
  ```
- Inspect or enqueue jobs via `GET /v1/jobs`, `POST /v1/jobs`, or `POST /v1/jobs/run` (admin scope).

### Backups & Production Checklist

- **Terminate TLS** in front of Trove (Caddy, Nginx, Cloudflare, Railway, or Fly.io) and never expose `TROVE_ALLOW_UNAUTHENTICATED=1` outside `127.0.0.1`.
- **Store secrets in a secret manager** rather than committing `.env` files.
- **Back up Postgres** with automated snapshots and point-in-time recovery (`pg_dump` / managed Postgres backups). The Postgres volume (`trove-postgres` in Compose) is your single source of truth.
- **Readable markdown snapshots (optional):** Export an Obsidian-compatible projection anytime with `GET /v1/export/obsidian` or `npm run export:obsidian` (keep Postgres as the canonical store).
- **MCP clients** should connect over Streamable HTTP at `/mcp`.

<details>
<summary>Upgrading a legacy pre-chunk database to halfvec(1536) embeddings</summary>

Fresh databases are already created with `halfvec(1536)` + `tenant_id` on `embedding` — you can skip this entirely for new deployments.

If you are upgrading an older database that stored per-line `vector(1536)` embeddings:
1. Deploy the new release first and let the background `refresh_embeddings` worker finish chunking and retiring per-line vectors (`retiredTextUnitVectors` reaches `0`).
2. Pause writers, preview the conversion plan, and apply during a short maintenance window:
   ```bash
   # Dry run (read-only plan)
   DATABASE_URL=... npm run db:convert:embeddings
   # Apply (use --parallel=0 inside small containers with 62 MB /dev/shm; --parallel=2 on managed Postgres)
   DATABASE_URL=... npm run db:convert:embeddings -- --apply --parallel=2
   ```

The server automatically detects both layouts at runtime without downtime before conversion. For full lock and sizing internals, see [docs/architecture.md](architecture.md).

</details>
