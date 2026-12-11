import { describe, it } from "node:test";
import assert from "node:assert/strict";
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

  it("charges real cards when the environment says live or live_mode", () => {
    for (const envName of ["live", "live_mode", "LIVE_MODE"]) {
      const config = billingConfigFromEnv({
        DODO_PAYMENTS_API_KEY: "k",
        DODO_PAYMENTS_WEBHOOK_KEY: "w",
        TROVE_PRO_PRODUCT_ID: "p_monthly",
        TROVE_PRO_ANNUAL_PRODUCT_ID: "p_annual",
        TROVE_PRO_FOUNDING_PRODUCT_ID: "p_founding",
        DODO_PAYMENTS_ENVIRONMENT: envName,
      });
      assert.equal(config?.baseUrl, "https://live.dodopayments.com");
      assert.deepEqual([...proProductIds(config!)], ["p_monthly", "p_annual", "p_founding"]);
      assert.equal(productIdForCheckout(config!, { interval: "monthly" }), "p_monthly");
      assert.equal(productIdForCheckout(config!, { interval: "yearly" }), "p_annual");
      assert.equal(productIdForCheckout(config!, { interval: "monthly", founding: true }), "p_founding");
    }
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
