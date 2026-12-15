import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations, type MigrationClient, type MigrationSummary } from "../src/migrate.js";

const { Client } = pg;

/** Same advisory-lock key used by src/migrate.ts ("trove"). */
export const MIGRATION_LOCK_KEY = 0x74726f7665;

export const SKIP_MIGRATIONS_MESSAGE =
  "[trove] Skipping DB migrations (memory store / no DATABASE_URL)";

export type StartupMigrationClient = MigrationClient & {
  connect?: () => Promise<void>;
  end?: () => Promise<void>;
};

export type StartupMigrationOptions = {
  env?: NodeJS.ProcessEnv;
  schemaPath?: string;
  migrationsDir?: string;
  log?: (message: string) => void;
  /** Optional client factory for unit testing without a live Postgres instance. */
  createClient?: (connectionString: string) => StartupMigrationClient;
  /** Optional migration runner override for unit testing. */
  applyMigrationsFn?: typeof applyMigrations;
};

export type StartupMigrationResult =
  | {
      skipped: true;
      reason: "memory_or_no_database_url";
      bootstrappedSchema: false;
      summary: null;
    }
  | {
      skipped: false;
      bootstrappedSchema: boolean;
      summary: MigrationSummary;
    };

/**
 * Container/startup migration entry point.
 *
 * 1. In memory mode (`TROVE_STORE=memory`) or when `DATABASE_URL` is unset/blank,
 *    skips cleanly without throwing so zero-DB boot works out of the box.
 * 2. Against a fresh empty Postgres database (where `public.actor` does not exist
 *    yet), bootstraps `db/schema.sql` under the migration advisory lock inside a
 *    transaction before running the ledgered migrations in `db/migrations/`.
 */
export async function runStartupMigrations(
  options: StartupMigrationOptions = {},
): Promise<StartupMigrationResult> {
  const env = options.env ?? process.env;
  const log = options.log ?? console.log;
  const troveStore = env.TROVE_STORE?.trim();
  const databaseUrl = env.DATABASE_URL?.trim();

  if (troveStore === "memory" || !databaseUrl) {
    log(SKIP_MIGRATIONS_MESSAGE);
    return {
      skipped: true,
      reason: "memory_or_no_database_url",
      bootstrappedSchema: false,
      summary: null,
    };
  }

  // Relative to the working directory on purpose: the container runs the
  // compiled copy (dist/scripts/applyMigrations.js) from /app with db/ copied
  // beside dist/, so a module-relative path would point into dist/.
  const schemaPath = options.schemaPath ?? resolve("db/schema.sql");
  const migrationsDir = options.migrationsDir ?? resolve("db/migrations");
  const createClient =
    options.createClient ?? ((connectionString: string) => new Client({ connectionString }));
  const runMigrations = options.applyMigrationsFn ?? applyMigrations;

  const client = createClient(databaseUrl);
  if (client.connect) {
    await client.connect();
  }

  try {
    let bootstrappedSchema = false;
    await client.query("begin");
    try {
      await client.query("select pg_advisory_xact_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
      const check = await client.query("SELECT to_regclass('public.actor') AS reg");
      const reg = check.rows[0]?.reg ?? null;
      if (reg === null) {
        const schemaSql = await readFile(schemaPath, "utf8");
        await client.query(schemaSql);
        bootstrappedSchema = true;
        log(`[trove] Bootstrapped base schema from ${schemaPath}`);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }

    const summary = await runMigrations(client, migrationsDir, { log });
    return {
      skipped: false,
      bootstrappedSchema,
      summary,
    };
  } finally {
    if (client.end) {
      await client.end();
    }
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url);
  }
}

function loadOptionalEnvFile(): void {
  const candidates = [
    fileURLToPath(new URL("../.env", import.meta.url)),
    fileURLToPath(new URL("../../.env", import.meta.url)),
    resolve(process.cwd(), ".env"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      process.loadEnvFile(candidate);
    } catch {
      // .env is optional; real environment variables always win.
    }
    return;
  }
}

if (isDirectExecution()) {
  loadOptionalEnvFile();
  await runStartupMigrations();
}
