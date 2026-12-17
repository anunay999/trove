# Trove Technical Architecture & Internals

> **Looking to install or use Trove?** This document is the deep technical architecture and internals reference. For hands-on usage and setup, start with the [README](../README.md), [Quickstart](quickstart.md), [Agent Usage](agent-usage.md), [Agent API](agent-api.md), [MCP Guide](mcp.md), [CLI Guide](cli.md), or [Deployment Guide](deployment.md). For contributor workflows, see [Development](development.md).

Trove is a bi-temporal, evidence-backed memory substrate where **live session/trace events**, **raw long-form sources**, **addressable text units**, **atomic semantic graph nodes**, and **cross-session reflections** live in separate layers inside one canonical PostgreSQL database. Markdown vaults, interactive mind maps, dashboards, and search indexes are projections over that substrate rather than the sync protocol.

```mermaid
flowchart LR
  Clients["Agents (MCP / HTTP)\nOTel GenAI · Web UI · CLI"] --> Service["Trove Service\nHono API + MCP + OTLP + SSE"]
  Service --> DB[("PostgreSQL + pgvector\nCanonical Graph & Evidence")]
  DB --> Layer0["Layer 0: thread_event\n& strategy_watermark"]
  Layer0 -- "extract_thread" --> Layer1["Layer 1: source (occurred_at)\n(+ optional R2/S3 blobs)"]
  Layer1 --> Layer2["Layer 2: text_unit & text_chunk\n+ atomic node, node_revision, edge"]
  Layer2 -- "consolidate_summaries\n(derived_from)" --> Layer3["Layer 3: Cross-Summary\nReflections (Dream v3)"]
  DB -- "pg_notify(trove_job)" --> Worker["Background Job Worker\nSKIP LOCKED · 30s fallback"]
  DB -- "pg_notify(trove_event)" --> Live["Cross-Replica SSE Bus\n100-event ring buffer"]
  Worker --> Jobs["Embeddings · Reconcile · Extract\nConsolidate · Dream v3 · Lint"]
  Jobs --> DB
  DB --> Views["Projections\nObsidian Markdown · Canvas Views"]
```

---

## Technical Reports & Design Docs Index

Deep design studies, ADRs, benchmarks, and SQL recipes live alongside this document:

| Document | Focus |
|---|---|
| [`representation.md`](representation.md) | Layered graph representation, text-unit selectors, annotations, and ontological choices |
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

## 1. Multi-Layer Memory Pipeline & Bi-Temporal Data Model

### Core Memory Layers

1. **Layer 0 — Append-Only Working-Memory & Trace Buffer (`thread_event`, `strategy_watermark`, migration `051`)**
   - **`thread_event`** (`src/threadStore.ts`, RLS-enabled): append-only log of live conversation and tool events (`owner_id`, `session_id`, monotonic identity `seq`, `actor_id`, `role` in `user | assistant | system | tool`, `content`, `tool_name`, `occurred_at`, `recorded_at`, `metadata`, `extracted_at`) populated via `POST /v1/threads/:sessionId/events` or `POST /v1/otel/traces`.
   - Indexed by `thread_event_owner_session_seq_idx (owner_id, session_id, seq)` and partial `thread_event_unextracted_idx (owner_id, session_id, seq) WHERE extracted_at IS NULL`.
   - **`strategy_watermark`**: composite primary key `(owner_id, strategy_name, session_id)` tracking `last_seq`, `last_digest`, and `last_run_at` so each declarative extraction or consolidation strategy advances independently without reprocessing already-distilled turns.
2. **Layer 1 — Immutable Raw Sources (`source`)**
   - Stores raw documents, notes, flushed session transcripts, URLs, episodic segments (`metadata->>'episodeOf'`, `metadata->>'episodeOrdinal'`), and optional multimodal media descriptors (`storage_uri`, `mime_type`, `byte_size`, `metadata.filename`).
   - Carries **`occurred_at timestamptz`** (indexed by `source_owner_occurred_idx ON source (owner_id, COALESCE(occurred_at, created_at) DESC)`), decoupling when a trace or document actually happened in world time from when it was ingested (`created_at`).
   - Deduplicated per owner by `content_sha256` (unowned legacy rows use the zero-UUID sentinel `00000000-0000-0000-0000-000000000000`).
3. **Layer 2 — Addressable Citation/Embedding Grain & Atomic Graph Nodes (`text_unit`, `text_chunk`, `node`, `node_revision`, `edge`, `annotation`, `graph_view`)**
   - **`text_unit`** is the **citation grain**: addressable sections, lines, paragraphs, quotes, or OCR blocks with `source_id`, `ordinal`, `section_path`, `char_start`, `char_end`, and stored `search_tsv`. Every quote citation, annotation, and served-unit record points to a `text_unit`.
   - **`text_chunk`** is the **embedding grain**: a contiguous `first_ordinal..last_ordinal` span of text units inside one section, capped by `CHUNK_TARGET_CHARS` (1200 chars) and prefixed with section context (`buildTextChunks` in `src/graphCore.ts`). Chunks are never cited directly—semantic hits on a chunk expand back over `(source_id, ordinal)` to the exact `text_unit` rows they cover.
   - **`node`**: canonical semantic atom (`entity`, `project`, `pattern`, `domain`, `person`, `infrastructure`, `claim`, `decision`, `task`, `question`, `community`, `view`). Carries `slug`, `title`, `summary`, `current_revision_id`, caller-extensible `metadata` (`jsonb`), bi-temporal & lifecycle timestamps (**`valid_from`**, **`valid_until`**, **`event_time`**, **`consolidated_at`**, **`expires_at`**), activation counters (`access_count`, `last_accessed_at`), and closed-loop utility counters (`helped_count`, `misled_count`).
   - **`node_revision`**: immutable snapshot of `(title, summary, content)` plus **`change_reason text`** at each revision. Updating a node creates a new revision and removes embeddings for superseded revisions so replaced content cannot resurface in semantic search.
   - **`edge`**: typed bitemporal relationship carrying world time (`valid_from`, `valid_until`) and system/belief time (`created_at`, `expired_at`). Supersession and contradiction handling invalidate edges (`supersedes` edge or `expired_at`) rather than deleting history; `neighborhood` supports point-in-time traversal via `asOf` and world-time filtering via `validAt`.
   - **`annotation`**: links a `node` to provenance (`source_id` and/or `text_unit_id`, plus quote/selector metadata).
   - **`graph_view`**: durable saved mind-map projections storing root node/query, included node/edge IDs, layout JSON, and summary.
4. **Layer 3 — Cross-Summary Reflections (`reflections` / Dream v3)**
   - Higher-order synthesized patterns (`type: "pattern"`, `metadata.strategyKind = "reflections"`) distilled across multiple episodic summaries by `runCrossSummaryConsolidation` (`src/strategies.ts`).
   - Connected back to every contributing summary/episode via **`derived_from`** edges and carrying propagated leaf `text_unit`/`source` annotations plus exact aggregated bi-temporal bounds (`validFrom = min`, `validUntil = max`, `eventTime = max`, `consolidatedAt = now`). On recall, transitive `derived_from` hydration walks up to 2 hops to surface leaf citations directly.

### Bi-Temporal Semantics, Non-Revival Fix & Automatic TTL Enforcement

Migration `051_bitemporal_threads_and_strategies.sql` resolves three classic temporality traps in persistent agent memory:

- **Decoupled world time vs. system/maintenance time (`effectiveNodeTime`)**:
  - `source` separates `occurred_at` from `created_at`; `node` separates `event_time` / `valid_from` / `valid_until` from `updated_at` and `consolidated_at`.
  - `temporalScope.ts` (`temporalAffinity`), `reconcile.ts` (chronological tie-breaking in the judge prompt), `dream.ts`, and `recall.ts` (`renderRecallAtom`) evaluate `eventTime ?? validFrom ?? updatedAt` on nodes and `occurredAt ?? createdAt` on sources instead of conflating write time with world time.
- **`change_reason` / `consolidation:%` Non-Revival Fix (`supersededBy()` in `src/pgStore.ts` & `src/store.ts`)**:
  - Previously, any revision of a superseded target node whose `node_revision.created_at > supersedes_edge.created_at` treated the node as re-asserted ("revived"), causing background maintenance or consolidation edits to silently resurrect stale facts.
  - `update({ maintenanceOnly: true })` preserves `event_time`/`valid_from`, stamps `consolidated_at`, prefixes `node_revision.change_reason` with `"consolidation:"` (defaulting to `"consolidation:maintenance"`), and skips enqueuing `reconcile_node`.
  - `supersededBy()` (along with `lint()` and `cleanupCandidates()`) keeps a `supersedes` edge active whenever the target's latest revision matches `COALESCE(tr.change_reason, '') LIKE 'consolidation:%'`. Only a genuine fact revision (`change_reason` not starting with `consolidation:`) can re-assert a superseded node.
- **Automatic TTL Expiry (`expires_at`)**:
  - Partial index `node_expires_at_idx ON node (expires_at) WHERE expires_at IS NOT NULL AND deleted_at IS NULL` tracks time-bounded memories (set explicitly on write or derived from a strategy's `ttlDays`).
  - Both `PgGraphStore` and `InMemoryGraphStore` enforce `expires_at IS NULL OR expires_at > now()` across `search`, `recall`, `grep`, `read`, `neighborhood`, `findSimilarTitles`, `exportGraph`, `graphSkeleton`, `searchGraphStubs`, and `expandGraph` — bypassed only when `includeExpired: true` or an `asOf` snapshot explicitly requests historical inspection.
  - Dream runs a dedicated TTL tombstoning pass that softly retires nodes with `expiresAt <= now` (`retired[].reason = "expired"`).

### Receipts, Idempotency, Events & Jobs

- **`recall_receipt` & `recall_outcome`** (`db/migrations/047_recall_receipts_and_outcomes.sql`, `src/receipts.ts`): every recall can persist an immutable receipt (`query`, `as_of`, `scope`, `token_budget`, `atom_ids`, `revision_ids`, `edge_ids`, `scores`, `outcome_status`) enabling 1-click causal replay (`/graph?receipt=<id>`) and Then-vs-Now supersession inspection. Outcome reports (`helped_node_ids`, `misled_node_ids`) are validated against `recall_receipt.atom_ids` (anti-gaming) and update `node.helped_count` / `node.misled_count`, which feed the bounded Laplace utility prior in `recall`.
- **`write_idempotency`**: keyed by `(owner_id, operation, idempotency_key)` for safe retry deduplication of `remember`, `ingest`, `connect`, and `forget`.
- **`graph_event`**: append-only audit log of every mutation with actor, interface (`X-Trove-Interface`), and request (`X-Request-Id`) attribution.
- **`graph_job`**: durable background queue for embeddings, reconciliation, thread extraction, cross-summary consolidation, linting, dreaming, and projection refresh.

### Indexes & Vector Storage Layout

- **JSONB Metadata GIN Indexes**:
  - `source_metadata_gin_idx` (`CREATE INDEX source_metadata_gin_idx ON source USING gin (metadata)` in `db/schema.sql`)
  - `node_metadata_gin_idx` (`CREATE INDEX IF NOT EXISTS node_metadata_gin_idx ON node USING gin (metadata)` in `db/migrations/049_node_metadata_gin.sql`)
  Both accelerate JSONB `@>` containment queries across `search`, `recall`, and `grep`.
- **Bi-Temporal, Thread & Namespace Indexes (`051`, `052`)**:
  - `source_owner_occurred_idx`, partial `node_expires_at_idx`, `thread_event_owner_session_seq_idx`, partial `thread_event_unextracted_idx`.
  - Unique `space_namespace_path_key`, `space_parent_idx`, and `space_namespace_path_prefix_idx (namespace_path text_pattern_ops)` for fast hierarchical subtree queries.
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
   - Parses relative/absolute temporal expressions out of the query (`src/temporalScope.ts`) and adds `TEMPORAL_SCOPE_WEIGHT * (affinity ?? 0.5)` (`0.25`) based on node `eventTime ?? validFrom ?? updatedAt`, node `validFrom`/`validUntil` intervals, and incident edge `valid_from`/`valid_until` intervals.
   - **Reweights rather than filters**: because natural-language temporal parsing is heuristic, boosting preserves recall safety while surfacing facts from the requested time window.
3. **Optional LLM Reranking (`src/rerank.ts`)**:
   - Automatically enabled whenever an LLM provider is configured (`TROVE_RECALL_RERANK=0` disables for deterministic ordering).
   - Scores up to `RERANK_MAX_CANDIDATES` (`30`) candidates in **one batched JSON call**, truncating each candidate to `240` summary chars and `400` body chars (`RERANK_CANDIDATE_CHARS`) to bound prompt size, followed by MMR diversity ordering (`mmrOrder`).
   - **Strictly fail-open**: timeouts, malformed JSON, or provider errors return `null` and fall back cleanly to the deterministic ranking.

### Stage E: Wire-Size Token-Budget Packing, Transitive `derived_from` Hydration & Working-Memory Tail

- **Transitive `derived_from` Leaf Citation Hydration (`src/recall.ts`)**:
  - Consolidated reflections and cross-summary patterns link to their contributing summaries/episodes via active `derived_from` edges.
  - Before packing evidence, `performRecall` walks `derived_from` edges up to **2 hops** (`store.neighborhood({ depth: 2, predicates: ["derived_from"], includeExpired: false })` on up to 10 candidate roots), resolving leaf `text_unit` citations and `sourceId`s onto the reflection atom so higher-order reflections carry grounded `"citation"` provenance and inline `sources` summaries rather than degrading to `AGENT INFERENCE`.
- **Measured Wire-Size Packing (`src/recall.ts`)**:
  - Rather than estimating only prose tokens, the packer measures the exact serialized JSON envelope (`jsonChars(build()) + ENVELOPE_SLACK_CHARS`) and enforces `tokenBudget` (`~4 chars/token`) across atoms, rendered markdown context, closed edges (`marginalEdgeChars`), evidence units, citations, working-memory `recentEvents`, and inline `sources` summaries (`sourceCost`).
  - **Phase 1 (Atoms)**: packs candidates in rank order via `fitWithin` (iteratively trimming body overflow down to header-only). Enforces an **annotation-first supersession fidelity floor** (`enforceFidelityFloor`, iterated to fixed point over chains `A → B → C`) so a superseded atom never receives higher body fidelity than its in-pack successor.
  - **Phase 2 (Evidence)**: fetches query-ranked evidence for packed hop-0 nodes (plus transitive `derived_from` leaf units) in one batch (`<= 5` units/node), then fills remaining room with cited units and leftover search-hit units (re-checking `activeMetadataFilter` and charging marginal `sources` map bytes only the first time a `sourceId` enters the pack).
  - **Phase 2b (Working-Memory Tail)**: when `sessionId` is supplied (via `options.recentEvents` or `options.loadRecentEvents` reading un-extracted `thread_event` rows), events are deduplicated by `id`, packed **newest-first** so the latest conversation turns always win under a tight budget, and emitted in ascending `seq` order under `## Recent Session Events` in `context` and `RecallResult.recentEvents`. In the final wire-size backstop loop, least-relevant evidence drops first, then oldest working-memory events, then lowest-ranked atoms.
  - **Phase 3 (Body Refill)**: distributes leftover room back to truncated atom bodies in rank order.
- **Single-Query Batched Provenance Hydration (`readSourcesByIds`)**:
  - `store.search`, `performRecall`, and `store.read` collect unique valid UUID `sourceId`s across all returned units/citations and hydrate them via **one** batched SQL query (`PgGraphStore.readSourcesByIds`):
    ```sql
    SELECT id, kind, title, uri, occurred_at, mime_type, byte_size, storage_uri, metadata
    FROM source
    WHERE id = ANY($1::uuid[]) AND ($2 OR owner_id = ANY($3::uuid[]))
    ```
  - Returns an inline `sources: Record<string, SourceSummary>` map alongside results (and annotates rendered evidence blocks with source title/filename/URI), eliminating N+1 provenance fetches while preserving strict owner isolation.

---

## 3. Write Reconciliation, Async Strategies, Dream v3 & Background Outbox

### Transactional Write Path & Secret Refusal

```mermaid
sequenceDiagram
  participant Caller as Agent / Client
  participant API as Trove API
  participant DB as Postgres
  participant Worker as Job Worker

  Caller->>API: remember(...) or /v1/threads/:sessionId/events or /v1/otel/traces
  API->>API: auth, scope, secret scan (spaces.ts), quote/link resolution
  API->>DB: BEGIN: node/revision/edges/annotations (or thread_event) + graph_event + graph_job
  API->>DB: SELECT pg_notify('trove_job', kind) & pg_notify('trove_event', envelope)
  DB-->>API: COMMIT
  API-->>Caller: committed revision or appended events + queuedJobId
  DB-->>Worker: LISTEN wakeup on trove_job
  Worker->>DB: claim pending graph_job (FOR UPDATE SKIP LOCKED)
  Worker->>DB: refresh_embeddings · reconcile_node · extract_thread · consolidate_summaries · dream · lint
```

- **Pre-write guardrails**: `contextForSpace` (`src/spaces.ts`) runs deterministic pattern detection (`findSecrets`) before any write—refusing private keys, API tokens, JWTs, bearer strings, and password-bearing non-local connection URLs in **both** `mine` and `team` spaces.
- **Fail-closed citation & link resolution**: `remember` resolves quote citations and raw IDs within the caller's scope before opening the write transaction; unresolvable references are returned as `evidenceRejected` / `linkRejected` warnings rather than leaving half-written nodes.
- **Atomic commit**: node, revision, annotations, edges, audit event, and deduped maintenance jobs commit in one transaction.

### Async Thread Extraction, Declarative Strategies & `SKILL.md` Prompt Templates (`src/strategies.ts`, `src/skills.ts`)

Out-of-band memory extraction converts Layer 0 `thread_event` streams into Layer 1 immutable transcript sources and Layer 2 atomic bi-temporal memories without blocking agent turns:

- **Declarative Policy Schema (`src/workspacePolicy.ts`)**:
  - Workspaces configure up to 32 `strategies` in `trove.policy.json` or `PUT /v1/policy` (`DEFAULT_MEMORY_STRATEGIES` provides presets for all 5 kinds: `summary`, `semantic_facts`, `preferences`, `episodes`, and `reflections`).
  - Each strategy declares `name` (lowercase slug), `kind`, `enabled`, `trigger` (`minEvents` default `4`, `idleSeconds` default `300`, `onSessionEnd` default `true`), optional `promptOverride`, optional `skillPromptRef`, optional `model`, optional `maxTokensPerRun`, optional `ttlDays`, and optional `targetNamespaceTemplate`.
- **Prompt Resolution & `agentskills.io` `SKILL.md` Security Boundary**:
  - `resolveStrategyPrompt(strategy)` resolves prompts in strict precedence order: `strategy.promptOverride` → `resolveSkillPromptTemplate(strategy.skillPromptRef)` → `builtInStrategyPrompt(strategy.kind)`.
  - `src/skills.ts` parses portable `agentskills.io` YAML frontmatter (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`) and strips it to return only the markdown body. **`skillPromptRef` is strictly a static prompt template** fed into a single bounded structured-JSON completion (`STRATEGY_LLM_TIMEOUT_MS = 25s`, `temperature: 0`) — it never executes tools or spawns arbitrary server-side agent loops.
- **Stage 1 Pipeline (`runThreadExtraction`)**:
  1. Loads un-extracted `thread_event` rows for `(ownerId, sessionId)` and checks per-strategy triggers against `strategy_watermark(owner_id, strategy_name, session_id)` (or runs immediately when `force: true` on `/v1/threads/:sessionId/flush`).
  2. Writes an immutable Layer 1 transcript `source` (`kind: "transcript"`, `occurredAt` derived from the event timestamps) split into addressable `text_unit` spans.
  3. Runs each qualifying extraction strategy (`summary`, `semantic_facts`, `preferences`, `episodes`) via the configured LLM provider (or deterministic offline extraction when no LLM key is set), attaching verbatim `text_unit` citations, exact bi-temporal bounds, optional `expiresAt` from `ttlDays`, and non-destructive `supersedes` links when updating an existing topic.
  4. Advances `strategy_watermark.last_seq` and stamps `thread_event.extracted_at` once processed.

### OpenTelemetry GenAI `v0.1.0` OTLP/HTTP JSON Span Mapping (`src/otelIngest.ts`)

`POST /v1/otel/traces` accepts standard OTLP/HTTP JSON `ExportTraceServiceRequest` payloads (`resourceSpans[].scopeSpans[].spans[]`, plus legacy `instrumentationLibrarySpans[]` tolerated fail-open) without requiring any custom SDK:

- **Exact Timestamp & Attribute Decoding**: `decodeOtlpAnyValue` / `decodeOtlpAttributes` unpack OTLP `KeyValue[]` (`stringValue`, `intValue`, `doubleValue`, `boolValue`, `arrayValue`, `kvlistValue`) and `unixNanoToIso` converts Unix nanoseconds to UTC ISO-8601 via `BigInt` division to eliminate IEEE-754 precision loss.
- **Session & Actor Attribution**: resolves `sessionId` from `gen_ai.conversation.id` → `session.id` → `thread.id` → `traceId` (span attributes before resource attributes); resolves `actorId` from `gen_ai.agent.name` → `gen_ai.agent.id` → `service.name`.
- **Message, Parts & Tool Extraction** (deduplicated per span on `role\0toolName\0content`):
  1. `gen_ai.input.messages` / `gen_ai.output.messages`: supports string content, content-part arrays, OpenTelemetry GenAI `v0.1.0` `parts[]` (`text`, `tool_call`, `tool_call_response` / `tool_result`), and OpenAI-style `tool_calls[]`.
  2. `execute_tool` spans: maps `gen_ai.tool.name`, `gen_ai.tool.call.arguments` / `gen_ai.tool.arguments`, and `gen_ai.tool.call.result` / `gen_ai.tool.output` into `role: "tool"` events.
  3. Span `events[]`: maps `gen_ai.user.message`, `gen_ai.assistant.message`, `gen_ai.tool.message`, `gen_ai.system.message`, `gen_ai.content.prompt`, `gen_ai.content.completion`, and `gen_ai.choice`.
  4. Legacy fallback: reads `gen_ai.prompt` / `gen_ai.completion` attributes only when no structured messages/events were extracted.
- **Namespace Routing & Isolation**: reads `trove.space` / `trove.namespace` (or composes `/<tenant>/<product>[/<user>]/` from `trove.tenant`/`tenant.id`, `trove.product`/`product.id`, `trove.user`/`enduser.id`/`user.id`). Batches are sorted chronologically by `occurredAt` and appended to `thread_event`; pinned space keys remain strictly locked to their bound space and can never escape cross-tenant via trace attributes.

### Write-Time Reconcile Judge (`src/reconcile.ts`)

Every `capture` and content-changing `update` (excluding `maintenanceOnly: true` revisions) enqueues a deduped `reconcile_node` job (`reconcile:<nodeId>`) to close the loop on supersession and contradiction detection:

- **Without an LLM provider (or with `TROVE_RECONCILE_JUDGE=0`)**: a conservative heuristic flags near-identical titles as duplicate candidates and never mutates the graph.
- **With an LLM provider configured**: automatically active and bounded by three cost controls:
  1. **Calibrated Distance Gate (`SKIP_DISTANCE = 0.45`)**: semantic candidates farther than `0.45` cosine distance (calibrated on a labelled corpus via `scripts/calibrateReconcileBands.ts`) are skipped without calling the model (`via: "distance_gate"`).
  2. **Single Batched Call**: up to `MAX_CANDIDATES = 5` surviving candidates are judged together in **one** JSON call (`0` or `1` LLM calls per write, `30s` timeout), using `eventTime ?? validFrom ?? updatedAt` as the chronological tie-breaker.
  3. **Per-Owner Hourly Budget**: capped at `DEFAULT_RECONCILE_JUDGE_BUDGET = 100` calls/owner/hour in process (`via: "budget"` on overflow; the job still succeeds without retry storms).
- **Verdict Thresholds & Actions**:
  - `supersedes` (confidence `>= 0.8`) → writes a non-destructive `supersedes` edge from newer node to older node (deduped by `link()`, idempotent on replay).
  - `contradicts` (`>= 0.7`) and `duplicate` (`>= 0.9`) → recorded as review flags in the job result without destructive auto-invalidation.

### Dream v3: Hybrid Offline Consolidation, Cross-Summary Reflections & TTL Expiry (`src/dream.ts`, `src/dreamModel.ts`, `src/strategies.ts`)

Offline consolidation combines Trove's 2-stage Hybrid Dream pass (`TROVE_DREAM=1`, throttled to at most once every 6 hours) with Stage 2 **Cross-Summary Consolidation** (`consolidate_summaries` / `reflections` strategy):

- **Dream Stage 1 — Zero-LLM Sieve (always runs at \$0)**:
  1. Resolves supersessions overturned by later fact revisions (ignoring `consolidation:%` maintenance revisions; edge writes only).
  2. Verifies up to `DREAM_DEFAULT_BUDGET = 200` notes against newer source spans (`occurredAt ?? createdAt` vs. `eventTime ?? validFrom ?? updatedAt`), surfacing numeric changes and semantic conflict candidates.
  3. Reports uncited sources.
  4. Discovers orphan-to-hub attachment candidates, off-vocabulary predicate / unmapped kind clusters (`policyProposals`, `>= 3` occurrences), and high-utility procedural pattern clusters (`skillCandidates`).
  5. Rebuilds deterministic entity overview pages for hubs with `3..40` current notes (`DREAM_PAGE_MARKER`).
  6. Supports opt-in tombstone-only retirement of superseded/series/unused noise honoring `policy.retention` defaults (`retireAfterDays`, `retireSupersededAfterDays`, `keepSeries`).
  7. **Automatic TTL Expiry Tombstoning**: softly tombstones any non-view node whose `expiresAt <= now` (`retired[].reason = "expired"`, never hard-deleting).
- **Dream Stage 2 — Optional Budgeted LLM Pass (`createLlmDreamModelFromEnv`)**:
  - Automatically wired in `PgGraphStore` when `resolveLlmProvider()` finds a configured provider (using `defaultUtilityModel(provider)` and `25s` timeout), wrapped via `adaptDreamModel(..., { maxCallsPerRun })` (`DREAM_DEFAULT_LLM_BUDGET = 15`, model class default `18`) across `classifyConflict`, `synthesizePattern`, `writeEntityNarrative`, and `draftSkill`.
- **Dream v3 — Cross-Summary Consolidation (`runCrossSummaryConsolidation` in `src/strategies.ts`)**:
  - Clusters episodic summaries and session episodes by topic and synthesizes Layer 3 `reflections` (`type: "pattern"`) via LLM or deterministic offline fallback.
  - **Exact bi-temporal aggregation**: computes `validFrom = min(child.validFrom)`, `validUntil = max(child.validUntil)`, `eventTime = max(child.eventTime)`, and `consolidatedAt = now()`.
  - **Lineage & transitive provenance**: links the new reflection to every contributing summary via `derived_from` edges AND propagates leaf `text_unit`/`sourceId` annotations (plus `metadata.derivedFromNodeIds` and `metadata.derivedFromSourceIds`).
  - **Non-destructive evolution**: when an existing topic reflection evolves with new episodes, captures a **new** reflection node and links `supersedes` to the prior reflection without mutating the old node's `updated_at`.
  - **Upward namespace rollup**: supports `targetNamespaceTemplate` (e.g. `"/{tenant}/{product}/"` with `{tenant}`/`{org}`, `{product}`/`{app}`, `{user}`, `{parent}`, and positional `{0}`..`{n}` placeholders via `resolveTargetNamespace`) or explicit `sourceOwnerIds` → `targetOwnerId` to roll user-level summaries up into shared product/tenant reflections.
  - **Watermark deduplication**: tracks the SHA-256 digest of contributing `(nodeId:revisionId)` pairs in `strategy_watermark` under session `"__consolidation__"` so unchanged summary sets are skipped cleanly.

### `LISTEN/NOTIFY` Outbox, `FOR UPDATE SKIP LOCKED` Job Worker & Dead-Letter Redrive

- **Transactional Outbox (`src/pg/helpers.ts`, `src/pgNotify.ts`)**:
  - `safePgNotify` runs `SELECT pg_notify($1, $2)` inside the committing transaction after validating channel identifiers and enforcing a `< 7 KB` payload cap so notifications can never abort a graph write.
  - **`trove_job` channel**: notified on `graph_job` insert/commit to wake idle workers immediately.
  - **`trove_event` channel**: bridges mutation envelopes across peer replicas into `src/liveEvents.ts` (self-deduped via `LIVE_EVENTS_INSTANCE_ID`, feeding an owner-scoped 100-event ring buffer with SSE `Last-Event-ID` replay).
  - `createPgNotifier` maintains one dedicated `pg.Client` outside the connection pool (because `LISTEN` state is session-scoped), reconnects with exponential backoff (`1s..30s`), re-registers all subscribed channels after reconnect, and degrades to a safe no-op in memory mode.
- **Job Worker & Priority Scheduling (`src/jobWorker.ts`, `src/jobs.ts`)**:
  - Subscribes to `trove_job` for near-instant wakeups while keeping a `30s` fallback safety poll (`maxJobsPerTick = 20`).
  - Claims pending jobs with `FOR UPDATE SKIP LOCKED` ordered by priority (`JOB_PRIORITY`: `refresh_embeddings: 60` > `reconcile_node: 50` > `extract_thread: 40` > `lint_graph: 30` > `consolidate_summaries: 15` > `recall_self_test: 10` > `dream: 5`), guaranteeing multiple API replicas never double-execute the same job.
  - Deduplicates queues (`maintenance:<kind>`, `reconcile:<nodeId>`, `extract_thread:<owner>:<sessionId>`, `consolidate_summaries:<owner>`), tracks up to `JOB_MAX_ATTEMPTS = 5` retries across failures and lease reclaims before retiring rows to `status = 'dead'`, and self-chains follow-up batches for `refresh_embeddings`.
  - **Dead-letter redrive (`POST /v1/jobs/redrive`)**: allows admins to reset scoped `dead` (and optionally `failed`) jobs filtered by `kind`, `jobIds`, and `limit` back to `pending` (`attempts = 0`, `error = NULL`, `run_after = now()`) and immediately wakes the worker via `trove_job`.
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
  - **Agent read paths** (`search`, `recall`, `read`, `grep`, `neighborhood`, `evidence`, `readSourcesByIds`) scope to `readOwnerIds = [ownerId, ...sharedOwnerIds]`, combining either a Clerk user's private space (`mine`) with their active team's shared space (`team`), or a hierarchical namespace leaf space with its ordered ancestor chain (`[leafSpaceId, ...ancestorSpaceIds]`) when `readScope === "ancestors"`.
  - `scoped: false` is reachable only by local unauthenticated superuser mode or trusted internal maintenance paths.
- **Explicit space selection (`contextForSpace`)**: whenever a Clerk caller has an active team (`teamOrgId` + `sharedOwnerIds`), writes must explicitly pass `space: "mine"` or `space: "team"` (omitting `space` throws `space_required`). Team writes switch `ownerId` to the shared team space ID. For hierarchical namespace callers with `readScope === "ancestors"`, writes remain bound exclusively to `ownerId` (the exact leaf space) and never target parent spaces.
- **Row-Level Security (RLS)**: `db/migrations/040_enable_rls.sql`, `047_recall_receipts_and_outcomes.sql`, and `051_bitemporal_threads_and_strategies.sql` enable Postgres RLS and revoke privileges from `anon`/`authenticated` roles as defense-in-depth on managed Postgres hosts.

### Hierarchical Namespaces, Ordered Ancestor Resolution & Transactional Purge (`050`, `052`, `src/orgStore.ts`, `src/routes/adminOrgs.ts`)

Headless multi-org provisioning and arbitrary 2–6 level hierarchical namespaces (`/tenant/product/user`) extend the existing tenancy tables additively so Clerk personal/team workspaces, 2-level `<org>/<graph>` spaces, and deep namespace trees coexist in the same database:

- **Additive Migrations (`050_admin_orgs_and_graph_spaces.sql`, `052_hierarchical_namespaces.sql`)**: Idempotent and boot-safe (`lock_timeout = '5s'`), creating **zero new tables** (reusing RLS-protected `tenant`, `space`, and `user_api_key`):
  - `tenant`: adds `slug`, `metadata jsonb`, `status` (`'active' | 'suspended'`), partial unique `tenant_slug_key`, and **`namespace_schema jsonb`** (`{ levels: [{ key, regex?, allowedValues? }], autoProvision?, inheritPolicy? }`).
  - `space`: widens `kind` to `('private', 'shared', 'graph')`; adds `slug`, `name`, `metadata`, `status`, **`parent_space_id uuid REFERENCES space(id) ON DELETE CASCADE`**, and **`namespace_path text`** (backfilled to `'/' || t.slug || '/' || s.slug || '/'` for existing 2-level graphs), indexed by unique `space_namespace_path_key`, `space_parent_idx`, and `space_namespace_path_prefix_idx (namespace_path text_pattern_ops)`.
  - `user_api_key`: drops `NOT NULL` on `user_id`, adds `tenant_id`, `space_id` (`ON DELETE CASCADE`), `user_api_key_owner_check`, and **`read_ancestors boolean NOT NULL DEFAULT false`** (enabling default read-only ancestor inheritance for namespace-pinned keys).
- **`OrgStore` & Path Normalization (`PgOrgStore` & `InMemoryOrgStore` in `src/orgStore.ts`)**:
  - `normalizeNamespacePath` / `splitNamespacePath` enforce `MIN_NAMESPACE_SEGMENTS = 2` through `MAX_NAMESPACE_SEGMENTS = 6`, `SLUG_PATTERN` (`^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$`), rejection of `RESERVED_SLUGS` on the org root, and rejection of path traversal (`..`) or empty segments (`//`).
  - `validateNamespaceSegments` checks sub-org segments against `tenant.namespace_schema.levels` (`allowedValues` and eagerly compiled `regex`). When `namespaceSchema.autoProvision === true` and the org is active, `resolveGraphRef(..., { autoProvision: true })` validates the path and atomically ensures the leaf and all missing intermediate parent spaces.
  - Mints show-once `trove_<24b base64url>` space-pinned keys stored as SHA-256 hashes only (`secret = null`, `user_id = null`, `SPACE_KEY_ALLOWED_SCOPES = ["graph:read", "graph:write", "graph:export"]`, optional `readAncestors: boolean`).
  - Maintains an in-process resolution cache with immediate eviction on key revocation, org/space status update, or deletion, and maps errors deterministically (`OrgValidationError` → `400`, `SpaceSuspendedError` → `403`, `OrgNotFoundError` → `404`, `OrgConflictError` → `409`).
- **Fail-Closed Runtime Targeting & Ordered `array_position` Ancestor Precedence (`applySpaceTargeting` in `src/auth.ts`, `src/pgStore.ts`)**:
  - **Pinned keys**: resolve to `{ ownerId: spaceId, sharedOwnerIds: readScope === "ancestors" ? ancestorSpaceIds : [], tenantId, pinnedSpaceId: spaceId, namespacePath, ancestorSpaceIds, readScope, superuser: false }`. Attempting to target a different space returns `403 space_forbidden`; suspended org/space returns `403 space_suspended`.
  - **Admin targeting**: `X-Trove-Space` (`<org>/<graph>`, `/<org>/<product>/<user>/`, `<relative>` + `X-Trove-Org`, or `<spaceUuid>`), `X-Trove-Read-Scope: exact | ancestors`, and `/mcp?space=<path>&readScope=ancestors` require admin privileges (`403 space_forbidden` for non-admins), reject conflicting header/query `readScope` values (`400 invalid_read_scope`), reject invalid/schema-violating paths (`400 invalid_namespace`), and reject combining with `X-Trove-Impersonate` (`400 invalid_header_combination`).
  - **Strict leaf-first read precedence (`user > product > tenant`)**: `ancestorSpaceIds` is ordered nearest-parent-first, so `readOwnerIds = [leafSpaceId, ...ancestorSpaceIds]` encodes exact specificity order. In `PgGraphStore.read()` and `nodeIdForSlug()`, slug resolution orders matching rows with:
    ```sql
    ORDER BY array_position($3::uuid[], n.owner_id) ASC NULLS LAST
    LIMIT 1
    ```
    guaranteeing deterministic multi-level override resolution across arbitrary 3–6 level hierarchies (mirrored by index order in `InMemoryGraphStore`), while **all writes** remain strictly bound to `ownerId` (the leaf space).
  - **In-memory parity (`src/store.ts`)**: `InMemoryGraphStore` maintains per-owner tracking maps (`nodeOwnerIds`, `edgeOwnerIds`, `annotationOwnerIds`, `viewOwnerIds`, `eventOwnerIds`) and per-owner slug indexes (`slugIndex`, `viewSlugIndex`), stamping demo `seed()` rows with an internal `SEED_OWNER` so scoped spaces start empty and stay completely isolated.
- **Ancestor Policy Inheritance (`resolveEffectiveWorkspacePolicy` in `src/workspacePolicy.ts`, `GET /v1/policy?effective=true`)**:
  - Walks the namespace chain from root ancestor → leaf (`[tenantSpaceId, productSpaceId, userSpaceId]`) and merges policies deterministically:
    - `strategies`: child overrides parent by `strategy.name` (unmentioned parent strategies are inherited).
    - `enforcement`, `kinds`, `predicateAliases`, `retention`: child keys override parent keys.
    - `predicates`, `anchors`, `rules`: deduplicated union across the chain.
- **Transactional `purgeSpace(spaceId)` & Subtree Purge (`PgGraphStore.purgeSpace` in `src/pgStore.ts`, `InMemoryGraphStore.purgeSpace` in `src/store.ts`)**:
  - Used by `POST .../wipe`, `DELETE` on graphs/orgs, and `DELETE /v1/admin/orgs/:org/namespaces?prefix=...` (purging every descendant space in the subtree).
  - Flushes buffered read activations first, then inside **one ACID transaction** collects distinct `source.storage_uri` values, breaks circular/self-referencing FKs (`node.current_revision_id`, `graph_view.root_node_id`, `edge.invalidated_by`, `edge.source_id`, `node_revision.source_id`, `text_unit.parent_text_unit_id`), and deletes in strict FK order across `annotation`, `edge`, `reconcile_flag`, `topic_brief_cache`, `graph_view`, `node_revision`, `text_chunk`, `text_unit`, `node`, `source`, `thread_event`, `strategy_watermark`, `graph_event`, `graph_job`, `embedding` (`tenant_id`), `mcp_task`, `billing_monthly_usage`, `space_policy`, `recall_outcome`, `recall_receipt`, `write_idempotency`, and `graduated_skill` — leaving zero orphaned unscoped `NULL` rows.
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

All LLM consumers—graph chat, recall reranking, write reconciliation, declarative strategy extraction/consolidation, vision OCR, and dreaming—share one resolver (`resolveLlmProvider()`):

1. **Explicit override**: `TROVE_LLM_PROVIDER` (`baseten` | `openrouter` | `openai`) selects the provider outright; a missing key or unknown value disables LLM calls cleanly.
2. **Automatic precedence (when `TROVE_LLM_PROVIDER` is unset)**:
   1. **`baseten`** (`BASETEN_API_KEY` → `https://inference.baseten.co/v1`)
   2. **`openrouter`** (`OPENROUTER_API_KEY` → `https://openrouter.ai/api/v1`) — **except** when both `OPENAI_API_KEY` and an explicit `OPENAI_BASE_URL` are set, so a deliberate custom OpenAI-compatible gateway is never silently overridden
   3. **`openai`** (`OPENAI_API_KEY` → `OPENAI_BASE_URL` or `https://api.openai.com/v1`)
3. **Transport reliability (`llmFetch`)**: retries transient network failures and HTTP `408`/`429`/`502`/`503`/`504` responses at `[250ms, 750ms]` delays within the caller's `AbortSignal.timeout` deadline, extracting provider error details cleanly.

### Custom OpenAI-Compatible Gateway Utility-Model Fallback

JSON utility calls (reranking, reconcile judge, declarative strategies, vision OCR, dreaming) resolve their model via `defaultUtilityModel(provider)`:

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
