import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GraphEdge, GraphNode } from "../src/contracts.js";
import type { GraphLintFinding } from "../src/graphCore.js";
import { classifyGraphVitality, summarizeVitality } from "../src/vitality.js";

let seq = 0;
function makeNode(overrides: Partial<GraphNode> = {}): GraphNode {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  return {
    id,
    type: "claim",
    slug: `node-${seq}`,
    title: `Node ${seq}`,
    summary: null,
    content: null,
    revisionId: id,
    updatedAt: "2026-11-10T00:00:00.000Z",
    accessCount: 0,
    lastAccessedAt: null,
    ...overrides,
  };
}

function makeEdge(
  from: GraphNode,
  to: GraphNode,
  predicate = "relates_to",
  overrides: Partial<GraphEdge> = {},
): GraphEdge {
  seq += 1;
  return {
    id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    fromNodeId: from.id,
    toNodeId: to.id,
    predicate,
    weight: 1,
    recordedAt: "2026-11-10T00:00:00.000Z",
    validFrom: "2026-11-10T00:00:00.000Z",
    validUntil: null,
    expiredAt: null,
    invalidatedBy: null,
    invalidationReason: null,
    ...overrides,
  };
}

describe("atom vitality engine", () => {
  const now = new Date("2026-11-12T12:00:00.000Z");

  it("classifies thriving, steady, fading, contested, and superseded nodes deterministically", () => {
    const thriving = makeNode({
      title: "Active API architecture",
      slug: "active-api",
      type: "project",
      accessCount: 9,
      lastAccessedAt: "2026-11-12T06:00:00.000Z",
      updatedAt: "2026-11-11T00:00:00.000Z",
    });
    const steady = makeNode({
      title: "Fresh deployment note",
      slug: "fresh-deploy",
      accessCount: 0,
      lastAccessedAt: null,
      updatedAt: "2026-11-11T12:00:00.000Z",
    });
    const fading = makeNode({
      title: "Legacy billing script",
      slug: "legacy-billing",
      accessCount: 0,
      lastAccessedAt: null,
      updatedAt: "2026-09-01T00:00:00.000Z",
    });
    const contested = makeNode({
      title: "Retry policy draft",
      slug: "retry-policy",
      accessCount: 4,
      lastAccessedAt: "2026-11-12T00:00:00.000Z",
      updatedAt: "2026-11-10T00:00:00.000Z",
    });
    const oldRule = makeNode({
      title: "Old pricing tier",
      slug: "old-pricing",
      accessCount: 25,
      lastAccessedAt: "2026-11-12T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });

    const edges: GraphEdge[] = [
      makeEdge(steady, thriving, "part_of"),
      makeEdge(contested, thriving, "part_of"),
      makeEdge(thriving, oldRule, "supersedes", { recordedAt: "2026-11-10T00:00:00.000Z" }),
    ];

    const findings: GraphLintFinding[] = [
      {
        severity: "warning",
        code: "reconcile_contradiction",
        entityTable: "node",
        entityId: contested.id,
        message: 'Reconciliation judged "Retry policy draft" in contradiction with "Active API architecture".',
      },
    ];

    const { byNodeId, summary } = classifyGraphVitality(
      [thriving, steady, fading, contested, oldRule],
      edges,
      findings,
      now,
    );

    assert.equal(byNodeId.get(thriving.id)?.state, "thriving");
    assert.ok((byNodeId.get(thriving.id)?.vitalityScore ?? 0) >= 0.65);

    assert.equal(byNodeId.get(steady.id)?.state, "steady");

    assert.equal(byNodeId.get(fading.id)?.state, "fading");
    assert.ok((byNodeId.get(fading.id)?.vitalityScore ?? 1) < 0.25);

    assert.equal(byNodeId.get(contested.id)?.state, "contested");
    assert.match(byNodeId.get(contested.id)?.reason ?? "", /contradict/i);

    assert.equal(byNodeId.get(oldRule.id)?.state, "superseded");
    assert.match(byNodeId.get(oldRule.id)?.reason ?? "", /Active API architecture/);

    assert.deepEqual(summary.counts, {
      thriving: 1,
      steady: 1,
      fading: 1,
      contested: 1,
      superseded: 1,
    });
    assert.equal(summary.attention[0]?.nodeId, contested.id);
    assert.equal(summary.attention[0]?.kind, "contradiction");
  });

  it("prioritizes contradictions above fading hubs and ignores view nodes", () => {
    const fadingHub = makeNode({
      type: "project",
      title: "Payments v1",
      slug: "payments-v1",
      updatedAt: "2026-08-01T00:00:00.000Z",
      lastAccessedAt: "2026-08-05T00:00:00.000Z",
      accessCount: 2,
    });
    const leaf1 = makeNode({ title: "Leaf 1", updatedAt: "2026-11-11T00:00:00.000Z" });
    const leaf2 = makeNode({ title: "Leaf 2", updatedAt: "2026-11-11T00:00:00.000Z" });
    const leaf3 = makeNode({ title: "Leaf 3", updatedAt: "2026-11-11T00:00:00.000Z" });
    const viewNode = makeNode({ type: "view", title: "Saved view" });

    const edges = [
      makeEdge(leaf1, fadingHub, "part_of"),
      makeEdge(leaf2, fadingHub, "part_of"),
      makeEdge(leaf3, fadingHub, "part_of"),
    ];

    const findings: GraphLintFinding[] = [
      {
        severity: "warning",
        code: "reconcile_contradiction",
        entityTable: "node",
        entityId: leaf1.id,
        message: "Contradiction on Leaf 1.",
      },
      {
        severity: "warning",
        code: "weak_evidence",
        entityTable: "node",
        entityId: leaf2.id,
        message: "Weak citation on Leaf 2.",
      },
    ];

    const summary = summarizeVitality([fadingHub, leaf1, leaf2, leaf3, viewNode], edges, findings, now);
    const totalCounted =
      summary.counts.thriving +
      summary.counts.steady +
      summary.counts.fading +
      summary.counts.contested +
      summary.counts.superseded;
    assert.equal(totalCounted, 4, "view nodes must be excluded from vitality counts");
    assert.deepEqual(
      summary.attention.map((item) => item.kind),
      ["contradiction", "weak_evidence", "fading_hub"],
    );
    assert.equal(summary.attention[2]?.nodeId, fadingHub.id);
  });

  it("does not mark a node superseded if it was revised after the supersedes edge", () => {
    const newer = makeNode({ title: "Newer", updatedAt: "2026-11-01T00:00:00.000Z" });
    const revived = makeNode({ title: "Revived", updatedAt: "2026-11-12T00:00:00.000Z" });
    const edge = makeEdge(newer, revived, "supersedes", { recordedAt: "2026-11-05T00:00:00.000Z" });
    const findings: GraphLintFinding[] = [
      {
        severity: "warning",
        code: "revised_after_superseded",
        entityTable: "edge",
        entityId: edge.id,
        message: '"Revived" was revised after "Newer" superseded it.',
      },
    ];
    const { byNodeId } = classifyGraphVitality([newer, revived], [edge], findings, now);
    assert.equal(byNodeId.get(revived.id)?.state, "contested");
  });
});
