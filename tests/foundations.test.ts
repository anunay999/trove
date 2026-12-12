import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { after, beforeEach, describe, it } from "node:test";
import type pg from "pg";
import { ownerScope, type GraphOperationContext, type GraphStore, type OwnerScope } from "../src/graphCore.js";
import {
  defaultJobRegistry,
  getJobRunner,
  JobRegistry,
  listJobKinds,
  registerJobRunner,
  runJobKind,
  unregisterJobRunner,
  type DreamModel,
  type JobHost,
} from "../src/jobs.js";
import { startJobWorker } from "../src/jobWorker.js";
import {
  attachLiveEventBridge,
  bufferedLiveEvents,
  clearLiveEventBuffer,
  createLiveEventStreamResponse,
  LIVE_EVENT_BUFFER_SIZE,
  LIVE_EVENTS_INSTANCE_ID,
  publishLiveEvent,
  subscribeLiveEvents,
  type LiveEvent,
} from "../src/liveEvents.js";
import {
  encodeNotifyPayload,
  ownerFilter,
  PG_NOTIFY_MAX_BYTES,
  safePgNotify,
  withTransaction,
} from "../src/pg/helpers.js";
import {
  createPgNotifier,
  PG_CHANNEL_EVENT,
  PG_CHANNEL_JOB,
  type PgListenClient,
  type PgNotification,
  type PgNotificationHandler,
  type PgNotifier,
} from "../src/pgNotify.js";
import { InMemoryGraphStore } from "../src/store.js";
import {
  composeTroveHooks,
  createTroveService,
  type MutationHookContext,
  type RecallResultHookContext,
} from "../src/troveService.js";
import { startStandaloneWorker } from "../src/worker.js";
import { sleep } from "./helpers.js";

function createMockNotifier(): PgNotifier & { emit(channel: string, payload?: string): void; subscribedChannels(): string[] } {
  const listeners = new Map<string, Set<PgNotificationHandler>>();
  return {
    enabled: true,
    subscribe(channel, handler) {
      let bucket = listeners.get(channel);
      if (!bucket) {
        bucket = new Set();
        listeners.set(channel, bucket);
      }
      bucket.add(handler);
      return () => {
        bucket?.delete(handler);
        if (bucket && bucket.size === 0) listeners.delete(channel);
      };
    },
    isConnected: () => true,
    start: async () => {},
    close: async () => {
      listeners.clear();
    },
    emit(channel, payload) {
      for (const handler of listeners.get(channel) ?? []) {
        handler({ channel, payload });
      }
    },
    subscribedChannels() {
      return [...listeners.keys()];
    },
  };
}

class FakePgListenClient extends EventEmitter implements PgListenClient {
  readonly queries: string[] = [];
  connected = false;
  ended = false;
  failConnect = false;

  async connect(): Promise<void> {
    if (this.failConnect) throw new Error("connection refused");
    this.connected = true;
  }

  async query(sql: string): Promise<void> {
    this.queries.push(sql);
  }

  async end(): Promise<void> {
    this.ended = true;
    this.connected = false;
  }

  triggerNotification(channel: string, payload?: string): void {
    this.emit("notification", { channel, payload, processId: 1234 });
  }

  triggerError(message: string): void {
    this.emit("error", new Error(message));
  }

  triggerEnd(): void {
    this.emit("end");
  }
}

function makeFakeHost(store: GraphStore, dreamModel?: DreamModel | null): JobHost {
  return {
    store,
    reconcileJudge: null,
    ...(dreamModel !== undefined ? { dreamModel } : {}),
    prune: async () => ({ jobs: 0, events: 0 }),
    refreshEmbeddings: async (ownerId) => ({
      status: "skipped_no_embedding_provider",
      ownerId,
      missing: { nodeRevisions: 0, textChunks: 0 },
      chunkedSources: 0,
      provider: "none",
      model: "unconfigured",
    }),
  };
}

describe("Item #1 & #3 foundations", () => {
  describe("JobRegistry and DreamModel seam", () => {
    const customKind = "deliver_webhook_test";

    after(() => {
      unregisterJobRunner(customKind);
    });

    it("pre-populates all built-in job kinds on defaultJobRegistry", () => {
      const kinds = listJobKinds();
      for (const builtin of ["lint_graph", "refresh_embeddings", "reconcile_node", "recall_self_test", "dream"]) {
        assert.ok(kinds.includes(builtin), `expected built-in kind ${builtin}`);
        assert.equal(typeof getJobRunner(builtin), "function");
      }
      assert.equal(defaultJobRegistry.has("dream"), true);
    });

    it("registers, executes, and unregisters custom job kinds with DreamModel on JobHost", async () => {
      const store = new InMemoryGraphStore();
      let seenDreamModel: DreamModel | null | undefined;
      const fakeDreamModel: DreamModel = {
        model: "hybrid-dream-test",
        complete: async ({ prompt }) => `synthesized:${prompt}`,
      };

      registerJobRunner(customKind, async (host, owner, payload) => {
        seenDreamModel = host.dreamModel;
        const summary = await host.dreamModel?.complete({ system: "sys", prompt: String(payload.url ?? "") });
        return { delivered: true, owner, url: payload.url, summary };
      });

      assert.ok(listJobKinds().includes(customKind));
      assert.equal(typeof getJobRunner(customKind), "function");

      const result = await runJobKind(makeFakeHost(store, fakeDreamModel), {
        id: "00000000-0000-0000-0000-000000000001",
        kind: customKind,
        payload: { ownerId: "owner-1", url: "https://hooks.example.test/memory" },
      });

      assert.equal(seenDreamModel, fakeDreamModel);
      assert.deepEqual(result, {
        delivered: true,
        owner: "owner-1",
        url: "https://hooks.example.test/memory",
        summary: "synthesized:https://hooks.example.test/memory",
      });

      assert.equal(unregisterJobRunner(customKind), true);
      assert.equal(getJobRunner(customKind), undefined);

      await assert.rejects(
        () => runJobKind(makeFakeHost(store), {
          id: "00000000-0000-0000-0000-000000000002",
          kind: customKind,
          payload: {},
        }),
        /no runner for job kind/,
      );
    });

    it("supports isolated JobRegistry instances and rejects empty kind names", async () => {
      const registry = new JobRegistry();
      assert.throws(() => registry.register("   ", async () => ({})), /non-empty/);

      registry.register("custom_pipeline", async (_host, owner, payload) => ({ ok: true, owner, step: payload.step }));
      const result = await runJobKind(
        makeFakeHost(new InMemoryGraphStore()),
        { id: "job-custom", kind: "custom_pipeline", payload: { step: 2 } },
        registry,
      );
      assert.deepEqual(result, { ok: true, owner: null, step: 2 });
    });
  });

  describe("pgNotify and jobWorker instant wakeup", () => {
    it("is no-op safe when no Postgres URL is provided", async () => {
      const notifier = createPgNotifier(undefined, { channels: [PG_CHANNEL_JOB] });
      assert.equal(notifier.enabled, false);
      assert.equal(notifier.isConnected(), false);
      const unsub = notifier.subscribe(PG_CHANNEL_EVENT, () => {});
      await notifier.start();
      unsub();
      await notifier.close();
      assert.equal(notifier.isConnected(), false);
    });

    it("validates channel names and reconnects with exponential backoff", async () => {
      assert.throws(
        () => createPgNotifier(undefined, { channels: ["trove_job; drop table node"] }),
        /Invalid Postgres LISTEN\/NOTIFY channel name/,
      );

      const createdClients: FakePgListenClient[] = [];
      const errors: unknown[] = [];
      const seenAll: PgNotification[] = [];
      const seenJob: PgNotification[] = [];

      const notifier = createPgNotifier("postgres://fake/db", {
        channels: [PG_CHANNEL_JOB],
        initialBackoffMs: 15,
        maxBackoffMs: 60,
        onNotify: (msg) => seenAll.push(msg),
        onError: (err) => errors.push(err),
        createClient: () => {
          const client = new FakePgListenClient();
          // Fail the second connection once to exercise backoff before succeeding on the third.
          if (createdClients.length === 1) client.failConnect = true;
          createdClients.push(client);
          return client;
        },
      });

      const unsubJob = notifier.subscribe(PG_CHANNEL_JOB, (msg) => seenJob.push(msg));
      try {
        await notifier.start();
        assert.equal(notifier.isConnected(), true);
        assert.equal(createdClients.length, 1);
        assert.deepEqual(createdClients[0]!.queries, ["listen trove_job"]);

        // Dynamic subscribe while connected issues LISTEN immediately.
        const unsubEvent = notifier.subscribe(PG_CHANNEL_EVENT, () => {});
        assert.deepEqual(createdClients[0]!.queries, ["listen trove_job", "listen trove_event"]);
        unsubEvent();

        createdClients[0]!.triggerNotification(PG_CHANNEL_JOB, "reconcile_node");
        assert.equal(seenAll.length, 1);
        assert.equal(seenJob.length, 1);
        assert.equal(seenJob[0]?.payload, "reconcile_node");

        // Simulate disconnect -> attempt 2 fails -> backoff -> attempt 3 succeeds & re-LISTENS.
        createdClients[0]!.triggerError("socket hang up");
        assert.equal(notifier.isConnected(), false);

        const deadline = Date.now() + 1_500;
        while ((!notifier.isConnected() || createdClients.length < 3) && Date.now() < deadline) {
          await sleep(10);
        }
        assert.equal(notifier.isConnected(), true);
        assert.ok(createdClients.length >= 3, `expected reconnect attempts, got ${createdClients.length}`);
        assert.ok(errors.length >= 2, "expected disconnect and failed reconnect errors to be reported");
        const latestClient = createdClients[createdClients.length - 1]!;
        assert.ok(latestClient.queries.includes("listen trove_job"));
        assert.ok(latestClient.queries.includes("listen trove_event"));

        latestClient.triggerNotification(PG_CHANNEL_JOB, "dream");
        assert.equal(seenJob.length, 2);
        assert.equal(seenJob[1]?.payload, "dream");
      } finally {
        unsubJob();
        await notifier.close();
      }
      assert.equal(notifier.isConnected(), false);
    });

    it("wakes jobWorker immediately (<50ms) on trove_job notification despite 60s fallback interval", async () => {
      const ranIds: string[] = [];
      const store = new InMemoryGraphStore({
        jobRunner: async (_host, job) => {
          ranIds.push(job.id);
          return { ownerId: null, lint: { nodes: 0, edges: 0, findings: [], errors: 0, warnings: 0 }, prunedJobs: 0, prunedEvents: 0 };
        },
      });
      const notifier = createMockNotifier();
      const worker = startJobWorker(store, {
        intervalMs: 60_000,
        notifier,
      });

      try {
        // Wait for initial empty startup tick to settle.
        await sleep(15);
        assert.deepEqual(notifier.subscribedChannels(), [PG_CHANNEL_JOB]);

        const job = await store.enqueueJob({
          kind: "lint_graph",
          payload: { reason: "notify_test" },
          priority: 50,
          dedupeKey: "notify-wakeup-1",
        });

        const t0 = performance.now();
        notifier.emit(PG_CHANNEL_JOB, "lint_graph");

        while (!ranIds.includes(job.id) && performance.now() - t0 < 500) {
          await sleep(2);
        }
        const elapsedMs = performance.now() - t0;
        assert.ok(ranIds.includes(job.id), "expected worker to run enqueued job");
        assert.ok(elapsedMs < 50, `expected <50ms wakeup latency, got ${elapsedMs.toFixed(1)}ms`);
      } finally {
        await worker.stop();
      }
      assert.deepEqual(notifier.subscribedChannels(), []);
    });

    it("queues an immediate follow-up drain when notified while a job is already running", async () => {
      let releaseFirst!: () => void;
      const firstRunning = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstStarted!: () => void;
      const waitForFirstStart = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });

      const ran: string[] = [];
      const store = new InMemoryGraphStore({
        jobRunner: async (_host, job) => {
          if (typeof job.payload.tag === "string") {
            ran.push(job.payload.tag);
            if (job.payload.tag === "first") {
              firstStarted();
              await firstRunning;
            }
          }
          return { ownerId: null, lint: { nodes: 0, edges: 0, findings: [], errors: 0, warnings: 0 }, prunedJobs: 0, prunedEvents: 0 };
        },
      });
      // Drain any initial seeded maintenance jobs before testing in-flight notification wakeup.
      while (await store.runJob()) {
        // drain
      }

      const notifier = createMockNotifier();
      const worker = startJobWorker(store, { intervalMs: 60_000, maxJobsPerTick: 1, notifier });

      try {
        await sleep(10);
        await store.enqueueJob({ kind: "lint_graph", payload: { tag: "first" }, priority: 90, dedupeKey: "in-flight-1" });
        notifier.emit(PG_CHANNEL_JOB, "lint_graph");
        await waitForFirstStart;

        // Enqueue a second job and notify while the first is still running.
        await store.enqueueJob({ kind: "lint_graph", payload: { tag: "second" }, priority: 80, dedupeKey: "in-flight-2" });
        notifier.emit(PG_CHANNEL_JOB, "lint_graph");

        const t0 = performance.now();
        releaseFirst();
        while (!ran.includes("second") && performance.now() - t0 < 500) {
          await sleep(2);
        }
        assert.deepEqual(ran, ["first", "second"]);
        assert.ok(performance.now() - t0 < 50);
      } finally {
        releaseFirst();
        await worker.stop();
      }
    });

    it("starts and stops standalone worker cleanly with an injected store", async () => {
      const store = new InMemoryGraphStore();
      await store.enqueueJob({ kind: "lint_graph", payload: {}, priority: 50, dedupeKey: "standalone-test" });

      const handle = await startStandaloneWorker({
        store,
        databaseUrl: null,
        intervalMs: 60_000,
        log: () => {},
      });
      try {
        assert.equal(handle.driver, "custom");
        assert.equal(handle.notifier.enabled, false);
        const deadline = Date.now() + 1_000;
        while ((await store.jobs({ status: "pending", limit: 25 })).length > 0 && Date.now() < deadline) {
          await sleep(5);
        }
        assert.equal((await store.jobs({ status: "pending", limit: 25 })).length, 0);
      } finally {
        await handle.stop();
      }
    });
  });

  describe("liveEvents ring buffer replay and cross-replica dedupe", () => {
    const owner = "owner-replay-test";

    beforeEach(() => {
      clearLiveEventBuffer(owner);
    });

    it("replays missed events strictly after lastEventId and bounds ring buffer to 100", () => {
      const e1 = publishLiveEvent(owner, { type: "remember", nodeIds: ["n1"], title: "One" });
      const e2 = publishLiveEvent(owner, { type: "update", nodeIds: ["n2"], title: "Two" });
      const e3 = publishLiveEvent(owner, { type: "link", nodeIds: ["n1", "n2"], title: "relates_to" });

      assert.ok(e1.id && e2.id && e3.id);

      const replayed: LiveEvent[] = [];
      const unsub = subscribeLiveEvents(owner, (ev) => replayed.push(ev), { lastEventId: e1.id });
      try {
        assert.deepEqual(replayed.map((e) => e.id), [e2.id, e3.id]);

        const e4 = publishLiveEvent(owner, { type: "forget", nodeIds: ["n2"], count: 1 });
        assert.deepEqual(replayed.map((e) => e.id), [e2.id, e3.id, e4.id]);
      } finally {
        unsub();
      }

      // Ring buffer stays bounded at LIVE_EVENT_BUFFER_SIZE (100).
      for (let i = 0; i < LIVE_EVENT_BUFFER_SIZE + 25; i += 1) {
        publishLiveEvent(owner, { type: "remember", nodeIds: [`node-${i}`], title: `Title ${i}` });
      }
      const buffered = bufferedLiveEvents(owner);
      assert.equal(buffered.length, LIVE_EVENT_BUFFER_SIZE);
      assert.equal(buffered[buffered.length - 1]?.title, `Title ${LIVE_EVENT_BUFFER_SIZE + 24}`);
    });

    it("replays missed events over SSE createLiveEventStreamResponse when lastEventId is provided", async () => {
      const e1 = publishLiveEvent(owner, { type: "remember", nodeIds: ["n1"], title: "First" });
      const e2 = publishLiveEvent(owner, { type: "update", nodeIds: ["n2"], title: "Second" });

      const controller = new AbortController();
      const response = createLiveEventStreamResponse([owner], controller.signal, {
        keepaliveMs: 10_000,
        lastEventId: e1.id ?? null,
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const received: LiveEvent[] = [];
      const seenIds: string[] = [];

      try {
        let buffer = "";
        const deadline = Date.now() + 1_000;
        while (received.length < 1 && Date.now() < deadline) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let split = buffer.indexOf("\n\n");
          while (split >= 0) {
            const frame = buffer.slice(0, split).trim();
            buffer = buffer.slice(split + 2);
            if (frame.startsWith("id:")) seenIds.push(frame.slice(3).trim());
            else if (frame.startsWith("data:")) received.push(JSON.parse(frame.slice(5).trim()) as LiveEvent);
            split = buffer.indexOf("\n\n");
          }
        }
        assert.equal(received.length, 1);
        assert.equal(received[0]?.id, e2.id);
        assert.equal(received[0]?.title, "Second");
        assert.deepEqual(seenIds, [e2.id!]);
      } finally {
        controller.abort();
        await reader.cancel().catch(() => undefined);
      }
    });

    it("bridges peer-replica trove_event notifications while deduping self-emitted events", () => {
      const notifier = createMockNotifier();
      const detach = attachLiveEventBridge(notifier);
      const seen: LiveEvent[] = [];
      const unsub = subscribeLiveEvents(owner, (ev) => seen.push(ev));

      try {
        // Self-emitted event -> ignored (no double fire).
        notifier.emit(
          PG_CHANNEL_EVENT,
          JSON.stringify({
            instanceId: LIVE_EVENTS_INSTANCE_ID,
            id: "self-evt-1",
            type: "capture",
            ownerId: owner,
            nodeIds: ["n-self"],
            title: "Self emitted",
          }),
        );
        assert.equal(seen.length, 0);

        // Peer-replica event -> fanned out locally.
        notifier.emit(
          PG_CHANNEL_EVENT,
          JSON.stringify({
            instanceId: "other-replica-uuid",
            id: "peer-evt-1",
            type: "remember",
            ownerId: owner,
            actorId: "claude-code",
            nodeIds: ["n-peer"],
            title: "From peer replica",
          }),
        );
        assert.equal(seen.length, 1);
        assert.equal(seen[0]?.id, "peer-evt-1");
        assert.equal(seen[0]?.type, "remember");
        assert.deepEqual(seen[0]?.nodeIds, ["n-peer"]);

        // Raw graph_event action mapping (tombstone -> forget) & ignoring internal job actions / bad JSON.
        notifier.emit(
          PG_CHANNEL_EVENT,
          JSON.stringify({
            instanceId: "other-replica-uuid",
            action: "tombstone",
            entityTable: "node",
            entityId: "n-dead",
            ownerId: owner,
          }),
        );
        notifier.emit(
          PG_CHANNEL_EVENT,
          JSON.stringify({
            instanceId: "other-replica-uuid",
            action: "enqueue_job",
            entityTable: "graph_job",
            entityId: "job-1",
            ownerId: owner,
          }),
        );
        notifier.emit(PG_CHANNEL_EVENT, "{not-valid-json");

        assert.equal(seen.length, 2);
        assert.equal(seen[1]?.type, "forget");
        assert.deepEqual(seen[1]?.nodeIds, ["n-dead"]);
      } finally {
        unsub();
        detach();
        detach(); // idempotent
      }
      assert.deepEqual(notifier.subscribedChannels(), []);
    });
  });

  describe("TroveService command facade and hooks", () => {
    it("runs beforeWrite -> store -> liveEvent -> afterMutation and beforeRecall -> recall -> afterRecall in exact order", async () => {
      const ownerId = "owner-service-order";
      const ctx: GraphOperationContext = { ownerId, actorId: "agent-1", interfaceId: "test" };
      clearLiveEventBuffer(ownerId);

      const store = new InMemoryGraphStore();
      const trace: string[] = [];
      const liveSeen: LiveEvent[] = [];
      const unsub = subscribeLiveEvents(ownerId, (ev) => {
        trace.push(`live:${ev.type}`);
        liveSeen.push(ev);
      });

      let capturedMutation: MutationHookContext | null = null;
      let capturedRecall: RecallResultHookContext | null = null;

      const service = createTroveService(store, [
        {
          async beforeWrite(writeCtx) {
            trace.push(`beforeWrite:1:${writeCtx.operation}:${writeCtx.idempotencyKey ?? "none"}`);
            writeCtx.meta.traceTag = "layer1";
          },
          async afterMutation(mutCtx) {
            trace.push(`afterMutation:1:${mutCtx.operation}:${String(mutCtx.meta.traceTag)}`);
            capturedMutation = mutCtx;
          },
          async beforeRecall(recallCtx) {
            trace.push(`beforeRecall:${recallCtx.input.query}`);
            recallCtx.meta.receiptToken = "rcpt-1";
          },
          async afterRecall(resultCtx) {
            trace.push(`afterRecall:${String(resultCtx.meta.receiptToken)}:${resultCtx.result.atoms.length}`);
            capturedRecall = resultCtx;
          },
        },
        {
          async beforeWrite(writeCtx) {
            trace.push(`beforeWrite:2:${writeCtx.operation}`);
            if (writeCtx.operation === "remember") {
              return {
                input: {
                  ...writeCtx.input,
                  summary: `${writeCtx.input.summary} [normalized]`,
                },
              };
            }
          },
          async afterMutation(mutCtx) {
            trace.push(`afterMutation:2:${mutCtx.operation}`);
          },
        },
      ]);

      try {
        const rem = await service.remember(
          { title: "Service facade note", type: "claim", summary: "Hooked write" },
          ctx,
          { idempotencyKey: "idem-123" },
        );
        assert.equal(rem.node.summary, "Hooked write [normalized]");
        assert.ok(capturedMutation);
        assert.equal((capturedMutation as MutationHookContext).ownerId, ownerId);
        assert.deepEqual((capturedMutation as MutationHookContext).nodeIds, [rem.node.id]);

        const rec = await service.recall({ query: "Service facade note" }, ctx);
        assert.ok(rec.atoms.length >= 1);
        assert.ok(capturedRecall);
        assert.equal((capturedRecall as RecallResultHookContext).ownerId, ownerId);

        assert.deepEqual(trace, [
          "beforeWrite:1:remember:idem-123",
          "beforeWrite:2:remember",
          "live:remember",
          "afterMutation:1:remember:layer1",
          "afterMutation:2:remember",
          "beforeRecall:Service facade note",
          "live:recall",
          `afterRecall:rcpt-1:${rec.atoms.length}`,
        ]);
        assert.equal(liveSeen.length, 2);
      } finally {
        unsub();
      }
    });

    it("supports beforeWrite rejection, shortCircuitResult idempotency, and post-hook error handling", async () => {
      const ownerId = "owner-service-reject";
      const ctx: GraphOperationContext = { ownerId, actorId: "agent-2" };
      clearLiveEventBuffer(ownerId);

      const store = new InMemoryGraphStore();
      const liveSeen: LiveEvent[] = [];
      const unsub = subscribeLiveEvents(ownerId, (ev) => liveSeen.push(ev));

      let afterMutationCalled = false;
      let afterRecallCalled = false;

      const strictService = createTroveService(store, {
        async beforeWrite(writeCtx) {
          if (writeCtx.operation === "remember" && !writeCtx.input.evidence?.length) {
            throw new Error("POLICY_UNCITED_CLAIM");
          }
        },
        async afterMutation() {
          afterMutationCalled = true;
        },
        async beforeRecall() {
          throw new Error("RECALL_DENIED");
        },
        async afterRecall() {
          afterRecallCalled = true;
        },
      });

      try {
        const baselineCount = (await store.exportGraph(ctx)).nodes.length;
        await assert.rejects(
          () => strictService.remember({ title: "Uncited", type: "claim", summary: "Blocked by policy" }, ctx),
          /POLICY_UNCITED_CLAIM/,
        );
        assert.equal(afterMutationCalled, false);
        assert.equal(liveSeen.length, 0);
        assert.equal((await store.exportGraph(ctx)).nodes.length, baselineCount);

        await assert.rejects(
          () => strictService.recall({ query: "anything" }, ctx),
          /RECALL_DENIED/,
        );
        assert.equal(afterRecallCalled, false);

        // Short-circuit (Wave 2 idempotency cache hit) skips store write and live event.
        const cached = await createTroveService(store, { emitLiveEvents: false }).remember(
          { title: "Idempotent note", type: "entity", summary: "First write" },
          ctx,
        );
        const idemService = createTroveService(store, {
          async beforeWrite(writeCtx) {
            if (writeCtx.idempotencyKey === "replay-key") {
              return { shortCircuitResult: cached };
            }
          },
          async afterMutation() {
            afterMutationCalled = true;
          },
        });
        const replayed = await idemService.remember(
          { title: "Should not be written", type: "entity", summary: "Ignored" },
          ctx,
          { idempotencyKey: "replay-key" },
        );
        assert.equal(replayed.node.id, cached.node.id);
        assert.equal(afterMutationCalled, false);
        assert.equal(liveSeen.length, 0);
        assert.equal((await store.exportGraph(ctx)).nodes.length, baselineCount + 1);

        // Post-hook rejection propagates when onHookError is omitted.
        const failingPostHook = createTroveService(store, {
          emitLiveEvents: false,
          async afterMutation() {
            throw new Error("WEBHOOK_ENQUEUE_FAILED");
          },
        });
        await assert.rejects(
          () => failingPostHook.ingest({ kind: "paste", title: "Doc", contentText: "Hello world", metadata: {} }, ctx),
          /WEBHOOK_ENQUEUE_FAILED/,
        );

        // Post-hook rejection is isolated when onHookError is provided.
        const hookErrors: Array<{ stage: string; message: string }> = [];
        const resilient = createTroveService(store, composeTroveHooks({
          emitLiveEvents: false,
          async afterRecall() {
            throw new Error("RECEIPT_WRITE_FAILED");
          },
          onHookError(stage, err) {
            hookErrors.push({ stage, message: err instanceof Error ? err.message : String(err) });
          },
        }));
        const recallResult = await resilient.recall({ query: "Idempotent note" }, ctx);
        assert.ok(recallResult.atoms.length >= 1);
        assert.deepEqual(hookErrors, [{ stage: "afterRecall", message: "RECEIPT_WRITE_FAILED" }]);
      } finally {
        unsub();
      }
    });

    it("wraps connect, ingest, and forget (skipping live event on dryRun)", async () => {
      const ownerId = "owner-service-ops";
      const ctx: GraphOperationContext = { ownerId, actorId: "agent-3" };
      clearLiveEventBuffer(ownerId);

      const store = new InMemoryGraphStore();
      const service = createTroveService(store);
      const seenTypes: string[] = [];
      const unsub = subscribeLiveEvents(ownerId, (ev) => seenTypes.push(ev.type));

      try {
        const ingested = await service.ingest(
          { kind: "paste", title: "Spec", contentText: "Postgres LISTEN/NOTIFY wakes workers.", metadata: {} },
          ctx,
        );
        assert.ok(ingested.source.id);

        const a = await service.remember({ title: "Alpha", type: "entity", summary: "First entity" }, ctx);
        const b = await service.remember({ title: "Beta", type: "entity", summary: "Second entity" }, ctx);
        const edge = await service.connect({ fromNodeId: a.node.id, toNodeId: b.node.id, predicate: "depends_on" }, ctx);
        assert.ok(edge);

        const preview = await service.forget({ nodeIds: [b.node.id], dryRun: true }, ctx);
        assert.equal(preview.dryRun, true);
        assert.deepEqual(seenTypes, ["ingest", "remember", "remember", "link"]);

        const forgotten = await service.forget({ nodeIds: [b.node.id], dryRun: false }, ctx);
        assert.equal(forgotten.tombstoned, 1);
        assert.deepEqual(seenTypes, ["ingest", "remember", "remember", "link", "forget"]);
      } finally {
        unsub();
      }
    });
  });

  describe("pg/helpers: withTransaction, ownerFilter, safePgNotify", () => {
    it("commits on success and releases client", async () => {
      const statements: string[] = [];
      let released = false;
      const fakePool = {
        async connect() {
          return {
            async query(sql: string) {
              statements.push(sql);
              return { rows: [], rowCount: 0 };
            },
            release() {
              released = true;
            },
          } as unknown as pg.PoolClient;
        },
      };

      const value = await withTransaction(fakePool, async (client) => {
        await client.query("insert into demo values (1)");
        return 42;
      });

      assert.equal(value, 42);
      assert.deepEqual(statements, ["begin", "insert into demo values (1)", "commit"]);
      assert.equal(released, true);
    });

    it("rolls back on error, preserves original error even if rollback fails, and releases client", async () => {
      const statements: string[] = [];
      let released = false;
      const fakePool = {
        async connect() {
          return {
            async query(sql: string) {
              statements.push(sql);
              if (sql === "rollback") throw new Error("socket already closed");
              return { rows: [], rowCount: 0 };
            },
            release() {
              released = true;
            },
          } as unknown as pg.PoolClient;
        },
      };

      await assert.rejects(
        () => withTransaction(fakePool, async (client) => {
          await client.query("insert into demo values (2)");
          throw new Error("boom-from-body");
        }),
        /boom-from-body/,
      );

      assert.deepEqual(statements, ["begin", "insert into demo values (2)", "rollback"]);
      assert.equal(released, true);
    });

    it("generates safe SQL for unscoped, write-scoped, read-scoped, and fail-closed OwnerScopes", () => {
      const unscoped = ownerScope(undefined);
      assert.deepEqual(ownerFilter(unscoped, 3), { sql: "true", params: [], nextParamIndex: 3 });

      const scopedWrite = ownerScope({ ownerId: "11111111-1111-1111-1111-111111111111" });
      assert.deepEqual(ownerFilter(scopedWrite, 4), {
        sql: "owner_id = $4",
        params: ["11111111-1111-1111-1111-111111111111"],
        nextParamIndex: 5,
      });
      assert.deepEqual(ownerFilter(scopedWrite, 2, { alias: "n" }), {
        sql: "n.owner_id = $2",
        params: ["11111111-1111-1111-1111-111111111111"],
        nextParamIndex: 3,
      });

      const scopedTeam = ownerScope({
        ownerId: "11111111-1111-1111-1111-111111111111",
        sharedOwnerIds: ["22222222-2222-2222-2222-222222222222"],
      });
      assert.deepEqual(ownerFilter(scopedTeam, 5, { alias: "e", mode: "read" }), {
        sql: "e.owner_id = any($5::uuid[])",
        params: [["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"]],
        nextParamIndex: 6,
      });

      // Fail-closed when scoped is true but ownerId/readOwnerIds are empty.
      const brokenScope: OwnerScope = { scoped: true, ownerId: null, readOwnerIds: [] };
      assert.deepEqual(ownerFilter(brokenScope, 1), { sql: "false", params: [], nextParamIndex: 1 });
      assert.deepEqual(ownerFilter(brokenScope, 1, { mode: "read" }), { sql: "false", params: [], nextParamIndex: 1 });

      // Rejects invalid index or column names.
      assert.throws(() => ownerFilter(unscoped, 0), /positive integer/);
      assert.throws(() => ownerFilter(unscoped, 1, { column: "owner_id; drop table node" }), /invalid column/);
    });

    it("caps NOTIFY payloads under 7KB and never throws from safePgNotify", async () => {
      const oversized = { title: "x".repeat(PG_NOTIFY_MAX_BYTES + 500) };
      const fallback = { id: "evt-1", type: "capture" };
      const encoded = encodeNotifyPayload(oversized, fallback);
      assert.equal(encoded, JSON.stringify(fallback));

      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const ok = await safePgNotify(
        {
          async query(sql: string, params?: unknown[]) {
            calls.push({ sql, params: params ?? [] });
            return { rows: [], rowCount: 1 };
          },
        } as unknown as Pick<pg.PoolClient, "query">,
        PG_CHANNEL_JOB,
        "reconcile_node",
      );
      assert.equal(ok, true);
      assert.deepEqual(calls, [{ sql: "select pg_notify($1, $2)", params: ["trove_job", "reconcile_node"] }]);

      // Oversized payload is skipped before querying Postgres.
      const skipped = await safePgNotify(
        {
          async query() {
            throw new Error("should not be called");
          },
        } as unknown as Pick<pg.PoolClient, "query">,
        PG_CHANNEL_EVENT,
        "a".repeat(PG_NOTIFY_MAX_BYTES + 1),
      );
      assert.equal(skipped, false);

      // Query failure is swallowed safely.
      const errored = await safePgNotify(
        {
          async query() {
            throw new Error("connection lost");
          },
        } as unknown as Pick<pg.PoolClient, "query">,
        PG_CHANNEL_JOB,
        "dream",
      );
      assert.equal(errored, false);
    });
  });

  describe("045_open_job_kind.sql migration", () => {
    it("drops graph_job.kind CHECK via pg_constraint DO block and enforces non-empty kind", async () => {
      const sqlPath = fileURLToPath(new URL("../db/migrations/045_open_job_kind.sql", import.meta.url));
      const sql = await readFile(sqlPath, "utf8");
      assert.match(sql, /do \$\$/i);
      assert.match(sql, /pg_constraint/i);
      assert.match(sql, /length\(trim\(kind\)\)\s*>\s*0/i);
    });
  });
});
