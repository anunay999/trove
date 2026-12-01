/**
 * Find or scrub secrets stored in a Trove database. Locations only, never values.
 *
 *   npm run secrets -- scan   [--owner <uuid>] [--json]
 *   npm run secrets -- redact [--owner <uuid>]            # dry run: what would change
 *   npm run secrets -- redact [--owner <uuid>] --apply    # one transaction
 *
 * Needs DATABASE_URL, so it is admin-only by construction. Take a backup
 * before --apply: a redaction is the one write in Trove that removes text.
 */
import pg from "pg";
import { sweepSecrets } from "../src/secretScan.js";

const [command, ...rest] = process.argv.slice(2);
const flag = (name: string): boolean => rest.includes(name);
const value = (name: string): string | undefined => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
};

if (command !== "scan" && command !== "redact") {
  console.error("usage: secrets scan|redact [--owner <uuid>] [--apply] [--json]");
  process.exit(2);
}
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is required.");
  process.exit(2);
}

const pool = new pg.Pool({ connectionString });
try {
  const apply = command === "redact" && flag("--apply");
  const ownerId = value("--owner");
  const sweep = await sweepSecrets(pool, { apply, ...(ownerId ? { ownerId } : {}) });
  if (flag("--json")) {
    console.log(JSON.stringify(sweep, null, 2));
  } else {
    for (const location of sweep.locations) {
      const anchor = location.nodeId ? ` node=${location.nodeId}` : location.sourceId ? ` source=${location.sourceId}` : "";
      console.log(`${location.table}:${location.id} ${location.field} [${location.start}-${location.end}) ${location.label}${anchor}`);
    }
    const verb = command === "scan" ? "found" : apply ? "redacted" : "would redact (dry run; pass --apply)";
    console.log(`\n${sweep.locations.length} likely secret(s) ${verb}; rows rewritten ${sweep.rowsRedacted}, embeddings dropped for re-embedding ${sweep.embeddingsDropped}.`);
  }
} finally {
  await pool.end();
}
