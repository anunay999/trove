import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { remember } from "../src/agentOps.js";
import { DREAM_PAGE_MARKER, isDreamPage, performDream } from "../src/dream.js";
import {
  adaptDreamModel,
  createLlmDreamModel,
  parseConflictClassification,
  parseDraftedSkill,
  parseEntityNarrative,
  parseSynthesizedPattern,
  type HybridDreamModel,
} from "../src/dreamModel.js";
import {
  InMemoryGraduatedSkillStore,
  PgGraduatedSkillStore,
  normalizeSkillSlug,
  renderGraduatedSkillMarkdown,
} from "../src/graduatedSkills.js";
import type { DreamModel } from "../src/jobs.js";
import { createGraduatedSkillsRouter } from "../src/routes/skills.js";
import { createWorkspaceSkillsExtension } from "../src/skills.js";
import { InMemoryGraphStore } from "../src/store.js";
import { makeAuth, sleep } from "./helpers.js";

describe("hybrid dream v2 (2-stage sieve -> optional budgeted LLM) & graduated skills", () => {
  it("Stage 1 runs at $0 with no LLM: preserves deterministic checks and discovers semantic conflicts, orphans, policy proposals, and skill candidates", async () => {
    const store = new InMemoryGraphStore();

    // Hub + linked notes
    const billingHub = await remember(store, {
      title: "Billing platform",
      type: "project",
      summary: "Core billing platform and refund workflows.",
    });

    // Non-numeric policy note
    await store.ingest({
      kind: "agent_note",
      title: "Refund policy v1",
      contentText: "Billing refund policy allows instant self-service refunds for all customers.",
      metadata: {},
    });
    const policyNote = await remember(store, {
      title: "Billing refund policy",
      type: "claim",
      summary: "Billing refund policy allows instant self-service refunds for all customers.",
      evidence: [{ quote: "Billing refund policy allows instant self-service refunds for all customers." }],
      links: [{ toSlug: billingHub.node.slug, predicate: "part_of" }],
    });

    await sleep(5);
    const laterPolicy = await store.ingest({
      kind: "agent_note",
      title: "Refund policy v2",
      contentText: "Update: Billing refund policy changed and now requires manager approval; self-service refunds are disabled.",
      metadata: {},
    });

    // Orphan note that lexically overlaps with Billing platform hub
    const orphan = await remember(store, {
      title: "Billing platform webhook retry",
      type: "claim",
      summary: "Billing platform retries failed Stripe webhooks with exponential backoff.",
    });

    // Off-vocabulary predicate spike (>= 3 active edges using "escalates_to")
    const otherNodes = [];
    for (let i = 1; i <= 3; i += 1) {
      const node = await remember(store, {
        title: `Incident drill ${i}`,
        type: "claim",
        summary: `kind: runbook\nIncident drill ${i} checklist for on-call responders.`,
        links: [{ toSlug: billingHub.node.slug, predicate: "escalates_to" }],
      });
      otherNodes.push(node);
    }

    // High-utility procedural pattern cluster (boosted via reads + helpedCounts)
    const pattern = await remember(store, {
      title: "Stripe dispute triage",
      type: "pattern",
      summary: "Verify charge metadata, gather delivery logs, and submit evidence within 48 hours.",
      content: "1. Pull charge ID.\n2. Attach delivery proof.\n3. Submit response.",
      links: [{ toSlug: billingHub.node.slug, predicate: "part_of" }],
    });
    // Bump access count via reads
    for (let i = 0; i < 3; i += 1) {
      await store.read({ nodeId: pattern.node.id });
    }
    await store.flushActivation();

    const result = await performDream(store, {
      pages: false,
      helpedCounts: { [pattern.node.id]: 3 },
    });

    // Zero LLM calls when dreamModel is omitted
    assert.equal(result.llmCallsUsed, 0);
    assert.deepEqual(result.semanticConflictsResolved, []);
    assert.deepEqual(result.synthesizedPatterns, []);
    assert.deepEqual(result.graduatedSkillDrafts, []);

    // Non-numeric policy change is caught in Stage 1 semanticConflictCandidates without polluting numeric newerSourceConflicts
    assert.equal(
      result.newerSourceConflicts.some((c) => c.nodeId === policyNote.node.id),
      false,
      "non-numeric conflict should not pollute strict numeric newerSourceConflicts",
    );
    const conflictCandidate = result.semanticConflictCandidates.find((c) => c.nodeId === policyNote.node.id);
    assert.ok(conflictCandidate, "Stage 1 should surface non-numeric policy conflict candidate");
    assert.equal(conflictCandidate.sourceId, laterPolicy.source.id);
    assert.equal(conflictCandidate.numericChange, false);

    // Orphan-to-hub attachment candidate
    const orphanMatch = result.orphanCandidates.find((c) => c.nodeId === orphan.node.id);
    assert.ok(orphanMatch, "Stage 1 should suggest attaching orphan to overlapping hub");
    assert.equal(orphanMatch.suggestedHubId, billingHub.node.id);

    // Policy proposals: off-vocabulary predicate spike + unmapped kind cluster
    const predProposal = result.policyProposals.find((p) => p.kind === "predicate" && p.value === "escalates_to");
    assert.ok(predProposal, "Stage 1 should propose off-vocabulary predicate spike");
    assert.equal(predProposal.count, 3);

    const kindProposal = result.policyProposals.find((p) => p.kind === "node_kind" && p.value === "runbook");
    assert.ok(kindProposal, "Stage 1 should propose unmapped kind cluster");
    assert.equal(kindProposal.count, 3);

    // Skill candidates from high-utility pattern cluster
    const skillCandidate = result.skillCandidates.find((c) => c.nodeIds.includes(pattern.node.id));
    assert.ok(skillCandidate, "Stage 1 should identify high-utility procedural pattern cluster");
    assert.equal(skillCandidate.totalHelpedCount, 3);
    assert.ok(skillCandidate.utilityScore >= 9);
  });

  it("Stage 2 resolves non-numeric conflicts, synthesizes patterns, writes ELI5 entity pages, and drafts skills into graduatedSkillStore", async () => {
    const store = new InMemoryGraphStore();
    const skillStore = new InMemoryGraduatedSkillStore();
    const ownerId = "owner-alpha";
    const ownerContext = { ownerId };

    const hub = await remember(store, {
      title: "Payments gateway",
      type: "project",
      summary: "Payments gateway service and checkout policies.",
    }, ownerContext);

    // 4 claims linked to hub -> dense hub (>= 4 claims) + >= 3 notes for entity page
    await store.ingest({
      kind: "agent_note",
      title: "Auth policy v1",
      contentText: "Payments gateway auth policy uses static API keys for partner callbacks.",
      metadata: {},
    }, ownerContext);
    const policyClaim = await remember(store, {
      title: "Payments gateway auth policy",
      type: "claim",
      summary: "Payments gateway auth policy uses static API keys for partner callbacks.",
      evidence: [{ quote: "Payments gateway auth policy uses static API keys for partner callbacks." }],
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, ownerContext);

    await remember(store, {
      title: "Payments gateway idempotency key",
      type: "claim",
      summary: "Every charge request must include an Idempotency-Key header valid for 24h.",
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, ownerContext);
    await remember(store, {
      title: "Payments gateway timeout budget",
      type: "claim",
      summary: "Upstream processor calls time out after 4s and retry once on 503.",
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, ownerContext);
    await remember(store, {
      title: "Payments gateway ledger write",
      type: "claim",
      summary: "Double-entry ledger rows commit in the same transaction as webhook receipts.",
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, ownerContext);

    // High-utility procedural pattern linked to hub
    const runbookPattern = await remember(store, {
      title: "Payments webhook replay procedure",
      type: "pattern",
      summary: "Replay dead-lettered Stripe events in chronological order with idempotency checks.",
      content: "1. Inspect DLQ.\n2. Verify idempotency key.\n3. Replay oldest-first.",
      links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
    }, ownerContext);

    await sleep(5);
    await store.ingest({
      kind: "agent_note",
      title: "Auth policy v2",
      contentText: "Security update: Payments gateway auth policy replaced static API keys with HMAC-SHA256 webhook signatures.",
      metadata: {},
    }, ownerContext);

    const mockCalls: string[] = [];
    const mockModel: HybridDreamModel = {
      model: "mock-dream-v2",
      async classifyConflict(input) {
        mockCalls.push(`classifyConflict:${input.noteTitle}`);
        return {
          verdict: "superseded",
          confidence: 0.94,
          revisedSummary: "Payments gateway auth policy now requires HMAC-SHA256 webhook signatures instead of static API keys.",
          reason: "Newer security update explicitly replaced static API keys with HMAC-SHA256 signatures.",
        };
      },
      async synthesizePattern(input) {
        mockCalls.push(`synthesizePattern:${input.hubTitle}`);
        return {
          title: "Payments gateway resilience contract",
          summary: "Combine idempotency keys, short upstream timeouts, and transactional ledger writes.",
          content: "## Resilience Contract\nAlways pair Idempotency-Key headers with transactional ledger commits and bounded 4s upstream timeouts.",
        };
      },
      async writeEntityNarrative(input) {
        mockCalls.push(`writeEntityNarrative:${input.hubTitle}`);
        return `**${input.hubTitle} in plain English:** handles checkout charges safely using idempotency keys, transactional ledger entries, and bounded timeouts.`;
      },
      async draftSkill(input) {
        mockCalls.push(`draftSkill:${input.title}`);
        return {
          slug: "payments-webhook-replay",
          title: "Payments Webhook Replay",
          description: "Safely replay dead-lettered payment webhooks without double-charging.",
          bodyMarkdown: "# Payments Webhook Replay\n\n## Steps\n1. Inspect DLQ.\n2. Verify idempotency keys.\n3. Replay oldest-first.",
        };
      },
    };

    const result = await performDream(store, {
      ownerId,
      pages: true,
      dreamModel: mockModel,
      llmBudget: 15,
      graduatedSkillStore: skillStore,
      helpedCounts: { [runbookPattern.node.id]: 4 },
    });

    // 1. Non-numeric conflict resolved non-destructively
    assert.equal(result.semanticConflictsResolved.length, 1);
    const resolved = result.semanticConflictsResolved[0]!;
    assert.equal(resolved.nodeId, policyClaim.node.id);
    assert.equal(resolved.verdict, "superseded");
    assert.equal(resolved.action, "superseded_flagged");
    // Note is NOT hard-deleted or overwritten
    const readClaim = await store.read({ nodeId: policyClaim.node.id }, undefined, { trackAccess: false });
    assert.ok(readClaim, "resolved conflict note must never be hard-deleted");
    assert.equal(readClaim.summary, "Payments gateway auth policy uses static API keys for partner callbacks.");
    assert.ok(
      readClaim.annotations.some((a) => a.motivation === "supersedes" && a.body.via === "hybrid-dream-v2"),
      "non-destructive review annotation should be attached",
    );

    // 2. Cross-note pattern synthesized and linked to hub
    assert.equal(result.synthesizedPatterns.length, 1);
    const patternRecord = result.synthesizedPatterns[0]!;
    assert.equal(patternRecord.hubId, hub.node.id);
    assert.equal(patternRecord.sourceNodeIds.length, 4);
    const savedPattern = await store.read({ nodeId: patternRecord.nodeId }, undefined, { trackAccess: false });
    assert.ok(savedPattern);
    assert.equal(savedPattern.type, "pattern");

    // 3. Narrative ELI5 entity page generated and still recognized as dream page
    assert.ok(result.pages.written.includes(`${hub.node.slug}-page`));
    const entityPage = await store.read({ slug: `${hub.node.slug}-page` }, undefined, { trackAccess: false });
    assert.ok(entityPage);
    assert.equal(isDreamPage(entityPage), true);
    assert.ok(entityPage.content?.startsWith(DREAM_PAGE_MARKER));
    assert.match(entityPage.content ?? "", /in plain English:/);

    // 4. Skill draft saved to graduatedSkillStore with status "candidate"
    assert.equal(result.graduatedSkillDrafts.length, 1);
    const draft = result.graduatedSkillDrafts[0]!;
    assert.equal(draft.slug, "payments-webhook-replay");
    assert.equal(draft.status, "candidate");
    assert.equal(result.llmCallsUsed, 4);
    assert.equal(mockCalls.length, 4);

    // Candidate is NOT yet exposed to MCP until approved
    const beforeApprove = await skillStore.toDynamicWorkspaceSkills(ownerId);
    assert.equal(beforeApprove.length, 0);

    // 5. Approve via HTTP router -> exposed via toDynamicWorkspaceSkills & SEP-2640 SkillsExtension
    const router = createGraduatedSkillsRouter({
      graduatedSkillStore: skillStore,
      authorizeRequest: async () => makeAuth({ ownerId, actorId: `user:${ownerId}`, mode: "api_key", interfaceId: "http", scopes: ["graph:read", "graph:write:update"] }),
    });

    const listRes = await router.request("http://localhost/v1/graduated-skills?status=candidate");
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { skills: Array<{ id: string; slug: string; status: string }> };
    assert.equal(listBody.skills.length, 1);
    assert.equal(listBody.skills[0]!.id, draft.id);

    const badStatusRes = await router.request("http://localhost/v1/graduated-skills?status=bogus");
    assert.equal(badStatusRes.status, 400);

    const approveRes = await router.request(`http://localhost/v1/graduated-skills/${draft.id}/approve`, {
      method: "POST",
    });
    assert.equal(approveRes.status, 200);
    const approvedBody = (await approveRes.json()) as { skill: { id: string; status: string } };
    assert.equal(approvedBody.skill.status, "active");

    const dynamicSkills = await skillStore.toDynamicWorkspaceSkills(ownerId);
    assert.equal(dynamicSkills.length, 1);
    assert.equal(dynamicSkills[0]!.name, "payments-webhook-replay");
    const renderedMd = await dynamicSkills[0]!.render();
    assert.ok(renderedMd);
    assert.match(renderedMd, /^---\nname: payments-webhook-replay\n/);

    // Verify full SEP-2640 compatibility with skillEntry and createWorkspaceSkillsExtension
    const parsedEntry = await skillEntry(dynamicSkills[0]!.name, { "SKILL.md": renderedMd });
    assert.equal(parsedEntry.frontmatter.name, "payments-webhook-replay");
    assert.equal(parsedEntry.frontmatter.description, "Safely replay dead-lettered payment webhooks without double-charging.");
    const extension = createWorkspaceSkillsExtension({ dynamicSkills });
    assert.ok(extension);

    // A later run redrafts the same slug: the approved skill is not reported as drafted again.
    const rerun = await performDream(store, {
      ownerId,
      dreamModel: mockModel,
      llmBudget: 15,
      graduatedSkillStore: skillStore,
      helpedCounts: { [runbookPattern.node.id]: 4 },
    });
    assert.ok(mockCalls.filter((call) => call.startsWith("draftSkill:")).length > 1);
    assert.deepEqual(rerun.graduatedSkillDrafts, []);

    // Archive removes it from active MCP skills
    const archiveRes = await router.request(`http://localhost/v1/graduated-skills/${draft.id}/archive`, {
      method: "POST",
    });
    assert.equal(archiveRes.status, 200);
    assert.equal((await skillStore.toDynamicWorkspaceSkills(ownerId)).length, 0);

    // Unknown ID returns 404
    const missingRes = await router.request("http://localhost/v1/graduated-skills/00000000-0000-0000-0000-000000000000/approve", {
      method: "POST",
    });
    assert.equal(missingRes.status, 404);
  });

  it("enforces hard llmBudget ceiling and falls back seamlessly to deterministic entity pages", async () => {
    const store = new InMemoryGraphStore();

    const hub = await remember(store, {
      title: "Search cluster",
      type: "infrastructure",
      summary: "Search indexing cluster.",
    });

    // 4 claims + 4 conflicting newer sources so Stage 2 has plenty of work
    for (let i = 1; i <= 4; i += 1) {
      await remember(store, {
        title: `Search shard policy ${i}`,
        type: "claim",
        summary: `Search shard policy ${i} replicates across primary racks only.`,
        links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
      });
    }
    await sleep(5);
    for (let i = 1; i <= 4; i += 1) {
      await store.ingest({
        kind: "agent_note",
        title: `Shard policy update ${i}`,
        contentText: `Update: Search shard policy ${i} changed and now replicates across multi-region zones instead.`,
        metadata: {},
      });
    }

    let totalInvocations = 0;
    const countingModel: HybridDreamModel = {
      async classifyConflict() {
        totalInvocations += 1;
        return { verdict: "contradiction", confidence: 0.85, reason: "policy changed" };
      },
      async synthesizePattern() {
        totalInvocations += 1;
        return { title: "Should not run", summary: "Budget exhausted", content: "Budget exhausted" };
      },
      async writeEntityNarrative() {
        totalInvocations += 1;
        return "Should not run because budget is 2";
      },
      async draftSkill() {
        totalInvocations += 1;
        return null;
      },
    };

    const result = await performDream(store, {
      pages: true,
      dreamModel: countingModel,
      llmBudget: 2,
    });

    assert.equal(result.semanticConflictCandidates.length, 4);
    assert.equal(result.llmCallsUsed, 2, "must stop strictly at llmBudget");
    assert.equal(totalInvocations, 2, "model must not be called past llmBudget");
    assert.equal(result.semanticConflictsResolved.length, 2);
    assert.equal(result.synthesizedPatterns.length, 0);

    // Entity page STILL written using deterministic renderEntityPage fallback!
    assert.ok(result.pages.written.includes(`${hub.node.slug}-page`));
    const page = await store.read({ slug: `${hub.node.slug}-page` }, undefined, { trackAccess: false });
    assert.ok(page);
    assert.equal(isDreamPage(page), true);
    assert.match(page.content ?? "", /It quotes the current notes linked to it/);
  });

  it("createLlmDreamModel returns null when unconfigured, parses strict JSON fail-open, and adaptDreamModel adapts JobHost.dreamModel", async () => {
    // Explicit null provider -> graceful null
    assert.equal(createLlmDreamModel({ provider: null }), null);

    // Strict JSON parsers fail-open cleanly
    assert.equal(parseConflictClassification("not json").verdict, "compatible");
    assert.equal(parseConflictClassification("not json").confidence, 0);
    assert.deepEqual(
      parseConflictClassification('```json\n{"verdict":"contradiction","confidence":1.5,"reason":"conflicts"}\n```'),
      { verdict: "contradiction", confidence: 1, reason: "conflicts" },
    );
    assert.equal(parseSynthesizedPattern('{"skip":true}'), null);
    assert.equal(parseSynthesizedPattern("garbage"), null);
    assert.equal(parseEntityNarrative('{"narrative":"Clean overview."}'), "Clean overview.");
    assert.equal(parseDraftedSkill('{"slug":"My Skill!!","title":"My Skill","description":"Helps do X","bodyMarkdown":"# Steps"}')?.slug, "my-skill");

    // adaptDreamModel wraps a bare JobHost.dreamModel (`complete`-only) and enforces maxCallsPerRun
    let rawCalls = 0;
    const rawDreamModel: DreamModel = {
      model: "raw-test-model",
      async complete({ prompt }) {
        rawCalls += 1;
        if (prompt.includes("Compare the existing memory note")) {
          return JSON.stringify({ verdict: "superseded", confidence: 0.9, reason: "newer rule" });
        }
        return JSON.stringify({ narrative: "Plain narrative summary." });
      },
    };
    const adapted = adaptDreamModel(rawDreamModel, { maxCallsPerRun: 2 });
    const c1 = await adapted.classifyConflict({
      noteTitle: "Deploy rule",
      noteSummary: "Deploy on Fridays.",
      sourceExcerpt: "Deploy rule changed: never deploy on Fridays.",
    });
    assert.equal(c1.verdict, "superseded");
    const n1 = await adapted.writeEntityNarrative({
      hubTitle: "Deploy",
      notes: [{ title: "Deploy rule", summary: "No Friday deploys", updatedAt: "2026-12-12T00:00:00Z" }],
    });
    assert.equal(n1, "Plain narrative summary.");
    // 3rd call hits maxCallsPerRun=2 and fails open without invoking underlying complete()
    const n2 = await adapted.writeEntityNarrative({
      hubTitle: "Deploy",
      notes: [{ title: "Deploy rule", summary: "No Friday deploys", updatedAt: "2026-12-12T00:00:00Z" }],
    });
    assert.equal(n2, null);
    assert.equal(rawCalls, 2);
  });

  it("keeps approved and archived skill text through a redraft while candidates still update", async () => {
    const skills = new InMemoryGraduatedSkillStore();
    const first = { slug: "deploy", title: "Deploy", description: "Approved steps.", bodyMarkdown: "# Approved", sourceNodeIds: ["a"] };
    const redraft = { slug: "deploy", title: "Deploy v2", description: "New steps.", bodyMarkdown: "# Redraft", sourceNodeIds: ["b"], helpedEvidenceCount: 9 };

    const candidate = await skills.upsertCandidate("o", first);
    assert.equal((await skills.upsertCandidate("o", redraft)).bodyMarkdown, "# Redraft");
    await skills.upsertCandidate("o", first);

    for (const status of ["active", "archived"] as const) {
      const reviewed = await skills.setStatus("o", candidate.id, status);
      assert.deepEqual(await skills.upsertCandidate("o", redraft), reviewed);
      assert.deepEqual(await skills.upsertCandidate("o", { ...redraft, status: "candidate" }), reviewed);
      assert.deepEqual(await skills.list("o"), [reviewed]);
    }

    // Postgres: the conflict update skips reviewed rows, then the stored row is read back.
    const queries: string[] = [];
    const pgStore = new PgGraduatedSkillStore({
      query: (async (sql: string) => {
        queries.push(sql);
        return {
          rows: /^\s*insert/i.test(sql)
            ? []
            : [{ id: "1", owner_id: "o", slug: "deploy", title: "Deploy", body_markdown: "# Approved", status: "active" }],
        };
      }) as unknown as import("pg").Pool["query"],
    });
    assert.equal((await pgStore.upsertCandidate("o", redraft)).bodyMarkdown, "# Approved");
    assert.match(queries[0]!, /do update set[\s\S]+where graduated_skill\.status not in \('active', 'archived'\)\s+returning/i);
    assert.match(queries[1]!, /where owner_id = \$1 and slug = \$2/i);
  });

  it("normalizes skill slugs, renders YAML-safe SKILL.md, and PgGraduatedSkillStore executes expected SQL", async () => {
    assert.equal(normalizeSkillSlug("  Deploy: Zero-Downtime!!  "), "deploy-zero-downtime");
    assert.equal(normalizeSkillSlug("!!!"), "workspace-skill");

    const md = renderGraduatedSkillMarkdown({
      slug: "deploy-checklist",
      title: "Deploy Checklist",
      description: "Use when deploying: verify migrations & health checks",
      bodyMarkdown: "---\nname: old\ndescription: old\n---\n\n# Deploy Checklist\n\n- Run migrations.",
    });
    const entry = await skillEntry("deploy-checklist", { "SKILL.md": md });
    assert.equal(entry.frontmatter.name, "deploy-checklist");
    assert.equal(entry.frontmatter.description, "Use when deploying: verify migrations & health checks");

    // Verify PgGraduatedSkillStore query wiring against a lightweight mock pool
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const now = new Date("2026-12-12T12:00:00Z");
    const mockRow = {
      id: "11111111-1111-4111-8111-111111111111",
      owner_id: "owner-pg",
      slug: "pg-skill",
      title: "PG Skill",
      description: "Postgres backed skill",
      body_markdown: "# PG Skill\n\nBody.",
      source_node_ids: ["node-1"],
      status: "active" as const,
      helped_evidence_count: 5,
      created_at: now,
      updated_at: now,
    };
    const pgStore = new PgGraduatedSkillStore({
      query: (async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return { rows: [mockRow] };
      }) as unknown as import("pg").Pool["query"],
    });

    const upserted = await pgStore.upsertCandidate("owner-pg", {
      slug: "pg-skill",
      title: "PG Skill",
      description: "Postgres backed skill",
      bodyMarkdown: "# PG Skill\n\nBody.",
      sourceNodeIds: ["node-1", "node-1"],
      helpedEvidenceCount: 5,
    });
    assert.equal(upserted.slug, "pg-skill");
    assert.equal(upserted.helpedEvidenceCount, 5);
    assert.match(queries[0]!.sql, /on conflict \(owner_id, slug\) do update/i);

    const dynamic = await pgStore.toDynamicWorkspaceSkills("owner-pg");
    assert.equal(dynamic.length, 1);
    assert.equal(dynamic[0]!.name, "pg-skill");
    assert.match(queries[1]!.sql, /where owner_id = \$1 and status = \$2/i);

    const updated = await pgStore.setStatus("owner-pg", mockRow.id, "archived");
    assert.ok(updated);
    assert.match(queries[2]!.sql, /update graduated_skill/i);
  });
});
