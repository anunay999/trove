<p align="center">
  <img src="web/public/favicon.svg" width="72" alt="Trove" />
</p>

<h1 align="center">Trove</h1>

<p align="center"><strong>Context that keeps getting better.</strong><br />Open-source persistent memory server: one shared, sourced knowledge graph for Claude Code, Codex, Cursor, and any MCP or HTTP client.</p>

<p align="center">
  <a href="https://github.com/anunay999/trove/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/anunay999/trove/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg" /></a>
  <a href="https://github.com/anunay999/trove/issues"><img alt="Issues" src="https://github.com/anunay999/trove?color=0088ff" /></a>
  <a href="https://github.com/anunay999/trove/pulls"><img alt="Pull requests" src="https://img.shields.io/github/issues-pr/anunay999/trove?color=0088ff" /></a>
  <a href="https://github.com/anunay999/trove/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/anunay999/trove" /></a>
  <a href="https://mytrove.in"><img alt="Live at mytrove.in" src="https://img.shields.io/badge/live-mytrove.in-863bff" /></a>
</p>

<p align="center">
  <a href="https://mytrove.in">Website</a> ·
  <a href="docs/quickstart.md">Quickstart</a> ·
  <a href="docs/deployment.md">Self-Hosting</a> ·
  <a href="docs/mcp.md">MCP Tools</a> ·
  <a href="docs/agent-api.md">REST API</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="llms.txt">llms.txt</a>
</p>

---

Trove gives your AI agents long-term memory they can read, write, and verify across sessions. Instead of losing context when a chat ends, agents save raw documents and distilled facts into one inspectable knowledge graph — with every memory linked back to the exact source passage that justifies it.

Use it hosted at **[mytrove.in](https://mytrove.in)** or self-host it for free in 60 seconds with Docker.

<p align="center">
  <img src=".github/demo.gif" width="800" alt="The Trove dashboard, shown with sample notes: clicking the note 'Refunds within 14 days' in the memory graph opens its summary and links" />
</p>

## What Trove Does

- **Persistent, bi-temporal memory graph** — Agents store raw sources (`ingest` with `occurredAt`), distill durable facts, decisions, and notes (`remember` with `validFrom`, `validUntil`, `eventTime`, and optional `expiresAt` TTL), and link them together (`connect`). When facts change, revisions and `supersedes` links preserve history instead of silently overwriting it.
- **Async thread & OpenTelemetry trace ingestion** — Stream conversation and tool events out-of-band (`POST /v1/threads/:sessionId/events`) or point OpenTelemetry GenAI (`v0.1.0`) exporters straight at `POST /v1/otel/traces`. Declarative workspace strategies (`trove.policy.json`) automatically distill session summaries, semantic facts, preferences, episodes, and cross-session reflections in the background — while `recall` with `sessionId` appends the live un-extracted working-memory tail so agents never miss recent turns.
- **Direct document upload & extraction** — Upload `.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, and `.md` files straight to `POST /v1/sources/upload` (no S3/R2 required). Trove extracts structured page, slide, and spreadsheet text automatically and links citations back to the original filename.
- **Hybrid search & token-budgeted recall** — `recall` combines keyword search, optional semantic search, and graph links to build a focused context pack sized to your token budget, with transitive leaf-source citations on consolidated reflections. Use `grep` for exact strings (ports, slugs, errors) and `read` for full notes or point-in-time history.
- **JSONB metadata filtering & inline source provenance** — Tag sources and memory nodes with structured JSON `metadata` (project, team, customer, filename), filter `recall`, `grep`, and `search` by metadata, and get inline `sources` citations (titles, URIs, filenames) right in the response.
- **Hierarchical namespaces, isolated orgs & team workspaces** — Organize multi-tenant memory into isolated 2–6 level paths like `/acme/payments/user-42/` (backwards-compatible with `<org>/<graph>`) with schema validation, auto-provisioning, pinned `trove_*` keys, and optional read-only ancestor inheritance (`user > product > tenant` via `X-Trove-Read-Scope: ancestors` or `/mcp?space=...&readScope=ancestors`). Manage orgs via the built-in Web UI (`/admin`), CLI, or `/v1/admin/orgs` with no Clerk required — or add Clerk for web dashboard login with personal (`mine`) and shared (`team`) spaces.
- **Cross-session consolidation (Dream v3) & built-in Web UI** — Synthesize recurring cross-episode reflections with `derived_from` provenance, enforce automatic TTL expiry, redrive dead-letter jobs, and explore your graph in the built-in Web UI with streamed Graph Chat, activity heatmaps, document reader, and health checks.
- **MCP, REST API, CLI & Obsidian import** — Connect Claude Code, Claude Desktop, Cursor, Codex, custom HTTP clients, or the CLI — and seed your graph from an existing Obsidian markdown vault.
- **Self-hostable & MIT licensed** — Ships as one multi-arch Docker image (`ghcr.io/anunay999/trove`) containing both the API and Web UI. Free and unlimited to self-host under the [MIT License](LICENSE).

## 60-Second Self-Host Quickstart

Run Trove + Postgres (`pgvector`) locally with one command:

```bash
curl -fsSLO https://raw.githubusercontent.com/anunay999/trove/main/docker-compose.selfhost.yml && \
  docker compose -f docker-compose.selfhost.yml up -d
```

Open **http://127.0.0.1:8787** for the dashboard, or point your MCP client at **`http://127.0.0.1:8787/mcp`**.

- **Turn on semantic search & Graph Chat:** uncomment `OPENAI_API_KEY` in `docker-compose.selfhost.yml` (or set `TROVE_EMBEDDING_API_KEY` for embeddings only without LLM calls).
- **Company multi-org, hierarchical namespaces & isolated graphs (no Clerk required):** set a master `TROVE_SERVICE_TOKENS` admin token to manage orgs, hierarchical namespaces (`/tenant/product/user`), and pinned `trove_*` keys in the Web UI (`/admin` + header graph switcher), CLI, or `/v1/admin/orgs` — see [docs/deployment.md](docs/deployment.md#2-company-self-hosting-admin-account--multi-org-workflow).
- **Turn on multi-tenant Clerk auth & team web login:** set `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, and `TROVE_ADMIN_EMAILS` as runtime environment variables — **zero Docker image rebuild required** (billing and plan limits stay off, sign-ups stay open, and teams can create organizations in-app).
- **Try it without Postgres (ephemeral in-memory):**
  ```bash
  docker run --rm -p 127.0.0.1:8787:8787 -e TROVE_ALLOW_UNAUTHENTICATED=1 ghcr.io/anunay999/trove
  ```

Prefer the hosted service? Sign in at **[mytrove.in](https://mytrove.in)**. Free includes 1,000 lookups per month. [Compare plans and limits](https://mytrove.in/#pricing) or see the [billing guide](docs/billing.md).

## Connect Your Agent

Point any MCP client at Trove so your agents share one memory across sessions:

```bash
# Claude Code — local Docker quickstart (no key needed on localhost)
claude mcp add trove --transport http http://127.0.0.1:8787/mcp

# Claude Code — hosted or self-hosted (per-user or space-pinned trove_ key)
claude mcp add trove --transport http https://mytrove.in/mcp \
  --header "Authorization: Bearer <your trove_ key>"

# Claude Code — self-hosted admin token targeting a hierarchical namespace with ancestor reads
claude mcp add trove --transport http "https://trove.example.com/mcp?space=acme/payments/user-42&readScope=ancestors" \
  --header "Authorization: Bearer <your admin token>"
```

Space-pinned `trove_*` keys lock the client to a single isolated graph or namespace automatically with zero extra headers or query parameters (and can optionally enable `readAncestors: true` for read-only parent inheritance). For **claude.ai** / **Claude Desktop Connectors**, add `https://mytrove.in/mcp` and sign in with Clerk — see [docs/oauth.md](docs/oauth.md).

**Optional companion skills (Claude Code):** Teach Claude to recall before re-deriving, cite evidence, and supersede outdated facts:

```bash
npx skills add anunay999/trove -g
```

Skills are also served directly by every Trove instance at `/skills.md`, `/skills/<name>.md`, `/llms.txt`, and as MCP prompts (e.g. `/mcp__trove__trove-curate`).

## How It Fits Together

```text
  live traces / threads       immutable sources        atomic memories         reflections
  ┌───────────────────┐       ┌───────────────┐        ┌──────────────┐        ┌───────────────┐
  │ OTel GenAI spans  │ ────► │ docs, PDFs,   │ ─────► │ bi-temporal  │ ─────► │ cross-session │
  │ /v1/threads/*     │ flush │ transcripts   │ cites  │ nodes + edges│ derived│ patterns      │
  └───────────────────┘       │ (text_units)  │        │ (+ metadata) │  _from │ (Dream v3)    │
                              └───────────────┘        └──────────────┘        └───────────────┘
                                                               ▲
                                           recall (+ sessionId tail) / grep / read / Graph Chat
```

1. **Stream or ingest** live conversation events (`/v1/threads/:sessionId/events`), OTLP GenAI traces (`/v1/otel/traces`), raw text (`ingest`), or documents (`POST /v1/sources/upload` for `.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, `.md`) so original text stays immutable and searchable.
2. **Remember or extract** atomic, bi-temporal facts (`remember` directly, or automatically via declarative `strategies` in `trove.policy.json`) that cite source spans and link to related notes (`connect`). Facts saved without a citation are explicitly labeled `AGENT INFERENCE`.
3. **Recall & consolidate** what matters (`recall`, `grep`, `read`) with optional `metadata` filters, live `sessionId` working-memory tail, read-only ancestor namespace inheritance, inline `sources` provenance, and cross-session Dream v3 reflections.

For deep internals (bi-temporal data model, 4-layer memory pipeline, declarative strategies, OTLP GenAI mapping, hierarchical namespace resolution, HNSW pre-filtering, Dream v3, and the outbox worker), see **[docs/architecture.md](docs/architecture.md)**.

## Documentation Map

### User Guides
- **[docs/quickstart.md](docs/quickstart.md)** — 60-second Docker setup, storing & querying your first memories with metadata and citations, connecting MCP and the Web UI
- **[docs/deployment.md](docs/deployment.md)** — self-hosting & production guide: company admin, hierarchical namespaces, auth modes, env vars, AI/embedding recipes, migrations, dead-letter job redrive, backups, Docker Compose & Railway
- **[docs/agent-usage.md](docs/agent-usage.md)** — how agents should use Trove effectively as working memory
- **[docs/recipes.md](docs/recipes.md)** — worked examples to copy and edit, starting with an agent that reviews changes and learns from the result
- **[docs/agent-api.md](docs/agent-api.md)** — HTTP REST API reference: async thread & OTel GenAI trace ingestion, declarative memory strategies, bi-temporal facts & TTL, direct document uploads, hierarchical namespaces, metadata filtering, and job redrive
- **[docs/mcp.md](docs/mcp.md)** — MCP client setup, hierarchical namespace targeting (`?space=` & `readScope=ancestors`), pinned keys, tool cheat sheet, scopes, prompts, and resources
- **[docs/cli.md](docs/cli.md)** — command-line interface reference
- **[docs/workspaces.md](docs/workspaces.md)** — personal (`mine`) vs. shared (`team`) spaces, Clerk organizations, and safety guardrails

### Optional Hosted / SaaS Integrations
*Not needed for self-hosting — leave these unconfigured unless you are running a multi-user SaaS.*
- **[docs/billing.md](docs/billing.md)** — optional Dodo Payments plans, quotas, and checkout
- **[docs/lifecycle.md](docs/lifecycle.md)** — optional Loops emails, Slack alerts, and signup waitlist
- **[docs/oauth.md](docs/oauth.md)** — Clerk-backed OAuth connector for claude.ai and Claude Desktop

### Architecture & Technical Reports
*Deep technical details, design rationale, and contributor docs.*
- **[docs/architecture.md](docs/architecture.md)** — technical architecture: bi-temporal model, 4-layer memory pipeline, declarative strategies & `SKILL.md` templates, OTLP GenAI mapping, hierarchical namespaces, retrieval & hydration pipeline, Dream v3, and outbox worker
- **[docs/representation.md](docs/representation.md)** — graph representation and ontological design choices
- **[docs/storage-decision.md](docs/storage-decision.md)** — storage ADR (Postgres + pgvector + HNSW)
- **[docs/memory-db-design.md](docs/memory-db-design.md)** — memory database schema and retrieval benchmark design
- **[docs/memory-doctor.md](docs/memory-doctor.md)** — graph health diagnostics and linting design
- **[docs/development.md](docs/development.md)** — contributor guide: local dev setup, test suites, migrations, and codebase layout

## Contributing & License

Pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). CI runs typecheck, the store test suites, and the web build, and `main` requires a reviewed PR. Please never include secrets or real connection strings in a diff. For security issues, see [SECURITY.md](SECURITY.md).

Licensed under the [MIT License](LICENSE). You are free to use, modify, distribute, and self-host Trove.
