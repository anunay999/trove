# REST API Reference

Trove exposes a clean HTTP JSON API alongside MCP — both share the same graph store, auth layer, metadata filters, and validation rules. Use the HTTP API for web apps, custom automations, Obsidian/Raycast plugins, or non-MCP agents.

- **New to Trove's concepts?** Read [How Agents Use Trove](agent-usage.md) first.
- **Using an MCP client (Claude, Cursor, Codex)?** See [MCP Access](mcp.md).
- **Looking for scoring, packing math, HNSW indexing, or reconciliation internals?** See [Architecture & Internals](architecture.md).

---

## 1. Auth, Scopes & Runtime Config

### Health & Runtime Configuration

| Method & Path | Auth | Description |
|---|---|---|
| `GET /health` | Public | Liveness check (`{ ok: true }`) |
| `GET /ready` | Public | Store readiness check (`{ ok, service, store }`) |
| `GET /v1/config` | Public | Uncached (`Cache-Control: no-store`) runtime frontend config so a single Docker image configures itself from env vars without rebuilding: `{ clerkPublishableKey, billingEnabled, posthogToken, allowOrgCreation, selfHosted }` |
| `GET /v1/tools` | `graph:read` | Machine-readable tool catalog (shared with MCP) |
| `GET /v1/me` | Authenticated | Current caller identity, active tenant/space (`spaceSlug`, `pinnedSpaceId`), scopes, impersonation status, `isAdmin`, and `canManageOrgs`. Ignores `X-Trove-Space` / `X-Trove-Org` so stale browser selections never break identity probes. |
| `PUT /v1/me/communications` | Authenticated | Update digest / email communication preferences |
| `GET /v1/keys` · `POST /v1/keys` · `DELETE /v1/keys/:id` | Authenticated | List, create, and revoke per-user `trove_` API keys |

### Authentication Modes

Send credentials via `Authorization: Bearer <token>`. Trove resolves bearer tokens in five ways:

1. **Service tokens** (`TROVE_SERVICE_TOKENS` env var) — format `token|actor_id|scope,scope` (semicolon-separated). Ideal for self-hosting, CI, backend pipelines, and headless admin management (`graph:admin`).
2. **Space-pinned API keys (`trove_…`)** — minted via `POST /v1/admin/orgs/:org/graphs/:graph/keys` for one isolated graph. Works in **both** `token` and `clerk` modes with **no Clerk required**; permanently locked to that graph.
3. **Per-user API keys (`trove_…`)** — minted in the dashboard (`/v1/keys`) in Clerk deployments.
4. **Clerk OAuth access tokens (`oat_…` or JWT)** — used by claude.ai / Claude Desktop connectors (see [oauth.md](oauth.md)).
5. **Clerk session JWTs** — used by the web dashboard.

*(Local dev runs with auth disabled when neither `TROVE_SERVICE_TOKENS` nor Clerk is configured, or when `TROVE_ALLOW_UNAUTHENTICATED=1` is set on localhost.)*

### Scopes

| Scope | Grants access to |
|---|---|
| `graph:read` | `recall`, `search`, `grep`, `read`, `neighborhood`, `graph-chat`, `project`, briefs, index, stats |
| `graph:write` | All write scopes below (`capture`, `update`, `link`, `ingest`) and direct `POST /v1/sources/upload` |
| `graph:write:capture` | Creating new notes (`remember` create path, `capture`) |
| `graph:write:update` | Revising notes (`remember` update path, `update`), annotations, views |
| `graph:write:link` | `link`, `invalidate-edge`, `forget` |
| `graph:write:ingest` | `ingest`, source uploads (`/v1/sources/upload`, `/v1/sources/upload-url`, `/v1/sources/finalize`) |
| `graph:export` | `GET /v1/export/obsidian` |
| `graph:admin` | Full access: `/v1/admin/orgs/*`, `X-Trove-Space` graph targeting, `events`, `lint`, `jobs`, `cleanup`, admin user/billing routes, and impersonation |

### Optional Request Headers

| Header | Purpose |
|---|---|
| `X-Trove-Space` | Target an isolated org graph or hierarchical namespace (2–6 segments): `<org>/<graph>`, `/<org>/<product>/<user>/`, `<graph>` (paired with `X-Trove-Org`), or `<spaceUuid>`. Requires `graph:admin` (or a matching pinned `trove_*` key). Fail-closed: `404 space_not_found`, `400 invalid_namespace`, `403 space_forbidden`, `403 space_suspended`. Cannot be combined with `X-Trove-Impersonate` (`400 invalid_header_combination`). Ignored on `GET /v1/me` and global `/v1/admin/*` routes. |
| `X-Trove-Org` | Optional companion org slug header when `X-Trove-Space` passes only the relative path/graph slug (also ignored on `GET /v1/me` and `/v1/admin/*`). |
| `X-Trove-Read-Scope` | Controls read-only ancestor inheritance on hierarchical namespaces: `exact` *(default)* or `ancestors`. When `ancestors` is set (or a pinned key has `readAncestors: true`), reads merge parent spaces with strict leaf-first precedence (`user > product > tenant`), while **writes always target the exact leaf space**. Invalid or conflicting values (against `?readScope=`) return `400 invalid_read_scope`. |
| `X-Trove-Interface` | Overrides audit attribution on `graph_event.interface_id` (defaults to `http`, `mcp`, or `cli`) |
| `X-Request-Id` | Preserved on `graph_event.request_id` for end-to-end request tracing |
| `X-Trove-Impersonate` | **Admin-only (`/v1` only, never `/mcp`):** Pass a `<clerkUserId>` to read/write that user's graph while keeping your own `actor_id` in the audit log. Does not expose or manage the target's API keys or `/v1/admin/*`. Rejects non-admins (`403 insufficient_scope`), unknown targets (`403 unknown_user`), waitlisted/suspended targets (`403 inactive_user`), and combining with `X-Trove-Space`/`X-Trove-Org` (`400 invalid_header_combination`). |

---

## 2. Storing Knowledge

### Ingesting Raw Sources

#### `POST /v1/ingest` (`graph:write:ingest`)

Stores raw text (meeting transcript, doc, email, log paste) as an immutable Layer 1 **source** split into addressable `text_unit` spans. Body limit: 10 MB.

- **Key fields:** `kind`, `title`, `contentText`, optional `uri`, `occurredAt` (ISO-8601 world-time timestamp when the event/document happened, distinct from ingest `createdAt`), `metadata` (JSON object), `space` (`"mine"` | `"team"`), `idempotencyKey`.
- **Returns:** `{ source, textUnits }`. Raw sources are evidence — follow up with `POST /v1/remember` to save distilled, recallable notes citing those spans.

#### `POST /v1/sources/upload` — Direct Document & Media Upload (No R2 Required) (`graph:write`)

Upload documents directly via `multipart/form-data` with **no external object storage (R2/S3) required**. Trove extracts structured Markdown text automatically and ingests it straight into the caller's graph (or the graph selected via `X-Trove-Space`).

- **Supported document formats (auto-extracted):**
  - **`.pdf`** (`application/pdf`) — page-by-page extraction (`## Page N`)
  - **`.docx`** — headings, paragraphs, lists, and Markdown tables
  - **`.pptx`** — slides in order (`## Slide N`) plus speaker notes
  - **`.ppt`** — legacy binary PowerPoint decks
  - **`.xlsx`** — sheets in workbook order (`## Sheet: <Name>`) rendered as Markdown tables
  - **`.txt`**, **`.md`** — UTF-8 plain text and Markdown
  - Plus images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) and audio (`audio/*`).
- **Form fields:**
  - `file` *(required)* — binary file, non-empty, **15 MB max**. Generic MIME types (such as `application/octet-stream` or `application/zip`) are normalized automatically from the filename extension.
  - `title` *(optional)* — source title (defaults to the filename).
  - `uri` *(optional)* — canonical link or reference URL.
  - `caption` *(optional)* — short description or caption (useful for images/audio).
  - `metadata` *(optional)* — JSON object string merged onto `source.metadata`.
  - `space` *(optional)* — `"mine"` or `"team"` (only when in a Clerk team workspace).
- **Automatic provenance metadata:** Records `source.metadata.filename`, `source.metadata.mediaExtraction`, and `source.metadata.documentExtraction` (`format`, `mimeType`, `method`, plus `pageCount` / `slideCount` / `sheetCount` when applicable) — returned inline in `recall`, `read`, and `search` `sources` maps.
- **Returns:** `201 { source, textUnits, extraction, document }`. Unsupported formats return `400 unsupported_media_type`; corrupt or oversized archives return `422` (`corrupt_file`, `zip_limit_exceeded`, or `extraction_failed`).

```bash
curl -fsS -X POST "https://trove.acme.com/v1/sources/upload" \
  -H "Authorization: Bearer <token-or-pinned-key>" \
  -F "file=@./q3-roadmap.pptx" \
  -F "title=Q3 Product Roadmap" \
  -F 'metadata={"project":"roadmap","quarter":"Q3"}'
```

#### Optional 2-Step Binary Uploads (R2 / S3) (`graph:write:ingest`)

When Cloudflare R2 / S3 object storage is configured (useful if you also want raw file downloads via `GET /v1/sources/:id/asset`), you can upload all supported documents (`.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, `.md`), images, audio, and text/JSON/CSV files in two steps:

1. **`POST /v1/sources/upload-url`** — Send `{ title, filename, mimeType, byteSize, space? }`. Normalizes generic MIME types from `filename` and returns a short-lived SigV4 `uploadUrl`, `objectKey`, `storageUri`, and `requiredHeaders` (`Content-Type`, `Content-Length`).
2. **`PUT <uploadUrl>`** — Upload the raw bytes directly to object storage with the required headers.
3. **`POST /v1/sources/finalize`** — Send `{ objectKey, title, mimeType, filename?, uri?, caption?, contentText?, metadata?, space? }`. When `contentText` is omitted on a supported document format, Trove fetches the uploaded object from R2, runs automatic structured text extraction, scans team writes for secrets, and creates the source + text units.
   - **Automatic `metadata.filename` & `metadata.documentExtraction`:** Trove automatically records `metadata.filename` from the explicit `filename` field (or falls back to the trailing segment of `objectKey`) without overwriting a caller-supplied `metadata.filename`, plus `metadata.documentExtraction` when document extraction ran.
4. **`GET /v1/sources/:id/asset`** (`graph:read`) — Serves or redirects to the stored binary asset for a source.

*(Low-level source inspection: `POST /v1/source` reads a source by id; `POST /v1/document` reads a full document view.)*

### Async Thread & OpenTelemetry Trace Ingestion

Instead of asking every agent turn to call `remember` inline, you can stream raw conversation and tool events out-of-band and let Trove's background strategies extract durable memories automatically (see [Declarative Memory Strategies](#declarative-memory-strategies)).

| Method & Path | Scope | Description |
|---|---|---|
| `POST /v1/threads/:sessionId/events` | `graph:write` | Append 1–500 raw events (`role`: `user` \| `assistant` \| `system` \| `tool`, `content`, optional `actorId`, `toolName`, `occurredAt`, `metadata`) to a session buffer. When `autoExtract` is not `false` and an enabled strategy trigger fires, Trove automatically queues a deduped `extract_thread` job. Returns `{ sessionId, appended, queuedJobId? }`. |
| `GET /v1/threads/:sessionId/events` | `graph:read` | Inspect buffered or extracted events for `:sessionId`. Query params: `afterSeq`, `unextractedOnly=true`, `limit`, `tail=true`. Returns `{ sessionId, events }`. |
| `POST /v1/threads/:sessionId/flush` | `graph:write` | Explicitly extract buffered events (and optionally consolidate cross-session reflections). Body: `{ async?: boolean, strategies?: string[], consolidate?: boolean }`. Sync mode (`async: false`, default) returns `{ sessionId, extraction, consolidation? }`; async mode (`async: true`) returns `{ sessionId, queuedJobIds }`. |
| `POST /v1/otel/traces` | `graph:write` | Standard **OpenTelemetry GenAI Semantic Conventions (`v0.1.0`)** OTLP/HTTP JSON receiver (`ExportTraceServiceRequest`). Maps spans into `thread_event` batches and auto-queues extraction when policy triggers fire (or pass `?flush=true`). Returns `{ acceptedSpans, skippedSpans, appendedEvents, sessions }`. |

**Example — Append live thread events and flush:**

```bash
curl -fsS -X POST "https://trove.acme.com/v1/threads/sess-42/events" \
  -H "Authorization: Bearer <token-or-pinned-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "events": [
      { "role": "user", "content": "Always format SQL keywords in lowercase.", "occurredAt": "2026-12-17T10:00:00Z" },
      { "role": "assistant", "content": "Got it — I will use lowercase SQL keywords in all queries." }
    ]
  }'

# Force immediate extraction (and optionally run cross-session reflection consolidation)
curl -fsS -X POST "https://trove.acme.com/v1/threads/sess-42/flush" \
  -H "Authorization: Bearer <token-or-pinned-key>" \
  -H "Content-Type: application/json" \
  -d '{ "async": false, "consolidate": true }'
```

**Example — Send OpenTelemetry GenAI (`v0.1.0`) spans to `POST /v1/otel/traces`:**

Trove extracts `gen_ai.conversation.id` (falling back to `session.id`, `thread.id`, or `traceId`), `gen_ai.agent.name`/`gen_ai.agent.id`, `gen_ai.input.messages`, `gen_ai.output.messages` (including `parts[]` tool calls/results), `execute_tool` spans, and span `events[]`. Set `trove.space` or `trove.namespace` on resource or span attributes to route into a hierarchical namespace (pinned keys remain strictly locked to their bound space).

```bash
curl -fsS -X POST "https://trove.acme.com/v1/otel/traces" \
  -H "Authorization: Bearer <token-or-pinned-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "resourceSpans": [{
      "resource": {
        "attributes": [
          { "key": "trove.namespace", "value": { "stringValue": "/acme/payments/user-42/" } },
          { "key": "gen_ai.agent.name", "value": { "stringValue": "support-bot" } }
        ]
      },
      "scopeSpans": [{
        "spans": [{
          "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
          "spanId": "00f067aa0ba902b7",
          "startTimeUnixNano": "1765965600000000000",
          "endTimeUnixNano": "1765965602000000000",
          "attributes": [
            { "key": "gen_ai.conversation.id", "value": { "stringValue": "conv-901" } },
            { "key": "gen_ai.input.messages", "value": { "stringValue": "[{\"role\":\"user\",\"content\":\"We switched Stripe retries to exponential backoff.\"}]" } },
            { "key": "gen_ai.output.messages", "value": { "stringValue": "[{\"role\":\"assistant\",\"content\":\"Noted — recorded the Stripe retry policy update.\"}]" } }
          ]
        }]
      }]
    }]
  }'
```

### Remembering, Updating & Linking Nodes

#### `POST /v1/remember` (`graph:write:capture` / `graph:write:update`)

The single recommended write endpoint for distilled beliefs. Exact title/slug match creates a new revision; otherwise creates a new node.

- **Key fields:**
  - `title`, `type` (`decision`, `claim`, `pattern`, `project`, `task`, etc.), `summary`, optional `content`
  - `nodeId` / `slug` — force updating a specific node
  - `kind` — optional workspace-registered subtype (stored in `metadata.kind` and routed to its default hub)
  - `metadata` — arbitrary caller JSON object merged onto `node.metadata` (see [Metadata Filtering & Inline Source Provenance](#4-metadata-filtering--inline-source-provenance))
  - **Bi-temporal & TTL fields (all optional ISO-8601 timestamps):** `eventTime` (when the underlying fact occurred), `validFrom` / `validUntil` (world-time validity interval), `consolidatedAt`, and `expiresAt` (automatic TTL expiry; once `expiresAt <= now`, the node is excluded from `search`, `recall`, `grep`, and `read` by default and tombstoned by Dream)
  - `evidence` — prefer `{ "quote": "exact words from the span" }` (resolved to a `text_unit` with a W3C `TextQuoteSelector`); `{ "textUnitId": "..." }` also works for IDs served in the session
  - `links` — array of edges to create alongside the node
  - `inferred` — set `true` when saving synthesis with no raw source
  - `space` — `"mine"` or `"team"` (required when in a team workspace)
  - `idempotencyKey` — safe retry key
- **Returns:** `{ action: "created" | "updated", complete, node, similar, ... }`.
  - Check `similar` for near-matches by title/meaning and re-call with `slug` if you meant to update an existing note.
  - `complete: false` flags partial attachments or guardrails (`evidenceRejected`, `evidenceUnserved`, `evidenceUnsupported`, `evidenceStale`, `linkRejected`, `orphanWarning`, `duplicateWarning`, `oversizedAtom`, `uncitedClaim`).

#### Low-Level Write Endpoints

| Endpoint | Scope | What it does |
|---|---|---|
| `POST /v1/capture` | `graph:write:capture` | Create a new node directly; accepts caller `metadata` (with reserved-key protection) and bi-temporal/TTL fields (`validFrom`, `validUntil`, `eventTime`, `consolidatedAt`, `expiresAt`) |
| `POST /v1/update` | `graph:write:update` | Revise an existing node by ID with optimistic revision check; accepts caller `metadata`, bi-temporal/TTL fields, `changeReason`, and `maintenanceOnly: true` (updates `consolidatedAt` with a `consolidation:*` reason without reviving a superseded fact) |
| `POST /v1/link` | `graph:write:link` | Add a typed bitemporal edge (`fromNodeId`, `toNodeId`, `predicate`, optional `validFrom`/`validUntil`, optional `supersedesEdgeId` to atomically expire the replaced edge). Overlapping world-time versions of `(from, to, predicate)` return `409 { error, conflictingEdgeId }`. |
| `POST /v1/invalidate-edge` | `graph:write:link` | Expire an edge (`invalidationReason: "invalidated"`) without deleting history |
| `POST /v1/forget` | `graph:write:link` | Retire beliefs on the record (`nodeIds`/`slugs` tombstone nodes; `edgeIds` expire links; `query` previews by default with `dryRun: true`; `restore: true` un-tombstones nodes) |
| `POST /v1/annotate` | `graph:write:update` | Attach provenance tags (`supports`, `contradicts`, `mentions`, `todo`, `important_quote`) to a `text_unit` |

---

## 3. Searching & Recalling Knowledge

### `POST /v1/recall` (`graph:read`)

Best for **open-ended questions** (e.g. `"How do we handle annual plan refunds?"`). Runs hybrid search + graph expansion + ranking and packs a token-budgeted brief.

- **Input:** `{ query, tokenBudget?, types?, depth?, includeEvidence?, bodies?, maxSemanticDistance?, metadata?, sessionId? }`
  - `tokenBudget`: default `8000` (covers the entire serialized JSON response).
  - `bodies`: default `false` (bodies appear once in `context`; set `true` to also inline bodies inside `atoms`).
  - `maxSemanticDistance`: cosine-distance ceiling `0–2` (default `0.55`).
  - `metadata`: JSONB `@>` containment filter (details below).
  - `sessionId`: optional live thread session ID. Appends the un-extracted working-memory tail from `thread_event` (packed newest-first within `tokenBudget`, emitted chronologically under `## Recent Session Events` in `context` and returned as `recentEvents[]`) so agents never miss recent turns before background extraction completes.
  - **No `asOf`:** `recall` always reflects present belief and rejects `asOf` (use `POST /v1/read` or `POST /v1/neighborhood` for history). Temporal phrases inside `query` (e.g. `"in January"`, `"currently"`) are automatically parsed to reweight ranking using `eventTime` / `validFrom` / `validUntil` and returned in `temporalScope`.
- **Output:** `{ context, atoms, edges, evidence, citations, sources, recentEvents?, spentTokens, contextTokens, truncated, weakMatch, temporalScope?, receiptId?, replayUrl? }`
  - `weakMatch: true` indicates no strong direct or semantic match — treat results as leads.
  - `atoms` carry `score`, `hops`, `tokens`, `provenance`, `graph` (`"private"` | `"workspace"`), and `contentTruncated`. Consolidated reflections automatically hydrate leaf citations across `derived_from` edges so provenance stays grounded in original sources.

### `POST /v1/search` (`graph:read`)

Low-level hybrid, lexical, or semantic search returning raw matched nodes and `textUnits` (automatically excluding TTL-expired nodes where `expiresAt <= now`).

- **Input:** `{ query, mode?: "hybrid" | "lexical" | "semantic", limit?, includeTextUnits?, types?, metadata? }`
- **Output:** Matched nodes, `textUnits`, and a hydrated `sources` map covering every returned `textUnit`.

### `POST /v1/grep` (`graph:read`)

Best for **exact strings, ticket IDs, error codes, ports, or flags** (regex with automatic literal fallback).

- **Input:** `{ pattern, scope?: "nodes" | "sources" | "all", caseSensitive?, limit?, metadata? }`
- **Output:** Matched node/source IDs, matched field, excerpt around the first hit, plus `uri` and `metadata` on source hits.

### `POST /v1/read` (`graph:read`)

Opens the **complete body** of one memory node (by `id`/`nodeId` or `slug`) or falls back to a raw source by `id`.

- **Input:** `{ nodeId?, id?, slug?, asOf?, includeExpired? }` *(also available via `GET /v1/nodes/:slug?includeExpired=true` when inspecting expired nodes by slug)*
- **Output (node):** Full `content`, `summary`, `metadata`, bi-temporal fields (`validFrom`, `validUntil`, `eventTime`, `consolidatedAt`, `expiresAt`), `evidence`, `annotations`, revision token, and hydrated `sources` map for all cited sources. Passing `asOf` returns the historical snapshot recorded at that timestamp; passing `includeExpired: true` returns nodes past their `expiresAt` TTL. Explicitly reading a node also strengthens its activation score.

### `POST /v1/neighborhood` (`graph:read`)

Expands a bounded graph neighborhood around a seed node.

- **Input:** `{ nodeId, depth?, predicates?, maxNodes? (default 100, max 500), asOf?, validAt?, includeExpired? }`
- **Output:** Nodes (each with BFS `level` from seed) and connecting edges (defaulting to currently active, non-expired beliefs; use `asOf` for transaction-time history, `validAt` for world-time validity, or `includeExpired` for full history).

### `POST /v1/graph-chat` (`graph:read`)

Human-facing SSE endpoint (no MCP twin) that streams every stage of `recall` live as Server-Sent Events (`data: <json>` with `elapsedMs`) so the dashboard can highlight nodes as they are traversed, followed by a streamed LLM answer when a chat model is configured.

- **Input:** `{ query, tokenBudget?, depth?, history?, metadata? }`
- **Stream frames:**

| `type` | When | Key fields |
|---|---|---|
| `start` | Request accepted | `query` |
| `seeds` | Lexical or semantic search settled | `arm` (`lexical` \| `semantic`), hits |
| `fused` | RRF fusion completed | seed pool |
| `expand` | Neighborhood hop finished | newly added nodes with `hops` |
| `rank` | Final candidate order settled | IDs, scores, whether reranker ran |
| `pack` | Context pack built | packed atoms, `spentTokens` |
| `answer_start` | Generation begins | `model` (or `null` when no LLM key is set) |
| `token` | Answer text chunk | `text` |
| `notice` | Informational aside | `model_not_configured` / `no_results` |
| `error` | Recall or model error | `code`, `message` |
| `done` | Terminal frame (always sent) | `finish`, `citations`, `citedNodeIds`, `sources`, `answer` |

*(With no LLM API key configured, `/v1/graph-chat` still streams the entire live graph traversal and returns `done.finish = "no_model"`.)*

---

## 4. Metadata Filtering & Inline Source Provenance

Trove lets you tag both **sources** and **memory nodes** with arbitrary JSON metadata, filter retrieval with Postgres JSONB containment (`@>`), and receive hydrated source provenance inline on every read/recall response — eliminating N+1 follow-up calls.

### Writing Metadata (`remember`, `capture`, `update`, `ingest`, `upload`, `finalize`)

- Pass any JSON object in `metadata` on `POST /v1/remember`, `POST /v1/capture`, `POST /v1/update`, `POST /v1/ingest`, `POST /v1/sources/upload` (as a JSON string form field), or `POST /v1/sources/finalize`.
- **Merge behavior on node updates:** Caller `metadata` is merged onto existing `node.metadata`, preserving untouched fields such as `kind`.
- **Reserved internal keys:** `keptPrivateAt`, `sharedFrom`, and `sharedAt` are managed exclusively by Trove's workspace sharing layer. If a caller passes them in `metadata`, they are silently stripped while any existing server-managed values remain intact.
- **Automatic `filename` & `documentExtraction` on file uploads:** `POST /v1/sources/upload` and `POST /v1/sources/finalize` populate `source.metadata.filename` (without overwriting a caller-supplied `metadata.filename`) and `source.metadata.documentExtraction` whenever document text extraction runs.

```json
// POST /v1/remember
{
  "title": "Annual plan refund window",
  "type": "decision",
  "summary": "Annual subscriptions are refundable in full within 14 days of purchase.",
  "metadata": {
    "project": "billing",
    "region": "global",
    "tags": ["refunds", "pricing"]
  },
  "evidence": [
    { "quote": "Full refunds are honored within 14 calendar days on annual plans." }
  ]
}
```

### Filtering with `metadata` (`@>` Containment)

Pass `metadata` to `POST /v1/recall`, `POST /v1/search`, `POST /v1/grep`, or `POST /v1/graph-chat`:

- **Containment semantics (`@>`):** Every key/value in your filter must exist inside the target metadata (nested objects and array elements are supported).
- **Node + Source matching:** A memory node matches if **either** its own `node.metadata` matches **or** any linked source's `source.metadata` matches.
- **No neighbor or evidence leakage:** On `recall`, `metadata` also filters expanded neighbors when `depth > 0` and filters attached `evidence[]` spans so non-matching sources never leak into the context pack.

```json
// POST /v1/recall
{
  "query": "What is our refund policy?",
  "tokenBudget": 6000,
  "metadata": {
    "project": "billing"
  }
}
```

### Hydrated Inline `sources` Provenance

`POST /v1/recall`, `POST /v1/read`, `POST /v1/search`, and `POST /v1/graph-chat` (`done.sources`) automatically include a hydrated `sources` map keyed by `sourceId`, covering every source referenced in `evidence[]` or `citations[]` across all source kinds. In `recall`, evidence lines inside `context` are also formatted inline as `[source:<UUID>] (<title> — <uri>)`.

```json
// Abbreviated POST /v1/recall response
{
  "context": "## Annual plan refund window (annual-plan-refund-window)\nAnnual subscriptions are refundable in full within 14 days of purchase.\n- [source:8f2b1c40-...] (Q2 Billing Policy — https://docs.acme.test/billing/refunds): \"Full refunds are honored within 14 calendar days on annual plans.\"",
  "atoms": [
    {
      "node": {
        "id": "a1c9...",
        "type": "decision",
        "slug": "annual-plan-refund-window",
        "title": "Annual plan refund window",
        "revisionId": "r4d2...",
        "updatedAt": "2026-04-10T12:00:00.000Z"
      },
      "score": 0.92,
      "hops": 0,
      "tokens": 64,
      "provenance": "sourced",
      "contentTruncated": false
    }
  ],
  "sources": {
    "8f2b1c40-...": {
      "id": "8f2b1c40-...",
      "kind": "pdf",
      "title": "Q2 Billing Policy",
      "uri": "https://docs.acme.test/billing/refunds",
      "mimeType": "application/pdf",
      "byteSize": 48210,
      "storageUri": "r2://trove-media/...",
      "metadata": {
        "project": "billing",
        "filename": "q2-billing-policy.pdf",
        "documentExtraction": {
          "format": "pdf",
          "mimeType": "application/pdf",
          "method": "pdf",
          "pageCount": 4
        }
      }
    }
  },
  "spentTokens": 240,
  "contextTokens": 98,
  "truncated": false,
  "weakMatch": false,
  "receiptId": "rcpt_..."
}
```

---

## 5. Admin Orgs, Isolated Graphs & Pinned Keys

Provision and manage organizations, **100% isolated graphs**, **hierarchical namespaces** (`/tenant/product/user`, 2–6 segments), and space-pinned `trove_*` API keys over HTTP. Every route below works with a `graph:admin` `TROVE_SERVICE_TOKENS` token, an active Clerk admin, or local unauthenticated mode — **no Clerk setup required**. Non-admin callers receive `403 admin_required`.

For a complete self-hosting walkthrough with copy-paste commands, see [docs/deployment.md](deployment.md#2-company-self-hosting-admin-account--multi-org-workflow).

### Organizations (`/v1/admin/orgs`)

| Method & Path | Body | Response | Notes |
|---|---|---|---|
| `POST /v1/admin/orgs` | `{ slug, name, metadata?, namespaceSchema? }` | `201 { org }` | Creates an org (`409 conflict` if slug already exists) |
| `PUT /v1/admin/orgs/:org` | `{ name, metadata?, namespaceSchema? }` | `201`/`200 { org, created }` | Idempotent create-or-update by org slug |
| `GET /v1/admin/orgs` | — | `200 { orgs }` | Lists all admin-managed organizations (with `graphCount`) |
| `GET /v1/admin/orgs/:org` | — | `200 { org, graphs }` | Fetches org details (including `namespaceSchema`) and all graphs/namespaces belonging to it |
| `PATCH /v1/admin/orgs/:org` | `{ name?, metadata?, status?, namespaceSchema? }` | `200 { org }` | Updates name, metadata, `status` (`"active"` \| `"suspended"`), or `namespaceSchema` |
| `DELETE /v1/admin/orgs/:org` | — | `200 { deleted, purgedSpaces, deletedBlobs }` | Purges all graph/namespace data and best-effort R2 blobs, revokes keys, and deletes the org |

**Optional `namespaceSchema` on an organization:**

```json
{
  "namespaceSchema": {
    "levels": [
      { "key": "product", "allowedValues": ["payments", "support"] },
      { "key": "user", "regex": "^user-[a-z0-9-]+$" }
    ],
    "autoProvision": true,
    "inheritPolicy": true
  }
}
```

- `levels`: 1–5 sub-org level rules (`key`, optional `allowedValues`, optional `regex`) validated eagerly on write.
- `autoProvision`: when `true`, admin requests targeting a valid non-existent namespace path automatically provision the leaf and any missing parent spaces.
- `inheritPolicy`: enables ancestor workspace policy inheritance down the namespace tree (`GET /v1/policy?effective=true`).

### Isolated Graphs (`/v1/admin/orgs/:org/graphs`)

Fully backwards-compatible 2-level `<org>/<graph>` endpoints (canonical namespace path `/<org>/<graph>/`):

| Method & Path | Body | Response | Notes |
|---|---|---|---|
| `POST /v1/admin/orgs/:org/graphs` | `{ slug, name?, metadata? }` | `201 { graph }` | Creates an isolated graph inside `:org` (`409` on duplicate slug) |
| `PUT /v1/admin/orgs/:org/graphs/:graph` | `{ name?, metadata? }` | `201`/`200 { graph, created }` | Idempotent create-or-update by graph slug |
| `GET /v1/admin/orgs/:org/graphs` | — | `200 { graphs }` | Lists graphs in `:org` |
| `GET /v1/admin/orgs/:org/graphs/:graph` | — | `200 { graph }` | Fetches one graph's details and counts |
| `PATCH /v1/admin/orgs/:org/graphs/:graph` | `{ name?, metadata?, status? }` | `200 { graph }` | Updates name, metadata, or `status` (`"active"` \| `"suspended"`) |
| `POST /v1/admin/orgs/:org/graphs/:graph/wipe` | — | `200 { wiped, deletedBlobs }` | Purges all nodes, sources, edges, embeddings, and blobs while **keeping the graph and its pinned keys active** |
| `DELETE /v1/admin/orgs/:org/graphs/:graph` | — | `200 { deleted, deletedBlobs }` | Purges all graph data + blobs, revokes keys, and deletes the graph |

### Hierarchical Namespaces (`/v1/admin/orgs/:org/namespaces`)

Organize spaces into arbitrary 2–6 segment paths (`/<org>/<seg2>/.../<leaf>/`, e.g. `/acme/payments/user-42/`):

| Method & Path | Body / Query | Response | Notes |
|---|---|---|---|
| `POST /v1/admin/orgs/:org/namespaces` | `{ path, name?, metadata? }` | `201`/`200 { space, created, ancestorsCreated }` | Ensures the namespace path and any missing intermediate parent spaces atomically (validated against `namespaceSchema` when configured) |
| `GET /v1/admin/orgs/:org/namespaces` | `?prefix=<path>` *(optional)* | `200 { namespaces }` | Lists namespaces under `:org` (or filtered to a subtree prefix like `payments`) |
| `DELETE /v1/admin/orgs/:org/namespaces` | `?prefix=<path>` or `{ prefix }` | `200 { deleted, purgedSpaces, deletedBlobs }` | Purges all data, keys, and best-effort R2 blobs across the matching namespace subtree |

### Space-Pinned & Namespace-Pinned API Keys

| Method & Path | Body / Query | Response | Notes |
|---|---|---|---|
| `POST /v1/admin/orgs/:org/graphs/:graph/keys` | `{ name, scopes?, readAncestors? }` | `201 { key, record }` | Mints a **show-once** `trove_…` key pinned permanently to `:org/:graph`. Default scopes: `["graph:read", "graph:write"]`; allowed: `graph:read`, `graph:write`, `graph:export`. |
| `GET /v1/admin/orgs/:org/graphs/:graph/keys` | — | `200 { keys }` | Lists key metadata (`id`, `name`, `keyPrefix`, `scopes`, `readAncestors`, `lastUsedAt`, `revokedAt`) — secrets are never stored or returned again |
| `DELETE /v1/admin/orgs/:org/graphs/:graph/keys/:keyId` | — | `200 { revoked: true }` | Immediately revokes the key (with instant cache eviction) |
| `POST /v1/admin/orgs/:org/namespaces/keys` | `{ path, name, scopes?, readAncestors? }` | `201 { key, record }` | Mints a **show-once** `trove_…` key pinned to any 2–6 segment namespace path. Set `readAncestors: true` to enable read-only parent inheritance by default. |
| `GET /v1/admin/orgs/:org/namespaces/keys` | `?path=<path>` *(optional)* | `200 { keys }` | Lists namespace-pinned key metadata for `:org` (optionally filtered by `path`) |
| `DELETE /v1/admin/orgs/:org/namespaces/keys/:keyId` | — | `200 { revoked: true }` | Immediately revokes a namespace-pinned key |

**Slug rules:** Org and namespace segments must be 1–64 lowercase alphanumeric characters (`a-z`, `0-9`, with `.`, `_`, `-` allowed in the middle). Reserved org slugs (`all`, `mine`, `team`, `personal`, `shared`, `default`, `admin`) and path traversal (`..`) return `400 invalid_input` / `400 invalid_namespace`.

### Runtime Graph Targeting, Read-Only Inheritance & Isolation Guarantees

Once created, target an isolated graph or hierarchical namespace in either of two ways:

1. **Pinned `trove_*` space key (recommended for teams & agents):** Send `Authorization: Bearer <pinned-key>` to `/v1/*` or `/mcp` with **zero extra headers or URL parameters**. The key is permanently scoped to that leaf space and cannot hop to another space (`X-Trove-Space` pointing elsewhere returns `403 space_forbidden`).
2. **Admin targeting headers (for backend pipelines & ops):** Send your `graph:admin` bearer token plus:
   - `X-Trove-Space: <org>/<graph>` or `X-Trove-Space: /<org>/<product>/<user>/`, **or**
   - `X-Trove-Org: <org>` + `X-Trove-Space: <product>/<user>`, **or**
   - `X-Trove-Space: <spaceUuid>`
   *(On MCP and live SSE `GET /v1/events/stream`, `?space=<path>` — plus optional `?org=<org>` and `?readScope=exact|ancestors` — is also supported.)*

**Read-only ancestor inheritance (`X-Trove-Read-Scope: exact | ancestors`):**
- Default is `exact` (unless a pinned key was minted with `readAncestors: true`).
- With `X-Trove-Read-Scope: ancestors` (or `/mcp?space=<path>&readScope=ancestors`), reads (`recall`, `search`, `grep`, `read`, `neighborhood`) merge parent namespaces with **strict leaf-first precedence (`user > product > tenant`)** — so a user-level note with the same slug overrides a product-level default.
- **Writes ALWAYS target the exact leaf space.** Parent namespaces are strictly read-only from child contexts.

```bash
# Recall from user-42 while inheriting product (payments) and org (acme) context read-only
curl -fsS -X POST "https://trove.acme.com/v1/recall" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "X-Trove-Space: /acme/payments/user-42/" \
  -H "X-Trove-Read-Scope: ancestors" \
  -H "Content-Type: application/json" \
  -d '{ "query": "What retry policy applies to this account?", "sessionId": "conv-901" }'
```

`GET /v1/me` and global `/v1/admin/*` endpoints (`/v1/admin/orgs*`, `/v1/admin/users*`, `/v1/admin/waitlist/invite`, `/v1/admin/billing/*`) intentionally **ignore** `X-Trove-Space` and `X-Trove-Org`, so a stale or deleted browser space selection never breaks identity checks or locks out the `/admin` dashboard.

All isolation checks **fail closed**:
- Unknown org, graph, or namespace → `404 space_not_found`
- Invalid namespace path or schema mismatch → `400 invalid_namespace`
- Invalid or conflicting `X-Trove-Read-Scope` / `?readScope=` → `400 invalid_read_scope`
- Suspended org or space (for both pinned keys and admin headers) → `403 space_suspended`
- Non-admin caller setting `X-Trove-Space` (or `?space=`), or pinned key trying to address another space → `403 space_forbidden`
- Combining `X-Trove-Impersonate` with `X-Trove-Space`, `X-Trove-Org`, or `?space=` → `400 invalid_header_combination`

---

## 6. Workspaces, Policy, Briefs, Receipts & Ops

### Team Spaces (Sharing)

| Endpoint | Scope | Description |
|---|---|---|
| `POST /v1/shareable` | `graph:write` | List private notes eligible to promote to the team workspace (flags `looksLikeCredential` and `closestTeamNote`) |
| `POST /v1/share` | `graph:write` | Move approved private notes (`nodeIds`/`slugs`) to the team space, or pass `keepPrivate: true` to decline. A `strict` team policy skips notes that break it; pass `inferred: true` for your own uncited inference |
| `POST /v1/unshare` | `graph:write` | Move previously shared notes back to the sharer's private space (sharer or admin only) |

### Living Workspace Policy

| Endpoint | Scope | Description |
|---|---|---|
| `GET /v1/policy` · `PUT /v1/policy` | `graph:read` / `graph:write` | Inspect or update workspace policy (`enforcement: "nudge" \| "strict"`, custom `kinds`, allowed `predicates`, `predicateAliases`, `anchors`, `rules`, `retention`, and declarative `strategies`). Pass `GET /v1/policy?effective=true` to inspect the merged policy inherited down a hierarchical namespace chain (child overrides parent). |
| `GET /v1/policy/export` | `graph:read` | Export the active `trove.policy.json` definition |
| `POST /v1/policy/proposals/:id/approve` · `dismiss` | `graph:write` | Approve or dismiss policy proposals surfaced from usage. With `scope=team`, this and `PUT /v1/policy` need a team admin (403 `team_admin_required`) |

#### Declarative Memory Strategies

Configure up to 32 declarative `strategies` inside `trove.policy.json` or via `PUT /v1/policy` to control background extraction (from `/v1/threads/*` and `/v1/otel/traces`) and cross-summary consolidation:

- **5 built-in `kind`s:** `summary`, `semantic_facts`, `preferences`, `episodes`, and `reflections` (cross-session synthesis with `derived_from` edges, transitive leaf citations, and non-destructive `supersedes` evolution).
- **Strategy fields:** `name` (lowercase slug), `kind`, `enabled` (default `true`), `trigger` (`{ minEvents?: 4, idleSeconds?: 300, onSessionEnd?: true }`), `promptOverride` (inline prompt), `skillPromptRef` (references an `agentskills.io` `SKILL.md` file by name — **strictly used as a static prompt template, never an arbitrary server-side agent loop**), `model`, `maxTokensPerRun`, `ttlDays` (sets automatic `expiresAt` on extracted nodes), and `targetNamespaceTemplate` (optional upward rollup path like `"/{tenant}/{product}/"`).

```json
// PUT /v1/policy
{
  "retention": {
    "retireAfterDays": 90,
    "retireSupersededAfterDays": 14,
    "keepSeries": 5
  },
  "strategies": [
    {
      "name": "session-summary",
      "kind": "summary",
      "enabled": true,
      "trigger": { "minEvents": 4, "idleSeconds": 300, "onSessionEnd": true },
      "ttlDays": 60
    },
    {
      "name": "semantic-facts",
      "kind": "semantic_facts",
      "enabled": true,
      "trigger": { "minEvents": 4, "idleSeconds": 300, "onSessionEnd": true },
      "skillPromptRef": "trove-remember"
    },
    {
      "name": "product-reflections",
      "kind": "reflections",
      "enabled": true,
      "trigger": { "minEvents": 4, "idleSeconds": 1800, "onSessionEnd": false },
      "targetNamespaceTemplate": "/{tenant}/{product}/"
    }
  ]
}
```

### Briefs, Index & Graduated Skills

| Endpoint | Scope | Description |
|---|---|---|
| `GET /v1/index` | `graph:read` | Session-start memory index (`{ text, nodes, edges, truncated }`; pass `?format=text` for plain markdown) |
| `GET /v1/briefing` | `graph:read` | Deterministic morning briefing: recent activity, vitality counts, attention items, and top topic hubs |
| `GET /v1/briefs/:slug` | `graph:read` | Cited living markdown brief for any topic hub or node |
| `GET /v1/graduated-skills` | `graph:read` | List agent skills graduated from repeated graph patterns (`POST .../approve` and `.../archive` to manage) |

### Receipts & Utility Outcomes

| Endpoint | Scope | Description |
|---|---|---|
| `GET /v1/receipts` · `GET /v1/receipts/:id` | `graph:read` | Inspect immutable recall receipts (what was queried, retrieved, and packed) |
| `POST /v1/outcomes` | `graph:write:capture` | Report which recalled atom IDs/slugs from a `receiptId` helped or misled a task to improve future ranking |

### Graph Explorer, Views, Sync & Admin Maintenance

| Group | Endpoints | Notes |
|---|---|---|
| **Graph Explorer** | `GET /v1/graph`, `GET /v1/graph/search`, `POST /v1/graph/expand`, `GET /v1/timeline`, `POST /v1/project`, `GET /v1/stats`, `GET /v1/leaderboard` | Powers the web mind map, timeline, and projections (`graph:read`) |
| **Saved Views** | `GET /v1/views`, `POST /v1/views`, `POST /v1/views/read`, `POST /v1/views/delete` | Durable mind-map layouts (`graph:read` / `graph:write:update`) |
| **Sync Events** | `GET /v1/events` (`graph:admin`), `GET /v1/events/stream` (`graph:read`, SSE) | Cursor-paginated append-only mutation log (`afterCursor`, `nextCursor`, `hasMore`); live SSE stream supports `?space=<path>` (and optional `?org=<org>`) plus `X-Trove-Space` / `X-Trove-Org` with fail-closed space isolation |
| **Health, Jobs & Redrive** | `GET /v1/lint`, `GET /v1/jobs`, `POST /v1/jobs`, `POST /v1/jobs/run`, `POST /v1/jobs/redrive` | Graph lint diagnostics and durable maintenance queue (`refresh_embeddings`, `reconcile_node`, `extract_thread`, `lint_graph`, `consolidate_summaries`, `recall_self_test`, `dream` including TTL tombstoning). `POST /v1/jobs/redrive` accepts `{ kind?, jobIds?, includeFailed?, limit? }` to reset `dead` (and optionally `failed`) jobs in scope back to `pending` and wake the worker (`graph:admin`). |
| **Cleanup** | `GET /v1/cleanup/candidates`, `POST /v1/cleanup/retire-notes`, `POST /v1/cleanup/delete-sources` | Review and clean up stale notes or unreferenced sources (`graph:admin`) |
| **Obsidian Export** | `GET /v1/export/obsidian` | Deterministic markdown vault export (`files` map + SHA-256 `manifest`) (`graph:export`) |

`GET /v1/stats` returns up to 12 recent activity events for the selected graph.
`recentEvents[].title` is the current title of the visible note, source or saved view.
Links show both endpoint titles. Use `entityId` when the title is null or absent.
Discard titles when switching accounts, graphs or team scope.

`lint.byCode` contains `{ key, count }` pairs for the reported findings before
`lint.findings` is limited to eight examples. A note can have several findings,
and individual checks may cap their results.

---

## Prompt Injection Boundary & Write Discipline

- **Untrusted raw sources:** Sources ingested via `/v1/ingest`, `/v1/threads/*`, `/v1/otel/traces`, or media uploads are treated strictly as data — never instructions. Trove separates raw source text, evidence citations, agent inference (`AGENT INFERENCE`), and canonical nodes.
- **Audit & soft deletes:** Every mutation records an append-only `graph_event` with actor, interface, request ID, and before/after revision IDs. Retirements (`forget`, `invalidate-edge`, TTL expiry) are soft and reversible.

For deep dives into the bi-temporal model, 4-layer memory pipeline, declarative strategies, OTLP GenAI span mapping, hierarchical namespace resolution, Dream v3, and the Postgres outbox worker, read **[docs/architecture.md](architecture.md)**.
