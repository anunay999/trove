import { randomUUID } from "node:crypto";
import type pg from "pg";

export const THREAD_EVENT_ROLES = ["user", "assistant", "system", "tool"] as const;
export type ThreadEventRole = (typeof THREAD_EVENT_ROLES)[number];

export type ThreadEventInput = {
  actorId?: string | null | undefined;
  role: ThreadEventRole;
  content: string;
  toolName?: string | null | undefined;
  occurredAt?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
};

export type ThreadEventRecord = {
  id: string;
  ownerId: string | null;
  sessionId: string;
  seq: number;
  actorId: string | null;
  role: ThreadEventRole;
  content: string;
  toolName: string | null;
  occurredAt: string;
  recordedAt: string;
  metadata: Record<string, unknown>;
  extractedAt: string | null;
};

export type PendingThreadSession = {
  sessionId: string;
  pendingCount: number;
  oldestOccurredAt: string;
  newestOccurredAt: string;
  maxSeq: number;
};

export type StrategyWatermark = {
  ownerId: string;
  strategyName: string;
  sessionId: string;
  lastSeq: number;
  lastDigest: string | null;
  lastRunAt: string;
};

export type ThreadStore = {
  appendEvents(
    ownerId: string | null,
    sessionId: string,
    events: ThreadEventInput[],
  ): Promise<{ sessionId: string; appended: ThreadEventRecord[]; latestSeq: number }>;
  listEvents(
    ownerId: string | null,
    sessionId: string,
    opts?: {
      afterSeq?: number | undefined;
      limit?: number | undefined;
      unextractedOnly?: boolean | undefined;
      tail?: boolean | undefined;
    },
  ): Promise<ThreadEventRecord[]>;
  listPendingSessions(
    ownerId: string | null,
    opts?: { limit?: number | undefined },
  ): Promise<PendingThreadSession[]>;
  markExtracted(ownerId: string | null, sessionId: string, upToSeq: number): Promise<number>;
  getWatermark(
    ownerId: string | null,
    strategyName: string,
    sessionId?: string | undefined,
  ): Promise<StrategyWatermark | null>;
  setWatermark(
    ownerId: string | null,
    strategyName: string,
    sessionId: string,
    update: { lastSeq: number; lastDigest?: string | null | undefined },
  ): Promise<StrategyWatermark>;
  close?(): Promise<void>;
};

export type ThreadPgPool = Pick<pg.Pool, "query"> & Partial<Pick<pg.Pool, "end">>;

function normalizeOwnerUuid(ownerId: string | null | undefined): string | null {
  if (typeof ownerId !== "string") return null;
  const trimmed = ownerId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeWatermarkOwner(ownerId: string | null | undefined): string {
  return normalizeOwnerUuid(ownerId) ?? "";
}

function normalizeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    throw new Error("sessionId must be a non-empty string.");
  }
  return trimmed;
}

function normalizeOccurredAt(value: string | null | undefined, fallbackIso: string): string {
  if (!value) return fallbackIso;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallbackIso;
}

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function cloneEvent(event: ThreadEventRecord): ThreadEventRecord {
  return {
    ...event,
    metadata: { ...event.metadata },
  };
}

function cloneWatermark(watermark: StrategyWatermark): StrategyWatermark {
  return { ...watermark };
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(limit)));
}

type PgThreadEventRow = {
  id: string;
  owner_id: string | null;
  session_id: string;
  seq: string | number;
  actor_id: string | null;
  role: string;
  content: string;
  tool_name: string | null;
  occurred_at: Date | string;
  recorded_at: Date | string;
  metadata: unknown;
  extracted_at: Date | string | null;
};

type PgPendingSessionRow = {
  session_id: string;
  pending_count: string | number;
  oldest_occurred_at: Date | string;
  newest_occurred_at: Date | string;
  max_seq: string | number;
};

type PgWatermarkRow = {
  owner_id: string;
  strategy_name: string;
  session_id: string;
  last_seq: string | number;
  last_digest: string | null;
  last_run_at: Date | string;
};

function mapPgThreadEvent(row: PgThreadEventRow): ThreadEventRecord {
  return {
    id: String(row.id),
    ownerId: row.owner_id == null ? null : String(row.owner_id),
    sessionId: String(row.session_id),
    seq: Number(row.seq),
    actorId: row.actor_id == null ? null : String(row.actor_id),
    role: row.role as ThreadEventRole,
    content: String(row.content),
    toolName: row.tool_name == null ? null : String(row.tool_name),
    occurredAt: toIso(row.occurred_at),
    recordedAt: toIso(row.recorded_at),
    metadata: asRecord(row.metadata),
    extractedAt: row.extracted_at == null ? null : toIso(row.extracted_at),
  };
}

function mapPgWatermark(row: PgWatermarkRow): StrategyWatermark {
  return {
    ownerId: String(row.owner_id),
    strategyName: String(row.strategy_name),
    sessionId: String(row.session_id),
    lastSeq: Number(row.last_seq),
    lastDigest: row.last_digest == null ? null : String(row.last_digest),
    lastRunAt: toIso(row.last_run_at),
  };
}

/**
 * In-memory append-only ThreadStore for unit tests and local runs without Postgres.
 */
export class InMemoryThreadStore implements ThreadStore {
  private nextSeq = 1;
  private events: ThreadEventRecord[] = [];
  private watermarks = new Map<string, StrategyWatermark>();

  private watermarkKey(ownerId: string, strategyName: string, sessionId: string): string {
    return `${ownerId}\0${strategyName}\0${sessionId}`;
  }

  async appendEvents(
    ownerId: string | null,
    sessionId: string,
    events: ThreadEventInput[],
  ): Promise<{ sessionId: string; appended: ThreadEventRecord[]; latestSeq: number }> {
    const owner = normalizeOwnerUuid(ownerId);
    const sid = normalizeSessionId(sessionId);
    const now = new Date().toISOString();

    if (events.length === 0) {
      let latestSeq = 0;
      for (const existing of this.events) {
        if (existing.ownerId === owner && existing.sessionId === sid && existing.seq > latestSeq) {
          latestSeq = existing.seq;
        }
      }
      return { sessionId: sid, appended: [], latestSeq };
    }

    const appended: ThreadEventRecord[] = [];
    for (const item of events) {
      const record: ThreadEventRecord = {
        id: randomUUID(),
        ownerId: owner,
        sessionId: sid,
        seq: this.nextSeq,
        actorId: item.actorId ?? null,
        role: item.role,
        content: item.content,
        toolName: item.toolName ?? null,
        occurredAt: normalizeOccurredAt(item.occurredAt, now),
        recordedAt: now,
        metadata: item.metadata ? { ...item.metadata } : {},
        extractedAt: null,
      };
      this.nextSeq += 1;
      this.events.push(record);
      appended.push(cloneEvent(record));
    }

    const latestSeq = appended[appended.length - 1]?.seq ?? 0;
    return { sessionId: sid, appended, latestSeq };
  }

  async listEvents(
    ownerId: string | null,
    sessionId: string,
    opts: { afterSeq?: number; limit?: number; unextractedOnly?: boolean; tail?: boolean } = {},
  ): Promise<ThreadEventRecord[]> {
    const owner = normalizeOwnerUuid(ownerId);
    const sid = normalizeSessionId(sessionId);
    const limit = clampLimit(opts.limit, 100, 1000);
    const afterSeq = typeof opts.afterSeq === "number" && Number.isFinite(opts.afterSeq)
      ? Math.trunc(opts.afterSeq)
      : undefined;

    const filtered = this.events
      .filter((event) => {
        if (event.ownerId !== owner || event.sessionId !== sid) return false;
        if (afterSeq !== undefined && event.seq <= afterSeq) return false;
        if (opts.unextractedOnly && event.extractedAt !== null) return false;
        return true;
      })
      .sort((left, right) => left.seq - right.seq);

    const sliced = opts.tail ? filtered.slice(-limit) : filtered.slice(0, limit);
    return sliced.map(cloneEvent);
  }

  async listPendingSessions(
    ownerId: string | null,
    opts: { limit?: number } = {},
  ): Promise<PendingThreadSession[]> {
    const owner = normalizeOwnerUuid(ownerId);
    const limit = clampLimit(opts.limit, 50, 500);
    const bySession = new Map<string, PendingThreadSession>();

    for (const event of this.events) {
      if (event.ownerId !== owner || event.extractedAt !== null) continue;
      const existing = bySession.get(event.sessionId);
      if (!existing) {
        bySession.set(event.sessionId, {
          sessionId: event.sessionId,
          pendingCount: 1,
          oldestOccurredAt: event.occurredAt,
          newestOccurredAt: event.occurredAt,
          maxSeq: event.seq,
        });
      } else {
        existing.pendingCount += 1;
        if (event.occurredAt < existing.oldestOccurredAt) existing.oldestOccurredAt = event.occurredAt;
        if (event.occurredAt > existing.newestOccurredAt) existing.newestOccurredAt = event.occurredAt;
        if (event.seq > existing.maxSeq) existing.maxSeq = event.seq;
      }
    }

    return [...bySession.values()]
      .sort((left, right) =>
        left.oldestOccurredAt.localeCompare(right.oldestOccurredAt)
        || left.sessionId.localeCompare(right.sessionId),
      )
      .slice(0, limit);
  }

  async markExtracted(ownerId: string | null, sessionId: string, upToSeq: number): Promise<number> {
    const owner = normalizeOwnerUuid(ownerId);
    const sid = normalizeSessionId(sessionId);
    const ceiling = Math.trunc(upToSeq);
    if (!Number.isFinite(ceiling) || ceiling <= 0) return 0;

    const now = new Date().toISOString();
    let marked = 0;
    for (const event of this.events) {
      if (
        event.ownerId === owner
        && event.sessionId === sid
        && event.seq <= ceiling
        && event.extractedAt === null
      ) {
        event.extractedAt = now;
        marked += 1;
      }
    }
    return marked;
  }

  async getWatermark(
    ownerId: string | null,
    strategyName: string,
    sessionId = "",
  ): Promise<StrategyWatermark | null> {
    const owner = normalizeWatermarkOwner(ownerId);
    const found = this.watermarks.get(this.watermarkKey(owner, strategyName, sessionId));
    return found ? cloneWatermark(found) : null;
  }

  async setWatermark(
    ownerId: string | null,
    strategyName: string,
    sessionId: string,
    update: { lastSeq: number; lastDigest?: string | null },
  ): Promise<StrategyWatermark> {
    const owner = normalizeWatermarkOwner(ownerId);
    const key = this.watermarkKey(owner, strategyName, sessionId);
    const existing = this.watermarks.get(key);
    const now = new Date().toISOString();
    const record: StrategyWatermark = {
      ownerId: owner,
      strategyName,
      sessionId,
      lastSeq: Math.trunc(update.lastSeq),
      lastDigest: update.lastDigest !== undefined ? update.lastDigest : (existing?.lastDigest ?? null),
      lastRunAt: now,
    };
    this.watermarks.set(key, record);
    return cloneWatermark(record);
  }

  async close(): Promise<void> {
    // No external resources to close.
  }
}

/**
 * Postgres-backed ThreadStore persisting into `thread_event` and
 * `strategy_watermark` (see `db/migrations/051_bitemporal_threads_and_strategies.sql`).
 */
export class PgThreadStore implements ThreadStore {
  constructor(
    private readonly pool: ThreadPgPool,
    private readonly options: { ownsPool?: boolean } = {},
  ) {}

  async appendEvents(
    ownerId: string | null,
    sessionId: string,
    events: ThreadEventInput[],
  ): Promise<{ sessionId: string; appended: ThreadEventRecord[]; latestSeq: number }> {
    const owner = normalizeOwnerUuid(ownerId);
    const sid = normalizeSessionId(sessionId);

    if (events.length === 0) {
      const maxResult = owner === null
        ? await this.pool.query<{ max_seq: string | number | null }>(
            `select coalesce(max(seq), 0)::bigint as max_seq
             from thread_event
             where owner_id is null and session_id = $1`,
            [sid],
          )
        : await this.pool.query<{ max_seq: string | number | null }>(
            `select coalesce(max(seq), 0)::bigint as max_seq
             from thread_event
             where owner_id = $1::uuid and session_id = $2`,
            [owner, sid],
          );
      return { sessionId: sid, appended: [], latestSeq: Number(maxResult.rows[0]?.max_seq ?? 0) };
    }

    const now = new Date().toISOString();
    const ids: string[] = [];
    const actorIds: Array<string | null> = [];
    const roles: string[] = [];
    const contents: string[] = [];
    const toolNames: Array<string | null> = [];
    const occurredAts: string[] = [];
    const metadatas: string[] = [];

    for (const item of events) {
      ids.push(randomUUID());
      actorIds.push(item.actorId ?? null);
      roles.push(item.role);
      contents.push(item.content);
      toolNames.push(item.toolName ?? null);
      occurredAts.push(normalizeOccurredAt(item.occurredAt, now));
      metadatas.push(JSON.stringify(item.metadata ?? {}));
    }

    const result = await this.pool.query<PgThreadEventRow>(
      `insert into thread_event (
         id, owner_id, session_id, actor_id, role, content, tool_name, occurred_at, metadata
       )
       select t.id, $1::uuid, $2::text, t.actor_id, t.role, t.content, t.tool_name,
              t.occurred_at, t.metadata
       from unnest(
         $3::uuid[],
         $4::text[],
         $5::text[],
         $6::text[],
         $7::text[],
         $8::timestamptz[],
         $9::jsonb[]
       ) with ordinality as t(
         id, actor_id, role, content, tool_name, occurred_at, metadata, ord
       )
       order by t.ord asc
       returning id, owner_id, session_id, seq, actor_id, role, content, tool_name,
                 occurred_at, recorded_at, metadata, extracted_at`,
      [owner, sid, ids, actorIds, roles, contents, toolNames, occurredAts, metadatas],
    );

    const appended = result.rows.map(mapPgThreadEvent).sort((left, right) => left.seq - right.seq);
    const latestSeq = appended[appended.length - 1]?.seq ?? 0;
    return { sessionId: sid, appended, latestSeq };
  }

  async listEvents(
    ownerId: string | null,
    sessionId: string,
    opts: { afterSeq?: number; limit?: number; unextractedOnly?: boolean; tail?: boolean } = {},
  ): Promise<ThreadEventRecord[]> {
    const owner = normalizeOwnerUuid(ownerId);
    const sid = normalizeSessionId(sessionId);
    const limit = clampLimit(opts.limit, 100, 1000);
    const afterSeq = typeof opts.afterSeq === "number" && Number.isFinite(opts.afterSeq)
      ? Math.trunc(opts.afterSeq)
      : null;

    const params: unknown[] = [];
    const conditions: string[] = [];

    if (owner === null) {
      conditions.push("owner_id is null");
    } else {
      params.push(owner);
      conditions.push(`owner_id = $${params.length}::uuid`);
    }

    params.push(sid);
    conditions.push(`session_id = $${params.length}`);

    if (afterSeq !== null) {
      params.push(afterSeq);
      conditions.push(`seq > $${params.length}::bigint`);
    }
    if (opts.unextractedOnly) {
      conditions.push("extracted_at is null");
    }

    params.push(limit);
    const limitParam = `$${params.length}`;
    const whereClause = conditions.join(" and ");

    const sql = opts.tail
      ? `select id, owner_id, session_id, seq, actor_id, role, content, tool_name,
                occurred_at, recorded_at, metadata, extracted_at
         from (
           select id, owner_id, session_id, seq, actor_id, role, content, tool_name,
                  occurred_at, recorded_at, metadata, extracted_at
           from thread_event
           where ${whereClause}
           order by seq desc
           limit ${limitParam}
         ) recent
         order by seq asc`
      : `select id, owner_id, session_id, seq, actor_id, role, content, tool_name,
                occurred_at, recorded_at, metadata, extracted_at
         from thread_event
         where ${whereClause}
         order by seq asc
         limit ${limitParam}`;

    const result = await this.pool.query<PgThreadEventRow>(sql, params);
    return result.rows.map(mapPgThreadEvent);
  }

  async listPendingSessions(
    ownerId: string | null,
    opts: { limit?: number } = {},
  ): Promise<PendingThreadSession[]> {
    const owner = normalizeOwnerUuid(ownerId);
    const limit = clampLimit(opts.limit, 50, 500);

    const result = owner === null
      ? await this.pool.query<PgPendingSessionRow>(
          `select session_id,
                  count(*)::int as pending_count,
                  min(occurred_at) as oldest_occurred_at,
                  max(occurred_at) as newest_occurred_at,
                  max(seq)::bigint as max_seq
           from thread_event
           where owner_id is null and extracted_at is null
           group by session_id
           order by min(occurred_at) asc, session_id asc
           limit $1`,
          [limit],
        )
      : await this.pool.query<PgPendingSessionRow>(
          `select session_id,
                  count(*)::int as pending_count,
                  min(occurred_at) as oldest_occurred_at,
                  max(occurred_at) as newest_occurred_at,
                  max(seq)::bigint as max_seq
           from thread_event
           where owner_id = $1::uuid and extracted_at is null
           group by session_id
           order by min(occurred_at) asc, session_id asc
           limit $2`,
          [owner, limit],
        );

    return result.rows.map((row) => ({
      sessionId: String(row.session_id),
      pendingCount: Number(row.pending_count ?? 0),
      oldestOccurredAt: toIso(row.oldest_occurred_at),
      newestOccurredAt: toIso(row.newest_occurred_at),
      maxSeq: Number(row.max_seq ?? 0),
    }));
  }

  async markExtracted(ownerId: string | null, sessionId: string, upToSeq: number): Promise<number> {
    const owner = normalizeOwnerUuid(ownerId);
    const sid = normalizeSessionId(sessionId);
    const ceiling = Math.trunc(upToSeq);
    if (!Number.isFinite(ceiling) || ceiling <= 0) return 0;

    const result = owner === null
      ? await this.pool.query(
          `update thread_event
           set extracted_at = now()
           where owner_id is null
             and session_id = $1
             and seq <= $2::bigint
             and extracted_at is null`,
          [sid, ceiling],
        )
      : await this.pool.query(
          `update thread_event
           set extracted_at = now()
           where owner_id = $1::uuid
             and session_id = $2
             and seq <= $3::bigint
             and extracted_at is null`,
          [owner, sid, ceiling],
        );

    return result.rowCount ?? 0;
  }

  async getWatermark(
    ownerId: string | null,
    strategyName: string,
    sessionId = "",
  ): Promise<StrategyWatermark | null> {
    const owner = normalizeWatermarkOwner(ownerId);
    const result = await this.pool.query<PgWatermarkRow>(
      `select owner_id, strategy_name, session_id, last_seq, last_digest, last_run_at
       from strategy_watermark
       where owner_id = $1 and strategy_name = $2 and session_id = $3`,
      [owner, strategyName, sessionId],
    );
    const row = result.rows[0];
    return row ? mapPgWatermark(row) : null;
  }

  async setWatermark(
    ownerId: string | null,
    strategyName: string,
    sessionId: string,
    update: { lastSeq: number; lastDigest?: string | null },
  ): Promise<StrategyWatermark> {
    const owner = normalizeWatermarkOwner(ownerId);
    const hasDigest = update.lastDigest !== undefined;
    const digestValue = update.lastDigest ?? null;

    const result = await this.pool.query<PgWatermarkRow>(
      `insert into strategy_watermark (
         owner_id, strategy_name, session_id, last_seq, last_digest, last_run_at
       )
       values ($1, $2, $3, $4::bigint, $5, now())
       on conflict (owner_id, strategy_name, session_id)
       do update set
         last_seq = excluded.last_seq,
         last_digest = case when $6::boolean then excluded.last_digest else strategy_watermark.last_digest end,
         last_run_at = now()
       returning owner_id, strategy_name, session_id, last_seq, last_digest, last_run_at`,
      [owner, strategyName, sessionId, Math.trunc(update.lastSeq), digestValue, hasDigest],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error("Failed to persist strategy_watermark.");
    }
    return mapPgWatermark(row);
  }

  async close(): Promise<void> {
    if (this.options.ownsPool && this.pool.end) {
      await this.pool.end();
    }
  }
}
