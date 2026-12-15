# Quick start

Get Trove running locally, generate a key, connect your agents, and import your notes. For the hosted service (mytrove.in) you can skip to [Connect your agents](#connect-your-agents) and use your dashboard API key.

## Run it locally

### Option 1: Docker (fastest way to self-host)

Requirements: Docker (multi-arch `linux/amd64` and `linux/arm64` images are published at `ghcr.io/anunay999/trove`).

**Persistent self-host (Trove + Postgres/pgvector):**

```bash
curl -fsSLO https://raw.githubusercontent.com/anunay999/trove/main/docker-compose.selfhost.yml && docker compose -f docker-compose.selfhost.yml up -d
```

Open **http://127.0.0.1:8787** — Trove automatically bootstraps the schema and applies migrations on first start, binds only to `127.0.0.1`, and opts into localhost-only unauthenticated mode (`TROVE_ALLOW_UNAUTHENTICATED=1`) for zero-friction local use. Before exposing it beyond localhost, remove `TROVE_ALLOW_UNAUTHENTICATED` (or set it to `0`), generate a token (`openssl rand -hex 16`), and uncomment `TROVE_SERVICE_TOKENS` in `docker-compose.selfhost.yml`.

**Zero-DB tryout (ephemeral in-memory store, localhost-only):**

```bash
docker run --rm -p 127.0.0.1:8787:8787 -e TROVE_ALLOW_UNAUTHENTICATED=1 ghcr.io/anunay999/trove
```

### Option 2: From source (development)

Requirements: Node 22+, Docker.

```bash
git clone https://github.com/anunay999/trove.git && cd trove
npm install                 # installs the server AND the web dashboard
cp .env.example .env        # sane local defaults (Postgres on :5433)
npm run setup               # starts Postgres, applies schema + migrations
npm run web:build && npm start
```

Open **http://localhost:8787** — the dashboard is served by the API. With no tokens configured, local dev runs with auth disabled and needs no key.

That's it. `npm install` pulls in the web app's dependencies too (via a postinstall step), and `npm run setup` bundles the database bootstrap, so there's nothing else to wire up. If you skip the `.env` copy, set `DATABASE_URL` in your shell instead.

## Generate an API key

Two ways to get a credential:

- **Hosted:** sign in at [mytrove.in](https://mytrove.in) and create a scoped key on the **API keys** page — it's copyable and you pick its permissions.
- **Self-hosted service tokens:** put scoped bearer tokens in `.env` (copy `.env.example` first):

```bash
openssl rand -hex 16   # e.g. 9f2c...
```

```bash
# .env — format: token|actor-name|scopes  (separate multiple tokens with ;)
TROVE_SERVICE_TOKENS='trove_9f2c...|my-agent|graph:read,graph:write,graph:export'
```

| Scope | Tools it unlocks |
|---|---|
| `graph:read` | `recall`, `grep`, `read` + stats/dashboard |
| `graph:write` | `remember`, `connect`, `forget`, `ingest`, `annotate`, views |
| `graph:export` | `export_obsidian` and markdown exports |
| `graph:admin` | everything, including `jobs`/`lint` and maintenance |

Restart the server and every request now needs `Authorization: Bearer <token>`. The dashboard prompts for the key on first load and remembers it.

## Connect your agents

**Claude Code / Claude Desktop (hosted or local HTTP):**

```bash
claude mcp add trove --transport http https://mytrove.in/mcp \
  --header "Authorization: Bearer <your-token>"
```

Swap the URL for `http://localhost:8787/mcp` when running locally.

**Local stdio (no server needed):**

```bash
claude mcp add trove -- npx tsx /path/to/trove/src/mcpServer.ts
```

**claude.ai / Claude Desktop Connectors panel (OAuth):** add a custom connector with the URL `https://mytrove.in/mcp` and sign in with Clerk — see [docs/oauth.md](oauth.md).

Agents get a small verb-per-job toolset: `remember`, `recall`, `grep`, `read`, `connect`, and `forget` (plus curation tools like `ingest` for write-scoped keys). For how agents should *use* those tools (session loop, not end-of-day diary), see **[agent-usage.md](agent-usage.md)**. Optionally install the companion skills so Claude uses them well:

```bash
npx skills add anunay999/trove -g
```

## Bring your notes

Import an Obsidian vault (or any folder of markdown):

```bash
npm run import:vault -- ~/path/to/vault
```

Re-running is safe: unchanged files are hash-deduped no-ops, and dated log files only store new entries. Each page becomes a graph atom whose **content is the full markdown body** (so `recall` / `read` / `grep` match Scribe depth), with the raw file kept as an immutable source.

If you imported before that behavior (stubs like *"Imported from … evidence layer"*), backfill from the vault:

```bash
# Hosted graph (production)
TROVE_BASE_URL=https://mytrove.in TROVE_SERVICE_TOKEN=<your-token> npm run backfill:vault -- ~/Documents/obsidian/claude

# Direct Postgres
DATABASE_URL=postgres://… npm run backfill:vault -- ~/path/to/vault

# Optional: also re-annotate evidence text units (slower)
TROVE_BASE_URL=https://mytrove.in TROVE_SERVICE_TOKEN=<your-token> npm run backfill:vault -- --with-evidence ~/path/to/vault
```

Content-only is the default and is enough for accurate recall. Re-running only rewrites stubs (or pass `--force`).

## Semantic search & AI (optional)

Lexical search works out of the box with zero keys. To enable 1536-dim semantic embeddings (`text-embedding-3-small`), graph chat answers, recall reranking, and write reconciliation all at once, add an OpenAI key to `.env` (or `docker-compose.selfhost.yml`):

```bash
OPENAI_API_KEY=sk-...
```

Prefer semantic embeddings only (no LLM chat, rerank, or reconcile calls)? Set `TROVE_EMBEDDING_API_KEY=sk-...` instead. For custom gateways (Ollama, vLLM, DeepSeek) or OpenRouter/Baseten, see `.env.example` and [docs/deployment.md](deployment.md).

New ingests are embedded automatically: a background worker in the server drains the job queue every 30 seconds. Nothing to run, nothing to schedule.

## Multi-tenant self-hosting (optional)

Want dashboard sign-in, per-user API keys, and team workspaces on your own server? Uncomment the Clerk block in `docker-compose.selfhost.yml` (`CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `TROVE_ADMIN_EMAILS`) and set `TROVE_ALLOW_UNAUTHENTICATED=0`. No image rebuild is needed — Clerk config is loaded at runtime, billing and plan limits stay off, sign-ups stay open, and teams can create organizations in-app. See [docs/deployment.md](deployment.md).
