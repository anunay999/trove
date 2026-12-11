import pg from "pg";
import {
  PLANS,
  utcPeriodYm,
  type BillingAccount,
  type LimitOverrides,
  type Plan,
  type PlanId,
  type SubscriptionUpdate,
} from "./billing.js";

const { Pool } = pg;

/**
 * How long note counts, imported-byte totals, and plan definitions are reused
 * before querying Postgres again. Keeps hot writes/recalls fast while letting
 * admin plan edits take effect within seconds.
 */
const USAGE_COUNT_TTL_MS = 60_000;
const PLANS_CACHE_TTL_MS = 30_000;

function parseLimitOverrides(raw: unknown): LimitOverrides {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const out: LimitOverrides = {};
  if (obj.noteLimit === null || (typeof obj.noteLimit === "number" && Number.isFinite(obj.noteLimit))) {
    out.noteLimit = obj.noteLimit;
  }
  if (obj.importBytesLimit === null || (typeof obj.importBytesLimit === "number" && Number.isFinite(obj.importBytesLimit))) {
    out.importBytesLimit = obj.importBytesLimit;
  }
  if (obj.monthlyRecallLimit === null || (typeof obj.monthlyRecallLimit === "number" && Number.isFinite(obj.monthlyRecallLimit))) {
    out.monthlyRecallLimit = obj.monthlyRecallLimit;
  }
  if (obj.monthlyChatLimit === null || (typeof obj.monthlyChatLimit === "number" && Number.isFinite(obj.monthlyChatLimit))) {
    out.monthlyChatLimit = obj.monthlyChatLimit;
  }
  if (obj.storageBytesLimit === null || (typeof obj.storageBytesLimit === "number" && Number.isFinite(obj.storageBytesLimit))) {
    out.storageBytesLimit = obj.storageBytesLimit;
  }
  if (obj.maxFileBytes === null || (typeof obj.maxFileBytes === "number" && Number.isFinite(obj.maxFileBytes))) {
    out.maxFileBytes = obj.maxFileBytes;
  }
  if (obj.monthlyMediaIngestLimit === null || (typeof obj.monthlyMediaIngestLimit === "number" && Number.isFinite(obj.monthlyMediaIngestLimit))) {
    out.monthlyMediaIngestLimit = obj.monthlyMediaIngestLimit;
  }
  return out;
}

function mapAccount(row: Record<string, unknown>): BillingAccount {
  return {
    userId: String(row.user_id),
    plan: row.plan as PlanId,
    status: String(row.status),
    providerCustomerId: row.provider_customer_id == null ? null : String(row.provider_customer_id),
    providerSubscriptionId: row.provider_subscription_id == null ? null : String(row.provider_subscription_id),
    productId: row.product_id == null ? null : String(row.product_id),
    currentPeriodEnd: row.current_period_end == null ? null : new Date(row.current_period_end as string).toISOString(),
    cancelAtPeriodEnd: row.cancel_at_period_end === true,
    foundingEndsAt: row.founding_ends_at == null ? null : new Date(row.founding_ends_at as string).toISOString(),
    limitOverrides: parseLimitOverrides(row.limit_overrides),
  };
}

function mapPlan(row: Record<string, unknown>): Plan {
  const id = row.id as PlanId;
  const fallback = PLANS[id] ?? PLANS.free;
  return {
    id,
    name: String(row.name),
    noteLimit: row.note_limit == null ? null : Number(row.note_limit),
    importBytesLimit: row.import_bytes_limit == null ? null : Number(row.import_bytes_limit),
    monthlyRecallLimit: row.monthly_recall_limit == null ? null : Number(row.monthly_recall_limit),
    monthlyChatLimit: row.monthly_chat_limit === undefined
      ? fallback.monthlyChatLimit
      : (row.monthly_chat_limit == null ? null : Number(row.monthly_chat_limit)),
    storageBytesLimit: row.storage_bytes_limit === undefined
      ? fallback.storageBytesLimit
      : (row.storage_bytes_limit == null ? null : Number(row.storage_bytes_limit)),
    maxFileBytes: row.max_file_bytes === undefined
      ? fallback.maxFileBytes
      : (row.max_file_bytes == null ? null : Number(row.max_file_bytes)),
    monthlyMediaIngestLimit: row.monthly_media_ingest_limit === undefined
      ? fallback.monthlyMediaIngestLimit
      : (row.monthly_media_ingest_limit == null ? null : Number(row.monthly_media_ingest_limit)),
    priceUsdMonthly: Number(row.price_usd_monthly ?? 0),
    priceUsdYearly: Number(row.price_usd_yearly ?? 0),
  };
}

/** The billing tables (db/migrations/039_billing.sql). */
export class BillingStore {
  private pool: pg.Pool;
  private ownsPool: boolean;
  private noteCounts = new Map<string, { count: number; at: number }>();
  private importByteTotals = new Map<string, { bytes: number; at: number }>();
  private storageByteTotals = new Map<string, { bytes: number; at: number }>();
  private plansCache: { value: Record<PlanId, Plan>; at: number } | null = null;

  constructor(options: { connectionString: string; pool?: pg.Pool }) {
    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else {
      this.pool = new Pool({
        connectionString: options.connectionString,
        max: 2,
        keepAlive: true,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
      });
      this.ownsPool = true;
      this.pool.on("error", (error) => {
        console.error("[pg-pool] idle client error:", error.message);
      });
    }
  }

  /** Live plan definitions from `billing_plan`, falling back to `PLANS` defaults. */
  async plans(options: { fresh?: boolean } = {}): Promise<Record<PlanId, Plan>> {
    if (!options.fresh && this.plansCache && Date.now() - this.plansCache.at < PLANS_CACHE_TTL_MS) {
      return this.plansCache.value;
    }
    try {
      const result = await this.pool.query("select * from billing_plan order by id");
      const merged: Record<PlanId, Plan> = {
        free: { ...PLANS.free },
        pro: { ...PLANS.pro },
      };
      for (const row of result.rows) {
        const mapped = mapPlan(row);
        if (mapped.id === "free" || mapped.id === "pro") merged[mapped.id] = mapped;
      }
      this.plansCache = { value: merged, at: Date.now() };
      return merged;
    } catch {
      return { free: { ...PLANS.free }, pro: { ...PLANS.pro } };
    }
  }

  /** Live-update a plan's configurable limits and prices from the admin API. */
  async updatePlan(
    planId: PlanId,
    patch: {
      name?: string | undefined;
      noteLimit?: number | null | undefined;
      importBytesLimit?: number | null | undefined;
      monthlyRecallLimit?: number | null | undefined;
      monthlyChatLimit?: number | null | undefined;
      storageBytesLimit?: number | null | undefined;
      maxFileBytes?: number | null | undefined;
      monthlyMediaIngestLimit?: number | null | undefined;
      priceUsdMonthly?: number | undefined;
      priceUsdYearly?: number | undefined;
    },
  ): Promise<Plan> {
    const current = (await this.plans({ fresh: true }))[planId];
    const next: Plan = {
      id: planId,
      name: patch.name ?? current.name,
      noteLimit: patch.noteLimit !== undefined ? patch.noteLimit : current.noteLimit,
      importBytesLimit: patch.importBytesLimit !== undefined ? patch.importBytesLimit : current.importBytesLimit,
      monthlyRecallLimit: patch.monthlyRecallLimit !== undefined ? patch.monthlyRecallLimit : current.monthlyRecallLimit,
      monthlyChatLimit: patch.monthlyChatLimit !== undefined ? patch.monthlyChatLimit : current.monthlyChatLimit,
      storageBytesLimit: patch.storageBytesLimit !== undefined ? patch.storageBytesLimit : current.storageBytesLimit,
      maxFileBytes: patch.maxFileBytes !== undefined ? patch.maxFileBytes : current.maxFileBytes,
      monthlyMediaIngestLimit: patch.monthlyMediaIngestLimit !== undefined
        ? patch.monthlyMediaIngestLimit
        : current.monthlyMediaIngestLimit,
      priceUsdMonthly: patch.priceUsdMonthly !== undefined ? patch.priceUsdMonthly : current.priceUsdMonthly,
      priceUsdYearly: patch.priceUsdYearly !== undefined ? patch.priceUsdYearly : current.priceUsdYearly,
    };
    await this.pool.query(
      `insert into billing_plan (
         id, name, note_limit, import_bytes_limit, monthly_recall_limit, monthly_chat_limit,
         storage_bytes_limit, max_file_bytes, monthly_media_ingest_limit,
         price_usd_monthly, price_usd_yearly, updated_at
       )
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
       on conflict (id) do update set
         name = excluded.name,
         note_limit = excluded.note_limit,
         import_bytes_limit = excluded.import_bytes_limit,
         monthly_recall_limit = excluded.monthly_recall_limit,
         monthly_chat_limit = excluded.monthly_chat_limit,
         storage_bytes_limit = excluded.storage_bytes_limit,
         max_file_bytes = excluded.max_file_bytes,
         monthly_media_ingest_limit = excluded.monthly_media_ingest_limit,
         price_usd_monthly = excluded.price_usd_monthly,
         price_usd_yearly = excluded.price_usd_yearly,
         updated_at = now()`,
      [
        next.id,
        next.name,
        next.noteLimit,
        next.importBytesLimit,
        next.monthlyRecallLimit,
        next.monthlyChatLimit,
        next.storageBytesLimit,
        next.maxFileBytes,
        next.monthlyMediaIngestLimit,
        next.priceUsdMonthly,
        next.priceUsdYearly,
      ],
    );
    this.plansCache = null;
    return next;
  }

  /** Set sparse per-account limit overrides (e.g. bump one user's import or recall cap). */
  async setLimitOverrides(userId: string, overrides: LimitOverrides): Promise<BillingAccount> {
    const result = await this.pool.query(
      `insert into billing_account (user_id, plan, status, limit_overrides, updated_at)
       values ($1, 'free', 'none', $2::jsonb, now())
       on conflict (user_id) do update set
         limit_overrides = excluded.limit_overrides,
         updated_at = now()
       returning *`,
      [userId, JSON.stringify(overrides)],
    );
    return mapAccount(result.rows[0]);
  }

  async account(userId: string): Promise<BillingAccount | null> {
    const result = await this.pool.query("select * from billing_account where user_id = $1", [userId]);
    return result.rowCount === 0 ? null : mapAccount(result.rows[0]);
  }

  /** Live notes in a space. Cached briefly; see USAGE_COUNT_TTL_MS. */
  async liveNotes(ownerId: string, options: { fresh?: boolean } = {}): Promise<number> {
    const cached = this.noteCounts.get(ownerId);
    if (!options.fresh && cached && Date.now() - cached.at < USAGE_COUNT_TTL_MS) return cached.count;
    const result = await this.pool.query(
      "select count(*)::int as count from node where owner_id = $1 and deleted_at is null",
      [ownerId],
    );
    const count = Number(result.rows[0]?.count ?? 0);
    this.noteCounts.set(ownerId, { count, at: Date.now() });
    return count;
  }

  /** Total bytes of imported document text (`source.content_text`) in a space. */
  async importedBytes(ownerId: string, options: { fresh?: boolean } = {}): Promise<number> {
    const cached = this.importByteTotals.get(ownerId);
    if (!options.fresh && cached && Date.now() - cached.at < USAGE_COUNT_TTL_MS) return cached.bytes;
    const result = await this.pool.query(
      "select coalesce(sum(octet_length(content_text)), 0)::bigint as bytes from source where owner_id = $1",
      [ownerId],
    );
    const bytes = Number(result.rows[0]?.bytes ?? 0);
    this.importByteTotals.set(ownerId, { bytes, at: Date.now() });
    return bytes;
  }

  /** Reflect a newly ingested source in the cached byte total immediately. */
  noteImportAdded(ownerId: string, addedBytes: number): void {
    const cached = this.importByteTotals.get(ownerId);
    if (cached) cached.bytes += Math.max(0, addedBytes);
  }

  /** Drop cached note-count, imported-byte, and media-storage totals so cleanup frees quota immediately. */
  invalidateUsage(ownerId: string): void {
    this.noteCounts.delete(ownerId);
    this.importByteTotals.delete(ownerId);
    this.storageByteTotals.delete(ownerId);
  }

  /** Total bytes of stored binary media assets (`source.byte_size` where `storage_uri is not null`). */
  async storageBytes(ownerId: string, options: { fresh?: boolean } = {}): Promise<number> {
    const cached = this.storageByteTotals.get(ownerId);
    if (!options.fresh && cached && Date.now() - cached.at < USAGE_COUNT_TTL_MS) return cached.bytes;
    const result = await this.pool.query(
      "select coalesce(sum(byte_size), 0)::bigint as bytes from source where owner_id = $1 and storage_uri is not null",
      [ownerId],
    );
    const bytes = Number(result.rows[0]?.bytes ?? 0);
    this.storageByteTotals.set(ownerId, { bytes, at: Date.now() });
    return bytes;
  }

  /** Reflect a newly finalized binary source in the cached media storage total immediately. */
  noteStorageAdded(ownerId: string, addedBytes: number): void {
    const cached = this.storageByteTotals.get(ownerId);
    if (cached) cached.bytes += Math.max(0, addedBytes);
  }

  /** Current UTC month's finalized multimodal media ingest count for an owner space. */
  async monthlyMediaIngests(ownerId: string, periodYm: string = utcPeriodYm()): Promise<number> {
    const result = await this.pool.query(
      "select media_ingests from billing_monthly_usage where owner_id = $1 and period_ym = $2",
      [ownerId, periodYm],
    );
    return Number(result.rows[0]?.media_ingests ?? 0);
  }

  /** Atomically increment this UTC month's multimodal media ingest counter and return the new total. */
  async recordMediaIngest(ownerId: string, periodYm: string = utcPeriodYm()): Promise<number> {
    const result = await this.pool.query(
      `insert into billing_monthly_usage (owner_id, period_ym, media_ingests, updated_at)
       values ($1, $2, 1, now())
       on conflict (owner_id, period_ym) do update set
         media_ingests = billing_monthly_usage.media_ingests + 1,
         updated_at = now()
       returning media_ingests`,
      [ownerId, periodYm],
    );
    return Number(result.rows[0]?.media_ingests ?? 1);
  }

  /** Current UTC month's recall count for an owner space. */
  async monthlyRecalls(ownerId: string, periodYm: string = utcPeriodYm()): Promise<number> {
    const result = await this.pool.query(
      "select recalls from billing_monthly_usage where owner_id = $1 and period_ym = $2",
      [ownerId, periodYm],
    );
    return Number(result.rows[0]?.recalls ?? 0);
  }

  /**
   * Atomically increment this UTC month's recall counter and return the new total.
   */
  async recordRecall(ownerId: string, periodYm: string = utcPeriodYm()): Promise<number> {
    const result = await this.pool.query(
      `insert into billing_monthly_usage (owner_id, period_ym, recalls, updated_at)
       values ($1, $2, 1, now())
       on conflict (owner_id, period_ym) do update set
         recalls = billing_monthly_usage.recalls + 1,
         updated_at = now()
       returning recalls`,
      [ownerId, periodYm],
    );
    return Number(result.rows[0]?.recalls ?? 1);
  }

  /** Current UTC month's AI graph-chat call count for an owner space. */
  async monthlyChats(ownerId: string, periodYm: string = utcPeriodYm()): Promise<number> {
    const result = await this.pool.query(
      "select chats from billing_monthly_usage where owner_id = $1 and period_ym = $2",
      [ownerId, periodYm],
    );
    return Number(result.rows[0]?.chats ?? 0);
  }

  /** Atomically increment this UTC month's AI graph-chat counter and return the new total. */
  async recordChat(ownerId: string, periodYm: string = utcPeriodYm()): Promise<number> {
    const result = await this.pool.query(
      `insert into billing_monthly_usage (owner_id, period_ym, chats, updated_at)
       values ($1, $2, 1, now())
       on conflict (owner_id, period_ym) do update set
         chats = billing_monthly_usage.chats + 1,
         updated_at = now()
       returning chats`,
      [ownerId, periodYm],
    );
    return Number(result.rows[0]?.chats ?? 1);
  }

  /**
   * Record a webhook id; false when it was already handled. Providers retry,
   * so every delivery passes through here before it changes anything.
   */
  async claimWebhook(webhookId: string, eventType: string): Promise<boolean> {
    const result = await this.pool.query(
      `insert into billing_webhook_event (webhook_id, event_type) values ($1, $2)
       on conflict (webhook_id) do nothing`,
      [webhookId, eventType],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** Forget a claimed webhook, so the provider's retry is handled after a failure. */
  async releaseWebhook(webhookId: string): Promise<void> {
    await this.pool.query("delete from billing_webhook_event where webhook_id = $1", [webhookId]);
  }

  /**
   * Apply a subscription event. The user comes from the checkout's metadata,
   * else from the customer or subscription id an earlier event recorded.
   * Returns the user it applied to, or null when it matches nobody.
   *
   * An active founding window is never downgraded by a non-active provider
   * event; if a founding member subscribes to a paid plan (`active`), the paid
   * subscription takes over while preserving `founding_ends_at`.
   */
  /** The user a subscription event is about: its metadata, else the subscription or customer we know. */
  async userIdFor(update: SubscriptionUpdate): Promise<string | null> {
    if (update.userId) return update.userId;
    const found = await this.pool.query(
      `select user_id from billing_account
       where provider_subscription_id = $1 or ($2::text is not null and provider_customer_id = $2)
       order by (provider_subscription_id = $1) desc limit 1`,
      [update.providerSubscriptionId, update.providerCustomerId],
    );
    return found.rowCount ? String(found.rows[0].user_id) : null;
  }

  async applySubscription(update: SubscriptionUpdate): Promise<string | null> {
    const userId = await this.userIdFor(update);
    if (!userId) return null;
    const exists = await this.pool.query("select 1 from app_user where id = $1", [userId]);
    if (!exists.rowCount) return null;
    await this.pool.query(
      `insert into billing_account (
         user_id, plan, status, provider, provider_customer_id, provider_subscription_id,
         product_id, current_period_end, cancel_at_period_end, updated_at)
       values ($1, $2, $3, 'dodo', $4, $5, $6, $7, $8, now())
       on conflict (user_id) do update set
         plan = case
           when billing_account.status = 'founding'
                and (billing_account.founding_ends_at is null or billing_account.founding_ends_at > now())
                and excluded.status <> 'active'
           then billing_account.plan
           else excluded.plan
         end,
         status = case
           when billing_account.status = 'founding'
                and (billing_account.founding_ends_at is null or billing_account.founding_ends_at > now())
                and excluded.status <> 'active'
           then billing_account.status
           else excluded.status
         end,
         provider = excluded.provider,
         provider_customer_id = coalesce(excluded.provider_customer_id, billing_account.provider_customer_id),
         provider_subscription_id = excluded.provider_subscription_id,
         product_id = excluded.product_id,
         current_period_end = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end,
         updated_at = now()`,
      [
        userId,
        update.plan,
        update.status,
        update.providerCustomerId,
        update.providerSubscriptionId,
        update.productId,
        update.currentPeriodEnd,
        update.cancelAtPeriodEnd,
      ],
    );
    this.invalidateUsage(userId);
    return userId;
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }
}
