import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";
import type { BillingStore } from "../src/billingStore.js";
import type { UserStore } from "../src/users.js";
import {
  FOUNDING_ENDS_AT,
  MB,
  PLANS,
  PlanLimitError,
  WebhookSignatureError,
  assertRoomFor,
  assertRoomForChat,
  assertRoomForImport,
  assertRoomForMediaIngest,
  assertRoomForRecall,
  assertRoomForStorage,
  billingConfigFromEnv,
  effectivePlan,
  isFoundingFreeActive,
  isFoundingMember,
  nextUtcMonthIso,
  proProductIds,
  productIdForCheckout,
  resolvePlanLimits,
  signWebhook,
  subscriptionUpdateFromEvent,
  utcPeriodYm,
  verifyWebhook,
  type BillingAccount,
  type BillingConfig,
  type SubscriptionUpdate,
} from "../src/billing.js";

const SECRET = `whsec_${Buffer.from("trove-test-webhook-secret").toString("base64")}`;
const NOW = new Date("2026-12-11T12:00:00Z");
const TIMESTAMP = String(Math.floor(NOW.getTime() / 1000));

function account(overrides: Partial<BillingAccount>): BillingAccount {
  return {
    userId: "u1",
    plan: "pro",
    status: "active",
    providerCustomerId: "cus_1",
    providerSubscriptionId: "sub_1",
    productId: "pdt_pro",
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    foundingEndsAt: null,
    limitOverrides: {},
    ...overrides,
  };
}

describe("billing configuration", () => {
  it("is off unless the key, the webhook key and the product are all set", () => {
    assert.equal(billingConfigFromEnv({}), null);
    assert.equal(billingConfigFromEnv({ DODO_PAYMENTS_API_KEY: "k", DODO_PAYMENTS_WEBHOOK_KEY: "w" }), null);
    assert.equal(billingConfigFromEnv({ DODO_PAYMENTS_API_KEY: "k", TROVE_PRO_PRODUCT_ID: "p" }), null);
    const config = billingConfigFromEnv({ DODO_PAYMENTS_API_KEY: "k", DODO_PAYMENTS_WEBHOOK_KEY: "w", TROVE_PRO_PRODUCT_ID: "p" });
    assert.equal(config?.baseUrl, "https://test.dodopayments.com");
  });

  it("selects the live API host only for live or live_mode", () => {
    const env = {
      DODO_PAYMENTS_API_KEY: "k",
      DODO_PAYMENTS_WEBHOOK_KEY: "w",
      TROVE_PRO_PRODUCT_ID: "p_monthly",
      TROVE_PRO_ANNUAL_PRODUCT_ID: "p_annual",
      TROVE_PRO_FOUNDING_PRODUCT_ID: "p_founding",
    };
    for (const envName of ["test_mode", "production", ""]) {
      const config = billingConfigFromEnv({ ...env, DODO_PAYMENTS_ENVIRONMENT: envName });
      assert.equal(config?.baseUrl, "https://test.dodopayments.com");
    }
    for (const envName of ["live", "live_mode", "LIVE_MODE"]) {
      const config = billingConfigFromEnv({ ...env, DODO_PAYMENTS_ENVIRONMENT: envName });
      assert.equal(config?.baseUrl, "https://live.dodopayments.com");
      assert.deepEqual([...proProductIds(config!)], ["p_monthly", "p_annual", "p_founding"]);
      assert.equal(productIdForCheckout(config!, { interval: "monthly" }), "p_monthly");
      assert.equal(productIdForCheckout(config!, { interval: "yearly" }), "p_annual");
      assert.equal(productIdForCheckout(config!, { interval: "monthly", founding: true }), "p_founding");
    }
  });
});

describe("hosted billing routes", () => {
  const config: BillingConfig = {
    apiKey: "unused",
    webhookKey: SECRET,
    baseUrl: "https://provider.invalid",
    proProductId: "p_monthly",
    proAnnualProductId: "p_annual",
    proFoundingProductId: "p_founding",
  };
  const founding = account({ status: "founding", foundingEndsAt: "2020-01-01T00:00:00Z", providerCustomerId: null });

  function appFor(store: Partial<BillingStore>, billing = config) {
    return createApp({
      store: new InMemoryGraphStore({ embeddings: null }),
      billing,
      billingStore: store as BillingStore,
      userStore: { userById: async () => null } as unknown as UserStore,
      authorizeRequest: async () => ({
        actorId: "member", mode: "clerk", interfaceId: "http", requestId: "req-1", scopes: ["graph:read"],
        identity: { userId: "u1", clerkUserId: "member", email: "member@example.org", role: "member", status: "active" },
      }),
    });
  }

  it("never substitutes another price when the requested product is missing", async (t) => {
    const provider = t.mock.method(globalThis, "fetch", async () => Response.json({ checkout_url: "https://checkout.invalid" }));
    for (const [member, interval, missing] of [
      [null, "yearly", { proAnnualProductId: null }],
      [founding, "monthly", { proFoundingProductId: null }],
      // Even when the founding rate is available, it cannot replace an annual request.
      [founding, "yearly", { proAnnualProductId: null }],
      [founding, "yearly", { proAnnualProductId: null, proFoundingProductId: null }],
    ] as const) {
      const app = appFor({ account: async () => member }, { ...config, ...missing });
      const res = await app.request("/v1/billing/checkout", { method: "POST", body: JSON.stringify({ interval }) });
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: "checkout_unavailable", message: "The selected billing option is unavailable." });
    }
    assert.equal(provider.mock.callCount(), 0);
  });

  it("starts the selected subscription for the signed-in user and returns the hosted URL", async (t) => {
    const calls: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "https://provider.invalid/checkouts");
      assert.equal(init.method, "POST");
      calls.push(JSON.parse(String(init.body)));
      return Response.json({ checkout_url: "https://checkout.invalid" });
    });
    for (const [member, interval, product] of [
      [null, "monthly", "p_monthly"], [null, "yearly", "p_annual"],
      [founding, "monthly", "p_founding"], [founding, "yearly", "p_annual"],
    ] as const) {
      const app = appFor({ account: async () => member });
      const res = await app.request("https://trove.example/v1/billing/checkout", {
        method: "POST", body: JSON.stringify({ interval }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { url: "https://checkout.invalid" });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls.pop(), {
        product_cart: [{ product_id: product, quantity: 1 }],
        customer: { email: "member@example.org", name: "member@example.org" },
        return_url: "https://trove.example/usage?billing=done",
        metadata: { trove_user_id: "u1" },
      });
    }
  });

  it("opens the portal for the stored customer with a return to Usage", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const target = new URL(url);
      assert.equal(init.method, "POST");
      assert.equal(target.pathname, "/customers/cus_1/customer-portal/session");
      assert.equal(target.searchParams.get("return_url"), "https://trove.example/usage");
      return Response.json({ link: "https://portal.invalid" });
    });
    const app = appFor({ account: async () => account({}) });
    const res = await app.request("https://trove.example/v1/billing/portal", { method: "POST" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { url: "https://portal.invalid" });
  });

  it("checks the raw webhook before claiming it and applies the grace deadline once", async () => {
    const claimed = new Set<string>();
    const updates: SubscriptionUpdate[] = [];
    const app = appFor({
      claimWebhook: async (id) => {
        if (claimed.has(id)) return false;
        claimed.add(id);
        return true;
      },
      userIdFor: async (update) => update.userId,
      account: async () => null,
      applySubscription: async (update) => { updates.push(update); return update.userId; },
    });
    const body = JSON.stringify({
      type: "subscription.updated",
      data: {
        subscription_id: "sub_1", status: "past_due", product_id: "p_annual", metadata: { trove_user_id: "u1" },
        next_billing_date: "2026-12-10T00:00:00Z", past_due_ends_at: "2026-12-17T00:00:00Z",
      },
    }, null, 2);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
      "webhook-id": "event_1", "webhook-timestamp": timestamp,
      "webhook-signature": signWebhook(SECRET, "event_1", timestamp, body),
    };
    const deliver = (payload: string) => app.request("/v1/billing/webhook", { method: "POST", body: payload, headers });
    assert.equal((await deliver(body + " ")).status, 400);
    assert.equal(claimed.size, 0);
    assert.equal((await deliver(body)).status, 200);
    assert.deepEqual(await (await deliver(body)).json(), { received: true, duplicate: true });
    assert.equal(updates.length, 1);
    const update = updates[0]!;
    assert.equal(update.userId, "u1");
    assert.equal(update.currentPeriodEnd, "2026-12-17T00:00:00Z");
    const member = account({ ...update, userId: "u1" });
    assert.equal(effectivePlan(member, NOW), "pro");
    assert.equal(effectivePlan(member, new Date("2026-12-17T00:00:00Z")), "free");
  });
});

describe("webhook signatures", () => {
  const body = JSON.stringify({ type: "subscription.active", data: { subscription_id: "sub_1" } });
  const signature = signWebhook(SECRET, "msg_1", TIMESTAMP, body);

  it("accepts a correctly signed delivery and returns its payload", () => {
    const payload = verifyWebhook(SECRET, body, { id: "msg_1", timestamp: TIMESTAMP, signature }, NOW);
    assert.equal((payload as { type: string }).type, "subscription.active");
  });

  it("accepts any matching entry while the provider rotates secrets", () => {
    const both = `v1,${Buffer.from("stale").toString("base64")} ${signature}`;
    assert.doesNotThrow(() => verifyWebhook(SECRET, body, { id: "msg_1", timestamp: TIMESTAMP, signature: both }, NOW));
  });

  it("refuses a changed body, a changed id, a missing header and an old delivery", () => {
    const tampered = body.replace("sub_1", "sub_2");
    assert.throws(() => verifyWebhook(SECRET, tampered, { id: "msg_1", timestamp: TIMESTAMP, signature }, NOW), WebhookSignatureError);
    assert.throws(() => verifyWebhook(SECRET, body, { id: "msg_2", timestamp: TIMESTAMP, signature }, NOW), WebhookSignatureError);
    assert.throws(() => verifyWebhook(SECRET, body, { id: "msg_1", timestamp: TIMESTAMP, signature: null }, NOW), WebhookSignatureError);
    const later = new Date(NOW.getTime() + 10 * 60_000);
    assert.throws(() => verifyWebhook(SECRET, body, { id: "msg_1", timestamp: TIMESTAMP, signature }, later), WebhookSignatureError);
  });

  it("refuses a signature made with another secret", () => {
    const other = `whsec_${Buffer.from("someone-else").toString("base64")}`;
    const forged = signWebhook(other, "msg_1", TIMESTAMP, body);
    assert.throws(() => verifyWebhook(SECRET, body, { id: "msg_1", timestamp: TIMESTAMP, signature: forged }, NOW), WebhookSignatureError);
  });
});

describe("subscription events", () => {
  const event = (type: string, data: Record<string, unknown>) => ({ business_id: "biz", timestamp: "2026-12-11T12:00:00Z", type, data });

  it("grants Pro for any configured Pro product (monthly, annual, or founding)", () => {
    const proIds = new Set(["pdt_pro", "pdt_pro_annual", "pdt_pro_founding"]);
    for (const productId of proIds) {
      const update = subscriptionUpdateFromEvent(event("subscription.active", {
        subscription_id: "sub_1",
        product_id: productId,
        status: "active",
        customer: { customer_id: "cus_1", email: "a@example.com" },
        metadata: { trove_user_id: "u1" },
        next_billing_date: "2027-01-11T12:00:00Z",
        cancel_at_next_billing_date: false,
      }), proIds);
      assert.deepEqual(update, {
        userId: "u1",
        plan: "pro",
        status: "active",
        providerCustomerId: "cus_1",
        providerSubscriptionId: "sub_1",
        productId,
        currentPeriodEnd: "2027-01-11T12:00:00Z",
        cancelAtPeriodEnd: false,
      });
    }
  });

  it("grants nothing for a product it does not sell", () => {
    const update = subscriptionUpdateFromEvent(event("subscription.active", { subscription_id: "sub_1", product_id: "pdt_other", status: "active" }), "pdt_pro");
    assert.equal(update?.plan, "free");
  });

  it("honors a past_due event's grace deadline when the renewal date has passed", () => {
    const update = subscriptionUpdateFromEvent(event("subscription.past_due", {
      subscription_id: "sub_1", product_id: "pdt_pro",
      next_billing_date: "2026-12-10T00:00:00Z", past_due_ends_at: "2026-12-17T00:00:00Z",
    }), "pdt_pro");
    assert.equal(update?.status, "past_due");
    assert.equal(update?.currentPeriodEnd, "2026-12-17T00:00:00Z");
  });

  it("uses the renewal date outside a grace window or without a deadline", () => {
    const renewal = "2027-01-11T12:00:00Z";
    const data = { subscription_id: "sub_1", product_id: "pdt_pro", next_billing_date: renewal };
    for (const snapshot of [
      { status: "active", past_due_ends_at: "2026-12-17T00:00:00Z" },
      { status: "past_due", past_due_ends_at: null },
    ]) {
      const update = subscriptionUpdateFromEvent(event("subscription.updated", { ...data, ...snapshot }), "pdt_pro");
      assert.equal(update?.currentPeriodEnd, renewal);
    }
  });

  it("falls back to the event name for the status, and ignores payment events", () => {
    const update = subscriptionUpdateFromEvent(event("subscription.on_hold", { subscription_id: "sub_1", product_id: "pdt_pro" }), "pdt_pro");
    assert.equal(update?.status, "on_hold");
    assert.equal(update?.userId, null);
    assert.equal(subscriptionUpdateFromEvent(event("payment.succeeded", { payment_id: "pay_1" }), "pdt_pro"), null);
    assert.equal(subscriptionUpdateFromEvent("nonsense", "pdt_pro"), null);
  });
});

describe("effective plan & founding window", () => {
  it("is free with no account, and Pro while active or inside founding window", () => {
    assert.equal(effectivePlan(null, NOW), "free");
    assert.equal(effectivePlan(account({ status: "active" }), NOW), "pro");
    const founding = account({ status: "founding", providerCustomerId: null, foundingEndsAt: FOUNDING_ENDS_AT });
    assert.equal(isFoundingMember(founding), true);
    assert.equal(isFoundingFreeActive(founding, NOW), true);
    assert.equal(effectivePlan(founding, NOW), "pro");
  });

  it("ends complimentary founding Pro after 31 March 2027 while keeping founding-member status", () => {
    const founding = account({ status: "founding", providerCustomerId: null, foundingEndsAt: FOUNDING_ENDS_AT });
    const afterExpiry = new Date("2027-04-01T00:00:00Z");
    assert.equal(isFoundingMember(founding), true);
    assert.equal(isFoundingFreeActive(founding, afterExpiry), false);
    assert.equal(effectivePlan(founding, afterExpiry), "free");
  });

  it("keeps Pro through the paid period after a failed renewal or a cancel, then lapses", () => {
    const paidUntil = "2026-12-20T00:00:00Z";
    for (const status of ["on_hold", "past_due", "cancelled"]) {
      assert.equal(effectivePlan(account({ status, currentPeriodEnd: paidUntil }), NOW), "pro", status);
      assert.equal(effectivePlan(account({ status, currentPeriodEnd: paidUntil }), new Date("2026-12-21T00:00:00Z")), "free", status);
    }
  });

  it("drops to free when a subscription expires or fails", () => {
    assert.equal(effectivePlan(account({ status: "expired", currentPeriodEnd: "2027-01-01T00:00:00Z" }), NOW), "free");
    assert.equal(effectivePlan(account({ status: "failed" }), NOW), "free");
  });
});

describe("plan limits & overrides", () => {
  it("matches the documented Free and Pro defaults", () => {
    assert.equal(PLANS.free.noteLimit, 250);
    assert.equal(PLANS.free.importBytesLimit, 5 * MB);
    assert.equal(PLANS.free.monthlyRecallLimit, 1_000);
    assert.equal(PLANS.free.monthlyChatLimit, 30);
    assert.equal(PLANS.free.storageBytesLimit, 50 * MB);
    assert.equal(PLANS.free.maxFileBytes, 5 * MB);
    assert.equal(PLANS.free.monthlyMediaIngestLimit, 15);
    assert.equal(PLANS.pro.noteLimit, 5_000);
    assert.equal(PLANS.pro.importBytesLimit, 250 * MB);
    assert.equal(PLANS.pro.monthlyRecallLimit, 25_000);
    assert.equal(PLANS.pro.monthlyChatLimit, 1_000);
    assert.equal(PLANS.pro.storageBytesLimit, 500 * MB);
    assert.equal(PLANS.pro.maxFileBytes, 15 * MB);
    assert.equal(PLANS.pro.monthlyMediaIngestLimit, 200);
    assert.equal(PLANS.pro.priceUsdMonthly, 15);
    assert.equal(PLANS.pro.priceUsdYearly, 144);
  });

  it("applies sparse per-account overrides including null for unlimited", () => {
    const overridden = resolvePlanLimits(PLANS.free, { importBytesLimit: 50 * MB, monthlyRecallLimit: null });
    assert.equal(overridden.noteLimit, 250);
    assert.equal(overridden.importBytesLimit, 50 * MB);
    assert.equal(overridden.monthlyRecallLimit, null);
  });

  it("enforces note, imported-byte, and monthly recall caps with clear agent guidance", () => {
    assert.doesNotThrow(() => assertRoomFor("free", 249));
    assert.throws(() => assertRoomFor("free", 250), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "notes");
      assert.equal(error.limit, 250);
      assert.match(error.message, /Reading and recall still work/);
      assert.match(error.message, /https:\/\/mytrove\.in\/usage#cleanup/);
      return true;
    });

    assert.doesNotThrow(() => assertRoomForImport("free", 4 * MB, 1 * MB));
    assert.throws(() => assertRoomForImport("free", 4 * MB, 1 * MB + 1), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "import_bytes");
      assert.equal(error.limit, 5 * MB);
      assert.match(error.message, /Reading and recall still work/);
      assert.match(error.message, /https:\/\/mytrove\.in\/usage#cleanup/);
      return true;
    });

    assert.doesNotThrow(() => assertRoomForRecall("free", 999, NOW));
    assert.throws(() => assertRoomForRecall("free", 1_000, NOW), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "recalls");
      assert.equal(error.limit, 1_000);
      assert.equal(error.resetsAt, "2027-01-01T00:00:00.000Z");
      assert.match(error.message, /Direct reads, grep, and exports still work/);
      return true;
    });

    assert.doesNotThrow(() => assertRoomForChat("free", 29, NOW));
    assert.throws(() => assertRoomForChat("free", 30, NOW), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "chats");
      assert.equal(error.limit, 30);
      assert.equal(error.resetsAt, "2027-01-01T00:00:00.000Z");
      assert.match(error.message, /Direct recall, grep, and notes still work/);
      return true;
    });

    assert.doesNotThrow(() => assertRoomForStorage("free", 45 * MB, 5 * MB));
    assert.throws(() => assertRoomForStorage("free", 46 * MB, 5 * MB), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "storage_bytes");
      assert.equal(error.limit, 50 * MB);
      return true;
    });
    assert.throws(() => assertRoomForStorage("free", 0, 6 * MB), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "storage_bytes");
      assert.equal(error.limit, 5 * MB);
      return true;
    });

    assert.doesNotThrow(() => assertRoomForMediaIngest("free", 14, NOW));
    assert.throws(() => assertRoomForMediaIngest("free", 15, NOW), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "media_ingests");
      assert.equal(error.limit, 15);
      assert.equal(error.resetsAt, "2027-01-01T00:00:00.000Z");
      return true;
    });

    assert.equal(utcPeriodYm(NOW), "2026-12");
    assert.equal(nextUtcMonthIso(NOW), "2027-01-01T00:00:00.000Z");
  });
});
