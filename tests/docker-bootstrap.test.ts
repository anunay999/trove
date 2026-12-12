import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  MIGRATION_LOCK_KEY,
  runStartupMigrations,
  SKIP_MIGRATIONS_MESSAGE,
  type StartupMigrationClient,
} from "../scripts/applyMigrations.js";
import type { MigrationSummary } from "../src/migrate.js";

type RecordedQuery = { text: string; values?: unknown[] };

function makeMockClient(options: {
  actorReg: string | null;
  failOnSchema?: boolean;
}): {
  client: StartupMigrationClient;
  events: string[];
  queries: RecordedQuery[];
} {
  const events: string[] = [];
  const queries: RecordedQuery[] = [];

  const client: StartupMigrationClient = {
    async connect() {
      events.push("connect");
    },
    async end() {
      events.push("end");
    },
    async query(text: string, values?: unknown[]) {
      queries.push(values === undefined ? { text } : { text, values });
      const normalized = text.trim().toLowerCase();
      if (normalized === "begin" || normalized === "commit" || normalized === "rollback") {
        events.push(normalized);
        return { rows: [] };
      }
      if (normalized.includes("pg_advisory_xact_lock")) {
        events.push("lock");
        return { rows: [] };
      }
      if (normalized.includes("to_regclass('public.actor')")) {
        events.push("check_actor");
        return { rows: [{ reg: options.actorReg }] };
      }
      events.push("schema_sql");
      if (options.failOnSchema) {
        throw new Error("simulated schema failure");
      }
      return { rows: [] };
    },
  };

  return { client, events, queries };
}

describe("docker startup migrations bootstrap", () => {
  it("skips cleanly when TROVE_STORE=memory even if DATABASE_URL is set", async () => {
    const logs: string[] = [];
    let clientCreated = false;
    let migrationsCalled = false;

    const result = await runStartupMigrations({
      env: {
        TROVE_STORE: "memory",
        DATABASE_URL: "postgres://trove:trove@localhost:5432/trove",
      },
      log: (msg) => logs.push(msg),
      createClient: () => {
        clientCreated = true;
        throw new Error("should not connect in memory mode");
      },
      applyMigrationsFn: async () => {
        migrationsCalled = true;
        return { applied: [], skipped: [] };
      },
    });

    assert.deepEqual(result, {
      skipped: true,
      reason: "memory_or_no_database_url",
      bootstrappedSchema: false,
      summary: null,
    });
    assert.equal(clientCreated, false);
    assert.equal(migrationsCalled, false);
    assert.deepEqual(logs, [SKIP_MIGRATIONS_MESSAGE]);
  });

  it("skips cleanly when DATABASE_URL is missing or whitespace-only", async () => {
    for (const env of [{}, { DATABASE_URL: "" }, { DATABASE_URL: "   " }]) {
      const logs: string[] = [];
      let clientCreated = false;

      const result = await runStartupMigrations({
        env,
        log: (msg) => logs.push(msg),
        createClient: () => {
          clientCreated = true;
          throw new Error("should not connect without DATABASE_URL");
        },
      });

      assert.equal(result.skipped, true);
      assert.equal(result.bootstrappedSchema, false);
      assert.equal(result.summary, null);
      assert.equal(clientCreated, false);
      assert.deepEqual(logs, [SKIP_MIGRATIONS_MESSAGE]);
    }
  });

  it("bootstraps db/schema.sql under advisory lock before running migrations on an empty DB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trove-docker-bootstrap-"));
    const schemaPath = join(dir, "schema.sql");
    const schemaSql = "create table actor (id uuid primary key);\n";
    await writeFile(schemaPath, schemaSql, "utf8");

    try {
      const { client, events, queries } = makeMockClient({ actorReg: null });
      const logs: string[] = [];
      const expectedSummary: MigrationSummary = {
        applied: ["001_actor_attribution.sql"],
        skipped: [],
      };
      let capturedUrl: string | null = null;
      let capturedMigrationsDir: string | null = null;

      const result = await runStartupMigrations({
        env: { DATABASE_URL: "postgres://trove:trove@postgres:5432/trove" },
        schemaPath,
        migrationsDir: "/fake/db/migrations",
        log: (msg) => logs.push(msg),
        createClient: (url) => {
          capturedUrl = url;
          return client;
        },
        applyMigrationsFn: async (passedClient, migrationsDir) => {
          assert.equal(passedClient, client);
          capturedMigrationsDir = migrationsDir;
          events.push("apply_migrations");
          return expectedSummary;
        },
      });

      assert.equal(capturedUrl, "postgres://trove:trove@postgres:5432/trove");
      assert.equal(capturedMigrationsDir, "/fake/db/migrations");
      assert.deepEqual(result, {
        skipped: false,
        bootstrappedSchema: true,
        summary: expectedSummary,
      });
      assert.deepEqual(events, [
        "connect",
        "begin",
        "lock",
        "check_actor",
        "schema_sql",
        "commit",
        "apply_migrations",
        "end",
      ]);

      const lockQuery = queries.find((q) => q.text.toLowerCase().includes("pg_advisory_xact_lock"));
      assert.deepEqual(lockQuery?.values, [MIGRATION_LOCK_KEY]);

      const schemaQuery = queries.find((q) => q.text === schemaSql);
      assert.ok(schemaQuery, "expected schema.sql contents to be executed");
      assert.ok(logs.some((line) => line.includes("Bootstrapped base schema")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips db/schema.sql when public.actor already exists", async () => {
    const { client, events, queries } = makeMockClient({ actorReg: "actor" });
    const logs: string[] = [];
    const expectedSummary: MigrationSummary = {
      applied: [],
      skipped: ["001_actor_attribution.sql"],
    };

    const result = await runStartupMigrations({
      env: { DATABASE_URL: "postgres://trove:trove@postgres:5432/trove" },
      schemaPath: "/nonexistent/should-not-be-read/schema.sql",
      migrationsDir: "/fake/db/migrations",
      log: (msg) => logs.push(msg),
      createClient: () => client,
      applyMigrationsFn: async () => {
        events.push("apply_migrations");
        return expectedSummary;
      },
    });

    assert.deepEqual(result, {
      skipped: false,
      bootstrappedSchema: false,
      summary: expectedSummary,
    });
    assert.deepEqual(events, [
      "connect",
      "begin",
      "lock",
      "check_actor",
      "commit",
      "apply_migrations",
      "end",
    ]);
    assert.equal(
      queries.some((q) => q.text.toLowerCase().includes("create table")),
      false,
    );
    assert.equal(
      logs.some((line) => line.includes("Bootstrapped base schema")),
      false,
    );
  });

  it("rolls back and closes the client if schema bootstrap fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trove-docker-bootstrap-fail-"));
    const schemaPath = join(dir, "schema.sql");
    await writeFile(schemaPath, "create table actor (id uuid);\n", "utf8");

    try {
      const { client, events } = makeMockClient({ actorReg: null, failOnSchema: true });
      let migrationsCalled = false;

      await assert.rejects(
        () =>
          runStartupMigrations({
            env: { DATABASE_URL: "postgres://trove:trove@postgres:5432/trove" },
            schemaPath,
            log: () => {},
            createClient: () => client,
            applyMigrationsFn: async () => {
              migrationsCalled = true;
              return { applied: [], skipped: [] };
            },
          }),
        /simulated schema failure/,
      );

      assert.equal(migrationsCalled, false);
      assert.deepEqual(events, [
        "connect",
        "begin",
        "lock",
        "check_actor",
        "schema_sql",
        "rollback",
        "end",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves the repo's db/schema.sql by default on a fresh DB", async () => {
    const { client, queries } = makeMockClient({ actorReg: null });

    const result = await runStartupMigrations({
      env: { DATABASE_URL: "postgres://trove:trove@postgres:5432/trove" },
      log: () => {},
      createClient: () => client,
      applyMigrationsFn: async () => ({ applied: [], skipped: [] }),
    });

    assert.equal(result.skipped, false);
    assert.equal(result.bootstrappedSchema, true);
    assert.ok(
      queries.some((q) => q.text.includes("create table actor")),
      "expected real db/schema.sql to be read and executed",
    );
  });
});
