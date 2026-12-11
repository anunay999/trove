import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PLANS, type BillingAccount } from "../src/billing.js";
import {
  LIFECYCLE_EVENTS,
  Lifecycle,
  billingLifecycleEvents,
  crossesApproachingShare,
  newPaidMember,
  dailyLifecycleEvents,
} from "../src/lifecycle.js";
import type { LoopsConfig } from "../src/loops.js";
import type { AppUser } from "../src/users.js";

const LOOPS: LoopsConfig = {
  apiKey: "key",
  baseUrl: "https://app.loops.so/api/v1",
  transactionalIds: { waitlistApproved: null, welcome: null, planUpgraded: null, weeklyDigest: null },
};

const PRODUCTS = { annualProductId: "pdt_annual", foundingProductId: "pdt_founding" };
const NOW = new Date("2026-12-11T12:00:00Z");

function account(overrides: Partial<BillingAccount> = {}): BillingAccount {
  return {
    userId: "u1",
    plan: "pro",
    status: "active",
    providerCustomerId: "cus_1",
    providerSubscriptionId: "sub_1",
    productId: "pdt_pro",
    currentPeriodEnd: "2027-01-11T00:00:00Z",
    cancelAtPeriodEnd: false,
    foundingEndsAt: null,
    limitOverrides: {},
    ...overrides,
  };
}

const names = (events: { name: string }[]) => events.map((event) => event.name);

describe("billing lifecycle events", () => {
  it("a first paid subscription is a new member for Slack, not a lifecycle event (plan_upgraded sends that email)", () => {
    assert.deepEqual(billingLifecycleEvents(null, account(), PRODUCTS), []);
    assert.deepEqual(newPaidMember(null, account(), PRODUCTS), { interval: "monthly", founding: false });
  });

  it("reports annual and founding checkouts", () => {
    assert.equal(newPaidMember(null, account({ productId: "pdt_annual" }), PRODUCTS)?.interval, "yearly");
    assert.equal(newPaidMember(null, account({ productId: "pdt_founding" }), PRODUCTS)?.founding, true);
  });

  it("a repeated delivery of the same state sends nothing", () => {
    assert.deepEqual(billingLifecycleEvents(account(), account(), PRODUCTS), []);
  });

  it("a failed renewal is a payment failure, once", () => {
    const failed = account({ status: "on_hold" });
    assert.deepEqual(names(billingLifecycleEvents(account(), failed, PRODUCTS)), [LIFECYCLE_EVENTS.paymentFailed]);
    assert.deepEqual(billingLifecycleEvents(failed, failed, PRODUCTS), []);
  });

  it("recovering from a failed payment does not welcome them again", () => {
    assert.deepEqual(billingLifecycleEvents(account({ status: "on_hold" }), account(), PRODUCTS), []);
    assert.equal(newPaidMember(account({ status: "on_hold" }), account(), PRODUCTS), null);
  });

  it("cancelling at period end is a cancellation, once", () => {
    const cancelling = account({ cancelAtPeriodEnd: true });
    assert.deepEqual(names(billingLifecycleEvents(account(), cancelling, PRODUCTS)), [LIFECYCLE_EVENTS.subscriptionCancelled]);
    assert.deepEqual(billingLifecycleEvents(cancelling, account({ status: "cancelled", cancelAtPeriodEnd: true }), PRODUCTS), []);
  });

  it("a founding member's backfilled account is not a cancellation", () => {
    assert.deepEqual(billingLifecycleEvents(null, account({ status: "founding", cancelAtPeriodEnd: true }), PRODUCTS), []);
  });
});

describe("usage thresholds", () => {
  it("fires on the count that reaches 80%, and only that one", () => {
    assert.equal(crossesApproachingShare(199, 250), false);
    assert.equal(crossesApproachingShare(200, 250), true);
    assert.equal(crossesApproachingShare(201, 250), false);
    assert.equal(crossesApproachingShare(800, 1_000), true);
    assert.equal(crossesApproachingShare(0, 0), false);
  });
});

describe("daily lifecycle events", () => {
  const user = { id: "u1", email: "a@example.com", displayName: "Ada Lovelace" };
  const base = { user, account: null, liveNotes: 12, lastActiveAt: null, annualProductId: "pdt_annual" };

  it("nudges on the fourteenth quiet day only", () => {
    const quiet = (days: number) => dailyLifecycleEvents({
      ...base,
      lastActiveAt: new Date(NOW.getTime() - days * 86_400_000 - 3_600_000).toISOString(),
    }, NOW);
    assert.deepEqual(names(quiet(13)), []);
    assert.deepEqual(names(quiet(14)), [LIFECYCLE_EVENTS.wentQuiet]);
    assert.deepEqual(names(quiet(15)), []);
  });

  it("never nudges someone who never did anything (onboarding covers them)", () => {
    assert.deepEqual(dailyLifecycleEvents(base, NOW), []);
  });

  it("reminds annual members a week before renewal", () => {
    const renews = new Date(NOW.getTime() + 6.5 * 86_400_000).toISOString();
    const events = dailyLifecycleEvents({ ...base, account: account({ productId: "pdt_annual", currentPeriodEnd: renews }) }, NOW);
    assert.deepEqual(names(events), [LIFECYCLE_EVENTS.renewalUpcoming]);
    const monthly = dailyLifecycleEvents({ ...base, account: account({ currentPeriodEnd: renews }) }, NOW);
    assert.deepEqual(monthly, []);
  });

  it("tells founding members 30 and 7 days before free Pro ends", () => {
    const at = (days: number) => dailyLifecycleEvents({
      ...base,
      account: account({ status: "founding", foundingEndsAt: new Date(NOW.getTime() + days * 86_400_000).toISOString() }),
    }, NOW);
    assert.equal(at(29.5)[0]?.properties?.daysLeft, 30);
    assert.equal(at(6.5)[0]?.properties?.daysLeft, 7);
    assert.deepEqual(at(20), []);
  });
});

describe("Lifecycle client", () => {
  const user: AppUser = {
    id: "u1",
    clerkUserId: "user_1",
    email: "ada@example.com",
    displayName: "Ada Lovelace",
    role: "member",
    status: "waitlisted",
    createdAt: NOW.toISOString(),
    approvedAt: null,
    welcomeEmailSentAt: null,
    digestOptOut: false,
  };

  function recorder() {
    const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")),
        headers: Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]),
        ),
      });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    return { calls, fetchImpl };
  }

  it("sends nothing when nothing is configured", async () => {
    const { calls, fetchImpl } = recorder();
    const lifecycle = new Lifecycle({ loops: null, slackWebhookUrl: null }, fetchImpl);
    await lifecycle.userCreated(user);
    await lifecycle.waitlistJoined("b@example.com");
    assert.equal(calls.length, 0);
  });

  it("a waiting sign-up gets the waitlist event and pings Slack to approve", async () => {
    const { calls, fetchImpl } = recorder();
    const lifecycle = new Lifecycle({ loops: LOOPS, slackWebhookUrl: "https://hooks.slack.test/x" }, fetchImpl);
    await lifecycle.userCreated(user);
    const loops = calls.find((call) => call.url.endsWith("/events/send"));
    assert.equal(loops?.body.eventName, LIFECYCLE_EVENTS.waitlistJoined);
    assert.equal(loops?.body.userId, "u1");
    assert.equal(loops?.body.firstName, "Ada");
    assert.equal(loops?.body.accessStatus, "waitlisted");
    assert.equal(loops?.headers.authorization, "Bearer key");
    const slack = calls.find((call) => call.url.startsWith("https://hooks.slack.test"));
    assert.match(String(slack?.body.text), /ada@example\.com/);
  });

  it("a landing-form entry carries a per-email idempotency key and links Slack to the app host", async () => {
    const { calls, fetchImpl } = recorder();
    const lifecycle = new Lifecycle({ loops: LOOPS, slackWebhookUrl: "https://hooks.slack.test/x" }, fetchImpl);
    await lifecycle.waitlistJoined("Ada@Example.com");
    const loops = calls.find((call) => call.url.endsWith("/events/send"));
    assert.equal(loops?.body.eventName, LIFECYCLE_EVENTS.waitlistJoined);
    assert.equal(loops?.headers["idempotency-key"], "waitlist:ada@example.com");
    const slack = calls.find((call) => call.url.startsWith("https://hooks.slack.test"));
    assert.match(String(slack?.body.text), /https:\/\/app\.mytrove\.in\/admin\?invite=/);
  });

  it("a new paying member pings Slack and sends no duplicate welcome event", async () => {
    const { calls, fetchImpl } = recorder();
    const lifecycle = new Lifecycle({ loops: LOOPS, slackWebhookUrl: "https://hooks.slack.test/x" }, fetchImpl);
    await lifecycle.billingChanged({ id: "u1", email: "ada@example.com", displayName: null }, null, account(), PRODUCTS);
    assert.equal(calls.filter((call) => call.url.endsWith("/events/send")).length, 0);
    assert.match(String(calls.find((call) => call.url.startsWith("https://hooks.slack.test"))?.body.text), /New Pro member/);
  });

  it("the 80% nudge goes out on the crossing write", async () => {
    const { calls, fetchImpl } = recorder();
    const lifecycle = new Lifecycle({ loops: LOOPS, slackWebhookUrl: null }, fetchImpl);
    await lifecycle.usageMoved({ id: "u1", email: "ada@example.com" }, PLANS.free, "notes", 199, "all");
    await lifecycle.usageMoved({ id: "u1", email: "ada@example.com" }, PLANS.free, "notes", 200, "all");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.body.eventName, LIFECYCLE_EVENTS.planLimitApproaching);
  });

  it("a Loops failure never throws", async () => {
    const lifecycle = new Lifecycle(
      { loops: LOOPS, slackWebhookUrl: "https://hooks.slack.test/x" },
      (async () => { throw new Error("down"); }) as typeof fetch,
      () => {},
      { maxRetries: 0 },
    );
    await lifecycle.userCreated(user);
    await lifecycle.waitlistJoined("b@example.com");
  });
});
