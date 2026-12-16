# CLI & HTTP Client

The Trove CLI (`scripts/trove.ts`) is a thin command-line client for any running Trove HTTP server. Use it for shell scripts, Raycast/Shortcuts workflows, maintenance jobs, or quick graph checks.

- **Full REST API:** [docs/agent-api.md](agent-api.md)
- **MCP setup for AI agents:** [docs/mcp.md](mcp.md)

---

## Setup

Point the CLI at your Trove instance using environment variables:

```bash
export TROVE_BASE_URL=http://localhost:8787      # defaults to http://localhost:8787
export TROVE_SERVICE_TOKEN=<your-bearer-token>   # optional when local auth is disabled
export TROVE_SPACE=acme/eng                      # optional default isolated graph (<org>/<graph>)
```

*(You can pass a self-hosted `TROVE_SERVICE_TOKENS` token, a space-pinned `trove_…` key, or a per-user `trove_…` API key in `TROVE_SERVICE_TOKEN`. All CLI writes are recorded with `interface_id = "cli"` on `graph_event`.)*

Run commands with `npm run cli -- <command>` in development, or `npm run cli:prod -- <command>` after `npm run build`.

### Global Space-Targeting Flags

Pass these flags **before or after** any command to target an isolated org graph (sent as `X-Trove-Space` / `X-Trove-Org`; requires `graph:admin` or a matching pinned `trove_*` key):

| Flag / Env | Description |
|---|---|
| `--space <org>/<graph>` | Target an isolated graph (or pass `<graph>` paired with `--org <org>`). Overrides `TROVE_SPACE`. |
| `--org <org>` | Companion org slug when `--space` passes only `<graph>`. |
| `TROVE_SPACE` | Default target graph space (`<org>/<graph>` or `<graph>`) when `--space` is omitted. |

*(Global space headers are automatically omitted on `ready`, `me`, and `orgs`/`graphs`/`keys` admin routes so a default `TROVE_SPACE` never blocks identity or admin operations.)*

---

## Command Reference

### Core & Graph Commands

| Command | Description |
|---|---|
| `ready` | Check whether the server and store are ready |
| `me` | Show caller identity, scopes, active/pinned space, `isAdmin`, and `canManageOrgs` |
| `query <text>` | Search nodes and text units (`--mode`, `--limit`, `--text-units`) |
| `capture` | Create a memory node (`--title`, `--summary`, `--type`, `--content`) |
| `upload <filePath>` | Upload a document or media file (`.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, `.md`, images, audio) via `POST /v1/sources/upload` (`--title`, `--uri`, `--caption`, `--metadata '<json>'`, `--mime-type`) |
| `index` | Print the session-start memory index as plain markdown |
| `lint` | Inspect graph health issues (orphans, duplicates, missing evidence) |
| `events` | Poll the cursor-paginated mutation feed (`--after-cursor`, `--limit`) |
| `views` | List saved mind-map views (`--query`, `--limit`) |
| `create-view` | Create a saved mind-map view (`--title`, `--root-slug` / `--query`, `--depth`, `--predicates`) |
| `read-view <slug-or-id>` | Read a saved view with its nodes and edges |
| `delete-view <slug-or-id>` | Delete a saved view |
| `jobs` | List durable maintenance jobs (`--status`, `--kind`, `--limit`, `--full`) |
| `enqueue-job <kind>` | Queue a maintenance job (`--priority`, `--dedupe-key`, `--payload-json`) |
| `run-job [job-id]` | Claim and run one pending maintenance job inline |
| `export-obsidian [dir]` | Export the graph to a local Obsidian folder (default `exports/obsidian`) |
| `help` | Print built-in CLI usage |

### Admin Multi-Org Commands (`graph:admin`)

Manage organizations, isolated graphs, and show-once space-pinned `trove_*` keys directly from the terminal (works with `TROVE_SERVICE_TOKENS` `graph:admin` with no Clerk required):

| Command | Description |
|---|---|
| `orgs list` | List all organizations |
| `orgs create <slug> <name>` | Create an organization (optional `--metadata '<json>'`) |
| `orgs get <slug>` | Show organization details and its graphs |
| `orgs suspend <slug>` | Suspend an organization (blocks all reads/writes to its graphs) |
| `orgs activate <slug>` | Re-activate a suspended organization |
| `orgs delete <slug>` | Purge all graphs/blobs, revoke keys, and delete the organization |
| `graphs list <org>` | List isolated graphs inside `<org>` |
| `graphs create <org> <slug> [name]` | Create an isolated graph inside `<org>` (optional `--metadata '<json>'`) |
| `graphs get <org> <slug>` | Show graph details and counts |
| `graphs suspend <org> <slug>` | Suspend a single graph |
| `graphs activate <org> <slug>` | Re-activate a suspended graph |
| `graphs wipe <org> <slug>` | Purge all nodes, sources, edges, and blobs while keeping the graph and its pinned keys |
| `graphs delete <org> <slug>` | Purge data/blobs, revoke keys, and delete the graph |
| `keys list <org> <graph>` | List space-pinned API key metadata for `<org>/<graph>` |
| `keys create <org> <graph> <name>` | Mint a show-once pinned `trove_*` key (`--scopes read,write,export` or full `graph:*` scopes) |
| `keys revoke <org> <graph> <keyId>` | Immediately revoke a pinned space key |

---

## Practical Examples

### Check Health, Identity & Memory Index

```bash
# Confirm the server and store are up
npm run cli -- ready

# Inspect caller identity, scopes, and admin/org capabilities
npm run cli -- me

# Print your session-start memory index (great for shell hooks)
npm run cli -- index
```

### Multi-Org, Isolated Graphs, Pinned Keys & Document Upload

```bash
# Provision an organization, an isolated graph, and a pinned key
npm run cli -- orgs create acme "Acme Corp"
npm run cli -- graphs create acme eng "Engineering"
npm run cli -- keys create acme eng "eng-agents" --scopes read,write

# Target acme/eng with --space (or export TROVE_SPACE=acme/eng)
npm run cli -- --space acme/eng upload ./architecture-rfc.pdf \
  --title "Q3 Architecture RFC" \
  --metadata '{"team":"platform","quarter":"Q3"}'

npm run cli -- query "architecture rfc" --space acme/eng
npm run cli -- --org acme --space eng index

# Lifecycle & cleanup
npm run cli -- keys list acme eng
npm run cli -- graphs suspend acme eng
npm run cli -- graphs activate acme eng
npm run cli -- graphs wipe acme eng
```

### Search & Capture Notes

```bash
# Hybrid search (default)
npm run cli -- query "refund policy" --limit 5

# Lexical-only search without raw text units
npm run cli -- query "transactional provenance" --mode lexical --text-units false

# Capture a durable decision
npm run cli -- capture \
  --title "Deploy freeze starts Friday noon" \
  --summary "Production deploys pause Friday 12:00 UTC until Monday 08:00 UTC." \
  --type decision \
  --content "Emergency hotfixes require on-call approval."
```

### Saved Mind-Map Views

```bash
# Create a view seeded by a search query (or pass --root-slug <slug>)
npm run cli -- create-view --title "Billing Map" --query "billing" --depth 2

# List, inspect, or delete views
npm run cli -- views
npm run cli -- read-view billing-map
npm run cli -- delete-view billing-map
```

### Graph Health, Dreaming & Maintenance Jobs (Admin)

```bash
# Check graph health
npm run cli -- lint

# Run offline Dream consolidation now
npm run cli -- enqueue-job dream --payload-json '{"budget":200}'
npm run cli -- run-job

# Queue a deduplicated lint pass and inspect pending jobs
npm run cli -- enqueue-job lint_graph --dedupe-key manual:lint
npm run cli -- jobs --status pending

# Poll incremental sync events
npm run cli -- events --limit 25
npm run cli -- events --after-cursor <nextCursor-from-previous-response>
```

### Export an Obsidian Vault

```bash
npm run cli -- export-obsidian exports/obsidian
```

Writes markdown notes, `Trove Index.md`, `Trove Log.md`, `Trove.canvas`, `views/*.canvas`, and `.trove/manifest.json` while preserving unrelated local files in the target folder.

---

## Production Build & TypeScript Client

After compiling with `npm run build`, invoke the prebuilt CLI directly:

```bash
npm run cli:prod -- ready
```

For programmatic TypeScript usage (plugins, scripts, or custom frontends), import `TroveHttpClient` from [`src/httpClient.ts`](../src/httpClient.ts):

```ts
import { TroveHttpClient } from "./src/httpClient.js";

const client = new TroveHttpClient({
  baseUrl: process.env.TROVE_BASE_URL ?? "http://localhost:8787",
  token: process.env.TROVE_SERVICE_TOKEN,
  space: process.env.TROVE_SPACE, // optional "<org>/<graph>"
  interfaceId: "my-script",
});

const { text } = await client.memoryIndex();
```

Exposed methods:
- **Core & views:** `ready`, `me`, `search`, `capture`, `uploadFile`, `lint`, `memoryIndex`, `events`, `views`, `createView`, `readView`, `deleteView`, `jobs`, `enqueueJob`, `runJob`, `exportObsidian`
- **Admin orgs, graphs & pinned keys:** `listOrgs`, `createOrg`, `upsertOrg`, `getOrg`, `updateOrg`, `deleteOrg`, `listGraphs`, `createGraph`, `upsertGraph`, `getGraph`, `updateGraph`, `wipeGraph`, `deleteGraph`, `listSpaceKeys`, `createSpaceKey`, `revokeSpaceKey`
