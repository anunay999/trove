import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { signupsAreOpen } from "../src/clerkAuth.js";
import { createApp, loadOptionalEnvFile, resolveEnvFilePath } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";
import { RateLimiter } from "../src/rateLimit.js";
import { FOUNDING_ENDS_AT, FOUNDING_PRICE_USD_MONTHLY, PLANS } from "../src/billing.js";
import type { BillingStore } from "../src/billingStore.js";
import type { UserStore } from "../src/users.js";
import type { AuthContext } from "../src/auth.js";
import { Lifecycle } from "../src/lifecycle.js";
import { withEnv } from "./helpers.js";

const CLEAR_ENV: Record<string, string | undefined> = {
  TROVE_WAITLIST: undefined,
  DODO_PAYMENTS_API_KEY: undefined,
  DODO_PAYMENTS_WEBHOOK_KEY: undefined,
  TROVE_PRO_PRODUCT_ID: undefined,
  CLERK_SECRET_KEY: undefined,
  CLERK_PUBLISHABLE_KEY: undefined,
  VITE_CLERK_PUBLISHABLE_KEY: undefined,
  POSTHOG_PROJECT_TOKEN: undefined,
  VITE_POSTHOG_PROJECT_TOKEN: undefined,
  TROVE_SERVICE_TOKENS: undefined,
};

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
  it("opens signups by default when billing is off (self-hosted Clerk)", () => {
    withEnv(CLEAR_ENV, () => {
      assert.equal(signupsAreOpen(), true);
    });
  });

  it("stays open when TROVE_WAITLIST is blank or 0", () => {
    withEnv({ ...CLEAR_ENV, TROVE_WAITLIST: "" }, () => {
      assert.equal(signupsAreOpen(), true);
    });
    withEnv({ ...CLEAR_ENV, TROVE_WAITLIST: "0" }, () => {
      assert.equal(signupsAreOpen(), true);
    });
  });

  it("closes signups when TROVE_WAITLIST=1", () => {
    withEnv({ ...CLEAR_ENV, TROVE_WAITLIST: "1" }, () => {
      assert.equal(signupsAreOpen(), false);
    });
  });
});

describe("GET /v1/config", () => {
  it("serves unauthenticated runtime config with Cache-Control: no-store even when Clerk auth is active", async () => {
    await withEnv({
      ...CLEAR_ENV,
      CLERK_SECRET_KEY: "sk_test_secret",
      CLERK_PUBLISHABLE_KEY: "pk_test_runtime_key",
      POSTHOG_PROJECT_TOKEN: "phc_runtime_token",
    }, async () => {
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
  });

  it("falls back to VITE_* keys and returns nulls when unset", async () => {
    await withEnv(CLEAR_ENV, async () => {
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
    });

    await withEnv({
      ...CLEAR_ENV,
      VITE_CLERK_PUBLISHABLE_KEY: "pk_test_vite_only",
      VITE_POSTHOG_PROJECT_TOKEN: "phc_vite_only",
    }, async () => {
      const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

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
  });

  it("prefers runtime CLERK_PUBLISHABLE_KEY and POSTHOG_PROJECT_TOKEN over VITE_* when both are set", async () => {
    await withEnv({
      ...CLEAR_ENV,
      CLERK_PUBLISHABLE_KEY: "pk_runtime_wins",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_vite_fallback",
      POSTHOG_PROJECT_TOKEN: "phc_runtime_wins",
      VITE_POSTHOG_PROJECT_TOKEN: "phc_vite_fallback",
    }, async () => {
      const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

      const res = await app.request("/v1/config");
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        clerkPublishableKey: "pk_runtime_wins",
        billingEnabled: false,
        posthogToken: "phc_runtime_wins",
        allowOrgCreation: true,
        selfHosted: true,
      });
    });
  });

  it("treats whitespace-only runtime env vars as unset and falls through to VITE_* or null", async () => {
    await withEnv({
      ...CLEAR_ENV,
      CLERK_PUBLISHABLE_KEY: "   \t  ",
      VITE_CLERK_PUBLISHABLE_KEY: "  pk_vite_trimmed  ",
      POSTHOG_PROJECT_TOKEN: "   ",
      VITE_POSTHOG_PROJECT_TOKEN: "  phc_vite_trimmed ",
    }, async () => {
      const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

      const res = await app.request("/v1/config");
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        clerkPublishableKey: "pk_vite_trimmed",
        billingEnabled: false,
        posthogToken: "phc_vite_trimmed",
        allowOrgCreation: true,
        selfHosted: true,
      });
    });

    await withEnv({
      ...CLEAR_ENV,
      CLERK_PUBLISHABLE_KEY: "   ",
      VITE_CLERK_PUBLISHABLE_KEY: " \n ",
      POSTHOG_PROJECT_TOKEN: "\t",
      VITE_POSTHOG_PROJECT_TOKEN: " ",
    }, async () => {
      const app = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

      const res = await app.request("/v1/config");
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        clerkPublishableKey: null,
        billingEnabled: false,
        posthogToken: null,
        allowOrgCreation: true,
        selfHosted: true,
      });
    });
  });

  it("allows explicit deps.clerkPublishableKey: null and deps.posthogToken: null to override env vars and disable /pulse/*", async () => {
    await withEnv({
      ...CLEAR_ENV,
      CLERK_PUBLISHABLE_KEY: "pk_from_env",
      POSTHOG_PROJECT_TOKEN: "phc_from_env",
    }, async () => {
      const app = createApp({
        store: new InMemoryGraphStore({ embeddings: null }),
        driver: "memory",
        clerkPublishableKey: null,
        posthogToken: null,
      });

      const res = await app.request("/v1/config");
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        clerkPublishableKey: null,
        billingEnabled: false,
        posthogToken: null,
        allowOrgCreation: true,
        selfHosted: true,
      });

      const pulseRes = await app.request("/pulse/e/", { method: "DELETE" });
      assert.equal(pulseRes.status, 404, "explicit deps.posthogToken: null must disable /pulse/* proxy mount");
    });
  });

  it("reports billingEnabled=true, allowOrgCreation=false, selfHosted=false when billingStore is configured (with or without Clerk + PostHog keys)", async () => {
    await withEnv(CLEAR_ENV, async () => {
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

    await withEnv({
      ...CLEAR_ENV,
      CLERK_PUBLISHABLE_KEY: "pk_hosted_cloud",
      POSTHOG_PROJECT_TOKEN: "phc_hosted_cloud",
    }, async () => {
      const app = createApp({
        store: new InMemoryGraphStore({ embeddings: null }),
        driver: "memory",
        billingStore: fakeBillingStore(),
      });

      const res = await app.request("/v1/config");
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        clerkPublishableKey: "pk_hosted_cloud",
        billingEnabled: true,
        posthogToken: "phc_hosted_cloud",
        allowOrgCreation: false,
        selfHosted: false,
      });
    });
  });
});

describe("/pulse/* PostHog reverse proxy gating", () => {
  it("does not mount /pulse/* when no PostHog token is configured", async () => {
    await withEnv(CLEAR_ENV, async () => {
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
  });

  it("mounts /pulse/* when POSTHOG_PROJECT_TOKEN or VITE_POSTHOG_PROJECT_TOKEN is set", async () => {
    await withEnv({ ...CLEAR_ENV, POSTHOG_PROJECT_TOKEN: "phc_live_token" }, async () => {
      const appWithRuntimeToken = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

      // DELETE hits the mounted proxy handler's method check (405) without any upstream network call.
      const runtimeRes = await appWithRuntimeToken.request("/pulse/e/", { method: "DELETE" });
      assert.equal(runtimeRes.status, 405);
    });

    await withEnv({ ...CLEAR_ENV, VITE_POSTHOG_PROJECT_TOKEN: "phc_vite_token" }, async () => {
      const appWithViteToken = createApp({ store: new InMemoryGraphStore({ embeddings: null }), driver: "memory" });

      const viteRes = await appWithViteToken.request("/pulse/e/", { method: "DELETE" });
      assert.equal(viteRes.status, 405);
    });
  });
});

describe("billing-off behavior", () => {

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

describe("resolveEnvFilePath & loadOptionalEnvFile", () => {
  it("resolves ../.env for src/server.ts, ../../.env for dist/src/server.js, cwd/.env fallback, and null when missing", () => {
    const base = mkdtempSync(join(tmpdir(), "trove-env-resolve-"));
    try {
      const repoRoot = join(base, "repo");
      const srcServer = join(repoRoot, "src", "server.ts");
      const distServer = join(repoRoot, "dist", "src", "server.js");
      const otherCwd = join(base, "other-cwd");
      const emptyCwd = join(base, "empty-cwd");
      mkdirSync(join(repoRoot, "src"), { recursive: true });
      mkdirSync(join(repoRoot, "dist", "src"), { recursive: true });
      mkdirSync(otherCwd, { recursive: true });
      mkdirSync(emptyCwd, { recursive: true });

      const srcUrl = pathToFileURL(srcServer).href;
      const distUrl = pathToFileURL(distServer).href;

      // 1. Missing everywhere -> clean null no-op.
      assert.equal(resolveEnvFilePath(srcUrl, emptyCwd), null);
      assert.equal(resolveEnvFilePath(distUrl, emptyCwd), null);
      assert.equal(loadOptionalEnvFile({ moduleUrl: distUrl, cwd: emptyCwd }), null);

      // 2. Fallback to cwd/.env when module-relative locations do not have .env.
      const cwdEnv = join(otherCwd, ".env");
      writeFileSync(cwdEnv, "TROVE_TEST_ENV_FALLBACK=from_cwd\n");
      assert.equal(resolveEnvFilePath(distUrl, otherCwd), cwdEnv);

      // 3. Repo-root .env resolves via ../.env from src/server.ts and ../../.env from dist/src/server.js.
      const repoEnv = join(repoRoot, ".env");
      writeFileSync(repoEnv, "TROVE_TEST_ENV_ROOT=from_repo\n");
      assert.equal(resolveEnvFilePath(srcUrl, emptyCwd), repoEnv);
      assert.equal(resolveEnvFilePath(distUrl, emptyCwd), repoEnv);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("loads unset variables from .env while preserving existing process.env precedence", () => {
    const base = mkdtempSync(join(tmpdir(), "trove-env-load-"));
    try {
      const repoRoot = join(base, "repo");
      const distServer = join(repoRoot, "dist", "src", "server.js");
      mkdirSync(join(repoRoot, "dist", "src"), { recursive: true });
      const repoEnv = join(repoRoot, ".env");
      writeFileSync(
        repoEnv,
        [
          "TROVE_TEST_ENV_EXISTING=from_dotenv",
          "TROVE_TEST_ENV_FRESH=loaded_from_dotenv",
        ].join("\n") + "\n",
      );

      withEnv({
        TROVE_TEST_ENV_EXISTING: "already_in_process_env",
        TROVE_TEST_ENV_FRESH: undefined,
      }, () => {
        const loaded = loadOptionalEnvFile({
          moduleUrl: pathToFileURL(distServer).href,
          cwd: base,
        });
        assert.equal(loaded, repoEnv);
        assert.equal(process.env.TROVE_TEST_ENV_EXISTING, "already_in_process_env");
        assert.equal(process.env.TROVE_TEST_ENV_FRESH, "loaded_from_dotenv");
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
