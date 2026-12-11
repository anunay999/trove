import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PLANS,
  PlanLimitError,
  WebhookSignatureError,
  assertRoomFor,
  billingConfigFromEnv,
  effectivePlan,
  signWebhook,
  subscriptionUpdateFromEvent,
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

  it("charges real cards only when the environment says live", () => {
    const config = billingConfigFromEnv({
      DODO_PAYMENTS_API_KEY: "k",
      DODO_PAYMENTS_WEBHOOK_KEY: "w",
      TROVE_PRO_PRODUCT_ID: "p",
      DODO_PAYMENTS_ENVIRONMENT: "live",
    });
    assert.equal(config?.baseUrl, "https://live.dodopayments.com");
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

  it("grants Pro for the product this deployment sells, to the user named in the checkout", () => {
    const update = subscriptionUpdateFromEvent(event("subscription.active", {
      subscription_id: "sub_1",
      product_id: "pdt_pro",
      status: "active",
      customer: { customer_id: "cus_1", email: "a@example.com" },
      metadata: { trove_user_id: "u1" },
      next_billing_date: "2027-01-11T12:00:00Z",
      cancel_at_next_billing_date: false,
    }), "pdt_pro");
    assert.deepEqual(update, {
      userId: "u1",
      plan: "pro",
      status: "active",
      providerCustomerId: "cus_1",
      providerSubscriptionId: "sub_1",
      productId: "pdt_pro",
      currentPeriodEnd: "2027-01-11T12:00:00Z",
      cancelAtPeriodEnd: false,
    });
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

describe("effective plan", () => {
  it("is free with no account, and Pro while active or founding", () => {
    assert.equal(effectivePlan(null, NOW), "free");
    assert.equal(effectivePlan(account({ status: "active" }), NOW), "pro");
    assert.equal(effectivePlan(account({ status: "founding", providerCustomerId: null }), NOW), "pro");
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

describe("plan limits", () => {
  it("lets the free plan fill to its limit and no further", () => {
    const limit = PLANS.free.noteLimit!;
    assert.doesNotThrow(() => assertRoomFor("free", limit - 1));
    assert.throws(() => assertRoomFor("free", limit), PlanLimitError);
  });

  it("tells the agent what still works and how to get room", () => {
    try {
      assertRoomFor("free", PLANS.free.noteLimit!);
      assert.fail("expected a limit error");
    } catch (error) {
      assert.ok(error instanceof PlanLimitError);
      assert.match(error.message, /Reading and recall still work/);
      assert.match(error.message, /upgrade to Pro/);
    }
  });
});
