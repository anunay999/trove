import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assembleCleanupNoteCandidates,
  deleteCleanupSources,
  discoverCleanupCandidates,
  personalCleanupContext,
  retireCleanupNotes,
} from "../src/cleanup.js";
import { BillingStore } from "../src/billingStore.js";
import { PgGraphStore } from "../src/pgStore.js";
import { closeStore, hasPostgres, isolateDatabase, suiteStore } from "./helpers.js";

await isolateDatabase("cleanup");

describe("cleanup candidate assembly (pure)", () => {
  it("prioritizes superseded -> duplicate -> unused, deduplicates, and uses plain human reasons", () => {
    const nowMs = Date.parse("2026-12-20T00:00:00Z");
    const result = assembleCleanupNoteCandidates({
      nowMs,
      superseded: [
        {
          nodeId: "n-old",
          slug: "old-auth",
          title: "Old auth policy",
          updatedAt: "2026-10-01T00:00:00Z",
          accessCount: 0,
          byTitle: "New auth policy",
        },
      ],
      duplicates: [
        {
          nodeId: "n-old", // already listed as superseded; must not duplicate
          slug: "old-auth",
          title: "Old auth policy",
          updatedAt: "2026-10-01T00:00:00Z",
          accessCount: 0,
          otherTitle: "Another auth policy",
          source: "reconcile",
        },
        {
          nodeId: "n-dup-reconcile",
          slug: "redis-cache",
          title: "Redis cache rules",
          updatedAt: "2026-11-15T00:00:00Z",
          accessCount: 0,
          otherTitle: "Redis caching strategy",
          source: "reconcile",
        },
        {
          nodeId: "n-dup-title",
          slug: "deploy-checklist-2",
          title: "Deploy checklist",
          updatedAt: "2026-11-10T00:00:00Z",
          accessCount: 0,
          otherTitle: "Deploy checklist",
          source: "title",
        },
      ],
      unused: [
        {
          nodeId: "n-fresh-low",
          slug: "fresh-low",
          title: "Fresh unused note",
          updatedAt: "2026-12-18T00:00:00Z", // < 14 days
          accessCount: 0,
          degree: 0,
        },
        {
          nodeId: "n-stale-high",
          slug: "stale-high",
          title: "Stale connected note",
          updatedAt: "2026-11-01T00:00:00Z", // > 14 days
          accessCount: 0,
          degree: 3,
        },
        {
          nodeId: "n-stale-orphan",
          slug: "stale-orphan",
          title: "Stale orphan note",
          updatedAt: "2026-11-20T00:00:00Z", // > 14 days, lower degree wins
          accessCount: 0,
          degree: 0,
        },
      ],
    });

    assert.deepEqual(
      result.map((item) => [item.nodeId, item.category]),
      [
        ["n-old", "superseded"],
        ["n-dup-reconcile", "duplicate"],
        ["n-dup-title", "duplicate"],
        ["n-stale-orphan", "unused"],
        ["n-stale-high", "unused"],
        ["n-fresh-low", "unused"],
      ],
    );
    assert.equal(result[0]?.reason, 'Replaced by "New auth policy"');
    assert.equal(result[1]?.reason, 'Possible duplicate of "Redis caching strategy"');
    assert.equal(result[2]?.reason, "Shares title with a newer note");
    assert.equal(result[3]?.reason, "Never used");
  });

  it("strips sharedOwnerIds in personalCleanupContext so team spaces are never touched", () => {
    const personal = personalCleanupContext({
      actorId: "u1",
      ownerId: "space-personal",
      sharedOwnerIds: ["space-team"],
    });
    assert.equal(personal?.ownerId, "space-personal");
    assert.equal(personal?.sharedOwnerIds, undefined);
  });
});

describe("cleanup discovery, note retirement, and source deletion", () => {
  const { store, context, stamp } = suiteStore("cleanup");

  after(async () => {
    await closeStore(store);
  });

  it("discovers superseded, duplicate, unused notes and largest sources with accurate citation counts", async () => {
    const bigBody = `Large architecture dump ${stamp}\n` + "a".repeat(8_000);
    const smallBody = `Small memo ${stamp}\nShort body with exact quote for citation.`;

    const bigIngest = await store.ingest({
      kind: "markdown_page",
      title: `Large dump ${stamp}`,
      contentText: bigBody,
      metadata: {},
    }, context);
    const smallIngest = await store.ingest({
      kind: "markdown_page",
      title: `Small memo ${stamp}`,
      contentText: smallBody,
      metadata: {},
    }, context);

    const oldBelief = await store.capture({
      title: `Old deploy host ${stamp}`,
      type: "decision",
      summary: "We deploy on Heroku.",
      evidence: [],
      links: [],
    }, context);

    const newBelief = await store.capture({
      title: `Current deploy host ${stamp}`,
      type: "decision",
      summary: "We moved from Heroku to Railway.",
      evidence: smallIngest.textUnits[0] ? [{ textUnitId: smallIngest.textUnits[0].id, selector: {} }] : [],
      links: [{ toSlug: oldBelief.slug, predicate: "supersedes" }],
    }, context);

    // Mark newBelief as accessed so it is NOT classified as unused.
    await store.read({ nodeId: newBelief.id }, context);
    await store.flushActivation();

    const dupeOriginal = await store.capture({
      title: `Shared title ${stamp}`,
      type: "claim",
      summary: "Primary note.",
      evidence: [],
      links: [],
    }, context);
    await store.read({ nodeId: dupeOriginal.id }, context);
    await store.flushActivation();

    const dupeCopy = await store.capture({
      title: `Shared title ${stamp}`,
      type: "claim",
      summary: "Duplicate copy.",
      evidence: [],
      links: [],
    }, context);

    const reconcileTarget = await store.capture({
      title: `Reconcile duplicate ${stamp}`,
      type: "claim",
      summary: "Flagged by reconcile.",
      evidence: [],
      links: [],
    }, context);
    await store.recordReconcileFlags({
      nodeId: reconcileTarget.id,
      flags: [{ code: "possible_duplicate", otherNodeId: dupeOriginal.id, detail: "Same claim" }],
    }, context);

    const unusedNote = await store.capture({
      title: `Unused orphan ${stamp}`,
      type: "claim",
      summary: "Never accessed.",
      evidence: [],
      links: [],
    }, context);

    const candidates = await discoverCleanupCandidates(store, context);
    assert.ok(candidates.totals.liveNotes >= 6);
    assert.ok(candidates.totals.importedBytes >= Buffer.byteLength(bigBody, "utf8") + Buffer.byteLength(smallBody, "utf8"));

    const byId = new Map(candidates.notes.map((item) => [item.nodeId, item]));
    assert.equal(byId.get(oldBelief.id)?.category, "superseded");
    assert.match(byId.get(oldBelief.id)?.reason ?? "", /Replaced by/);
    assert.equal(byId.get(dupeCopy.id)?.category, "duplicate");
    assert.equal(byId.get(reconcileTarget.id)?.category, "duplicate");
    assert.equal(byId.get(unusedNote.id)?.category, "unused");
    assert.equal(byId.has(newBelief.id), false, "accessed non-duplicate non-superseded note should not be suggested");

    // Sources sorted largest first with exact citation counts.
    const bigSource = candidates.sources.find((s) => s.sourceId === bigIngest.source.id);
    const smallSource = candidates.sources.find((s) => s.sourceId === smallIngest.source.id);
    assert.ok(bigSource, "large source should appear in candidates");
    assert.ok(smallSource, "small source should appear in candidates");
    assert.equal(bigSource.bytes, Buffer.byteLength(bigBody, "utf8"));
    assert.equal(bigSource.citedByCount, 0);
    assert.equal(smallSource.bytes, Buffer.byteLength(smallBody, "utf8"));
    assert.equal(smallSource.citedByCount, 1);
    assert.ok(
      candidates.sources.indexOf(bigSource) < candidates.sources.indexOf(smallSource),
      "sources must be sorted largest bytes first",
    );

    // Batch soft-retire notes via forget(); skips unknown/bad IDs cleanly.
    const retired = await retireCleanupNotes(
      store,
      [oldBelief.id, dupeCopy.id, "00000000-0000-0000-0000-000000000000", "not-a-uuid"],
      context,
    );
    assert.equal(retired.retired, 2);
    assert.equal(retired.skipped, 2);

    // Soft-retired notes disappear from reads and cleanup candidates, while staying restorable.
    assert.equal(await store.read({ nodeId: oldBelief.id }, context, { trackAccess: false }), null);
    const afterRetire = await discoverCleanupCandidates(store, context);
    assert.equal(afterRetire.totals.liveNotes, candidates.totals.liveNotes - 2);
    assert.equal(afterRetire.notes.some((n) => n.nodeId === oldBelief.id), false);

    // Hard-delete BOTH uncited and cited sources in strict FK order; citing note must survive.
    const deleted = await deleteCleanupSources(
      store,
      [bigIngest.source.id, smallIngest.source.id, "not-a-uuid"],
      context,
    );
    assert.equal(deleted.deleted, 2);
    assert.equal(
      deleted.freedBytes,
      Buffer.byteLength(bigBody, "utf8") + Buffer.byteLength(smallBody, "utf8"),
    );
    assert.equal(await store.readSource({ sourceId: bigIngest.source.id }, context), null);
    assert.equal(await store.readSource({ sourceId: smallIngest.source.id }, context), null);

    // The live note that cited smallSource remains readable (its citation was detached, note intact).
    const surviving = await store.read({ nodeId: newBelief.id }, context, { trackAccess: false });
    assert.ok(surviving, "live note citing a deleted source must remain readable");

    const afterDelete = await discoverCleanupCandidates(store, context);
    assert.equal(
      afterDelete.totals.importedBytes,
      candidates.totals.importedBytes - deleted.freedBytes,
    );
  });

  it("invalidates BillingStore usage caches immediately on cleanup (Postgres)", async (t) => {
    if (!hasPostgres() || !(store instanceof PgGraphStore)) {
      t.skip("BillingStore requires Postgres");
      return;
    }

    const pool = store.getPool();
    const billingStore = new BillingStore({ connectionString: process.env.DATABASE_URL!, pool });

    // Create an isolated app_user to own test rows.
    const userRes = await pool.query(
      `insert into app_user (clerk_user_id, email, role, status)
       values ($1, $2, 'member', 'active')
       returning id`,
      [`clerk_cleanup_${stamp}`, `cleanup_${stamp}@example.com`],
    );
    const ownerId = String(userRes.rows[0].id);
    const ownerCtx = { ...context, ownerId };

    const ingested = await store.ingest({
      kind: "markdown_page",
      title: `Cached import ${stamp}`,
      contentText: "x".repeat(4096),
      metadata: {},
    }, ownerCtx);
    const note = await store.capture({
      title: `Cached note ${stamp}`,
      type: "claim",
      summary: "Will be retired.",
      evidence: [],
      links: [],
    }, ownerCtx);

    // Warm BillingStore's 60s caches.
    assert.equal(await billingStore.liveNotes(ownerId), 1);
    assert.equal(await billingStore.importedBytes(ownerId), 4096);

    // Retire note + delete source, then invalidate cache — next non-fresh reads must drop immediately!
    const r = await retireCleanupNotes(store, [note.id], ownerCtx);
    assert.equal(r.retired, 1);
    const d = await deleteCleanupSources(store, [ingested.source.id], ownerCtx);
    assert.equal(d.deleted, 1);
    assert.equal(d.freedBytes, 4096);

    billingStore.invalidateUsage(ownerId);
    assert.equal(await billingStore.liveNotes(ownerId), 0);
    assert.equal(await billingStore.importedBytes(ownerId), 0);
  });
});
