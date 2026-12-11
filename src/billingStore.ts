import pg from "pg";
import type { BillingAccount, PlanId, SubscriptionUpdate } from "./billing.js";

const { Pool } = pg;

/**
 * How long a note count is reused before the write gate counts again. A
 * count per write would be one more query on the hottest path; a minute of
 * staleness lets an agent overshoot its limit by at most a minute of writes,
 * which costs nothing and blocks nobody wrongly.
 */
const NOTE_COUNT_TTL_MS = 60_000;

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
  };
}

/** The billing_account table (db/migrations/032_billing.sql). */
export class BillingStore {
  private pool: pg.Pool;
  private noteCounts = new Map<string, { count: number; at: number }>();

  constructor(options: { connectionString: string }) {
    this.pool = new Pool({ connectionString: options.connectionString, max: 2, keepAlive: true });
    this.pool.on("error", (error) => {
      console.error("[pg-pool] idle client error:", error.message);
    });
  }

  async account(userId: string): Promise<BillingAccount | null> {
    const result = await this.pool.query("select * from billing_account where user_id = $1", [userId]);
    return result.rowCount === 0 ? null : mapAccount(result.rows[0]);
  }

  /** Live notes in a space. Cached briefly; see NOTE_COUNT_TTL_MS. */
  async liveNotes(ownerId: string, options: { fresh?: boolean } = {}): Promise<number> {
    const cached = this.noteCounts.get(ownerId);
    if (!options.fresh && cached && Date.now() - cached.at < NOTE_COUNT_TTL_MS) return cached.count;
    const result = await this.pool.query(
      "select count(*)::int as count from node where owner_id = $1 and deleted_at is null",
      [ownerId],
    );
    const count = Number(result.rows[0]?.count ?? 0);
    this.noteCounts.set(ownerId, { count, at: Date.now() });
    return count;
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
   * A founding account is never changed by a provider event: if a founding
   * member subscribes anyway, the subscription ids are recorded (so they can
   * manage or cancel it in the portal) but the account stays founding.
   */
  async applySubscription(update: SubscriptionUpdate): Promise<string | null> {
    let userId = update.userId;
    if (!userId) {
      const found = await this.pool.query(
        `select user_id from billing_account
         where provider_subscription_id = $1 or ($2::text is not null and provider_customer_id = $2)
         order by (provider_subscription_id = $1) desc limit 1`,
        [update.providerSubscriptionId, update.providerCustomerId],
      );
      userId = found.rowCount ? String(found.rows[0].user_id) : null;
    }
    if (!userId) return null;
    const exists = await this.pool.query("select 1 from app_user where id = $1", [userId]);
    if (!exists.rowCount) return null;
    await this.pool.query(
      `insert into billing_account (
         user_id, plan, status, provider, provider_customer_id, provider_subscription_id,
         product_id, current_period_end, cancel_at_period_end, updated_at)
       values ($1, $2, $3, 'dodo', $4, $5, $6, $7, $8, now())
       on conflict (user_id) do update set
         plan = case when billing_account.status = 'founding' then billing_account.plan else excluded.plan end,
         status = case when billing_account.status = 'founding' then billing_account.status else excluded.status end,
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
    this.noteCounts.delete(userId);
    return userId;
  }
}
