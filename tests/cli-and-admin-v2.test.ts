import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { TroveHttpClient } from "../src/httpClient.js";
import { createApp } from "../src/server.js";
import { closeStore, isolateDatabase, suiteStore, withEnv } from "./helpers.js";

await isolateDatabase("cli-and-admin-v2");

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../scripts/trove.ts", import.meta.url));

const ADMIN_TOKEN = "adm_v2_secret_token_001";
const READ_TOKEN = "rdr_v2_secret_token_002";
const SERVICE_TOKENS = `${ADMIN_TOKEN}|ops-admin|graph:admin;${READ_TOKEN}|ci-reader|graph:read`;

const TOKEN_ENV: Record<string, string | undefined> = {
  TROVE_SERVICE_TOKENS: SERVICE_TOKENS,
  CLERK_SECRET_KEY: undefined,
  CLERK_PUBLISHABLE_KEY: undefined,
  VITE_CLERK_PUBLISHABLE_KEY: undefined,
};

const DISABLED_ENV: Record<string, string | undefined> = {
  TROVE_SERVICE_TOKENS: undefined,
  CLERK_SECRET_KEY: undefined,
  CLERK_PUBLISHABLE_KEY: undefined,
  VITE_CLERK_PUBLISHABLE_KEY: undefined,
};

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

async function startEphemeralServer(app: ReturnType<typeof createApp>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once("listening", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object", "expected ephemeral TCP server address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runCliJson<T = Record<string, unknown>>(
  args: string[],
  env: { baseUrl: string; token?: string; space?: string },
): Promise<T> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TROVE_BASE_URL: env.baseUrl,
  };
  if (env.token !== undefined) childEnv.TROVE_SERVICE_TOKEN = env.token;
  else delete childEnv.TROVE_SERVICE_TOKEN;
  if (env.space !== undefined) childEnv.TROVE_SPACE = env.space;
  else delete childEnv.TROVE_SPACE;

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", CLI_PATH, ...args],
    { env: childEnv },
  );
  return JSON.parse(stdout) as T;
}

async function readSseDataFramesUntil(
  body: ReadableStream<Uint8Array>,
  predicate: (frames: Array<Record<string, unknown>>) => boolean,
  timeoutMs = 3_000,
): Promise<Array<Record<string, unknown>>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const frames: Array<Record<string, unknown>> = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (next.done || !next.value) break;
      buffer += decoder.decode(next.value, { stream: true });
      let split = buffer.indexOf("\n\n");
      while (split >= 0) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        for (const line of block.split("\n")) {
          if (line.startsWith("data:")) {
            const raw = line.slice(5).trim();
            if (raw) frames.push(JSON.parse(raw) as Record<string, unknown>);
          }
        }
        split = buffer.indexOf("\n\n");
      }
      if (predicate(frames)) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return frames;
}

// ---- Suite 1: /v1/me capabilities, stale-space immunity, and SSE ?space= ----

describe("v2 /v1/me flags, stale X-Trove-Space immunity, and SSE /v1/events/stream?space=", () => {
  const { store, driver, stamp } = suiteStore("admin-v2-server");
  const app = createApp({ store, driver });

  after(async () => {
    await closeStore(store);
  });

  it("reports isAdmin and canManageOrgs accurately across admin token, read-only token, pinned key, and disabled mode", async () => {
    await withEnv(TOKEN_ENV, async () => {
      // Admin service token (without Clerk) -> isAdmin: true, canManageOrgs: true
      const adminMe = await reqJson<{
        actorId: string;
        mode: string;
        isAdmin: boolean;
        canManageOrgs: boolean;
        spaceSlug: string | null;
        pinnedSpaceId: string | null;
      }>(app, "GET", "/v1/me", { token: ADMIN_TOKEN });
      assert.equal(adminMe.status, 200);
      assert.equal(adminMe.json.actorId, "ops-admin");
      assert.equal(adminMe.json.mode, "token");
      assert.equal(adminMe.json.isAdmin, true);
      assert.equal(adminMe.json.canManageOrgs, true);
      assert.equal(adminMe.json.spaceSlug, null);
      assert.equal(adminMe.json.pinnedSpaceId, null);

      // Read-only service token -> isAdmin: false, canManageOrgs: false
      const readerMe = await reqJson<{
        actorId: string;
        isAdmin: boolean;
        canManageOrgs: boolean;
      }>(app, "GET", "/v1/me", { token: READ_TOKEN });
      assert.equal(readerMe.status, 200);
      assert.equal(readerMe.json.actorId, "ci-reader");
      assert.equal(readerMe.json.isAdmin, false);
      assert.equal(readerMe.json.canManageOrgs, false);

      // Provision org/graph + pinned space key
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: "beta", name: "Beta Corp" },
      });
      await reqJson(app, "POST", "/v1/admin/orgs/beta/graphs", {
        token: ADMIN_TOKEN,
        body: { slug: "core", name: "Core Graph" },
      });
      const pinnedRes = await reqJson<{ key: string; record: { spaceId: string } }>(
        app,
        "POST",
        "/v1/admin/orgs/beta/graphs/core/keys",
        { token: ADMIN_TOKEN, body: { name: "core-bot" } },
      );
      assert.equal(pinnedRes.status, 201);

      // Pinned trove_* space key -> isAdmin: false, canManageOrgs: false, spaceSlug + pinnedSpaceId set
      const pinnedMe = await reqJson<{
        mode: string;
        isAdmin: boolean;
        canManageOrgs: boolean;
        spaceSlug: string | null;
        pinnedSpaceId: string | null;
      }>(app, "GET", "/v1/me", { token: pinnedRes.json.key });
      assert.equal(pinnedMe.status, 200);
      assert.equal(pinnedMe.json.mode, "api_key");
      assert.equal(pinnedMe.json.isAdmin, false);
      assert.equal(pinnedMe.json.canManageOrgs, false);
      assert.equal(pinnedMe.json.spaceSlug, "beta/core");
      assert.equal(pinnedMe.json.pinnedSpaceId, pinnedRes.json.record.spaceId);

      // Stale/deleted X-Trove-Space header MUST be ignored on /v1/me and /v1/admin/orgs*
      const staleHeaders = { "x-trove-space": "ghost/deleted", "x-trove-org": "ghost" };
      const meWithStale = await reqJson<{ isAdmin: boolean; canManageOrgs: boolean }>(
        app,
        "GET",
        "/v1/me",
        { token: ADMIN_TOKEN, headers: staleHeaders },
      );
      assert.equal(meWithStale.status, 200);
      assert.equal(meWithStale.json.isAdmin, true);
      assert.equal(meWithStale.json.canManageOrgs, true);

      const listOrgsWithStale = await reqJson<{ orgs: Array<{ slug: string }> }>(
        app,
        "GET",
        "/v1/admin/orgs",
        { token: ADMIN_TOKEN, headers: staleHeaders },
      );
      assert.equal(listOrgsWithStale.status, 200);
      assert.ok(listOrgsWithStale.json.orgs.some((o) => o.slug === "beta"));

      const createGraphWithStale = await reqJson<{ graph: { slug: string } }>(
        app,
        "POST",
        "/v1/admin/orgs/beta/graphs",
        {
          token: ADMIN_TOKEN,
          headers: staleHeaders,
          body: { slug: "aux", name: "Auxiliary" },
        },
      );
      assert.equal(createGraphWithStale.status, 201);
      assert.equal(createGraphWithStale.json.graph.slug, "aux");

      // Pinned key calling /v1/me with a stale X-Trove-Space also still succeeds and reports its pinned space
      const pinnedMeStale = await reqJson<{ spaceSlug: string; pinnedSpaceId: string }>(
        app,
        "GET",
        "/v1/me",
        { token: pinnedRes.json.key, headers: staleHeaders },
      );
      assert.equal(pinnedMeStale.status, 200);
      assert.equal(pinnedMeStale.json.spaceSlug, "beta/core");
      assert.equal(pinnedMeStale.json.pinnedSpaceId, pinnedRes.json.record.spaceId);
    });

    // Disabled auth mode: stale X-Trove-Space must NOT fail or drop superuser/isAdmin on /v1/me or /v1/admin/orgs*
    await withEnv(DISABLED_ENV, async () => {
      const disabledMe = await reqJson<{ mode: string; isAdmin: boolean; canManageOrgs: boolean }>(
        app,
        "GET",
        "/v1/me",
        { headers: { "x-trove-space": "ghost/deleted" } },
      );
      assert.equal(disabledMe.status, 200);
      assert.equal(disabledMe.json.mode, "disabled");
      assert.equal(disabledMe.json.isAdmin, true);
      assert.equal(disabledMe.json.canManageOrgs, true);

      const disabledOrgs = await reqJson<{ orgs: Array<{ slug: string }> }>(
        app,
        "GET",
        "/v1/admin/orgs",
        { headers: { "x-trove-space": "ghost/deleted" } },
      );
      assert.equal(disabledOrgs.status, 200);
      assert.ok(disabledOrgs.json.orgs.some((o) => o.slug === "beta"));
    });

    // Explicit orgStore: null -> canManageOrgs is false even for admin
    const appNoOrgs = createApp({ store, driver, orgStore: null });
    await withEnv(TOKEN_ENV, async () => {
      const meNoOrgs = await reqJson<{ isAdmin: boolean; canManageOrgs: boolean }>(
        appNoOrgs,
        "GET",
        "/v1/me",
        { token: ADMIN_TOKEN },
      );
      assert.equal(meNoOrgs.status, 200);
      assert.equal(meNoOrgs.json.isAdmin, true);
      assert.equal(meNoOrgs.json.canManageOrgs, false);
    });
  });

  it("targets isolated graphs via /v1/events/stream?space= and fails closed on unknown, suspended, and unauthorized spaces", async () => {
    await withEnv(TOKEN_ENV, async () => {
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: "sse", name: "SSE Org" },
      });
      await reqJson(app, "POST", "/v1/admin/orgs/sse/graphs", {
        token: ADMIN_TOKEN,
        body: { slug: "alpha", name: "Alpha" },
      });
      await reqJson(app, "POST", "/v1/admin/orgs/sse/graphs", {
        token: ADMIN_TOKEN,
        body: { slug: "gamma", name: "Gamma" },
      });
      const alphaKeyRes = await reqJson<{ key: string }>(
        app,
        "POST",
        "/v1/admin/orgs/sse/graphs/alpha/keys",
        { token: ADMIN_TOKEN, body: { name: "alpha-sse" } },
      );
      const alphaKey = alphaKeyRes.json.key;

      // Unknown space -> 404 space_not_found
      const missingRes = await reqJson<{ error: string }>(
        app,
        "GET",
        "/v1/events/stream?space=sse/nonexistent",
        { token: ADMIN_TOKEN },
      );
      assert.equal(missingRes.status, 404);
      assert.equal(missingRes.json.error, "space_not_found");

      // Non-admin read token cannot target arbitrary space -> 403 space_forbidden
      const forbiddenRes = await reqJson<{ error: string }>(
        app,
        "GET",
        "/v1/events/stream?space=sse/alpha",
        { token: READ_TOKEN },
      );
      assert.equal(forbiddenRes.status, 403);
      assert.equal(forbiddenRes.json.error, "space_forbidden");

      // Pinned key for alpha cannot subscribe to gamma -> 403 space_forbidden
      const pinnedHopRes = await reqJson<{ error: string }>(
        app,
        "GET",
        "/v1/events/stream?space=sse/gamma",
        { token: alphaKey },
      );
      assert.equal(pinnedHopRes.status, 403);
      assert.equal(pinnedHopRes.json.error, "space_forbidden");

      // Conflicting header and query param -> 400 invalid_header_combination
      const conflictRes = await reqJson<{ error: string }>(
        app,
        "GET",
        "/v1/events/stream?space=sse/alpha",
        { token: ADMIN_TOKEN, headers: { "x-trove-space": "sse/gamma" } },
      );
      assert.equal(conflictRes.status, 400);
      assert.equal(conflictRes.json.error, "invalid_header_combination");

      // ?org= without ?space= or X-Trove-Space -> 400 invalid_header_combination
      const orphanOrgRes = await reqJson<{ error: string }>(
        app,
        "GET",
        "/v1/events/stream?org=sse",
        { token: ADMIN_TOKEN },
      );
      assert.equal(orphanOrgRes.status, 400);
      assert.equal(orphanOrgRes.json.error, "invalid_header_combination");

      // Conflicting X-Trove-Org header and ?org= query param -> 400 invalid_header_combination
      const conflictOrgRes = await reqJson<{ error: string }>(
        app,
        "GET",
        "/v1/events/stream?org=sse&space=alpha",
        { token: ADMIN_TOKEN, headers: { "x-trove-org": "other" } },
      );
      assert.equal(conflictOrgRes.status, 400);
      assert.equal(conflictOrgRes.json.error, "invalid_header_combination");

      // Suspended graph -> 403 space_suspended
      await reqJson(app, "PATCH", "/v1/admin/orgs/sse/graphs/gamma", {
        token: ADMIN_TOKEN,
        body: { status: "suspended" },
      });
      const suspendedRes = await reqJson<{ error: string }>(
        app,
        "GET",
        "/v1/events/stream?space=sse/gamma",
        { token: ADMIN_TOKEN },
      );
      assert.equal(suspendedRes.status, 403);
      assert.equal(suspendedRes.json.error, "space_suspended");

      // Reactivate gamma for live event isolation check
      await reqJson(app, "PATCH", "/v1/admin/orgs/sse/graphs/gamma", {
        token: ADMIN_TOKEN,
        body: { status: "active" },
      });

      // Subscribe to sse/alpha via ?space=sse/alpha; capture in gamma (noise) and alpha (signal)
      const alphaController = new AbortController();
      try {
        const streamRes = await app.request("/v1/events/stream?space=sse/alpha", {
          method: "GET",
          headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
          signal: alphaController.signal,
        });
        assert.equal(streamRes.status, 200);
        assert.ok((streamRes.headers.get("content-type") ?? "").includes("text/event-stream"));
        assert.ok(streamRes.body, "expected SSE readable body");

        const gammaTitle = `GammaHiddenEvent-${stamp}`;
        const alphaTitle = `AlphaVisibleEvent-${stamp}`;

        const reading = readSseDataFramesUntil(
          streamRes.body,
          (frames) => frames.some((frame) => frame.title === alphaTitle),
        );

        await reqJson(app, "POST", "/v1/capture", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": "sse/gamma" },
          body: { title: gammaTitle, type: "claim", summary: "Noise in gamma." },
        });
        await reqJson(app, "POST", "/v1/capture", {
          token: ADMIN_TOKEN,
          headers: { "x-trove-space": "sse/alpha" },
          body: { title: alphaTitle, type: "claim", summary: "Signal in alpha." },
        });

        const frames = await reading;
        assert.ok(frames.some((frame) => frame.title === alphaTitle), "expected alpha event on sse/alpha stream");
        assert.ok(!frames.some((frame) => frame.title === gammaTitle), "gamma event must not leak into sse/alpha stream");
      } finally {
        alphaController.abort();
      }

      // Also verify ?org=sse&space=alpha works
      const orgQueryController = new AbortController();
      try {
        const orgStreamRes = await app.request("/v1/events/stream?org=sse&space=alpha", {
          method: "GET",
          headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
          signal: orgQueryController.signal,
        });
        assert.equal(orgStreamRes.status, 200);
        await orgStreamRes.body?.cancel();
      } finally {
        orgQueryController.abort();
      }
    });
  });
});

// ---- Suite 2: TroveHttpClient + scripts/trove.ts CLI end-to-end -------------

describe("TroveHttpClient and CLI v2 end-to-end against live ephemeral HTTP server", () => {
  const { store, driver, stamp } = suiteStore("cli-e2e-v2");
  const app = createApp({ store, driver, blobConfig: null });

  let baseUrl = "";
  let closeServer: (() => Promise<void>) | null = null;
  let tempDir = "";

  after(async () => {
    if (closeServer) await closeServer();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    await closeStore(store);
  });

  it("exercises TroveHttpClient orgs, graphs, pinned keys, space targeting, and multipart uploadFile", async () => {
    const started = await startEphemeralServer(app);
    baseUrl = started.baseUrl;
    closeServer = started.close;

    await withEnv(TOKEN_ENV, async () => {
      // Configure client with a stale space header up front to prove me() and admin orgs omit it
      const adminClient = new TroveHttpClient({
        baseUrl,
        token: ADMIN_TOKEN,
        space: "ghost/stale-space",
      });

      const me = await adminClient.me();
      assert.equal(me.isAdmin, true);
      assert.equal(me.canManageOrgs, true);

      // Orgs CRUD
      const createdOrg = await adminClient.createOrg({ slug: "sdkorg", name: "SDK Org", metadata: { plan: "team" } });
      assert.equal(createdOrg.org.slug, "sdkorg");

      const upsertedOrg = await adminClient.upsertOrg("sdkorg2", { name: "SDK Org 2" });
      assert.equal(upsertedOrg.created, true);
      const upsertedOrgAgain = await adminClient.upsertOrg("sdkorg2", { name: "SDK Org Two" });
      assert.equal(upsertedOrgAgain.created, false);
      assert.equal(upsertedOrgAgain.org.name, "SDK Org Two");

      const orgList = await adminClient.listOrgs();
      assert.ok(orgList.orgs.some((o) => o.slug === "sdkorg"));
      assert.ok(orgList.orgs.some((o) => o.slug === "sdkorg2"));

      const updatedOrg = await adminClient.updateOrg("sdkorg", { name: "SDK Organization" });
      assert.equal(updatedOrg.org.name, "SDK Organization");

      // Graphs CRUD
      const engGraph = await adminClient.createGraph("sdkorg", { slug: "eng", name: "Engineering" });
      assert.equal(engGraph.graph.slug, "eng");
      const opsGraph = await adminClient.upsertGraph("sdkorg", "ops", { name: "Operations" });
      assert.equal(opsGraph.created, true);

      const orgDetail = await adminClient.getOrg("sdkorg");
      assert.equal(orgDetail.graphs.length, 2);

      const listedGraphs = await adminClient.listGraphs("sdkorg");
      assert.equal(listedGraphs.graphs.length, 2);

      const gotEng = await adminClient.getGraph("sdkorg", "eng");
      assert.equal(gotEng.graph.name, "Engineering");

      const updatedOps = await adminClient.updateGraph("sdkorg", "ops", { name: "Site Operations" });
      assert.equal(updatedOps.graph.name, "Site Operations");

      // Space-pinned keys
      const minted = await adminClient.createSpaceKey("sdkorg", "eng", {
        name: "sdk-eng-key",
        scopes: ["graph:read", "graph:write"],
      });
      assert.ok(minted.key.startsWith("trove_"));

      const keyList = await adminClient.listSpaceKeys("sdkorg", "eng");
      assert.equal(keyList.keys.length, 1);

      // Space-targeted data operations & uploadFile via X-Trove-Space
      const engClient = new TroveHttpClient({
        baseUrl,
        token: ADMIN_TOKEN,
        space: "sdkorg/eng",
      });
      const opsClient = new TroveHttpClient({
        baseUrl,
        token: ADMIN_TOKEN,
        org: "sdkorg",
        space: "ops",
      });

      const engMarker = `HttpClientEngSignal${stamp}`;
      const opsMarker = `HttpClientOpsSignal${stamp}`;

      await engClient.capture({
        title: "Eng Note",
        type: "claim",
        summary: `Only in eng: ${engMarker}`,
        evidence: [],
        links: [],
      });
      await opsClient.capture({
        title: "Ops Note",
        type: "claim",
        summary: `Only in ops: ${opsMarker}`,
        evidence: [],
        links: [],
      });

      const uploadMarker = `MultipartUploadToken${stamp}`;
      const uploaded = await engClient.uploadFile({
        filename: "handbook.md",
        bytes: new TextEncoder().encode(`# Handbook\n\nSecret engineering phrase: ${uploadMarker}\n`),
        mimeType: "text/markdown",
        title: "Eng Handbook",
        caption: "Engineering onboarding guide",
        metadata: { team: "eng" },
      });
      assert.equal(uploaded.extraction, "document");
      assert.ok(uploaded.textUnits.length >= 1);

      // Pinned key sees eng capture + uploaded document, and ZERO ops data
      const pinnedClient = new TroveHttpClient({ baseUrl, token: minted.key });
      const pinnedMe = await pinnedClient.me();
      assert.equal(pinnedMe.spaceSlug, "sdkorg/eng");
      assert.equal(pinnedMe.isAdmin, false);

      const engSearch = await pinnedClient.search({
        query: uploadMarker,
        includeTextUnits: true,
        mode: "lexical",
        limit: 10,
      });
      assert.ok(
        engSearch.textUnits.some((unit) => unit.text.includes(uploadMarker)),
        "expected uploaded markdown content in sdkorg/eng search",
      );

      const crossSearch = await pinnedClient.search({
        query: opsMarker,
        includeTextUnits: true,
        mode: "lexical",
        limit: 10,
      });
      assert.equal(crossSearch.nodes.length, 0);
      assert.equal(crossSearch.textUnits.length, 0);

      // Wipe eng, revoke key, delete graph & org
      const wiped = await adminClient.wipeGraph("sdkorg", "eng");
      assert.equal(wiped.wiped, true);
      const afterWipe = await engClient.search({
        query: engMarker,
        includeTextUnits: false,
        mode: "lexical",
        limit: 10,
      });
      assert.equal(afterWipe.nodes.length, 0);

      const revoked = await adminClient.revokeSpaceKey("sdkorg", "eng", minted.record.id);
      assert.equal(revoked.revoked, true);

      const delOps = await adminClient.deleteGraph("sdkorg", "ops");
      assert.equal(delOps.deleted, true);

      const delOrg2 = await adminClient.deleteOrg("sdkorg2");
      assert.equal(delOrg2.deleted, true);
      const delOrg = await adminClient.deleteOrg("sdkorg");
      assert.equal(delOrg.deleted, true);
    });
  });

  it("executes scripts/trove.ts CLI commands (orgs, graphs, keys, upload, --space) end-to-end", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "trove-cli-v2-"));
    const docPath = join(tempDir, "runbook.txt");
    const cliDocMarker = `CliRunbookCobalt${stamp}`;
    await writeFile(docPath, `Incident runbook verification phrase: ${cliDocMarker}\n`, "utf8");

    await withEnv(TOKEN_ENV, async () => {
      // orgs create / list / get / suspend / activate
      const orgCreate = await runCliJson<{ org: { slug: string; name: string; status: string } }>(
        ["orgs", "create", "cliacme", "CLI Acme Corp"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(orgCreate.org.slug, "cliacme");
      assert.equal(orgCreate.org.name, "CLI Acme Corp");

      const orgList = await runCliJson<{ orgs: Array<{ slug: string }> }>(
        ["orgs", "list"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.ok(orgList.orgs.some((o) => o.slug === "cliacme"));

      const orgSuspended = await runCliJson<{ org: { status: string } }>(
        ["orgs", "suspend", "cliacme"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(orgSuspended.org.status, "suspended");

      const orgActivated = await runCliJson<{ org: { status: string } }>(
        ["orgs", "activate", "cliacme"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(orgActivated.org.status, "active");

      // graphs create / list / get / suspend / activate
      const g1 = await runCliJson<{ graph: { slug: string; name: string } }>(
        ["graphs", "create", "cliacme", "eng", "Engineering"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(g1.graph.slug, "eng");

      const g2 = await runCliJson<{ graph: { slug: string } }>(
        ["graphs", "create", "cliacme", "sales", "Sales"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(g2.graph.slug, "sales");

      const gList = await runCliJson<{ graphs: Array<{ slug: string }> }>(
        ["graphs", "list", "cliacme"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(gList.graphs.length, 2);

      const gGet = await runCliJson<{ graph: { slug: string; name: string } }>(
        ["graphs", "get", "cliacme", "eng"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(gGet.graph.name, "Engineering");

      const gSusp = await runCliJson<{ graph: { status: string } }>(
        ["graphs", "suspend", "cliacme", "sales"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(gSusp.graph.status, "suspended");

      const gAct = await runCliJson<{ graph: { status: string } }>(
        ["graphs", "activate", "cliacme", "sales"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(gAct.graph.status, "active");

      const orgDetail = await runCliJson<{ org: { slug: string }; graphs: Array<{ slug: string }> }>(
        ["orgs", "get", "cliacme"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(orgDetail.graphs.length, 2);

      // keys create (--scopes shorthand) / list / revoke
      const createdKey = await runCliJson<{ key: string; record: { id: string; scopes: string[] } }>(
        ["keys", "create", "cliacme", "eng", "ci-bot", "--scopes", "read,write,export"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.ok(createdKey.key.startsWith("trove_"));
      assert.deepEqual(createdKey.record.scopes, ["graph:read", "graph:write", "graph:export"]);

      const keyList = await runCliJson<{ keys: Array<{ id: string }> }>(
        ["keys", "list", "cliacme", "eng"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(keyList.keys.length, 1);

      // Global --space BEFORE command + --space AFTER command + TROVE_SPACE env fallback
      const cliEngMarker = `CliCaptureBefore${stamp}`;
      const cliSalesMarker = `CliCaptureAfter${stamp}`;

      const capBefore = await runCliJson<{ node: { id: string; slug: string } }>(
        ["--space", "cliacme/eng", "capture", "--title", "CLI Eng", "--summary", `Signal ${cliEngMarker}`],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.ok(capBefore.node.id);

      const capAfter = await runCliJson<{ node: { id: string } }>(
        ["capture", "--title", "CLI Sales", "--summary", `Signal ${cliSalesMarker}`, "--org", "cliacme", "--space", "sales"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.ok(capAfter.node.id);

      // upload into cliacme/eng via TROVE_SPACE env var
      const uploaded = await runCliJson<{ extraction: string; textUnits: Array<{ text: string }> }>(
        ["upload", docPath, "--title", "CLI Runbook", "--caption", "Ops runbook", "--metadata", '{"env":"prod"}'],
        { baseUrl, token: ADMIN_TOKEN, space: "cliacme/eng" },
      );
      assert.equal(uploaded.extraction, "document");
      assert.ok(uploaded.textUnits.some((u) => u.text.includes(cliDocMarker)));

      // Query using pinned key (no --space needed) sees eng note & uploaded file, not sales
      const engQuery = await runCliJson<{ textUnits: Array<{ text: string }> }>(
        ["query", cliDocMarker, "--mode", "lexical"],
        { baseUrl, token: createdKey.key },
      );
      assert.ok(engQuery.textUnits.some((u) => u.text.includes(cliDocMarker)));

      const salesCrossQuery = await runCliJson<{ nodes: unknown[]; textUnits: unknown[] }>(
        ["query", cliDocMarker, "--mode", "lexical", "--space", "cliacme/sales"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(salesCrossQuery.nodes.length, 0);
      assert.equal(salesCrossQuery.textUnits.length, 0);

      // Wipe eng, revoke key, delete graph, delete org
      const wiped = await runCliJson<{ wiped: boolean }>(
        ["graphs", "wipe", "cliacme", "eng"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(wiped.wiped, true);

      const revoked = await runCliJson<{ revoked: boolean }>(
        ["keys", "revoke", "cliacme", "eng", createdKey.record.id],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(revoked.revoked, true);

      const delSales = await runCliJson<{ deleted: boolean }>(
        ["graphs", "delete", "cliacme", "sales"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(delSales.deleted, true);

      const delOrg = await runCliJson<{ deleted: boolean; purgedSpaces: number }>(
        ["orgs", "delete", "cliacme"],
        { baseUrl, token: ADMIN_TOKEN },
      );
      assert.equal(delOrg.deleted, true);
      assert.equal(delOrg.purgedSpaces, 1);
    });
  });
});
