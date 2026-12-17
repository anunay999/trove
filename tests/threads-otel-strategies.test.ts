import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { GraphJob, GraphOperationContext } from "../src/graphCore.js";
import { JOB_MAX_ATTEMPTS } from "../src/jobs.js";
import { parseOtlpTraceRequest, unixNanoToIso } from "../src/otelIngest.js";
import { PgGraphStore } from "../src/pgStore.js";
import { createApp } from "../src/server.js";
import { resolveSkillPromptTemplate } from "../src/skills.js";
import {
  resolveStrategyPrompt,
  resolveTargetNamespace,
  runCrossSummaryConsolidation,
  runThreadExtraction,
  type StrategyLlmCompleter,
  type StrategyLlmRequest,
} from "../src/strategies.js";
import { InMemoryThreadStore, PgThreadStore, type ThreadStore } from "../src/threadStore.js";
import type { MemoryStrategyConfig } from "../src/workspacePolicy.js";
import {
  closeStore,
  hasPostgres,
  isolateDatabase,
  pgQuery,
  storeWithJobRunner,
  suiteStore,
  withEnv,
} from "./helpers.js";

await isolateDatabase("threads-otel-strategies");

const ADMIN_TOKEN = "tos_admin_secret_001";
const WRITER_TOKEN = "tos_writer_secret_002";
const AUTH_ENV: Record<string, string | undefined> = {
  TROVE_SERVICE_TOKENS: `${ADMIN_TOKEN}|tos-admin|graph:admin,graph:read,graph:write;${WRITER_TOKEN}|tos-writer|graph:read,graph:write`,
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

/** Push a job's timestamps past retry backoff so all JOB_MAX_ATTEMPTS failures run immediately. */
async function ageJob(store: unknown, jobId: string): Promise<void> {
  if (hasPostgres()) {
    await pgQuery(
      "update graph_job set updated_at = now() - interval '2 days', finished_at = case when finished_at is not null then now() - interval '2 days' else null end where id = $1",
      [jobId],
    );
    return;
  }
  const jobs = (store as { graphJobs: Map<string, GraphJob> }).graphJobs;
  const job = jobs.get(jobId);
  const old = new Date(Date.now() - 172_800_000).toISOString();
  if (job) jobs.set(jobId, { ...job, updatedAt: old, finishedAt: job.finishedAt ? old : null });
}

function createSharedThreadStore(store: unknown): ThreadStore {
  if (store instanceof PgGraphStore) {
    return new PgThreadStore(store.getPool());
  }
  return new InMemoryThreadStore();
}

describe("thread event API, auto-extract trigger, recall working-memory tail, and flush", () => {
  const { store, driver, stamp } = suiteStore("threads-http");
  const app = createApp({ store, driver, strategyLlm: null });
  const orgSlug = `torg${stamp % 100000}`;

  after(async () => {
    await closeStore(store);
  });

  it("appends & lists thread events (afterSeq, unextractedOnly, limit, tail), auto-enqueues extract_thread on minEvents, and surfaces/clears recall recentEvents", async () => {
    await withEnv(AUTH_ENV, async () => {
      // Provision a dedicated graph space so policy, threads, and jobs are cleanly isolated.
      const orgRes = await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: orgSlug, name: "Threads Test Org" },
      });
      assert.equal(orgRes.status, 201);
      const graphRes = await reqJson(app, "POST", `/v1/admin/orgs/${orgSlug}/graphs`, {
        token: ADMIN_TOKEN,
        body: { slug: "chat", name: "Chat Space" },
      });
      assert.equal(graphRes.status, 201);
      const spaceHeader = { "x-trove-space": `${orgSlug}/chat` };

      // Configure workspace policy with minEvents: 2 auto-extract strategy.
      const policyRes = await reqJson(app, "PUT", "/v1/policy", {
        token: ADMIN_TOKEN,
        headers: spaceHeader,
        body: {
          strategies: [
            {
              name: "fast-summary",
              kind: "summary",
              enabled: true,
              trigger: { minEvents: 2, idleSeconds: 300, onSessionEnd: true },
            },
            {
              name: "fast-facts",
              kind: "semantic_facts",
              enabled: true,
              trigger: { minEvents: 2, idleSeconds: 300, onSessionEnd: true },
            },
          ],
        },
      });
      assert.equal(policyRes.status, 200);

      const sessionId = `sess-${stamp}`;
      const uniqueLiveToken = `CobaltWorkingMem_${stamp}`;

      // Append 1st event -> below minEvents: 2, so NO extract_thread job queued yet.
      const firstAppend = await reqJson<{
        sessionId: string;
        appended: Array<{ seq: number; role: string; content: string; occurredAt: string }>;
        latestSeq: number;
        queuedJobId?: string;
      }>(app, "POST", `/v1/threads/${sessionId}/events`, {
        token: ADMIN_TOKEN,
        headers: spaceHeader,
        body: {
          role: "user",
          content: `We decided ${uniqueLiveToken} uses PostgreSQL 18 on port 5432.`,
          occurredAt: "2026-06-01T10:00:00.000Z",
        },
      });
      assert.equal(firstAppend.status, 201);
      assert.equal(firstAppend.json.sessionId, sessionId);
      assert.equal(firstAppend.json.appended.length, 1);
      assert.equal(firstAppend.json.queuedJobId, undefined, "1 event must not satisfy minEvents: 2");
      const seq1 = firstAppend.json.appended[0]!.seq;

      // Append batch of 2 more events -> crosses minEvents: 2 and enqueues extract_thread job!
      const batchAppend = await reqJson<{
        sessionId: string;
        appended: Array<{ seq: number; role: string; content: string; occurredAt: string }>;
        latestSeq: number;
        queuedJobId?: string;
      }>(app, "POST", `/v1/threads/${sessionId}/events`, {
        token: ADMIN_TOKEN,
        headers: spaceHeader,
        body: {
          events: [
            {
              role: "assistant",
              content: `Acknowledged: ${uniqueLiveToken} runs on PostgreSQL 18 port 5432 with pgvector enabled.`,
              occurredAt: "2026-06-01T10:01:00.000Z",
            },
            {
              role: "tool",
              toolName: "deploy_check",
              content: `Verified ${uniqueLiveToken} cluster healthy at latency 12ms.`,
              occurredAt: "2026-06-01T10:02:00.000Z",
            },
          ],
        },
      });
      assert.equal(batchAppend.status, 201);
      assert.equal(batchAppend.json.appended.length, 2);
      assert.ok(batchAppend.json.queuedJobId, "appending >= 2 events must enqueue an extract_thread job");

      const pendingExtract = await store.jobs({ kind: "extract_thread", status: "pending", limit: 20 });
      assert.ok(
        pendingExtract.some((job) => job.id === batchAppend.json.queuedJobId),
        "enqueued extract_thread job must be present in pending job queue",
      );

      // GET /v1/threads/:sessionId/events with afterSeq, limit, tail, unextractedOnly
      const allListed = await reqJson<{ events: Array<{ seq: number; role: string }> }>(
        app,
        "GET",
        `/v1/threads/${sessionId}/events`,
        { token: ADMIN_TOKEN, headers: spaceHeader },
      );
      assert.equal(allListed.status, 200);
      assert.equal(allListed.json.events.length, 3);

      const afterFirst = await reqJson<{ events: Array<{ seq: number }> }>(
        app,
        "GET",
        `/v1/threads/${sessionId}/events?afterSeq=${seq1}`,
        { token: ADMIN_TOKEN, headers: spaceHeader },
      );
      assert.equal(afterFirst.status, 200);
      assert.equal(afterFirst.json.events.length, 2);
      assert.ok(afterFirst.json.events.every((e) => e.seq > seq1));

      const limitedHead = await reqJson<{ events: Array<{ seq: number }> }>(
        app,
        "GET",
        `/v1/threads/${sessionId}/events?limit=2`,
        { token: ADMIN_TOKEN, headers: spaceHeader },
      );
      assert.equal(limitedHead.status, 200);
      assert.equal(limitedHead.json.events.length, 2);
      assert.equal(limitedHead.json.events[0]!.seq, seq1);

      const tailOnly = await reqJson<{ events: Array<{ seq: number; role: string }> }>(
        app,
        "GET",
        `/v1/threads/${sessionId}/events?limit=1&tail=true&unextractedOnly=true`,
        { token: ADMIN_TOKEN, headers: spaceHeader },
      );
      assert.equal(tailOnly.status, 200);
      assert.equal(tailOnly.json.events.length, 1);
      assert.equal(tailOnly.json.events[0]!.role, "tool");
      assert.equal(tailOnly.json.events[0]!.seq, batchAppend.json.latestSeq);

      // Seed one graph atom in the space so recall has non-empty graph context alongside recentEvents.
      await reqJson(app, "POST", "/v1/capture", {
        token: ADMIN_TOKEN,
        headers: spaceHeader,
        body: {
          title: `${uniqueLiveToken} architecture overview`,
          type: "claim",
          summary: `${uniqueLiveToken} is the payments deployment stack.`,
        },
      });

      // POST /v1/recall with sessionId BEFORE flush -> returns recentEvents & "## Recent Session Events"
      const recallBeforeFlush = await reqJson<{
        context: string;
        recentEvents?: Array<{ seq: number; content: string }>;
      }>(app, "POST", "/v1/recall", {
        token: ADMIN_TOKEN,
        headers: spaceHeader,
        body: {
          query: uniqueLiveToken,
          sessionId,
          tokenBudget: 4000,
        },
      });
      assert.equal(recallBeforeFlush.status, 200);
      assert.ok(
        Array.isArray(recallBeforeFlush.json.recentEvents) && recallBeforeFlush.json.recentEvents.length === 3,
        `expected 3 unextracted recentEvents before flush, got ${JSON.stringify(recallBeforeFlush.json.recentEvents)}`,
      );
      assert.ok(
        recallBeforeFlush.json.context.includes("## Recent Session Events"),
        `recall context must render "## Recent Session Events" before flush, got:\n${recallBeforeFlush.json.context}`,
      );

      // POST /v1/threads/:sessionId/flush (synchronous extraction)
      const flushRes = await reqJson<{
        sessionId: string;
        extraction: {
          transcriptSourceId: string | null;
          eventsProcessed: number;
          markedExtracted: number;
          strategies: Array<{ strategyName: string; nodesCreated: unknown[] }>;
        };
      }>(app, "POST", `/v1/threads/${sessionId}/flush`, {
        token: ADMIN_TOKEN,
        headers: spaceHeader,
        body: { async: false, sessionEnded: true, force: true },
      });
      assert.equal(flushRes.status, 200);
      assert.equal(flushRes.json.sessionId, sessionId);
      assert.ok(flushRes.json.extraction.transcriptSourceId, "flush must ingest a Layer 1 transcript source");
      assert.equal(flushRes.json.extraction.eventsProcessed, 3);
      assert.equal(flushRes.json.extraction.markedExtracted, 3);
      assert.ok(
        flushRes.json.extraction.strategies.some((s) => s.nodesCreated.length > 0),
        "flush must create extracted memory nodes",
      );

      // After flush: unextractedOnly is empty and recall(sessionId) no longer includes extracted events as tail.
      const unextractedAfter = await reqJson<{ events: unknown[] }>(
        app,
        "GET",
        `/v1/threads/${sessionId}/events?unextractedOnly=true`,
        { token: ADMIN_TOKEN, headers: spaceHeader },
      );
      assert.equal(unextractedAfter.status, 200);
      assert.equal(unextractedAfter.json.events.length, 0);

      const recallAfterFlush = await reqJson<{
        context: string;
        recentEvents?: unknown[];
      }>(app, "POST", "/v1/recall", {
        token: ADMIN_TOKEN,
        headers: spaceHeader,
        body: {
          query: uniqueLiveToken,
          sessionId,
          tokenBudget: 4000,
        },
      });
      assert.equal(recallAfterFlush.status, 200);
      assert.equal(recallAfterFlush.json.recentEvents, undefined, "extracted events must no longer appear in recentEvents");
      assert.equal(
        recallAfterFlush.json.context.includes("## Recent Session Events"),
        false,
        "recall context must not render Recent Session Events once all events are extracted",
      );
    });
  });
});

describe("OpenTelemetry GenAI OTLP/HTTP trace receiver (/v1/otel/traces & parser)", () => {
  const { store, driver, stamp } = suiteStore("otel-http");
  const app = createApp({ store, driver, strategyLlm: null });
  const orgSlug = `otel${stamp % 100000}`;

  after(async () => {
    await closeStore(store);
  });

  it("parses OTLP/HTTP JSON traces with nanosecond timestamps, tool spans, and trove.namespace, and fails closed on cross-space pinned keys", async () => {
    // Unit verification of exact BigInt nanosecond conversion.
    // 2026-05-20T12:34:56.789Z == 1779280496789 ms == 1779280496789000000 ns
    const startMs = Date.parse("2026-05-20T12:34:56.789Z");
    const endMs = Date.parse("2026-05-20T12:35:02.123Z");
    const startNano = `${BigInt(startMs) * 1_000_000n}`;
    const endNano = `${BigInt(endMs) * 1_000_000n}`;
    assert.equal(unixNanoToIso(startNano), "2026-05-20T12:34:56.789Z");
    assert.equal(unixNanoToIso(endNano), "2026-05-20T12:35:02.123Z");

    await withEnv(AUTH_ENV, async () => {
      // Create org with two isolated spaces: alpha and beta.
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: orgSlug, name: "OTel Org" },
      });
      await reqJson(app, "POST", `/v1/admin/orgs/${orgSlug}/graphs`, {
        token: ADMIN_TOKEN,
        body: { slug: "alpha", name: "Alpha" },
      });
      await reqJson(app, "POST", `/v1/admin/orgs/${orgSlug}/graphs`, {
        token: ADMIN_TOKEN,
        body: { slug: "beta", name: "Beta" },
      });

      const alphaKeyRes = await reqJson<{ key: string }>(
        app,
        "POST",
        `/v1/admin/orgs/${orgSlug}/graphs/alpha/keys`,
        { token: ADMIN_TOKEN, body: { name: "alpha-otel-key" } },
      );
      assert.equal(alphaKeyRes.status, 201);
      const alphaKey = alphaKeyRes.json.key;

      const convId = `otel-conv-${stamp}`;
      const validOtlpPayload = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "checkout-agent" } },
                { key: "trove.namespace", value: { stringValue: `/${orgSlug}/alpha/` } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: "opentelemetry.instrumentation.openai", version: "1.0.0" },
                spans: [
                  {
                    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
                    spanId: "00f067aa0ba902b7",
                    name: "chat gpt-4o",
                    startTimeUnixNano: startNano,
                    endTimeUnixNano: endNano,
                    attributes: [
                      { key: "gen_ai.conversation.id", value: { stringValue: convId } },
                      { key: "gen_ai.request.model", value: { stringValue: "gpt-4o" } },
                      {
                        key: "gen_ai.input.messages",
                        value: {
                          stringValue: JSON.stringify([
                            { role: "user", content: "Check refund policy for annual enterprise subscriptions." },
                          ]),
                        },
                      },
                      {
                        key: "gen_ai.output.messages",
                        value: {
                          stringValue: JSON.stringify([
                            { role: "assistant", content: "Annual enterprise plans allow prorated refunds within 30 days." },
                          ]),
                        },
                      },
                    ],
                  },
                  {
                    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
                    spanId: "11f067aa0ba902b8",
                    name: "execute_tool lookup_policy",
                    startTimeUnixNano: `${BigInt(endMs + 500) * 1_000_000n}`,
                    endTimeUnixNano: `${BigInt(endMs + 1000) * 1_000_000n}`,
                    attributes: [
                      { key: "gen_ai.conversation.id", value: { stringValue: convId } },
                      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                      { key: "gen_ai.tool.name", value: { stringValue: "lookup_policy" } },
                      { key: "gen_ai.tool.call.arguments", value: { stringValue: '{"plan":"enterprise"}' } },
                      { key: "gen_ai.tool.call.result", value: { stringValue: '{"windowDays":30}' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      // Pure parser sanity check
      const parsed = parseOtlpTraceRequest(validOtlpPayload);
      assert.equal(parsed.skippedSpans, 0);
      assert.equal(parsed.batches.length, 1);
      assert.equal(parsed.batches[0]!.sessionId, convId);
      assert.equal(parsed.batches[0]!.namespace, `/${orgSlug}/alpha/`);
      assert.equal(parsed.batches[0]!.events.length, 3);

      // Ingest via pinned alphaKey into its own namespace -> 200
      const ingestRes = await reqJson<{
        acceptedSpans: number;
        skippedSpans: number;
        appendedEvents: number;
        sessions: Array<{ sessionId: string; appended: number }>;
      }>(app, "POST", "/v1/otel/traces", {
        token: alphaKey,
        body: validOtlpPayload,
      });
      assert.equal(ingestRes.status, 200);
      assert.equal(ingestRes.json.acceptedSpans, 2);
      assert.equal(ingestRes.json.skippedSpans, 0);
      assert.equal(ingestRes.json.appendedEvents, 3);
      assert.equal(ingestRes.json.sessions.length, 1);
      assert.equal(ingestRes.json.sessions[0]!.sessionId, convId);

      // Read back persisted events and verify preserved occurredAt + tool span details
      const listed = await reqJson<{
        events: Array<{ role: string; content: string; toolName: string | null; occurredAt: string }>;
      }>(app, "GET", `/v1/threads/${convId}/events`, { token: alphaKey });
      assert.equal(listed.status, 200);
      assert.equal(listed.json.events.length, 3);
      assert.equal(listed.json.events[0]!.role, "user");
      assert.equal(listed.json.events[0]!.occurredAt, "2026-05-20T12:34:56.789Z");
      assert.equal(listed.json.events[1]!.role, "assistant");
      assert.equal(listed.json.events[1]!.occurredAt, "2026-05-20T12:35:02.123Z");
      assert.equal(listed.json.events[2]!.role, "tool");
      assert.equal(listed.json.events[2]!.toolName, "lookup_policy");
      assert.ok(listed.json.events[2]!.content.includes("lookup_policy"));
      assert.equal(listed.json.events[2]!.occurredAt, new Date(endMs + 1000).toISOString());

      // Cross-space injection attempt by pinned alphaKey targeting /org/beta/ -> 403 space_forbidden (fail-closed!)
      const crossSpacePayload = {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: "trove.namespace", value: { stringValue: `/${orgSlug}/beta/` } }],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    spanId: "bbbbbbbbbbbbbbbb",
                    startTimeUnixNano: startNano,
                    endTimeUnixNano: endNano,
                    attributes: [
                      { key: "gen_ai.conversation.id", value: { stringValue: `forged-${stamp}` } },
                      {
                        key: "gen_ai.input.messages",
                        value: { stringValue: JSON.stringify([{ role: "user", content: "Cross-tenant spoof" }]) },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      const forbiddenRes = await reqJson<{ error: string }>(app, "POST", "/v1/otel/traces", {
        token: alphaKey,
        body: crossSpacePayload,
      });
      assert.equal(forbiddenRes.status, 403, "pinned key targeting another trove.namespace must fail closed with 403");
      assert.equal(forbiddenRes.json.error, "space_forbidden");

      // Confirm 0 events leaked into beta
      const betaEvents = await reqJson<{ events: unknown[] }>(
        app,
        "GET",
        `/v1/threads/forged-${stamp}/events`,
        { token: ADMIN_TOKEN, headers: { "x-trove-space": `${orgSlug}/beta` } },
      );
      assert.equal(betaEvents.status, 200);
      assert.equal(betaEvents.json.events.length, 0, "forbidden cross-space OTel payload must not write any events");
    });
  });
});

describe("all 5 built-in memory strategies: deterministic offline, mocked strategyLlm, skillPromptRef, idempotency, contradictions, reflections & rollup", () => {
  const { store, driver, stamp } = suiteStore("strategies-engine");
  const threadStore = createSharedThreadStore(store);

  after(async () => {
    await closeStore(store);
  });

  it("runs summary, semantic_facts, preferences, episodes, and reflections cleanly in deterministic offline mode + enforces watermark idempotency", async () => {
    const app = createApp({ store, driver });
    const offlineOrg = `off${stamp % 100000}`;
    let ownerId = "";
    await withEnv(AUTH_ENV, async () => {
      const orgRes = await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: offlineOrg, name: "Offline Strategies Org" },
      });
      assert.equal(orgRes.status, 201);
      const graphRes = await reqJson<{ graph: { id: string } }>(
        app,
        "POST",
        `/v1/admin/orgs/${offlineOrg}/graphs`,
        { token: ADMIN_TOKEN, body: { slug: "offline", name: "Offline Space" } },
      );
      assert.equal(graphRes.status, 201);
      ownerId = graphRes.json.graph.id;
    });
    const offlineCtx: GraphOperationContext = { ownerId };
    const s1 = `offline-s1-${stamp}`;
    const s2 = `offline-s2-${stamp}`;

    await threadStore.appendEvents(ownerId, s1, [
      {
        role: "user",
        content: "I always prefer concise bullet lists with explicit error codes. Please migrate billing service to PostgreSQL 18 on port 5432.",
        occurredAt: "2026-03-01T09:00:00.000Z",
      },
      {
        role: "tool",
        toolName: "run_migration",
        content: "Migration 051 applied cleanly in 420ms.",
        occurredAt: "2026-03-01T09:05:00.000Z",
      },
      {
        role: "assistant",
        content: "Billing service migrated to PostgreSQL 18 on port 5432 with zero downtime.",
        occurredAt: "2026-03-01T09:10:00.000Z",
      },
    ]);

    const offlineStrategies: MemoryStrategyConfig[] = [
      { name: "offline-summary", kind: "summary", enabled: true, trigger: { minEvents: 2, idleSeconds: 0, onSessionEnd: true } },
      { name: "offline-facts", kind: "semantic_facts", enabled: true, trigger: { minEvents: 2, idleSeconds: 0, onSessionEnd: true } },
      { name: "offline-prefs", kind: "preferences", enabled: true, trigger: { minEvents: 2, idleSeconds: 0, onSessionEnd: true } },
      { name: "offline-episodes", kind: "episodes", enabled: true, trigger: { minEvents: 2, idleSeconds: 0, onSessionEnd: true } },
    ];

    const firstRun = await runThreadExtraction({
      store,
      threadStore,
      ownerId,
      sessionId: s1,
      strategies: offlineStrategies,
      llm: null,
      force: true,
    });
    assert.ok(firstRun.transcriptSourceId, "offline extraction must persist transcript source");
    assert.equal(firstRun.eventsProcessed, 3);
    assert.equal(firstRun.markedExtracted, 3);

    for (const kind of ["summary", "semantic_facts", "preferences", "episodes"] as const) {
      const report = firstRun.strategies.find((r) => r.kind === kind);
      assert.ok(report, `expected report for strategy kind ${kind}`);
      assert.equal(report.usedLlm, false);
      assert.ok(report.nodesCreated.length >= 1, `expected offline strategy ${kind} to create >= 1 node`);
    }

    // Watermark idempotency: re-running with no new events is a strict no-op.
    const repeatRun = await runThreadExtraction({
      store,
      threadStore,
      ownerId,
      sessionId: s1,
      strategies: offlineStrategies,
      llm: null,
      force: true,
    });
    assert.equal(repeatRun.eventsProcessed, 0);
    assert.equal(repeatRun.transcriptSourceId, null);
    assert.ok(
      repeatRun.strategies.every((r) => r.skippedReason === "no_new_events" && r.nodesCreated.length === 0),
      "re-running extraction with no new events must be an idempotent no-op",
    );

    // Append a 2nd session so we have 2+ summaries/episodes for offline reflections consolidation.
    await threadStore.appendEvents(ownerId, s2, [
      {
        role: "user",
        content: "Let us tune PostgreSQL 18 autovacuum for the billing service tables.",
        occurredAt: "2026-03-05T14:00:00.000Z",
      },
      {
        role: "assistant",
        content: "Billing service PostgreSQL 18 autovacuum threshold updated to 5%.",
        occurredAt: "2026-03-05T14:15:00.000Z",
      },
    ]);
    await runThreadExtraction({
      store,
      threadStore,
      ownerId,
      sessionId: s2,
      strategies: offlineStrategies.filter((s) => s.kind === "summary" || s.kind === "episodes"),
      llm: null,
      force: true,
    });

    const offlineConsolidation = await runCrossSummaryConsolidation({
      store,
      threadStore,
      ownerId,
      llm: null,
      minSummaries: 2,
      force: true,
      now: new Date("2026-03-10T00:00:00.000Z"),
    });
    assert.equal(offlineConsolidation.usedLlm, false);
    assert.ok(offlineConsolidation.reflections.length >= 1, "offline reflections must synthesize at least one reflection");
    const refl = offlineConsolidation.reflections[0]!;
    assert.ok(refl.derivedFromNodeIds.length >= 2, "reflection must link derived_from to contributing summaries");
    assert.ok(refl.propagatedSourceIds.length >= 1, "reflection must propagate leaf source IDs");
    assert.equal(refl.validFrom, "2026-03-01T09:00:00.000Z");
    assert.equal(refl.validUntil, "2026-03-05T14:15:00.000Z");
    assert.equal(refl.consolidatedAt, "2026-03-10T00:00:00.000Z");

    // Verify derived_from edges exist in the graph.
    const hood = await store.neighborhood({ nodeId: refl.nodeId, depth: 1, predicates: ["derived_from"] }, offlineCtx);
    assert.ok(
      hood.edges.filter((e) => e.fromNodeId === refl.nodeId && e.predicate === "derived_from").length >= 2,
      "reflection node must have derived_from edges to its contributing summaries",
    );
  });

  it("supports mocked strategyLlm, promptOverride & portable SKILL.md skillPromptRef, non-destructive contradictions, reflection evolution via supersedes, and upward targetNamespaceTemplate rollup", async () => {
    // 1. Create a temporary portable agentskills.io SKILL.md for skillPromptRef testing.
    const tmpSkillsDir = await mkdtemp(join(tmpdir(), "trove-skill-prompt-"));
    const skillDir = join(tmpSkillsDir, "billing-fact-extractor");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: billing-fact-extractor",
        "description: Extract billing SLAs and pricing constraints.",
        "license: MIT",
        "---",
        "",
        "CUSTOM_SKILL_TEMPLATE_MARKER: Extract durable billing limits and region facts verbatim.",
      ].join("\n"),
      "utf8",
    );

    try {
      // Verify resolveSkillPromptTemplate and resolveStrategyPrompt precedence directly.
      const resolvedSkillBody = resolveSkillPromptTemplate("billing-fact-extractor", tmpSkillsDir);
      assert.ok(resolvedSkillBody?.includes("CUSTOM_SKILL_TEMPLATE_MARKER"));

      const withSkillOnly: MemoryStrategyConfig = {
        name: "skill-facts",
        kind: "semantic_facts",
        enabled: true,
        trigger: { minEvents: 1, idleSeconds: 0, onSessionEnd: true },
        skillPromptRef: "billing-fact-extractor",
      };
      const withOverride: MemoryStrategyConfig = {
        ...withSkillOnly,
        name: "override-prefs",
        kind: "preferences",
        promptOverride: "CUSTOM_OVERRIDE_MARKER: Extract explicit formatting preferences.",
      };
      assert.ok(resolveStrategyPrompt(withSkillOnly, tmpSkillsDir).includes("CUSTOM_SKILL_TEMPLATE_MARKER"));
      assert.equal(
        resolveStrategyPrompt(withOverride, tmpSkillsDir),
        "CUSTOM_OVERRIDE_MARKER: Extract explicit formatting preferences.",
      );
      assert.equal(
        resolveTargetNamespace("/{tenant}/{product}/", "/acme/payments/user-42/"),
        "/acme/payments/",
      );

      // 2. Provision hierarchical spaces (tenant/product and tenant/product/user) via createApp so PG FKs are valid!
      const app = createApp({ store, driver });
      const orgSlug = `rollup${stamp % 100000}`;
      let productSpaceId = "";
      let userSpaceId = "";

      await withEnv(AUTH_ENV, async () => {
        const orgRes = await reqJson(app, "POST", "/v1/admin/orgs", {
          token: ADMIN_TOKEN,
          body: { slug: orgSlug, name: "Rollup Org" },
        });
        assert.equal(orgRes.status, 201);

        const userNsRes = await reqJson<{ space: { id: string; parentSpaceId: string | null; namespacePath: string } }>(
          app,
          "POST",
          `/v1/admin/orgs/${orgSlug}/namespaces`,
          {
            token: ADMIN_TOKEN,
            body: { path: `/${orgSlug}/payments/user-42/` },
          },
        );
        assert.equal(userNsRes.status, 201);
        userSpaceId = userNsRes.json.space.id;
        assert.ok(userNsRes.json.space.parentSpaceId, "user space must have product parentSpaceId");
        productSpaceId = userNsRes.json.space.parentSpaceId;
      });

      const userNamespacePath = `/${orgSlug}/payments/user-42/`;
      const productNamespacePath = `/${orgSlug}/payments/`;
      const resolveSpaceByPath = async (nsPath: string) => {
        if (nsPath === productNamespacePath) return { spaceId: productSpaceId, namespacePath: productNamespacePath };
        if (nsPath === userNamespacePath) return { spaceId: userSpaceId, namespacePath: userNamespacePath };
        return null;
      };

      // 3. Mocked strategyLlm capturing system prompts and returning structured JSON items.
      const seenRequests: StrategyLlmRequest[] = [];
      let sessionPhase: "initial" | "contradiction" | "episode2" | "episode3" | "reflect1" | "reflect2" = "initial";

      const mockLlm: StrategyLlmCompleter = async (req) => {
        seenRequests.push(req);
        if (req.prompt.includes("Strategy: skill-facts")) {
          if (sessionPhase === "initial") {
            return JSON.stringify({
              items: [
                {
                  title: "Stripe webhook retry limit",
                  summary: "Stripe webhook retry limit is 3 attempts.",
                  content: "Configured Stripe webhook retry limit to 3 attempts.",
                  type: "claim",
                  quote: "Stripe webhook retry limit is 3 attempts",
                  topic: "webhook-retries",
                },
              ],
            });
          }
          return JSON.stringify({
            items: [
              {
                title: "Stripe webhook retry limit",
                summary: "Stripe webhook retry limit is now 7 attempts.",
                content: "Increased Stripe webhook retry limit from 3 to 7 attempts.",
                type: "claim",
                quote: "Stripe webhook retry limit is now 7 attempts",
                topic: "webhook-retries",
              },
            ],
          });
        }
        if (req.prompt.includes("Strategy: override-prefs")) {
          return JSON.stringify({
            items: [
              {
                title: "Prefer idempotency keys on retries",
                summary: "Always attach idempotency keys to billing retries.",
                content: "User prefers explicit idempotency keys on every billing retry.",
                type: "claim",
                quote: "always attach idempotency keys",
                topic: "billing-prefs",
              },
            ],
          });
        }
        if (req.prompt.includes("Strategy: episode-tracker")) {
          return JSON.stringify({
            items: [
              {
                title: `Payments retry episode (${sessionPhase})`,
                summary: `Episode ${sessionPhase}: investigated Stripe webhook retry behavior and timeouts.`,
                content: `Detailed episode ${sessionPhase} covering Stripe webhook reliability.`,
                type: "claim",
                quote: "Stripe webhook",
                topic: "payments-reliability",
              },
            ],
          });
        }
        if (req.prompt.startsWith("Topic:")) {
          if (sessionPhase === "reflect1") {
            return JSON.stringify({
              title: "Payments webhook resilience pattern",
              summary: "Across 2 episodes, Stripe webhook retries require higher attempt limits and idempotency keys.",
              content: "Synthesized reflection v1 across two user episodes.",
            });
          }
          return JSON.stringify({
            title: "Payments webhook resilience pattern",
            summary: "Across 3 episodes, Stripe webhook retries also require dead-letter alerting after 7 attempts.",
            content: "Synthesized reflection v2 evolving v1 with third episode.",
          });
        }
        return JSON.stringify({ items: [] });
      };

      const episodeStrategy: MemoryStrategyConfig = {
        name: "episode-tracker",
        kind: "episodes",
        enabled: true,
        trigger: { minEvents: 1, idleSeconds: 0, onSessionEnd: true },
      };

      // Session A (initial fact + preference + episode 1)
      const sessA = `llm-sess-a-${stamp}`;
      await threadStore.appendEvents(userSpaceId, sessA, [
        {
          role: "user",
          content: "Remember: Stripe webhook retry limit is 3 attempts, and always attach idempotency keys.",
          occurredAt: "2026-04-01T10:00:00.000Z",
        },
        {
          role: "assistant",
          content: "Recorded Stripe webhook retry limit (3 attempts) and idempotency preference.",
          occurredAt: "2026-04-01T10:02:00.000Z",
        },
      ]);

      sessionPhase = "initial";
      const runA = await runThreadExtraction({
        store,
        threadStore,
        ownerId: userSpaceId,
        sessionId: sessA,
        strategies: [withSkillOnly, withOverride, episodeStrategy],
        skillsDir: tmpSkillsDir,
        llm: mockLlm,
        force: true,
      });

      // Verify SKILL.md prompt template and promptOverride reached the LLM!
      assert.ok(
        seenRequests.some((r) => r.system.includes("CUSTOM_SKILL_TEMPLATE_MARKER")),
        "skillPromptRef must inject SKILL.md body into strategy LLM system prompt",
      );
      assert.ok(
        seenRequests.some((r) => r.system.includes("CUSTOM_OVERRIDE_MARKER")),
        "promptOverride must override skillPromptRef/built-in prompt in strategy LLM system prompt",
      );

      const oldFactNode = runA.strategies.find((r) => r.strategyName === "skill-facts")?.nodesCreated[0];
      assert.ok(oldFactNode, "initial LLM extraction must create fact node");

      // Session B (contradicting fact -> non-destructive supersedes edge + episode 2)
      const sessB = `llm-sess-b-${stamp}`;
      await threadStore.appendEvents(userSpaceId, sessB, [
        {
          role: "user",
          content: "Update: Stripe webhook retry limit is now 7 attempts after the gateway incident.",
          occurredAt: "2026-04-05T11:00:00.000Z",
        },
      ]);

      sessionPhase = "contradiction";
      const runB = await runThreadExtraction({
        store,
        threadStore,
        ownerId: userSpaceId,
        sessionId: sessB,
        strategies: [withSkillOnly, episodeStrategy],
        skillsDir: tmpSkillsDir,
        llm: mockLlm,
        force: true,
      });
      const newFactNode = runB.strategies.find((r) => r.strategyName === "skill-facts")?.nodesCreated[0];
      assert.ok(newFactNode, "contradiction extraction must create new fact node");
      assert.equal(
        newFactNode.supersededNodeId,
        oldFactNode.nodeId,
        "contradiction extraction must supersede the prior fact non-destructively",
      );

      const userCtx: GraphOperationContext = { ownerId: userSpaceId };
      // Both old and new nodes still exist (non-destructive), and supersededBy points old -> new!
      assert.ok(await store.read({ nodeId: oldFactNode.nodeId }, userCtx), "old fact must remain readable (non-destructive)");
      assert.ok(await store.read({ nodeId: newFactNode.nodeId }, userCtx), "new fact must be readable");
      const superseded = await store.supersededBy([oldFactNode.nodeId], userCtx);
      assert.equal(superseded.get(oldFactNode.nodeId)?.byNodeId, newFactNode.nodeId);

      // 4. Cross-summary reflections with UPWARD targetNamespaceTemplate rollup (user -> product)!
      const rollupStrategy: MemoryStrategyConfig = {
        name: "product-rollup-reflections",
        kind: "reflections",
        enabled: true,
        trigger: { minEvents: 2, idleSeconds: 0, onSessionEnd: false },
        targetNamespaceTemplate: "/{tenant}/{product}/",
      };

      sessionPhase = "reflect1";
      const reflRun1 = await runCrossSummaryConsolidation({
        store,
        threadStore,
        ownerId: userSpaceId,
        namespacePath: userNamespacePath,
        resolveSpaceByPath,
        strategy: rollupStrategy,
        llm: mockLlm,
        minSummaries: 2,
        now: new Date("2026-04-06T00:00:00.000Z"),
      });
      assert.equal(reflRun1.usedLlm, true);
      assert.equal(reflRun1.targetOwnerId, productSpaceId, "targetNamespaceTemplate must roll up reflection from user -> product space");
      assert.equal(reflRun1.reflections.length, 1);
      const reflV1 = reflRun1.reflections[0]!;
      assert.equal(reflV1.derivedFromNodeIds.length, 2);
      assert.ok(reflV1.propagatedSourceIds.length >= 2, "rollup reflection must propagate leaf sourceIds from both episodes");

      // Verify reflection landed in product space (NOT user space)
      const productCtx: GraphOperationContext = { ownerId: productSpaceId };
      const reflV1Node = await store.read({ nodeId: reflV1.nodeId }, productCtx);
      assert.ok(reflV1Node, "rolled-up reflection must exist in target product space");
      assert.equal(reflV1Node.type, "pattern");
      assert.equal(await store.read({ nodeId: reflV1.nodeId }, userCtx), null, "rolled-up reflection must not live in child user space");

      // 5. Add a 3rd episode and re-run consolidation -> evolves prior reflection via NEW node + supersedes edge!
      const sessC = `llm-sess-c-${stamp}`;
      await threadStore.appendEvents(userSpaceId, sessC, [
        {
          role: "user",
          content: "Stripe webhook dead-letter queue now pages on-call after 7 failed attempts.",
          occurredAt: "2026-04-08T15:00:00.000Z",
        },
      ]);
      sessionPhase = "episode3";
      await runThreadExtraction({
        store,
        threadStore,
        ownerId: userSpaceId,
        sessionId: sessC,
        strategies: [episodeStrategy],
        llm: mockLlm,
        force: true,
      });

      sessionPhase = "reflect2";
      const reflRun2 = await runCrossSummaryConsolidation({
        store,
        threadStore,
        ownerId: userSpaceId,
        namespacePath: userNamespacePath,
        resolveSpaceByPath,
        strategy: rollupStrategy,
        llm: mockLlm,
        minSummaries: 2,
        now: new Date("2026-04-09T00:00:00.000Z"),
      });
      assert.equal(reflRun2.reflections.length, 1);
      const reflV2 = reflRun2.reflections[0]!;
      assert.equal(
        reflV2.supersededNodeId,
        reflV1.nodeId,
        "evolving a reflection must create a new node superseding the prior reflection",
      );
      assert.equal(reflV2.derivedFromNodeIds.length, 3);
      const reflSuperseded = await store.supersededBy([reflV1.nodeId], productCtx);
      assert.equal(reflSuperseded.get(reflV1.nodeId)?.byNodeId, reflV2.nodeId);
    } finally {
      await rm(tmpSkillsDir, { recursive: true, force: true });
    }
  });
});

describe("POST /v1/jobs/redrive: resets dead jobs, dedupe-safe, and strictly owner-isolated", () => {
  const stamp = Date.now();
  const orgSlug = `rdv${stamp % 100000}`;

  it("resets dead jobs to pending (attempts=0, error=null), skips open dedupe conflicts, and isolates owners", async (t) => {
    let shouldFail = true;
    const jobStore = storeWithJobRunner(() => {
      if (shouldFail) throw new Error("simulated transient failure");
      return { ownerId: null, lint: { nodes: 0, edges: 0, findings: [], errors: 0, warnings: 0 } };
    });
    const app = createApp({ store: jobStore });
    t.after(() => closeStore(jobStore));

    await withEnv(AUTH_ENV, async () => {
      // Non-admin cannot redrive -> 403
      const forbidden = await reqJson<{ error: string }>(app, "POST", "/v1/jobs/redrive", {
        token: WRITER_TOKEN,
        body: {},
      });
      assert.equal(forbidden.status, 403);

      // Provision two distinct spaces (ownerA & ownerB)
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: orgSlug, name: "Redrive Org" },
      });
      const spaceARes = await reqJson<{ graph: { id: string } }>(
        app,
        "POST",
        `/v1/admin/orgs/${orgSlug}/graphs`,
        { token: ADMIN_TOKEN, body: { slug: "space-a", name: "Space A" } },
      );
      const spaceBRes = await reqJson<{ graph: { id: string } }>(
        app,
        "POST",
        `/v1/admin/orgs/${orgSlug}/graphs`,
        { token: ADMIN_TOKEN, body: { slug: "space-b", name: "Space B" } },
      );
      const ownerA = spaceARes.json.graph.id;
      const ownerB = spaceBRes.json.graph.id;
      const ctxA: GraphOperationContext = { ownerId: ownerA };
      const ctxB: GraphOperationContext = { ownerId: ownerB };

      const exhaustToDead = async (jobId: string, ctx: GraphOperationContext): Promise<void> => {
        for (let attempt = 1; attempt <= JOB_MAX_ATTEMPTS; attempt += 1) {
          await ageJob(jobStore, jobId);
          const res = await jobStore.runJob({ jobId }, ctx);
          assert.equal(res?.attempts, attempt);
        }
        const deadList = await jobStore.jobs({ status: "dead", limit: 50 }, ctx);
        assert.ok(deadList.some((j) => j.id === jobId), `job ${jobId} must be dead`);
      };

      // 1. Dead job A1 (clean dedupeKey -> should be redriven)
      const jobA1 = await jobStore.enqueueJob(
        { kind: "lint_graph", payload: { test: "a1" }, priority: 0, dedupeKey: `rdv-a1-${stamp}` },
        ctxA,
      );
      await exhaustToDead(jobA1.id, ctxA);

      // 2. Dead job A2 + open pending job with SAME (kind, dedupeKey) -> must NOT be redriven (dedupe-safe!)
      const sharedDedupe = `rdv-dup-${stamp}`;
      const jobA2Dead = await jobStore.enqueueJob(
        { kind: "lint_graph", payload: { test: "a2-dead" }, priority: 0, dedupeKey: sharedDedupe },
        ctxA,
      );
      await exhaustToDead(jobA2Dead.id, ctxA);

      const jobA2Open = await jobStore.enqueueJob(
        { kind: "lint_graph", payload: { test: "a2-open" }, priority: 0, dedupeKey: sharedDedupe },
        ctxA,
      );
      assert.equal(jobA2Open.status, "pending");

      // 3. Dead job B1 in Space B -> must NOT be touched when Space A calls /v1/jobs/redrive!
      const jobB1 = await jobStore.enqueueJob(
        { kind: "lint_graph", payload: { test: "b1" }, priority: 0, dedupeKey: `rdv-b1-${stamp}` },
        ctxB,
      );
      await exhaustToDead(jobB1.id, ctxB);

      // Call POST /v1/jobs/redrive scoped to space-a
      const redriveA = await reqJson<{
        redriven: number;
        jobs: Array<{ id: string; status: string; attempts: number; error: string | null }>;
      }>(app, "POST", "/v1/jobs/redrive", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": `${orgSlug}/space-a` },
        body: { kind: "lint_graph" },
      });
      assert.equal(redriveA.status, 200);
      assert.equal(redriveA.json.redriven, 1, "only dead job A1 (without open dedupe conflict) in space-a must be redriven");
      assert.equal(redriveA.json.jobs[0]!.id, jobA1.id);
      assert.equal(redriveA.json.jobs[0]!.status, "pending");
      assert.equal(redriveA.json.jobs[0]!.attempts, 0);
      assert.equal(redriveA.json.jobs[0]!.error, null);

      // Verify A2 remained dead (dedupe-safe) and B1 remained dead (owner-isolated)!
      const deadInA = await jobStore.jobs({ status: "dead", limit: 50 }, ctxA);
      assert.ok(deadInA.some((j) => j.id === jobA2Dead.id), "A2 must stay dead while open job holds same (kind, dedupeKey)");
      const deadInB = await jobStore.jobs({ status: "dead", limit: 50 }, ctxB);
      assert.ok(deadInB.some((j) => j.id === jobB1.id), "B1 in another space must remain untouched (owner-isolated)");

      // Now allow jobs to succeed and run redriven job A1 to completion.
      shouldFail = false;
      const rerunA1 = await jobStore.runJob({ jobId: jobA1.id }, ctxA);
      assert.equal(rerunA1?.status, "succeeded");
    });
  });
});
