import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { connect, ingest, remember } from "../src/agentOps.js";
import { rememberInputSchema, type GraphEdge, type GraphNode } from "../src/contracts.js";
import {
  CANONICAL_PREDICATES,
  evaluateConnectGuardrails,
  evaluatePredicateHygiene,
  evaluateRememberGuardrails,
  GIANT_CONTENT_CHARS,
  suggestHubs,
  trigramSimilarity,
  UNCITED_CLAIM_HINT,
} from "../src/writeGuardrails.js";
import { closeStore, isolateDatabase, suiteStore } from "./helpers.js";

await isolateDatabase("write_guardrails");

function makeNode(overrides: Partial<GraphNode> & Pick<GraphNode, "id" | "type" | "slug" | "title">): GraphNode {
  return {
    summary: null,
    content: null,
    revisionId: "00000000-0000-0000-0000-000000000001",
    updatedAt: "2026-01-01T00:00:00.000Z",
    accessCount: 0,
    lastAccessedAt: null,
    ...overrides,
  };
}

function makeEdge(overrides: Partial<GraphEdge> & Pick<GraphEdge, "id" | "fromNodeId" | "toNodeId" | "predicate">): GraphEdge {
  return {
    weight: 1,
    recordedAt: "2026-01-02T00:00:00.000Z",
    validFrom: "2026-01-02T00:00:00.000Z",
    validUntil: null,
    expiredAt: null,
    invalidatedBy: null,
    invalidationReason: null,
    ...overrides,
  };
}

describe("write guardrails (pure evaluator)", () => {
  it("rememberInputSchema accepts optional inferred boolean", () => {
    const withTrue = rememberInputSchema.parse({ title: "T", summary: "S", inferred: true });
    assert.equal(withTrue.inferred, true);
    const withFalse = rememberInputSchema.parse({ title: "T", summary: "S", inferred: false });
    assert.equal(withFalse.inferred, false);
    const omitted = rememberInputSchema.parse({ title: "T", summary: "S" });
    assert.equal(omitted.inferred, undefined);
  });

  it("suggestHubs ranks by lexical overlap first, then top degree, excluding superseded hubs and non-hubs", () => {
    const billingHub = makeNode({
      id: "hub-billing",
      type: "domain",
      slug: "billing-domain",
      title: "Billing & Invoices",
      summary: "Stripe webhook handling and subscription charges",
    });
    const infraHub = makeNode({
      id: "hub-infra",
      type: "infrastructure",
      slug: "prod-k8s",
      title: "Production Kubernetes",
      summary: "Cluster scaling and deployments",
    });
    const authHub = makeNode({
      id: "hub-auth",
      type: "project",
      slug: "auth-service",
      title: "Auth Service",
      summary: "OAuth tokens and sessions",
    });
    const oldHub = makeNode({
      id: "hub-old",
      type: "domain",
      slug: "legacy-billing",
      title: "Billing Legacy",
      summary: "Old billing pipeline",
    });
    const factNode = makeNode({
      id: "fact-1",
      type: "claim",
      slug: "stripe-retry-fact",
      title: "Stripe billing retries",
      summary: "Fact node should never be suggested as a hub",
    });
    const extra1 = makeNode({ id: "n1", type: "claim", slug: "n1", title: "N1" });
    const extra2 = makeNode({ id: "n2", type: "claim", slug: "n2", title: "N2" });

    const edges: GraphEdge[] = [
      // prod-k8s has highest degree (2)
      makeEdge({ id: "e1", fromNodeId: "n1", toNodeId: "hub-infra", predicate: "part_of" }),
      makeEdge({ id: "e2", fromNodeId: "n2", toNodeId: "hub-infra", predicate: "part_of" }),
      // auth-service has degree 1
      makeEdge({ id: "e3", fromNodeId: "n1", toNodeId: "hub-auth", predicate: "part_of" }),
      // billing-domain supersedes legacy-billing
      makeEdge({ id: "e4", fromNodeId: "hub-billing", toNodeId: "hub-old", predicate: "supersedes" }),
    ];

    const snapshot = { nodes: [billingHub, infraHub, authHub, oldHub, factNode, extra1, extra2], edges };

    const matched = suggestHubs(snapshot, "Stripe billing webhook retries", { limit: 3 });
    assert.equal(matched.length, 3);
    assert.equal(matched[0]?.slug, "billing-domain", "lexical overlap must rank billing-domain first");
    assert.equal(matched[1]?.slug, "prod-k8s", "top-degree hub must come second on fallback");
    assert.equal(matched[2]?.slug, "auth-service");
    assert.ok(!matched.some((hub) => hub.slug === "legacy-billing"), "superseded hub must be excluded");
    assert.ok(!matched.some((hub) => hub.slug === "stripe-retry-fact"), "fact nodes must not be suggested as hubs");

    // Empty hub workspace returns []
    assert.deepEqual(suggestHubs({ nodes: [factNode], edges: [] }, "anything"), []);
  });

  it("evaluateRememberGuardrails scores quality in 0.25 increments with highest-impact hint", () => {
    const node = makeNode({
      id: "n-1",
      type: "claim",
      slug: "deploy-freeze",
      title: "Friday deploy freeze",
      summary: "No production deploys after Friday noon.",
      content: "Short atomic body.",
    });

    // All 4 pass => 1.0, no hint
    const perfect = evaluateRememberGuardrails({
      action: "created",
      node,
      edgeCount: 1,
      hasEvidence: true,
      similar: [],
    });
    assert.equal(perfect.quality.score, 1);
    assert.deepEqual(perfect.quality.checks, { linked: true, cited: true, atomic: true, unique: true });
    assert.equal(perfect.quality.hint, undefined);

    // Missing cited only => 0.75
    const missingCited = evaluateRememberGuardrails({
      action: "created",
      node,
      edgeCount: 1,
      hasEvidence: false,
      similar: [],
    });
    assert.equal(missingCited.quality.score, 0.75);
    assert.deepEqual(missingCited.quality.checks, { linked: true, cited: false, atomic: true, unique: true });
    assert.equal(missingCited.uncitedClaim?.hint, UNCITED_CLAIM_HINT);
    assert.equal(missingCited.quality.hint, UNCITED_CLAIM_HINT);

    // Missing linked + cited => 0.5
    const missingTwo = evaluateRememberGuardrails({
      action: "created",
      node,
      edgeCount: 0,
      hasEvidence: false,
      similar: [],
      suggestedHubs: [{ slug: "ops-hub", title: "Ops Hub", type: "domain", degree: 4 }],
    });
    assert.equal(missingTwo.quality.score, 0.5);
    assert.deepEqual(missingTwo.quality.checks, { linked: false, cited: false, atomic: true, unique: true });
    assert.ok(missingTwo.orphanWarning);
    assert.match(missingTwo.quality.hint ?? "", /ops-hub/);

    // Missing all 4 => 0.0, duplicate hint prioritized first
    const giantNode = { ...node, content: "x".repeat(GIANT_CONTENT_CHARS + 50) };
    const missingAll = evaluateRememberGuardrails({
      action: "created",
      node: giantNode,
      edgeCount: 0,
      hasEvidence: false,
      similar: [{ nodeId: "other", slug: "friday-deploy-freeze-old", title: "Friday deploy freeze", score: 0.9, match: "title" }],
      suggestedHubs: [{ slug: "ops-hub", title: "Ops Hub", type: "domain", degree: 4 }],
    });
    assert.equal(missingAll.quality.score, 0);
    assert.deepEqual(missingAll.quality.checks, { linked: false, cited: false, atomic: false, unique: false });
    assert.ok(missingAll.duplicateWarning);
    assert.ok(missingAll.oversizedAtom);
    assert.ok(missingAll.orphanWarning);
    assert.ok(missingAll.uncitedClaim);
    assert.equal(missingAll.quality.hint, missingAll.duplicateWarning?.hint);
  });

  it("evaluateRememberGuardrails detects semantic-distance duplicates (<= 0.30)", () => {
    const node = makeNode({ id: "n-2", type: "claim", slug: "canary-pause", title: "Canary pause" });
    const closeSemantic = evaluateRememberGuardrails({
      action: "created",
      node,
      edgeCount: 1,
      hasEvidence: true,
      similar: [{ nodeId: "x", slug: "rollout-hold", title: "Rollout hold window", score: 0.74, match: "meaning" }],
    });
    assert.equal(closeSemantic.duplicateWarning?.slug, "rollout-hold");
    assert.equal(closeSemantic.quality.checks.unique, false);

    const directDistance = evaluateRememberGuardrails({
      action: "created",
      node,
      edgeCount: 1,
      hasEvidence: true,
      similar: [{ nodeId: "x", slug: "rollout-hold", title: "Rollout hold window", score: 0.5, distance: 0.28 }],
    });
    assert.equal(directDistance.duplicateWarning?.slug, "rollout-hold");

    const farSemantic = evaluateRememberGuardrails({
      action: "created",
      node,
      edgeCount: 1,
      hasEvidence: true,
      similar: [{ nodeId: "x", slug: "other-topic", title: "Other topic", score: 0.55, match: "meaning" }],
    });
    assert.equal(farSemantic.duplicateWarning, undefined);
    assert.equal(farSemantic.quality.checks.unique, true);
  });

  it("evaluatePredicateHygiene accepts canonical predicates and softly nudges non-canonical ones", () => {
    for (const predicate of CANONICAL_PREDICATES) {
      assert.equal(evaluatePredicateHygiene(predicate), undefined, `${predicate} must be canonical`);
    }
    const dashed = evaluatePredicateHygiene("part-of");
    assert.match(dashed ?? "", /Did you mean "part_of"/);

    const custom = evaluatePredicateHygiene("inspired_by_vibes");
    assert.match(custom ?? "", /canonical/i);
    assert.match(custom ?? "", /edge still created/i);

    const connectEval = evaluateConnectGuardrails({
      predicate: "custom_link",
      fromDegree: 2,
      toDegree: 5,
      supersededTarget: {
        targetSlug: "old-policy",
        replacedBySlug: "new-policy",
        replacedByTitle: "New Policy",
      },
    });
    assert.equal(connectEval.fromDegree, 2);
    assert.equal(connectEval.toDegree, 5);
    assert.equal(connectEval.supersededTargetWarning?.targetSlug, "old-policy");
    assert.equal(connectEval.supersededTargetWarning?.replacedBySlug, "new-policy");
    assert.ok(connectEval.predicateHint);
    assert.ok(trigramSimilarity("Airflow DAG ownership rules", "Airflow DAG ownership") >= 0.65);
  });
});

describe("write guardrails (end-to-end store)", () => {
  const { store, context, stamp } = suiteStore("write-guardrails");

  after(async () => {
    await closeStore(store);
  });

  it("omits orphanWarning and suggestedHubs when workspace has 0 hubs yet", async () => {
    // InMemoryStore seeds a default "trove" project node; remove any pre-seeded hubs so
    // this test exercises a true 0-hub workspace identically on both InMemory and Postgres.
    const existing = await store.exportGraph(context, { includeContent: false, includeViews: false });
    const preSeededIds = existing.nodes.map((node) => node.id);
    if (preSeededIds.length > 0) {
      await store.tombstoneNodes(preSeededIds, context);
    }

    const ingested = await ingest(store, {
      kind: "agent_note",
      title: `Cold start notes ${stamp}`,
      contentText: `Cold start marker ${stamp}: the API runs on port 3001.`,
      metadata: {},
    }, context);
    assert.equal(ingested.suggestedHubs, undefined, "no hubs exist yet so suggestedHubs must be omitted");

    const coldFact = await remember(store, {
      title: `Cold start port ${stamp}`,
      type: "claim",
      summary: `The API runs on port 3001 (${stamp}).`,
      evidence: [{ quote: `Cold start marker ${stamp}: the API runs on port 3001.` }],
      links: [],
    }, context);
    assert.equal(coldFact.action, "created");
    assert.equal(coldFact.orphanWarning, undefined, "orphanWarning must be omitted when 0 hubs exist");
    assert.equal(coldFact.complete, true, "cold-start write without hubs must remain complete");
    assert.equal(coldFact.quality.checks.linked, false);
    assert.equal(coldFact.quality.checks.cited, true);
    assert.equal(coldFact.quality.score, 0.75);
  });

  it("enforces orphanWarning + hub suggestions on remember and returns suggestedHubs on ingest once hubs exist", async () => {
    const paymentsHub = await remember(store, {
      title: `Payments Platform ${stamp}`,
      type: "project",
      summary: "Stripe checkout, webhooks, and billing retries",
      evidence: [],
      links: [],
    }, context);
    assert.equal(paymentsHub.complete, true, "creating a hub node must not trigger orphanWarning");
    assert.equal(paymentsHub.orphanWarning, undefined);
    assert.equal(paymentsHub.uncitedClaim, undefined, "project hubs do not require claim citations");
    assert.equal(paymentsHub.quality.score, 1);

    const infraHub = await remember(store, {
      title: `Observability Stack ${stamp}`,
      type: "infrastructure",
      summary: "Logs, metrics, and alerting",
      evidence: [],
      links: [],
    }, context);

    const authHub = await remember(store, {
      title: `Identity Domain ${stamp}`,
      type: "domain",
      summary: "SSO, OAuth, and user sessions",
      evidence: [],
      links: [],
    });

    // Give Observability Stack higher degree so fallback ranking is observable
    const telemetryFact = await remember(store, {
      title: `Alert latency SLA ${stamp}`,
      type: "claim",
      summary: "Alert latency stays under 30 seconds.",
      inferred: true,
      evidence: [],
      links: [{ toSlug: infraHub.node.slug, predicate: "part_of" }],
    }, context);
    assert.equal(telemetryFact.complete, true);
    assert.equal(telemetryFact.orphanWarning, undefined);
    assert.equal(telemetryFact.quality.score, 1);
    assert.equal(telemetryFact.quality.hint, undefined);

    // Unlinked fact matching Payments Platform should trigger orphanWarning + complete: false
    const orphan = await remember(store, {
      title: `Stripe webhook retry window ${stamp}`,
      type: "decision",
      summary: "Payments platform retries Stripe webhooks for 24 hours.",
      inferred: true,
      evidence: [],
      links: [],
    }, context);
    assert.equal(orphan.action, "created");
    assert.equal(orphan.complete, false, "unlinked new fact node when hubs exist must set complete: false");
    assert.ok(orphan.orphanWarning, "orphanWarning must be emitted");
    assert.ok(orphan.orphanWarning.suggestedHubs.length > 0 && orphan.orphanWarning.suggestedHubs.length <= 3);
    assert.equal(orphan.orphanWarning.suggestedHubs[0]?.slug, paymentsHub.node.slug, "lexically matching hub must rank first");
    assert.equal(orphan.quality.checks.linked, false);
    assert.equal(orphan.quality.score, 0.75);
    assert.ok(orphan.quality.hint);

    // ingest suggests hubs matching source.title
    const source = await ingest(store, {
      kind: "paste",
      title: `Payments checkout postmortem ${stamp}`,
      contentText: `Checkout retries spiked during Stripe outage ${stamp}.`,
      metadata: {},
    }, context);
    assert.ok(source.suggestedHubs && source.suggestedHubs.length >= 1, "ingest must suggest hubs when hubs exist");
    assert.equal(source.suggestedHubs[0]?.slug, paymentsHub.node.slug, "ingest must rank matching hub first");
    assert.ok(authHub.node.slug.length > 0);
  });

  it("distinguishes uncited claims from inferred: true and cited claims", async () => {
    const hub = await remember(store, {
      title: `Release Process ${stamp}`,
      type: "domain",
      summary: "Deployment cadence and rollback procedures",
    }, context);

    const uncited = await remember(store, {
      title: `Uncited release rule ${stamp}`,
      type: "pattern",
      summary: "Always run migrations before deploying workers.",
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, context);
    assert.equal(uncited.complete, true, "uncitedClaim is a non-blocking nudge");
    assert.equal(uncited.uncitedClaim?.hint, UNCITED_CLAIM_HINT);
    assert.equal(uncited.quality.checks.cited, false);
    assert.equal(uncited.quality.score, 0.75);
    assert.equal(uncited.quality.hint, UNCITED_CLAIM_HINT);

    // Updating the same uncited pattern with inferred: true clears uncitedClaim and reaches score 1.0
    const updatedInferred = await remember(store, {
      slug: uncited.node.slug,
      title: `Uncited release rule ${stamp}`,
      type: "pattern",
      summary: "Always run migrations before deploying workers (team convention).",
      inferred: true,
    }, context);
    assert.equal(updatedInferred.action, "updated");
    assert.equal(updatedInferred.uncitedClaim, undefined);
    assert.equal(updatedInferred.quality.checks.linked, true, "existing edge must keep linked: true on update");
    assert.equal(updatedInferred.quality.checks.cited, true);
    assert.equal(updatedInferred.quality.score, 1);
    assert.equal(updatedInferred.quality.hint, undefined);

    // Cited claim also achieves score 1.0 with no warnings
    const src = await ingest(store, {
      kind: "agent_note",
      title: `Release runbook ${stamp}`,
      contentText: `Rollback window ${stamp} requires green canary metrics for 15 minutes.`,
      metadata: {},
    }, context);
    assert.ok(src.textUnits.length > 0);

    const cited = await remember(store, {
      title: `Canary bake time ${stamp}`,
      type: "claim",
      summary: "Canaries must stay green for 15 minutes before promotion.",
      evidence: [{ quote: `Rollback window ${stamp} requires green canary metrics for 15 minutes.` }],
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, context);
    assert.equal(cited.complete, true);
    assert.equal(cited.uncitedClaim, undefined);
    assert.equal(cited.orphanWarning, undefined);
    assert.equal(cited.quality.score, 1);
    assert.equal(cited.quality.hint, undefined);

    // Updating an already-cited claim without passing new evidence retains cited: true
    const revisedCited = await remember(store, {
      slug: cited.node.slug,
      title: `Canary bake time ${stamp}`,
      type: "claim",
      summary: "Canaries must stay green for 15 minutes before full promotion.",
    }, context);
    assert.equal(revisedCited.uncitedClaim, undefined);
    assert.equal(revisedCited.quality.checks.cited, true);
  });

  it("emits duplicateWarning with 1-call fix on high-similarity near-duplicate", async () => {
    const hub = await remember(store, {
      title: `Data Platform ${stamp}`,
      type: "project",
      summary: "Airflow scheduling and warehouse pipelines",
    }, context);

    const original = await remember(store, {
      title: `Airflow DAG ownership rules ${stamp}`,
      type: "claim",
      summary: "Data platform owns DAG scheduling.",
      inferred: true,
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, context);

    const nearDup = await remember(store, {
      title: `Airflow DAG ownership ${stamp}`,
      type: "claim",
      summary: "Analytics owns DAG scheduling.",
      inferred: true,
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, context);
    assert.equal(nearDup.action, "created");
    assert.ok(nearDup.duplicateWarning, "high-similarity near-duplicate must emit duplicateWarning");
    assert.equal(nearDup.duplicateWarning.slug, original.node.slug);
    assert.equal(nearDup.duplicateWarning.title, original.node.title);
    assert.equal(
      nearDup.duplicateWarning.hint,
      `Revise with slug: '${original.node.slug}' or link with connect(..., toSlug: '${original.node.slug}', predicate: 'supersedes')`,
    );
    assert.equal(nearDup.quality.checks.unique, false);
    assert.equal(nearDup.quality.score, 0.75);
    assert.equal(nearDup.quality.hint, nearDup.duplicateWarning.hint);
  });

  it("emits oversizedAtom when content exceeds GIANT_CONTENT_CHARS", async () => {
    const hub = await remember(store, {
      title: `Docs Hub ${stamp}`,
      type: "domain",
      summary: "Documentation archive",
    }, context);

    const hugeBody = "Detailed raw transcript line.\n".repeat(Math.ceil((GIANT_CONTENT_CHARS + 500) / 30));
    const oversized = await remember(store, {
      title: `Giant transcript dump ${stamp}`,
      type: "claim",
      summary: "Full unsplit transcript dump.",
      content: hugeBody,
      inferred: true,
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, context);
    assert.ok(oversized.oversizedAtom, "oversized content must emit oversizedAtom");
    assert.equal(oversized.oversizedAtom.chars, hugeBody.length);
    assert.equal(oversized.oversizedAtom.limit, GIANT_CONTENT_CHARS);
    assert.match(oversized.oversizedAtom.hint, /ingest/i);
    assert.equal(oversized.quality.checks.atomic, false);
    assert.equal(oversized.quality.score, 0.75);
    assert.equal(oversized.quality.hint, oversized.oversizedAtom.hint);
  });

  it("connect reports endpoint degrees, warns on superseded targets, and gently notes non-canonical predicates", async () => {
    const oldRule = await remember(store, {
      title: `Legacy cache TTL ${stamp}`,
      type: "claim",
      summary: "Cache TTL is 60 seconds.",
      inferred: true,
    }, context);
    const newRule = await remember(store, {
      title: `Current cache TTL ${stamp}`,
      type: "claim",
      summary: "Cache TTL is 300 seconds.",
      inferred: true,
    }, context);
    const consumer = await remember(store, {
      title: `API gateway caching ${stamp}`,
      type: "infrastructure",
      summary: "Gateway caching behavior.",
    }, context);

    // 1. Canonical supersedes edge: no predicateHint, no self-supersededTargetWarning, degrees = 1
    const supersedeEdge = await connect(store, {
      fromSlug: newRule.node.slug,
      toSlug: oldRule.node.slug,
      predicate: "supersedes",
    }, context);
    assert.ok(supersedeEdge);
    assert.equal(supersedeEdge.fromDegree, 1);
    assert.equal(supersedeEdge.toDegree, 1);
    assert.equal(supersedeEdge.predicateHint, undefined);
    assert.equal(supersedeEdge.supersededTargetWarning, undefined);

    // 2. Linking to the superseded target with a non-canonical predicate warns on both without blocking
    const staleEdge = await connect(store, {
      fromSlug: consumer.node.slug,
      toSlug: oldRule.node.slug,
      predicate: "relies_upon_custom",
    }, context);
    assert.ok(staleEdge, "non-canonical predicate and superseded target must never block edge creation");
    assert.equal(staleEdge.predicate, "relies_upon_custom");
    assert.equal(staleEdge.fromDegree, 1);
    assert.equal(staleEdge.toDegree, 2);
    assert.ok(staleEdge.supersededTargetWarning, "linking to a superseded target must emit supersededTargetWarning");
    assert.equal(staleEdge.supersededTargetWarning.targetSlug, oldRule.node.slug);
    assert.equal(staleEdge.supersededTargetWarning.replacedBySlug, newRule.node.slug);
    assert.equal(staleEdge.supersededTargetWarning.replacedByTitle, newRule.node.title);
    assert.match(staleEdge.supersededTargetWarning.hint, new RegExp(newRule.node.slug));
    assert.ok(staleEdge.predicateHint, "non-canonical predicate must emit soft predicateHint");
    assert.match(staleEdge.predicateHint, /canonical/i);

    // 3. Linking to the current successor with a canonical predicate is clean
    const cleanEdge = await connect(store, {
      fromSlug: consumer.node.slug,
      toSlug: newRule.node.slug,
      predicate: "depends_on",
    }, context);
    assert.ok(cleanEdge);
    assert.equal(cleanEdge.fromDegree, 2);
    assert.equal(cleanEdge.toDegree, 2);
    assert.equal(cleanEdge.supersededTargetWarning, undefined);
    assert.equal(cleanEdge.predicateHint, undefined);
  });
});
