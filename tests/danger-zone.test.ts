import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";
import { PgGraphStore } from "../src/pgStore.js";
import { UserStore } from "../src/users.js";
import { BillingStore } from "../src/billingStore.js";
import {
  cancelSubscription,
  hasCancelableSubscription,
  type BillingAccount,
  type BillingConfig,
} from "../src/billing.js";
import { createAuthCacheInvalidator } from "../src/clerkAuth.js";
import type { AuthContext } from "../src/auth.js";
import { hasPostgres, isolateDatabase } from "./helpers.js";

await isolateDatabase("danger-zone");

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  const userId = overrides.identity?.userId ?? randomUUID();
  return {
    actorId: overrides.identity?.clerkUserId ?? "user_danger_1",
    scopes: ["graph:read", "graph:write", "graph:export"],
    mode: "clerk",
    interfaceId: "dashboard",
    requestId: "req-danger-1",
    ownerId: userId,
    identity: {
      userId,
      clerkUserId: "user_danger_1",
      email: "alice@example.com",
      role: "member",
      status: "active",
    },
    ...overrides,
  };
}

describe("danger zone: billing cancel helpers", () => {
  const baseAccount: BillingAccount = {
    userId: "u1",
    plan: "pro",
    status: "active",
    providerCustomerId: "cus_1",
    providerSubscriptionId: "sub_123",
    productId: "pdt_pro",
    currentPeriodEnd: "2027-01-01T00:00:00Z",
    cancelAtPeriodEnd: false,
    foundingEndsAt: null,
    limitOverrides: {},
  };

  it("identifies cancelable live subscriptions only", () => {
    assert.equal(hasCancelableSubscription(null), false);
    assert.equal(hasCancelableSubscription(baseAccount), true);
    assert.equal(hasCancelableSubscription({ ...baseAccount, status: "past_due" }), true);
    assert.equal(hasCancelableSubscription({ ...baseAccount, status: "on_hold" }), true);
    assert.equal(hasCancelableSubscription({ ...baseAccount, status: "cancelled" }), false);
    assert.equal(hasCancelableSubscription({ ...baseAccount, status: "expired" }), false);
    assert.equal(hasCancelableSubscription({ ...baseAccount, status: "founding" }), false);
    assert.equal(hasCancelableSubscription({ ...baseAccount, status: "none" }), false);
    assert.equal(hasCancelableSubscription({ ...baseAccount, providerSubscriptionId: null }), false);
  });

  it("cancels immediately via PATCH /subscriptions/:id and ignores 404", async () => {
    const config: BillingConfig = {
      apiKey: "test-key",
      webhookKey: "whsec_test",
      baseUrl: "https://test.dodopayments.com",
      proProductId: "pdt_pro",
      proAnnualProductId: null,
      proFoundingProductId: null,
    };

    const calls: Array<{ url: string; method: string; body: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: String(init?.body ?? ""),
      });
      if (calls.length === 1) {
        return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      await cancelSubscription(config, "sub_abc");
      await cancelSubscription(config, "sub_gone");
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.url, "https://test.dodopayments.com/subscriptions/sub_abc");
      assert.equal(calls[0]?.method, "PATCH");
      assert.deepEqual(JSON.parse(calls[0]!.body), {
        status: "cancelled",
        cancel_at_next_billing_date: false,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("danger zone: auth cache invalidator", () => {
  it("notifies all registered eviction hooks and isolates errors", () => {
    const invalidator = createAuthCacheInvalidator();
    const seen: string[] = [];
    invalidator.register(() => {
      throw new Error("boom");
    });
    invalidator.register((id) => {
      seen.push(id);
    });
    invalidator.invalidateUser("user_clerk_99");
    assert.deepEqual(seen, ["user_clerk_99"]);
  });
});

describe("danger zone: InMemoryGraphStore.purgeSpace counts and isolation", () => {
  it("wipes only the target owner space and leaves other spaces intact", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const alice = { actorId: "alice", ownerId: randomUUID() };
    const bob = { actorId: "bob", ownerId: randomUUID() };

    const aSrc = store.ingest(
      {
        title: "Alice doc",
        kind: "file",
        contentText: "Alice private notes",
        metadata: {},
        storageUri: `r2://bucket/${alice.ownerId}/up1/doc.pdf`,
      },
      alice,
    );
    const aNode1 = store.capture(
      {
        type: "decision",
        title: "Alice decision A",
        summary: "Summary A",
        evidence: [{ sourceId: aSrc.source.id, textUnitId: aSrc.textUnits[0]!.id, selector: {} }],
        links: [],
      },
      alice,
    );
    const aNode2 = store.capture(
      { type: "entity", title: "Alice entity B", summary: "Summary B", evidence: [], links: [] },
      alice,
    );
    store.link({ fromNodeId: aNode1.id, toNodeId: aNode2.id, predicate: "relates_to", weight: 1 }, alice);
    store.createView(
      { title: "Alice view", rootNodeId: aNode1.id, depth: 1, layout: {}, includedNodeIds: [aNode1.id], includedEdgeIds: [] },
      alice,
    );

    const bSrc = store.ingest(
      { title: "Bob doc", kind: "paste", contentText: "Bob stays", metadata: {} },
      bob,
    );
    const bNode = store.capture(
      {
        type: "decision",
        title: "Bob decision",
        summary: "Keep me",
        evidence: [{ sourceId: bSrc.source.id, textUnitId: bSrc.textUnits[0]!.id, selector: {} }],
        links: [],
      },
      bob,
    );

    const wiped = await store.purgeSpace(alice.ownerId, { preserveBillingUsage: true });
    assert.equal(wiped.deletedNodes, 2);
    assert.equal(wiped.deletedEdges, 1);
    assert.equal(wiped.deletedSources, 1);
    assert.equal(wiped.deletedViews, 1);
    assert.ok(wiped.deletedEvents >= 5);
    assert.deepEqual(wiped.storageUris, [`r2://bucket/${alice.ownerId}/up1/doc.pdf`]);

    // Alice's data is gone, Bob's survives untouched
    assert.equal(store.read({ nodeId: aNode1.id }, alice), null);
    assert.equal(store.read({ nodeId: aNode2.id }, alice), null);
    assert.equal(store.readSource({ sourceId: aSrc.source.id }, alice), null);
    assert.ok(store.read({ nodeId: bNode.id }, bob));
    assert.ok(store.readSource({ sourceId: bSrc.source.id }, bob));
  });
});

describe("danger zone: HTTP routes (/v1/me/reset-memory & /v1/me/delete-account)", () => {
  it("blocks non-clerk sessions, impersonation, and confirmation mismatches", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    let currentAuth = makeAuth({ mode: "api_key" });

    const stubUserStore = {
      privateSpaceIds: async (userId: string) => [userId],
      deleteUser: async () => ({ deleted: true, deletedSpaceIds: [] }),
    } as unknown as UserStore;

    const app = createApp({
      store,
      userStore: stubUserStore,
      authorizeRequest: async () => currentAuth,
    });

    // API key cannot reset memory or delete account
    const apiKeyReset = await app.request("/v1/me/reset-memory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "reset memory" }),
    });
    assert.equal(apiKeyReset.status, 403);
    assert.equal((await apiKeyReset.json() as { error: string }).error, "session_required");

    const apiKeyDelete = await app.request("/v1/me/delete-account", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "alice@example.com" }),
    });
    assert.equal(apiKeyDelete.status, 403);
    assert.equal((await apiKeyDelete.json() as { error: string }).error, "session_required");

    // Impersonating admin cannot reset memory or delete account
    currentAuth = makeAuth({
      mode: "clerk",
      impersonating: {
        userId: randomUUID(),
        clerkUserId: "user_victim",
        email: "victim@example.com",
        role: "member",
        status: "active",
      },
    });
    const impReset = await app.request("/v1/me/reset-memory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "reset memory" }),
    });
    assert.equal(impReset.status, 400);
    assert.equal((await impReset.json() as { error: string }).error, "impersonating");

    const impDelete = await app.request("/v1/me/delete-account", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "alice@example.com" }),
    });
    assert.equal(impDelete.status, 400);
    assert.equal((await impDelete.json() as { error: string }).error, "impersonating");

    // Wrong confirmation phrase fails with 400
    currentAuth = makeAuth({ mode: "clerk" });
    const badReset = await app.request("/v1/me/reset-memory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "wrong phrase" }),
    });
    assert.equal(badReset.status, 400);
    assert.equal((await badReset.json() as { error: string }).error, "confirmation_mismatch");

    const badDelete = await app.request("/v1/me/delete-account", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "wrong@example.com" }),
    });
    assert.equal(badDelete.status, 400);
    assert.equal((await badDelete.json() as { error: string }).error, "confirmation_mismatch");
  });

  it("resets personal memory and invalidates billing usage on valid confirmation", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const userId = randomUUID();
    const teamSpaceId = randomUUID();
    const auth = makeAuth({
      ownerId: userId,
      sharedOwnerIds: [teamSpaceId],
      identity: {
        userId,
        clerkUserId: "user_reset_ok",
        email: "reset@example.com",
        role: "member",
        status: "active",
      },
    });

    store.capture({ type: "decision", title: "Personal note", summary: "Will be wiped", evidence: [], links: [] }, { ownerId: userId });
    const teamNote = store.capture({ type: "decision", title: "Team note", summary: "Must survive", evidence: [], links: [] }, { ownerId: teamSpaceId });

    const invalidated: string[] = [];
    const stubUserStore = {} as unknown as UserStore;
    const stubBillingStore = {
      invalidateUsage: (ownerId: string) => invalidated.push(ownerId),
    } as unknown as BillingStore;

    const app = createApp({
      store,
      userStore: stubUserStore,
      billingStore: stubBillingStore,
      authorizeRequest: async () => auth,
    });

    const response = await app.request("/v1/me/reset-memory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "  RESET MEMORY  " }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { reset: boolean; deletedNodes: number };
    assert.equal(body.reset, true);
    assert.equal(body.deletedNodes, 1);
    assert.deepEqual(invalidated, [userId]);
    assert.ok(store.read({ nodeId: teamNote.id }, { ownerId: teamSpaceId }));
  });

  it("aborts account deletion if active subscription cancellation fails, then deletes cleanly when it succeeds", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const userId = randomUUID();
    const orgPrivateSpaceId = randomUUID();
    const teamSharedSpaceId = randomUUID();
    const auth = makeAuth({
      ownerId: userId,
      identity: {
        userId,
        clerkUserId: "user_delete_ok",
        email: "delete@example.com",
        role: "member",
        status: "active",
      },
    });

    store.capture({ type: "decision", title: "Personal memory", summary: "Bye", evidence: [], links: [] }, { ownerId: userId });
    store.capture({ type: "decision", title: "Org private memory", summary: "Bye too", evidence: [], links: [] }, { ownerId: orgPrivateSpaceId });
    const sharedNode = store.capture({ type: "decision", title: "Team shared memory", summary: "Stays", evidence: [], links: [] }, { ownerId: teamSharedSpaceId });

    let deletedUserId: string | null = null;
    let clerkDeletedId: string | null = null;
    const evictedClerkIds: string[] = [];
    const invalidator = createAuthCacheInvalidator();
    invalidator.register((id) => evictedClerkIds.push(id));

    const stubUserStore = {
      privateSpaceIds: async () => [userId, orgPrivateSpaceId],
      deleteUser: async (id: string) => {
        deletedUserId = id;
        return { deleted: true, deletedSpaceIds: [userId, orgPrivateSpaceId] };
      },
    } as unknown as UserStore;

    const stubBillingStore = {
      account: async (): Promise<BillingAccount> => ({
        userId,
        plan: "pro",
        status: "active",
        providerCustomerId: "cus_1",
        providerSubscriptionId: "sub_live_1",
        productId: "pdt_pro",
        currentPeriodEnd: "2027-01-01T00:00:00Z",
        cancelAtPeriodEnd: false,
        foundingEndsAt: null,
        limitOverrides: {},
      }),
      invalidateUsage: () => undefined,
    } as unknown as BillingStore;

    const billing: BillingConfig = {
      apiKey: "test-key",
      webhookKey: "whsec_test",
      baseUrl: "https://test.dodopayments.com",
      proProductId: "pdt_pro",
      proAnnualProductId: null,
      proFoundingProductId: null,
    };

    const stubClerk = {
      users: {
        deleteUser: async (id: string) => {
          clerkDeletedId = id;
        },
      },
    } as unknown as NonNullable<Parameters<typeof createApp>[0]["clerkBackend"]>;

    const app = createApp({
      store,
      userStore: stubUserStore,
      billing,
      billingStore: stubBillingStore,
      clerkBackend: stubClerk,
      authCacheInvalidator: invalidator,
      authorizeRequest: async () => auth,
    });

    const originalFetch = globalThis.fetch;
    let shouldFailCancel = true;
    globalThis.fetch = (async () => {
      if (shouldFailCancel) return new Response("upstream down", { status: 500 });
      return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
    }) as typeof fetch;

    try {
      // 1. Provider cancel failure must abort before any data is wiped
      const failed = await app.request("/v1/me/delete-account", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation: "delete@example.com" }),
      });
      assert.equal(failed.status, 502);
      assert.equal((await failed.json() as { error: string }).error, "subscription_cancel_failed");
      assert.equal(deletedUserId, null);
      assert.equal(clerkDeletedId, null);

      // 2. Once cancellation succeeds, all private spaces + user + Clerk + caches are removed
      shouldFailCancel = false;
      const ok = await app.request("/v1/me/delete-account", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation: "DELETE@example.com" }),
      });
      assert.equal(ok.status, 200);
      const body = await ok.json() as {
        deleted: boolean;
        clerkDeleted: boolean;
        subscriptionCancelled: boolean;
        deletedNodes: number;
      };
      assert.equal(body.deleted, true);
      assert.equal(body.clerkDeleted, true);
      assert.equal(body.subscriptionCancelled, true);
      assert.equal(body.deletedNodes, 2);
      assert.equal(deletedUserId, userId);
      assert.equal(clerkDeletedId, "user_delete_ok");
      assert.deepEqual(evictedClerkIds, ["user_delete_ok"]);
      assert.ok(store.read({ nodeId: sharedNode.id }, { ownerId: teamSharedSpaceId }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

if (hasPostgres()) {
  describe("danger zone: Postgres purgeSpace & deleteUser", () => {
    const connectionString = process.env.DATABASE_URL!;
    const store = new PgGraphStore({ connectionString, embeddings: null });
    const users = new UserStore({ connectionString });
    const billingStore = new BillingStore({ connectionString });
    const prefix = `danger_test_${randomUUID().slice(0, 8)}_`;

    after(async () => {
      await users.cleanupSmoke(prefix);
      await store.close();
      await users.close();
      await billingStore.close();
    });

    it("wipes a user's personal space cleanly in Postgres while preserving monthly billing usage on reset", async () => {
      const alice = await users.ensureUser(
        { clerkUserId: `${prefix}alice`, email: `${prefix}alice@example.com`, displayName: "Alice" },
        { openSignups: true },
      );
      const bob = await users.ensureUser(
        { clerkUserId: `${prefix}bob`, email: `${prefix}bob@example.com`, displayName: "Bob" },
        { openSignups: true },
      );

      const aliceCtx = { actorId: alice.clerkUserId, ownerId: alice.id };
      const bobCtx = { actorId: bob.clerkUserId, ownerId: bob.id };

      const aSrc = await store.ingest(
        { title: "Alice PG Source", kind: "paste", contentText: "Some text to delete", metadata: {} },
        aliceCtx,
      );
      const aNode1 = await store.capture(
        {
          type: "decision",
          title: "Alice PG Note 1",
          summary: "First",
          evidence: [{ sourceId: aSrc.source.id, textUnitId: aSrc.textUnits[0]!.id, selector: {} }],
          links: [],
        },
        aliceCtx,
      );
      const aNode2 = await store.capture(
        { type: "entity", title: "Alice PG Note 2", summary: "Second", evidence: [], links: [] },
        aliceCtx,
      );
      await store.link({ fromNodeId: aNode1.id, toNodeId: aNode2.id, predicate: "uses", weight: 1 }, aliceCtx);
      await store.createView(
        { title: "Alice PG View", rootNodeId: aNode1.id, depth: 1, layout: {}, includedNodeIds: [aNode1.id], includedEdgeIds: [] },
        aliceCtx,
      );
      await billingStore.recordRecall(alice.id);

      const bNode = await store.capture(
        { type: "decision", title: "Bob PG Note", summary: "Keep", evidence: [], links: [] },
        bobCtx,
      );

      const result = await store.purgeSpace(alice.id, { preserveBillingUsage: true });
      assert.equal(result.deletedNodes, 2);
      assert.equal(result.deletedEdges, 1);
      assert.equal(result.deletedSources, 1);
      assert.equal(result.deletedViews, 1);
      // Monthly quota counter stays intact on memory reset
      assert.equal(await billingStore.monthlyRecalls(alice.id), 1);

      const aAfter = await store.exportGraph(aliceCtx);
      assert.equal(aAfter.nodes.length, 0);
      assert.equal(aAfter.edges.length, 0);

      // Bob is completely untouched
      const bAfter = await store.read({ nodeId: bNode.id }, bobCtx);
      assert.ok(bAfter);

      // Admin approval FK safety: approve Bob as Alice, then delete Alice's account cleanly
      await users.approveUser(bob.clerkUserId, alice.id);
      await users.createApiKey(alice.id, { name: "alice-key", scopes: ["graph:read"] });
      const deleted = await users.deleteUser(alice.id);
      assert.equal(deleted.deleted, true);
      assert.equal(await users.userById(alice.id), null);
      assert.equal(await billingStore.monthlyRecalls(alice.id), 0);
      assert.ok(await users.userById(bob.id));
    });
  });
}
