/**
 * Weekly usage & engagement digest (Loops).
 *
 * Computes a 7-day per-user memory summary directly from Postgres — new notes,
 * recalls, active MCP clients, citation coverage, evolved (superseded) beliefs,
 * top recalled topics, and items needing attention — and dispatches one digest
 * per user per ISO week via Loops.
 *
 * Idempotency is enforced in Postgres (`user_communication`, key
 * `weekly:<userId>:<ISO-week>`) AND via the Loops `Idempotency-Key` header, so
 * worker restarts or multi-replica deployments never double-send.
 */

import {
  DEFAULT_APP_URL,
  dispatchLoopsEmail,
  loopsConfigFromEnv,
  splitDisplayName,
  upsertLoopsContact,
  type CommunicationLedger,
  type LoopsConfig,
  type LoopsRequestOptions,
  type LoopsScalar,
} from "./loops.js";

/** Day of week (UTC) when the background worker sends weekly digests (1 = Monday). */
export const WEEKLY_DIGEST_DAY_UTC = 1;
/** Hour (UTC) when the Monday weekly digest window opens (09:00 UTC). */
export const WEEKLY_DIGEST_HOUR_UTC = 9;
/** How often the in-process worker checks whether weekly digests are due (1 hour). */
export const WEEKLY_DIGEST_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** Delay between consecutive user sends to stay comfortably under Loops' 10 req/s limit. */
const DEFAULT_SEND_PACING_MS = 120;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimal Postgres pool surface needed by the digest runner (also easy to mock in unit tests). */
export type QueryPool = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
};

export type DigestUser = {
  id: string;
  email: string;
  displayName: string | null;
};

export type TopHub = {
  id: string;
  slug: string;
  title: string;
  type: string;
  accessCount: number;
};

export type WeeklyUserMetrics = {
  windowStart: string;
  windowEnd: string;
  notesCreatedWeek: number;
  totalNotes: number;
  recallsWeek: number;
  totalRecalls: number;
  writesWeek: number;
  activeClients: string[];
  citedNotesCount: number;
  citedFactsPct: number;
  citationsAddedWeek: number;
  supersededWeek: number;
  topHubs: TopHub[];
  contradictionsCount: number;
  duplicatesCount: number;
  unsourcedNotesCount: number;
  needsAttentionCount: number;
};

export type WeeklyDigestRunSummary = {
  weekKey: string;
  dryRun: boolean;
  evaluated: number;
  sent: number;
  skippedDisabled: boolean;
  skippedInactive: number;
  skippedAlreadySent: number;
  failed: number;
};

export type RunWeeklyDigestsOptions = {
  now?: Date | undefined;
  config?: LoopsConfig | null | undefined;
  ledger?: CommunicationLedger | undefined;
  appUrl?: string | undefined;
  dryRun?: boolean | undefined;
  /** Send even to active users with 0 notes and 0 weekly activity. Defaults to false. */
  includeInactive?: boolean | undefined;
  pacingMs?: number | undefined;
  requestOptions?: LoopsRequestOptions | undefined;
  log?: ((message: string) => void) | undefined;
};

/** ISO-8601 UTC week key, e.g. `"2026-W50"`. */
export function isoWeekKey(date: Date = new Date()): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7; // Mon=1 .. Sun=7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum); // Thursday determines ISO week-year
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/** Deterministic idempotency key for one user's weekly digest bucket. */
export function weeklyDigestKey(userId: string, weekKey: string): string {
  return `weekly:${userId}:${weekKey}`;
}

/** True during the Monday UTC weekly digest send window (>= 09:00 UTC). */
export function isWeeklyDigestWindow(date: Date = new Date()): boolean {
  return date.getUTCDay() === WEEKLY_DIGEST_DAY_UTC && date.getUTCHours() >= WEEKLY_DIGEST_HOUR_UTC;
}

/** Pool-backed communication ledger for standalone/worker digest runs. */
export function createPoolCommunicationLedger(pool: QueryPool): CommunicationLedger {
  return {
    async claimCommunication(input) {
      const result = await pool.query(
        `insert into user_communication (idempotency_key, user_id, kind, recipient_email, metadata)
         values ($1, $2, $3, $4, $5::jsonb)
         on conflict (idempotency_key) do nothing
         returning idempotency_key`,
        [
          input.idempotencyKey,
          input.userId,
          input.kind,
          input.recipientEmail,
          JSON.stringify(input.metadata ?? {}),
        ],
      );
      return (result.rowCount ?? result.rows.length) > 0;
    },
    async releaseCommunication(idempotencyKey) {
      await pool.query("delete from user_communication where idempotency_key = $1", [idempotencyKey]);
    },
  };
}

/** Compute a user's 7-day usage and knowledge-graph health metrics from Postgres. */
export async function computeUserWeeklyMetrics(
  pool: QueryPool,
  userId: string,
  options: { now?: Date | undefined } = {},
): Promise<WeeklyUserMetrics> {
  const until = options.now ?? new Date();
  const since = new Date(until.getTime() - SEVEN_DAYS_MS);
  const sinceIso = since.toISOString();
  const untilIso = until.toISOString();

  // Gather the user's private space(s). Personal private space id === userId (025_tenants_and_spaces.sql).
  const spaceResult = await pool.query(
    "select id from space where user_id = $1 and kind = 'private'",
    [userId],
  );
  const ownerIds = [...new Set([userId, ...spaceResult.rows.map((row) => String(row.id))])];

  const [nodeStats, citationStats, supersededStats, topHubRows, flagStats, eventStats, apiKeyRows] = await Promise.all([
    pool.query(
      `select
         count(*)::int as total_notes,
         count(*) filter (where created_at >= $2 and created_at < $3)::int as notes_created_week,
         count(*) filter (where last_accessed_at >= $2 and last_accessed_at < $3)::int as recalls_week,
         coalesce(sum(access_count), 0)::int as total_recalls
       from node
       where owner_id = any($1::uuid[]) and deleted_at is null`,
      [ownerIds, sinceIso, untilIso],
    ),
    pool.query(
      `select
         (select count(distinct n.id)::int
          from node n
          join annotation a on a.node_id = n.id
          where n.owner_id = any($1::uuid[]) and n.deleted_at is null) as cited_notes_count,
         (select count(*)::int
          from annotation
          where owner_id = any($1::uuid[]) and created_at >= $2 and created_at < $3) as citations_added_week`,
      [ownerIds, sinceIso, untilIso],
    ),
    pool.query(
      `select count(*)::int as superseded_week
       from edge
       where owner_id = any($1::uuid[])
         and deleted_at is null
         and (
           (predicate = 'supersedes' and created_at >= $2 and created_at < $3)
           or (invalidation_reason = 'superseded' and expired_at >= $2 and expired_at < $3)
         )`,
      [ownerIds, sinceIso, untilIso],
    ),
    pool.query(
      `select id, slug, title, type, access_count
       from node
       where owner_id = any($1::uuid[]) and deleted_at is null
       order by
         (last_accessed_at is not null and last_accessed_at >= $2 and last_accessed_at < $3) desc,
         access_count desc,
         updated_at desc
       limit 5`,
      [ownerIds, sinceIso, untilIso],
    ),
    pool.query(
      `select
         count(*) filter (where rf.code = 'contradiction_candidate')::int as contradictions_count,
         count(*) filter (where rf.code = 'possible_duplicate')::int as duplicates_count
       from reconcile_flag rf
       join node n1 on n1.id = rf.node_id and n1.deleted_at is null
       join node n2 on n2.id = rf.other_node_id and n2.deleted_at is null
       where rf.owner_id = any($1::uuid[])`,
      [ownerIds],
    ),
    pool.query(
      `select
         count(*) filter (where action in ('capture', 'update', 'link', 'ingest', 'annotate', 'invalidate_edge'))::int as writes_week,
         coalesce(
           array_agg(distinct interface_id) filter (
             where interface_id is not null
               and interface_id not like '%-smoke'
               and interface_id not in ('job-worker', 'worker')
           ),
           '{}'::text[]
         ) as active_interfaces
       from graph_event
       where owner_id = any($1::uuid[])
         and created_at >= $2 and created_at < $3
         and coalesce(interface_id, '') not like '%-smoke'`,
      [ownerIds, sinceIso, untilIso],
    ),
    pool.query(
      `select name
       from user_api_key
       where user_id = $1
         and revoked_at is null
         and last_used_at >= $2 and last_used_at < $3
       order by last_used_at desc
       limit 10`,
      [userId, sinceIso, untilIso],
    ),
  ]);

  const nodeRow = nodeStats.rows[0] ?? {};
  const citationRow = citationStats.rows[0] ?? {};
  const supersededRow = supersededStats.rows[0] ?? {};
  const flagRow = flagStats.rows[0] ?? {};
  const eventRow = eventStats.rows[0] ?? {};

  const totalNotes = Number(nodeRow.total_notes ?? 0);
  const notesCreatedWeek = Number(nodeRow.notes_created_week ?? 0);
  const recallsWeek = Number(nodeRow.recalls_week ?? 0);
  const totalRecalls = Number(nodeRow.total_recalls ?? 0);

  const citedNotesCount = Math.min(totalNotes, Number(citationRow.cited_notes_count ?? 0));
  const citedFactsPct = totalNotes > 0 ? Math.round((citedNotesCount / totalNotes) * 100) : 0;
  const citationsAddedWeek = Number(citationRow.citations_added_week ?? 0);

  const supersededWeek = Number(supersededRow.superseded_week ?? 0);

  const contradictionsCount = Number(flagRow.contradictions_count ?? 0);
  const duplicatesCount = Number(flagRow.duplicates_count ?? 0);
  const unsourcedNotesCount = Math.max(0, totalNotes - citedNotesCount);
  const needsAttentionCount = contradictionsCount + duplicatesCount + unsourcedNotesCount;

  const writesWeek = Number(eventRow.writes_week ?? 0);
  const rawInterfaces = Array.isArray(eventRow.active_interfaces)
    ? eventRow.active_interfaces.map((value) => String(value)).filter(Boolean)
    : [];
  const keyNames = apiKeyRows.rows.map((row) => String(row.name)).filter(Boolean);
  const activeClients = [...new Set([...keyNames, ...rawInterfaces])].slice(0, 8);

  const topHubs: TopHub[] = topHubRows.rows.map((row) => ({
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    type: String(row.type),
    accessCount: Number(row.access_count ?? 0),
  }));

  return {
    windowStart: sinceIso,
    windowEnd: untilIso,
    notesCreatedWeek,
    totalNotes,
    recallsWeek,
    totalRecalls,
    writesWeek,
    activeClients,
    citedNotesCount,
    citedFactsPct,
    citationsAddedWeek,
    supersededWeek,
    topHubs,
    contradictionsCount,
    duplicatesCount,
    unsourcedNotesCount,
    needsAttentionCount,
  };
}

/** Build a concise, engaging digest headline from the user's weekly numbers. */
export function buildWeeklyDigestHeadline(metrics: WeeklyUserMetrics): string {
  if (metrics.notesCreatedWeek > 0 && metrics.supersededWeek > 0) {
    return `You added ${metrics.notesCreatedWeek} new ${metrics.notesCreatedWeek === 1 ? "memory" : "memories"} and evolved ${metrics.supersededWeek} ${metrics.supersededWeek === 1 ? "belief" : "beliefs"} this week.`;
  }
  if (metrics.notesCreatedWeek > 0 && metrics.recallsWeek > 0) {
    return `You captured ${metrics.notesCreatedWeek} new ${metrics.notesCreatedWeek === 1 ? "memory" : "memories"} and recalled ${metrics.recallsWeek} ${metrics.recallsWeek === 1 ? "topic" : "topics"} this week.`;
  }
  if (metrics.notesCreatedWeek > 0) {
    return `You captured ${metrics.notesCreatedWeek} new ${metrics.notesCreatedWeek === 1 ? "memory" : "memories"} in Trove this week.`;
  }
  if (metrics.recallsWeek > 0) {
    return `Your agents recalled ${metrics.recallsWeek} ${metrics.recallsWeek === 1 ? "memory" : "memories"} from your ${metrics.totalNotes}-note Trove this week.`;
  }
  return `Your Trove holds ${metrics.totalNotes} ${metrics.totalNotes === 1 ? "memory" : "memories"} (${metrics.citedFactsPct}% sourced) ready for your next session.`;
}

/** Format scalar Loops variables/eventProperties for one user's weekly digest. */
export function formatWeeklyDigestVariables(
  user: DigestUser,
  metrics: WeeklyUserMetrics,
  options: { weekKey: string; appUrl?: string | undefined },
): Record<string, LoopsScalar> {
  const appUrl = (options.appUrl?.trim() || DEFAULT_APP_URL).replace(/\/+$/, "");
  const { firstName } = splitDisplayName(user.displayName);

  const topHubsSummary = metrics.topHubs.length > 0
    ? metrics.topHubs
      .slice(0, 3)
      .map((hub) => (hub.accessCount > 0 ? `${hub.title} (${hub.accessCount})` : hub.title))
      .join(", ")
    : "None yet";

  const activeClientsSummary = metrics.activeClients.length > 0
    ? metrics.activeClients.join(", ")
    : "None this week";

  return {
    firstName: firstName ?? "there",
    weekKey: options.weekKey,
    headline: buildWeeklyDigestHeadline(metrics),
    notesCreatedWeek: metrics.notesCreatedWeek,
    totalNotes: metrics.totalNotes,
    recallsWeek: metrics.recallsWeek,
    totalRecalls: metrics.totalRecalls,
    writesWeek: metrics.writesWeek,
    activeClientsCount: metrics.activeClients.length,
    activeClientsSummary,
    citedNotesCount: metrics.citedNotesCount,
    citedFactsPct: metrics.citedFactsPct,
    citationsAddedWeek: metrics.citationsAddedWeek,
    supersededWeek: metrics.supersededWeek,
    topHubsSummary,
    topHubTitle: metrics.topHubs[0]?.title ?? "",
    contradictionsCount: metrics.contradictionsCount,
    duplicatesCount: metrics.duplicatesCount,
    unsourcedNotesCount: metrics.unsourcedNotesCount,
    needsAttentionCount: metrics.needsAttentionCount,
    appUrl,
    overviewUrl: `${appUrl}/overview`,
    settingsUrl: `${appUrl}/settings`,
  };
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run weekly usage & engagement digests for all eligible active users.
 *
 * Eligibility:
 *  - `status = 'active'`
 *  - non-empty `email`
 *  - `digest_opt_out = false`
 *  - has at least 1 note or weekly activity (unless `includeInactive: true`)
 *  - has not already been sent a digest for `isoWeekKey(now)`
 */
export async function runWeeklyDigests(
  pool: QueryPool,
  options: RunWeeklyDigestsOptions = {},
): Promise<WeeklyDigestRunSummary> {
  const now = options.now ?? new Date();
  const weekKey = isoWeekKey(now);
  const dryRun = options.dryRun === true;
  const includeInactive = options.includeInactive === true;
  const config = options.config !== undefined ? options.config : loopsConfigFromEnv();
  const log = options.log ?? (() => {});

  const summary: WeeklyDigestRunSummary = {
    weekKey,
    dryRun,
    evaluated: 0,
    sent: 0,
    skippedDisabled: false,
    skippedInactive: 0,
    skippedAlreadySent: 0,
    failed: 0,
  };

  if (!dryRun && !config) {
    summary.skippedDisabled = true;
    return summary;
  }

  const eligible = await pool.query(
    `select id, email, display_name
     from app_user
     where status = 'active'
       and email is not null
       and length(trim(email)) > 0
       and coalesce(digest_opt_out, false) = false
     order by created_at asc`,
  );

  const ledger = options.ledger ?? createPoolCommunicationLedger(pool);
  const pacingMs = options.pacingMs ?? DEFAULT_SEND_PACING_MS;
  const sleep = options.requestOptions?.sleep ?? defaultSleep;

  for (const row of eligible.rows) {
    const user: DigestUser = {
      id: String(row.id),
      email: String(row.email).trim(),
      displayName: row.display_name == null ? null : String(row.display_name),
    };
    summary.evaluated += 1;

    let metrics: WeeklyUserMetrics;
    try {
      metrics = await computeUserWeeklyMetrics(pool, user.id, { now });
    } catch (error) {
      summary.failed += 1;
      log(`[weekly-digest] metrics failed for user ${user.id}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const hasSignal = metrics.totalNotes > 0 || metrics.notesCreatedWeek > 0 || metrics.recallsWeek > 0 || metrics.writesWeek > 0;
    if (!includeInactive && !hasSignal) {
      summary.skippedInactive += 1;
      continue;
    }

    const idempotencyKey = weeklyDigestKey(user.id, weekKey);
    const variables = formatWeeklyDigestVariables(user, metrics, {
      weekKey,
      appUrl: options.appUrl,
    });

    if (dryRun) {
      summary.sent += 1;
      log(`[weekly-digest] [dry-run] ${user.email} (${weekKey}): ${variables.headline}`);
      continue;
    }

    const claimed = await ledger.claimCommunication({
      idempotencyKey,
      userId: user.id,
      kind: "weekly_digest",
      recipientEmail: user.email,
      metadata: {
        weekKey,
        notesCreatedWeek: metrics.notesCreatedWeek,
        totalNotes: metrics.totalNotes,
        recallsWeek: metrics.recallsWeek,
        citedFactsPct: metrics.citedFactsPct,
        supersededWeek: metrics.supersededWeek,
        needsAttentionCount: metrics.needsAttentionCount,
      },
    });
    if (!claimed) {
      summary.skippedAlreadySent += 1;
      continue;
    }

    const { firstName, lastName } = splitDisplayName(user.displayName);
    await upsertLoopsContact(config, {
      email: user.email,
      userId: user.id,
      firstName,
      lastName,
      properties: {
        totalNotes: metrics.totalNotes,
        citedFactsPct: metrics.citedFactsPct,
        lastDigestWeek: weekKey,
      },
    }, options.requestOptions);

    const result = await dispatchLoopsEmail(config, {
      email: user.email,
      userId: user.id,
      eventName: "weekly_digest",
      transactionalId: config!.transactionalIds.weeklyDigest,
      addToAudience: true,
      idempotencyKey,
      contactProperties: {
        ...(firstName ? { firstName } : {}),
        ...(lastName ? { lastName } : {}),
      },
      dataVariables: variables,
    }, options.requestOptions);

    if (result.ok) {
      summary.sent += 1;
      if (pacingMs > 0) await sleep(pacingMs);
    } else {
      summary.failed += 1;
      await ledger.releaseCommunication(idempotencyKey).catch(() => {});
    }
  }

  return summary;
}

/**
 * Create a throttled worker callback for `startJobWorker(..., { onTick })`.
 * Checks at most once per hour; runs `runWeeklyDigests` only during the Monday
 * UTC send window, with per-week Postgres deduplication guaranteeing at most
 * one email per user per week even across restarts or multiple replicas.
 */
export function createWeeklyDigestTicker(
  pool: QueryPool,
  options: {
    config?: LoopsConfig | null | undefined;
    appUrl?: string | undefined;
    checkIntervalMs?: number | undefined;
    now?: (() => Date) | undefined;
    log?: ((message: string) => void) | undefined;
    requestOptions?: LoopsRequestOptions | undefined;
  } = {},
): () => Promise<void> {
  const checkIntervalMs = options.checkIntervalMs ?? WEEKLY_DIGEST_CHECK_INTERVAL_MS;
  const getNow = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  let lastCheckedMs = 0;

  return async () => {
    const now = getNow();
    const nowMs = now.getTime();
    if (lastCheckedMs > 0 && nowMs - lastCheckedMs < checkIntervalMs) return;
    lastCheckedMs = nowMs;

    if (!isWeeklyDigestWindow(now)) return;
    const config = options.config !== undefined ? options.config : loopsConfigFromEnv();
    if (!config) return;

    const result = await runWeeklyDigests(pool, {
      now,
      config,
      appUrl: options.appUrl,
      requestOptions: options.requestOptions,
      log,
    });
    if (result.sent > 0 || result.failed > 0) {
      log(`weekly digest (${result.weekKey}): sent=${result.sent} skipped=${result.skippedAlreadySent + result.skippedInactive} failed=${result.failed}`);
    }
  };
}
