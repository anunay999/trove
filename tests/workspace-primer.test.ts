import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { readFileSync } from "node:fs";
import type { AuthContext } from "../src/auth.js";
import type { GraphNode } from "../src/contracts.js";
import type { GraphLintFinding, GraphOperationContext, GraphStore } from "../src/graphCore.js";
import {
  composeMcpInstructions,
  createTroveMcpServer,
  createTroveMcpServerWithPrimer,
  safeBuildWorkspacePrimer,
} from "../src/mcpTools.js";
import { listSkills, loadMcpSkillCatalog, skillsIndexMarkdown } from "../src/skills.js";
import { InMemoryGraphStore } from "../src/store.js";
import { TROVE_AGENT_DOCTRINE } from "../src/toolDefinitions.js";
import { InMemoryPolicyStore, resolveWorkspacePolicy } from "../src/workspacePolicy.js";
import {
  buildWorkspacePrimer,
  CANONICAL_PREDICATES,
  PRIMER_MAX_CHARS,
  renderWorkspaceGuideSkill,
  renderWorkspacePrimer,
  WORKSPACE_GUIDE_RESOURCE_URI,
  WORKSPACE_GUIDE_SKILL_DESCRIPTION,
  WORKSPACE_GUIDE_SKILL_NAME,
  WORKSPACE_GUIDE_SKILL_URI,
} from "../src/workspacePrimer.js";
import { makeAuth, makeEdge as baseMakeEdge, makeNode as baseMakeNode } from "./helpers.js";

const makeNode = (overrides: Partial<GraphNode> = {}): GraphNode =>
  baseMakeNode({ summary: "Summary for test node", updatedAt: "2026-12-10T00:00:00.000Z", ...overrides });

const makeEdge = (from: GraphNode, to: GraphNode, predicate: string, recordedAt = "2026-12-11T00:00:00.000Z") =>
  baseMakeEdge(from, to, predicate, recordedAt);

const authFor = (ownerId: string, sharedOwnerIds?: string[]): AuthContext =>
  makeAuth({
    ownerId,
    ...(sharedOwnerIds ? { sharedOwnerIds } : {}),
    scopes: ["graph:read", "graph:write:capture", "graph:write:link", "graph:write:ingest"],
    interfaceId: "test-mcp",
  });

describe("workspace primer: renderer", () => {
  it("returns starter bootstrap guide and templates when the workspace is empty", () => {
    const result = renderWorkspacePrimer({ nodes: [], edges: [] }, [], {
      now: new Date("2026-12-12T00:00:00.000Z"),
    });

    assert.equal(result.isEmpty, true);
    assert.equal(result.needsStarterSeed, true);
    assert.deepEqual(result.hubs, []);
    assert.deepEqual(result.topPatterns, []);
    assert.deepEqual(result.commonPredicates, [...CANONICAL_PREDICATES]);
    assert.equal(result.attentionCount, 0);
    assert.ok(result.starterTemplates && result.starterTemplates.length >= 3);
    for (const template of result.starterTemplates) {
      assert.ok(template.hubs.length >= 4 && template.hubs.length <= 6);
    }
    assert.match(result.primer, /Starter Seed Guide/);
    assert.match(result.primer, /README\.md/);
    assert.match(result.primer, /AGENTS\.md/);
    assert.ok(result.primer.length <= PRIMER_MAX_CHARS);
  });

  it("includes top hubs with slugs, active patterns, predicates, and attention counts on populated workspaces", () => {
    const billing = makeNode({ type: "project", slug: "billing-core", title: "Billing Core", accessCount: 4 });
    const infra = makeNode({ type: "infrastructure", slug: "postgres-primary", title: "Postgres Primary", accessCount: 2 });
    const arch = makeNode({ type: "domain", slug: "architecture", title: "Architecture", accessCount: 5 });
    const supersededHub = makeNode({ type: "project", slug: "old-billing", title: "Old Billing", accessCount: 99 });
    const pattern = makeNode({
      type: "pattern",
      slug: "idempotent-webhooks",
      title: "Idempotent Webhooks",
      summary: "Always key webhook handlers by event id before mutating state.",
      accessCount: 12,
    });
    const decision = makeNode({
      type: "decision",
      slug: "no-friday-deploys",
      title: "No Friday Deploys",
      summary: "Freeze production deploys after Friday noon UTC.",
      accessCount: 8,
    });
    const claim = makeNode({ type: "claim", slug: "stripe-retries", title: "Stripe Retries 72h" });
    const orphan = makeNode({ type: "claim", slug: "stray-note", title: "Stray Note" });

    const edges = [
      makeEdge(pattern, billing, "part_of"),
      makeEdge(decision, billing, "decided_for"),
      makeEdge(claim, billing, "part_of"),
      makeEdge(billing, infra, "depends_on"),
      makeEdge(decision, arch, "part_of"),
      makeEdge(billing, supersededHub, "supersedes"),
    ];

    const findings: GraphLintFinding[] = [
      {
        code: "reconcile_contradiction",
        severity: "warning",
        entityTable: "node",
        entityId: claim.id,
        message: "Stripe retry window conflicts with legacy billing policy.",
      },
      {
        code: "orphan_node",
        severity: "warning",
        entityTable: "node",
        entityId: orphan.id,
        message: "Node has no active links.",
      },
    ];

    const result = renderWorkspacePrimer(
      { nodes: [billing, infra, arch, supersededHub, pattern, decision, claim, orphan], edges },
      findings,
      { now: new Date("2026-12-12T00:00:00.000Z") },
    );

    assert.equal(result.isEmpty, false);
    assert.equal(result.needsStarterSeed, false);
    assert.equal(result.starterTemplates, undefined);

    // Top hubs ranked by degree; superseded hub excluded.
    assert.equal(result.hubs[0]?.slug, "billing-core");
    assert.equal(result.hubs[0]?.degree, 5);
    assert.ok(!result.hubs.some((hub) => hub.slug === "old-billing"), "superseded hub must not appear");

    // Top patterns & decisions ranked by access count.
    assert.deepEqual(
      result.topPatterns.map((p) => p.slug),
      ["idempotent-webhooks", "no-friday-deploys"],
    );

    // Predicates ordered by frequency in active edges.
    assert.equal(result.commonPredicates[0], "part_of");
    assert.ok(result.commonPredicates.includes("decided_for"));
    assert.ok(result.commonPredicates.includes("depends_on"));

    // Attention counts & top 2 whispers.
    assert.equal(result.orphanCount, 1);
    assert.equal(result.reviewCount, 1);
    assert.equal(result.attentionCount, 2);
    assert.equal(result.attention.length, 2);
    assert.equal(result.attention[0]?.kind, "contradiction");
    assert.equal(result.attention[1]?.kind, "orphan_node");

    // Compact markdown primer checks.
    assert.match(result.primer, /`billing-core` \(project, 5 links\)/);
    assert.match(result.primer, /`idempotent-webhooks` \(pattern, 12×\)/);
    assert.match(result.primer, /`part_of`/);
    assert.match(result.primer, /1 orphan, 1 review item/);
    assert.ok(result.primer.length <= PRIMER_MAX_CHARS);

    // Explicit includeStarterPlan forces starterTemplates even when hubs >= 3.
    const withStarter = renderWorkspacePrimer(
      { nodes: [billing, infra, arch], edges: [] },
      [],
      { includeStarterPlan: true },
    );
    assert.ok(withStarter.starterTemplates && withStarter.starterTemplates.length >= 3);
  });

  it("keeps the markdown primer within the compact token budget even on large graphs", () => {
    const hubs = Array.from({ length: 15 }, (_, i) =>
      makeNode({
        type: "project",
        slug: `project-hub-${i}`,
        title: `Very Long Project Hub Title Number ${i} For Budget Stress Testing`,
        accessCount: 20 - i,
      }),
    );
    const patterns = Array.from({ length: 12 }, (_, i) =>
      makeNode({
        type: "pattern",
        slug: `pattern-rule-${i}`,
        title: `Living Workspace Pattern Rule ${i} With Detailed Explanation`,
        summary: "Detailed workspace convention explaining every operational detail and guardrail. ".repeat(4),
        accessCount: 30 - i,
      }),
    );
    const edges = patterns.map((p, i) => makeEdge(p, hubs[i % hubs.length]!, "part_of"));
    const result = renderWorkspacePrimer({ nodes: [...hubs, ...patterns], edges });

    assert.equal(result.hubs.length, 8);
    assert.equal(result.topPatterns.length, 5);
    assert.ok(result.primer.length <= PRIMER_MAX_CHARS, `primer length ${result.primer.length} exceeded ${PRIMER_MAX_CHARS}`);
    const estimatedTokens = Math.ceil(result.primer.length / 4);
    assert.ok(estimatedTokens <= 375, `estimated tokens ${estimatedTokens} should stay compact`);
  });

  it("renders a deterministic SEP-2640 SKILL.md document", () => {
    const hub = makeNode({ type: "project", slug: "trove-core", title: "Trove Core" });
    const primerA = renderWorkspacePrimer({ nodes: [hub], edges: [] }, [], { now: new Date("2026-12-12T01:00:00.000Z") });
    const primerB = renderWorkspacePrimer({ nodes: [hub], edges: [] }, [], { now: new Date("2026-12-12T01:05:00.000Z") });

    const skillA = renderWorkspaceGuideSkill(primerA);
    const skillB = renderWorkspaceGuideSkill(primerB);

    assert.equal(skillA, skillB, "rendered SKILL.md must be deterministic across timestamps");
    assert.match(skillA, new RegExp(`^---\\nname: ${WORKSPACE_GUIDE_SKILL_NAME}\\ndescription: ${WORKSPACE_GUIDE_SKILL_DESCRIPTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n---`));
    assert.match(skillA, /`trove-core`/);
  });
});

describe("workspace primer: MCP tool, resources, dynamic skill & instructions", () => {
  /**
   * InMemoryGraphStore is a single-tenant test double that seeds a demo node
   * and ignores context.ownerId on exportGraph/lint. Wrapping one store per
   * ownerId lets us verify strict tenant isolation, empty-workspace orient,
   * and team-space scoping without requiring a live Postgres instance.
   */
  function createTenantTestStore() {
    const stores = new Map<string, InMemoryGraphStore>();
    const forOwner = (context?: GraphOperationContext): InMemoryGraphStore => {
      const key = context?.ownerId ?? "__default__";
      let entry = stores.get(key);
      if (!entry) {
        entry = new InMemoryGraphStore();
        // Retire the seeded demo node so new workspaces start truly empty.
        const seeded = entry.exportGraph();
        if (seeded.nodes.length > 0) {
          entry.tombstoneNodes(seeded.nodes.map((n) => n.id));
        }
        stores.set(key, entry);
      }
      return entry;
    };

    const base = forOwner();
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "capture") return (input: Parameters<GraphStore["capture"]>[0], ctx?: GraphOperationContext) => forOwner(ctx).capture(input, ctx);
        if (prop === "link") return (input: Parameters<GraphStore["link"]>[0], ctx?: GraphOperationContext) => forOwner(ctx).link(input, ctx);
        if (prop === "read") return (input: Parameters<GraphStore["read"]>[0], ctx?: GraphOperationContext) => forOwner(ctx).read(input, ctx);
        if (prop === "exportGraph") return (ctx?: GraphOperationContext, opts?: { includeContent?: boolean; includeViews?: boolean }) => forOwner(ctx).exportGraph(ctx, opts);
        if (prop === "lint") return (ctx?: GraphOperationContext) => forOwner(ctx).lint();
        return Reflect.get(target, prop, receiver);
      },
    }) as GraphStore;
  }

  async function seedOwnerGraph(store: GraphStore, ownerId: string, prefix: string) {
    const ctx = { ownerId };
    const project = await store.capture({
      title: `${prefix} API`,
      type: "project",
      summary: `${prefix} service hub`,
      evidence: [],
      links: [],
    }, ctx);
    const infra = await store.capture({
      title: `${prefix} Postgres`,
      type: "infrastructure",
      summary: `${prefix} database cluster`,
      evidence: [],
      links: [],
    }, ctx);
    const domain = await store.capture({
      title: `${prefix} Security`,
      type: "domain",
      summary: `${prefix} security boundaries`,
      evidence: [],
      links: [],
    }, ctx);
    const pattern = await store.capture({
      title: `${prefix} Zero Downtime Migrations`,
      type: "pattern",
      summary: "Use expand-and-contract migrations with concurrent indexes.",
      evidence: [],
      links: [{ toSlug: project.slug, predicate: "part_of" }],
    }, ctx);
    await store.link({
      fromNodeId: project.id,
      toNodeId: infra.id,
      predicate: "depends_on",
      weight: 1,
    }, ctx);
    await store.link({
      fromNodeId: project.id,
      toNodeId: domain.id,
      predicate: "relates_to",
      weight: 1,
    }, ctx);
    // Record an access on the pattern so it ranks cleanly.
    await store.read({ nodeId: pattern.id }, ctx);
    return { project, infra, domain, pattern };
  }

  it("keeps the live primer, session loop and team rules inside the 4,096 characters some clients keep", () => {
    const primer = `## Live Workspace Primer\n${"x".repeat(PRIMER_MAX_CHARS)}`.slice(0, PRIMER_MAX_CHARS - 1) + "$";
    const kept = composeMcpInstructions(primer).slice(0, 4096);
    assert.ok(kept.includes(primer));
    const section = (name: string) => TROVE_AGENT_DOCTRINE.split("\n\n").find((part) => part.startsWith(name))!;
    assert.ok(kept.includes(section("SESSION LOOP")));
    assert.ok(kept.includes(section("TEAMS")));
  });

  it("exposes orient tool, trove://workspace-guide, dynamic skill://trove-workspace-guide, and dynamic instructions", async () => {
    const store = createTenantTestStore();
    const ownerA = "owner-alpha";
    const ownerB = "owner-beta";
    const seededA = await seedOwnerGraph(store, ownerA, "Alpha");
    await seedOwnerGraph(store, ownerB, "Beta");

    const staticCatalog = await loadMcpSkillCatalog();
    assert.ok(staticCatalog, "static catalog should load from repo skills/");

    const server = await createTroveMcpServerWithPrimer(store, authFor(ownerA), {
      skills: staticCatalog,
    });
    const client = new Client({ name: "workspace-primer-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Dynamic MCP initialize instructions contain doctrine + ownerA's live primer (and NOT ownerB's).
      const instructions = client.getInstructions() ?? "";
      assert.ok(instructions.includes("Trove is a working memory graph"), "instructions should retain core doctrine");
      assert.match(instructions, /## Live Workspace Primer/);
      assert.ok(instructions.includes(seededA.project.slug), "instructions should include ownerA's hub slug");
      assert.ok(instructions.includes(seededA.pattern.slug), "instructions should include ownerA's active pattern");
      assert.ok(!instructions.includes("beta-api"), "instructions must isolate tenants");

      // 2. tools/list exposes orient + remember docs mention inferred.
      const tools = await client.request({ method: "tools/list", params: {} });
      const orientTool = tools.tools.find((t) => t.name === "orient");
      assert.ok(orientTool, "orient tool must be registered");
      const rememberTool = tools.tools.find((t) => t.name === "remember");
      assert.match(rememberTool?.description ?? "", /inferred/, "remember docs should document inferred flag");

      // 3. tools/call orient returns structured data + compact primer markdown.
      const orientRes = await client.request({
        method: "tools/call",
        params: { name: "orient", arguments: {} },
      });
      const orientPayload = JSON.parse((orientRes.content[0] as { text: string }).text) as {
        primer: string;
        hubs: Array<{ slug: string; type: string; degree: number }>;
        topPatterns: Array<{ slug: string }>;
        commonPredicates: string[];
        attentionCount: number;
        isEmpty: boolean;
        starterTemplates?: unknown[];
      };
      assert.equal(orientPayload.isEmpty, false);
      assert.equal(orientPayload.starterTemplates, undefined);
      assert.ok(orientPayload.hubs.some((h) => h.slug === seededA.project.slug));
      assert.ok(!orientPayload.hubs.some((h) => h.slug.includes("beta")));
      assert.ok(orientPayload.topPatterns.some((p) => p.slug === seededA.pattern.slug));
      assert.ok(orientPayload.commonPredicates.includes("part_of"));
      assert.match(orientPayload.primer, /## Live Workspace Primer/);

      // orient with includeStarterPlan: true returns starter templates even on populated graph.
      const orientWithStarter = await client.request({
        method: "tools/call",
        params: { name: "orient", arguments: { includeStarterPlan: true } },
      });
      const starterPayload = JSON.parse((orientWithStarter.content[0] as { text: string }).text) as {
        starterTemplates?: unknown[];
      };
      assert.ok(Array.isArray(starterPayload.starterTemplates) && starterPayload.starterTemplates.length >= 3);

      // 4. trove://workspace-guide resource returns live markdown primer.
      const resources = await client.request({ method: "resources/list", params: {} });
      assert.ok(
        resources.resources.some((r) => r.uri === WORKSPACE_GUIDE_RESOURCE_URI),
        "trove://workspace-guide should be listed in resources/list",
      );
      const guideRes = await client.request({
        method: "resources/read",
        params: { uri: WORKSPACE_GUIDE_RESOURCE_URI },
      });
      const guideText = (guideRes.contents[0] as { text: string }).text;
      assert.match(guideText, /## Live Workspace Primer/);
      assert.ok(guideText.includes(seededA.project.slug));
      assert.ok(!guideText.includes("beta-api"));

      // 5. SEP-2640 Skills extension: skills/list, skills/get, and verified SkillsClient.read()
      // serve both static public skills and private live trove-workspace-guide.
      const skillsClient = new SkillsClient(client);
      const listed = await skillsClient.list();
      const listedNames = listed.skills.map((s) => s.frontmatter.name);
      assert.ok(listedNames.includes("trove-curate"), "static skill trove-curate must stay listed");
      assert.ok(listedNames.includes(WORKSPACE_GUIDE_SKILL_NAME), "dynamic trove-workspace-guide must be listed");

      const { skill: dynamicEntry } = await skillsClient.get(WORKSPACE_GUIDE_SKILL_URI);
      assert.equal(dynamicEntry.frontmatter.name, WORKSPACE_GUIDE_SKILL_NAME);
      assert.equal(dynamicEntry.frontmatter.description, WORKSPACE_GUIDE_SKILL_DESCRIPTION);

      // SkillsClient.read verifies SHA-256 digest, size, and frontmatter!
      const verifiedDynamic = await skillsClient.read(dynamicEntry);
      const dynamicMarkdown = "text" in verifiedDynamic ? verifiedDynamic.text : "";
      assert.ok(dynamicMarkdown.includes(seededA.project.slug));
      assert.ok(!dynamicMarkdown.includes("beta-api"));

      // Static skill read still matches repo file verbatim.
      const curateEntry = listed.skills.find((s) => s.frontmatter.name === "trove-curate");
      assert.ok(curateEntry);
      const verifiedStatic = await skillsClient.read(curateEntry);
      assert.equal(
        "text" in verifiedStatic ? verifiedStatic.text : undefined,
        readFileSync("skills/trove-curate/SKILL.md", "utf8"),
      );

      // Shorthand alias resource URI `skill://workspace-guide` also reads the live guide.
      const aliasRead = await client.request({
        method: "resources/read",
        params: { uri: "skill://workspace-guide" },
      });
      const aliasText = (aliasRead.contents[0] as { text: string }).text;
      assert.equal(aliasText, dynamicMarkdown);

      // 6. Public HTTP /skills.md & listSkills() stay strictly static (no private workspace guide).
      assert.ok(!listSkills().some((s) => s.name === WORKSPACE_GUIDE_SKILL_NAME));
      assert.doesNotMatch(skillsIndexMarkdown("https://mytrove.in"), /trove-workspace-guide/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("shows team write rules on connect and in the live guide while orient mine shows only private rules", async () => {
    const store = createTenantTestStore();
    const policyStore = new InMemoryPolicyStore();
    const privateRule = "Use short titles for private notes.";
    const teamRule = "Link incident reports to the incident hub.";
    const privatePolicy = { enforcement: "nudge" as const, rules: [privateRule] };
    await policyStore.setPolicy("mine", privatePolicy);
    const privatePrimer = renderWorkspacePrimer({ nodes: [], edges: [] }, [], {
      policy: resolveWorkspacePolicy(privatePolicy),
      pendingProposals: [],
    }).primer;
    assert.equal((await safeBuildWorkspacePrimer(store, authFor("mine"), policyStore))?.primer, privatePrimer);
    assert.equal((await safeBuildWorkspacePrimer(store, authFor("mine", ["team"]), policyStore))?.primer, privatePrimer);

    await policyStore.setPolicy("team", { enforcement: "strict", rules: [teamRule] });
    await policyStore.addProposals("team", [{
      id: "team-proposal",
      kind: "add_rule",
      title: "Cite the incident ticket",
      reason: "Incident reports should cite their source.",
      patch: { rules: ["Cite the incident ticket."] },
      evidenceCount: 1,
    }]);
    const server = await createTroveMcpServerWithPrimer(store, authFor("mine", ["team"]), { policyStore });
    const client = new Client({ name: "workspace-primer-team-policy-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const teamBlock = [
        '### Team Policy (writes with `space: "team"` only)',
        "Enforcement: strict.",
        `- ${teamRule}`,
        "1 pending policy proposal awaiting approval.",
      ].join("\n");
      const instructions = client.getInstructions() ?? "";
      assert.ok(instructions.includes(teamBlock), `expected a team-only policy block in connect instructions\n${instructions.split("## Live Workspace Primer").at(-1)}`);
      assert.match(instructions, /Private policy: nudge\./);
      assert.ok(instructions.includes(privateRule));

      const orient = async (scope?: "mine" | "team" | "all") => {
        const result = await client.request({
          method: "tools/call",
          params: { name: "orient", arguments: scope ? { scope } : {} },
        });
        assert.notEqual(result.isError, true);
        return JSON.parse((result.content[0] as { text: string }).text) as {
          primer: string;
          enforcement: string;
          pendingProposalCount: number;
        };
      };
      const mine = await orient("mine");
      assert.ok(mine.primer.includes(privateRule));
      assert.ok(!mine.primer.includes(teamRule));
      assert.equal(mine.enforcement, "nudge");
      assert.equal(mine.pendingProposalCount, 0);
      const team = await orient("team");
      assert.ok(team.primer.includes(teamRule));
      assert.ok(!team.primer.includes(privateRule));
      assert.equal(team.enforcement, "strict");
      assert.equal(team.pendingProposalCount, 1);
      const both = await orient();
      assert.deepEqual(await orient("all"), both);
      assert.equal(both.pendingProposalCount, 0);
      assert.ok(both.primer.includes(teamBlock));
      assert.ok(both.primer.includes(privateRule));
      assert.ok(both.primer.length <= PRIMER_MAX_CHARS);
      assert.doesNotMatch(both.primer, /\d{4}-\d{2}-\d{2}T\d{2}:/);

      const resource = await client.request({ method: "resources/read", params: { uri: WORKSPACE_GUIDE_RESOURCE_URI } });
      assert.equal((resource.contents[0] as { text: string }).text, both.primer);
      const skill = await client.request({ method: "resources/read", params: { uri: WORKSPACE_GUIDE_SKILL_URI } });
      assert.ok((skill.contents[0] as { text: string }).text.includes(both.primer));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("does not present a read-only ancestor as a team, or let its reader change the ancestor's policy", async () => {
    const store = createTenantTestStore();
    const policyStore = new InMemoryPolicyStore();
    const parentPolicy = { enforcement: "strict" as const, rules: ["Parent space rule."] };
    await policyStore.setPolicy("parent", parentPolicy);
    const auth: AuthContext = { ...authFor("leaf", ["parent"]), scopes: ["graph:read", "graph:write"], namespacePath: "/acme/leaf/" };
    const server = await createTroveMcpServerWithPrimer(store, auth, { policyStore });
    const client = new Client({ name: "ancestor-reader", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      assert.ok(!client.getInstructions()?.includes("Team Policy"));
      const changed = await client.request({
        method: "tools/call",
        params: { name: "configure_policy", arguments: { space: "team", policy: { enforcement: "nudge" } } },
      });
      assert.match((changed.content[0] as { text: string }).text, /no_team/);
      assert.equal((await policyStore.getPolicy("parent"))?.enforcement, "strict");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("supports orient on an empty workspace and respects team scopes", async () => {
    const store = createTenantTestStore();

    // First verify a genuinely empty workspace through MCP orient.
    const emptyServer = createTroveMcpServer(store, authFor("empty-owner"));
    const emptyClient = new Client({ name: "workspace-primer-empty-client", version: "0.1.0" });
    const [emptyClientTransport, emptyServerTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([emptyServer.connect(emptyServerTransport), emptyClient.connect(emptyClientTransport)]);
    try {
      const emptyRes = await emptyClient.request({
        method: "tools/call",
        params: { name: "orient", arguments: {} },
      });
      const emptyPayload = JSON.parse((emptyRes.content[0] as { text: string }).text) as {
        isEmpty: boolean;
        hubs: unknown[];
        starterTemplates?: unknown[];
        primer: string;
      };
      assert.equal(emptyPayload.isEmpty, true);
      assert.deepEqual(emptyPayload.hubs, []);
      assert.ok(emptyPayload.starterTemplates && emptyPayload.starterTemplates.length >= 3);
      assert.match(emptyPayload.primer, /Starter Seed Guide/);
    } finally {
      await emptyClient.close();
      await emptyServer.close();
    }

    const userOwner = "user-1";
    const teamOwner = "team-shared";
    await store.capture({
      title: "Personal Dotfiles",
      type: "project",
      summary: "My private machine config",
      evidence: [],
      links: [],
    }, { ownerId: userOwner });
    await store.capture({
      title: "Shared Platform",
      type: "project",
      summary: "Team backend services",
      evidence: [],
      links: [],
    }, { ownerId: teamOwner });

    const server = createTroveMcpServer(store, authFor(userOwner, [teamOwner]));
    const client = new Client({ name: "workspace-primer-team-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const mineRes = await client.request({
        method: "tools/call",
        params: { name: "orient", arguments: { scope: "mine" } },
      });
      const mine = JSON.parse((mineRes.content[0] as { text: string }).text) as {
        hubs: Array<{ slug: string }>;
        starterTemplates?: unknown[];
      };
      assert.deepEqual(mine.hubs.map((h) => h.slug), ["personal-dotfiles"]);
      assert.ok(mine.starterTemplates && mine.starterTemplates.length >= 3, "fewer than 3 hubs should include starterTemplates");

      const teamRes = await client.request({
        method: "tools/call",
        params: { name: "orient", arguments: { scope: "team" } },
      });
      const team = JSON.parse((teamRes.content[0] as { text: string }).text) as {
        hubs: Array<{ slug: string }>;
      };
      assert.deepEqual(team.hubs.map((h) => h.slug), ["shared-platform"]);

      const allRes = await client.request({
        method: "tools/call",
        params: { name: "orient", arguments: { scope: "all" } },
      });
      const all = JSON.parse((allRes.content[0] as { text: string }).text) as {
        hubs: Array<{ slug: string }>;
      };
      assert.deepEqual(all.hubs.map((h) => h.slug).sort(), ["personal-dotfiles", "shared-platform"]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("falls back safely to static doctrine if primer building fails during MCP server creation", async () => {
    const brokenStore = new InMemoryGraphStore();
    brokenStore.exportGraph = () => {
      throw new Error("simulated database outage");
    };

    const server = await createTroveMcpServerWithPrimer(brokenStore as GraphStore, authFor("owner-broken"));
    const client = new Client({ name: "workspace-primer-fallback-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      assert.equal(client.getInstructions(), TROVE_AGENT_DOCTRINE);
      assert.equal(composeMcpInstructions(null), TROVE_AGENT_DOCTRINE);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("builds directly from a GraphStore using a string ownerId", async () => {
    const store = createTenantTestStore();
    await store.capture({
      title: "Payments Service",
      type: "infrastructure",
      summary: "Handles billing webhooks and ledger writes.",
      evidence: [],
      links: [],
    }, { ownerId: "string-owner" });

    const primer = await buildWorkspacePrimer(store, "string-owner");
    assert.equal(primer.isEmpty, false);
    assert.equal(primer.hubs[0]?.slug, "payments-service");
    assert.match(primer.primer, /`payments-service`/);
  });
});
