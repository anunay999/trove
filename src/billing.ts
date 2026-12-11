/**
 * Paid plans for the hosted service.
 *
 * Trove is AGPL and self-hostable, and a self-hosted instance has no plans at
 * all: billing is on only when a payment provider is configured, and with it
 * off every account is unlimited and nothing here runs. docs/billing.md is the
 * operator's guide.
 *
 * The provider is Dodo Payments, a merchant of record: it is the seller on the
 * receipt, collects and remits sales tax, VAT and GST, and pays out to the
 * operator's bank. That is what lets a solo operator in India sell to anyone
 * without registering for tax in every country a customer lives in.
 *
 * This module is deliberately free of I/O beyond `fetch`, so the parts that
 * must be right (the webhook signature, and the mapping from a provider event
 * to the plan a user holds) are tested without a database. The table these
 * results land in is src/billingStore.ts.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type PlanId = "free" | "pro";

export type Plan = {
  id: PlanId;
  name: string;
  /** Live notes a user may keep in their own space. null = unlimited. */
  noteLimit: number | null;
  /** List price in US dollars a month; the checkout shows local currency and tax. */
  priceUsdMonthly: number;
};

/**
 * The plans. Limits are constants, not configuration (see
 * tests/env-surface.test.ts): changing one is a reviewable diff.
 *
 * The free limit sits above what a typical user holds today (the median
 * account kept about 200 notes in December 2026) and below what a heavy daily
 * user reaches in a few weeks, so it is room to find out whether Trove helps,
 * not a permanent home for a working graph.
 */
export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", noteLimit: 1_000, priceUsdMonthly: 0 },
  pro: { id: "pro", name: "Pro", noteLimit: 50_000, priceUsdMonthly: 12 },
};

/** Provider statuses that keep a paid plan in force. */
const PAID_STATUSES = new Set(["active", "founding"]);

/**
 * Statuses where a payment failed or the plan was cancelled but the paid
 * period has not run out. The plan stays until `current_period_end`, so a card
 * that fails on renewal day does not cut an agent off mid-session.
 */
const GRACE_STATUSES = new Set(["on_hold", "past_due", "cancelled"]);

export type BillingAccount = {
  userId: string;
  plan: PlanId;
  status: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  productId: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
};

/** The plan an account is entitled to right now. */
export function effectivePlan(account: BillingAccount | null, now: Date = new Date()): PlanId {
  if (!account || account.plan === "free") return "free";
  if (PAID_STATUSES.has(account.status)) return account.plan;
  if (GRACE_STATUSES.has(account.status) && account.currentPeriodEnd) {
    return new Date(account.currentPeriodEnd).getTime() > now.getTime() ? account.plan : "free";
  }
  return "free";
}

// ---- configuration -----------------------------------------------------------

export type BillingConfig = {
  apiKey: string;
  webhookKey: string;
  baseUrl: string;
  proProductId: string;
};

/**
 * Billing is on when the provider key, the webhook key and the Pro product are
 * all set. Anything less is off, never half-on: a checkout with no webhook
 * would take money and never grant the plan.
 */
type BillingEnv = Partial<Record<
  "DODO_PAYMENTS_API_KEY" | "DODO_PAYMENTS_WEBHOOK_KEY" | "DODO_PAYMENTS_ENVIRONMENT" | "TROVE_PRO_PRODUCT_ID",
  string | undefined
>>;

// Each variable is read by its full name so tests/env-surface.test.ts can see which
// variables billing reads.
function billingEnvFromProcess(): BillingEnv {
  return {
    DODO_PAYMENTS_API_KEY: process.env.DODO_PAYMENTS_API_KEY,
    DODO_PAYMENTS_WEBHOOK_KEY: process.env.DODO_PAYMENTS_WEBHOOK_KEY,
    DODO_PAYMENTS_ENVIRONMENT: process.env.DODO_PAYMENTS_ENVIRONMENT,
    TROVE_PRO_PRODUCT_ID: process.env.TROVE_PRO_PRODUCT_ID,
  };
}

export function billingConfigFromEnv(env: BillingEnv = billingEnvFromProcess()): BillingConfig | null {
  const apiKey = env.DODO_PAYMENTS_API_KEY?.trim();
  const webhookKey = env.DODO_PAYMENTS_WEBHOOK_KEY?.trim();
  const proProductId = env.TROVE_PRO_PRODUCT_ID?.trim();
  if (!apiKey || !webhookKey || !proProductId) return null;
  const live = env.DODO_PAYMENTS_ENVIRONMENT?.trim().toLowerCase() === "live";
  return {
    apiKey,
    webhookKey,
    proProductId,
    baseUrl: live ? "https://live.dodopayments.com" : "https://test.dodopayments.com",
  };
}

// ---- webhooks (Standard Webhooks, https://www.standardwebhooks.com) ----------

/** Deliveries older or newer than this are refused, so a captured one cannot be replayed later. */
const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export class WebhookSignatureError extends Error {}

/**
 * Verify a Standard Webhooks signature and return the parsed payload.
 *
 * The signed content is `${id}.${timestamp}.${rawBody}`, HMAC-SHA256 under the
 * base64-decoded secret (a `whsec_` prefix is stripped first). The signature
 * header is a space-separated list of `v1,<base64>` entries, any of which may
 * match (providers send two while rotating a secret).
 */
export function verifyWebhook(
  secret: string,
  rawBody: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  now: Date = new Date(),
): unknown {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) throw new WebhookSignatureError("missing webhook headers");
  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt)) throw new WebhookSignatureError("bad webhook timestamp");
  if (Math.abs(now.getTime() / 1000 - sentAt) > WEBHOOK_TOLERANCE_SECONDS) {
    throw new WebhookSignatureError("webhook timestamp outside tolerance");
  }
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  const matched = signature.split(" ").some((entry) => {
    const [version, value] = entry.split(",", 2);
    if (version !== "v1" || !value) return false;
    const given = Buffer.from(value, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matched) throw new WebhookSignatureError("webhook signature mismatch");
  return JSON.parse(rawBody);
}

/** Sign a payload the way the provider does. For tests and local replays. */
export function signWebhook(secret: string, id: string, timestamp: string, rawBody: string): string {
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64")}`;
}

// ---- provider events -> account state ----------------------------------------

/** What a subscription event says about one user's account. */
export type SubscriptionUpdate = {
  userId: string | null;
  plan: PlanId;
  status: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string;
  productId: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
};

const SUBSCRIPTION_EVENT = /^subscription\./;

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Read a subscription webhook into an account update, or null for an event
 * that does not change a plan (payments, refunds, disputes: the subscription
 * events that follow them carry the state that matters).
 *
 * The user is found by the `trove_user_id` we put in the checkout's metadata;
 * when a provider event lacks it (a subscription changed from the provider's
 * dashboard), the store falls back to the customer id it already knows.
 */
export function subscriptionUpdateFromEvent(payload: unknown, proProductId: string): SubscriptionUpdate | null {
  if (!payload || typeof payload !== "object") return null;
  const { type, data } = payload as { type?: unknown; data?: unknown };
  if (typeof type !== "string" || !SUBSCRIPTION_EVENT.test(type) || !data || typeof data !== "object") return null;
  const subscription = data as Record<string, unknown>;
  const subscriptionId = str(subscription.subscription_id);
  if (!subscriptionId) return null;
  const customer = (subscription.customer ?? {}) as Record<string, unknown>;
  const metadata = (subscription.metadata ?? {}) as Record<string, unknown>;
  const productId = str(subscription.product_id);
  const status = str(subscription.status) ?? type.slice("subscription.".length);
  return {
    userId: str(metadata.trove_user_id),
    // An unknown product is not Pro: only the product this deployment sells grants it.
    plan: productId === proProductId ? "pro" : "free",
    status,
    providerCustomerId: str(customer.customer_id),
    providerSubscriptionId: subscriptionId,
    productId,
    currentPeriodEnd: str(subscription.next_billing_date),
    cancelAtPeriodEnd: subscription.cancel_at_next_billing_date === true,
  };
}

// ---- provider API ------------------------------------------------------------

export class BillingProviderError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function providerRequest(config: BillingConfig, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${config.baseUrl}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    // The provider's message can name a field; it never echoes the key.
    throw new BillingProviderError(`payment provider ${response.status}: ${text.slice(0, 300)}`, response.status);
  }
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

/** Start a hosted checkout for Pro and return the page to send the user to. */
export async function createCheckout(
  config: BillingConfig,
  input: { userId: string; email: string | null; name: string | null; customerId: string | null; returnUrl: string },
): Promise<string> {
  const customer = input.customerId
    ? { customer_id: input.customerId }
    : input.email
      ? { email: input.email, name: input.name ?? input.email }
      : undefined;
  const result = await providerRequest(config, "/checkouts", {
    product_cart: [{ product_id: config.proProductId, quantity: 1 }],
    ...(customer ? { customer } : {}),
    return_url: input.returnUrl,
    metadata: { trove_user_id: input.userId },
  });
  const url = str(result.checkout_url);
  if (!url) throw new BillingProviderError("payment provider returned no checkout page", 502);
  return url;
}

/** A one-time link to the provider's portal: change card, see invoices, cancel. */
export async function createPortalLink(config: BillingConfig, customerId: string, returnUrl: string): Promise<string> {
  const query = new URLSearchParams({ return_url: returnUrl });
  const result = await providerRequest(
    config,
    `/customers/${encodeURIComponent(customerId)}/customer-portal/session?${query}`,
    {},
  );
  const link = str(result.link);
  if (!link) throw new BillingProviderError("payment provider returned no portal link", 502);
  return link;
}

// ---- the write gate ----------------------------------------------------------

export class PlanLimitError extends Error {
  readonly code = "plan_limit";
  constructor(readonly plan: Plan, readonly used: number) {
    super(
      `This Trove account is on the ${plan.name} plan, which keeps ${plan.noteLimit?.toLocaleString("en-US")} notes, `
      + `and it holds ${used.toLocaleString("en-US")}. Reading and recall still work. `
      + "To keep saving, upgrade to Pro at https://mytrove.in/keys, or retire notes you no longer need with forget.",
    );
  }
}

/** Throws PlanLimitError when one more note would pass the plan's limit. */
export function assertRoomFor(plan: PlanId, liveNotes: number): void {
  const limit = PLANS[plan].noteLimit;
  if (limit !== null && liveNotes >= limit) throw new PlanLimitError(PLANS[plan], liveNotes);
}
