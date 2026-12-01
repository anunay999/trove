// Fills search_tsv (migration 028) for older rows in short pk-ordered batches; safe on a live database and to rerun.
// Usage: DATABASE_URL=... npm run db:backfill:search -- [--batch=2000]   (built image: node dist/scripts/backfillSearchVectors.js)
try {
  process.loadEnvFile(new URL("../.env", import.meta.url).pathname);
} catch {
  // .env is optional; real environment variables always win.
}

import pg from "pg";

// Must match the triggers in db/migrations/028_stored_search_vectors.sql.
const TABLES = [
  ["node", "to_tsvector('english', coalesce(t.title, '') || ' ' || coalesce(t.summary, ''))"],
  ["node_revision", "to_tsvector('english', coalesce(t.content, ''))"],
  ["text_unit", "to_tsvector('english', t.text)"],
] as const;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required.");
const batchArg = process.argv.find((arg) => arg.startsWith("--batch="));
const batchSize = batchArg ? Number(batchArg.slice("--batch=".length)) : 2000;
if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error(`invalid --batch: ${batchArg}`);

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();
try {
  for (const [table, vector] of TABLES) {
    const started = Date.now();
    let after = "00000000-0000-0000-0000-000000000000";
    let filled = 0;
    for (;;) {
      const { rows } = await client.query(
        `with batch as (select id from ${table} where id > $1::uuid order by id limit $2),
              filled as (
                update ${table} t set search_tsv = ${vector}
                from batch where t.id = batch.id and t.search_tsv is null
                returning 1
              )
         select (select id::text from batch order by id desc limit 1) as last_id, (select count(*)::int from filled) as filled`,
        [after, batchSize],
      );
      const lastId = rows[0]?.last_id as string | null;
      if (!lastId) break;
      after = lastId;
      filled += Number(rows[0]?.filled ?? 0);
    }
    console.log(`${table}: filled ${filled} rows in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
} finally {
  await client.end();
}
