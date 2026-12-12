import type pg from "pg";
import type { OwnerScope } from "../graphCore.js";
import { assertValidPgChannel } from "../pgNotify.js";

/** Postgres NOTIFY payloads are capped at 8000 bytes; keep ours comfortably below 7 KB. */
export const PG_NOTIFY_MAX_BYTES = 7_000;

const SQL_COLUMN_PATTERN = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i;

export type PgTransactionPool = Pick<pg.Pool, "connect">;

/**
 * Execute `fn` inside a single Postgres transaction on a checked-out PoolClient.
 * Commits on normal return, rolls back on error (without masking the original
 * error if rollback also fails), and always releases the client.
 */
export async function withTransaction<T>(
  pool: PgTransactionPool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      // Never mask the original failure when the connection is already broken.
    }
    throw error;
  } finally {
    client.release();
  }
}

export type OwnerFilterMode = "write" | "read";

export type OwnerFilterOptions = {
  /** Column expression (e.g. "owner_id" or "n.owner_id"). Takes precedence over `alias`. */
  column?: string;
  /** Optional table alias prefix (e.g. "n" -> "n.owner_id"). */
  alias?: string;
  /**
   * "write" (default): matches only `scope.ownerId`.
   * "read": matches `scope.readOwnerIds` (caller's space + shared team spaces).
   */
  mode?: OwnerFilterMode;
};

export type OwnerFilterClause = {
  /** Safe boolean SQL predicate ready for a WHERE / AND position. */
  sql: string;
  /** Positional parameters starting at `startParamIndex`. */
  params: unknown[];
  /** Next unused 1-based parameter index (`startParamIndex + params.length`). */
  nextParamIndex: number;
};

/**
 * Build a parameterized tenant/owner SQL predicate from an `OwnerScope`.
 *
 * - Unscoped (`!scope.scoped`): `{ sql: "true", params: [], nextParamIndex: startParamIndex }`
 * - Scoped write (`mode: "write"`): `owner_id = $N` (or `false` if ownerId is null — fail closed)
 * - Scoped read (`mode: "read"`): `owner_id = any($N::uuid[])` (or `false` if readOwnerIds is empty)
 */
export function ownerFilter(
  scope: OwnerScope,
  startParamIndex: number,
  options: OwnerFilterOptions = {},
): OwnerFilterClause {
  if (!Number.isInteger(startParamIndex) || startParamIndex < 1) {
    throw new Error(`ownerFilter: startParamIndex must be a positive integer, got ${startParamIndex}`);
  }
  const column = options.column ?? (options.alias ? `${options.alias}.owner_id` : "owner_id");
  if (!SQL_COLUMN_PATTERN.test(column)) {
    throw new Error(`ownerFilter: invalid column identifier ${JSON.stringify(column)}`);
  }

  if (!scope.scoped) {
    return { sql: "true", params: [], nextParamIndex: startParamIndex };
  }

  const mode = options.mode ?? "write";
  if (mode === "read") {
    if (scope.readOwnerIds.length === 0) {
      return { sql: "false", params: [], nextParamIndex: startParamIndex };
    }
    return {
      sql: `${column} = any($${startParamIndex}::uuid[])`,
      params: [scope.readOwnerIds],
      nextParamIndex: startParamIndex + 1,
    };
  }

  if (!scope.ownerId) {
    return { sql: "false", params: [], nextParamIndex: startParamIndex };
  }

  return {
    sql: `${column} = $${startParamIndex}`,
    params: [scope.ownerId],
    nextParamIndex: startParamIndex + 1,
  };
}

/**
 * Serialize a NOTIFY payload as compact JSON guaranteed to stay strictly under
 * `maxBytes` (default 7000 bytes, well below Postgres's 8000-byte limit).
 * Returns null if even the fallback cannot fit.
 */
export function encodeNotifyPayload(
  payload: unknown,
  fallback?: unknown,
  maxBytes: number = PG_NOTIFY_MAX_BYTES,
): string | null {
  try {
    const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
    if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= maxBytes) {
      return serialized;
    }
  } catch {
    // Fall through to compact fallback.
  }
  if (fallback !== undefined) {
    try {
      const compact = typeof fallback === "string" ? fallback : JSON.stringify(fallback);
      if (compact !== undefined && Buffer.byteLength(compact, "utf8") <= maxBytes) {
        return compact;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Emit `SELECT pg_notify($1, $2)` safely inside an existing transaction or
 * client session. Enforces valid channel name and payload < 7 KB BEFORE
 * issuing SQL so a notification can never abort the enclosing transaction.
 */
export async function safePgNotify(
  client: Pick<pg.PoolClient, "query">,
  channel: string,
  payload: string,
): Promise<boolean> {
  try {
    const validChannel = assertValidPgChannel(channel);
    if (Buffer.byteLength(payload, "utf8") > PG_NOTIFY_MAX_BYTES) return false;
    await client.query("select pg_notify($1, $2)", [validChannel, payload]);
    return true;
  } catch {
    return false;
  }
}
