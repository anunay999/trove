# Deployment & Self-Hosting

Run Trove on your own server, Docker host, or Railway using the prebuilt multi-arch image (`ghcr.io/anunay999/trove:latest` — `linux/amd64` and `linux/arm64`, API + Web UI bundled together) or from source.

> Looking for deep technical internals (outbox worker mechanics, HNSW query plans, vector indexing, or database schema)? See **[docs/architecture.md](architecture.md)**.

---

## 1. Quick Pick: Choose Your Auth Mode

Trove requires **one** authentication mode at startup. In Docker or `NODE_ENV=production`, Trove refuses to boot unauthenticated unless you explicitly opt in.

| Mode | Best for | What to set |
|---|---|---|
| **A. Unauthenticated (Localhost)** | Solo local use bound to `127.0.0.1` | `TROVE_ALLOW_UNAUTHENTICATED=1` |
| **B. Static Bearer Tokens (Headless Multi-Org)** | Company self-hosting, multi-org isolated graphs, backend pipelines, and agent/MCP fleets (no Clerk required) | `TROVE_SERVICE_TOKENS` (and `TROVE_ALLOW_UNAUTHENTICATED=0`) |
| **C. Multi-Tenant Clerk** | Human web dashboard login, per-user API keys, Clerk teams, claude.ai OAuth | `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `TROVE_ADMIN_EMAILS` |

### Mode A — Localhost-Only Unauthenticated

Default in `docker-compose.selfhost.yml` (safe **only** while bound to `127.0.0.1`):

```bash
TROVE_ALLOW_UNAUTHENTICATED=1
```

*(In local dev with `NODE_ENV` unset, leaving both `TROVE_SERVICE_TOKENS` and Clerk keys unset automatically runs with auth disabled.)*

### Mode B — Static Bearer Tokens & Headless Multi-Org Admin

Generate a token with `openssl rand -hex 24` and pass semicolon-separated `token|actor_id|scope,scope` entries:

```bash
TROVE_ALLOW_UNAUTHENTICATED=0
TROVE_SERVICE_TOKENS='trove_admin_<secret>|company-admin|graph:admin'
```

Available scopes: `graph:read`, `graph:write`, `graph:export`, `graph:admin`.

A `graph:admin` token unlocks the **Admin Orgs & Isolated Graphs** manager across all three surfaces — the built-in **Web UI** (`/admin` + header Graph Switcher), the **CLI** (`orgs`/`graphs`/`keys`/`upload --space`), and the **REST API** (`/v1/admin/orgs/*`) — so you can create separate organizations and graphs, mint pinned `trove_*` space keys for each team or agent, and target any graph with **no Clerk account required**. See [Section 2](#2-company-self-hosting-admin-account--multi-org-workflow) below for the full step-by-step workflow.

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
- You can start in Mode B (token-based) and add Clerk later on the same Postgres database — all existing orgs, isolated graphs, and pinned `trove_*` keys keep working, and Clerk admins listed in `TROVE_ADMIN_EMAILS` can also manage them in `/admin` and `/v1/admin/orgs/*`.

---

## 2. Company Self-Hosting: Admin Account & Multi-Org Workflow

If your company wants one self-hosted Trove server backing multiple departments, customers, or products — each with a **100% isolated knowledge graph** — you can run the entire workflow with just Postgres and one master admin token (**no Clerk required**).

Operators can manage organizations, isolated graphs, pinned keys, document uploads, and live graph switching through whichever surface fits best:
- **Web UI (no Clerk required):** Open your Trove URL, connect with your `TROVE_SERVICE_TOKENS` `graph:admin` token, open the **Admin** (`/admin`) tab to create orgs, graphs, and show-once pinned `trove_*` keys (plus suspend, wipe, or delete), and use the **header Graph Switcher** to inspect any isolated graph across Overview, Graph View, Activity, and space-aware MCP snippets in **Agents**. Teammates given a pinned `trove_*` key can also paste it into the same Web UI and see their graph with a locked space pill.
- **CLI:** Use `npm run cli -- orgs|graphs|keys|upload` with `--space <org>/<graph>` or `TROVE_SPACE=<org>/<graph>` (see [docs/cli.md](cli.md)).
- **REST API:** Call `/v1/admin/orgs/*` and `POST /v1/sources/upload` directly with `X-Trove-Space` (see [docs/agent-api.md](agent-api.md#5-admin-orgs-isolated-graphs--pinned-keys)).

### Step 1 — Set Your Master Admin Token (No Clerk Required)

Generate a master secret and boot Trove in Mode B:

```bash
export ADMIN_TOKEN="trove_admin_$(openssl rand -hex 24)"
```

Set these environment variables on your Trove container (for example in `docker-compose.selfhost.yml` or Railway):

```bash
TROVE_ALLOW_UNAUTHENTICATED=0
TROVE_SERVICE_TOKENS="${ADMIN_TOKEN}|company-admin|graph:admin"
# Optional: enable semantic search & Graph Chat
# OPENAI_API_KEY=sk-...
```

Keep `$ADMIN_TOKEN` strictly in your backend / ops secret store. End users and agents never receive it.

### Step 2 — Create an Organization, Isolated Graphs & Pinned Keys

Choose any of the three interfaces below — they all write to the exact same Postgres tables:

**Option A — Web UI (`/admin`, no Clerk required):**
1. Open your Trove URL (e.g. `https://trove.acme.com`) and paste `$ADMIN_TOKEN` into the Connect token form.
2. Click **Admin** in the top navigation bar (`/admin`) to open the **Organizations & Isolated Graphs** panel.
3. Create an org (`acme`), add isolated graphs (`eng`, `sales`), and mint a show-once pinned `trove_*` key for each graph.
4. Use the **header Graph Switcher** (or **Open in Graph** inside `/admin`) to switch live between `All / Default`, `acme / eng`, and `acme / sales`. The **Agents** tab automatically updates MCP config snippets for the active graph.

**Option B — CLI (`scripts/trove.ts`):**

```bash
export TROVE_BASE_URL="https://trove.acme.com"   # or http://127.0.0.1:8787 locally
export TROVE_SERVICE_TOKEN="$ADMIN_TOKEN"

npm run cli -- orgs create acme "Acme Corp"
npm run cli -- graphs create acme eng "Engineering"
npm run cli -- graphs create acme sales "Sales"
npm run cli -- keys create acme eng "eng-agents" --scopes read,write
```

**Option C — REST API (`curl`):**

```bash
export TROVE_URL="https://trove.acme.com"   # or http://127.0.0.1:8787 locally

# 1. Create an organization (or use PUT /v1/admin/orgs/acme for idempotent upsert)
curl -fsS -X POST "$TROVE_URL/v1/admin/orgs" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slug":"acme","name":"Acme Corp"}'

# 2. Create 100% isolated graphs inside the org
curl -fsS -X POST "$TROVE_URL/v1/admin/orgs/acme/graphs" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slug":"eng","name":"Engineering"}'

curl -fsS -X POST "$TROVE_URL/v1/admin/orgs/acme/graphs" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slug":"sales","name":"Sales"}'

# 3. Mint a pinned trove_* key for the engineering graph (shown once — save it!)
curl -fsS -X POST "$TROVE_URL/v1/admin/orgs/acme/graphs/eng/keys" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"eng-agents","scopes":["graph:read","graph:write"]}'
```

Creating a key returns `{ "key": "trove_...", "record": { ... } }` (and displays the key once in `/admin`). Copy `key` immediately — Trove stores only its SHA-256 hash.

- **Day-2 lifecycle:** Suspend/activate an org or graph, revoke a key, wipe a graph's data while keeping its keys active, or delete a graph/org completely — from `/admin`, via CLI (`orgs`/`graphs`/`keys`), or via REST ([docs/agent-api.md](agent-api.md#5-admin-orgs-isolated-graphs--pinned-keys)).

### Step 3 — Give Teams Pinned Keys & Feed Documents from Backend Pipelines

**Teams & AI agents (MCP, Web UI, or HTTP):** Hand each team its graph's pinned `trove_*` key. Clients point straight at `/mcp` (or `/v1/*`, or the Web UI Connect screen) with zero extra headers or URL parameters:

```bash
# Engineering agents — permanently pinned to acme/eng
claude mcp add trove --transport http "$TROVE_URL/mcp" \
  --header "Authorization: Bearer <eng-pinned-trove-key>"
```

Pinned keys are **strictly isolated and fail-closed**: an `acme/eng` key cannot read or write `acme/sales`, and trying to override it with `X-Trove-Space: acme/sales` returns `403 space_forbidden`.

**Backend document pipelines & CLI uploads (no R2 required):** Upload PDFs, Word docs, PowerPoint decks, Excel spreadsheets, or Markdown/text files (`.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, `.md`, up to 15 MB) straight into any graph via the CLI or `POST /v1/sources/upload`:

```bash
# Via CLI (uses X-Trove-Space: acme/eng automatically)
npm run cli -- --space acme/eng upload ./architecture-rfc.pdf \
  --title "Q3 Architecture RFC" \
  --metadata '{"team":"platform","quarter":"Q3"}'

# Or via curl directly
curl -fsS -X POST "$TROVE_URL/v1/sources/upload" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "X-Trove-Space: acme/eng" \
  -F "file=@./architecture-rfc.pdf" \
  -F "title=Q3 Architecture RFC" \
  -F 'metadata={"team":"platform","quarter":"Q3"}'
```

Trove extracts structured page, slide, or sheet Markdown text automatically, records `metadata.filename` and `metadata.documentExtraction`, and indexes it immediately for `recall`, `grep`, and `read` inside `acme/eng`.

*(If an ops agent needs MCP access across graphs using the master admin token, connect to `"$TROVE_URL/mcp?space=acme/eng"` or send `X-Trove-Space: acme/eng` — see [docs/mcp.md](mcp.md).)*

### Optional: Hierarchical Namespaces (`/tenant/product/user`) & OTel Trace Ingestion

For multi-product or per-user agent fleets, you can nest spaces 2–6 segments deep (e.g. `/acme/payments/user-42/`) instead of flat `<org>/<graph>` pairs. Configure an optional `namespaceSchema` on the org to validate segment names, enable auto-provisioning on first write, and inherit workspace policies down the tree:

```bash
# 1. Configure schema validation, auto-provisioning, and policy inheritance on an org
curl -fsS -X PATCH "$TROVE_URL/v1/admin/orgs/acme" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "namespaceSchema": {
      "levels": [
        { "key": "product", "allowedValues": ["payments", "support"] },
        { "key": "user", "regex": "^user-[a-z0-9-]+$" }
      ],
      "autoProvision": true,
      "inheritPolicy": true
    }
  }'

# 2. Ensure a leaf namespace and mint a pinned key with read-only ancestor inheritance
curl -fsS -X POST "$TROVE_URL/v1/admin/orgs/acme/namespaces" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"path":"payments/user-42","name":"User 42 (Payments)"}'

curl -fsS -X POST "$TROVE_URL/v1/admin/orgs/acme/namespaces/keys" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"path":"payments/user-42","name":"user-42-agent","readAncestors":true}'
```

With `readAncestors: true` (or `X-Trove-Read-Scope: ancestors` / `/mcp?space=acme/payments/user-42&readScope=ancestors`), reads merge `user-42 > payments > acme` with strict leaf-first precedence while writes always stay scoped to `user-42`. To stream agent conversations out-of-band, point any OpenTelemetry GenAI (`v0.1.0`) OTLP/HTTP JSON exporter at `POST $TROVE_URL/v1/otel/traces` or append turns via `POST $TROVE_URL/v1/threads/:sessionId/events` — see [docs/agent-api.md](agent-api.md).

### Step 4 — Optional: Add Clerk Later for Individual User Accounts & OAuth

The built-in Web UI already works in Mode B with your admin token or pinned `trove_*` keys. Whenever you also want individual Clerk user accounts, personal (`mine`) vs. shared (`team`) workspaces, or claude.ai OAuth connectors, add Clerk as runtime env vars on the same deployment — **zero Docker image rebuild, zero data migration**:

```bash
CLERK_SECRET_KEY=sk_live_...
CLERK_PUBLISHABLE_KEY=pk_live_...
TROVE_ADMIN_EMAILS=admin@acme.com
```

Restart the container:
- Your existing `TROVE_SERVICE_TOKENS` admin token, Admin API orgs/graphs, and all pinned `trove_*` keys keep working seamlessly.
- Users listed in `TROVE_ADMIN_EMAILS` gain admin access in both the Web UI (`/admin` + header Graph Switcher) and `/v1/admin/orgs/*`.

---

## 3. Environment Variables Reference

[`.env.example`](../.env.example) is the complete list of environment variables Trove reads (enforced by `tests/env-surface.test.ts`). Operational constants like timeouts, intervals, and calibrated thresholds live beside the code they govern rather than as env vars. **No extra environment variables are required** for async thread extraction, OTLP GenAI trace ingestion, hierarchical namespaces, declarative workspace strategies, or Dream v3 cross-summary consolidation — they reuse the existing LLM configuration below (or run with deterministic \$0 fallbacks when no LLM key is set).

### Required to Boot & Auth

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | Postgres connection string (with `pgvector`). Required unless `TROVE_STORE=memory`. |
| `TROVE_STORE` | `postgres` (if `DATABASE_URL` set) else `memory` | Storage driver: `postgres` for persistent data, or `memory` for an ephemeral in-process store. |
| `PORT` | `8787` | HTTP port for API, MCP (`/mcp`), and Web UI. |
| `TROVE_ALLOW_UNAUTHENTICATED` | unset | Set to `1` to allow unauthenticated localhost-only access in Docker / `NODE_ENV=production`. |
| `TROVE_SERVICE_TOKENS` | unset | Static bearer tokens (`token\|actor_id\|scope,scope;...`). A `graph:admin` token enables headless `/v1/admin/orgs/*` management without Clerk. |
| `CLERK_SECRET_KEY` | unset | Clerk backend secret key (enables Mode C multi-tenant auth). |
| `CLERK_PUBLISHABLE_KEY` | unset | Clerk frontend publishable key (served at runtime via `GET /v1/config`). |
| `TROVE_ADMIN_EMAILS` | unset | Comma-separated admin email addresses for Clerk deployments. |
| `TROVE_SERVICE_OWNER_EMAIL` | unset | Optional Clerk account email that `TROVE_SERVICE_TOKENS` write on behalf of when no `X-Trove-Space` header is sent. |

### Optional — AI, Embeddings & Search

Keyword search, regex `grep`, metadata filtering, document text extraction, and graph traversal work with **zero AI keys**. Add any of the variables below to enable semantic search or LLM features:

| Variable | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | unset | All-in-one key: enables 1536-dim embeddings, Graph Chat, recall reranking, write reconciliation, and LLM-powered thread extraction / consolidation. |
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
| `TROVE_DREAM` | off | Set to `1` to enable background Dream consolidation (runs at most every 6 hours, including TTL expiry tombstoning and cross-session synthesis). |

### Optional — Hosted SaaS Integrations (Leave Unset for Self-Hosting)

You do **not** need any of these for self-hosting:

| Group | Variables | Purpose |
|---|---|---|
| **Billing (Dodo Payments)** | `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_ENVIRONMENT` (`test_mode`\|`live_mode`), `TROVE_PRO_PRODUCT_ID`, `TROVE_PRO_ANNUAL_PRODUCT_ID`, `TROVE_PRO_FOUNDING_PRODUCT_ID` | Optional SaaS plans & quotas (off unless API key, webhook key, and Pro product ID are all set). See [billing.md](billing.md). |
| **Binary Media Storage (R2 / S3)** | `RAW_BLOB_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Optional object storage if you want raw file downloads (`/v1/sources/:id/asset`) or the 2-step presigned upload flow (`/upload-url` + `/finalize`, which returns `501 storage_not_configured` when unset). **Not needed** for direct document uploads via `POST /v1/sources/upload`. |
| **Lifecycle Emails, Alerts & Waitlist** | `LOOPS_API_KEY`, `TROVE_SLACK_WEBHOOK_URL`, `TROVE_WAITLIST` | Optional Loops transactional/lifecycle events, Slack alerts, and signup approval waitlist (`TROVE_WAITLIST=1`). See [lifecycle.md](lifecycle.md). |
| **Observability & Analytics** | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`, `POSTHOG_PROJECT_TOKEN` | Optional Langfuse LLM tracing and runtime PostHog analytics (served via `/v1/config` and proxied through `/pulse/*`). |

---

## 4. Copy-Paste AI & Embeddings Recipes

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

## 5. Running in Production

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

## 6. Migrations, Health Checks, Jobs & Backups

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

The API server runs an inline background worker by default — handling embeddings (`refresh_embeddings`), write-time reconciliation (`reconcile_node`), async thread extraction (`extract_thread`), graph linting (`lint_graph`), cross-summary reflections (`consolidate_summaries`), and optional `TROVE_DREAM=1` consolidation (including automatic TTL expiry tombstoning).

- To run workers separately (cron or dedicated container), start the API with `--no-autorun-jobs` and execute:
  ```bash
  DATABASE_URL=... npm run jobs:run:prod
  # Or pass a custom batch limit in dev:
  DATABASE_URL=... npm run jobs:run -- 25
  ```
- Inspect, enqueue, or trigger jobs via `GET /v1/jobs`, `POST /v1/jobs`, or `POST /v1/jobs/run` (`graph:admin`).
- **Redriving dead-letter jobs:** Jobs that exhaust all 5 retry attempts transition to `status: "dead"` so a broken upstream LLM or transient outage never blocks the queue. Once the upstream issue is resolved, replay dead-lettered jobs cleanly via `POST /v1/jobs/redrive`:
  ```bash
  curl -fsS -X POST "$TROVE_URL/v1/jobs/redrive" \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{ "kind": "extract_thread", "includeFailed": false, "limit": 50 }'
  ```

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
