# CLI & HTTP Client

The Trove CLI (`scripts/trove.ts`) is a thin command-line client for any running Trove HTTP server. Use it for shell scripts, Raycast/Shortcuts workflows, maintenance jobs, or quick graph checks.

- **Full REST API:** [docs/agent-api.md](agent-api.md)
- **MCP setup for AI agents:** [docs/mcp.md](mcp.md)

---

## Setup

Point the CLI at your Trove instance using two environment variables:

```bash
export TROVE_BASE_URL=http://localhost:8787      # defaults to http://localhost:8787
export TROVE_SERVICE_TOKEN=<your-bearer-token>   # optional when local auth is disabled
```

*(You can pass either a self-hosted service token or a per-user `trove_…` API key in `TROVE_SERVICE_TOKEN`. All CLI writes are recorded with `interface_id = "cli"` on `graph_event`.)*

Run commands with `npm run cli -- <command>` in development, or `npm run cli:prod -- <command>` after `npm run build`.

---

## Command Reference

| Command | Description |
|---|---|
| `ready` | Check whether the server and store are ready |
| `query <text>` | Search nodes and text units (`--mode`, `--limit`, `--text-units`) |
| `capture` | Create a memory node (`--title`, `--summary`, `--type`, `--content`) |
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

---

## Practical Examples

### Check Health & Browse Your Memory Index

```bash
# Confirm the server and store are up
npm run cli -- ready

# Print your session-start memory index (great for shell hooks)
npm run cli -- index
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
  interfaceId: "my-script",
});

const { text } = await client.memoryIndex();
```

Exposed methods: `ready`, `search`, `capture`, `lint`, `memoryIndex`, `events`, `views`, `createView`, `readView`, `deleteView`, `jobs`, `enqueueJob`, `runJob`, and `exportObsidian`.
