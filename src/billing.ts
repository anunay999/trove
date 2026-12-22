/**
 * Paid plans for the hosted service.
 *
 * Trove is MIT-licensed and self-hostable, and a self-hosted instance has no plans at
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
 * must be right (the webhook signature, plan limits, founding expiry, and the
 * mapping from a provider event to the plan a user holds) are tested without a
 * database. The tables live in src/billingStore.ts (039_billing.sql).
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type PlanId = "free" | "pro";
export type BillingInterval = "monthly" | "yearly";
export type LimitMetric = "notes" | "import_bytes" | "recalls" | "chats" | "storage_bytes" | "media_ingests";

export const MB = 1024 * 1024;

/** Founding members keep Pro free until this instant, then pay $10/month. */
export const FOUNDING_ENDS_AT = "2027-03-31T23:59:59Z";
export const FOUNDING_PRICE_USD_MONTHLY = 10;

export type PlanLimits = {
  /** Live notes a user may keep in their own space. null = unlimited. */
  noteLimit: number | null;
  /** Total bytes of imported document text (source.content_text). null = unlimited. */
  importBytesLimit: number | null;
  /** Monthly recall calls in UTC calendar month. null = unlimited. */
  monthlyRecallLimit: number | null;
  /** Monthly narrated graph-chat LLM calls in UTC calendar month. null = unlimited. */
  monthlyChatLimit: number | null;
  /** Total bytes of stored binary media assets (source.byte_size). null = unlimited. */
  storageBytesLimit: number | null;
  /** Maximum single uploaded media file size in bytes. null = unlimited. */
  maxFileBytes: number | null;
  /** Monthly multimodal media ingests finalized in UTC calendar month. null = unlimited. */
  monthlyMediaIngestLimit: number | null;
};

export type Plan = PlanLimits & {
  id: PlanId;
  name: string;
  /** List price in US dollars a month; the checkout shows local currency and tax. */
  priceUsdMonthly: number;
  /** List price in US dollars a year (0 on Free). */
  priceUsdYearly: number;
};

export type LimitOverrides = {
  noteLimit?: number | null | undefined;
  importBytesLimit?: number | null | undefined;
  monthlyRecallLimit?: number | null | undefined;
  monthlyChatLimit?: number | null | undefined;
  storageBytesLimit?: number | null | undefined;
  maxFileBytes?: number | null | undefined;
  monthlyMediaIngestLimit?: number | null | undefined;
};

/**
 * Default plans. Also seeded into `billing_plan` (migration 039_billing.sql) so
 * an admin can adjust limits live without redeploying; these defaults apply in
 * tests and before a DB row is read.
 */
export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    noteLimit: 250,
    importBytesLimit: 5 * MB,
    monthlyRecallLimit: 1_000,
    monthlyChatLimit: 30,
    storageBytesLimit: 50 * MB,
    maxFileBytes: 5 * MB,
    monthlyMediaIngestLimit: 15,
    priceUsdMonthly: 0,
    priceUsdYearly: 0,
  },
  pro: {
    id: "pro",
    name: "Pro",
    noteLimit: 5_000,
    importBytesLimit: 250 * MB,
    monthlyRecallLimit: 25_000,
    monthlyChatLimit: 1_000,
    storageBytesLimit: 500 * MB,
    maxFileBytes: 15 * MB,
    monthlyMediaIngestLimit: 200,
    priceUsdMonthly: 15,
    priceUsdYearly: 144,
  },
};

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
  foundingEndsAt: string | null;
  limitOverrides: LimitOverrides;
};

/** Whether an account is a founding member (free until foundingEndsAt, then $10/mo). */
export function isFoundingMember(account: BillingAccount | null): boolean {
  if (!account) return false;
  return account.status === "founding" || account.foundingEndsAt !== null;
}

/** Whether the account's complimentary founding Pro window is still active right now. */
export function isFoundingFreeActive(account: BillingAccount | null, now: Date = new Date()): boolean {
  if (!account || account.status !== "founding") return false;
  if (!account.foundingEndsAt) return true;
  return new Date(account.foundingEndsAt).getTime() > now.getTime();
}

/** The plan an account is entitled to right now. */
export function effectivePlan(account: BillingAccount | null, now: Date = new Date()): PlanId {
  if (!account || account.plan === "free") return "free";
  if (account.status === "active") return account.plan;
  if (account.status === "founding") {
    return isFoundingFreeActive(account, now) ? account.plan : "free";
  }
  if (GRACE_STATUSES.has(account.status) && account.currentPeriodEnd) {
    return new Date(account.currentPeriodEnd).getTime() > now.getTime() ? account.plan : "free";
  }
  return "free";
}

/** Merge base plan limits with optional per-account sparse overrides. */
export function resolvePlanLimits(plan: Plan, overrides?: LimitOverrides | null): Plan {
  if (!overrides) return plan;
  return {
    ...plan,
    noteLimit: overrides.noteLimit !== undefined ? overrides.noteLimit : plan.noteLimit,
    importBytesLimit: overrides.importBytesLimit !== undefined ? overrides.importBytesLimit : plan.importBytesLimit,
    monthlyRecallLimit: overrides.monthlyRecallLimit !== undefined ? overrides.monthlyRecallLimit : plan.monthlyRecallLimit,
    monthlyChatLimit: overrides.monthlyChatLimit !== undefined ? overrides.monthlyChatLimit : plan.monthlyChatLimit,
    storageBytesLimit: overrides.storageBytesLimit !== undefined ? overrides.storageBytesLimit : plan.storageBytesLimit,
    maxFileBytes: overrides.maxFileBytes !== undefined ? overrides.maxFileBytes : plan.maxFileBytes,
    monthlyMediaIngestLimit: overrides.monthlyMediaIngestLimit !== undefined
      ? overrides.monthlyMediaIngestLimit
      : plan.monthlyMediaIngestLimit,
  };
}

/** Current UTC calendar month key, e.g. "2026-12". */
export function utcPeriodYm(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/** ISO timestamp when the current UTC calendar month resets. */
export function nextUtcMonthIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0)).toISOString();
}

// ---- configuration -----------------------------------------------------------

export type BillingConfig = {
  apiKey: string;
  webhookKey: string;
  baseUrl: string;
  proProductId: string;
  proAnnualProductId: string | null;
  proFoundingProductId: string | null;
};

/**
 * Billing is on when the provider key, the webhook key and the Pro product are
 * all set. Anything less is off, never half-on: a checkout with no webhook
 * would take money and never grant the plan.
 */
type BillingEnv = Partial<Record<
  | "DODO_PAYMENTS_API_KEY"
  | "DODO_PAYMENTS_WEBHOOK_KEY"
  | "DODO_PAYMENTS_ENVIRONMENT"
  | "TROVE_PRO_PRODUCT_ID"
  | "TROVE_PRO_ANNUAL_PRODUCT_ID"
  | "TROVE_PRO_FOUNDING_PRODUCT_ID",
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
    TROVE_PRO_ANNUAL_PRODUCT_ID: process.env.TROVE_PRO_ANNUAL_PRODUCT_ID,
    TROVE_PRO_FOUNDING_PRODUCT_ID: process.env.TROVE_PRO_FOUNDING_PRODUCT_ID,
  };
}

export function billingConfigFromEnv(env: BillingEnv = billingEnvFromProcess()): BillingConfig | null {
  const apiKey = env.DODO_PAYMENTS_API_KEY?.trim();
  const webhookKey = env.DODO_PAYMENTS_WEBHOOK_KEY?.trim();
  const proProductId = env.TROVE_PRO_PRODUCT_ID?.trim();
  if (!apiKey || !webhookKey || !proProductId) return null;
  const envName = env.DODO_PAYMENTS_ENVIRONMENT?.trim().toLowerCase();
  const live = envName === "live" || envName === "live_mode";
  return {
    apiKey,
    webhookKey,
    proProductId,
    proAnnualProductId: env.TROVE_PRO_ANNUAL_PRODUCT_ID?.trim() || null,
    proFoundingProductId: env.TROVE_PRO_FOUNDING_PRODUCT_ID?.trim() || null,
    baseUrl: live ? "https://live.dodopayments.com" : "https://test.dodopayments.com",
  };
}

/** All configured Dodo product IDs that grant the Pro plan. */
export function proProductIds(config: BillingConfig): Set<string> {
  const ids = new Set<string>([config.proProductId]);
  if (config.proAnnualProductId) ids.add(config.proAnnualProductId);
  if (config.proFoundingProductId) ids.add(config.proFoundingProductId);
  return ids;
}

/** A missing rate must never silently turn into a different subscription. */
export function productIdForCheckout(
  config: BillingConfig,
  options: { interval?: BillingInterval | undefined; founding?: boolean | undefined } = {},
): string | null {
  if (options.interval === "yearly") return config.proAnnualProductId;
  return options.founding ? config.proFoundingProductId : config.proProductId;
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
export function subscriptionUpdateFromEvent(
  payload: unknown,
  proProductOrSet: string | Set<string>,
): SubscriptionUpdate | null {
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
  const isProProduct = typeof proProductOrSet === "string"
    ? productId === proProductOrSet
    : productId !== null && proProductOrSet.has(productId);
  return {
    userId: str(metadata.trove_user_id),
    // An unknown product is not Pro: only a configured Pro product grants it.
    plan: isProProduct ? "pro" : "free",
    status,
    providerCustomerId: str(customer.customer_id),
    providerSubscriptionId: subscriptionId,
    productId,
    // Dodo includes the grace deadline on any event with a past_due snapshot.
    // The renewal date can already have passed when that window opens.
    currentPeriodEnd: (status === "past_due" ? str(subscription.past_due_ends_at) : null)
      ?? str(subscription.next_billing_date),
    cancelAtPeriodEnd: subscription.cancel_at_next_billing_date === true,
  };
}

// ---- provider API ------------------------------------------------------------

export class BillingProviderError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function providerRequest(
  config: BillingConfig,
  path: string,
  body: unknown,
  method: "POST" | "PATCH" = "POST",
): Promise<Record<string, unknown>> {
  const response = await fetch(`${config.baseUrl}${path}`, {
    method,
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

/** Return the hosted checkout URL, or null if the requested rate isn't configured. */
export async function createCheckout(
  config: BillingConfig,
  input: {
    userId: string;
    email: string | null;
    name: string | null;
    customerId: string | null;
    returnUrl: string;
    interval?: BillingInterval;
    founding?: boolean;
  },
): Promise<string | null> {
  const productId = productIdForCheckout(config, {
    interval: input.interval,
    founding: input.founding,
  });
  if (!productId) return null;
  const customer = input.customerId
    ? { customer_id: input.customerId }
    : input.email
      ? { email: input.email, name: input.name ?? input.email }
      : undefined;
  const result = await providerRequest(config, "/checkouts", {
    product_cart: [{ product_id: productId, quantity: 1 }],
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

const TERMINAL_SUBSCRIPTION_STATUSES = new Set(["none", "cancelled", "expired", "failed", "founding"]);

/** Whether a billing account holds a live recurring provider subscription that should be cancelled on account deletion. */
export function hasCancelableSubscription(
  account: BillingAccount | null,
): account is BillingAccount & { providerSubscriptionId: string } {
  if (!account || !account.providerSubscriptionId) return false;
  return !TERMINAL_SUBSCRIPTION_STATUSES.has(account.status);
}

/**
 * Immediately cancel a recurring Dodo Payments subscription (used during
 * permanent account deletion so no future billing cycle can fire).
 * Treats 404 as already gone.
 */
export async function cancelSubscription(config: BillingConfig, subscriptionId: string): Promise<void> {
  try {
    await providerRequest(
      config,
      `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      {
        status: "cancelled",
        cancel_at_next_billing_date: false,
      },
      "PATCH",
    );
  } catch (error) {
    if (error instanceof BillingProviderError && error.status === 404) return;
    throw error;
  }
}

// ---- quota gates -------------------------------------------------------------

function formatMb(bytes: number): string {
  const mb = bytes / MB;
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

export class PlanLimitError extends Error {
  readonly code = "plan_limit";
  readonly metric: LimitMetric;
  readonly limit: number;
  readonly resetsAt?: string;

  constructor(
    readonly plan: Plan,
    readonly used: number,
    options: { metric?: LimitMetric; limit?: number; resetsAt?: string; fileTooLarge?: boolean } = {},
  ) {
    const metric = options.metric ?? "notes";
    const limit = options.limit ?? (
      metric === "notes"
        ? (plan.noteLimit ?? 0)
        : metric === "import_bytes"
          ? (plan.importBytesLimit ?? 0)
          : metric === "storage_bytes"
            ? (plan.storageBytesLimit ?? 0)
            : metric === "media_ingests"
              ? (plan.monthlyMediaIngestLimit ?? 0)
              : metric === "chats"
                ? (plan.monthlyChatLimit ?? 0)
                : (plan.monthlyRecallLimit ?? 0)
    );
    let message: string;
    if (metric === "import_bytes") {
      message =
        `This Trove account is on the ${plan.name} plan, which includes ${formatMb(limit)} of imported text, `
        + `and it currently holds ${formatMb(used)}. Reading and recall still work. `
        + "Remove large imports at https://mytrove.in/usage#cleanup or upgrade to Pro at https://mytrove.in/usage for 250 MB of imports.";
    } else if (metric === "storage_bytes") {
      if (options.fileTooLarge) {
        message =
          `This file (${formatMb(used)}) exceeds the ${plan.name} plan's ${formatMb(limit)} single-file upload limit. `
          + "Upgrade to Pro at https://mytrove.in/usage for files up to 15 MB.";
      } else {
        message =
          `This Trove account is on the ${plan.name} plan, which includes ${formatMb(limit)} of media storage, `
          + `and it currently holds ${formatMb(used)}. Existing media stays readable and recall still works. `
          + "Upgrade to Pro at https://mytrove.in/usage for 500 MB of media storage.";
      }
    } else if (metric === "media_ingests") {
      const resetNote = options.resetsAt ? ` Your counter resets on ${options.resetsAt.slice(0, 10)}.` : "";
      message =
        `This Trove account is on the ${plan.name} plan, which includes ${limit.toLocaleString("en-US")} media uploads a month, `
        + `and has used ${used.toLocaleString("en-US")}.${resetNote} Text ingest, notes, and recall still work. `
        + "Upgrade to Pro at https://mytrove.in/usage for 200 monthly media uploads.";
    } else if (metric === "chats") {
      const resetNote = options.resetsAt ? ` Your counter resets on ${options.resetsAt.slice(0, 10)}.` : "";
      message =
        `This Trove account is on the ${plan.name} plan, which includes ${limit.toLocaleString("en-US")} AI graph-chat answers a month, `
        + `and has used ${used.toLocaleString("en-US")}.${resetNote} Direct recall, grep, and notes still work. `
        + "Upgrade to Pro at https://mytrove.in/usage for 1,000 monthly graph-chat answers.";
    } else if (metric === "recalls") {
      const resetNote = options.resetsAt ? ` Your counter resets on ${options.resetsAt.slice(0, 10)}.` : "";
      message =
        `This Trove account is on the ${plan.name} plan, which includes ${limit.toLocaleString("en-US")} recalls a month, `
        + `and has used ${used.toLocaleString("en-US")}.${resetNote} Direct reads, grep, and exports still work. `
        + "Upgrade to Pro at https://mytrove.in/usage for more monthly recalls.";
    } else {
      message =
        `This Trove account is on the ${plan.name} plan, which keeps ${limit.toLocaleString("en-US")} notes, `
        + `and it holds ${used.toLocaleString("en-US")}. Reading and recall still work. `
        + "To keep saving, clean up unused notes at https://mytrove.in/usage#cleanup, retire old ones with forget, or upgrade to Pro at https://mytrove.in/usage.";
    }
    super(message);
    this.metric = metric;
    this.limit = limit;
    if (options.resetsAt) this.resetsAt = options.resetsAt;
  }
}

/** Throws PlanLimitError when one more note would pass the plan's limit. */
export function assertRoomFor(planOrId: PlanId | Plan, liveNotes: number): void {
  const plan = typeof planOrId === "string" ? PLANS[planOrId] : planOrId;
  const limit = plan.noteLimit;
  if (limit !== null && liveNotes >= limit) {
    throw new PlanLimitError(plan, liveNotes, { metric: "notes", limit });
  }
}

/** Throws PlanLimitError when an incoming import would exceed the plan's imported-text byte limit. */
export function assertRoomForImport(planOrId: PlanId | Plan, importedBytes: number, incomingBytes: number): void {
  const plan = typeof planOrId === "string" ? PLANS[planOrId] : planOrId;
  const limit = plan.importBytesLimit;
  if (limit !== null && importedBytes + Math.max(0, incomingBytes) > limit) {
    throw new PlanLimitError(plan, importedBytes, { metric: "import_bytes", limit });
  }
}

/** Throws PlanLimitError when the caller has reached the plan's monthly recall limit. */
export function assertRoomForRecall(planOrId: PlanId | Plan, monthlyRecalls: number, now: Date = new Date()): void {
  const plan = typeof planOrId === "string" ? PLANS[planOrId] : planOrId;
  const limit = plan.monthlyRecallLimit;
  if (limit !== null && monthlyRecalls >= limit) {
    throw new PlanLimitError(plan, monthlyRecalls, {
      metric: "recalls",
      limit,
      resetsAt: nextUtcMonthIso(now),
    });
  }
}

/** Throws PlanLimitError when the caller has reached the plan's monthly AI graph-chat limit. */
export function assertRoomForChat(planOrId: PlanId | Plan, monthlyChats: number, now: Date = new Date()): void {
  const plan = typeof planOrId === "string" ? PLANS[planOrId] : planOrId;
  const limit = plan.monthlyChatLimit;
  if (limit !== null && monthlyChats >= limit) {
    throw new PlanLimitError(plan, monthlyChats, {
      metric: "chats",
      limit,
      resetsAt: nextUtcMonthIso(now),
    });
  }
}

/**
 * Throws PlanLimitError when a single media upload exceeds `maxFileBytes` or
 * would push total binary media storage past `storageBytesLimit`.
 */
export function assertRoomForStorage(
  planOrId: PlanId | Plan,
  usedStorageBytes: number,
  incomingBytes: number,
): void {
  const plan = typeof planOrId === "string" ? PLANS[planOrId] : planOrId;
  const incoming = Math.max(0, incomingBytes);
  if (plan.maxFileBytes !== null && incoming > plan.maxFileBytes) {
    throw new PlanLimitError(plan, incoming, {
      metric: "storage_bytes",
      limit: plan.maxFileBytes,
      fileTooLarge: true,
    });
  }
  const limit = plan.storageBytesLimit;
  if (limit !== null && usedStorageBytes + incoming > limit) {
    throw new PlanLimitError(plan, usedStorageBytes, {
      metric: "storage_bytes",
      limit,
    });
  }
}

/** Throws PlanLimitError when the caller has reached the plan's monthly media ingest limit. */
export function assertRoomForMediaIngest(
  planOrId: PlanId | Plan,
  usedMediaIngests: number,
  now: Date = new Date(),
): void {
  const plan = typeof planOrId === "string" ? PLANS[planOrId] : planOrId;
  const limit = plan.monthlyMediaIngestLimit;
  if (limit !== null && usedMediaIngests >= limit) {
    throw new PlanLimitError(plan, usedMediaIngests, {
      metric: "media_ingests",
      limit,
      resetsAt: nextUtcMonthIso(now),
    });
  }
}
