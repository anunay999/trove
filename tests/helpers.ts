import type { AuthContext } from "../src/auth.js";
import type { GraphChatModel } from "../src/chatModel.js";
import type { GraphEdge, GraphNode } from "../src/contracts.js";
import { createGraphStore } from "../src/createStore.js";
import type { GraphJob, GraphOperationContext, GraphStore } from "../src/graphCore.js";
import type { GraphJobResult } from "../src/jobResults.js";

export type WriteContext = {
  actorId: string;
  interfaceId: string;
  requestId: string;
};

/**
 * A store bound to a suite, with a deterministic write context and a shared
 * timestamp for building unique-but-stable fixture titles.
 *
 * By default this is the in-memory store; set DATABASE_URL (or TROVE_STORE=postgres)
 * to run the same suites against Postgres.
 */
export function suiteStore(name: string): {
  store: GraphStore;
  driver: "memory" | "postgres";
  context: WriteContext;
  stamp: number;
} {
  const { store, driver } = createGraphStore();
  const stamp = Date.now();
  return {
    store,
    driver,
    stamp,
    context: {
      actorId: `${name}-test`,
      interfaceId: `${name}-test`,
      requestId: `${name}-test-${stamp}`,
    },
  };
}

/** A store of the configured driver whose jobs run `runner` instead of their real work. */
export function storeWithJobRunner(runner: (job: GraphJob) => unknown): GraphStore {
  return createGraphStore({ jobRunner: async (_host, job) => (await runner(job)) as GraphJobResult }).store;
}

export async function closeStore(store: GraphStore): Promise<void> {
  if ("close" in store && typeof store.close === "function") {
    await store.close();
  }
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** True when a Postgres-backed store is configured. */
export function hasPostgres(): boolean {
  return Boolean(process.env.DATABASE_URL) && process.env.TROVE_STORE !== "memory";
}

/** Temporarily apply env vars for the duration of `run` (sync or async), restoring originals afterwards. */
export function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = (): void => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = run();
    if (result instanceof Promise) {
      return result.finally(restore) as T;
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

let fixtureSeq = 0;

/** Build a deterministic GraphNode fixture for unit tests. */
export function makeNode(overrides: Partial<GraphNode> = {}): GraphNode {
  fixtureSeq += 1;
  const id = overrides.id ?? `00000000-0000-4000-8000-${String(fixtureSeq).padStart(12, "0")}`;
  return {
    id,
    type: "claim",
    slug: `node-${fixtureSeq}`,
    title: `Node ${fixtureSeq}`,
    summary: null,
    content: null,
    revisionId: overrides.revisionId ?? id,
    updatedAt: "2026-11-10T00:00:00.000Z",
    accessCount: 0,
    lastAccessedAt: null,
    ...overrides,
  };
}

/** Build a deterministic GraphEdge fixture, accepting either an overrides object or `(from, to, predicate?, overridesOrRecordedAt?)`. */
export function makeEdge(
  overrides: Partial<GraphEdge> & Pick<GraphEdge, "fromNodeId" | "toNodeId">,
): GraphEdge;
export function makeEdge(
  from: GraphNode | string,
  to: GraphNode | string,
  predicate?: string,
  overrides?: Partial<GraphEdge> | string,
): GraphEdge;
export function makeEdge(
  fromOrOverrides: (Partial<GraphEdge> & Pick<GraphEdge, "fromNodeId" | "toNodeId">) | GraphNode | string,
  to?: GraphNode | string,
  predicate = "relates_to",
  overridesOrRecordedAt?: Partial<GraphEdge> | string,
): GraphEdge {
  fixtureSeq += 1;
  const base: Omit<GraphEdge, "fromNodeId" | "toNodeId"> = {
    id: `10000000-0000-4000-8000-${String(fixtureSeq).padStart(12, "0")}`,
    predicate: "relates_to",
    weight: 1,
    recordedAt: "2026-11-10T00:00:00.000Z",
    validFrom: "2026-11-10T00:00:00.000Z",
    validUntil: null,
    expiredAt: null,
    invalidatedBy: null,
    invalidationReason: null,
  };
  if (typeof fromOrOverrides === "object" && "fromNodeId" in fromOrOverrides) {
    return { ...base, ...fromOrOverrides };
  }
  const fromNodeId = typeof fromOrOverrides === "string" ? fromOrOverrides : fromOrOverrides.id;
  const toNodeId = typeof to === "string" ? to : (to as GraphNode).id;
  const extra: Partial<GraphEdge> = typeof overridesOrRecordedAt === "string"
    ? { recordedAt: overridesOrRecordedAt, validFrom: overridesOrRecordedAt }
    : (overridesOrRecordedAt ?? {});
  return {
    ...base,
    fromNodeId,
    toNodeId,
    predicate,
    ...extra,
  };
}

/** Build an AuthContext fixture for route/service/MCP unit tests. */
export function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  const ownerId = overrides.ownerId ?? "owner-test";
  return {
    actorId: `actor-${ownerId}`,
    scopes: ["graph:read", "graph:write", "graph:write:capture", "graph:write:update", "graph:write:link", "graph:write:ingest"],
    mode: "token",
    interfaceId: "test",
    requestId: `req-${ownerId}`,
    ownerId,
    ...overrides,
  };
}

/** Drain pending jobs from `store`, optionally restricting to matching jobs. */
export async function drainJobs(
  store: GraphStore,
  options: { limit?: number; context?: GraphOperationContext; filter?: (job: GraphJob) => boolean } = {},
): Promise<number> {
  const limit = options.limit ?? 200;
  let ran = 0;
  for (let index = 0; index < limit; index += 1) {
    const pending = await store.jobs({ status: "pending", limit: options.filter ? 100 : 1 });
    const next = options.filter ? pending.find(options.filter) : pending[0];
    if (!next) break;
    await store.runJob({ jobId: next.id }, options.context);
    ran += 1;
  }
  return ran;
}

/** Run a single parameterized SQL query against a Postgres test database. */
export async function pgQuery<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
  connectionString = process.env.DATABASE_URL,
): Promise<T[]> {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return (await client.query(text, params)).rows as T[];
  } finally {
    await client.end();
  }
}

/** Insert an active app_user row for Postgres owner-scoped tests and return its UUID. */
export async function insertOwner(
  email: string,
  connectionString = process.env.DATABASE_URL,
): Promise<string> {
  const rows = await pgQuery<{ id: string }>(
    "insert into app_user (clerk_user_id, email, status) values ($1, $2, 'active') returning id",
    [`test-${email}`, email],
    connectionString,
  );
  return String(rows[0]!.id);
}

/** A GraphChatModel stub that yields fixed text chunks in order. */
export function scriptedModel(chunks: string[], name = "fake-chat"): GraphChatModel {
  return {
    name,
    async *stream() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

/**
 * Give the calling suite its own freshly-migrated database.
 *
 * `node:test` runs files in PARALLEL against one DATABASE_URL, and the job queue
 * is global: maintenance jobs share dedupe keys (`maintenance:<kind>`), and
 * `runJob({})` claims whichever job is next rather than yours. Any suite that
 * asserts on queue state is therefore racing every other suite that writes —
 * observed failure modes include "expected pending maintenance jobs before the
 * worker starts" (a sibling's pending job absorbed this suite's enqueue) and
 * "runs an enqueued job to success" (runJob claimed a sibling's job instead).
 *
 * Isolating per file removes the shared queue entirely, and makes the suite
 * idempotent across repeated runs into the bargain.
 *
 * Call at module top level, BEFORE suiteStore(), and only under hasPostgres().
 */
export async function isolateDatabase(suiteName: string): Promise<void> {
  if (!hasPostgres()) return;
  const baseUrl = process.env.DATABASE_URL as string;
  // TROVE_TEST_DB_PREFIX lets several checkouts (worktrees, parallel CI jobs)
  // share one Postgres without dropping each other's suite databases.
  const prefix = (process.env.TROVE_TEST_DB_PREFIX ?? "").replace(/[^a-z0-9_]+/gi, "_").toLowerCase();
  const dbName = `trove_${prefix}${suiteName.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}_test`;

  const { default: pg } = await import("pg");
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { applyMigrations } = await import("../src/migrate.js");

  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  try {
    // `with (force)` terminates stragglers from an interrupted previous run.
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.query(`create database ${dbName}`);
  } finally {
    await admin.end();
  }

  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query(await readFile(new URL("../db/schema.sql", import.meta.url), "utf8"));
    await applyMigrations(client, fileURLToPath(new URL("../db/migrations/", import.meta.url)));
  } finally {
    await client.end();
  }

  process.env.DATABASE_URL = url.toString();
}
