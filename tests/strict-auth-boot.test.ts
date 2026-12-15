import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AuthError,
  assertStrictProductionConfig,
  requireAuthFromHeaders,
  resolveAuthMode,
  type AuthIdentity,
} from "../src/auth.js";
import { createApp, createServerApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";

describe("assertStrictProductionConfig", () => {
  it("throws in production when neither service tokens nor Clerk keys are configured", () => {
    assert.throws(
      () => assertStrictProductionConfig({ NODE_ENV: "production" }),
      /NODE_ENV=production.*TROVE_ALLOW_UNAUTHENTICATED=1/i,
    );
  });

  it("throws in production when TROVE_SERVICE_TOKENS is malformed and Clerk is absent", () => {
    assert.throws(
      () => assertStrictProductionConfig({
        NODE_ENV: "production",
        TROVE_SERVICE_TOKENS: "malformed-entry-without-pipes",
      }),
      /authentication disabled/i,
    );
  });

  it("throws in production when TROVE_ALLOW_UNAUTHENTICATED is explicitly false/0", () => {
    for (const value of ["0", "false", "no", ""]) {
      assert.throws(
        () => assertStrictProductionConfig({
          NODE_ENV: "production",
          TROVE_ALLOW_UNAUTHENTICATED: value,
        }),
        /authentication disabled/i,
        `expected throw for TROVE_ALLOW_UNAUTHENTICATED=${JSON.stringify(value)}`,
      );
    }
  });

  it("passes in production when TROVE_ALLOW_UNAUTHENTICATED is 1 or true", () => {
    assert.doesNotThrow(() =>
      assertStrictProductionConfig({
        NODE_ENV: "production",
        TROVE_ALLOW_UNAUTHENTICATED: "1",
      }),
    );
    assert.doesNotThrow(() =>
      assertStrictProductionConfig({
        NODE_ENV: "production",
        TROVE_ALLOW_UNAUTHENTICATED: "true",
      }),
    );
  });

  it("passes in production when valid TROVE_SERVICE_TOKENS is configured", () => {
    assert.doesNotThrow(() =>
      assertStrictProductionConfig({
        NODE_ENV: "production",
        TROVE_SERVICE_TOKENS: "secret-tok|bot|graph:read,graph:write",
      }),
    );
  });

  it("passes in production when Clerk is configured without service tokens", () => {
    assert.doesNotThrow(() =>
      assertStrictProductionConfig({
        NODE_ENV: "production",
        CLERK_SECRET_KEY: "sk_live_example",
      }),
    );
    assert.doesNotThrow(() =>
      assertStrictProductionConfig({
        NODE_ENV: "production",
        CLERK_PUBLISHABLE_KEY: "pk_live_example",
      }),
    );
    assert.doesNotThrow(() =>
      assertStrictProductionConfig({
        NODE_ENV: "production",
        VITE_CLERK_PUBLISHABLE_KEY: "pk_live_vite_fallback",
      }),
    );
    assert.equal(resolveAuthMode({ VITE_CLERK_PUBLISHABLE_KEY: "pk_live_vite_fallback" }), "clerk");
  });

  it("passes in non-production environments without auth configured", () => {
    for (const nodeEnv of [undefined, "", "development", "test"]) {
      assert.doesNotThrow(() =>
        assertStrictProductionConfig(nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv }),
      );
    }
  });
});

describe("requireAuthFromHeaders with Clerk-only configuration", () => {
  let savedTokens: string | undefined;
  let savedClerkSecret: string | undefined;
  let savedClerkPub: string | undefined;
  let savedViteClerkPub: string | undefined;

  beforeEach(() => {
    savedTokens = process.env.TROVE_SERVICE_TOKENS;
    savedClerkSecret = process.env.CLERK_SECRET_KEY;
    savedClerkPub = process.env.CLERK_PUBLISHABLE_KEY;
    savedViteClerkPub = process.env.VITE_CLERK_PUBLISHABLE_KEY;
    delete process.env.TROVE_SERVICE_TOKENS;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.VITE_CLERK_PUBLISHABLE_KEY;
  });

  afterEach(() => {
    if (savedTokens === undefined) delete process.env.TROVE_SERVICE_TOKENS;
    else process.env.TROVE_SERVICE_TOKENS = savedTokens;
    if (savedClerkSecret === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = savedClerkSecret;
    if (savedClerkPub === undefined) delete process.env.CLERK_PUBLISHABLE_KEY;
    else process.env.CLERK_PUBLISHABLE_KEY = savedClerkPub;
    if (savedViteClerkPub === undefined) delete process.env.VITE_CLERK_PUBLISHABLE_KEY;
    else process.env.VITE_CLERK_PUBLISHABLE_KEY = savedViteClerkPub;
  });

  it("does not silently grant local-dev superuser when Clerk is configured without service tokens", async () => {
    process.env.CLERK_SECRET_KEY = "sk_live_test";
    assert.equal(resolveAuthMode(process.env), "clerk");

    await assert.rejects(
      requireAuthFromHeaders(new Headers(), ["graph:read"]),
      (error: unknown) => error instanceof AuthError && error.status === 401 && error.code === "missing_token",
    );

    const identity: AuthIdentity = {
      userId: "user-1",
      clerkUserId: "clerk_1",
      email: "user@example.com",
      role: "member",
      status: "active",
    };
    const auth = await requireAuthFromHeaders(
      new Headers({ authorization: "Bearer hdr.pay.sig" }),
      ["graph:read"],
      "http",
      {
        resolveClerkToken: async () => ({
          actorId: "clerk_1",
          scopes: ["graph:read", "graph:write"],
          identity,
        }),
      },
    );
    assert.equal(auth.mode, "clerk");
    assert.equal(auth.actorId, "clerk_1");
    assert.equal(auth.superuser, undefined);
  });

  it("stays disabled in local dev when neither tokens nor Clerk are configured", async () => {
    assert.equal(resolveAuthMode(process.env), "disabled");
    const auth = await requireAuthFromHeaders(new Headers(), ["graph:read"]);
    assert.equal(auth.mode, "disabled");
    assert.equal(auth.superuser, true);
  });
});

describe("createApp modular routers (in-process with InMemoryGraphStore)", () => {
  let savedTokens: string | undefined;
  let savedClerkSecret: string | undefined;
  let savedClerkPub: string | undefined;
  let savedViteClerkPub: string | undefined;

  beforeEach(() => {
    savedTokens = process.env.TROVE_SERVICE_TOKENS;
    savedClerkSecret = process.env.CLERK_SECRET_KEY;
    savedClerkPub = process.env.CLERK_PUBLISHABLE_KEY;
    savedViteClerkPub = process.env.VITE_CLERK_PUBLISHABLE_KEY;
    delete process.env.TROVE_SERVICE_TOKENS;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.VITE_CLERK_PUBLISHABLE_KEY;
  });

  afterEach(() => {
    if (savedTokens === undefined) delete process.env.TROVE_SERVICE_TOKENS;
    else process.env.TROVE_SERVICE_TOKENS = savedTokens;
    if (savedClerkSecret === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = savedClerkSecret;
    if (savedClerkPub === undefined) delete process.env.CLERK_PUBLISHABLE_KEY;
    else process.env.CLERK_PUBLISHABLE_KEY = savedClerkPub;
    if (savedViteClerkPub === undefined) delete process.env.VITE_CLERK_PUBLISHABLE_KEY;
    else process.env.VITE_CLERK_PUBLISHABLE_KEY = savedViteClerkPub;
  });

  it("serves health, ready, memory CRUD, and graph skeleton routes without opening a socket", async () => {
    assert.equal(createServerApp, createApp);
    const store = new InMemoryGraphStore({ embeddings: null });
    const app = createApp({ store, driver: "memory" });

    // 1. Health & readiness router
    const healthRes = await app.request("/health");
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json() as { ok: boolean; service: string; store: string; auth: string };
    assert.deepEqual(health, { ok: true, service: "trove", store: "memory", auth: "disabled" });

    const readyRes = await app.request("/ready");
    assert.equal(readyRes.status, 200);
    const ready = await readyRes.json() as { ok: boolean; service: string; store: string };
    assert.deepEqual(ready, { ok: true, service: "trove", store: "memory" });

    // 2. Memory router: remember -> read -> recall -> link -> invalidate-edge -> forget
    const rememberRes = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Strict Production Boot Guard",
        type: "decision",
        summary: "Production boots fail closed when auth is disabled.",
        content: "Trove refuses to start in NODE_ENV=production without service tokens or Clerk auth.",
      }),
    });
    assert.equal(rememberRes.status, 201);
    const remembered = await rememberRes.json() as { node: { id: string; slug: string; title: string } };
    assert.equal(remembered.node.title, "Strict Production Boot Guard");

    const secondRes = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Modular Hono Routers",
        type: "pattern",
        summary: "Routes split into health, graph, and memory sub-routers.",
        content: "createApp(deps) mounts createHealthRouter, createGraphRouter, and createMemoryRouter.",
      }),
    });
    assert.equal(secondRes.status, 201);
    const second = await secondRes.json() as { node: { id: string } };

    const linkRes = await app.request("/v1/link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fromNodeId: remembered.node.id,
        toNodeId: second.node.id,
        predicate: "relates_to",
        weight: 1,
      }),
    });
    assert.equal(linkRes.status, 201);
    const linked = await linkRes.json() as { edge: { id: string } };

    const readRes = await app.request("/v1/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId: remembered.node.id }),
    });
    assert.equal(readRes.status, 200);

    const recallRes = await app.request("/v1/recall", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "Strict Production Boot Guard", tokenBudget: 2000 }),
    });
    assert.equal(recallRes.status, 200);
    const recalled = await recallRes.json() as { atoms: Array<{ node: { id: string; title: string } }> };
    assert.ok(
      recalled.atoms.some((atom) => atom.node.id === remembered.node.id),
      "expected /v1/recall to surface the remembered note",
    );

    const searchRes = await app.request("/v1/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "Modular Hono" }),
    });
    assert.equal(searchRes.status, 200);

    const neighborhoodRes = await app.request("/v1/neighborhood", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId: remembered.node.id, depth: 1 }),
    });
    assert.equal(neighborhoodRes.status, 200);

    // 3. Graph router: /v1/graph?limit=50, /v1/graph/search, /v1/graph/expand, /v1/events, /v1/timeline
    const graphRes = await app.request("/v1/graph?limit=50");
    assert.equal(graphRes.status, 200);
    const graph = await graphRes.json() as {
      nodes: Array<{ id: string; title: string }>;
      edges: Array<{ id: string }>;
      totals: { nodes: number; edges: number };
    };
    assert.ok(graph.nodes.some((n) => n.id === remembered.node.id), "expected remembered node in /v1/graph?limit=50");
    assert.ok(graph.edges.some((e) => e.id === linked.edge.id), "expected linked edge in /v1/graph?limit=50");
    assert.ok(graph.totals.nodes >= 3);

    const graphSearchRes = await app.request("/v1/graph/search?q=Strict");
    assert.equal(graphSearchRes.status, 200);
    const graphSearch = await graphSearchRes.json() as { nodes: Array<{ id: string }> };
    assert.ok(graphSearch.nodes.some((n) => n.id === remembered.node.id));

    const expandRes = await app.request("/v1/graph/expand", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ focus: remembered.node.id, depth: 1, limit: 20 }),
    });
    assert.equal(expandRes.status, 200);
    const expanded = await expandRes.json() as { nodes: Array<{ id: string }> };
    assert.ok(expanded.nodes.some((n) => n.id === second.node.id));

    const eventsRes = await app.request("/v1/events?limit=10");
    assert.equal(eventsRes.status, 200);
    const timelineRes = await app.request("/v1/timeline");
    assert.equal(timelineRes.status, 200);

    // 4. Invalidate edge & forget
    const invalidateRes = await app.request("/v1/invalidate-edge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ edgeId: linked.edge.id }),
    });
    assert.equal(invalidateRes.status, 200);

    const forgetRes = await app.request("/v1/forget", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeIds: [second.node.id], dryRun: true }),
    });
    assert.equal(forgetRes.status, 200);

    // 5. Validation errors from modular routers still map cleanly through app.onError -> 400
    const badRememberRes = await app.request("/v1/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "" }),
    });
    assert.equal(badRememberRes.status, 400);
    const badBody = await badRememberRes.json() as { error: string };
    assert.equal(badBody.error, "invalid_input");
  });

  it("returns 503 from /ready when store.health() fails", async () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    store.health = () => {
      throw new Error("simulated database outage");
    };
    const app = createApp({ store, driver: "postgres" });
    const res = await app.request("/ready");
    assert.equal(res.status, 503);
    const body = await res.json() as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /simulated database outage/);
  });
});
