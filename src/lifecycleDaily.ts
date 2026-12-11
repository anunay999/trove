/**
 * The daily lifecycle pass: keeps each active account's Loops contact current
 * (plan, notes, last activity, whether an agent is connected) and sends the
 * time-based events: went quiet, annual renewal coming, founding Pro ending.
 *
 * Runs in-process every few hours when Loops is configured. One replica at a
 * time holds an advisory lock, and every event carries an idempotency key for
 * the window it fires in, so extra runs and extra replicas send nothing twice.
 */

import type pg from "pg";
import type { BillingStore } from "./billingStore.js";
import {
  billingContactProperties,
  dailyLifecycleEvents,
  type Lifecycle,
} from "./lifecycle.js";

/** How often the pass runs. Events fire on one day only, so any interval under a day works. */
export const LIFECYCLE_DAILY_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** First run after boot, so a deploy does not stampede Loops. */
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;
/** Upper bound on accounts touched in one pass. */
const MAX_ACCOUNTS_PER_PASS = 5_000;
const LOCK_KEY = "trove_lifecycle_daily";

type Row = {
  id: string;
  email: string;
  display_name: string | null;
  live_notes: number;
  last_active_at: Date | null;
  key_used: boolean;
};

export async function runLifecycleDailyPass(options: {
  pool: pg.Pool;
  lifecycle: Lifecycle;
  billingStore: BillingStore | null;
  products: { annualProductId: string | null; foundingProductId: string | null };
  now?: Date;
}): Promise<{ accounts: number; events: number } | null> {
  const { pool, lifecycle, billingStore, products } = options;
  if (!lifecycle.emailsEnabled) return null;
  const now = options.now ?? new Date();
  const client = await pool.connect();
  try {
    const lock = await client.query("select pg_try_advisory_lock(hashtext($1)) as locked", [LOCK_KEY]);
    if (lock.rows[0]?.locked !== true) return null;
    try {
      const result = await client.query<Row>(
        `select u.id, u.email, u.display_name,
                (select count(*)::int from node n where n.owner_id = u.id and n.deleted_at is null) as live_notes,
                greatest(
                  (select max(e.created_at) from graph_event e where e.owner_id = u.id),
                  (select max(k.last_used_at) from user_api_key k where k.user_id = u.id)
                ) as last_active_at,
                exists (select 1 from user_api_key k where k.user_id = u.id and k.last_used_at is not null) as key_used
         from app_user u
         where u.status = 'active' and u.email is not null
         order by u.created_at
         limit $1`,
        [MAX_ACCOUNTS_PER_PASS],
      );
      let events = 0;
      for (const row of result.rows) {
        const account = billingStore ? await billingStore.account(row.id) : null;
        const lastActiveAt = row.last_active_at ? new Date(row.last_active_at).toISOString() : null;
        const contact = {
          email: row.email,
          userId: row.id,
          properties: {
            notesCount: row.live_notes,
            agentConnected: row.key_used || row.live_notes > 0,
            ...(lastActiveAt ? { lastActiveAt } : {}),
            ...(account ? billingContactProperties(account, products) : { plan: "free" }),
          },
        };
        const due = dailyLifecycleEvents({
          user: { id: row.id, email: row.email, displayName: row.display_name },
          account,
          liveNotes: row.live_notes,
          lastActiveAt,
          annualProductId: products.annualProductId,
        }, now);
        if (due.length === 0) {
          await lifecycle.updateContact(contact);
        } else {
          for (const event of due) await lifecycle.track(contact, event);
          events += due.length;
        }
      }
      return { accounts: result.rows.length, events };
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1))", [LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

/** Start the recurring pass. Returns a stop function. */
export function startLifecycleDaily(run: () => Promise<unknown>): () => void {
  const tick = () => {
    void run().catch((error) => {
      console.warn("[lifecycle] daily pass failed:", error instanceof Error ? error.message : error);
    });
  };
  const first = setTimeout(tick, FIRST_RUN_DELAY_MS);
  const every = setInterval(tick, LIFECYCLE_DAILY_INTERVAL_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
