import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, describe, it } from "node:test";
import pg from "pg";
import {
  PgGraphStore,
  SEARCH_VECTORS_FILLED_SQL,
  SEMANTIC_UNIT_SEARCH_SQL,
  STAMP_EMBEDDED_TEXT_CHUNKS_SQL,
  TEXT_CHUNK_BACKLOG_COUNT_SQL,
  TEXT_CHUNK_BACKLOG_SQL,
  grepIndexLiteral,
  grepNodeSql,
  grepUnitSql,
  lexicalNodeSearchSql,
  lexicalUnitSearchSql,
  semanticNodeSearchSql,
  semanticUnitSearchSql,
  type SearchVectors,
} from "../src/pgStore.js";

/**
 * Query-plan regression tests.
 *
 * These exist because a 222x performance regression shipped to production
 * undetected. The semantic search sort key was wrapped in `least(...)` to
 * support dual-embedding; `least()` is not an indexable operator expression, so
 * embedding_hnsw_idx became unusable and every semantic search degraded to a
 * sequential scan. Nothing caught it:
 *
 *  - the type checker cannot see into a SQL string;
 *  - every functional test still passed, because the results were CORRECT,
 *    just slow;
 *  - repro-eval R15 counts SQL STATEMENTS, and the count did not change;
 *  - and on the 245-row repro fixture both the fast and slow forms plan a
 *    `Sort`, because Postgres ignores HNSW at that size — so even a hand check
 *    against the usual fixture returns a false negative.
 *
 * The only signal that separates the two is the PLAN, on a table big enough for
 * the planner to care. That is what this file asserts. It builds its own
 * throwaway database with a realistic row count, so it neither depends on nor
 * pollutes the suite fixtures.
 *
 * The lexical arm had the same disease in a different coat: an OR-chain that
 * mixed tsvector matches with unanchored ilike patterns across the node /
 * node_revision join, which no index can serve, so every hybrid search
 * recomputed to_tsvector over every current revision. The lexical statements
 * are therefore imported from pgStore rather than copied, so the plan under
 * test is the plan production runs.
 *
 * When one of these fails, the query still returns the right answer — it just
 * stopped using an index. Do not "fix" it by relaxing the assertion.
 */

const databaseUrl = process.env.DATABASE_URL;
const shouldRun = Boolean(databaseUrl) && process.env.TROVE_STORE !== "memory";

// Small on purpose. Because planOf() disables seqscan, these tests check whether
// an index path EXISTS, which is independent of table size — so the fixture only
// needs enough rows to build a usable HNSW index. Sizing it for planner
// preference instead (20k+ rows) exhausted the container's /dev/shm during the
// index build when the rest of the suite was running in parallel.
const ROWS = 2_000;
const DIMS = 384;
// Two owners: a large one holding 95% of the rows and a small one with the
// rest, so a scoped probe has to look past the first hnsw.ef_search candidates.
const LARGE_OWNER = "11111111-1111-1111-1111-111111111111";
const SMALL_OWNER = "22222222-2222-2222-2222-222222222222";
const SMALL_OWNER_ROWS = 100;

describe("query plans", { skip: shouldRun ? false : "requires a Postgres DATABASE_URL" }, () => {
  const probeName = `trove_${process.env.TROVE_TEST_DB_PREFIX ?? ""}plans_${process.pid}`.replace(/[^a-z0-9_]+/gi, "_").toLowerCase();
  let admin: pg.Client;
  let probe: pg.Client;

  const setup = async (): Promise<void> => {
    admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${probeName} with (force)`);
    await admin.query(`create database ${probeName}`);

    const probeUrl = new URL(databaseUrl as string);
    probeUrl.pathname = `/${probeName}`;
    probe = new pg.Client({ connectionString: probeUrl.toString() });
    await probe.connect();

    // A minimal stand-in for the real schema: just the columns the search and
    // grep statements touch, typed as they are in production. Using the actual
    // schema here would make the test depend on migrations, which is not what
    // it is checking — with one exception below.
    await probe.query(`create extension if not exists vector`);
    await probe.query(`create extension if not exists pg_trgm`);
    await probe.query(`
      create type node_type as enum ('claim');
      create table node_revision (
        id serial primary key, node_id int, content text
      );
      create table node (
        id int primary key, current_revision_id int, deleted_at timestamptz, title text, summary text,
        slug text, type node_type, owner_id uuid, metadata jsonb not null default '{}'::jsonb,
        updated_at timestamptz not null default now(),
        valid_from timestamptz, valid_until timestamptz, event_time timestamptz,
        consolidated_at timestamptz, expires_at timestamptz,
        access_count bigint not null default 0, last_accessed_at timestamptz
      );
      create table source (
        id int primary key, title text, uri text, metadata jsonb not null default '{}'::jsonb, owner_id uuid
      );
      create table text_unit (
        id int primary key, source_id int, ordinal int, section_path text[], char_start int, char_end int,
        text text, content_sha256 text, owner_id uuid, created_at timestamptz not null default now()
      );
      create table annotation (
        id serial primary key, source_id int, text_unit_id int, node_id int, owner_id uuid
      );
      -- The grain the vector index is built on since migration 020. One chunk
      -- per source here, covering that source's single unit, so the expansion
      -- join is exercised without changing what the probe has to walk.
      create table text_chunk (
        id int primary key, source_id int, ordinal int, first_ordinal int, last_ordinal int,
        section_path text[], context_prefix text, text text, content_sha256 text, owner_id uuid,
        created_at timestamptz not null default now()
      );
      create table embedding (
        id serial primary key, owner_id int, owner_table text, model text, embedding vector(${DIMS}), content_sha256 text
      );
    `);
    await probe.query(`
      insert into node_revision (node_id, content)
        select g, 'revision body ' || g from generate_series(1, ${ROWS}) g;
      insert into node (id, current_revision_id, deleted_at, title, summary, slug, type, owner_id, metadata)
        select g, g, null, 'node ' || g, 'summary ' || g, 'node-' || g, 'claim',
               case when g > ${ROWS - SMALL_OWNER_ROWS} then '${SMALL_OWNER}'::uuid else '${LARGE_OWNER}'::uuid end,
               case when g % 20 = 0 then '{"project":"alpha"}'::jsonb else '{}'::jsonb end
        from generate_series(1, ${ROWS}) g;
      insert into source (id, title, uri, metadata, owner_id)
        select g, 'source ' || g, 'https://example.com/source/' || g,
               case when g % 20 = 0 then '{"project":"alpha"}'::jsonb else '{}'::jsonb end,
               case when g > ${ROWS - SMALL_OWNER_ROWS} then '${SMALL_OWNER}'::uuid else '${LARGE_OWNER}'::uuid end
        from generate_series(1, ${ROWS}) g;
      -- Long enough to clear EMBEDDABLE_TEXT_UNIT, which the chunk expansion
      -- re-applies: a sub-12-character line is junk and is never served.
      insert into text_unit (id, source_id, ordinal, text, content_sha256, owner_id)
        select g, g, 0, 'unit ' || g || ' carries a whole sentence of prose', 'sha' || g,
               case when g > ${ROWS - SMALL_OWNER_ROWS} then '${SMALL_OWNER}'::uuid else '${LARGE_OWNER}'::uuid end
        from generate_series(1, ${ROWS}) g;
      insert into annotation (source_id, text_unit_id, node_id, owner_id)
        select g, g, g,
               case when g > ${ROWS - SMALL_OWNER_ROWS} then '${SMALL_OWNER}'::uuid else '${LARGE_OWNER}'::uuid end
        from generate_series(1, ${ROWS}) g;
      -- Two clusters, not random vectors: random 384-d vectors are all nearly
      -- equidistant, and an HNSW walk over them says nothing reliable. The
      -- large owner's rows point along dimension 1, the small owner's along
      -- dimension 2, and the query points along dimension 1 — so the small
      -- owner's rows are strictly farther from it than every large-owner row.
      insert into embedding (owner_id, owner_table, model, embedding)
        select g, 'node_revision', 'm1',
               (select array_agg(case when i = (case when g > ${ROWS - SMALL_OWNER_ROWS} then 2 else 1 end) then 10.0 else random() end)::vector(${DIMS})
                from generate_series(1, ${DIMS}) i)
        from generate_series(1, ${ROWS}) g;
      insert into text_chunk (id, source_id, ordinal, first_ordinal, last_ordinal, context_prefix, text, content_sha256, owner_id)
        select g, g, 0, 0, 0, 'Source: source ' || g, 'unit ' || g || ' carries a whole sentence of prose', 'csha' || g,
               case when g > ${ROWS - SMALL_OWNER_ROWS} then '${SMALL_OWNER}'::uuid else '${LARGE_OWNER}'::uuid end
        from generate_series(1, ${ROWS}) g;
      -- Both owner types share one embedding table, as in the real schema. The
      -- HNSW index does NOT cover owner_table, so a probe restricted to one type
      -- is a genuine test of whether the planner can still use it.
      insert into embedding (owner_id, owner_table, model, embedding)
        select g, 'text_chunk', 'm1',
               (select array_agg(case when i = (case when g > ${ROWS - SMALL_OWNER_ROWS} then 2 else 1 end) then 10.0 else random() end)::vector(${DIMS})
                from generate_series(1, ${DIMS}) i)
        from generate_series(1, ${ROWS}) g;
    `);
    await probe.query(`create index embedding_hnsw_idx on embedding using hnsw (embedding vector_cosine_ops)`);
    // The full-text indexes as db/schema.sql declares them.
    await probe.query(`
      create index node_search_idx on node using gin(
        to_tsvector('english', coalesce(title, '') || ' ' || coalesce(summary, ''))
      ) where deleted_at is null;
      create index revision_content_search_idx on node_revision using gin(
        to_tsvector('english', coalesce(content, ''))
      );
      create index text_unit_search_idx on text_unit using gin(to_tsvector('english', text));
      create index node_title_trgm_idx on node using gin (title gin_trgm_ops);
      create index source_metadata_gin_idx on source using gin (metadata);
      create index annotation_node_idx on annotation(node_id);
    `);
    await probe.query(await readFile(new URL("../db/migrations/049_node_metadata_gin.sql", import.meta.url), "utf8"));
    // The trigram indexes come from the migration file itself, so a lexical
    // plan can only pass here if the migration really creates what it needs.
    await probe.query(await readFile(new URL("../db/migrations/015_lexical_indexes.sql", import.meta.url), "utf8"));
    // Likewise the chunk embedding stamp and its index; all but ten chunks are stamped, as in steady state.
    for (const file of ["029_text_chunk_stamp_1_columns.sql", "029_text_chunk_stamp_2_index.sql"]) {
      await probe.query(await readFile(new URL(`../db/migrations/${file}`, import.meta.url), "utf8"));
    }
    await probe.query(`update text_chunk set embedded_model = 'm1', embedded_sha256 = content_sha256 where id > 10`);
    // Stored search vectors and their indexes, from the migrations themselves; rows stay null until a test backfills them.
    await probe.query(await readFile(new URL("../db/migrations/028_stored_search_vectors.sql", import.meta.url), "utf8"));
    await probe.query(await readFile(new URL("../db/migrations/030_text_unit_search_tsv_idx.sql", import.meta.url), "utf8"));
    await probe.query(await readFile(new URL("../db/migrations/031_text_unit_search_tsv_null_idx.sql", import.meta.url), "utf8"));
    await probe.query(`create index text_unit_source_idx on text_unit(source_id, ordinal)`);
    await probe.query(`analyze node_revision; analyze node; analyze text_unit; analyze text_chunk; analyze source; analyze annotation; analyze embedding`);
  };

  /**
   * Plan a query with sequential scans disabled.
   *
   * This asserts INDEXABILITY, not planner preference. Whether Postgres chooses
   * the index is cost-based and moves with table size, statistics and load —
   * under a parallel suite that makes for a flaky test. Whether an index path
   * EXISTS is a property of the SQL alone, which is exactly what regressed:
   * `least(...)` has no index path even with seqscan disabled, while the plain
   * distance operator does.
   */
  const planOf = async (sql: string, params: unknown[]): Promise<string> => {
    await probe.query(`set enable_seqscan = off`);
    // What semanticSearch sets on its own connection; harmless for the rest.
    await probe.query(`set enable_hashjoin = off`);
    await probe.query(`set enable_mergejoin = off`);
    const explained = await probe.query(`explain (costs off) ${sql}`, params);
    return explained.rows
      .map((row) => String(row["QUERY PLAN"]))
      // Inlined vector literals are ~384 floats; unabridged they bury the plan
      // in the failure message and make the actual node types unreadable.
      .map((line) => line.replace(/'\[[-0-9.,e ]{40,}\]'/g, "'[…vector…]'"))
      .join("\n");
  };

  /** A query along dimension 1: near the large owner's cluster, far from the small owner's. */
  const sampleVector = async (): Promise<string> => `[${[10, ...Array.from({ length: DIMS - 1 }, () => 0.5)].join(",")}]`;

  after(async () => {
    await probe?.end();
    if (admin) {
      await admin.query(`drop database if exists ${probeName}`).catch(() => undefined);
      await admin.end();
    }
  });

  // Parameters as semanticSearch binds them for one query vector: model, type
  // filter, limit, unscoped, read owners, max distance, %query%, query, candidates.
  const owners = (owner: string | null): string[] => (owner === null ? [] : [owner]);
  const nodeParams = (vector: string, owner: string | null): unknown[] =>
    [vector, "m1", null, 10, owner === null, owners(owner), 2.0, "%node%", "node", 100];
  const unitParams = (vector: string, owner: string | null): unknown[] =>
    [vector, "m1", owner === null, owners(owner), 10, 2.0];

  it("semantic node search probes embedding_hnsw_idx instead of scanning", async () => {
    await setup();
    const vector = await sampleVector();

    const plan = await planOf(semanticNodeSearchSql(1), nodeParams(vector, null));

    assert.match(
      plan,
      /Index Scan using embedding_hnsw_idx/,
      `semantic node search stopped using the HNSW index. Plan:\n${plan}`,
    );
    assert.doesNotMatch(
      plan,
      /Seq Scan on embedding/,
      `semantic node search is scanning every embedding row. Plan:\n${plan}`,
    );
  });

  it("an owner-scoped semantic node search still probes the index, with the owner joined inside", async () => {
    const vector = await sampleVector();

    // The owner filter is reached through node_revision → node INSIDE the
    // limited branch. That must not cost the ordered index path: the probe has
    // to stay an HNSW scan with pkey lookups on top, not a join that is sorted
    // afterwards — a Sort over the whole join is the filter-then-sort shape the
    // candidate CTE exists to avoid.
    const plan = await planOf(semanticNodeSearchSql(1), nodeParams(vector, SMALL_OWNER));

    assert.match(
      plan,
      /Index Scan using embedding_hnsw_idx/,
      `the owner-scoped probe lost the HNSW index. Plan:\n${plan}`,
    );
    assert.doesNotMatch(plan, /Seq Scan on embedding/, `owner-scoped probe scans every embedding row. Plan:\n${plan}`);
    assert.doesNotMatch(plan, /Hash Join|Merge Join/, `a non-streaming join sits between the probe and its limit. Plan:\n${plan}`);
  });

  it("least() over two vectors cannot use the index — the regression this guards", async () => {
    const vector = await sampleVector();

    // Documents WHY the candidate-CTE shape exists. If a future pgvector makes
    // this indexable, this test fails and the workaround can be simplified —
    // that is a good failure, not a bad one.
    const plan = await planOf(
      `select e.owner_id
       from embedding e
       where e.model = $2
       order by least(e.embedding <=> $1::vector, e.embedding <=> $1::vector)
       limit 10`,
      [vector, "m1"],
    );

    assert.doesNotMatch(
      plan,
      /Index Scan using embedding_hnsw_idx/,
      "least() became indexable — the candidate-CTE workaround in semanticSearch can now be simplified.\n" +
        `Plan:\n${plan}`,
    );
  });

  it("semantic text-unit search probes the index per vector, scoped or not", async () => {
    const vector = await sampleVector();

    for (const owner of [null, SMALL_OWNER]) {
      const plan = await planOf(SEMANTIC_UNIT_SEARCH_SQL, unitParams(vector, owner));
      assert.match(plan, /Index Scan using embedding_hnsw_idx/, `text-unit probe (owner ${owner}) lost the HNSW index. Plan:\n${plan}`);
      assert.doesNotMatch(
        plan,
        /Seq Scan on embedding/,
        `semantic text-unit search (owner ${owner}) is scanning every embedding row. Plan:\n${plan}`,
      );
    }
  });

  it("hnsw.iterative_scan is what lets a scoped probe fill its limit — the SET semanticSearch issues", async () => {
    const vector = await sampleVector();

    // Without iteration an HNSW scan yields at most hnsw.ef_search (40)
    // candidates and stops; every one of them is the large owner's (its
    // cluster is nearer the query), so the join filter starves the limit.
    // With iteration the scan keeps walking until the limit is met. Both runs
    // use the statements production runs, under the session settings
    // semanticSearch applies, on a table where the planner really chooses the
    // index (seqscan is off for this session).
    await probe.query(`set hnsw.iterative_scan = off`);
    const starved = await probe.query(semanticNodeSearchSql(1), nodeParams(vector, SMALL_OWNER));
    const starvedUnits = await probe.query(SEMANTIC_UNIT_SEARCH_SQL, unitParams(vector, SMALL_OWNER));
    await probe.query(`set hnsw.iterative_scan = relaxed_order`);
    const filled = await probe.query(semanticNodeSearchSql(1), nodeParams(vector, SMALL_OWNER));
    const filledUnits = await probe.query(SEMANTIC_UNIT_SEARCH_SQL, unitParams(vector, SMALL_OWNER));
    await probe.query(`reset hnsw.iterative_scan`);

    assert.ok(starved.rows.length < 10, `expected the un-iterated probe to starve, got ${starved.rows.length} rows`);
    assert.ok(starvedUnits.rows.length < 10, `expected the un-iterated unit probe to starve, got ${starvedUnits.rows.length} rows`);
    assert.equal(filled.rows.length, 10, "the iterated node probe did not fill its limit");
    assert.equal(filledUnits.rows.length, 10, "the iterated unit probe did not fill its limit");
    assert.ok(filled.rows.every((row) => Number(row.id) > ROWS - SMALL_OWNER_ROWS), "a large-owner row leaked into the scoped probe");
  });

  // The lexical arm. Each of these plans the statement pgStore actually runs,
  // with the parameters lexicalSearch / grep would bind for an unscoped call.

  // Computed vectors are served by the expression indexes, stored ones by the column indexes; both are planned.
  const fullTextIndex = {
    computed: { node: /node_search_idx/, revision: /revision_content_search_idx/, unit: /text_unit_search_idx/ },
    stored: { node: /node_search_tsv_idx/, revision: /node_revision_search_tsv_idx/, unit: /text_unit_search_tsv_idx/ },
  } satisfies Record<SearchVectors, Record<string, RegExp>>;
  const lexicalNodeParams = (tsquery: string): unknown[] => [
    "revision body 7", null, 10, "%revision body 7%", true, null, tsquery,
    ["revision", "body", "revision body", "revision body 7", "body 7"],
  ];

  for (const vectors of ["computed", "stored"] as const) {
    it(`lexical node search (${vectors} vectors) reaches node and node_revision through their GIN indexes`, async () => {
      const plan = await planOf(lexicalNodeSearchSql(vectors), lexicalNodeParams("'revis' & 'bodi' & '7'"));

      assert.doesNotMatch(
        plan,
        /Seq Scan on node_revision/,
        `lexical node search is scanning every revision (and recomputing its tsvector). Plan:\n${plan}`,
      );
      assert.doesNotMatch(plan, /Seq Scan on node\b/, `lexical node search is scanning every node. Plan:\n${plan}`);
      assert.match(plan, fullTextIndex[vectors].revision, `the revision full-text index is unused. Plan:\n${plan}`);
      assert.match(plan, /node_revision_content_trgm_idx/, `the revision trigram index is unused. Plan:\n${plan}`);
    });

    it(`lexical text-unit search (${vectors} vectors) reaches text_unit through its GIN indexes`, async () => {
      const plan = await planOf(lexicalUnitSearchSql(vectors), [10, "%unit 7%", true, null, "'unit' & '7'"]);

      assert.doesNotMatch(
        plan,
        /Seq Scan on text_unit/,
        `lexical text-unit search is scanning every text unit. Plan:\n${plan}`,
      );
      assert.match(plan, fullTextIndex[vectors].unit, `the text-unit full-text index is unused. Plan:\n${plan}`);
      assert.match(plan, /text_unit_text_trgm_idx/, `the text-unit trigram index is unused. Plan:\n${plan}`);
    });
  }

  it("grep over sources with a literal pattern is served by the trigram index", async () => {
    const literal = grepIndexLiteral("unit 7");
    assert.equal(literal, "unit 7");
    const plan = await planOf(grepUnitSql("~*", literal !== null), ["unit 7", 21, true, null, `%${literal}%`]);

    assert.doesNotMatch(
      plan,
      /Seq Scan on text_unit/,
      `grep is scanning every text unit for a literal pattern. Plan:\n${plan}`,
    );
    assert.match(plan, /text_unit_text_trgm_idx/, `grep is not using the text-unit trigram index. Plan:\n${plan}`);
  });

  it("grep over nodes with a literal pattern is served by the trigram indexes", async () => {
    const literal = grepIndexLiteral("body 7");
    const plan = await planOf(grepNodeSql("~*", literal !== null), ["body 7", 21, true, null, `%${literal}%`]);

    assert.doesNotMatch(
      plan,
      /Seq Scan on node_revision/,
      `grep is scanning every revision for a literal pattern. Plan:\n${plan}`,
    );
    assert.doesNotMatch(plan, /Seq Scan on node\b/, `grep is scanning every node. Plan:\n${plan}`);
    // With seqscan disabled the old OR-across-the-join shape hides behind a
    // full Index Scan of node_revision_pkey feeding a hash join — no "Seq Scan"
    // in the text, every revision still read. Only the positive check catches it.
    assert.match(plan, /node_revision_content_trgm_idx/, `grep is not using the revision trigram index. Plan:\n${plan}`);
  });

  it("JSONB @> metadata predicates on node and source are served by their GIN indexes", async () => {
    const metadataJson = JSON.stringify({ project: "alpha" });
    const nodePlan = await planOf(`select id from node where metadata @> $1::jsonb`, [metadataJson]);
    assert.match(nodePlan, /node_metadata_gin_idx/, `node metadata @> stopped using node_metadata_gin_idx. Plan:\n${nodePlan}`);
    assert.doesNotMatch(nodePlan, /Seq Scan on node\b/, `node metadata @> scanned every node. Plan:\n${nodePlan}`);

    const sourcePlan = await planOf(`select id from source where metadata @> $1::jsonb`, [metadataJson]);
    assert.match(sourcePlan, /source_metadata_gin_idx/, `source metadata @> stopped using source_metadata_gin_idx. Plan:\n${sourcePlan}`);
    assert.doesNotMatch(sourcePlan, /Seq Scan on source\b/, `source metadata @> scanned every source. Plan:\n${sourcePlan}`);
  });

  it("metadata-filtered semantic, lexical, and grep queries keep their index paths", async () => {
    const vector = await sampleVector();
    const metadataJson = JSON.stringify({ project: "alpha" });

    // Semantic node & unit arms keep the HNSW index when filtering by JSONB metadata inside the probe.
    const semNodePlan = await planOf(
      semanticNodeSearchSql(1, undefined, true),
      [...nodeParams(vector, SMALL_OWNER), metadataJson],
    );
    assert.match(semNodePlan, /Index Scan using embedding_hnsw_idx/, `filtered semantic node probe lost HNSW index. Plan:\n${semNodePlan}`);
    assert.doesNotMatch(semNodePlan, /Seq Scan on embedding/, `filtered semantic node probe scans embedding. Plan:\n${semNodePlan}`);

    const semUnitPlan = await planOf(
      semanticUnitSearchSql(undefined, true),
      [...unitParams(vector, SMALL_OWNER), metadataJson],
    );
    assert.match(semUnitPlan, /Index Scan using embedding_hnsw_idx/, `filtered semantic unit probe lost HNSW index. Plan:\n${semUnitPlan}`);
    assert.doesNotMatch(semUnitPlan, /Seq Scan on embedding/, `filtered semantic unit probe scans embedding. Plan:\n${semUnitPlan}`);

    // Lexical node & unit arms keep their GIN full-text and trigram indexes when metadata-filtered.
    const lexNodePlan = await planOf(
      lexicalNodeSearchSql("computed", true),
      [...lexicalNodeParams("'revis' & 'bodi' & '7'"), metadataJson],
    );
    assert.doesNotMatch(lexNodePlan, /Seq Scan on node_revision/, `filtered lexical node search scans revisions. Plan:\n${lexNodePlan}`);
    assert.doesNotMatch(lexNodePlan, /Seq Scan on node\b/, `filtered lexical node search scans nodes. Plan:\n${lexNodePlan}`);
    assert.match(lexNodePlan, /revision_content_search_idx/, `filtered lexical node search lost revision FTS index. Plan:\n${lexNodePlan}`);

    const lexUnitPlan = await planOf(
      lexicalUnitSearchSql("computed", true),
      [10, "%unit 7%", true, null, "'unit' & '7'", metadataJson],
    );
    assert.doesNotMatch(lexUnitPlan, /Seq Scan on text_unit/, `filtered lexical unit search scans text_unit. Plan:\n${lexUnitPlan}`);
    assert.doesNotMatch(lexUnitPlan, /Seq Scan on source\b/, `filtered lexical unit search scans source. Plan:\n${lexUnitPlan}`);
    assert.match(lexUnitPlan, /text_unit_search_idx|source_metadata_gin_idx/, `filtered lexical unit search lost FTS/metadata index. Plan:\n${lexUnitPlan}`);

    // Grep node & unit arms keep trigram indexes when metadata-filtered.
    const grepNodePlan = await planOf(
      grepNodeSql("~*", true, true),
      ["body 7", 21, true, null, "%body 7%", metadataJson],
    );
    assert.doesNotMatch(grepNodePlan, /Seq Scan on node_revision/, `filtered grepNodeSql scans revisions. Plan:\n${grepNodePlan}`);
    assert.match(grepNodePlan, /node_revision_content_trgm_idx/, `filtered grepNodeSql lost revision trigram index. Plan:\n${grepNodePlan}`);

    const grepUnitPlan = await planOf(
      grepUnitSql("~*", true, true),
      ["unit 7", 21, true, null, "%unit 7%", metadataJson],
    );
    assert.doesNotMatch(grepUnitPlan, /Seq Scan on text_unit/, `filtered grepUnitSql scans text_unit. Plan:\n${grepUnitPlan}`);
    assert.match(grepUnitPlan, /text_unit_text_trgm_idx/, `filtered grepUnitSql lost text_unit trigram index. Plan:\n${grepUnitPlan}`);
  });

  // The refresh job's chunk backlog ran in production at 8.2 s mean (116 s max)
  // for the select and 2 s for the count: both anti-joined every chunk, reading
  // the whole ~350 MB text_chunk heap, to find a few hundred waiting rows.
  it("the chunk embedding backlog count and select reach text_chunk through the stamp index", async () => {
    for (const [name, sql, params] of [
      ["count", TEXT_CHUNK_BACKLOG_COUNT_SQL, ["m1", null]],
      ["select", TEXT_CHUNK_BACKLOG_SQL, ["m1", 256, null]],
    ] as const) {
      const plan = await planOf(sql, [...params]);
      assert.match(plan, /text_chunk_embedded_under_idx/, `the backlog ${name} walks every chunk instead of the stamp index. Plan:\n${plan}`);
      assert.doesNotMatch(plan, /Seq Scan on text_chunk/, `the backlog ${name} scans every chunk. Plan:\n${plan}`);
    }
  });

  it("stamping already-embedded chunks reaches text_chunk through the stamp index", async () => {
    const plan = await planOf(STAMP_EMBEDDED_TEXT_CHUNKS_SQL, ["m1", null, 20_000]);
    assert.match(plan, /text_chunk_embedded_under_idx/, `the stamp walks every chunk. Plan:\n${plan}`);
    assert.doesNotMatch(plan, /Seq Scan on text_chunk/, `the stamp scans every chunk. Plan:\n${plan}`);
  });

  it("a quote lookup given a source or a unit can plan on that index under a generic plan", async () => {
    // Production ids are uuids, unlike the int fixture above, so this case gets
    // its own text_unit in a separate schema.
    await probe.query(`
      create schema quote_plan;
      create table quote_plan.text_unit (
        id uuid primary key, source_id uuid not null, ordinal int not null, section_path text[], char_start int,
        char_end int, text text not null, content_sha256 text not null, owner_id uuid,
        created_at timestamptz not null default now()
      );
      insert into quote_plan.text_unit (id, source_id, ordinal, text, content_sha256, owner_id)
        select gen_random_uuid(), ('00000000-0000-0000-0000-' || lpad((g / 10)::text, 12, '0'))::uuid, g % 10,
               'unit ' || g || ' carries a whole sentence of prose', 'sha' || g, '${SMALL_OWNER}'::uuid
        from generate_series(1, ${ROWS}) g;
      create index text_unit_source_idx on quote_plan.text_unit(source_id, ordinal);
      create index text_unit_text_trgm_idx on quote_plan.text_unit using gin (text gin_trgm_ops);
      create index text_unit_search_idx on quote_plan.text_unit using gin(to_tsvector('english', text));
      analyze quote_plan.text_unit;
    `);

    // Record the statements resolveTextQuote sends; returning no rows makes it
    // run the fuzzy fallback too.
    const store = new PgGraphStore({ connectionString: databaseUrl as string, reconcileJudge: null, reranker: null, embeddings: null });
    const sent: string[] = [];
    const real = (store as unknown as { pool: pg.Pool }).pool;
    (store as unknown as { pool: unknown }).pool = {
      query: async (sql: string) => {
        // The stored-vector readiness check is not a quote lookup; answering it empty keeps computed vectors.
        if (sql !== SEARCH_VECTORS_FILLED_SQL) sent.push(sql);
        return { rows: [] };
      },
    };
    await real.end();

    const context = { ownerId: SMALL_OWNER };
    const sourceId = "00000000-0000-0000-0000-000000000007";
    const textUnitId = "00000000-0000-0000-0000-0000000000aa";
    const cases = [
      { input: { quote: "carries a whole sentence", sourceId }, index: /text_unit_source_idx/ },
      { input: { quote: "carries a whole sentence", textUnitId }, index: /text_unit_pkey/ },
    ];
    try {
      await probe.query(`set search_path = quote_plan, public`);
      await probe.query(`set enable_seqscan = off`);
      for (const { input, index } of cases) {
        sent.length = 0;
        await store.resolveTextQuote(input, context);
        assert.equal(sent.length, 2, "expected the exact lookup and its fuzzy fallback");
        for (const sql of sent) {
          // The plan a reused prepared statement gets, with the parameters unknown.
          const explained = await probe.query(`explain (generic_plan, costs off) ${sql}`);
          const plan = explained.rows.map((row) => String(row["QUERY PLAN"])).join("\n");
          // A BitmapAnd with the text index is fine; what regressed is having no path to this index at all.
          assert.match(plan, index, `a quote lookup given ${Object.keys(input)[1]} cannot use its index. Plan:\n${plan}`);
        }
      }
    } finally {
      await probe.query(`reset search_path`);
    }
  });

  it("grepIndexLiteral only extracts a run every match must contain", () => {
    // Pure literals and regex-free runs come through whole.
    assert.equal(grepIndexLiteral("wedding venue"), "wedding venue");
    assert.equal(grepIndexLiteral("wedding.*venue"), "wedding");
    // A quantifier makes its preceding character optional: it cannot be relied on.
    assert.equal(grepIndexLiteral("colou?r"), "colo");
    assert.equal(grepIndexLiteral("ab*cdef"), "cdef");
    assert.equal(grepIndexLiteral("ab{0,2}cdef"), "cdef");
    // `+` keeps its character (at least one occurrence is required).
    assert.equal(grepIndexLiteral("abc+d"), "abc");
    // Alternation, groups, classes and escapes are ambiguous; give up.
    assert.equal(grepIndexLiteral("wedding|venue"), null);
    assert.equal(grepIndexLiteral("(wedding)"), null);
    assert.equal(grepIndexLiteral("[wedding]"), null);
    assert.equal(grepIndexLiteral("wed\\.ding"), null);
    // Fewer than three literal characters cannot be served by a trigram index.
    assert.equal(grepIndexLiteral("ab"), null);
    assert.equal(grepIndexLiteral("a.b.c"), null);
    assert.equal(grepIndexLiteral(""), null);
  });

  // These write to the fixture (backfill, trigger checks), so they run last.
  it("stored vectors return the same rows and ranks as computed ones once the backfill is done", async () => {
    const unitParams = [10, "%unit 7%", true, null, "'unit' | '7'"];
    const nodeParams = lexicalNodeParams("'revis' | 'bodi' | '7'");
    const rows = async (sql: string, params: unknown[]) =>
      (await probe.query(sql, params)).rows.map((row) => `${row.id}:${row.rank}`);
    const filled = async () => (await probe.query(SEARCH_VECTORS_FILLED_SQL)).rows[0]?.filled;
    await probe.query(`reset enable_seqscan; reset enable_hashjoin; reset enable_mergejoin`);
    assert.equal(await filled(), false, "rows written before the triggers must read as not yet backfilled");

    // What scripts/backfillSearchVectors.ts writes.
    await probe.query(`
      update text_unit set search_tsv = to_tsvector('english', text);
      update node set search_tsv = to_tsvector('english', coalesce(title, '') || ' ' || coalesce(summary, ''));
      update node_revision set search_tsv = to_tsvector('english', coalesce(content, ''));
      analyze text_unit; analyze node; analyze node_revision;
    `);
    assert.equal(await filled(), true);

    const computedUnits = await rows(lexicalUnitSearchSql("computed"), unitParams);
    const computedNodes = await rows(lexicalNodeSearchSql("computed"), nodeParams);
    assert.ok(computedUnits.length > 0 && computedNodes.length > 0, "the fixture query matched nothing, so the comparison proves nothing");
    assert.deepEqual(await rows(lexicalUnitSearchSql("stored"), unitParams), computedUnits);
    assert.deepEqual(await rows(lexicalNodeSearchSql("stored"), nodeParams), computedNodes);
  });

  it("the backfill-complete probe is answered from the partial null indexes", async () => {
    const plan = await planOf(SEARCH_VECTORS_FILLED_SQL, []);
    for (const index of ["text_unit_search_tsv_null_idx", "node_search_tsv_null_idx", "node_revision_search_tsv_null_idx"]) {
      assert.match(plan, new RegExp(index), `the probe does not use ${index}. Plan:\n${plan}`);
    }
  });

  it("the search_tsv triggers fill new and edited rows with the indexed expression", async () => {
    await probe.query(`insert into text_unit (id, source_id, ordinal, text, content_sha256) values (${ROWS + 1}, 1, 1, 'Weddings were attended', 'x')`);
    await probe.query(`update node set summary = 'renamed weddings' where id = 1`);
    const { rows } = await probe.query(`
      select (select search_tsv = to_tsvector('english', text) from text_unit where id = ${ROWS + 1}) as unit,
             (select search_tsv = to_tsvector('english', coalesce(title, '') || ' ' || coalesce(summary, '')) from node where id = 1) as node`);
    assert.deepEqual(rows[0], { unit: true, node: true });
  });
});
