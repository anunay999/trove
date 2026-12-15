import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { ingest, remember } from "../src/agentOps.js";
import type { RememberInput } from "../src/contracts.js";
import { findSecrets, TeamSpaceError } from "../src/spaces.js";
import { redactionMarker, redactText, sweepSecrets } from "../src/secretScan.js";
import { suiteStore, closeStore, drainJobs, hasPostgres, isolateDatabase } from "./helpers.js";

process.env.TROVE_EMBEDDING_PROVIDER = "fake";
await isolateDatabase("secret-scan");

// Every value here is fake.
const SHAPES: Array<[label: string, text: string, value: string]> = [
  ["connection string with a password", "use postgresql://svc.reader:Zx81QWERtyuiop12AsdfGhjk@db.example.com:6432/app", "Zx81QWERtyuiop12AsdfGhjk"],
  ["bearer token", "curl -H 'Authorization: Bearer abcDEF0123456789ghiJKL0123456789'", "Bearer abcDEF0123456789ghiJKL0123456789"],
  ["private key", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----"],
  ["Stripe secret key", "STRIPE=sk_test_abcdefghijklmnop1234", "sk_test_abcdefghijklmnop1234"],
  ["AWS access key", "key id ASIAABCDEFGHIJKLMNOP here", "ASIAABCDEFGHIJKLMNOP"],
  ["JSON web token", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk"],
];

describe("secret detection", () => {
  for (const [label, text, value] of SHAPES) {
    it(`locates a ${label} without quoting it`, () => {
      const found = findSecrets(text);
      assert.equal(found.length, 1, JSON.stringify(found));
      assert.equal(found[0]!.label, label);
      assert.equal(text.slice(found[0]!.start, found[0]!.end), value, "the span covers exactly the secret");
    });
  }

  it("leaves placeholders, local defaults and prose alone", () => {
    for (const text of [
      "Authorization: Bearer <your trove_ key>",
      "postgres://trove:trove@localhost:5433/trove",
      "the bearer token budget is 8000 tokens",
      "Rotate the API key monthly.",
    ]) assert.deepEqual(findSecrets(text), [], text);
  });
});

describe("remember and ingest refuse secrets", () => {
  const { store, context, stamp } = suiteStore("secrets");
  after(async () => {
    await closeStore(store);
  });

  it("refuses the write, names the kind, never echoes the value, and stores nothing", async () => {
    const value = "Zx81QWERtyuiop12AsdfGhjk";
    const title = `Prod replica access ${stamp}`;
    const summary = `Read with postgresql://ro.user:${value}@db.example.com:6432/app`;
    const refused = (error: unknown): boolean => {
      assert.ok(error instanceof TeamSpaceError, String(error));
      assert.equal(error.code, "secret_in_write");
      assert.match(error.message, /connection string with a password/);
      assert.ok(!error.message.includes(value), "the refusal must not repeat the secret");
      return true;
    };
    await assert.rejects(remember(store, { title, summary } as RememberInput, context), refused);
    await assert.rejects(ingest(store, { kind: "paste", title, contentText: summary, metadata: {} }, context), refused);
    const hits = await store.grep({ pattern: value, scope: "all", limit: 5, caseSensitive: false }, context);
    assert.equal(hits.matches.length, 0, "nothing from the refused writes was stored");
  });

  it("still saves the same note once the secret is removed", async () => {
    const saved = await remember(store, {
      title: `Prod replica access ${stamp} clean`,
      summary: "Read with the replica service entry in ~/.pg_service.conf; the password lives in ~/.pgpass.",
    } as RememberInput, context);
    assert.ok(saved.node.id);
  });
});

describe("redaction markers", () => {
  it("keep the span's length so char offsets stay valid", () => {
    for (const length of [4, 12, 24, 40]) assert.equal(redactionMarker(length, "2026-11-28").length, length);
    assert.equal(redactionMarker(40, "2026-11-28").startsWith("[secret removed 2026-11-28]"), true);
    const text = "dsn postgresql://ro.user:Zx81QWERtyuiop12AsdfGhjk@db.example.com/app end";
    const redacted = redactText(text, "2026-11-28");
    assert.equal(redacted.text.length, text.length);
    assert.ok(!redacted.text.includes("Zx81QWERtyuiop12AsdfGhjk"));
    assert.ok(redacted.text.includes("ro.user:[secret removed]********@db.example.com"), redacted.text);
  });
});

describe("secret scan and redaction over a database", { skip: hasPostgres() ? false : "requires Postgres" }, () => {
  let suite!: ReturnType<typeof suiteStore>;
  let pool!: pg.Pool;
  let value = "";
  let dsn = "";
  let nodeId = "";
  let sourceId = "";

  const everywhere = async (): Promise<number> => {
    const columns = await pool.query(
      `select table_name, column_name from information_schema.columns
       where table_schema = 'public' and data_type in ('text', 'jsonb', 'character varying')`,
    );
    let hits = 0;
    for (const { table_name: table, column_name: column } of columns.rows) {
      const found = await pool.query(`select count(*)::int as n from "${table}" where "${column}"::text like $1`, [`%${value}%`]);
      hits += found.rows[0].n;
    }
    return hits;
  };

  before(async () => {
    const { default: pgMod } = await import("pg");
    suite = suiteStore("secret-scan");
    pool = new pgMod.Pool({ connectionString: process.env.DATABASE_URL });
    const { store, context, stamp } = suite;
    // Fake, but shaped like the real one found in November.
    value = `Zx81QWERtyuiop12Asdf${String(stamp).slice(-6)}`;
    dsn = `postgresql://svc.reader:${value}@db.example.com:6432/app`;

    // Seeded the way older writes and imports got in: straight through the store.
    const ingested = await store.ingest({ kind: "paste", title: `Ops paste ${stamp}`, contentText: `# Access\n\nRead with ${dsn} only.\n\nOther notes.`, metadata: {} }, context);
    sourceId = ingested.source.id;
    const unit = ingested.textUnits.find((entry) => entry.text.includes(value))!;
    const node = await store.capture({
      title: `Replica access ${stamp}`,
      type: "claim",
      summary: `Use ${dsn} for reads.`,
      content: `Connect: ${dsn}`,
      evidence: [{ sourceId, textUnitId: unit.id, selector: { type: "TextQuoteSelector", exact: `Read with ${dsn} only.` } }],
      links: [],
    }, context);
    nodeId = node.id;
    await store.update({ nodeId, baseRevisionId: node.revisionId, summary: `Still ${dsn}, now via the pooler.` }, context);
    await drainJobs(store);
  });

  after(async () => {
    await pool?.end();
    if (suite) await closeStore(suite.store);
  });

  it("scan reports every location by table, row, field and span, never the value", async () => {
    assert.ok((await everywhere()) > 0, "fixture: the secret is stored");
    const sweep = await sweepSecrets(pool, { apply: false });
    const tables = new Set(sweep.locations.map((location) => location.table));
    // graph_event is swept too, but this version's events carry ids, not text.
    for (const table of ["node", "node_revision", "source", "text_unit", "annotation"]) {
      assert.ok(tables.has(table), `scan missed ${table}: ${[...tables].join(", ")}`);
    }
    assert.ok(sweep.locations.every((location) => location.label === "connection string with a password"));
    assert.ok(!JSON.stringify(sweep).includes(value), "the report must not contain the secret");
    assert.equal(sweep.rowsRedacted, 0);
  });

  it("a dry run changes nothing", async () => {
    const beforeCount = await everywhere();
    await sweepSecrets(pool, { apply: false });
    assert.equal(await everywhere(), beforeCount);
  });

  it("redact scrubs every copy, keeps offsets valid, drops derived embeddings, and is safe to rerun", async () => {
    const units = await pool.query("select id, length(text) as len from text_unit where source_id = $1 order by ordinal", [sourceId]);
    const embeddedBefore = await pool.query(
      "select count(*)::int as n from embedding where owner_table = 'node_revision' and owner_id in (select id from node_revision where node_id = $1)",
      [nodeId],
    );
    assert.ok(embeddedBefore.rows[0].n > 0, "fixture: the revision was embedded");

    const sweep = await sweepSecrets(pool, { apply: true, now: new Date("2026-11-28T00:00:00Z") });
    assert.ok(sweep.rowsRedacted > 0);
    assert.equal(await everywhere(), 0, "no text or jsonb column in any table still holds the secret");

    const unitsAfter = await pool.query("select id, length(text) as len from text_unit where source_id = $1 order by ordinal", [sourceId]);
    assert.deepEqual(unitsAfter.rows, units.rows, "same-length markers keep every unit's length");
    const spans = await pool.query(
      "select tu.text, substr(s.content_text, tu.char_start + 1, tu.char_end - tu.char_start) as slice from text_unit tu join source s on s.id = tu.source_id where s.id = $1",
      [sourceId],
    );
    for (const row of spans.rows) assert.equal(row.slice, row.text, "char offsets still slice the source to the unit");

    const read = await suite.store.read({ nodeId }, suite.context, { trackAccess: false });
    assert.match(read?.summary ?? "", /\[secret removed\]/);
    const embeddedAfter = await pool.query(
      "select count(*)::int as n from embedding where owner_table = 'node_revision' and owner_id in (select id from node_revision where node_id = $1)",
      [nodeId],
    );
    assert.equal(embeddedAfter.rows[0].n, 0, "vectors of the old text are dropped for re-embedding");

    const again = await sweepSecrets(pool, { apply: true });
    assert.deepEqual([again.locations.length, again.rowsRedacted], [0, 0], "a second run finds and changes nothing");
  });
});
