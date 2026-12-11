try {
  process.loadEnvFile(new URL("../.env", import.meta.url).pathname);
} catch {
  // .env is optional; real environment variables always win.
}

import pg from "pg";
import { runWeeklyDigests } from "../src/weeklyDigest.js";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const includeInactive = args.has("--include-inactive");

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required to run weekly digests.");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });

try {
  const summary = await runWeeklyDigests(pool, {
    dryRun,
    includeInactive,
    log: (message) => console.log(message),
  });
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await pool.end();
}
