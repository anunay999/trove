import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  normalizeNamespacePath,
  splitNamespacePath,
  validateNamespaceSegments,
  type NamespaceSchema,
} from "../src/orgStore.js";
import { createApp } from "../src/server.js";
import { closeStore, hasPostgres, isolateDatabase, pgQuery, suiteStore, withEnv } from "./helpers.js";

await isolateDatabase("hierarchical-namespaces");

const ADMIN_TOKEN = "hns_admin_token_001";
const WRITER_TOKEN = "hns_writer_token_002";
const AUTH_ENV: Record<string, string | undefined> = {
  TROVE_SERVICE_TOKENS: `${ADMIN_TOKEN}|hns-admin|graph:admin,graph:read,graph:write;${WRITER_TOKEN}|hns-writer|graph:read,graph:write`,
  CLERK_SECRET_KEY: undefined,
  CLERK_PUBLISHABLE_KEY: undefined,
  VITE_CLERK_PUBLISHABLE_KEY: undefined,
};

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function reqJson<T = Record<string, unknown>>(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: { token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; json: T; headers: Headers }> {
  const headers: Record<string, string> = {
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    ...options.headers,
  };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
  }
  const response = await app.request(path, init);
  const text = await response.text();
  const json = (text ? JSON.parse(text) : {}) as T;
  return { status: response.status, json, headers: response.headers };
}

describe("hierarchical namespaces pure helpers", () => {
  it("normalizes, splits, and validates multi-level namespace paths against NamespaceSchema", () => {
    const normalized = normalizeNamespacePath("acme/payments/user-42");
    assert.equal(normalized, "/acme/payments/user-42/");
    assert.equal(normalizeNamespacePath("/acme/payments/user-42/session-1/"), "/acme/payments/user-42/session-1/");

    const split = splitNamespacePath("/acme/payments/user-42/session-1/");
    assert.equal(split.orgSlug, "acme");
    assert.deepEqual(split.segments, ["payments", "user-42", "session-1"]);
    assert.equal(split.parentPath, "/acme/payments/user-42/");
    assert.deepEqual(split.ancestorPaths, ["/acme/payments/user-42/", "/acme/payments/"]);

    const schema: NamespaceSchema = {
      levels: [
        { key: "product", allowedValues: ["payments", "support"] },
        { key: "user", regex: "^user-[0-9]+$" },
      ],
      autoProvision: true,
      inheritPolicy: true,
    };
    validateNamespaceSegments(["payments", "user-42"], schema);
    assert.throws(() => validateNamespaceSegments(["billing", "user-42"], schema), /allowed values/i);
    assert.throws(() => validateNamespaceSegments(["payments", "alice"], schema), /pattern|regex|match/i);
    assert.throws(() => normalizeNamespacePath("acme/../etc"), /traversal/i);
  });
});

describe("hierarchical namespaces: schema validation, 3/4-level CRUD, readScope inheritance, pinned keys, policy inheritance, and subtree purge", () => {
  const { store, driver, stamp } = suiteStore("hierarchical-ns");
  const app = createApp({ store, driver, strategyLlm: null });
  const orgSlug = `hns${stamp % 100000}`;

  after(async () => {
    await closeStore(store);
  });

  it("enforces org namespaceSchema validation, manages 3/4-level namespaces & backwards-compatible 2-level /graphs", async () => {
    await withEnv(AUTH_ENV, async () => {
      const initialSchema: NamespaceSchema = {
        levels: [
          { key: "product", allowedValues: ["payments", "support", "legacy"] },
          { key: "user", regex: "^user-[0-9]+$" },
          { key: "session", regex: "^session-[0-9]+$" },
        ],
        autoProvision: true,
        inheritPolicy: true,
      };

      // Create org with namespaceSchema
      const createdOrg = await reqJson<{
        org: { id: string; slug: string; namespaceSchema?: NamespaceSchema | null };
      }>(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: {
          slug: orgSlug,
          name: "Hierarchical Org",
          namespaceSchema: initialSchema,
        },
      });
      assert.equal(createdOrg.status, 201);
      assert.equal(createdOrg.json.org.namespaceSchema?.autoProvision, true);
      assert.equal(createdOrg.json.org.namespaceSchema?.levels.length, 3);

      // Update org namespaceSchema via PATCH (add "analytics" allowed product)
      const updatedSchema: NamespaceSchema = {
        levels: [
          { key: "product", allowedValues: ["payments", "support", "legacy", "analytics"] },
          { key: "user", regex: "^user-[0-9]+$" },
          { key: "session", regex: "^session-[0-9]+$" },
        ],
        autoProvision: true,
        inheritPolicy: true,
      };
      const patchedOrg = await reqJson<{
        org: { namespaceSchema?: NamespaceSchema | null };
      }>(app, "PATCH", `/v1/admin/orgs/${orgSlug}`, {
        token: ADMIN_TOKEN,
        body: { namespaceSchema: updatedSchema },
      });
      assert.equal(patchedOrg.status, 200);
      assert.deepEqual(
        patchedOrg.json.org.namespaceSchema?.levels[0]?.allowedValues,
        ["payments", "support", "legacy", "analytics"],
      );

      // Invalid allowedValues segment -> 400
      const badAllowed = await reqJson<{ error: string }>(
        app,
        "POST",
        `/v1/admin/orgs/${orgSlug}/namespaces`,
        {
          token: ADMIN_TOKEN,
          body: { path: `/${orgSlug}/unknown-product/user-42` },
        },
      );
      assert.equal(badAllowed.status, 400);

      // Invalid regex segment -> 400 (both explicit POST and X-Trove-Space auto-provision)
      const badRegexExplicit = await reqJson<{ error: string }>(
        app,
        "POST",
        `/v1/admin/orgs/${orgSlug}/namespaces`,
        {
          token: ADMIN_TOKEN,
          body: { path: `/${orgSlug}/payments/not-a-user-id` },
        },
      );
      assert.equal(badRegexExplicit.status, 400);

      const badRegexAuto = await reqJson<{ error: string }>(app, "POST", "/v1/search", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": `${orgSlug}/payments/invalid-user` },
        body: { query: "test" },
      });
      assert.equal(badRegexAuto.status, 400);
      assert.equal(badRegexAuto.json.error, "invalid_namespace");

      // Create 3-level & 4-level paths via POST /v1/admin/orgs/:org/namespaces
      const level3 = await reqJson<{
        space: { id: string; namespacePath: string; parentSpaceId: string | null };
        created: boolean;
        ancestorsCreated: number;
      }>(app, "POST", `/v1/admin/orgs/${orgSlug}/namespaces`, {
        token: ADMIN_TOKEN,
        body: { path: `/${orgSlug}/payments/user-42` },
      });
      assert.equal(level3.status, 201);
      assert.equal(level3.json.space.namespacePath, `/${orgSlug}/payments/user-42/`);
      assert.ok(level3.json.space.parentSpaceId, "3-level space must link to its 2-level parent");
      assert.equal(level3.json.ancestorsCreated, 1);

      const level4 = await reqJson<{
        space: { id: string; namespacePath: string; parentSpaceId: string | null };
        created: boolean;
        ancestorsCreated: number;
      }>(app, "POST", `/v1/admin/orgs/${orgSlug}/namespaces`, {
        token: ADMIN_TOKEN,
        body: { path: `/${orgSlug}/payments/user-42/session-1` },
      });
      assert.equal(level4.status, 201);
      assert.equal(level4.json.space.namespacePath, `/${orgSlug}/payments/user-42/session-1/`);
      assert.equal(level4.json.space.parentSpaceId, level3.json.space.id);
      assert.equal(level4.json.ancestorsCreated, 0);

      // Auto-provisioning via X-Trove-Space creates valid intermediate & leaf spaces transparently
      const autoWrite = await reqJson<{ node: { id: string } }>(app, "POST", "/v1/capture", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": `${orgSlug}/support/user-99` },
        body: {
          title: `AutoProvisionedNote_${stamp}`,
          type: "claim",
          summary: "Captured into an auto-provisioned 3-level namespace.",
        },
      });
      assert.equal(autoWrite.status, 201);

      // GET /v1/admin/orgs/:org/namespaces lists subtree spaces
      const paymentsSubtree = await reqJson<{ namespaces: Array<{ namespacePath: string }> }>(
        app,
        "GET",
        `/v1/admin/orgs/${orgSlug}/namespaces?prefix=payments`,
        { token: ADMIN_TOKEN },
      );
      assert.equal(paymentsSubtree.status, 200);
      const paymentPaths = paymentsSubtree.json.namespaces.map((n) => n.namespacePath);
      assert.ok(paymentPaths.includes(`/${orgSlug}/payments/`));
      assert.ok(paymentPaths.includes(`/${orgSlug}/payments/user-42/`));
      assert.ok(paymentPaths.includes(`/${orgSlug}/payments/user-42/session-1/`));
      assert.equal(paymentPaths.some((p) => p.includes("/support/")), false);

      // Backwards-compatible 2-level /graphs API still works cleanly!
      const createLegacy = await reqJson<{ graph: { id: string; slug: string; namespacePath: string } }>(
        app,
        "POST",
        `/v1/admin/orgs/${orgSlug}/graphs`,
        { token: ADMIN_TOKEN, body: { slug: "legacy", name: "Legacy 2-Level Graph" } },
      );
      assert.equal(createLegacy.status, 201);
      assert.equal(createLegacy.json.graph.slug, "legacy");
      assert.equal(createLegacy.json.graph.namespacePath, `/${orgSlug}/legacy/`);

      const getLegacy = await reqJson<{ graph: { id: string } }>(
        app,
        "GET",
        `/v1/admin/orgs/${orgSlug}/graphs/legacy`,
        { token: ADMIN_TOKEN },
      );
      assert.equal(getLegacy.status, 200);
      assert.equal(getLegacy.json.graph.id, createLegacy.json.graph.id);

      const delLegacy = await reqJson<{ deleted: boolean }>(
        app,
        "DELETE",
        `/v1/admin/orgs/${orgSlug}/graphs/legacy`,
        { token: ADMIN_TOKEN },
      );
      assert.equal(delLegacy.status, 200);
      assert.equal(delLegacy.json.deleted, true);
    });
  });

  it("enforces read-scope isolation (exact vs ancestors), strict leaf-first slug precedence (user > product > tenant), MCP readScope, and leaf-only writes", async () => {
    const scopeOrg = `scp${stamp % 100000}`;
    const tenantPath = `/${scopeOrg}/tenant-root/`;
    const productPath = `/${scopeOrg}/tenant-root/payments/`;
    const userPath = `/${scopeOrg}/tenant-root/payments/user-42/`;

    await withEnv(AUTH_ENV, async () => {
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: scopeOrg, name: "Read Scope Org" },
      });
      const leafRes = await reqJson<{ space: { id: string } }>(
        app,
        "POST",
        `/v1/admin/orgs/${scopeOrg}/namespaces`,
        { token: ADMIN_TOKEN, body: { path: userPath } },
      );
      assert.equal(leafRes.status, 201);

      const tenantToken = `TenantFact_${stamp}`;
      const productToken = `ProductFact_${stamp}`;
      const userToken = `UserFact_${stamp}`;

      // Seed unique + colliding-slug facts at all 3 levels (tenant -> product -> user).
      const captureAt = async (space: string, title: string, summary: string) => {
        const res = await reqJson<{ node: { id: string; slug: string; summary: string } }>(
          app,
          "POST",
          "/v1/capture",
          {
            token: ADMIN_TOKEN,
            headers: { "x-trove-space": space },
            body: { title, type: "claim", summary, content: summary },
          },
        );
        assert.equal(res.status, 201);
        return res.json.node;
      };

      const tenantOnly = await captureAt(tenantPath, `TenantOnly_${stamp}`, `${tenantToken} applies org-wide.`);
      const productOnly = await captureAt(productPath, `ProductOnly_${stamp}`, `${productToken} applies to payments.`);
      const userOnly = await captureAt(userPath, `UserOnly_${stamp}`, `${userToken} applies to user-42.`);

      // Colliding slug across all 3 levels: user > product > tenant
      const slaTitle = `Shared SLA Rule ${stamp}`;
      const tenantSla = await captureAt(tenantPath, slaTitle, "TENANT_SLA_99_0");
      const productSla = await captureAt(productPath, slaTitle, "PRODUCT_SLA_99_9");
      const userSla = await captureAt(userPath, slaTitle, "USER_SLA_99_99");
      assert.equal(tenantSla.slug, productSla.slug);
      assert.equal(productSla.slug, userSla.slug);

      // Colliding slug across tenant + product only: product > tenant
      const prodTitle = `Retry Backoff Rule ${stamp}`;
      const tenantRetry = await captureAt(tenantPath, prodTitle, "TENANT_BACKOFF_10S");
      const productRetry = await captureAt(productPath, prodTitle, "PRODUCT_BACKOFF_2S");
      assert.equal(tenantRetry.slug, productRetry.slug);

      // 1. Default (no header) and X-Trove-Read-Scope: exact see ONLY leaf facts!
      for (const extraHeaders of [{}, { "x-trove-read-scope": "exact" }]) {
        const readUser = await reqJson<{ node: { id: string } }>(app, "POST", "/v1/read", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": userPath, ...extraHeaders },
          body: { slug: userOnly.slug },
        });
        assert.equal(readUser.status, 200);

        const readProductHidden = await reqJson(app, "POST", "/v1/read", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": userPath, ...extraHeaders },
          body: { slug: productOnly.slug },
        });
        assert.equal(readProductHidden.status, 404, "exact scope must NOT see product ancestor node");

        const readTenantHidden = await reqJson(app, "POST", "/v1/read", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": userPath, ...extraHeaders },
          body: { slug: tenantOnly.slug },
        });
        assert.equal(readTenantHidden.status, 404, "exact scope must NOT see tenant ancestor node");
      }

      // 2. X-Trove-Read-Scope: ancestors merges user + product + tenant with leaf-first slug precedence!
      const ancHeaders = { "x-trove-space": userPath, "x-trove-read-scope": "ancestors" };

      // 3-way collision -> user wins over product and tenant!
      const readSlaFromUser = await reqJson<{ node: { id: string; summary: string } }>(
        app,
        "POST",
        "/v1/read",
        { token: ADMIN_TOKEN, headers: ancHeaders, body: { slug: userSla.slug } },
      );
      assert.equal(readSlaFromUser.status, 200);
      assert.equal(readSlaFromUser.json.node.id, userSla.id);
      assert.equal(readSlaFromUser.json.node.summary, "USER_SLA_99_99");

      // 2-way collision (product + tenant, absent in user) -> product wins over tenant!
      const readRetryFromUser = await reqJson<{ node: { id: string; summary: string } }>(
        app,
        "POST",
        "/v1/read",
        { token: ADMIN_TOKEN, headers: ancHeaders, body: { slug: productRetry.slug } },
      );
      assert.equal(readRetryFromUser.status, 200);
      assert.equal(readRetryFromUser.json.node.id, productRetry.id);
      assert.equal(readRetryFromUser.json.node.summary, "PRODUCT_BACKOFF_2S");

      // Tenant-only slug visible from user under ancestors scope!
      const readTenantFromUser = await reqJson<{ node: { id: string } }>(
        app,
        "POST",
        "/v1/read",
        { token: ADMIN_TOKEN, headers: ancHeaders, body: { slug: tenantOnly.slug } },
      );
      assert.equal(readTenantFromUser.status, 200);
      assert.equal(readTenantFromUser.json.node.id, tenantOnly.id);

      // Recall with ancestors scope returns facts from all 3 tiers.
      const recallAll = await reqJson<{ context: string; atoms: Array<{ node: { id: string } }> }>(
        app,
        "POST",
        "/v1/recall",
        {
          token: ADMIN_TOKEN,
          headers: ancHeaders,
          body: { query: `${userToken} ${productToken} ${tenantToken}`, tokenBudget: 4000 },
        },
      );
      assert.equal(recallAll.status, 200);
      const atomIds = new Set(recallAll.json.atoms.map((a) => a.node.id));
      assert.ok(atomIds.has(userOnly.id), "ancestor recall must include leaf user fact");
      assert.ok(atomIds.has(productOnly.id), "ancestor recall must include product ancestor fact");
      assert.ok(atomIds.has(tenantOnly.id), "ancestor recall must include tenant ancestor fact");

      // 3. Writes ALWAYS land strictly in the leaf space even when X-Trove-Read-Scope: ancestors is sent!
      const leafWrite = await reqJson<{ node: { id: string; slug: string } }>(
        app,
        "POST",
        "/v1/capture",
        {
          token: ADMIN_TOKEN,
          headers: ancHeaders,
          body: {
            title: `LeafOnlyWrite_${stamp}`,
            type: "claim",
            summary: `Written with readScope=ancestors (${stamp})`,
          },
        },
      );
      assert.equal(leafWrite.status, 201);
      const writtenSlug = leafWrite.json.node.slug;

      const inLeaf = await reqJson(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": userPath, "x-trove-read-scope": "exact" },
        body: { slug: writtenSlug },
      });
      assert.equal(inLeaf.status, 200, "write with readScope=ancestors must land in leaf space");

      const inProduct = await reqJson(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": productPath, "x-trove-read-scope": "exact" },
        body: { slug: writtenSlug },
      });
      assert.equal(inProduct.status, 404, "write with readScope=ancestors must NOT leak into product parent");

      const inTenant = await reqJson(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": tenantPath, "x-trove-read-scope": "exact" },
        body: { slug: writtenSlug },
      });
      assert.equal(inTenant.status, 404, "write with readScope=ancestors must NOT leak into tenant grandparent");

      // 4. MCP `/mcp?space=...&readScope=ancestors` merges all 3 levels with leaf-first slug precedence!
      const mcpFetch = (input: string | URL | Request, init?: RequestInit) =>
        Promise.resolve(app.fetch(input instanceof Request ? input : new Request(input, init)));
      const mcpClient = new Client({ name: "hns-mcp-test", version: "0.1.0" });
      const transport = new StreamableHTTPClientTransport(
        new URL(
          `http://trove.local/mcp?space=${encodeURIComponent(userPath)}&readScope=ancestors`,
        ),
        {
          fetch: mcpFetch,
          requestInit: { headers: authHeaders(ADMIN_TOKEN) },
        },
      );
      await mcpClient.connect(transport);
      try {
        const mcpReadSla = await mcpClient.request({
          method: "tools/call",
          params: { name: "read", arguments: { slug: userSla.slug } },
        });
        const slaText = (mcpReadSla.content[0] as { text: string }).text;
        assert.ok(slaText.includes("USER_SLA_99_99"), `MCP readScope=ancestors must prefer leaf slug: ${slaText}`);

        const mcpReadRetry = await mcpClient.request({
          method: "tools/call",
          params: { name: "read", arguments: { slug: productRetry.slug } },
        });
        const retryText = (mcpReadRetry.content[0] as { text: string }).text;
        assert.ok(retryText.includes("PRODUCT_BACKOFF_2S"), `MCP readScope=ancestors must prefer product over tenant: ${retryText}`);

        const mcpGrepTenant = await mcpClient.request({
          method: "tools/call",
          params: { name: "grep", arguments: { pattern: tenantToken } },
        });
        const tenantText = (mcpGrepTenant.content[0] as { text: string }).text;
        assert.ok(tenantText.includes(tenantToken), `MCP readScope=ancestors must see tenant ancestor facts: ${tenantText}`);
      } finally {
        await mcpClient.close();
      }
    });
  });

  it("enforces pinned namespace key readAncestors (true vs false), key revocation, and grandparent/org suspension fail-closed", async () => {
    const keyOrg = `key${stamp % 100000}`;
    const gpPath = `/${keyOrg}/tenant-gp/`;
    const parentPath = `/${keyOrg}/tenant-gp/payments/`;
    const leafPath = `/${keyOrg}/tenant-gp/payments/user-7/`;

    await withEnv(AUTH_ENV, async () => {
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: keyOrg, name: "Pinned Key Org" },
      });
      await reqJson(app, "POST", `/v1/admin/orgs/${keyOrg}/namespaces`, {
        token: ADMIN_TOKEN,
        body: { path: leafPath },
      });

      const gpNode = (
        await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": gpPath },
          body: { title: `GrandparentPolicy_${stamp}`, type: "claim", summary: "Grandparent policy fact" },
        })
      ).json.node;

      const leafNode = (
        await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": leafPath },
          body: { title: `LeafNote_${stamp}`, type: "claim", summary: "Leaf user-7 fact" },
        })
      ).json.node;

      // Key with readAncestors: false
      const exactKeyRes = await reqJson<{ key: string; record: { id: string; readAncestors: boolean } }>(
        app,
        "POST",
        `/v1/admin/orgs/${keyOrg}/namespaces/keys`,
        {
          token: ADMIN_TOKEN,
          body: { path: leafPath, name: "exact-only-key", readAncestors: false },
        },
      );
      assert.equal(exactKeyRes.status, 201);
      assert.equal(exactKeyRes.json.record.readAncestors, false);
      const exactKey = exactKeyRes.json.key;

      // Key with readAncestors: true
      const ancKeyRes = await reqJson<{ key: string; record: { id: string; readAncestors: boolean } }>(
        app,
        "POST",
        `/v1/admin/orgs/${keyOrg}/namespaces/keys`,
        {
          token: ADMIN_TOKEN,
          body: { path: leafPath, name: "ancestor-reader-key", readAncestors: true },
        },
      );
      assert.equal(ancKeyRes.status, 201);
      assert.equal(ancKeyRes.json.record.readAncestors, true);
      const ancKey = ancKeyRes.json.key;

      // exactKey sees leaf, does NOT see grandparent, and is FORBIDDEN (403) from escalating to X-Trove-Read-Scope: ancestors!
      assert.equal(
        (await reqJson(app, "POST", "/v1/read", { token: exactKey, body: { slug: leafNode.slug } })).status,
        200,
      );
      assert.equal(
        (await reqJson(app, "POST", "/v1/read", { token: exactKey, body: { slug: gpNode.slug } })).status,
        404,
      );
      const escalatedNoSpace = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: exactKey,
        headers: { "x-trove-read-scope": "ancestors" },
        body: { slug: gpNode.slug },
      });
      assert.equal(
        escalatedNoSpace.status,
        403,
        "pinned key with readAncestors: false must fail closed with 403 on X-Trove-Read-Scope: ancestors",
      );
      assert.equal(escalatedNoSpace.json.error, "space_forbidden");

      const escalatedWithSpace = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: exactKey,
        headers: { "x-trove-space": leafPath, "x-trove-read-scope": "ancestors" },
        body: { slug: gpNode.slug },
      });
      assert.equal(escalatedWithSpace.status, 403);
      assert.equal(escalatedWithSpace.json.error, "space_forbidden");

      // ancKey (readAncestors: true) reads BOTH leaf and grandparent by default, and can opt down to exact.
      assert.equal(
        (await reqJson(app, "POST", "/v1/read", { token: ancKey, body: { slug: gpNode.slug } })).status,
        200,
      );
      assert.equal(
        (
          await reqJson(app, "POST", "/v1/read", {
            token: ancKey,
            headers: { "x-trove-read-scope": "exact" },
            body: { slug: gpNode.slug },
          })
        ).status,
        404,
      );

      const ancestorPolicyWrite = await reqJson<{ error: string }>(app, "PUT", "/v1/policy", {
        token: ancKey,
        body: { space: "team", policy: { enforcement: "strict" } },
      });
      assert.equal(ancestorPolicyWrite.status, 404, "a leaf key must not change an ancestor's policy");
      assert.equal(ancestorPolicyWrite.json.error, "no_team");

      const parentNode = (
        await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": parentPath },
          body: { title: `ParentNote_${stamp}`, type: "claim", summary: "Parent fact" },
        })
      ).json.node;
      await reqJson(app, "POST", "/v1/forget", { token: ancKey, body: { nodeIds: [parentNode.id] } });
      assert.equal(
        (await reqJson(app, "POST", "/v1/read", { token: ancKey, body: { slug: parentNode.slug } })).status,
        200,
        "a leaf key must not retire an ancestor's note",
      );
      await reqJson(app, "POST", "/v1/share", { token: ancKey, body: { nodeIds: [leafNode.id] } });
      assert.equal(
        (await reqJson(app, "POST", "/v1/read", { token: exactKey, body: { slug: leafNode.slug } })).status,
        200,
        "a leaf key must not move its notes into an ancestor",
      );

      // Suspending grandparent space (/keyOrg/tenant-gp/) fails closed (403 space_suspended) for leaf key & header!
      const suspendGp = await reqJson(app, "PATCH", `/v1/admin/orgs/${keyOrg}/graphs/tenant-gp`, {
        token: ADMIN_TOKEN,
        body: { status: "suspended" },
      });
      assert.equal(suspendGp.status, 200);

      const leafKeyAfterGpSuspend = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: ancKey,
        body: { slug: leafNode.slug },
      });
      assert.equal(leafKeyAfterGpSuspend.status, 403, "suspending grandparent space must block child pinned key");
      assert.equal(leafKeyAfterGpSuspend.json.error, "space_suspended");

      const adminHeaderAfterGpSuspend = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": leafPath },
        body: { slug: leafNode.slug },
      });
      assert.equal(adminHeaderAfterGpSuspend.status, 403, "suspending grandparent space must block admin targeting child");
      assert.equal(adminHeaderAfterGpSuspend.json.error, "space_suspended");

      // Reactivate grandparent, then suspend org -> 403 space_suspended
      await reqJson(app, "PATCH", `/v1/admin/orgs/${keyOrg}/graphs/tenant-gp`, {
        token: ADMIN_TOKEN,
        body: { status: "active" },
      });
      await reqJson(app, "PATCH", `/v1/admin/orgs/${keyOrg}`, {
        token: ADMIN_TOKEN,
        body: { status: "suspended" },
      });
      const leafKeyAfterOrgSuspend = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: ancKey,
        body: { slug: leafNode.slug },
      });
      assert.equal(leafKeyAfterOrgSuspend.status, 403);
      assert.equal(leafKeyAfterOrgSuspend.json.error, "space_suspended");

      // Reactivate org, then revoke key -> 401 invalid_token
      await reqJson(app, "PATCH", `/v1/admin/orgs/${keyOrg}`, {
        token: ADMIN_TOKEN,
        body: { status: "active" },
      });
      const revokeRes = await reqJson<{ revoked: boolean }>(
        app,
        "DELETE",
        `/v1/admin/orgs/${keyOrg}/namespaces/keys/${ancKeyRes.json.record.id}`,
        { token: ADMIN_TOKEN },
      );
      assert.equal(revokeRes.status, 200);
      assert.equal(revokeRes.json.revoked, true);

      const revokedRead = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: ancKey,
        body: { slug: leafNode.slug },
      });
      assert.equal(revokedRead.status, 401, "revoked namespace key must fail closed with 401");
      assert.equal(revokedRead.json.error, "invalid_token");
      assert.ok(parentPath.endsWith("/"));
    });
  });

  it("merges ancestor policies via GET /v1/policy?effective=true (root -> parent -> leaf, leaf overrides parent)", async () => {
    const polOrg = `pol${stamp % 100000}`;
    const rootPath = `/${polOrg}/root-tier/`;
    const parentPath = `/${polOrg}/root-tier/payments/`;
    const leafPath = `/${polOrg}/root-tier/payments/user-55/`;

    await withEnv(AUTH_ENV, async () => {
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: {
          slug: polOrg,
          name: "Policy Inheritance Org",
          namespaceSchema: {
            levels: [{ key: "tier" }, { key: "product" }, { key: "user" }],
            inheritPolicy: true,
          },
        },
      });
      await reqJson(app, "POST", `/v1/admin/orgs/${polOrg}/namespaces`, {
        token: ADMIN_TOKEN,
        body: { path: leafPath },
      });

      // Root policy
      const rootPut = await reqJson(app, "PUT", "/v1/policy", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": rootPath },
        body: {
          retention: { retireAfterDays: 90, keepSeries: 5 },
          rules: ["Always cite primary sources."],
          strategies: [
            {
              name: "shared-summary",
              kind: "summary",
              enabled: true,
              trigger: { minEvents: 10, idleSeconds: 600, onSessionEnd: true },
            },
            {
              name: "root-facts",
              kind: "semantic_facts",
              enabled: true,
              trigger: { minEvents: 8, idleSeconds: 300, onSessionEnd: true },
            },
          ],
        },
      });
      assert.equal(rootPut.status, 200);

      // Parent policy overrides keepSeries and shared-summary minEvents
      const parentPut = await reqJson(app, "PUT", "/v1/policy", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": parentPath },
        body: {
          retention: { keepSeries: 3 },
          rules: ["Tag payment incidents with severity."],
          strategies: [
            {
              name: "shared-summary",
              kind: "summary",
              enabled: true,
              trigger: { minEvents: 5, idleSeconds: 300, onSessionEnd: true },
            },
          ],
        },
      });
      assert.equal(parentPut.status, 200);

      // Leaf policy overrides shared-summary again and adds user-prefs
      const leafPut = await reqJson(app, "PUT", "/v1/policy", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": leafPath },
        body: {
          strategies: [
            {
              name: "shared-summary",
              kind: "summary",
              enabled: true,
              trigger: { minEvents: 2, idleSeconds: 120, onSessionEnd: true },
            },
            {
              name: "user-prefs",
              kind: "preferences",
              enabled: true,
              trigger: { minEvents: 3, idleSeconds: 180, onSessionEnd: true },
            },
          ],
        },
      });
      assert.equal(leafPut.status, 200);

      // GET /v1/policy?effective=true merges root -> parent -> leaf
      const effectiveRes = await reqJson<{
        effective: boolean;
        inheritedFrom: string[];
        resolved: {
          retention: { retireAfterDays: number | null; keepSeries: number | null };
          rules: string[];
          strategies: Array<{ name: string; kind: string; trigger: { minEvents: number } }>;
        };
      }>(app, "GET", "/v1/policy?effective=true", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": leafPath, "x-trove-read-scope": "ancestors" },
      });
      assert.equal(effectiveRes.status, 200);
      assert.equal(effectiveRes.json.effective, true);
      assert.equal(effectiveRes.json.inheritedFrom.length, 2, "must inherit from both root and parent spaces");

      // Retention: retireAfterDays=90 from root, keepSeries=3 overridden by parent
      assert.equal(effectiveRes.json.resolved.retention.retireAfterDays, 90);
      assert.equal(effectiveRes.json.resolved.retention.keepSeries, 3);

      // Rules unioned across ancestors
      assert.ok(effectiveRes.json.resolved.rules.includes("Always cite primary sources."));
      assert.ok(effectiveRes.json.resolved.rules.includes("Tag payment incidents with severity."));

      // Strategies merged by name: leaf overrides parent & root; non-overridden strategies inherited!
      const byName = new Map(effectiveRes.json.resolved.strategies.map((s) => [s.name, s]));
      assert.equal(byName.get("shared-summary")?.trigger.minEvents, 2, "leaf strategy must override parent and root");
      assert.equal(byName.get("root-facts")?.trigger.minEvents, 8, "root strategy must be inherited");
      assert.equal(byName.get("user-prefs")?.trigger.minEvents, 3, "leaf-only strategy must be present");
    });
  });

  it("performs deepest-first subtree deletion with 0 orphan rows in node, edge, source, thread_event, strategy_watermark, and space", async () => {
    const delOrg = `del${stamp % 100000}`;
    const rootPath = `/${delOrg}/purge-root/`;
    const childPath = `/${delOrg}/purge-root/payments/`;
    const grandPath = `/${delOrg}/purge-root/payments/user-99/`;
    const survivorPath = `/${delOrg}/keep-alive/`;

    await withEnv(AUTH_ENV, async () => {
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: delOrg, name: "Subtree Purge Org" },
      });
      const grandCreated = await reqJson<{ space: { id: string; parentSpaceId: string | null } }>(
        app,
        "POST",
        `/v1/admin/orgs/${delOrg}/namespaces`,
        { token: ADMIN_TOKEN, body: { path: grandPath } },
      );
      assert.equal(grandCreated.status, 201);
      const grandId = grandCreated.json.space.id;

      const survivorCreated = await reqJson<{ space: { id: string } }>(
        app,
        "POST",
        `/v1/admin/orgs/${delOrg}/namespaces`,
        { token: ADMIN_TOKEN, body: { path: survivorPath } },
      );
      assert.equal(survivorCreated.status, 201);

      // Seed nodes, edges, sources, thread_events, and strategy_watermarks (via flush) across subtree spaces!
      for (const spacePath of [rootPath, childPath, grandPath]) {
        const ingestRes = await reqJson(app, "POST", "/v1/ingest", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": spacePath },
          body: {
            kind: "transcript",
            title: `Source in ${spacePath}`,
            contentText: `Transcript body for ${spacePath} (${stamp}).`,
          },
        });
        assert.equal(ingestRes.status, 201);

        const n1 = (
          await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
            token: ADMIN_TOKEN,
            headers: { "x-trove-space": spacePath },
            body: { title: `Node1 ${spacePath} ${stamp}`, type: "claim", summary: "First node" },
          })
        ).json.node;

        const n2 = (
          await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
            token: ADMIN_TOKEN,
            headers: { "x-trove-space": spacePath },
            body: {
              title: `Node2 ${spacePath} ${stamp}`,
              type: "claim",
              summary: "Second node linked to first",
              links: [{ toSlug: n1.slug, predicate: "relates_to" }],
            },
          })
        ).json.node;
        assert.ok(n2.id);

        // Append thread events + flush synchronously so both thread_event and strategy_watermark rows exist!
        const sid = `purge-sess-${stamp}`;
        const evRes = await reqJson(app, "POST", `/v1/threads/${sid}/events`, {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": spacePath },
          body: {
            events: [
              { role: "user", content: `User turn in ${spacePath} uses port 5432.` },
              { role: "assistant", content: `Assistant reply in ${spacePath} confirmed port 5432.` },
            ],
            autoExtract: false,
          },
        });
        assert.equal(evRes.status, 201);

        const flushRes = await reqJson(app, "POST", `/v1/threads/${sid}/flush`, {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": spacePath },
          body: { async: false, force: true },
        });
        assert.equal(flushRes.status, 200);
      }

      // Seed a survivor node in sibling space to confirm subtree delete never touches unrelated spaces.
      const survivorNode = (
        await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": survivorPath },
          body: { title: `Survivor_${stamp}`, type: "claim", summary: "Must survive subtree delete" },
        })
      ).json.node;

      // Delete the entire /delOrg/purge-root/ subtree!
      const deleteRes = await reqJson<{
        deleted: number;
        purgedSpaces: string[];
        deletedBlobs: number;
      }>(app, "DELETE", `/v1/admin/orgs/${delOrg}/namespaces?prefix=purge-root`, {
        token: ADMIN_TOKEN,
      });
      assert.equal(deleteRes.status, 200);
      assert.equal(deleteRes.json.deleted, 3, "must delete root, child, and grandchild spaces");
      assert.equal(deleteRes.json.purgedSpaces.length, 3);
      // Deepest-first order: grandchild must be purged first!
      assert.equal(deleteRes.json.purgedSpaces[0], grandId, "deepest child space must be purged first");

      // Subtree listing is now empty; survivor space is intact!
      const afterList = await reqJson<{ namespaces: Array<{ namespacePath: string }> }>(
        app,
        "GET",
        `/v1/admin/orgs/${delOrg}/namespaces?prefix=purge-root`,
        { token: ADMIN_TOKEN },
      );
      assert.equal(afterList.status, 200);
      assert.equal(afterList.json.namespaces.length, 0);

      const survivorRead = await reqJson<{ node: { id: string } }>(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": survivorPath },
        body: { slug: survivorNode.slug },
      });
      assert.equal(survivorRead.status, 200);
      assert.equal(survivorRead.json.node.id, survivorNode.id);

      // In PG18 mode, assert SQL row counts == 0 across ALL 6 tables for all purged space IDs!
      if (hasPostgres()) {
        const purgedIds = deleteRes.json.purgedSpaces;
        const [nodeCount] = await pgQuery<{ count: string }>(
          "select count(*)::text as count from node where owner_id = any($1::uuid[])",
          [purgedIds],
        );
        const [edgeCount] = await pgQuery<{ count: string }>(
          "select count(*)::text as count from edge where owner_id = any($1::uuid[])",
          [purgedIds],
        );
        const [sourceCount] = await pgQuery<{ count: string }>(
          "select count(*)::text as count from source where owner_id = any($1::uuid[])",
          [purgedIds],
        );
        const [threadCount] = await pgQuery<{ count: string }>(
          "select count(*)::text as count from thread_event where owner_id = any($1::uuid[])",
          [purgedIds],
        );
        const [watermarkCount] = await pgQuery<{ count: string }>(
          "select count(*)::text as count from strategy_watermark where owner_id = any($1::text[])",
          [purgedIds],
        );
        const [spaceCount] = await pgQuery<{ count: string }>(
          "select count(*)::text as count from space where id = any($1::uuid[])",
          [purgedIds],
        );

        assert.equal(Number(nodeCount?.count ?? -1), 0, "0 orphan rows in node");
        assert.equal(Number(edgeCount?.count ?? -1), 0, "0 orphan rows in edge");
        assert.equal(Number(sourceCount?.count ?? -1), 0, "0 orphan rows in source");
        assert.equal(Number(threadCount?.count ?? -1), 0, "0 orphan rows in thread_event");
        assert.equal(Number(watermarkCount?.count ?? -1), 0, "0 orphan rows in strategy_watermark");
        assert.equal(Number(spaceCount?.count ?? -1), 0, "0 orphan rows in space");
      }
    });
  });
});
