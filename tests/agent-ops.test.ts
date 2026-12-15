import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { remember, forget, readAny } from "../src/agentOps.js";
import { suiteStore, closeStore, isolateDatabase } from "./helpers.js";

await isolateDatabase("agent_ops");

describe("agent ops", () => {
  const { store, context, stamp } = suiteStore("agent-ops");
  const title = `Agent ops smoke fact ${stamp}`;
  let nodeId: string;
  let firstRevisionId: string | undefined;
  let secondSlug: string;

  after(async () => {
    await closeStore(store);
  });

  it("remember creates a node when nothing matches", async () => {
    const first = await remember(store, {
      title,
      type: "claim",
      summary: "Trove agent-ops smoke: the widget port is 9191.",
      content: "The widget service listens on port 9191.",
      evidence: [],
      links: [],
    }, context);
    assert.equal(first.action, "created");
    nodeId = first.node.id;
    firstRevisionId = first.node.revisionId;
  });

  it("remember with the same title updates and mints a new revision", async () => {
    const second = await remember(store, {
      title,
      type: "claim",
      summary: "Trove agent-ops smoke: the widget port moved to 9292.",
      content: "The widget service listens on port 9292 after the migration.",
      evidence: [],
      links: [],
    }, context);
    assert.equal(second.action, "updated");
    assert.equal(second.node.id, nodeId, "update must target the existing node");
    assert.notEqual(second.node.revisionId, firstRevisionId, "update must mint a new revision");
    assert.equal(second.node.accessCount, 0, "remember's dedupe/revise reads must not bump accessCount");
    assert.equal(second.node.lastAccessedAt, null, "remember's dedupe/revise reads must not stamp lastAccessedAt");
    secondSlug = second.node.slug;
  });

  it("an explicit slug target forces an in-place update", async () => {
    const forced = await remember(store, {
      slug: secondSlug,
      title,
      type: "claim",
      summary: "Trove agent-ops smoke: widget port confirmed 9292.",
      evidence: [],
      links: [],
    }, context);
    assert.equal(forced.action, "updated");
    assert.equal(forced.node.id, nodeId, "slug-targeted remember must update in place");
  });

  it("a near-but-not-exact title creates and reports the scored similar node", async () => {
    const near = await remember(store, {
      title: `Smoke fact ${stamp}`,
      type: "claim",
      summary: "A related but distinct fact.",
      evidence: [],
      links: [],
    }, context);
    assert.equal(near.action, "created", "non-exact title must create, not merge");
    assert.notEqual(near.node.id, nodeId);
    const hit = near.similar.find((s) => s.slug === secondSlug);
    assert.ok(hit, "similar hits must surface the near-match");
    assert.equal(typeof hit.score, "number", "similar entries must carry a score");
    assert.ok(hit.score > 0.25, `near-twin score must clear the 0.25 floor, got ${hit.score}`);
  });

  it("grep finds nodes and source text lexically", async () => {
    const ingested = await store.ingest({
      kind: "agent_note",
      title: `Agent ops grep source ${stamp}`,
      contentText: `Deploy notes.\n\nThe rollback flag is TROVE_ROLLBACK_${stamp} and nothing else mentions it.`,
      metadata: {},
    }, context);

    const grepHits = await store.grep({ pattern: `TROVE_ROLLBACK_${stamp}`, scope: "all", caseSensitive: false, limit: 20 });
    assert.ok(
      grepHits.matches.some((m) => m.kind === "source" && m.sourceId === ingested.source.id),
      "grep must find the source text unit",
    );

    const nodeGrep = await store.grep({ pattern: "widget service listens on port 9292", scope: "nodes", caseSensitive: false, limit: 20 });
    assert.ok(
      nodeGrep.matches.some((m) => m.kind === "node" && m.nodeId === nodeId),
      "grep must find node content",
    );
    assert.ok(
      nodeGrep.matches.every((m) => typeof m.excerpt === "string" && m.excerpt.length > 0),
      "grep matches must carry excerpts",
    );
  });

  it("grep supports regex and falls back to literal for invalid patterns", async () => {
    const regexGrep = await store.grep({ pattern: `port 9[0-9]{3}`, scope: "nodes", caseSensitive: false, limit: 20 });
    assert.ok(regexGrep.matches.some((m) => m.nodeId === nodeId), "regex grep must match");
    const literalGrep = await store.grep({ pattern: "port 9292 (", scope: "nodes", caseSensitive: false, limit: 20 });
    assert.ok(Array.isArray(literalGrep.matches), "invalid regex must not throw; falls back to literal");
  });

  it("connect + forget preview with dryRun and retire on apply", async () => {
    const other = await remember(store, {
      title: `Agent ops smoke neighbor ${stamp}`,
      type: "claim",
      summary: "Neighbor node for forget smoke.",
      evidence: [],
      links: [],
    }, context);
    const edge = await store.link({
      fromNodeId: nodeId,
      toNodeId: other.node.id,
      predicate: "relates_to",
      weight: 1,
    }, context);
    assert.ok(edge, "link must create an edge");

    const preview = await forget(store, { query: title, dryRun: true }, context);
    assert.equal(preview.dryRun, true, "query forget defaults to dry run");
    assert.ok(preview.edges.some((e) => e.edgeId === edge.id), "dry run must list the candidate edge");
    assert.equal(preview.retired, 0, "dry run must not retire anything");

    const applied = await forget(store, { edgeIds: [edge.id] }, context);
    assert.equal(applied.dryRun, false, "explicit edgeIds default to applying");
    assert.equal(applied.retired, 1, "expected exactly one retired edge");

    const active = await store.neighborhood({ nodeId, depth: 1, includeExpired: false });
    assert.ok(!active.edges.some((e) => e.id === edge.id), "retired edge must leave the active neighborhood");
    const withExpired = await store.neighborhood({ nodeId, depth: 1, includeExpired: true });
    assert.ok(withExpired.edges.some((e) => e.id === edge.id), "retired edge must remain in history");
  });

  it("forget with nodeIds tombstones the node out of read, grep, and recall", async () => {
    const marker = `FORGETSMOKE_${stamp}`;
    const node = await store.capture({
      title: `Retire me ${marker}`,
      type: "claim",
      summary: "This belief is about to be retired.",
      content: `Retired belief body ${marker}.`,
      evidence: [],
      links: [],
    }, context);

    const preview = await forget(store, { nodeIds: [node.id], dryRun: true }, context);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.tombstoned, 0, "dry run must not tombstone");
    assert.ok(preview.nodes.some((target) => target.nodeId === node.id), "dry run must preview the targeted node");
    assert.ok(await store.read({ nodeId: node.id }, context), "dry run must leave the node readable");

    const applied = await forget(store, { nodeIds: [node.id] }, context);
    assert.equal(applied.dryRun, false);
    assert.equal(applied.tombstoned, 1, "exactly one node must be tombstoned");
    assert.ok(applied.nodes.some((target) => target.nodeId === node.id));

    assert.equal(await store.read({ nodeId: node.id }, context), null, "tombstoned node must leave read");
    const grepHits = await store.grep({ pattern: marker, scope: "nodes", caseSensitive: false, limit: 20 }, context);
    assert.ok(!grepHits.matches.some((match) => match.nodeId === node.id), "tombstoned node must leave grep");
    const recalled = await store.recall({ query: marker, tokenBudget: 2000 }, context);
    assert.ok(!recalled.atoms.some((atom) => atom.node.id === node.id), "tombstoned node must leave recall");
  });

  it("forget resolves slugs, errors hard on unknown slugs, and keeps edge-only behavior", async () => {
    const marker = `FORGETSLUG_${stamp}`;
    const bySlug = await store.capture({
      title: `Slug target ${marker}`,
      type: "claim",
      summary: "Retired via slug.",
      content: `Slug target body ${marker}.`,
      evidence: [],
      links: [],
    }, context);

    const applied = await forget(store, { slugs: [bySlug.slug] }, context);
    assert.equal(applied.tombstoned, 1);
    assert.ok(applied.nodes.some((target) => target.nodeId === bySlug.id));
    assert.equal(await store.read({ nodeId: bySlug.id }, context), null, "slug-targeted node must be tombstoned");

    await assert.rejects(
      () => forget(store, { slugs: [`no-such-slug-${stamp}`] }, context),
      /no node with slug/,
      "unknown slug must be a hard error",
    );

    // Edge-only forget is unchanged: retires the edge, touches no node.
    const from = await store.capture({
      title: `Edge source ${marker}`,
      type: "claim",
      summary: "Edge-only forget source.",
      evidence: [],
      links: [],
    }, context);
    const to = await store.capture({
      title: `Edge target ${marker}`,
      type: "claim",
      summary: "Edge-only forget target.",
      evidence: [],
      links: [],
    }, context);
    const edge = await store.link({ fromNodeId: from.id, toNodeId: to.id, predicate: "relates_to", weight: 1 }, context);
    assert.ok(edge, "link must create an edge");

    const retired = await forget(store, { edgeIds: [edge.id] }, context);
    assert.equal(retired.retired, 1, "exactly one edge must be retired");
    assert.equal(retired.tombstoned, 0, "edge-only forget must not tombstone nodes");
    assert.equal(retired.nodes.length, 0);
    assert.ok(await store.read({ nodeId: from.id }, context), "edge-only forget leaves nodes readable");
  });

  it("readAny dispatches to node by slug and source by id, null for unknown", async () => {
    const ingested = await store.ingest({
      kind: "agent_note",
      title: `Agent ops read source ${stamp}`,
      contentText: "A source used to check readAny id dispatch.",
      metadata: {},
    }, context);

    const readNode = await readAny(store, { slug: secondSlug });
    assert.ok(readNode && readNode.kind === "node" && readNode.node?.id === nodeId, "readAny must resolve nodes by slug");
    const readSource = await readAny(store, { id: ingested.source.id });
    assert.ok(
      readSource && readSource.kind === "source" && readSource.source?.id === ingested.source.id,
      "readAny must fall through to sources by id",
    );
    const readMissing = await readAny(store, { id: "00000000-0000-0000-0000-000000000000" });
    assert.equal(readMissing, null, "readAny must return null for unknown ids");
  });

  it("remember reports unresolvable evidence refs in evidenceRejected instead of dropping them silently", async () => {
    const ingested = await store.ingest({
      kind: "agent_note",
      title: `Agent ops evidence source ${stamp}`,
      contentText: "A source with one real text unit for citation.",
      metadata: {},
    }, context);
    const realUnit = ingested.textUnits[0];
    assert.ok(realUnit, "ingest must produce at least one text unit");

    const bogusUnitId = "00000000-0000-0000-0000-000000000000";
    const created = await remember(store, {
      title: `Agent ops evidence-loud fact ${stamp}`,
      type: "claim",
      summary: "One valid citation, one dangling citation.",
      evidence: [
        { sourceId: ingested.source.id, textUnitId: realUnit.id },
        { sourceId: ingested.source.id, textUnitId: bogusUnitId },
      ],
      links: [],
    }, context);
    assert.equal(created.action, "created", "the write must still land when one citation is bogus");
    assert.equal(created.evidenceRejected?.length, 1, "exactly the bogus ref must be reported");
    assert.equal(created.evidenceRejected?.[0]?.textUnitId, bogusUnitId);
    assert.ok(created.evidenceRejected?.[0]?.reason.includes("unknown"), "the reason must say what failed");

    // The valid ref attached and is visible through read.
    const read = await store.read({ nodeId: created.node.id }, context, { trackAccess: false });
    assert.ok(read?.evidence.some((unit) => unit.id === realUnit.id), "the valid citation must annotate the node");

    // Revise path: same loud behavior.
    const revised = await remember(store, {
      title: `Agent ops evidence-loud fact ${stamp}`,
      type: "claim",
      summary: "Revised with a dangling citation.",
      evidence: [{ textUnitId: bogusUnitId }],
      links: [],
    }, context);
    assert.equal(revised.action, "updated");
    assert.equal(revised.evidenceRejected?.length, 1);
    assert.equal(revised.evidenceRejected?.[0]?.textUnitId, bogusUnitId);
  });
});
