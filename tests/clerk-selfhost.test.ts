import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { signupsAreOpen } from "../src/clerkAuth.js";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";
import { RateLimiter } from "../src/rateLimit.js";
import { FOUNDING_ENDS_AT, FOUNDING_PRICE_USD_MONTHLY, PLANS } from "../src/billing.js";
import type { BillingStore } from "../src/billingStore.js";
import type { UserStore } from "../src/users.js";
import type { AuthContext } from "../src/auth.js";
import { Lifecycle } from "../src/lifecycle.js";

const ENV_KEYS = [
  "TROVE_WAITLIST",
  "DODO_PAYMENTS_API_KEY",
  "DODO_PAYMENTS_WEBHOOK_KEY",
  "TROVE_PRO_PRODUCT_ID",
  "CLERK_SECRET_KEY",
  "CLERK_PUBLISHABLE_KEY",
  "VITE_CLERK_PUBLISHABLE_KEY",
  "POSTHOG_PROJECT_TOKEN",
  "VITE_POSTHOG_PROJECT_TOKEN",
  "TROVE_SERVICE_TOKENS",
] as const;

let savedEnv: Record<string, string | undefined> = {};

function clearTrackedEnv(): void {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
}

function restoreTrackedEnv(): void {
  for (const key of ENV_KEYS) {
    const val = savedEnv[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
}

function fakeBillingStore(): BillingStore {
  return {
    plans: async () => PLANS,
    account: async () => null,
    liveNotes: async () => 0,
    importedBytes: async () => 0,
    storageBytes: async () => 0,
    monthlyRecalls: async () => 0,
    monthlyChats: async () => 0,
    monthlyMediaIngests: async () => 0,
    recordRecall: async () => 1,
    recordChat: async () => 1,
    recordMediaIngest: async () => 1,
    invalidateUsage: () => {},
    noteImportAdded: () => {},
    noteStorageAdded: () => {},
  } as unknown as BillingStore;
}

function fakeUserStore(): UserStore {
  return {} as unknown as UserStore;
}

describe("signupsAreOpen", () => {
  beforeEach(clearTrackedEnv);
  afterEach(restoreTrackedEnv);

  it("opens signups by default when billing is off (self-hosted Clerk)", () => {
    assert.equal(signupsAreOpen(), true);
  });

  it("stays open when TROVE_WAITLIST is blank or 0", () => {
    process.env.TROVE_WAITLIST = "";
    assert.equal(signupsAreOpen(), true);
    process.env.TROVE_WAITLIST = "0";
    assert.equal(signupsAreOpen(), true);
  });

  it("closes signups when TROVE_WAITLIST=1", () => {
    process.env.TROVE_WAITLIST = "1";
    assert.equal(signupsAreOpen(), false);
  });
});

describe("GET /v1/config", () => {
  beforeEach(clearTrackedEnv);
  afterEach(restoreTrackedEnv);

  it("serves unauthenticated runtime config with Cache-Control: no-store even when Clerk auth is active", async () => {
    process.env.CLERK_SECRET_KEY = "sk_test_secret";
    process.env.CLERK_PUBLISHABLE_KEY = "pk_test_runtime_key";
    process.env.POSTHOG_PROJECT_TOKEN = "phc_runtime_token";

    const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

    // Confirm protected routes require auth while /v1/config stays public.
    const protectedRes = await app.request("/v1/me");
    assert.equal(protectedRes.status, 401);

    const res = await app.request("/v1/config");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), {
      clerkPublishableKey: "pk_test_runtime_key",
      billingEnabled: false,
      posthogToken: "phc_runtime_token",
      allowOrgCreation: true,
      selfHosted: true,
    });
  });

  it("falls back to VITE_* keys and returns nulls when unset", async () => {
    const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

    const emptyRes = await app.request("/v1/config");
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(await emptyRes.json(), {
      clerkPublishableKey: null,
      billingEnabled: false,
      posthogToken: null,
      allowOrgCreation: true,
      selfHosted: true,
    });

    process.env.VITE_CLERK_PUBLISHABLE_KEY = "pk_test_vite_only";
    process.env.VITE_POSTHOG_PROJECT_TOKEN = "phc_vite_only";

    const fallbackRes = await app.request("/v1/config");
    assert.equal(fallbackRes.status, 200);
    assert.deepEqual(await fallbackRes.json(), {
      clerkPublishableKey: "pk_test_vite_only",
      billingEnabled: false,
      posthogToken: "phc_vite_only",
      allowOrgCreation: true,
      selfHosted: true,
    });
  });

  it("reports billingEnabled=true, allowOrgCreation=false, selfHosted=false when billingStore is configured", async () => {
    const app = createApp({
      store: new InMemoryGraphStore({ embeddings: null }),
      driver: "memory",
      billingStore: fakeBillingStore(),
    });

    const res = await app.request("/v1/config");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      clerkPublishableKey: null,
      billingEnabled: true,
      posthogToken: null,
      allowOrgCreation: false,
      selfHosted: false,
    });
  });
});

describe("/pulse/* PostHog reverse proxy gating", () => {
  beforeEach(clearTrackedEnv);
  afterEach(restoreTrackedEnv);

  it("does not mount /pulse/* when no PostHog token is configured", async () => {
    const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

    const getRes = await app.request("/pulse/e/");
    assert.equal(getRes.status, 404);

    const postRes = await app.request("/pulse/e/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "test" }),
    });
    assert.equal(postRes.status, 404);
  });

  it("mounts /pulse/* when POSTHOG_PROJECT_TOKEN or VITE_POSTHOG_PROJECT_TOKEN is set", async () => {
    process.env.POSTHOG_PROJECT_TOKEN = "phc_live_token";
    const appWithRuntimeToken = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

    // DELETE hits the mounted proxy handler's method check (405) without any upstream network call.
    const runtimeRes = await appWithRuntimeToken.request("/pulse/e/", { method: "DELETE" });
    assert.equal(runtimeRes.status, 405);

    delete process.env.POSTHOG_PROJECT_TOKEN;
    process.env.VITE_POSTHOG_PROJECT_TOKEN = "phc_vite_token";
    const appWithViteToken = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

    const viteRes = await appWithViteToken.request("/pulse/e/", { method: "DELETE" });
    assert.equal(viteRes.status, 405);
  });
});

describe("billing-off behavior", () => {
  beforeEach(clearTrackedEnv);
  afterEach(restoreTrackedEnv);

  const adminAuth: AuthContext = {
    actorId: "clerk_admin",
    scopes: ["graph:admin"],
    mode: "clerk",
    interfaceId: "http",
    requestId: "req-admin",
    identity: {
      userId: "user-admin",
      clerkUserId: "clerk_admin",
      email: "admin@example.com",
      role: "admin",
      status: "active",
    },
  };

  const memberAuth: AuthContext = {
    actorId: "clerk_member",
    scopes: ["graph:read", "graph:write", "graph:export"],
    mode: "clerk",
    interfaceId: "http",
    requestId: "req-member",
    ownerId: "user-member",
    identity: {
      userId: "user-member",
      clerkUserId: "clerk_member",
      email: "member@example.com",
      role: "member",
      status: "active",
    },
  };

  it("GET /v1/admin/billing/plans returns enabled: false and empty plans when billingStore is null", async () => {
    const app = createApp({
      store: new InMemoryGraphStore({ embeddings: null }),
      driver: "memory",
      userStore: fakeUserStore(),
      billingStore: null,
      authorizeRequest: async () => adminAuth,
    });

    const res = await app.request("/v1/admin/billing/plans");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      enabled: false,
      plans: [],
      foundingEndsAt: FOUNDING_ENDS_AT,
      foundingPriceUsdMonthly: FOUNDING_PRICE_USD_MONTHLY,
    });
  });

  it("GET /v1/admin/billing/plans returns enabled: true and plans when billingStore is present", async () => {
    const app = createApp({
      store: new InMemoryGraphStore({ embeddings: null }),
      driver: "memory",
      userStore: fakeUserStore(),
      billingStore: fakeBillingStore(),
      authorizeRequest: async () => adminAuth,
    });

    const res = await app.request("/v1/admin/billing/plans");
    assert.equal(res.status, 200);
    const body = await res.json() as { enabled: boolean; plans: unknown[] };
    assert.equal(body.enabled, true);
    assert.equal(body.plans.length, Object.values(PLANS).length);
  });

  it("skips per-user SaaS rate limits when billing is off, but enforces them when billing is on", async () => {
    const strictRules = {
      write: { limit: 1, windowMs: 60_000 },
      recall: { limit: 1, windowMs: 60_000 },
    };

    const selfHostedApp = createApp({
      store: new InMemoryGraphStore({ embeddings: null }),
      driver: "memory",
      billingStore: null,
      rateLimiter: new RateLimiter({ rules: strictRules }),
      authorizeRequest: async () => memberAuth,
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await selfHostedApp.request("/v1/recall", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "hello" }),
      });
      assert.equal(res.status, 200, `self-hosted recall #${i + 1} must not be rate-limited`);
    }

    const hostedApp = createApp({
      store: new InMemoryGraphStore({ embeddings: null }),
      driver: "memory",
      billingStore: fakeBillingStore(),
      rateLimiter: new RateLimiter({ rules: strictRules }),
      authorizeRequest: async () => memberAuth,
    });

    const first = await hostedApp.request("/v1/recall", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "hello" }),
    });
    assert.equal(first.status, 200);

    const second = await hostedApp.request("/v1/recall", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "hello" }),
    });
    assert.equal(second.status, 429);
  });

  it("still enforces IP rate limits on public unauthenticated waitlist route when billing is off", async () => {
    const lifecycle = new Lifecycle(
      {
        loops: {
          apiKey: "test-key",
          baseUrl: "https://app.loops.so/api/v1",
          transactionalIds: { waitlistApproved: null, welcome: null, planUpgraded: null, weeklyDigest: null },
        },
        slackWebhookUrl: null,
      },
      (async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch,
      () => {},
      { maxRetries: 0 },
    );

    const app = createApp({
      store: new InMemoryGraphStore({ embeddings: null }),
      driver: "memory",
      billingStore: null,
      lifecycle,
      rateLimiter: new RateLimiter({ rules: { waitlist: { limit: 1, windowMs: 60_000 } } }),
    });

    const headers = { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" };
    const first = await app.request("/v1/waitlist", {
      method: "POST",
      headers,
      body: JSON.stringify({ email: "first@example.com" }),
    });
    assert.equal(first.status, 200);

    const second = await app.request("/v1/waitlist", {
      method: "POST",
      headers,
      body: JSON.stringify({ email: "second@example.com" }),
    });
    assert.equal(second.status, 429);
  });
});
