import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type pg from "pg";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createTroveMcpServer } from "../src/mcpTools.js";
import { performRecall } from "../src/recall.js";
import {
  buildRecallReplay,
  computeLaplaceUtilityPrior,
  createReceiptAndIdempotencyHooks,
  InMemoryReceiptStore,
  OutcomeValidationError,
  PgReceiptStore,
  ReceiptNotFoundError,
  type RecallResultWithReceipt,
} from "../src/receipts.js";
import { createReceiptsRouter } from "../src/routes/receipts.js";
import { InMemoryGraphStore } from "../src/store.js";
import { createTroveService } from "../src/troveService.js";
import { makeAuth } from "./helpers.js";

describe("computeLaplaceUtilityPrior", () => {
  it("returns 0 with no feedback and stays bounded in [-0.08, +0.08]", () => {
    assert.equal(computeLaplaceUtilityPrior(0, 0), 0);
    assert.equal(computeLaplaceUtilityPrior(-3, -2), 0);

    const helped5 = computeLaplaceUtilityPrior(5, 0);
    assert.ok(Math.abs(helped5 - 0.04) < 1e-12);

    const misled5 = computeLaplaceUtilityPrior(0, 5);
    assert.equal(misled5, -0.08);

    const extremeHelped = computeLaplaceUtilityPrior(10_000, 0);
    assert.ok(extremeHelped > 0.079 && extremeHelped <= 0.08);

    const extremeMisled = computeLaplaceUtilityPrior(0, 10_000);
    assert.equal(extremeMisled, -0.08);

    // Asymmetric: 1 misled cancels 2 helped.
    assert.equal(computeLaplaceUtilityPrior(2, 1), 0);
    assert.ok(computeLaplaceUtilityPrior(1, 1) < 0);
  });
});

describe("Immutable Recall Receipts + Idempotency + Causal Replay", () => {
  it("stamps an immutable recall receipt with receiptId and replayUrl via TroveService hooks", async () => {
    const store = new InMemoryGraphStore();
    const receiptStore = new InMemoryReceiptStore();
    const service = createTroveService(store, createReceiptAndIdempotencyHooks(receiptStore));
    const ctx = { ownerId: "owner-1", actorId: "claude-code" };

    const saved = await service.remember(
      {
        type: "decision",
        title: "Database Connection Pooling",
        summary: "Use PgBouncer in transaction mode for serverless workers.",
        content: "PgBouncer transaction pooling prevents Postgres connection exhaustion under burst traffic.",
      },
      ctx,
    );

    const recalled = (await service.recall(
      { query: "PgBouncer connection pooling", tokenBudget: 4000, depth: 1, includeEvidence: false },
      ctx,
    )) as RecallResultWithReceipt;

    assert.ok(recalled.receiptId?.startsWith("rcpt_"), `expected rcpt_ prefix, got ${recalled.receiptId}`);
    assert.equal(recalled.replayUrl, `/graph?receipt=${recalled.receiptId}`);
    assert.ok(recalled.atoms.some((atom) => atom.node.id === saved.node.id));

    const stored = await receiptStore.getReceipt(recalled.receiptId!, "owner-1");
    assert.ok(stored);
    assert.equal(stored.query, "PgBouncer connection pooling");
    assert.equal(stored.actorId, "claude-code");
    assert.equal(stored.outcomeStatus, "pending");
    assert.ok(stored.atomIds.includes(saved.node.id));
    assert.equal(stored.revisionIds[saved.node.id], saved.node.revisionId);
    assert.equal(typeof stored.scores[saved.node.id], "number");

    // Immutability: saving again with the same ID must not overwrite the original receipt.
    await receiptStore.saveReceipt({ ...stored, query: "TAMPERED QUERY" });
    const afterOverwriteAttempt = await receiptStore.getReceipt(recalled.receiptId!, "owner-1");
    assert.equal(afterOverwriteAttempt?.query, "PgBouncer connection pooling");

    // Tenant isolation: another owner cannot read this receipt.
    assert.equal(await receiptStore.getReceipt(recalled.receiptId!, "owner-2"), null);
  });

  it("short-circuits duplicate remember and ingest writes when idempotencyKey matches", async () => {
    const store = new InMemoryGraphStore();
    const receiptStore = new InMemoryReceiptStore();
    const service = createTroveService(store, createReceiptAndIdempotencyHooks(receiptStore));
    const ctxA = { ownerId: "owner-a", actorId: "agent-a" };
    const ctxB = { ownerId: "owner-b", actorId: "agent-b" };
    const initialNodesCount = (await store.exportGraph(ctxA)).nodes.length;

    // 1. remember with options.idempotencyKey
    const firstRemember = await service.remember(
      {
        type: "claim",
        title: "Retry Safe Note",
        summary: "Created once even when retried.",
        content: "Body v1",
      },
      ctxA,
      { idempotencyKey: "rem-key-1" },
    );
    const secondRemember = await service.remember(
      {
        type: "claim",
        title: "Retry Safe Note (modified retry payload)",
        summary: "Should be short-circuited.",
        content: "Body v2",
      },
      ctxA,
      { idempotencyKey: "rem-key-1" },
    );

    assert.equal(secondRemember.node.id, firstRemember.node.id);
    assert.equal(secondRemember.node.revisionId, firstRemember.node.revisionId);
    assert.equal(secondRemember.node.title, "Retry Safe Note");

    // Also works when idempotencyKey is passed directly on the input object.
    const inputKeyFirst = await service.remember(
      {
        type: "claim",
        title: "Input Key Note",
        summary: "Deduped from input field",
        content: "Original body",
        idempotencyKey: "rem-input-key-1",
      } as Parameters<typeof service.remember>[0],
      ctxA,
    );
    const inputKeySecond = await service.remember(
      {
        type: "claim",
        title: "Input Key Note Duplicate",
        summary: "Should not execute",
        content: "Duplicate body",
        idempotencyKey: "rem-input-key-1",
      } as Parameters<typeof service.remember>[0],
      ctxA,
    );
    assert.equal(inputKeySecond.node.id, inputKeyFirst.node.id);
    assert.equal(inputKeySecond.node.title, "Input Key Note");

    // Only 2 new nodes were created (not 4).
    const snapshotA = await store.exportGraph(ctxA);
    assert.equal(snapshotA.nodes.length, initialNodesCount + 2);

    // Different owner with the exact same idempotencyKey does NOT collide.
    const ownerBRemember = await service.remember(
      {
        type: "claim",
        title: "Owner B Note",
        summary: "Separate tenant namespace",
        content: "Tenant B body",
      },
      ctxB,
      { idempotencyKey: "rem-key-1" },
    );
    assert.notEqual(ownerBRemember.node.id, firstRemember.node.id);

    // 2. ingest with idempotencyKey
    const initialSourcesCount = (await store.sources({ limit: 20 })).length;
    const firstIngest = await service.ingest(
      {
        kind: "markdown_page",
        title: "Incident Postmortem",
        contentText: "At 14:00 UTC the cache cluster failed over cleanly.",
        metadata: {},
      },
      ctxA,
      { idempotencyKey: "ing-key-1" },
    );
    const secondIngest = await service.ingest(
      {
        kind: "markdown_page",
        title: "Incident Postmortem (retry)",
        contentText: "Should return the cached source result.",
        metadata: {},
      },
      ctxA,
      { idempotencyKey: "ing-key-1" },
    );
    assert.equal(secondIngest.source.id, firstIngest.source.id);
    assert.equal(secondIngest.source.title, "Incident Postmortem");
    const sourcesA = await store.sources({ limit: 20 });
    assert.equal(sourcesA.length, initialSourcesCount + 1);
  });

  it("serves GET /v1/receipts/:id with Then-vs-Now supersession diff and revision drift", async () => {
    const store = new InMemoryGraphStore();
    const receiptStore = new InMemoryReceiptStore();
    const service = createTroveService(store, createReceiptAndIdempotencyHooks(receiptStore));
    const auth = makeAuth({ ownerId: "owner-replay" });
    const ctx = { ownerId: auth.ownerId, actorId: auth.actorId };

    const oldPolicy = await service.remember(
      {
        type: "decision",
        title: "Deploy Window Policy v1",
        summary: "Deployments happen on Fridays at 5pm.",
        content: "Legacy policy: deploy on Fridays.",
      },
      ctx,
    );
    const companion = await service.remember(
      {
        type: "pattern",
        title: "Deploy Checklist",
        summary: "Checklist linked to the deploy window policy.",
        content: "Verify migrations and canary metrics.",
        links: [{ toSlug: oldPolicy.node.slug, predicate: "depends_on" }],
      },
      ctx,
    );

    const recalled = (await service.recall(
      { query: "deploy window policy checklist", tokenBudget: 4000, depth: 1, includeEvidence: false },
      ctx,
    )) as RecallResultWithReceipt;
    assert.ok(recalled.receiptId);

    // Now evolve the graph AFTER the recall receipt was stamped:
    // 1. Supersede oldPolicy with a newer decision.
    const newPolicy = await service.remember(
      {
        type: "decision",
        title: "Deploy Window Policy v2",
        summary: "No Friday deploys; deploy Monday through Thursday.",
        content: "Updated policy: deploy Mon-Thu only.",
        links: [{ toSlug: oldPolicy.node.slug, predicate: "supersedes" }],
      },
      ctx,
    );
    // 2. Revise companion note so its revisionId changes since receipt.asOf.
    await service.remember(
      {
        slug: companion.node.slug,
        type: "pattern",
        title: "Deploy Checklist",
        summary: "Updated checklist with rollback verification.",
        content: "Verify migrations, canary metrics, and rollback plan.",
      },
      ctx,
    );

    const router = createReceiptsRouter({
      store,
      receiptStore,
      authorizeRequest: async () => auth,
    });

    const replayRes = await router.request(`/v1/receipts/${recalled.receiptId}`);
    assert.equal(replayRes.status, 200);
    const replay = (await replayRes.json()) as NonNullable<Awaited<ReturnType<typeof buildRecallReplay>>>;

    assert.equal(replay.receipt.id, recalled.receiptId);
    assert.ok(replay.nodes.some((n) => n.id === oldPolicy.node.id));
    assert.ok(replay.nodes.some((n) => n.id === companion.node.id));
    assert.ok(replay.edges.length >= 1, "expected connecting edge in replay");

    // Then-vs-Now supersession diff accurately detects oldPolicy was replaced by newPolicy!
    assert.equal(replay.supersededNow.length, 1);
    assert.equal(replay.supersededNow[0]!.nodeId, oldPolicy.node.id);
    assert.equal(replay.supersededNow[0]!.slug, oldPolicy.node.slug);
    assert.equal(replay.supersededNow[0]!.replacedByTitle, newPolicy.node.title);

    // Revision drift accurately detects companion was revised after recall.
    assert.ok(replay.revisedSince?.some((r) => r.nodeId === companion.node.id));

    // List endpoint returns the receipt.
    const listRes = await router.request("/v1/receipts?limit=10");
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { receipts: Array<{ id: string }> };
    assert.equal(listBody.receipts.length, 1);
    assert.equal(listBody.receipts[0]!.id, recalled.receiptId);

    // Unknown receipt returns 404.
    const missingRes = await router.request("/v1/receipts/rcpt_does_not_exist");
    assert.equal(missingRes.status, 404);
  });
});

describe("report_outcome anti-gaming & Laplace utility ranking", () => {
  it("rejects unknown or out-of-receipt node IDs, conflicts, and empty outcomes via POST /v1/outcomes", async () => {
    const store = new InMemoryGraphStore();
    const receiptStore = new InMemoryReceiptStore();
    const service = createTroveService(store, createReceiptAndIdempotencyHooks(receiptStore));
    const auth = makeAuth({ ownerId: "owner-outcomes", actorId: "agent-1" });
    const ctx = { ownerId: auth.ownerId, actorId: auth.actorId };

    const inPack = await service.remember(
      {
        type: "pattern",
        title: "Kubernetes Liveness Probe",
        summary: "Keep liveness probes lightweight.",
        content: "Never query downstream DBs in liveness probes.",
      },
      ctx,
    );
    const outsidePack = await service.remember(
      {
        type: "entity",
        title: "Unrelated Gardening Almanac",
        summary: "Tomatoes prefer full sun.",
        content: "Water deeply twice a week.",
      },
      ctx,
    );

    const recalled = (await service.recall(
      { query: "Kubernetes liveness probe", tokenBudget: 4000, depth: 0, includeEvidence: false },
      ctx,
    )) as RecallResultWithReceipt;
    assert.ok(recalled.receiptId);
    assert.ok(recalled.atoms.some((a) => a.node.id === inPack.node.id));
    assert.ok(!recalled.atoms.some((a) => a.node.id === outsidePack.node.id));

    const router = createReceiptsRouter({
      store,
      receiptStore,
      authorizeRequest: async () => auth,
    });

    // Anti-gaming: node outside the receipt is rejected with 400.
    const forgedRes = await router.request("/v1/outcomes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        receiptId: recalled.receiptId,
        helped: [outsidePack.node.id],
      }),
    });
    assert.equal(forgedRes.status, 400);
    const forgedBody = (await forgedRes.json()) as { error: string; invalidIds: string[] };
    assert.equal(forgedBody.error, "INVALID_OUTCOME_ATOMS");
    assert.deepEqual(forgedBody.invalidIds, [outsidePack.node.id]);

    // Anti-gaming: completely unknown ID is rejected with 400.
    const unknownRes = await router.request("/v1/outcomes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        receiptId: recalled.receiptId,
        misled: ["nonexistent-node-id"],
      }),
    });
    assert.equal(unknownRes.status, 400);

    // Conflict: same atom in both helped and misled is rejected with 400.
    const conflictRes = await router.request("/v1/outcomes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        receiptId: recalled.receiptId,
        helped: [inPack.node.id],
        misled: [inPack.node.slug],
      }),
    });
    assert.equal(conflictRes.status, 400);
    const conflictBody = (await conflictRes.json()) as { error: string };
    assert.equal(conflictBody.error, "CONFLICTING_OUTCOME_ATOMS");

    // Empty outcome rejected with 400.
    const emptyRes = await router.request("/v1/outcomes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ receiptId: recalled.receiptId, helped: [], misled: [] }),
    });
    assert.equal(emptyRes.status, 400);

    // Valid outcome referencing atom by SLUG succeeds and updates receipt status + counts!
    const validRes = await router.request("/v1/outcomes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        receiptId: recalled.receiptId,
        helped: [inPack.node.slug, inPack.node.id], // duplicates deduplicated
        note: "Solved the pod restart loop immediately.",
      }),
    });
    assert.equal(validRes.status, 200);
    const validBody = (await validRes.json()) as {
      outcomeStatus: string;
      updatedCounts: Record<string, { helped: number; misled: number }>;
    };
    assert.equal(validBody.outcomeStatus, "helped");
    assert.deepEqual(validBody.updatedCounts[inPack.node.id], { helped: 1, misled: 0 });

    // Re-submitting by the same actor replaces cleanly without inflating counts.
    const retryRes = await router.request("/v1/outcomes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        receiptId: recalled.receiptId,
        helped: [inPack.node.id],
      }),
    });
    assert.equal(retryRes.status, 200);
    const countsAfterRetry = await receiptStore.getUtilityCounts("owner-outcomes", [inPack.node.id]);
    assert.deepEqual(countsAfterRetry.get(inPack.node.id), { helped: 1, misled: 0 });

    // Cross-owner outcome fails with 404.
    await assert.rejects(
      receiptStore.recordOutcome("other-owner", {
        receiptId: recalled.receiptId!,
        helped: [inPack.node.id],
      }),
      ReceiptNotFoundError,
    );
  });

  it("counts one vote per authenticated caller however many actorIds it claims", async () => {
    const store = new InMemoryGraphStore();
    const receiptStore = new InMemoryReceiptStore();
    const service = createTroveService(store, createReceiptAndIdempotencyHooks(receiptStore));
    const auth = makeAuth({ ownerId: "owner-votes", actorId: "agent-1" });
    const ctx = { ownerId: auth.ownerId, actorId: auth.actorId };
    const note = await service.remember({ title: "Retry budget", summary: "Retry twice, then page." }, ctx);
    const { receiptId } = (await service.recall({ query: "retry budget" }, ctx)) as RecallResultWithReceipt;
    const report = { receiptId: receiptId!, misled: [note.node.id] };

    const server = createTroveMcpServer(store, auth, { receiptStore });
    const client = new Client({ name: "votes", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const viaMcp = await client.callTool({ name: "report_outcome", arguments: { ...report, actorId: "claimed-a" } });
      assert.notEqual(viaMcp.isError, true);
    } finally {
      await client.close();
      await server.close();
    }

    const router = createReceiptsRouter({ store, receiptStore, authorizeRequest: async () => auth });
    const viaHttp = await router.request("/v1/outcomes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...report, actorId: "claimed-b" }),
    });
    assert.equal(viaHttp.status, 200);

    const counts = await receiptStore.getUtilityCounts("owner-votes", [note.node.id]);
    assert.deepEqual(counts.get(note.node.id), { helped: 0, misled: 1 });
  });

  it("applies bounded Laplace utility prior to boost helpful notes and demote misleading notes in performRecall", async () => {
    const store = new InMemoryGraphStore();
    const receiptStore = new InMemoryReceiptStore();
    const ctx = { ownerId: "owner-rank", actorId: "agent-rank" };

    // Two nearly identical notes competing for the same query.
    const noteA = await store.capture(
      {
        type: "pattern",
        title: "Cache Invalidation Strategy Alpha",
        summary: "Cache invalidation strategy using Redis pubsub channels.",
        content: "Cache invalidation strategy using Redis pubsub channels for distributed nodes.",
        evidence: [],
        links: [],
      },
      ctx,
    );
    const noteB = await store.capture(
      {
        type: "pattern",
        title: "Cache Invalidation Strategy Beta",
        summary: "Cache invalidation strategy using Redis keyspace notifications.",
        content: "Cache invalidation strategy using Redis keyspace notifications for distributed nodes.",
        evidence: [],
        links: [],
      },
      ctx,
    );

    const recallInput = {
      query: "cache invalidation strategy redis distributed",
      tokenBudget: 4000,
      depth: 0,
      includeEvidence: false,
    };

    const baseline = await performRecall(store, recallInput, ctx);
    assert.equal(baseline.atoms.length, 2);
    const baselineFirst = baseline.atoms[0]!.node.id;
    const baselineSecond = baseline.atoms[1]!.node.id;
    const baselineFirstScore = baseline.atoms[0]!.score;
    const baselineSecondScore = baseline.atoms[1]!.score;

    // Record outcomes across multiple receipts: second note repeatedly helped, first note repeatedly misled.
    for (let i = 0; i < 6; i += 1) {
      const receiptId = `rcpt_utility_${i}`;
      await receiptStore.saveReceipt({
        id: receiptId,
        ownerId: "owner-rank",
        actorId: `actor-${i}`,
        query: recallInput.query,
        asOf: new Date().toISOString(),
        scope: "mine",
        tokenBudget: 4000,
        atomIds: [noteA.id, noteB.id],
        revisionIds: {},
        edgeIds: [],
        scores: {},
        outcomeStatus: "pending",
        createdAt: new Date().toISOString(),
      });
      await receiptStore.recordOutcome("owner-rank", {
        receiptId,
        actorId: `actor-${i}`,
        helped: [baselineSecond],
        misled: [baselineFirst],
      });
    }

    const utilityCounts = await receiptStore.getUtilityCounts("owner-rank", [noteA.id, noteB.id]);
    assert.deepEqual(utilityCounts.get(baselineSecond), { helped: 6, misled: 0 });
    assert.deepEqual(utilityCounts.get(baselineFirst), { helped: 0, misled: 6 });

    const boosted = await performRecall(store, recallInput, ctx, { utilityCounts });
    assert.equal(boosted.atoms[0]!.node.id, baselineSecond, "helpful note should be promoted to rank 1");
    assert.equal(boosted.atoms[1]!.node.id, baselineFirst, "misleading note should be demoted to rank 2");

    const expectedBoost = computeLaplaceUtilityPrior(6, 0);
    const expectedPenalty = computeLaplaceUtilityPrior(0, 6);
    assert.ok(Math.abs(boosted.atoms[0]!.score - (baselineSecondScore + expectedBoost)) < 1e-9);
    assert.ok(Math.abs(boosted.atoms[1]!.score - (baselineFirstScore + expectedPenalty)) < 1e-9);

    // Also verify reranked path applies the Laplace utility prior when scores tie.
    const reranked = await performRecall(store, recallInput, ctx, {
      reranker: async ({ candidates }) => candidates.map(() => 0.8),
      utilityCounts,
    });
    assert.equal(reranked.atoms[0]!.node.id, baselineSecond);
    assert.equal(reranked.atoms[1]!.node.id, baselineFirst);

    // Also verify lazy `loadUtilityCounts` loader resolves counts for candidate IDs on demand.
    let loadedIds: string[] = [];
    const lazyBoosted = await performRecall(store, recallInput, ctx, {
      loadUtilityCounts: async (ids) => {
        loadedIds = ids;
        return receiptStore.getUtilityCounts("owner-rank", ids);
      },
    });
    assert.ok(loadedIds.includes(noteA.id) && loadedIds.includes(noteB.id));
    assert.equal(lazyBoosted.atoms[0]!.node.id, baselineSecond);
    assert.equal(lazyBoosted.atoms[1]!.node.id, baselineFirst);
  });
});

describe("Migration 047 & PgReceiptStore SQL", () => {
  it("047_recall_receipts_and_outcomes.sql defines all tables, node columns, index, and RLS", () => {
    const sql = readFileSync(
      resolve(process.cwd(), "db/migrations/047_recall_receipts_and_outcomes.sql"),
      "utf8",
    );
    assert.match(sql, /create table if not exists recall_receipt/i);
    assert.match(sql, /create table if not exists recall_outcome/i);
    assert.match(sql, /create table if not exists write_idempotency/i);
    assert.match(sql, /recall_receipt_owner_created_idx/i);
    assert.match(sql, /add column if not exists helped_count int not null default 0/i);
    assert.match(sql, /add column if not exists misled_count int not null default 0/i);
    assert.match(sql, /alter table recall_receipt enable row level security/i);
    assert.match(sql, /alter table recall_outcome enable row level security/i);
    assert.match(sql, /alter table write_idempotency enable row level security/i);
  });

  it("PgReceiptStore issues parameterized queries for receipts, idempotency, utility counts, and anti-gaming outcomes", async () => {
    const queries: Array<{ text: string; params: unknown[] | undefined }> = [];

    const mockClient = {
      async query(text: string, params?: unknown[]) {
        queries.push({ text, params });
        if (/^begin$/i.test(text) || /^commit$/i.test(text) || /^rollback$/i.test(text)) {
          return { rows: [] };
        }
        if (/from recall_receipt/i.test(text)) {
          return {
            rows: [
              {
                id: "rcpt_pg1",
                owner_id: "owner-pg",
                actor_id: "agent-pg",
                query: "pg test",
                as_of: "2026-12-12T00:00:00.000Z",
                scope: "mine",
                token_budget: 2000,
                atom_ids: ["node-1"],
                revision_ids: { "node-1": "rev-1" },
                edge_ids: [],
                scores: { "node-1": 0.9 },
                outcome_status: "pending",
                created_at: "2026-12-12T00:00:00.000Z",
              },
            ],
          };
        }
        if (/from node/i.test(text) && /slug/i.test(text)) {
          return { rows: [{ id: "node-1", slug: "node-one" }] };
        }
        if (/from recall_outcome/i.test(text) && /for update/i.test(text)) {
          return { rows: [] };
        }
        if (/insert into recall_outcome/i.test(text)) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000001",
                owner_id: "owner-pg",
                receipt_id: "rcpt_pg1",
                actor_id: "agent-pg",
                helped_node_ids: ["node-1"],
                misled_node_ids: [],
                note: null,
                created_at: "2026-12-12T00:01:00.000Z",
              },
            ],
          };
        }
        if (/update node/i.test(text)) {
          return { rows: [{ id: "node-1", helped_count: 1, misled_count: 0 }] };
        }
        if (/cardinality\(helped_node_ids\)/i.test(text)) {
          return { rows: [{ helped_total: 1, misled_total: 0 }] };
        }
        return { rows: [] };
      },
      release() {},
    };

    const mockPool = {
      async query(text: string, params?: unknown[]) {
        queries.push({ text, params });
        if (/from node/i.test(text) && /helped_count/i.test(text)) {
          return { rows: [{ id: "node-1", helped_count: 3, misled_count: 1 }] };
        }
        if (/from write_idempotency/i.test(text)) {
          return { rows: [{ response: { ok: true, id: "cached-1" } }] };
        }
        return { rows: [] };
      },
      async connect() {
        return mockClient as unknown as pg.PoolClient;
      },
    };

    const pgStore = new PgReceiptStore(mockPool as unknown as pg.Pool);

    // Valid slug outcome resolves via node table and commits transaction.
    const outcomeRes = await pgStore.recordOutcome("owner-pg", {
      receiptId: "rcpt_pg1",
      actorId: "agent-pg",
      helped: ["node-one"],
    });
    assert.equal(outcomeRes.outcomeStatus, "helped");
    assert.deepEqual(outcomeRes.updatedCounts["node-1"], { helped: 1, misled: 0 });
    assert.ok(queries.some((q) => /^commit$/i.test(q.text)));

    // Unknown node rolls back transaction with OutcomeValidationError.
    await assert.rejects(
      pgStore.recordOutcome("owner-pg", {
        receiptId: "rcpt_pg1",
        actorId: "agent-pg",
        helped: ["forged-node"],
      }),
      OutcomeValidationError,
    );
    assert.ok(queries.some((q) => /^rollback$/i.test(q.text)));

    // Utility counts & idempotency lookup work cleanly.
    const counts = await pgStore.getUtilityCounts("owner-pg", ["node-1"]);
    assert.deepEqual(counts.get("node-1"), { helped: 3, misled: 1 });

    const cached = await pgStore.getIdempotentResult<{ ok: boolean; id: string }>(
      "owner-pg",
      "remember",
      "k1",
    );
    assert.deepEqual(cached, { ok: true, id: "cached-1" });
  });
});
