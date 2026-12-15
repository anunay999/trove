# MCP Access & Setup

Trove exposes its full memory graph over the **Model Context Protocol (MCP)** so any MCP client — Claude Code, Claude Desktop, Cursor, Codex, claude.ai, or custom agents — can recall, remember, link, and curate shared knowledge without touching storage directly.

- **How agents should use these tools:** [How Agents Use Trove](agent-usage.md)
- **OAuth setup for claude.ai / Claude Desktop Connectors:** [docs/oauth.md](oauth.md)
- **Server, transport & ranking internals:** [docs/architecture.md](architecture.md)

---

## 1. Quick Copy-Paste Setup

Pick the setup that matches your client. Replace `https://mytrove.in/mcp` with `http://127.0.0.1:8787/mcp` if you are self-hosting locally with Docker (see [quickstart.md](quickstart.md)).

### Claude Code (HTTP — Hosted or Self-Hosted)

```bash
claude mcp add trove --transport http https://mytrove.in/mcp \
  --header "Authorization: Bearer <your-token>"
```

*(If running locally with auth disabled via `TROVE_ALLOW_UNAUTHENTICATED=1`, omit the `--header` flag.)*

### Claude Code (Local stdio — No HTTP Server Needed)

```bash
claude mcp add trove -- npx tsx /path/to/trove/src/mcpServer.ts
```

### claude.ai & Claude Desktop (Account Connectors — OAuth)

Open **Settings → Connectors → Add custom connector**:

- **Name:** `Trove`
- **Remote MCP server URL:** `https://mytrove.in/mcp`
- **Advanced settings:** Leave Client ID/Secret blank (Dynamic Client Registration handles it).

Click **Add**, then **Connect** and sign in. See [docs/oauth.md](oauth.md) for self-hosted OAuth setup.

### Claude Desktop (Local stdio via `claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "trove": {
      "command": "npx",
      "args": ["tsx", "/path/to/trove/src/mcpServer.ts"],
      "env": {
        "DATABASE_URL": "postgres://trove:trove@localhost:5432/trove"
      }
    }
  }
}
```

*(Omit `DATABASE_URL` to run against the ephemeral in-memory store for a quick tryout.)*

### Cursor (`.cursor/mcp.json`)

**Hosted or self-hosted HTTP:**

```json
{
  "mcpServers": {
    "trove": {
      "url": "https://mytrove.in/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

**Or local stdio:**

```json
{
  "mcpServers": {
    "trove": {
      "command": "npx",
      "args": ["tsx", "/path/to/trove/src/mcpServer.ts"],
      "env": {
        "DATABASE_URL": "postgres://trove:trove@localhost:5432/trove"
      }
    }
  }
}
```

### Codex & Other MCP Clients

Point any Streamable HTTP MCP client at:

- **URL:** `https://mytrove.in/mcp` (or `http://127.0.0.1:8787/mcp` for local Docker)
- **Header:** `Authorization: Bearer <your-token>`

To run a local stdio process manually:

```bash
# With local Postgres
DATABASE_URL=postgres://trove:trove@localhost:5432/trove npm run mcp

# In-memory dev store (zero DB)
npm run mcp
```

### Targeting an Isolated Org Graph (Multi-Org Self-Hosting)

When self-hosting multiple organizations and isolated graphs (see [docs/deployment.md](deployment.md#2-company-self-hosting-admin-account--multi-org-workflow)), you have two ways to connect MCP clients to a specific graph:

1. **Recommended for teams & agents — Pinned `trove_*` Space Key:** Mint a space-pinned key via `POST /v1/admin/orgs/:org/graphs/:graph/keys` and pass it as `Authorization: Bearer <pinned-key>` to `/mcp`. **Zero extra headers or URL parameters required**, and the client is permanently locked to that graph.
2. **For admin / ops tooling — `?space=` query param or `X-Trove-Space` header:** With a `graph:admin` token, select any graph via `/mcp?space=<org>/<graph>` or header `X-Trove-Space: <org>/<graph>` (or `X-Trove-Org: <org>` + `X-Trove-Space: <graph>`).

```bash
# Team agent with a space-pinned key (recommended — cannot access other graphs)
claude mcp add trove --transport http https://trove.acme.com/mcp \
  --header "Authorization: Bearer <pinned-trove-key>"

# Ops / admin client targeting a specific graph via query param
claude mcp add trove-eng --transport http "https://trove.acme.com/mcp?space=acme/eng" \
  --header "Authorization: Bearer <admin-token>"
```

**Cursor (`.cursor/mcp.json`) with a pinned key or admin header:**

```json
{
  "mcpServers": {
    "trove": {
      "url": "https://trove.acme.com/mcp",
      "headers": {
        "Authorization": "Bearer <pinned-trove-key>"
      }
    }
  }
}
```

**Fail-closed isolation:** Unknown graphs return `404 space_not_found`, suspended orgs or graphs return `403 space_suspended`, non-admins attempting to set `?space=` or `X-Trove-Space` return `403 space_forbidden`, and pinned keys attempting to target a different graph return `403 space_forbidden`.

---

## 2. Authentication & Scopes

Trove resolves `Authorization: Bearer <token>` automatically across five credential types:

| Credential type | Where it comes from | Best for |
|---|---|---|
| **Space-pinned API key (`trove_…`)** | `POST /v1/admin/orgs/:org/graphs/:graph/keys` | Self-hosted teams, per-org/per-project agents (works with or without Clerk; locked to one graph) |
| **Service token** | `TROVE_SERVICE_TOKENS` env var | Self-hosted Docker, CI, ops agents, headless admin provisioning |
| **Per-user API key (`trove_…`)** | Dashboard → API Keys (Clerk mode) | Claude Code, Cursor, Codex, personal scripts |
| **Clerk OAuth token (`oat_…` / JWT)** | OAuth flow ([docs/oauth.md](oauth.md)) | claude.ai & Claude Desktop Connectors |
| **Clerk session JWT** | Dashboard login | Web UI |

### Configuring Self-Hosted Service Tokens

Entries in `TROVE_SERVICE_TOKENS` use `token|actor_id|scope,scope` separated by `;`:

```bash
TROVE_SERVICE_TOKENS='read-token|reader|graph:read;agent-token|agent|graph:read,graph:write,graph:export;admin-token|ops|graph:admin'
```

| Scope | What it unlocks |
|---|---|
| `graph:read` | `orient`, `recall`, `report_outcome`, `grep`, `read`, `neighborhood`, `project`, read-only resources |
| `graph:write` | All write tools (`remember`, `connect`, `forget`, `ingest`, `annotate`, `share*`, `configure_policy`, views) |
| `graph:write:capture` | `remember` (create path) |
| `graph:write:update` | `remember` (revise path), `annotate`, views |
| `graph:write:link` | `connect`, `forget` |
| `graph:write:ingest` | `ingest` |
| `graph:export` | `export_obsidian` |
| `graph:admin` | Everything, including `/mcp?space=` / `X-Trove-Space` targeting, `events`, `lint`, `jobs`, `enqueue_job`, `run_job` |

Optional headers: `X-Trove-Space` / `X-Trove-Org` select an isolated graph for `graph:admin` tokens (matching `/mcp?space=<org>/<graph>`), while `X-Trove-Interface` and `X-Request-Id` are recorded on `graph_event`. MCP HTTP defaults to `interface_id = "mcp"`; local stdio defaults to `"stdio-mcp"`.

---

## 3. Tool Cheat Sheet

Tool visibility is automatically tiered by your credential's scopes (**core** for every credential, **curator** for write scopes, **operator** for `graph:admin`).

### Core Tools (Everyday Agent Loop)

| Tool | What it does | Highlights |
|---|---|---|
| `orient` | Fast, zero-LLM workspace primer | Returns top hub slugs, active patterns/rules, common predicates, and starter hints |
| `recall` | Token-budgeted brief for **open questions** | Default `tokenBudget: 8000`; supports `metadata` JSONB `@>` filter (no neighbor/evidence leakage); returns hydrated `sources` map + inline `[source:…]` titles/URIs + `receiptId`; present belief only (no `asOf`) |
| `grep` | Fast exact / regex lookup | Prefer over `recall` for ticket IDs, errors, ports, or flags; supports `metadata` filter; returns `uri` + `metadata` on source hits |
| `read` | Full body of one note or raw source | Lookup by `id` or `slug`; supports `asOf` for node revision history; returns `metadata` + hydrated `sources` map |
| `remember` | Create or revise a distilled note | Matches exact title/slug; accepts caller `metadata` (merges safely, strips reserved keys `keptPrivateAt`/`sharedFrom`/`sharedAt`), `kind`, `space`, `links`, `evidence` quotes, `inferred`, `idempotencyKey`; returns `similar` |
| `connect` | Add a typed edge between notes | Supports bitemporal `validFrom`/`validUntil` and `supersedesEdgeId` to replace an old link without deleting history |
| `forget` | Retire outdated beliefs on the record | `query` previews first (`dryRun: true`); explicit `slugs`/`nodeIds`/`edgeIds` apply immediately; `restore: true` brings nodes back |
| `report_outcome` | Give feedback on a `recall` receipt | Pass `receiptId` + which atoms helped or misled so future recalls rank better |

### Curator Tools (Write Scopes)

| Tool | What it does |
|---|---|
| `ingest` | Store raw long-form text as addressable `text_unit` spans (then `remember` short facts citing them). Supports `metadata`, `space`, and `idempotencyKey`. *(For binary files — `.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, `.md` — upload via HTTP [`POST /v1/sources/upload`](agent-api.md#post-v1sourcesupload--direct-document--media-upload-no-r2-required-graphwrite); extracted text and `metadata.filename` are immediately searchable from MCP `recall`, `grep`, and `read`.)* |
| `annotate` | Tag a source span (`supports`, `contradicts`, `mentions`, `todo`, `important_quote`) without creating a note. |
| `neighborhood` | Expand a bounded graph neighborhood (`depth`, `maxNodes`, `asOf`, `validAt`, `includeExpired`). |
| `project` | Render a node as markdown, a mind map, or an agent context pack. |
| `shareable` / `share` / `unshare` | List private notes eligible for your team workspace, promote approved notes (or mark `keepPrivate: true`), or move them back. |
| `configure_policy` | Inspect or update the Living Workspace Policy (`enforcement`, custom `kinds`, `predicates`, `anchors`, `rules`, `retention`) and approve/dismiss proposals. |
| `views` / `read_view` / `create_view` / `delete_view` | Manage durable saved mind-map views. |

### Operator Tools (`graph:admin`)

| Tool | What it does |
|---|---|
| `events` | Cursor-paginated graph mutation feed for interface sync. |
| `lint` | Detect orphan nodes, missing evidence, duplicate titles, and dangling edges. |
| `jobs` / `enqueue_job` / `run_job` | Inspect and drive the durable maintenance queue (including `dream` consolidation, `lint_graph`, projection & embedding refresh). |
| `export_obsidian` | Generate a deterministic Obsidian vault export (`files` map + SHA-256 `manifest`). |

---

## 4. Resources, Prompts & Skills

### Read-Only Resources

| URI | Contents |
|---|---|
| `trove://doctrine` | Agent operating playbook (also sent in server `instructions`) |
| `trove://workspace-guide` | Live workspace primer (top hubs, conventions, health counts) |
| `trove://index` | Session-start memory index (markdown, max 200 lines / 25 KB) |
| `trove://briefing/latest` | Deterministic morning briefing (recent activity, vitality, top hubs) |
| `trove://brief/{slug}` | Cited living markdown brief for any topic hub or node |
| `trove://source/{id}/asset` | Binary media asset associated with a stored source |
| `trove://health` · `trove://lint` · `trove://events` · `trove://jobs` · `trove://views` · `trove://graph` | Store health, lint report, event feed, job queue, saved views, and graph snapshot |

### Prompts

| Prompt | Workflow |
|---|---|
| `trove-recall` | Answer a question using `grep`/`read`/`recall` routing + citations |
| `trove-remember` | Save knowledge using `ingest` → `remember` → `connect` discipline |
| `trove-session` | Full boot → work → capture → close session loop |
| `trove-curate` | Bounded, reversible graph cleanup (duplicates, orphans, supersessions) |

### Built-In MCP Skills Extension

Trove also serves every `skills/<name>/SKILL.md` directly over the MCP Skills extension (`skills/list`, `skills/get`, and `skill://<name>/SKILL.md`), so compatible clients receive Trove's companion skills automatically without running `npx skills add`.

---

## 5. Obsidian Projection

Export your entire Trove graph as a clean, deterministic Obsidian vault (`Trove Index.md`, `Trove Log.md`, `Trove.canvas`, `Trove Views.md`, `views/*.canvas`, `nodes/*.md`, `.trove/manifest.json`):

```bash
DATABASE_URL=postgres://trove:trove@localhost:5432/trove npm run export:obsidian -- exports/obsidian
```

The writer uses `.trove/manifest.json` to remove stale generated files without touching your own local Obsidian notes.

---

## 6. Protocol Support & Verification

Trove serves **both MCP protocol eras** from `/mcp`:

- **2026-07-28 (stateless)** — no session handshake, cache hints on list responses, and the `io.modelcontextprotocol/tasks` extension for polled async `export_obsidian` runs.
- **2025-era** — full backward compatibility for existing clients.

For MCP protocol/task internals, see [docs/architecture.md](architecture.md).

### Quick Smoke Test

```bash
# Unit + stdio MCP + Obsidian export tests (add DATABASE_URL to exercise Postgres)
DATABASE_URL=postgres://trove:trove@localhost:5432/trove npm test

# End-to-end HTTP MCP + auth + 2026 tasks tests against a running server
TROVE_READ_TOKEN=read-token TROVE_WRITE_TOKEN=write-token TROVE_ADMIN_TOKEN=admin-token \
  TROVE_SERVICE_TOKEN=write-token TROVE_MCP_URL=http://localhost:8787/mcp \
  npm run test:e2e
```
