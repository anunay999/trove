# Quickstart

Get Trove running in 60 seconds, store and query your first cited memories, and connect your AI agent or the built-in Web UI.

> **Using the hosted service at [mytrove.in](https://mytrove.in)?** Sign in, create an API key on the **API keys** page, and jump straight to [Step 4: Connect via MCP or Web UI](#step-4-connect-via-mcp-or-web-ui).

---

## Step 1: Run Trove with Docker (60 seconds)

Trove ships as one multi-arch (`linux/amd64`, `linux/arm64`) image containing both the API and the Web UI.

### Persistent self-host (recommended — Trove + Postgres/pgvector)

```bash
curl -fsSLO https://raw.githubusercontent.com/anunay999/trove/main/docker-compose.selfhost.yml && \
  docker compose -f docker-compose.selfhost.yml up -d
```

Verify it is ready:

```bash
curl http://127.0.0.1:8787/ready
```

Open **http://127.0.0.1:8787** in your browser. On first boot, Trove automatically creates the schema, applies migrations, binds only to `127.0.0.1`, and starts in localhost-only unauthenticated mode (`TROVE_ALLOW_UNAUTHENTICATED=1`).

> **Before exposing Trove outside localhost** (LAN, Tailscale, or a reverse proxy), set `TROVE_ALLOW_UNAUTHENTICATED=0` and enable either static bearer tokens (`TROVE_SERVICE_TOKENS`) or multi-tenant Clerk auth. See [docs/deployment.md](deployment.md).

<details>
<summary>Other ways to run locally (zero-DB tryout or from source)</summary>

**Zero-DB tryout (ephemeral in-memory graph, localhost-only):**

```bash
docker run --rm -p 127.0.0.1:8787:8787 -e TROVE_ALLOW_UNAUTHENTICATED=1 ghcr.io/anunay999/trove
```

**From source (Node 22+ and Docker):**

```bash
git clone https://github.com/anunay999/trove.git && cd trove
npm install                 # installs server + web dashboard
cp .env.example .env        # local defaults (Postgres on :5433, dev auth disabled)
npm run setup               # starts Postgres + applies schema & migrations
npm run web:build && npm start
# → dashboard & API at http://localhost:8787
```

</details>

---

## Step 2: Optional — Add an OpenAI / LLM Key

Keyword search, regex `grep`, metadata filtering, and graph traversal work out of the box with **zero API keys**.

To also enable **semantic vector search**, **Graph Chat**, **recall reranking**, and **write-time reconciliation**, uncomment `OPENAI_API_KEY` in `docker-compose.selfhost.yml` (or `.env`) and restart:

```yaml
OPENAI_API_KEY: "sk-..."
```

- **Want semantic search only (no LLM spend)?** Set `TROVE_EMBEDDING_API_KEY=sk-...` instead of `OPENAI_API_KEY`.
- **Using Ollama, vLLM, DeepSeek, OpenRouter, or Baseten?** Copy-paste recipes are in [docs/deployment.md](deployment.md#3-copy-paste-ai--embeddings-recipes).

A built-in background worker automatically embeds new writes every 30 seconds — nothing extra to schedule.

---

## Step 3: Store & Query Your First Memories

Try the core workflow directly against `http://127.0.0.1:8787`. *(If you enabled bearer auth, add `-H "Authorization: Bearer <your-token>"` to each request.)*

### 1. Ingest a raw source with `metadata`

`POST /v1/ingest` saves the original document and splits it into addressable text units you can cite later:

```bash
curl -s http://127.0.0.1:8787/v1/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "file",
    "title": "Refund Policy",
    "uri": "file:///docs/refund-policy.md",
    "contentText": "# Refund Policy\n\nCustomers can request a full refund within 14 days of purchase. Annual plans are prorated after 14 days.",
    "metadata": {
      "project": "billing",
      "filename": "refund-policy.md"
    }
  }'
```

### 2. Save a distilled memory with `remember`, `metadata`, and a citation

`POST /v1/remember` creates (or updates, on exact title/slug match) a clean memory node. Passing a `quote` from your ingested source automatically links the memory to the exact text unit:

```bash
curl -s http://127.0.0.1:8787/v1/remember \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Refund window is 14 days",
    "type": "decision",
    "summary": "Full refunds are available within 14 days of purchase; annual plans prorate after that.",
    "content": "Customers can request a full refund within 14 days of purchase. After 14 days, annual plans are prorated.",
    "metadata": {
      "project": "billing",
      "owner": "support"
    },
    "evidence": [
      { "quote": "Customers can request a full refund within 14 days of purchase." }
    ]
  }'
```

### 3. Recall with a `metadata` filter & inline `sources` provenance

`POST /v1/recall` builds a token-budgeted context pack, filters results by `metadata`, and hydrates a `sources` map inline so you get the source title, URI, and filename without a second API call:

```bash
curl -s http://127.0.0.1:8787/v1/recall \
  -H "Content-Type: application/json" \
  -d '{
    "query": "What is our refund policy?",
    "metadata": { "project": "billing" }
  }'
```

Example response (abbreviated):

```json
{
  "context": "## Refund window is 14 days [decision]\nCustomers can request a full refund within 14 days...\nEvidence: [source:9c2a...] (Refund Policy — file:///docs/refund-policy.md)",
  "atoms": [
    {
      "node": { "slug": "refund-window-is-14-days", "title": "Refund window is 14 days", "type": "decision" },
      "provenance": "grounded"
    }
  ],
  "sources": {
    "9c2a...": {
      "id": "9c2a...",
      "kind": "file",
      "title": "Refund Policy",
      "uri": "file:///docs/refund-policy.md",
      "metadata": { "project": "billing", "filename": "refund-policy.md" }
    }
  }
}
```

---

## Step 4: Connect via MCP or Web UI

### Web UI

Open **http://127.0.0.1:8787** to:
- Explore your memory graph visually and click any node to inspect its revisions and cited sources.
- Ask questions in **Graph Chat** (when an LLM key is configured).
- Check graph health and recent activity.

### MCP (Claude Code, Cursor, Codex, Claude Desktop)

**Local self-hosted Docker (no key needed on localhost):**

```bash
claude mcp add trove --transport http http://127.0.0.1:8787/mcp
```

**Hosted (`mytrove.in`) or self-hosted with bearer tokens:**

```bash
claude mcp add trove --transport http https://mytrove.in/mcp \
  --header "Authorization: Bearer <your-token>"
```

**Local stdio (from a source checkout, no HTTP server needed):**

```bash
claude mcp add trove -- npx tsx /path/to/trove/src/mcpServer.ts
```

**claude.ai / Claude Desktop Connectors panel (OAuth):** add a custom connector with `https://mytrove.in/mcp` and sign in with Clerk — see [docs/oauth.md](oauth.md).

**Optional — install companion skills for Claude Code** so it recalls before re-deriving and cites sources consistently:

```bash
npx skills add anunay999/trove -g
```

### Optional: Add Auth, Teams, or Import an Obsidian Vault

<details>
<summary>Generate a static API key (single-tenant auth)</summary>

1. Generate a random token:
   ```bash
   openssl rand -hex 16
   ```
2. Set `TROVE_ALLOW_UNAUTHENTICATED=0` and add `TROVE_SERVICE_TOKENS` in `docker-compose.selfhost.yml` or `.env`:
   ```bash
   # Format: token|actor-name|scopes  (separate multiple tokens with ;)
   TROVE_SERVICE_TOKENS='trove_9f2c...|my-agent|graph:read,graph:write,graph:export'
   ```

| Scope | What it unlocks |
|---|---|
| `graph:read` | `recall`, `grep`, `read`, dashboard, stats |
| `graph:write` | `remember`, `connect`, `forget`, `ingest`, `annotate`, views |
| `graph:export` | `export_obsidian` and markdown exports |
| `graph:admin` | everything, including `jobs`, `lint`, and maintenance |

Restart Trove. Every API/MCP request now requires `Authorization: Bearer <token>`, and the dashboard prompts for the key once and remembers it.

</details>

<details>
<summary>Enable multi-tenant login & team workspaces (Clerk, zero rebuild)</summary>

Uncomment `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, and `TROVE_ADMIN_EMAILS` in `docker-compose.selfhost.yml` and set `TROVE_ALLOW_UNAUTHENTICATED=0`. No image rebuild is needed — billing and plan limits stay off, sign-ups stay open, and users can create team organizations right inside the dashboard. See [docs/deployment.md](deployment.md#mode-c--multi-tenant-clerk-auth-teams--dashboard-login).

</details>

<details>
<summary>Import an Obsidian vault (or any markdown folder)</summary>

From a source checkout:

```bash
npm run import:vault -- ~/path/to/vault
```

Re-running is safe: unchanged files are deduped by hash, and dated log files only ingest new entries. Each page becomes a full-body memory node linked back to the immutable raw file.

If you imported with an older stub importer, backfill full bodies with:

```bash
TROVE_BASE_URL=https://mytrove.in TROVE_SERVICE_TOKEN=<your-token> \
  npm run backfill:vault -- ~/path/to/vault
```

</details>

---

## Step 5: Next Steps

- **[Agent Usage Playbook](agent-usage.md)** — teach your agents the working-memory loop (sources vs. nodes, citations, superseding facts)
- **[Deployment & Self-Hosting Guide](deployment.md)** — auth modes, full env var reference, AI/embedding recipes, backups, and Railway
- **[MCP Reference](mcp.md)** — client setup for Cursor/Codex/Claude and the full MCP tool cheat sheet
- **[REST API Reference](agent-api.md)** — all `/v1/*` endpoints, metadata filtering, and inline source provenance
- **[Personal & Team Workspaces](workspaces.md)** — `mine` vs. `team` spaces, Clerk organizations, and sharing workflows
- **[Architecture & Technical Reports](architecture.md)** — deep dive into the storage model, retrieval pipeline, and outbox worker
