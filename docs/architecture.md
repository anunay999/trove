# Trove Technical Architecture & Internals

> **Looking to install or use Trove?** This document is the deep technical architecture and internals reference. For hands-on usage and setup, start with the [README](../README.md), [Quickstart](quickstart.md), [Agent Usage](agent-usage.md), [Agent API](agent-api.md), [MCP Guide](mcp.md), [CLI Guide](cli.md), or [Deployment Guide](deployment.md). For contributor workflows, see [Development](development.md).

Trove is an evidence-backed memory substrate where **raw long-form sources**, **addressable text units**, and **semantic graph atoms** live in separate layers inside one canonical PostgreSQL database. Markdown vaults, interactive mind maps, dashboards, and search indexes are projections over that substrate rather than the sync protocol.

```mermaid
flowchart LR
  Clients["Agents (MCP / HTTP)\nWeb UI · CLI · Obsidian"] --> Service["Trove Service\nHono API + MCP + SSE"]
  Service --> DB[("PostgreSQL + pgvector\nCanonical Graph & Evidence")]
  DB --> Layer1["Layer 1: source\n(+ optional R2/S3 blobs)"]
  DB --> Layer2["Layer 2: text_unit & text_chunk\n(FTS + HNSW embeddings)"]
  DB --> Layer3["Layer 3: node, node_revision,\nedge, annotation, recall_receipt"]
  DB -- "pg_notify(trove_job)" --> Worker["Background Job Worker\nSKIP LOCKED · 30s fallback"]
  DB -- "pg_notify(trove_event)" --> Live["Cross-Replica SSE Bus\n100-event ring buffer"]
  Worker --> Jobs["Embeddings · Reconcile Judge\nHybrid Dream · Lint · Projections"]
  Jobs --> DB
  DB --> Views["Projections\nObsidian Markdown · Canvas Views"]
```

---

## Technical Reports & Design Docs Index

Deep design studies, ADRs, benchmarks, and SQL recipes live alongside this document:

| Document | Focus |
|---|---|
| [`representation.md`](representation.md) | Three-layer graph representation, text-unit selectors, annotations, and ontological choices |
| [`storage-decision.md`](storage-decision.md) | Storage & traversal ADR: Postgres + `pgvector` + HNSW as canonical store, S3/R2 blobs, and Kuzu as a future read projection |
| [`memory-db-design.md`](memory-db-design.md) | Purpose-built memory database design synthesis: bitemporality, token-budget query operator, LLM compaction, and retrieval benchmarks |
| [`memory-doctor.md`](memory-doctor.md) | Graph linting, background health diagnostics, memory doctor design, and evaluation methodology |
| [`traversal-queries.sql`](traversal-queries.sql) | Recursive SQL CTE neighborhood traversal, evidence resolution, and projection query recipes |
| [`../db/migrations/`](../db/migrations) | Authoritative incremental schema migrations (applied and checksum-verified by [`src/migrate.ts`](../src/migrate.ts)); [`../db/schema.sql`](../db/schema.sql) is the fresh-install bootstrap snapshot |

---

## Why PostgreSQL First

Trove keeps PostgreSQL as the single transactional source of truth rather than splitting writes across a native graph database, a standalone vector store, or CRDT-synced markdown files:

- **Transactional integrity**: Creating or updating a memory atom writes the `node`, `node_revision`, `annotation`s, `edge`s, `graph_event`, and maintenance `graph_job` rows in one ACID transaction.
- **Native hybrid search**: Stored `tsvector` full-text indexes, `pg_trgm` trigram indexes, JSONB GIN indexes, and `pgvector` HNSW indexes sit beside the canonical rows they describe, allowing tenant and metadata filtering inside a single query engine.
- **Operational simplicity**: One database process handles canonical storage, recursive CTE neighborhood traversal, durable job queuing (`FOR UPDATE SKIP LOCKED`), cross-replica wakeups (`LISTEN/NOTIFY`), and row-level security defense-in-depth.

Embeddings remain an index over knowledge—never the knowledge itself. See [`storage-decision.md`](storage-decision.md) for the full tradeoff matrix and escape hatch to a materialized graph index (such as Kuzu) if analytical multi-hop traversal ever outgrows recursive SQL.

---

## 1. Three-Layer Data Model & Provenance Graph

### Core Tables

1. **Layer 1 — Immutable Raw Sources (`source`)**
   - Stores raw documents, notes, transcripts, URLs, episodic segments (`metadata->>'episodeOf'`, `metadata->>'episodeOrdinal'`), and optional multimodal media descriptors (`storage_uri`, `mime_type`, `byte_size`, `metadata.filename`).
   - Deduplicated per owner by `content_sha256` (unowned legacy rows use the zero-UUID sentinel `00000000-0000-0000-0000-000000000000`).
2. **Layer 2 — Addressable Citation & Embedding Grain (`text_unit`, `text_chunk`)**
   - **`text_unit`** is the **citation grain**: addressable sections, lines, paragraphs, quotes, or OCR blocks with `source_id`, `ordinal`, `section_path`, `char_start`, `char_end`, and stored `search_tsv`. Every quote citation, annotation, and served-unit record points to a `text_unit`.
   - **`text_chunk`** is the **embedding grain**: a contiguous `first_ordinal..last_ordinal` span of text units inside one section, capped by `CHUNK_TARGET_CHARS` (1200 chars) and prefixed with section context (`buildTextChunks` in `src/graphCore.ts`). Chunks are never cited directly—semantic hits on a chunk expand back over `(source_id, ordinal)` to the exact `text_unit` rows they cover. Storing vectors per chunk instead of per line avoids embedding bloat and preserves enough semantic context per vector.
3. **Layer 3 — Semantic Graph Atoms (`node`, `node_revision`, `edge`, `annotation`, `graph_view`)**
   - **`node`**: canonical semantic atom (`entity`, `project`, `pattern`, `domain`, `person`, `infrastructure`, `claim`, `decision`, `task`, `question`, `community`, `view`). Carries `slug`, `title`, `summary`, `current_revision_id`, caller-extensible `metadata` (`jsonb`), activation counters (`access_count`, `last_accessed_at`), and closed-loop utility counters (`helped_count`, `misled_count`).
   - **`node_revision`**: immutable snapshot of `(title, summary, content)` at each revision. Updating a node creates a new revision and removes embeddings for superseded revisions so replaced content cannot resurface in semantic search.
   - **`edge`**: typed bitemporal relationship carrying world time (`valid_from`, `valid_until`) and system/belief time (`created_at`, `expired_at`). Supersession and contradiction handling invalidate edges (`supersedes` edge or `expired_at`) rather than deleting history; `neighborhood` supports point-in-time traversal via `asOf`.
   - **`annotation`**: links a `node` to provenance (`source_id` and/or `text_unit_id`, plus quote/selector metadata).
   - **`graph_view`**: durable saved mind-map projections storing root node/query, included node/edge IDs, layout JSON, and summary.

### Receipts, Idempotency, Events & Jobs

- **`recall_receipt` & `recall_outcome`** (`db/migrations/047_recall_receipts_and_outcomes.sql`, `src/receipts.ts`): every recall can persist an immutable receipt (`query`, `as_of`, `scope`, `token_budget`, `atom_ids`, `revision_ids`, `edge_ids`, `scores`, `outcome_status`) enabling 1-click causal replay (`/graph?receipt=<id>`) and Then-vs-Now supersession inspection. Outcome reports (`helped_node_ids`, `misled_node_ids`) are validated against `recall_receipt.atom_ids` (anti-gaming) and update `node.helped_count` / `node.misled_count`, which feed the bounded Laplace utility prior in `recall`.
- **`write_idempotency`**: keyed by `(owner_id, operation, idempotency_key)` for safe retry deduplication of `remember`, `ingest`, `connect`, and `forget`.
- **`graph_event`**: append-only audit log of every mutation with actor, interface (`X-Trove-Interface`), and request (`X-Request-Id`) attribution.
- **`graph_job`**: durable background queue for embeddings, reconciliation, linting, dreaming, and projection refresh.

### Indexes & Vector Storage Layout

- **JSONB Metadata GIN Indexes**:
  - `source_metadata_gin_idx` (`CREATE INDEX source_metadata_gin_idx ON source USING gin (metadata)` in `db/schema.sql`)
  - `node_metadata_gin_idx` (`CREATE INDEX IF NOT EXISTS node_metadata_gin_idx ON node USING gin (metadata)` in `db/migrations/049_node_metadata_gin.sql`)
  Both accelerate JSONB `@>` containment queries across `search`, `recall`, and `grep`.
- **Full-Text & Trigram GIN Indexes**: stored `search_tsv` columns on `node`, `node_revision`, and `text_unit` plus `pg_trgm` indexes on titles, summaries, and contents.
- **Embeddings & Adaptive Catalog Layout (`embedding`)**:
  - Stores 1536-dimensional vectors for each node's current `node_revision` and for each `text_chunk`, indexed with HNSW (`embedding_hnsw_idx`, `embedding_node_rev_hnsw_idx`).
  - At startup, `PgGraphStore.embeddingLayout()` inspects Postgres catalog metadata to adapt transparently between `vector` and `halfvec` storage and to check whether `embedding.tenant_id` is backfilled (`tenantColumn` / `tenantReady`), so the same build serves both pre- and post-conversion databases (`scripts/convertEmbeddingStorage.ts`).

### Schema Migrations (`src/migrate.ts`)

`db/migrations/*.sql` is the schema source of truth; `db/schema.sql` is the historical bootstrap snapshot loaded first on fresh installs. On every boot, `src/migrate.ts`:

1. Acquires a Postgres advisory lock so zero-downtime parallel container boots serialize cleanly.
2. Tracks applied files and their SHA-256 checksums in `schema_migrations(filename, checksum, applied_at)`. Modifying an already-applied migration fails boot immediately.
3. Wraps each migration file in a transaction unless line 1 is `-- trove:no-transaction` (used for `CREATE INDEX CONCURRENTLY ... IF NOT EXISTS`).

### Batched Read Activation (`src/activation.ts`)

Explicit agent `read` calls strengthen the returned node by incrementing `node.access_count` and updating `node.last_accessed_at` (which feed ACT-R recency/frequency scoring in recall). To avoid row-version churn on the hottest table in the graph:

- Reads buffer increments in process and flush every `1s` (`DEFAULT_ACTIVATION_FLUSH_MS`) in a single `UPDATE node ... FROM unnest(...)` statement, collapsing repeated reads into one row version.
- The buffer drains early at `1000` distinct nodes, drops oldest-first only if the database refuses writes across multiple windows, and flushes cleanly on `close()`, `SIGTERM`, and `SIGINT`.
- Callers remain read-your-own-writes consistent because `read` folds the process's un-flushed delta onto the returned row. Internal reads and projections pass `trackAccess: false` so they never inflate activation.

### Pure-JS Document Ingestion & Text Extraction (`src/documentExtract.ts`, `src/multimodal.ts`)

Trove extracts structured Markdown text from `.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, and `.md` uploads directly in Node.js with **zero native build dependencies** and **zero external object storage required**:

| Format | Extractor (`method`) | Structural Output & Details |
|---|---|---|
| `.pdf` | `unpdf` (`pdf`) | Serverless PDF.js per-page extraction (`mergePages: false`) emitted as `## Page N` sections with `pageCount`. |
| `.docx` | `fflate` OOXML (`docx_ooxml`) | Parses WordprocessingML paragraphs, heading styles (`#`/`##`), lists, XML entities, and Markdown tables while skipping tracked deletions. |
| `.pptx` | `fflate` OOXML (`pptx_ooxml`) | Numeric slide order (`## Slide N`) plus speaker notes resolved via direct slide paths and `.rels` relationships, recording `slideCount`. |
| `.ppt` | `cfb` OLE2 (`ppt_ole2`) | Reads Compound Binary `PowerPoint Document` stream records (`TextCharsAtom` / `TextBytesAtom`), enforces `MAX_PPT_RECORD_DEPTH = 64`, skips master-slide boilerplate, and deduplicates text runs. |
| `.xlsx` | `fflate` OOXML (`xlsx_ooxml`) | Follows workbook sheet order (`## Sheet: <Name>`), handles shared/inline/formula/boolean/numeric cells and sparse columns (capped at `MAX_XLSX_COLUMNS = 200`), rendered as Markdown tables with `sheetCount`. |
| `.txt`, `.md` | UTF-8 decoder (`utf8`) | Strips UTF-8 BOM and NUL bytes and normalizes `CRLF`/`CR` line endings. |

- **Section-aware chunking alignment**: Emitting clean Markdown headings (`#`/`##`, `## Page N`, `## Slide N`, `## Sheet: <Name>`) and tables lets `splitTextUnits` and `buildTextChunks` preserve page, slide, and sheet boundaries automatically as `section_path` metadata on `text_unit` and `text_chunk`.
- **Format detection & MIME normalization**: `detectDocumentFormat` and `normalizeUploadMime` prefer explicit MIME types (with `text/plain` + `.md`/`.markdown` promoted to `text/markdown`) and fall back to filename extensions when clients send generic types (`application/octet-stream`, `application/zip`, `application/vnd.ms-office`, etc.). `sourceKindForMime` maps `.md` → `markdown_page`, `.pdf` → `pdf`, and `.docx`/`.pptx`/`.ppt`/`.xlsx`/`.txt` → `file`.
- **Bounded extraction & zip-bomb defenses**:
  - Direct multipart uploads (`POST /v1/sources/upload`) cap files at **15 MB** (within a 20 MB route framing limit) and do not require R2; the optional R2 2-step flow (`/upload-url` + `/finalize`) also runs automatic document extraction by reading uploaded bytes from `blobStore` whenever `contentText` is omitted.
  - `extractDocumentText` enforces `DEFAULT_MAX_EXTRACTED_CHARS = 500_000`, `DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 50 MB`, and `MAX_ZIP_SELECTED_ENTRIES = 2_000`. Before inflating any OOXML archive, `fflate`'s Central Directory filter skips embedded media/binary entries and rejects excessive entry counts or uncompressed byte totals with a typed `DocumentExtractionError` (`unsupported_format`, `corrupt_file`, `zip_limit_exceeded`, `extraction_failed`).
- **Extraction precedence (`extractMediaText` in `src/multimodal.ts`)**: `caller` (`contentText`) → `document` (`extractDocumentText`) → `vision` (optional LLM OCR for `image/*`) → `caption` → `metadata` summary. Extracted document metadata is persisted under `source.metadata.filename`, `source.metadata.mediaExtraction`, and `source.metadata.documentExtraction`.

---

## 2. Retrieval, Metadata Filtering & Provenance Hydration Pipeline

`performRecall` (`src/recall.ts`) and `PgGraphStore.search` (`src/pgStore.ts`) implement a multi-stage hybrid retrieval and token-budget packing pipeline:

```mermaid
flowchart TD
  Query["Recall Request\n(query, metadata, depth, tokenBudget)"] --> Dual["Concurrent Hybrid Search\nLexical Arm || Semantic HNSW Arm"]
  Dual --> RRF["Reciprocal Rank Fusion (RRF)"]
  RRF --> Expand["Graph Neighborhood Expansion\n(depth > 0 + strict metadata filter)"]
  Expand --> Score["Scoring Blend + Laplace Utility Prior\n+ Temporal Reweighting"]
  Score --> Rerank["Optional LLM Reranker\n(top 30, single batched call, fail-open)"]
  Rerank --> Pack["3-Phase Token-Budget Wire-Size Packer\n(atoms → evidence → body refill)"]
  Pack --> Hydrate["Single-Query Batched Provenance Hydration\nreadSourcesByIds → inline sources map"]
```

### Stage A: Concurrent Lexical + HNSW Semantic Search

When `mode` is `"hybrid"` and an embedding provider is active, lexical and semantic arms run concurrently (`Promise.all`), hiding lexical SQL latency behind the embedding API round trip (`SearchObserver` emits each arm as it lands):

- **Lexical Arm (`lexicalNodeSearchSql`, `lexicalUnitSearchSql`)**:
  - Normalizes question-shaped queries to content terms (`normalizeRetrievalQuery`) while retaining the raw query for exact slug/title matching.
  - Runs strict AND `websearch_to_tsquery('english', ...)` first; if zero rows match and `lexeme_count > 1`, retries once with a `|` OR fallback.
  - Uses a two-branch `hits` CTE (`node` UNION `node_revision`) so Postgres can plan a `BitmapOr` over each table's GIN/trigram indexes instead of hashing all revisions.
  - Guards against giant catalog/log pages (`GIANT_CONTENT_CHARS`) unless matched directly by title or slug.
- **Semantic HNSW Arm (`semanticNodeSearchSql`, `semanticUnitSearchSql`)**:
  - Dual-embeds both raw and normalized query forms in one batched embedding call and issues one indexable `ORDER BY e.embedding <=> $n LIMIT K` probe per vector (merged by `min(distance)`). It intentionally avoids `LEAST(...)` in `ORDER BY`, which would defeat `embedding_hnsw_idx` and degrade to a sequential scan.
  - Executes both probes inside one transaction with:
    ```sql
    SET LOCAL enable_hashjoin = off;
    SET LOCAL enable_mergejoin = off;
    SET LOCAL hnsw.iterative_scan = relaxed_order;
    SET LOCAL hnsw.max_scan_tuples = 40000;
    ```
    Disabling hash/merge joins ensures primary-key lookups inside the probe stream through a nested loop so `LIMIT` stops the HNSW scan as soon as `K` matching rows pass; `hnsw.iterative_scan` prevents small tenants or selective filters from being starved by the default `ef_search = 40` candidate cutoff.
  - Semantic text-unit probes search `text_chunk` vectors and expand hits via `tu.ordinal BETWEEN tc.first_ordinal AND tc.last_ordinal`, keeping citation grain on `text_unit` while enforcing `maxDistance` outside the probe so unrelated queries do not exhaust `max_scan_tuples`.

### Stage B: JSONB `@>` Metadata Filtering

Caller-supplied `metadata` filters use PostgreSQL JSONB containment (`@>`) semantics (mirrored identically in TypeScript by `matchesMetadataFilter` in `src/graphCore.ts` for the in-memory store and post-expansion checks):

- **Pre-filtered inside the HNSW probe**: When a metadata filter is present, `semanticNodeSearchSql` joins `node_revision` and `node` **inside** the limited HNSW probe branch and applies `nodeMetadataFilterSql` before `LIMIT`. Likewise, `semanticUnitSearchSql` joins `source` and applies `s.metadata @> filter` inside the chunk probe. With `hnsw.iterative_scan` active, the HNSW walk continues until `K` metadata-matching rows are found instead of filtering after `LIMIT` and starving the result set.
- **Dual Node Matching (`nodeMetadataFilterSql`)**: A node matches `filter` if **either**:
  1. `n.metadata @> filter::jsonb`, **or**
  2. At least one owner-scoped `annotation` on `n` (via direct `a.source_id` or `a.text_unit_id -> text_unit.source_id`) points to a visible `source` where `s.metadata @> filter::jsonb`.
- **Text-unit / grep filtering**: `lexicalUnitSearchSql`, `semanticUnitSearchSql`, and `grepUnitSql` join `source` with owner scoping and require `s.metadata @> filter::jsonb`.

### Stage C: RRF Fusion & Strict `depth > 0` Neighborhood Filtering

- Lexical and semantic rankings fuse via **Reciprocal Rank Fusion** (`reciprocalRankFusion`) across both nodes and text units.
- When `depth > 0`, top seed nodes expand through active graph edges. If a metadata filter is active, **every newly expanded neighbor is strictly filtered**:
  1. Neighbors matching `matchesMetadataFilter(node.metadata, filter)` pass immediately.
  2. Remaining neighbors undergo a single batched `getEvidenceForNodes` + `readSourcesByIds` check and survive only if at least one cited visible source matches `filter`.
  3. Any edge in `edgePool` whose endpoints did not survive filtering is pruned so filtered-out nodes never leak through graph edges.

### Stage D: Scoring Blend, Temporal Reweighting & Optional LLM Reranking

1. **Deterministic Blend (`BLEND` in `src/recall.ts`)**:
   - `coverage` (`0.50`): BM25 IDF-weighted share of query content terms present in title, summary, and the opening `4,000` chars of body (`termCoverage`).
   - `alignment` (`0.20`): lexical/semantic alignment score.
   - `matchRank` (`0.10`): fused RRF rank position.
   - `directHit` (`0.10`): hop-0 bonus over expanded neighbors.
   - `activation` (`0.05`): ACT-R recency (exponential 168h decay, `0.6`) + log frequency (`0.4`).
   - `degree` (`0.05`): structural graph connectivity.
   - Combined with the bounded **Laplace utility prior** derived from `node.helped_count` and `node.misled_count` (`computeLaplaceUtilityPrior` in `src/receipts.ts`).
   - **Weak-match detection**: flags `weakMatch: true` when top direct-hit coverage falls below `WEAK_COVERAGE` (`0.25`), vetoed if a semantic hit lands within `STRONG_SEMANTIC_DISTANCE` (`0.45`).
2. **Temporal Reweighting (`rescoreForTemporalScope`)**:
   - Parses relative/absolute temporal expressions out of the query (`src/temporalScope.ts`) and adds `TEMPORAL_SCOPE_WEIGHT * (affinity ?? 0.5)` (`0.25`) based on incident edge `valid_from`/`valid_until` intervals and node `updatedAt`.
   - **Reweights rather than filters**: because world time lives on edges and natural-language temporal parsing is heuristic, boosting preserves recall safety while surfacing facts from the requested time window.
3. **Optional LLM Reranking (`src/rerank.ts`)**:
   - Automatically enabled whenever an LLM provider is configured (`TROVE_RECALL_RERANK=0` disables for deterministic ordering).
   - Scores up to `RERANK_MAX_CANDIDATES` (`30`) candidates in **one batched JSON call**, truncating each candidate to `240` summary chars and `400` body chars (`RERANK_CANDIDATE_CHARS`) to bound prompt size, followed by MMR diversity ordering (`mmrOrder`).
   - **Strictly fail-open**: timeouts, malformed JSON, or provider errors return `null` and fall back cleanly to the deterministic ranking.

### Stage E: Wire-Size Token-Budget Packing & Batched Provenance Hydration

- **Measured Wire-Size Packing (`src/recall.ts`)**:
  - Rather than estimating only prose tokens, the packer measures the exact serialized JSON envelope (`jsonChars(build()) + ENVELOPE_SLACK_CHARS`) and enforces `tokenBudget` (`~4 chars/token`) across atoms, rendered markdown context, closed edges (`marginalEdgeChars`), evidence units, citations, and inline `sources` summaries (`sourceCost`).
  - **Phase 1 (Atoms)**: packs candidates in rank order via `fitWithin` (iteratively trimming body overflow down to header-only). Enforces an **annotation-first supersession fidelity floor** (`enforceFidelityFloor`, iterated to fixed point over chains `A → B → C`) so a superseded atom never receives higher body fidelity than its in-pack successor.
  - **Phase 2 (Evidence)**: fetches query-ranked evidence for packed hop-0 nodes in one batch (`<= 5` units/node), then fills remaining room with cited units and leftover search-hit units (re-checking `activeMetadataFilter` and charging marginal `sources` map bytes only the first time a `sourceId` enters the pack).
  - **Phase 3 (Body Refill)**: distributes leftover room back to truncated atom bodies in rank order.
- **Single-Query Batched Provenance Hydration (`readSourcesByIds`)**:
  - `store.search`, `performRecall`, and `store.read` collect unique valid UUID `sourceId`s across all returned units/citations and hydrate them via **one** batched SQL query (`PgGraphStore.readSourcesByIds`):
    ```sql
    SELECT id, kind, title, uri, mime_type, byte_size, storage_uri, metadata
    FROM source
    WHERE id = ANY($1::uuid[]) AND ($2 OR owner_id = ANY($3::uuid[]))
    ```
  - Returns an inline `sources: Record<string, SourceSummary>` map alongside results (and annotates rendered evidence blocks with source title/filename/URI), eliminating N+1 provenance fetches while preserving strict owner isolation.

---

## 3. Write Reconciliation, Hybrid Dreaming & Background Outbox

### Transactional Write Path & Secret Refusal

```mermaid
sequenceDiagram
  participant Caller as Agent / Client
  participant API as Trove API
  participant DB as Postgres
  participant Worker as Job Worker

  Caller->>API: remember(title, summary, content, evidence, links, metadata)
  API->>API: auth, scope, secret scan (spaces.ts), quote/link resolution
  API->>DB: BEGIN: node, node_revision, annotations, edges, graph_event, graph_job
  API->>DB: SELECT pg_notify('trove_job', kind) & pg_notify('trove_event', envelope)
  DB-->>API: COMMIT
  API-->>Caller: committed revision + evidenceRejected / linkRejected warnings
  DB-->>Worker: LISTEN wakeup on trove_job
  Worker->>DB: claim pending graph_job (FOR UPDATE SKIP LOCKED)
  Worker->>DB: embed chunks/revisions · reconcile_node · dream · lint
```

- **Pre-write guardrails**: `contextForSpace` (`src/spaces.ts`) runs deterministic pattern detection (`findSecrets`) before any write—refusing private keys, API tokens, JWTs, bearer strings, and password-bearing non-local connection URLs in **both** `mine` and `team` spaces.
- **Fail-closed citation & link resolution**: `remember` resolves quote citations and raw IDs within the caller's scope before opening the write transaction; unresolvable references are returned as `evidenceRejected` / `linkRejected` warnings rather than leaving half-written nodes.
- **Atomic commit**: node, revision, annotations, edges, audit event, and deduped maintenance jobs commit in one transaction.

### Write-Time Reconcile Judge (`src/reconcile.ts`)

Every `capture` and content-changing `update` enqueues a deduped `reconcile_node` job (`reconcile:<nodeId>`) to close the loop on supersession and contradiction detection:

- **Without an LLM provider (or with `TROVE_RECONCILE_JUDGE=0`)**: a conservative heuristic flags near-identical titles as duplicate candidates and never mutates the graph.
- **With an LLM provider configured**: automatically active and bounded by three cost controls:
  1. **Calibrated Distance Gate (`SKIP_DISTANCE = 0.45`)**: semantic candidates farther than `0.45` cosine distance (calibrated on a labelled corpus via `scripts/calibrateReconcileBands.ts`) are skipped without calling the model (`via: "distance_gate"`).
  2. **Single Batched Call**: up to `MAX_CANDIDATES = 5` surviving candidates are judged together in **one** JSON call (`0` or `1` LLM calls per write, `30s` timeout), letting the model compare competing versions in context.
  3. **Per-Owner Hourly Budget**: capped at `DEFAULT_RECONCILE_JUDGE_BUDGET = 100` calls/owner/hour in process (`via: "budget"` on overflow; the job still succeeds without retry storms).
- **Verdict Thresholds & Actions**:
  - `supersedes` (confidence `>= 0.8`) → writes a non-destructive `supersedes` edge from newer node to older node (deduped by `link()`, idempotent on replay).
  - `contradicts` (`>= 0.7`) and `duplicate` (`>= 0.9`) → recorded as review flags in the job result without destructive auto-invalidation.

### 2-Stage Hybrid Dreaming (`src/dream.ts`, `src/dreamModel.ts`)

Dreaming is an opt-in (`TROVE_DREAM=1`) offline consolidation pass per owner (throttled to at most once every 6 hours, supported in both single-tenant and multi-tenant deployments):

- **Stage 1 — Zero-LLM Sieve (always runs at \$0)**:
  1. Resolves supersessions overturned by later revisions (edge writes only).
  2. Verifies up to `DREAM_DEFAULT_BUDGET = 200` notes against newer source spans, surfacing numeric changes and semantic conflict candidates.
  3. Reports uncited sources.
  4. Discovers orphan-to-hub attachment candidates, off-vocabulary predicate / unmapped kind clusters (`policyProposals`, `>= 3` occurrences), and high-utility procedural pattern clusters (`skillCandidates`).
  5. Rebuilds deterministic entity overview pages for hubs with `3..40` current notes (`DREAM_PAGE_MARKER`).
  6. Supports opt-in tombstone-only retirement of superseded/unused noise (never hard-deletes).
- **Stage 2 — Optional Budgeted LLM Consolidation (`createLlmDreamModelFromEnv`)**:
  - Automatically wired in `PgGraphStore` when `resolveLlmProvider()` finds a configured provider (using `defaultUtilityModel(provider)` and `25s` timeout).
  - Each `performDream()` run wraps the stateless model via `adaptDreamModel(..., { maxCallsPerRun })` with a fresh per-run call budget (`DREAM_DEFAULT_LLM_BUDGET = 15`, model class default `DREAM_MODEL_DEFAULT_MAX_CALLS = 18`) and fail-open JSON parsing across four structured tasks:
    1. `classifyConflict`: adjudicates top conflict candidates (`superseded` | `contradiction` | `compatible`) via non-destructive review annotations.
    2. `synthesizePattern`: distills cross-note operational patterns for dense hubs (`>= 4` current claims).
    3. `writeEntityNarrative`: generates concise ELI5 entity narrative pages (falling back seamlessly to deterministic `renderEntityPage` when unavailable or budget-exhausted).
    4. `draftSkill`: compiles top `skillCandidates` into `graduatedSkillStore` as `candidate` drafts awaiting 1-click human approval.

### `LISTEN/NOTIFY` Outbox & `FOR UPDATE SKIP LOCKED` Job Worker

- **Transactional Outbox (`src/pg/helpers.ts`, `src/pgNotify.ts`)**:
  - `safePgNotify` runs `SELECT pg_notify($1, $2)` inside the committing transaction after validating channel identifiers and enforcing a `< 7 KB` payload cap so notifications can never abort a graph write.
  - **`trove_job` channel**: notified on `graph_job` insert/commit to wake idle workers immediately.
  - **`trove_event` channel**: bridges mutation envelopes across peer replicas into `src/liveEvents.ts` (self-deduped via `LIVE_EVENTS_INSTANCE_ID`, feeding an owner-scoped 100-event ring buffer with SSE `Last-Event-ID` replay).
  - `createPgNotifier` maintains one dedicated `pg.Client` outside the connection pool (because `LISTEN` state is session-scoped), reconnects with exponential backoff (`1s..30s`), re-registers all subscribed channels after reconnect, and degrades to a safe no-op in memory mode.
- **Job Worker (`src/jobWorker.ts`, `src/jobs.ts`)**:
  - Subscribes to `trove_job` for near-instant wakeups while keeping a `30s` fallback safety poll (`maxJobsPerTick = 20`).
  - Claims pending jobs with `FOR UPDATE SKIP LOCKED`, guaranteeing multiple API replicas never double-execute the same job.
  - Deduplicates maintenance queues (`maintenance:<kind>`, `reconcile:<nodeId>`), tracks retry attempts and `dead` transitions, and self-chains follow-up batches for `refresh_embeddings` (embeds up to `256` missing rows per run in provider batches of `128`, chunks up to `50` un-chunked sources, and retires legacy per-line vectors).
  - Can be disabled on web-only instances via `--no-autorun-jobs`; manual draining remains available via `npm run jobs:run`, `POST /v1/jobs/run`, or the `run_job` MCP tool.

---

## 4. Runtime Config, Auth, Multi-Tenancy & Env Surface

### Zero-Rebuild Runtime Config (`GET /v1/config`)

`GET /v1/config` (`src/server.ts`, consumed by `web/src/lib/runtimeConfig.ts`) is an unauthenticated, `Cache-Control: no-store` endpoint that delivers frontend configuration purely from runtime server environment variables:

```json
{
  "clerkPublishableKey": "pk_live_... | null",
  "billingEnabled": false,
  "posthogToken": "phc_... | null",
  "allowOrgCreation": true,
  "selfHosted": true
}
```

This decouples the compiled Vite bundle (`web/dist`) from deployment secrets so a single prebuilt Docker image can toggle Clerk auth, PostHog analytics (first-party proxied through `/pulse/*`), and hosted billing without rebuilding.

### Authentication Modes & Strict Production Boot (`src/auth.ts`)

`resolveAuthMode` determines the active auth mode:

| Mode | Trigger | Behavior |
|---|---|---|
| `"token"` | Valid `TROVE_SERVICE_TOKENS` entries | Static bearer tokens (`token\|actor_id\|scope,scope`), constant-time matched, plus DB-backed space-pinned `trove_*` keys (`OrgStore.resolvePinnedKey`). Un-targeted service tokens scope to the owner resolved via `TROVE_SERVICE_OWNER_EMAIL` → oldest admin. |
| `"clerk"` | `CLERK_SECRET_KEY` / `CLERK_PUBLISHABLE_KEY` (or Clerk resolvers) | Multi-tenant Clerk JWTs, Clerk `oat_*` OAuth access tokens (MCP browser connectors), space-pinned `trove_*` keys, and DB-backed `trove_*` per-user API keys |
| `"disabled"` | Neither configured | Single local operator (`local-dev`, `superuser: true`, all scopes) |

- **Strict production guard (`assertStrictProductionConfig`)**: Under `NODE_ENV=production`, Trove **refuses to boot** in `"disabled"` mode unless the operator explicitly sets `TROVE_ALLOW_UNAUTHENTICATED=1` (safe only when bound to `127.0.0.1`).
- **Cheapest-first Bearer resolution**: (1) env service tokens → (2) `oat_*` Clerk OAuth tokens → (3) `trove_*` space-pinned keys (`OrgStore.resolvePinnedKey`, works in both `"token"` and `"clerk"` modes with zero Clerk dependency) → (4) `trove_*` per-user DB API keys (`UserStore.resolveApiKey`, explicitly guarded by `user_id IS NOT NULL AND space_id IS NULL`) → (5) Clerk session JWTs.
- **Scopes, Admin Gate & Impersonation**: enforces `graph:admin`, `graph:read`, `graph:write`, `graph:write:capture`, `graph:write:update`, `graph:write:link`, `graph:write:ingest`, and `graph:export`. `requireAdminCaller` permits `graph:admin` service tokens, active Clerk admins, or local `disabled` superusers (never returning `clerk_required` on `/v1/admin/orgs/*`). Admins can inspect/act as another Clerk account via `X-Trove-Impersonate`.

### Owner & Space Isolation (`ownerScope`, `src/graphCore.ts`, `src/spaces.ts`)

- **`ownerScope(context)`** returns `{ scoped, ownerId, readOwnerIds }`:
  - `scoped: true` for every authenticated credential (a scoped-but-null owner matches nothing, failing closed).
  - **Writes, listings, lint, export, and jobs** scope strictly to `ownerId`.
  - **Agent read paths** (`search`, `recall`, `read`, `grep`, `neighborhood`, `evidence`, `readSourcesByIds`) scope to `readOwnerIds = [ownerId, ...sharedOwnerIds]`, combining the caller's private space (`mine`) with their active team's shared space (`team`).
  - `scoped: false` is reachable only by local unauthenticated superuser mode or trusted internal maintenance paths.
- **Explicit space selection (`contextForSpace`)**: whenever a caller has an active team (`sharedOwnerIds`), writes must explicitly pass `space: "mine"` or `space: "team"` (omitting `space` throws `space_required`). Team writes switch `ownerId` to the shared team space ID.
- **Row-Level Security (RLS)**: `db/migrations/040_enable_rls.sql` and `047_recall_receipts_and_outcomes.sql` enable Postgres RLS and revoke privileges from `anon`/`authenticated` roles as defense-in-depth on managed Postgres hosts.

### Admin-Managed Orgs, Isolated Graph Spaces & Transactional Purge (`050`, `src/orgStore.ts`, `src/routes/adminOrgs.ts`)

Headless multi-org provisioning extends the existing tenancy tables additively so Clerk personal/team workspaces and admin-managed `org → isolated graph` hierarchies coexist cleanly in the same database:

- **Additive Migration (`db/migrations/050_admin_orgs_and_graph_spaces.sql`)**: Idempotent and boot-safe (`lock_timeout = '5s'`), creating **zero new tables** (reusing RLS-protected `tenant`, `space`, and `user_api_key`):
  - `tenant`: adds `slug`, `metadata jsonb`, `status` (`'active' | 'suspended'`, `tenant_status_check`), and partial unique index `tenant_slug_key (slug) WHERE slug IS NOT NULL`.
  - `space`: dynamically widens the `kind` check via `pg_constraint`/`pg_attribute` to `('private', 'shared', 'graph')`; adds `slug`, `name`, `metadata`, `status` (`space_status_check`), unique partial index `space_tenant_slug_key (tenant_id, slug) WHERE slug IS NOT NULL`, and `space_tenant_kind_idx (tenant_id, kind)`.
  - `user_api_key`: drops `NOT NULL` on `user_id`, adds `tenant_id` and `space_id` FKs (`ON DELETE CASCADE`), `user_api_key_owner_check (user_id IS NOT NULL OR space_id IS NOT NULL)`, and partial indexes `user_api_key_space_idx` and `user_api_key_tenant_idx`.
- **`OrgStore` (`PgOrgStore` & `InMemoryOrgStore` in `src/orgStore.ts`)**:
  - Enforces `SLUG_PATTERN` (`^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$`) and rejects `RESERVED_SLUGS` (`all`, `mine`, `team`, `personal`, `shared`, `default`, `admin`).
  - Mints show-once `trove_<24b base64url>` space-pinned keys stored as SHA-256 hashes only (`secret = null`, `user_id = null`, `SPACE_KEY_ALLOWED_SCOPES = ["graph:read", "graph:write", "graph:export"]`, default `["graph:read", "graph:write"]`).
  - Maintains an in-process resolution cache with immediate eviction on key revocation, org/graph status update, or deletion, and maps errors deterministically (`OrgValidationError` → 400, `SpaceSuspendedError` → 403, `OrgNotFoundError` → 404, `OrgConflictError` → 409).
- **Fail-Closed Runtime Space Targeting (`applySpaceTargeting` in `src/server.ts`)**:
  - **Pinned keys**: resolve to `{ ownerId: spaceId, sharedOwnerIds: [], tenantId, pinnedSpaceId: spaceId, spaceSlug: "<org>/<graph>", superuser: false }`. If `status !== "active"` or `orgStatus !== "active"`, auth fails with `403 space_suspended`. Any attempt to override the space via `X-Trove-Space` or `/mcp?space=` to a different graph returns `403 space_forbidden`.
  - **Admin targeting**: `X-Trove-Space` (`<org>/<graph>`, `<graph>` + `X-Trove-Org`, or `<spaceUuid>`) and `/mcp?space=` require admin privileges (`403 space_forbidden` for non-admins), reject combining with `X-Trove-Impersonate` (`400 invalid_header_combination`), fail closed on missing (`404 space_not_found`) or suspended (`403 space_suspended`) spaces, and re-bind `AuthContext` with `ownerId: resolved.spaceId`, `sharedOwnerIds: []`, `superuser: false` so `ownerScope()` strictly isolates every query and write.
  - **In-memory parity (`src/store.ts`)**: `InMemoryGraphStore` maintains per-owner tracking maps (`nodeOwnerIds`, `edgeOwnerIds`, `annotationOwnerIds`, `viewOwnerIds`, `eventOwnerIds`) and per-owner slug indexes (`slugIndex`, `viewSlugIndex`), stamping demo `seed()` rows with an internal `SEED_OWNER` so scoped spaces start empty and stay completely isolated.
- **Transactional `purgeSpace(spaceId)` (`PgGraphStore.purgeSpace` in `src/pgStore.ts`, `InMemoryGraphStore.purgeSpace` in `src/store.ts`)**:
  - Used by both `POST .../wipe` (clears data while preserving the graph and its pinned keys) and `DELETE` on graphs/orgs (clears data, revokes keys via `ON DELETE CASCADE`, and removes the space/tenant).
  - Flushes buffered read activations first, then inside **one ACID transaction** collects distinct `source.storage_uri` values, breaks circular/self-referencing FKs (`node.current_revision_id`, `graph_view.root_node_id`, `edge.invalidated_by`, `edge.source_id`, `node_revision.source_id`, `text_unit.parent_text_unit_id`), and deletes in strict FK order across `annotation`, `edge`, `reconcile_flag`, `topic_brief_cache`, `graph_view`, `node_revision`, `text_chunk`, `text_unit`, `node`, `source`, `graph_event`, `graph_job`, `embedding` (`tenant_id`), `mcp_task`, `billing_monthly_usage`, `space_policy`, `recall_outcome`, `recall_receipt`, `write_idempotency`, and `graduated_skill` — leaving zero orphaned unscoped `NULL` rows.
  - Returns `{ storageUris }` so the route handler can perform best-effort R2 blob cleanup after commit.

### Reserved Node Metadata Keys (`src/graphCore.ts`)

Nodes support arbitrary caller-supplied JSONB `metadata` on `remember`/`capture`/`update`. Internal sharing/privacy state uses three reserved keys:

```ts
export const RESERVED_NODE_METADATA_KEYS = ["keptPrivateAt", "sharedFrom", "sharedAt"] as const;
```

`mergeCallerNodeMetadata` merges incoming keys onto existing node metadata while stripping reserved keys and prototype-pollution keys (`__proto__`, `constructor`, `prototype`), ensuring callers can never spoof team-sharing provenance or privacy markers.

### Billing & Rate-Limit Gating (`src/billing.ts`, `src/rateLimit.ts`, `src/server.ts`)

- **Billing off by default**: Dodo Payments billing activates **only** when all three of `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, and `TROVE_PRO_PRODUCT_ID` are set (`billingStore !== null`).
- **Self-hosted defaults when billing is off**:
  - All plan quotas (notes, import bytes, monthly recalls, monthly chats, media storage/ingests) are unlimited.
  - Clerk sign-ups stay open unless `TROVE_WAITLIST=1` is set.
  - `allowOrgCreation: true` is returned by `/v1/config`.
  - Per-user SaaS rate limiting is bypassed (`enforceRateLimit` only throttles signed-in non-admin users when `billingStore` is active; IP-scoped `webhook` and `waitlist` buckets remain protected by the in-memory two-window sliding-window limiter in `src/rateLimit.ts`).

### Environment Surface Contract (`tests/env-surface.test.ts`)

Trove enforces its environment variable surface in CI via `tests/env-surface.test.ts`:

- **38 documented deployment variables max** (`MAX_DOCUMENTED = 38` in `.env.example`): limited strictly to secrets, endpoints, identity, topology, and feature switches. Timeouts, intervals, retention windows, budgets, and calibrated thresholds live as named constants next to the code they govern.
- **1 declared test seam** (`TROVE_POLICY_FILE`): opt-in file path override read by `src/` for GitOps/test workspace policy seeding, intentionally omitted from `.env.example`.
- **Bidirectional drift checks**: scanning every `process.env.*` and `env.*` read in `src/` ensures no variable is undocumented and no `.env.example` entry goes unread (apart from ambient `NODE_ENV`/`PORT` and vendor-read `LANGFUSE_BASE_URL`).
- **Standardized flag semantics (`src/flags.ts`)**: `featureEnabled(val)` treats unset/empty as `true` and disables only on explicit `0`/`false`/`no`/`off`; `optedIn(val)` stays `false` unless explicitly `1`/`true`/`yes`/`on`.

---

## 5. LLM & Embedding Provider Resolution

### Unified LLM Provider Resolution (`src/llmProvider.ts`)

All LLM consumers—graph chat, recall reranking, write reconciliation, vision OCR, and dreaming—share one resolver (`resolveLlmProvider()`):

1. **Explicit override**: `TROVE_LLM_PROVIDER` (`baseten` | `openrouter` | `openai`) selects the provider outright; a missing key or unknown value disables LLM calls cleanly.
2. **Automatic precedence (when `TROVE_LLM_PROVIDER` is unset)**:
   1. **`baseten`** (`BASETEN_API_KEY` → `https://inference.baseten.co/v1`)
   2. **`openrouter`** (`OPENROUTER_API_KEY` → `https://openrouter.ai/api/v1`) — **except** when both `OPENAI_API_KEY` and an explicit `OPENAI_BASE_URL` are set, so a deliberate custom OpenAI-compatible gateway is never silently overridden
   3. **`openai`** (`OPENAI_API_KEY` → `OPENAI_BASE_URL` or `https://api.openai.com/v1`)
3. **Transport reliability (`llmFetch`)**: retries transient network failures and HTTP `408`/`429`/`502`/`503`/`504` responses at `[250ms, 750ms]` delays within the caller's `AbortSignal.timeout` deadline, extracting provider error details cleanly.

### Custom OpenAI-Compatible Gateway Utility-Model Fallback

JSON utility calls (reranking, reconcile judge, vision OCR, dreaming) resolve their model via `defaultUtilityModel(provider)`:

| Resolved Provider | Default Utility Model |
|---|---|
| Baseten | `deepseek-ai/DeepSeek-V4.1-Flash` |
| OpenRouter | `openai/gpt-4o-mini` |
| Direct OpenAI (`https://api.openai.com/v1`) | `gpt-4o-mini` |
| Custom OpenAI-compatible gateway (`OPENAI_BASE_URL` ≠ OpenAI default) | `TROVE_CHAT_MODEL` when set (otherwise `gpt-4o-mini`) |

Falling back to `TROVE_CHAT_MODEL` on custom gateways (Ollama, vLLM, DeepSeek, LiteLLM) prevents background utility calls from 404ing on `"gpt-4o-mini"`.

### Dedicated Embedding Isolation & 1536-Dim Vector Contract (`src/embeddings.ts`)

Embeddings are intentionally **not** wired through `resolveLlmProvider()`: persisted vectors in the `embedding` table belong to one fixed model and dimensionality, so silently swapping providers would corrupt cosine similarity across the column.

- **Fixed vector contract**: `DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small"`, `EMBEDDING_DIMENSIONS = 1536` (enforced on provider construction and on every API response).
- **Dedicated key & base URL isolation**:
  - `TROVE_EMBEDDING_API_KEY` takes precedence over `OPENAI_API_KEY`.
  - When `TROVE_EMBEDDING_API_KEY` is set, `TROVE_EMBEDDING_BASE_URL` defaults to `https://api.openai.com/v1` rather than inheriting `OPENAI_BASE_URL`. This allows pairing a custom LLM gateway (e.g., DeepSeek or local Ollama via `OPENAI_BASE_URL`) with OpenAI embeddings, or running embeddings-only mode with zero LLM calls.
- **Provider switches & resilience**:
  - `TROVE_EMBEDDING_PROVIDER=none` disables embeddings even when an OpenAI key is present (lexical search remains fully operational).
  - `TROVE_EMBEDDING_PROVIDER=fake` uses deterministic SHA-256 token vectors (`FakeEmbeddingProvider`) for offline testing.
  - `OpenAiEmbeddingProvider` includes a bounded 1,000-entry query LRU cache (for small query-side batches `<= 4`), a `60s` per-request timeout so stalled sockets cannot freeze job leases, and `[250ms, 750ms]` retries on `408`/`429`/`5xx` and transient network errors.

---

## 6. Projections & External Surfaces

Because Postgres holds the canonical evidence and graph state, user-facing formats remain deterministic, rebuildable projections:

- **Obsidian Markdown & Canvas Export (`src/obsidianExport.ts`)**: generates stable-ordered `Trove Index.md`, `Trove Log.md`, `Trove Views.md`, `Trove.canvas`, `views/*.canvas`, `nodes/*.md` (frontmatter carrying `trove_id`, `revision_id`, `updated_at`, and edges rendered as wikilinks), and `.trove/manifest.json` so stale-file cleanup only touches files previously written by Trove.
- **Episodic Document Reconstruction (`POST /v1/document`)**: append-heavy logs and vault imports split into per-entry `source` rows deduplicated by content hash; `readDocument` reassembles the full chronological document on demand.
- **Live Event Streaming (`src/liveEvents.ts`)**: owner-scoped SSE stream bridged across replicas via `pg_notify('trove_event', ...)`, with monotonic IDs and a 100-event ring buffer for `Last-Event-ID` reconnection replay.
