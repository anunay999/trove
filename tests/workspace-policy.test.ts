import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { ZodError } from "zod";
import type { AuthContext, TroveScope } from "../src/auth.js";
import {
  ingestInputSchema,
  rememberInputSchema,
} from "../src/contracts.js";
import { createPolicyRouter } from "../src/routes/policy.js";
import { InMemoryGraphStore } from "../src/store.js";
import { createTroveService } from "../src/troveService.js";
import {
  createPolicyHooks,
  exportPolicyJson,
  InMemoryPolicyStore,
  loadPolicyFile,
  mergeWorkspacePolicies,
  PgPolicyStore,
  PolicyViolationError,
  resolvePredicateAlias,
  resolveWorkspacePolicy,
  seedPolicyFromFile,
  type PgPolicyPool,
  type PolicyProposal,
  type WorkspacePolicy,
} from "../src/workspacePolicy.js";
import {
  buildWorkspacePrimer,
  PRIMER_MAX_CHARS,
  renderWorkspacePrimer,
} from "../src/workspacePrimer.js";
import {
  evaluateConnectGuardrails,
  evaluatePredicateHygiene,
  evaluateRememberGuardrails,
  GIANT_CONTENT_CHARS,
  rankHubSuggestions,
} from "../src/writeGuardrails.js";
import { makeAuth, makeEdge, makeNode } from "./helpers.js";

describe("workspace policy: contracts & schema resolution", () => {
  it("rememberInputSchema and ingestInputSchema accept optional kind and idempotencyKey without breaking existing callers", () => {
    const basicRemember = rememberInputSchema.parse({ title: "T", summary: "S" });
    assert.equal(basicRemember.kind, undefined);
    assert.equal(basicRemember.idempotencyKey, undefined);

    const richRemember = rememberInputSchema.parse({
      title: "Outage 42",
      summary: "Primary DB failover took 90s.",
      kind: "  incident  ",
      idempotencyKey: "  idem-req-001  ",
    });
    assert.equal(richRemember.kind, "incident");
    assert.equal(richRemember.idempotencyKey, "idem-req-001");

    const basicIngest = ingestInputSchema.parse({
      kind: "agent_note",
      title: "Log",
      contentText: "Body",
    });
    assert.equal(basicIngest.idempotencyKey, undefined);

    const idemIngest = ingestInputSchema.parse({
      kind: "agent_note",
      title: "Log",
      contentText: "Body",
      idempotencyKey: "ingest-idem-1",
    });
    assert.equal(idemIngest.idempotencyKey, "ingest-idem-1");
  });

  it("resolveWorkspacePolicy merges defaults cleanly and resolves predicateAliases safely", () => {
    const defaults = resolveWorkspacePolicy();
    assert.equal(defaults.enforcement, "nudge");
    assert.equal(defaults.hasCustomizations, false);
    assert.ok(defaults.predicateSet.has("part_of"));
    assert.ok(defaults.predicateSet.has("depends_on"));
    assert.deepEqual(defaults.anchors, []);
    assert.deepEqual(defaults.rules, []);
    assert.deepEqual(defaults.retention, {
      retireAfterDays: null,
      retireSupersededAfterDays: null,
      keepSeries: null,
    });

    const custom = resolveWorkspacePolicy({
      enforcement: "strict",
      kinds: {
        incident: {
          baseType: "claim",
          description: "Production incident fact",
          defaultHub: "operations-incidents",
          predicate: "part_of",
          requireCitation: true,
        },
      },
      predicates: ["mitigates", "part_of"],
      predicateAliases: {
        caused_by: "depends_on",
        triggered_by: "caused_by",
      },
      anchors: ["operations-incidents", "architecture"],
      rules: ["Cite runbooks for every incident."],
      retention: { retireSupersededAfterDays: 30 },
    });

    assert.equal(custom.enforcement, "strict");
    assert.equal(custom.hasCustomizations, true);
    assert.deepEqual(custom.customPredicates, ["mitigates"]);
    assert.ok(custom.predicateSet.has("mitigates"));
    assert.ok(custom.predicateSet.has("depends_on"));
    assert.ok(custom.anchorSet.has("operations-incidents"));
    assert.equal(custom.retention.retireSupersededAfterDays, 30);
    assert.equal(custom.retention.retireAfterDays, null);

    // Exact, hyphen/case-normalized, and multi-hop alias resolution
    assert.deepEqual(resolvePredicateAlias("caused_by", custom), {
      predicate: "depends_on",
      aliasedFrom: "caused_by",
    });
    assert.deepEqual(resolvePredicateAlias("Caused-By", custom), {
      predicate: "depends_on",
      aliasedFrom: "Caused-By",
    });
    assert.deepEqual(resolvePredicateAlias("triggered_by", custom), {
      predicate: "depends_on",
      aliasedFrom: "triggered_by",
    });
    assert.deepEqual(resolvePredicateAlias("part_of", custom), { predicate: "part_of" });

    // Cycle safety
    const cyclic = resolveWorkspacePolicy({ predicateAliases: { a: "b", b: "a" } });
    assert.equal(resolvePredicateAlias("a", cyclic).predicate, "b");
  });

  it("mergeWorkspacePolicies unites maps and deduplicates lists", () => {
    const merged = mergeWorkspacePolicies(
      {
        enforcement: "nudge",
        kinds: { incident: { baseType: "claim", defaultHub: "ops" } },
        predicates: ["mitigates"],
        anchors: ["ops"],
        rules: ["Rule 1"],
        retention: { retireAfterDays: 90 },
      },
      {
        enforcement: "strict",
        kinds: { rfc: { baseType: "decision", defaultHub: "architecture" } },
        predicates: ["mitigates", "deploys_to"],
        predicateAliases: { caused_by: "depends_on" },
        anchors: ["ops", "architecture"],
        rules: ["Rule 1", "Rule 2"],
        retention: { keepSeries: 5 },
      },
    );

    assert.equal(merged.enforcement, "strict");
    assert.deepEqual(Object.keys(merged.kinds ?? {}).sort(), ["incident", "rfc"]);
    assert.deepEqual(merged.predicates, ["mitigates", "deploys_to"]);
    assert.deepEqual(merged.predicateAliases, { caused_by: "depends_on" });
    assert.deepEqual(merged.anchors, ["ops", "architecture"]);
    assert.deepEqual(merged.rules, ["Rule 1", "Rule 2"]);
    assert.deepEqual(merged.retention, { retireAfterDays: 90, keepSeries: 5 });
  });
});

describe("workspace policy: InMemoryPolicyStore & PgPolicyStore", () => {
  it("supports policy CRUD, proposal dedupe, approve (merges patch), and dismiss (leaves policy unchanged)", async () => {
    const store = new InMemoryPolicyStore();
    const owner = "space-alpha";

    assert.deepEqual(await store.getPolicy(owner), {});
    await store.setPolicy(owner, { anchors: ["core-project"] });
    await store.mergePolicy(owner, { rules: ["Always cite sources."] });
    assert.deepEqual(await store.getPolicy(owner), {
      anchors: ["core-project"],
      rules: ["Always cite sources."],
    });

    const added = await store.addProposals(owner, [
      {
        id: "prop-alias-1",
        kind: "alias_predicate",
        title: "Alias caused_by -> depends_on",
        reason: "Seen 7 times across recent links",
        patch: { predicateAliases: { caused_by: "depends_on" } },
        evidenceCount: 7,
      },
      {
        id: "prop-kind-2",
        kind: "register_kind",
        title: "Register kind 'runbook'",
        reason: "12 notes tagged as runbook",
        patch: { kinds: { runbook: { baseType: "pattern", defaultHub: "ops" } } },
        evidenceCount: 12,
      },
    ]);
    assert.equal(added.length, 2);

    // Re-adding same IDs is deduplicated
    const dupes = await store.addProposals(owner, [
      {
        id: "prop-alias-1",
        kind: "alias_predicate",
        title: "Duplicate",
        reason: "Should be skipped",
        patch: { predicateAliases: { caused_by: "relates_to" } },
      },
    ]);
    assert.equal(dupes.length, 0);
    assert.equal((await store.listProposals(owner)).length, 2);

    // Approve merges patch into policy
    const approved = await store.resolveProposal(owner, "prop-alias-1", "approve");
    assert.ok(approved);
    assert.equal(approved.proposal.status, "approved");
    assert.ok(approved.proposal.resolvedAt);
    assert.deepEqual(approved.policy.predicateAliases, { caused_by: "depends_on" });
    assert.equal((await store.listProposals(owner)).length, 1);

    // Dismiss leaves policy untouched
    const dismissed = await store.resolveProposal(owner, "prop-kind-2", "dismiss");
    assert.ok(dismissed);
    assert.equal(dismissed.proposal.status, "dismissed");
    assert.equal(dismissed.policy.kinds, undefined);
    assert.equal((await store.listProposals(owner)).length, 0);
    assert.equal((await store.listProposals(owner, "all")).length, 2);
    assert.equal(await store.resolveProposal(owner, "missing-id", "approve"), null);
  });

  it("PgPolicyStore issues parameterized SQL against space_policy and node.metadata", async () => {
    const table = new Map<string, { policy: WorkspacePolicy; proposals: PolicyProposal[] }>();
    const nodeMeta = new Map<string, Record<string, unknown>>();
    const queries: string[] = [];

    const mockPool: PgPolicyPool = {
      async query(sql: string, params?: unknown[]) {
        queries.push(sql.replace(/\s+/g, " ").trim());
        const normalized = sql.toLowerCase();
        if (normalized.startsWith("select policy from space_policy")) {
          const row = table.get(String(params?.[0]));
          return { rows: row ? [{ policy: row.policy }] : [] } as never;
        }
        if (normalized.startsWith("select proposals from space_policy")) {
          const row = table.get(String(params?.[0]));
          return { rows: row ? [{ proposals: row.proposals }] : [] } as never;
        }
        if (normalized.startsWith("select policy, proposals from space_policy")) {
          const row = table.get(String(params?.[0]));
          return { rows: row ? [{ policy: row.policy, proposals: row.proposals }] : [] } as never;
        }
        if (normalized.startsWith("insert into space_policy (owner_id, policy")) {
          const key = String(params?.[0]);
          const prev = table.get(key) ?? { policy: {}, proposals: [] };
          table.set(key, { ...prev, policy: JSON.parse(String(params?.[1])) as WorkspacePolicy });
          return { rows: [] } as never;
        }
        if (normalized.startsWith("insert into space_policy (owner_id, proposals")) {
          const key = String(params?.[0]);
          const prev = table.get(key) ?? { policy: {}, proposals: [] };
          table.set(key, { ...prev, proposals: JSON.parse(String(params?.[1])) as PolicyProposal[] });
          return { rows: [] } as never;
        }
        if (normalized.startsWith("update space_policy")) {
          const key = String(params?.[0]);
          table.set(key, {
            policy: JSON.parse(String(params?.[1])) as WorkspacePolicy,
            proposals: JSON.parse(String(params?.[2])) as PolicyProposal[],
          });
          return { rows: [] } as never;
        }
        if (normalized.startsWith("update node")) {
          const nodeId = String(params?.[0]);
          const patch = JSON.parse(String(params?.[1])) as Record<string, unknown>;
          nodeMeta.set(nodeId, { ...nodeMeta.get(nodeId), ...patch });
          return { rows: [] } as never;
        }
        if (normalized.startsWith("select metadata from node")) {
          const meta = nodeMeta.get(String(params?.[0]));
          return { rows: meta ? [{ metadata: meta }] : [] } as never;
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const pgStore = new PgPolicyStore(mockPool);
    await pgStore.setPolicy("pg-owner", { enforcement: "nudge", anchors: ["platform"] });
    await pgStore.mergePolicy("pg-owner", { rules: ["Keep notes atomic."] });
    const loaded = await pgStore.getPolicy("pg-owner");
    assert.deepEqual(loaded, {
      enforcement: "nudge",
      anchors: ["platform"],
      rules: ["Keep notes atomic."],
    });

    await pgStore.addProposals("pg-owner", [
      {
        id: "pg-prop-1",
        kind: "add_predicate",
        title: "Add deploys_to",
        reason: "Used 9 times",
        patch: { predicates: ["deploys_to"] },
      },
    ]);
    const resolved = await pgStore.resolveProposal("pg-owner", "pg-prop-1", "approve");
    assert.ok(resolved);
    assert.equal(resolved.proposal.status, "approved");
    assert.deepEqual(resolved.policy.predicates, ["deploys_to"]);

    await pgStore.persistNodeMetadata("node-123", { kind: "incident" });
    assert.deepEqual(await pgStore.getNodeMetadata("node-123"), { kind: "incident" });
    assert.ok(queries.some((q) => q.includes("space_policy")));
    assert.ok(queries.some((q) => q.includes("update node")));
  });
});

describe("workspace policy: hooks (nudge vs strict, kind -> metadata.kind & defaultHub, predicateAliases)", () => {
  it("nudge mode persists kind in metadata.kind, auto-aligns baseType, surfaces defaultHub, and normalizes predicateAliases", async () => {
    const graphStore = new InMemoryGraphStore();
    const policyStore = new InMemoryPolicyStore();
    await policyStore.setPolicy("", {
      enforcement: "nudge",
      kinds: {
        rfc: {
          baseType: "decision",
          defaultHub: "architecture",
          predicate: "decided_for",
          requireCitation: true,
        },
        incident: {
          baseType: "claim",
          defaultHub: "operations-incidents",
          predicate: "part_of",
          requireCitation: true,
        },
      },
      predicateAliases: {
        caused_by: "depends_on",
      },
    });

    const service = createTroveService(graphStore, createPolicyHooks(policyStore));

    const archHub = await service.remember({
      title: "Architecture",
      type: "domain",
      summary: "System architecture hub",
    });
    const opsHub = await service.remember({
      title: "Operations Incidents",
      type: "domain",
      summary: "Incident log hub",
    });

    // 1. Registered kind auto-aligns baseType (default claim -> decision), persists metadata.kind,
    // and surfaces defaultHub + predicate when unlinked (nudge mode does NOT block).
    const rfc = await service.remember({
      title: "RFC 009: Adopt PG18",
      summary: "Standardize on PostgreSQL 18 for vector indexes.",
      kind: "rfc",
    });
    assert.equal(rfc.node.type, "decision", "registered kind should auto-align baseType");
    assert.equal(rfc.node.metadata?.kind, "rfc", "kind must be persisted on node.metadata.kind");
    assert.deepEqual(await policyStore.getNodeMetadata(rfc.node.id), { kind: "rfc" });
    assert.ok(rfc.orphanWarning);
    assert.equal(rfc.orphanWarning.suggestedHubs[0]?.slug, "architecture");
    assert.match(rfc.orphanWarning.message, /decided_for/);

    // 2. Unregistered kind + oversized content still succeed in nudge mode
    const loose = await service.remember({
      title: "Loose Note",
      summary: "Unregistered kind allowed in nudge mode",
      kind: "scratchpad",
      content: "x".repeat(GIANT_CONTENT_CHARS + 10),
    });
    assert.equal(loose.node.metadata?.kind, "scratchpad");
    assert.ok(loose.oversizedAtom);

    // 3. connect normalizes predicateAliases (caused_by -> depends_on)
    const edge = await service.connect({
      fromSlug: rfc.node.slug,
      toSlug: archHub.node.slug,
      predicate: "caused_by",
    });
    assert.ok(edge);
    assert.equal(edge.predicate, "depends_on", "connect must normalize aliased predicate");
    assert.equal(edge.predicateHint, undefined);

    // 4. remember inline links also normalize predicateAliases
    const inc = await service.remember({
      title: "INC-101 Queue Stall",
      summary: "Worker queue stalled after deploy.",
      kind: "incident",
      inferred: true,
      links: [{ toSlug: opsHub.node.slug, predicate: "caused_by" }],
    });
    assert.equal(inc.node.metadata?.kind, "incident");
    const hood = await graphStore.neighborhood({ nodeId: inc.node.id, depth: 1, includeExpired: false });
    assert.ok(
      hood.edges.some((e) => e.fromNodeId === inc.node.id && e.predicate === "depends_on"),
      "remember links should normalize aliased predicates too",
    );
  });

  it("strict mode throws PolicyViolationError (422) on unknown kind, baseType conflict, oversized blob, and uncited claim", async () => {
    const graphStore = new InMemoryGraphStore();
    const policyStore = new InMemoryPolicyStore();
    await policyStore.setPolicy("strict-owner", {
      enforcement: "strict",
      kinds: {
        rfc: {
          baseType: "decision",
          defaultHub: "architecture",
          requireCitation: true,
        },
        todo: {
          baseType: "task",
          requireCitation: true,
        },
        note: {
          baseType: "claim",
          requireCitation: false,
        },
      },
    });

    const service = createTroveService(graphStore, createPolicyHooks(policyStore));
    const ctx = { ownerId: "strict-owner" };

    // 1. Unknown kind rejected with 422 POLICY_VIOLATION
    await assert.rejects(
      () =>
        service.remember(
          {
            title: "Rogue Kind",
            summary: "Not in policy.kinds",
            kind: "mystery",
            inferred: true,
          },
          ctx,
        ),
      (error: unknown) => {
        assert.ok(error instanceof PolicyViolationError);
        assert.equal(error.status, 422);
        assert.equal(error.code, "POLICY_VIOLATION");
        assert.ok(error.violations.some((v) => v.check === "unknown_kind"));
        return true;
      },
    );

    // 2. Explicit conflicting baseType rejected in strict mode
    await assert.rejects(
      () =>
        service.remember(
          {
            title: "Bad RFC Type",
            type: "entity",
            kind: "rfc",
            summary: "RFC should not be an entity",
            inferred: true,
          },
          ctx,
        ),
      (error: unknown) => {
        assert.ok(error instanceof PolicyViolationError);
        assert.equal(error.status, 422);
        assert.ok(error.violations.some((v) => v.check === "kind_base_type"));
        return true;
      },
    );

    // 3. Oversized blob + uncited claim collected together in one 422 error
    await assert.rejects(
      () =>
        service.remember(
          {
            title: "Huge Uncited Claim",
            type: "claim",
            summary: "Giant uncited dump",
            content: "a".repeat(GIANT_CONTENT_CHARS + 50),
          },
          ctx,
        ),
      (error: unknown) => {
        assert.ok(error instanceof PolicyViolationError);
        assert.equal(error.status, 422);
        const checks = error.violations.map((v) => v.check);
        assert.ok(checks.includes("oversized_atom"));
        assert.ok(checks.includes("uncited_claim"));
        return true;
      },
    );

    // 4. kind.requireCitation: true enforces citation even on baseType "task"
    await assert.rejects(
      () =>
        service.remember(
          {
            title: "Audited Task",
            kind: "todo",
            summary: "Requires a citation or inferred: true",
          },
          ctx,
        ),
      (error: unknown) => {
        assert.ok(error instanceof PolicyViolationError);
        assert.ok(error.violations.some((v) => v.check === "uncited_claim"));
        return true;
      },
    );

    // 5. kind.requireCitation: false exempts a claim from citation requirement
    const exempt = await service.remember(
      {
        title: "Exempt Claim",
        kind: "note",
        summary: "Allowed without evidence because kind sets requireCitation: false",
      },
      ctx,
    );
    assert.equal(exempt.node.metadata?.kind, "note");

    // 6. Cited RFC (with default/omitted type auto-aligned to decision) passes cleanly
    await service.ingest(
      {
        kind: "agent_note",
        title: "Architecture ADR",
        contentText: "We adopt Postgres 18 with pgvector HNSW for hybrid recall.",
        metadata: {},
      },
      ctx,
    );
    const validRfc = await service.remember(
      rememberInputSchema.parse({
        title: "RFC 010: PG18 HNSW",
        summary: "Adopt Postgres 18 with pgvector HNSW.",
        kind: "rfc",
        evidence: [{ quote: "We adopt Postgres 18 with pgvector HNSW for hybrid recall." }],
      }),
      ctx,
    );
    assert.equal(validRfc.node.type, "decision");
    assert.equal(validRfc.node.metadata?.kind, "rfc");
  });
});

describe("workspace policy: writeGuardrails integration", () => {
  it("boosts policy.anchors and kind.defaultHub in rankHubSuggestions and honors kind rules in evaluateRememberGuardrails", () => {
    const policy = resolveWorkspacePolicy({
      anchors: ["pinned-anchor"],
      kinds: {
        incident: {
          baseType: "claim",
          defaultHub: "operations-incidents",
          predicate: "part_of",
          requireCitation: true,
        },
        quick_memo: {
          baseType: "claim",
          requireCitation: false,
        },
      },
      predicates: ["mitigates"],
      predicateAliases: {
        caused_by: "depends_on",
      },
    });

    const highDegreeHub = makeNode({
      id: "h-high",
      type: "project",
      slug: "busy-project",
      title: "Busy Project",
    });
    const pinnedAnchor = makeNode({
      id: "h-anchor",
      type: "domain",
      slug: "pinned-anchor",
      title: "Pinned Anchor",
    });
    const opsHub = makeNode({
      id: "h-ops",
      type: "domain",
      slug: "operations-incidents",
      title: "Operations Incidents",
    });
    const c1 = makeNode({ id: "c1", type: "claim", slug: "c1", title: "C1" });
    const c2 = makeNode({ id: "c2", type: "claim", slug: "c2", title: "C2" });

    const snapshot = {
      nodes: [highDegreeHub, pinnedAnchor, opsHub, c1, c2],
      edges: [
        makeEdge({ id: "e1", fromNodeId: "c1", toNodeId: "h-high", predicate: "part_of" }),
        makeEdge({ id: "e2", fromNodeId: "c2", toNodeId: "h-high", predicate: "part_of" }),
      ],
    };

    // Pinned anchor ranks above higher-degree non-anchor on zero lexical overlap
    const rankedWithAnchor = rankHubSuggestions(snapshot, "unrelated topic", { policy, limit: 3 });
    assert.equal(rankedWithAnchor[0]?.hub.slug, "pinned-anchor");

    // Kind's defaultHub takes #1 slot ahead of anchors and degree
    const rankedWithKind = rankHubSuggestions(snapshot, "unrelated topic", {
      policy,
      kind: "incident",
      limit: 3,
    });
    assert.equal(rankedWithKind[0]?.hub.slug, "operations-incidents");

    // evaluateRememberGuardrails promotes kind.defaultHub and honors requireCitation override
    const incidentEval = evaluateRememberGuardrails({
      action: "created",
      node: makeNode({ id: "n1", type: "claim", slug: "inc-9", title: "Redis timeout" }),
      edgeCount: 0,
      hasEvidence: false,
      similar: [],
      suggestedHubs: [{ slug: "busy-project", title: "Busy Project", type: "project", degree: 2 }],
      kind: "incident",
      policy,
    });
    assert.equal(incidentEval.orphanWarning?.suggestedHubs[0]?.slug, "operations-incidents");
    assert.ok(incidentEval.uncitedClaim);
    assert.equal(incidentEval.quality.checks.cited, false);

    const exemptEval = evaluateRememberGuardrails({
      action: "created",
      node: makeNode({ id: "n2", type: "claim", slug: "memo-1", title: "Quick memo" }),
      edgeCount: 1,
      hasEvidence: false,
      similar: [],
      kind: "quick_memo",
      policy,
    });
    assert.equal(exemptEval.uncitedClaim, undefined);
    assert.equal(exemptEval.quality.checks.cited, true);
    assert.equal(exemptEval.quality.score, 1);

    // evaluateConnectGuardrails & evaluatePredicateHygiene honor custom predicates and aliases
    assert.equal(evaluatePredicateHygiene("mitigates", policy), undefined);
    const aliased = evaluateConnectGuardrails({
      predicate: "caused_by",
      fromDegree: 1,
      toDegree: 2,
      policy,
    });
    assert.equal(aliased.normalizedPredicate, "depends_on");
    assert.match(aliased.predicateHint ?? "", /aliased to "depends_on"/);
  });
});

describe("workspace policy: primer rendering within PRIMER_MAX_CHARS", () => {
  it("renders Pinned Anchors, Kinds, Workspace Rules, effective Predicates, Aliases, and pending proposal count within budget", async () => {
    const policy = resolveWorkspacePolicy({
      enforcement: "strict",
      anchors: ["operations-incidents", "architecture"],
      kinds: {
        incident: { baseType: "claim", defaultHub: "operations-incidents", requireCitation: true },
        rfc: { baseType: "decision", defaultHub: "architecture" },
      },
      predicates: ["mitigates"],
      predicateAliases: { caused_by: "depends_on" },
      rules: ["Never store secrets in team space.", "Attach every incident to operations-incidents."],
    });

    const proposals: PolicyProposal[] = [
      {
        id: "p1",
        kind: "add_predicate",
        title: "Add deploys_to",
        reason: "Used 6 times",
        patch: { predicates: ["deploys_to"] },
        status: "pending",
        createdAt: "2026-12-12T00:00:00.000Z",
      },
      {
        id: "p2",
        kind: "pin_anchor",
        title: "Pin billing",
        reason: "High degree",
        patch: { anchors: ["billing"] },
        status: "approved",
        createdAt: "2026-12-12T00:00:00.000Z",
      },
    ];

    const hubs = Array.from({ length: 10 }, (_, i) =>
      makeNode({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        type: "domain",
        slug: i === 0 ? "operations-incidents" : i === 1 ? "architecture" : `extra-hub-${i}`,
        title: `Workspace Hub Number ${i}`,
        accessCount: 10 - i,
      }),
    );
    const patterns = Array.from({ length: 6 }, (_, i) =>
      makeNode({
        id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        type: "pattern",
        slug: `pattern-${i}`,
        title: `Workspace Convention Pattern ${i}`,
        summary: "Keep atomic facts well linked and grounded in ingested sources.",
        accessCount: 12 - i,
      }),
    );
    const edges = patterns.map((p, i) =>
      makeEdge({
        id: `20000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        fromNodeId: p.id,
        toNodeId: hubs[2]!.id, // give non-anchor hub higher degree to verify anchor boost
        predicate: "part_of",
      }),
    );

    const rendered = renderWorkspacePrimer(
      { nodes: [...hubs, ...patterns], edges },
      [],
      { now: new Date("2026-12-12T12:00:00.000Z"), policy, pendingProposals: proposals },
    );

    assert.ok(
      rendered.primer.length <= PRIMER_MAX_CHARS,
      `primer length ${rendered.primer.length} must stay <= ${PRIMER_MAX_CHARS}`,
    );
    assert.equal(rendered.enforcement, "strict");
    assert.deepEqual(rendered.pinnedAnchors, ["operations-incidents", "architecture"]);
    assert.deepEqual(rendered.registeredKinds, ["incident", "rfc"]);
    assert.equal(rendered.pendingProposalCount, 1, "only pending proposals count");
    assert.ok(rendered.commonPredicates.includes("mitigates"));
    assert.equal(rendered.hubs[0]?.slug, "operations-incidents", "pinned anchor boosted ahead of degree");
    assert.match(rendered.primer, /Policy: strict\./);
    assert.match(rendered.primer, /### Pinned Anchors/);
    assert.match(rendered.primer, /### Kinds/);
    assert.match(rendered.primer, /`incident` \(claim \[cited\]\)/);
    assert.match(rendered.primer, /### Workspace Rules/);
    assert.match(rendered.primer, /Never store secrets/);
    assert.match(rendered.primer, /Aliases: `caused_by`→`depends_on`/);
    assert.match(rendered.primer, /1 pending policy proposal/);

    // Also verify buildWorkspacePrimer forwards policy & pendingProposals end-to-end
    const store = new InMemoryGraphStore();
    const built = await buildWorkspacePrimer(store, undefined, {
      policy,
      pendingProposals: proposals,
    });
    assert.equal(built.enforcement, "strict");
    assert.equal(built.pendingProposalCount, 1);
    assert.ok(built.primer.length <= PRIMER_MAX_CHARS);
  });
});

describe("workspace policy: TROVE_POLICY_FILE seed/export & migration SQL", () => {
  it("loadPolicyFile, seedPolicyFromFile (merge & replace), and exportPolicyJson round-trip cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trove-policy-"));
    try {
      const filePath = join(dir, "trove.policy.json");
      const filePolicy: WorkspacePolicy = {
        enforcement: "strict",
        kinds: {
          runbook: { baseType: "pattern", defaultHub: "production-stack" },
        },
        predicates: ["deploys_to"],
        predicateAliases: { caused_by: "depends_on" },
        anchors: ["production-stack"],
        rules: ["Every service change updates its runbook."],
        retention: { retireSupersededAfterDays: 30 },
      };
      await writeFile(filePath, exportPolicyJson(filePolicy), "utf8");

      const loaded = await loadPolicyFile(filePath);
      assert.deepEqual(loaded, filePolicy);

      const policyStore = new InMemoryPolicyStore();
      await policyStore.setPolicy("boot-owner", {
        anchors: ["existing-anchor"],
        rules: ["Existing human rule."],
      });

      // Default mode = merge preserves existing runtime rules/anchors
      const mergedSeed = await seedPolicyFromFile(policyStore, "boot-owner", filePath);
      assert.equal(mergedSeed.seeded, true);
      assert.deepEqual(mergedSeed.policy.anchors, ["existing-anchor", "production-stack"]);
      assert.deepEqual(mergedSeed.policy.rules, [
        "Existing human rule.",
        "Every service change updates its runbook.",
      ]);

      // Replace mode overwrites with file contents
      const replacedSeed = await seedPolicyFromFile(policyStore, "boot-owner", filePath, {
        mode: "replace",
      });
      assert.deepEqual(replacedSeed.policy, filePolicy);

      // Invalid JSON throws descriptive error
      const brokenPath = join(dir, "broken.json");
      await writeFile(brokenPath, "{not valid json", "utf8");
      await assert.rejects(() => loadPolicyFile(brokenPath), /Invalid JSON/);

      // Invalid schema throws descriptive error
      const badSchemaPath = join(dir, "bad-schema.json");
      await writeFile(badSchemaPath, JSON.stringify({ enforcement: "bogus" }), "utf8");
      await assert.rejects(() => loadPolicyFile(badSchemaPath), /Invalid workspace policy schema/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("046_workspace_policy.sql defines space_policy with RLS blocking anon and authenticated", async () => {
    const sql = await readFile(
      new URL("../db/migrations/046_workspace_policy.sql", import.meta.url),
      "utf8",
    );
    assert.match(sql, /create table if not exists space_policy/i);
    assert.match(sql, /owner_id text primary key/i);
    assert.match(sql, /policy jsonb not null default '\{\}'::jsonb/i);
    assert.match(sql, /proposals jsonb not null default '\[\]'::jsonb/i);
    assert.match(sql, /updated_at timestamptz not null default now\(\)/i);
    assert.match(sql, /alter table space_policy enable row level security/i);
    assert.match(sql, /revoke all on table space_policy from anon/i);
    assert.match(sql, /revoke all on table space_policy from authenticated/i);
  });
});

describe("workspace policy: HTTP router (/v1/policy)", () => {
  function createTestApp(auth: AuthContext | Response = makeAuth()) {
    const policyStore = new InMemoryPolicyStore();
    const seenScopes: TroveScope[][] = [];
    const router = createPolicyRouter({
      policyStore,
      authorizeRequest: async (_headers, scopes) => {
        seenScopes.push(scopes);
        return auth;
      },
    });
    const app = new Hono();
    app.onError((error, context) => {
      if (error instanceof ZodError) {
        return context.json({ error: "validation_error", issues: error.issues }, 400);
      }
      return context.json({ error: error.message }, 500);
    });
    app.route("/", router);
    return { app, policyStore, seenScopes };
  }

  it("serves GET /v1/policy, PUT /v1/policy (merge & replace), GET /v1/policy/export, and proposal approve/dismiss", async () => {
    const { app, policyStore, seenScopes } = createTestApp(
      makeAuth({ ownerId: "space-mine", sharedOwnerIds: ["space-team"], teamRole: "admin" }),
    );

    // 1. Initial GET returns empty policy + default resolved
    const initialRes = await app.request("/v1/policy");
    assert.equal(initialRes.status, 200);
    const initialBody = (await initialRes.json()) as {
      policy: WorkspacePolicy;
      resolved: { enforcement: string; predicates: string[] };
      proposals: PolicyProposal[];
    };
    assert.deepEqual(initialBody.policy, {});
    assert.equal(initialBody.resolved.enforcement, "nudge");
    assert.ok(initialBody.resolved.predicates.includes("part_of"));
    assert.deepEqual(initialBody.proposals, []);
    assert.deepEqual(seenScopes[0], ["graph:read"]);

    // 2. PUT merge updates incrementally
    const put1 = await app.request("/v1/policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "merge",
        policy: {
          anchors: ["core-project"],
          kinds: { incident: { baseType: "claim", defaultHub: "ops" } },
        },
      }),
    });
    assert.equal(put1.status, 200);
    assert.deepEqual(seenScopes[1], ["graph:write:update"]);

    const put2 = await app.request("/v1/policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "merge",
        policy: {
          enforcement: "strict",
          predicateAliases: { caused_by: "depends_on" },
        },
      }),
    });
    assert.equal(put2.status, 200);
    const put2Body = (await put2.json()) as { policy: WorkspacePolicy };
    assert.equal(put2Body.policy.enforcement, "strict");
    assert.deepEqual(put2Body.policy.anchors, ["core-project"]);
    assert.deepEqual(put2Body.policy.predicateAliases, { caused_by: "depends_on" });

    // 3. Export returns trove.policy.json attachment matching stored policy
    const exportRes = await app.request("/v1/policy/export");
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get("content-disposition") ?? "", /trove\.policy\.json/);
    const exportedJson = JSON.parse(await exportRes.text()) as WorkspacePolicy;
    assert.deepEqual(exportedJson, put2Body.policy);

    // 4. PUT replace overwrites cleanly
    const replaceRes = await app.request("/v1/policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "replace",
        policy: { rules: ["Only rule left."] },
      }),
    });
    assert.equal(replaceRes.status, 200);
    const replaceBody = (await replaceRes.json()) as { policy: WorkspacePolicy };
    assert.deepEqual(replaceBody.policy, { rules: ["Only rule left."] });

    // 5. Invalid policy body fails validation cleanly (400)
    const badRes = await app.request("/v1/policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "merge", policy: { enforcement: "invalid" } }),
    });
    assert.equal(badRes.status, 400);

    // 6. Proposal approve & dismiss endpoints
    await policyStore.addProposals("space-mine", [
      {
        id: "prop-1",
        kind: "add_predicate",
        title: "Add monitors",
        reason: "Seen 8 times",
        patch: { predicates: ["monitors"] },
      },
      {
        id: "prop-2",
        kind: "add_rule",
        title: "Noisy rule",
        reason: "Noise",
        patch: { rules: ["Ignore me"] },
      },
    ]);

    const approveRes = await app.request("/v1/policy/proposals/prop-1/approve", { method: "POST" });
    assert.equal(approveRes.status, 200);
    const approveBody = (await approveRes.json()) as {
      proposal: PolicyProposal;
      policy: WorkspacePolicy;
    };
    assert.equal(approveBody.proposal.status, "approved");
    assert.deepEqual(approveBody.policy.predicates, ["monitors"]);

    const dismissRes = await app.request("/v1/policy/proposals/prop-2/dismiss", { method: "POST" });
    assert.equal(dismissRes.status, 200);
    const dismissBody = (await dismissRes.json()) as {
      proposal: PolicyProposal;
      policy: WorkspacePolicy;
    };
    assert.equal(dismissBody.proposal.status, "dismissed");
    assert.deepEqual(dismissBody.policy.rules, ["Only rule left."]);

    const missingRes = await app.request("/v1/policy/proposals/unknown/approve", { method: "POST" });
    assert.equal(missingRes.status, 404);

    // 7. Team scope isolation (?scope=team)
    const teamPut = await app.request("/v1/policy?scope=team", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "replace", policy: { anchors: ["team-platform"] } }),
    });
    assert.equal(teamPut.status, 200);
    const teamGet = await app.request("/v1/policy?scope=team");
    assert.equal(teamGet.status, 200);
    const teamBody = (await teamGet.json()) as { policy: WorkspacePolicy };
    assert.deepEqual(teamBody.policy, { anchors: ["team-platform"] });

    // Mine policy stayed untouched
    const mineGet = await app.request("/v1/policy");
    const mineBody = (await mineGet.json()) as { policy: WorkspacePolicy };
    assert.equal(mineBody.policy.anchors, undefined);
  });

  it("lets a member read the team policy but not change it or settle its proposals", async () => {
    const { app, policyStore } = createTestApp(
      makeAuth({ ownerId: "space-mine", sharedOwnerIds: ["space-team"], teamRole: "member" }),
    );
    await policyStore.setPolicy("space-team", { enforcement: "strict" });
    await policyStore.addProposals("space-team", [
      { id: "prop-1", kind: "add_predicate", title: "Add monitors", reason: "Seen 8 times", patch: { predicates: ["monitors"] } },
    ]);
    const put = (path: string, body: object) =>
      app.request(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    for (const refused of [
      await put("/v1/policy?scope=team", { mode: "replace", policy: {} }),
      await put("/v1/policy", { space: "team", policy: { enforcement: "nudge" } }),
      await app.request("/v1/policy/proposals/prop-1/approve?scope=team", { method: "POST" }),
      await app.request("/v1/policy/proposals/prop-1/dismiss?scope=team", { method: "POST" }),
    ]) {
      assert.equal(refused.status, 403);
      assert.equal(((await refused.json()) as { error: string }).error, "team_admin_required");
    }

    const read = await app.request("/v1/policy?scope=team");
    assert.equal(read.status, 200);
    const body = (await read.json()) as { policy: WorkspacePolicy; proposals: PolicyProposal[] };
    assert.deepEqual(body.policy, { enforcement: "strict" });
    assert.equal(body.proposals.length, 1);
    assert.equal((await put("/v1/policy", { policy: { enforcement: "strict" } })).status, 200, "a member lost control of their own policy");
  });

  it("returns 404 on ?scope=team when caller has no team and passes through auth rejections", async () => {
    const { app } = createTestApp(makeAuth({ ownerId: "solo-space", sharedOwnerIds: [] }));
    const noTeamRes = await app.request("/v1/policy?scope=team");
    assert.equal(noTeamRes.status, 404);

    const unauth = createTestApp(Response.json({ error: "missing_token" }, { status: 401 }));
    const unauthRes = await unauth.app.request("/v1/policy");
    assert.equal(unauthRes.status, 401);
  });
});
