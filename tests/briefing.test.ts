import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { ingest, remember } from "../src/agentOps.js";
import { buildMorningBriefing, buildTopicBrief } from "../src/briefing.js";
import type { GraphEdge, GraphNode } from "../src/contracts.js";
import { createTroveMcpServer } from "../src/mcpTools.js";
import { buildMemoryIndex, renderMemoryIndex } from "../src/memoryIndex.js";
import { closeStore, isolateDatabase, suiteStore } from "./helpers.js";

await isolateDatabase("briefing");

describe("morning briefing and living topic briefs", () => {
  const { store, context, stamp } = suiteStore("briefing");

  after(async () => {
    await closeStore(store);
  });

  it("builds a clean empty briefing when the graph has no live memories", async () => {
    const existing = await store.exportGraph(context, { includeContent: false });
    if (existing.nodes.length > 0) {
      await store.tombstoneNodes(existing.nodes.map((node) => node.id), context);
    }
    const empty = await buildMorningBriefing(store, context);
    assert.match(empty.headline, /empty/i);
    assert.equal(empty.topics.length, 0);
    assert.equal(empty.attention.length, 0);
    assert.equal(empty.vitality.thriving, 0);
  });

  it("summarizes activity, vitality, attention items, and compiles cached cited topic briefs", async () => {
    const tag = `brief${stamp}`;
    const ingested = await ingest(
      store,
      {
        kind: "markdown_page",
        title: `Billing Architecture ${tag}`,
        uri: `docs/billing-${tag}.md`,
        contentText:
          `Annual plans include a 30-day refund window approved on the pricing call.\n` +
          `Legacy monthly plans previously had a 7-day refund window.`,
        metadata: {},
      },
      context,
    );
    const unit = ingested.textUnits[0]!;

    const hub = await remember(
      store,
      {
        title: `Billing Hub ${tag}`,
        type: "project",
        summary: `Core billing rules and refund policy for ${tag}.`,
      },
      context,
    );

    const activeClaim = await remember(
      store,
      {
        title: `Annual refund window ${tag}`,
        type: "decision",
        summary: "Annual plans include a 30-day refund window.",
        evidence: [{ sourceId: ingested.source.id, textUnitId: unit.id }],
        links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
      },
      context,
    );

    const oldClaim = await remember(
      store,
      {
        title: `Old refund window ${tag}`,
        type: "claim",
        summary: "Monthly plans had a 7-day refund window.",
        links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
      },
      context,
    );

    const openQuestion = await remember(
      store,
      {
        title: `Enterprise prorated refunds ${tag}`,
        type: "question",
        summary: "How should annual enterprise downgrades be prorated?",
        links: [{ toSlug: hub.node.slug, predicate: "relates_to" }],
      },
      context,
    );

    // Record supersession and a contradiction flag so both surface cleanly.
    await store.link(
      { fromNodeId: activeClaim.node.id, toNodeId: oldClaim.node.id, predicate: "supersedes", weight: 1 },
      context,
    );
    await store.recordReconcileFlags(
      {
        nodeId: openQuestion.node.id,
        flags: [
          {
            code: "contradiction_candidate",
            otherNodeId: activeClaim.node.id,
            detail: "Draft proration rule conflicts with 30-day full refund.",
          },
        ],
      },
      context,
    );

    // Trigger an access bump so recalls > 0 in briefing activity.
    await store.read({ nodeId: activeClaim.node.id }, context);
    await store.flushActivation();

    const briefing = await buildMorningBriefing(store, context);
    assert.ok(briefing.headline.length > 10);
    assert.ok(briefing.activity.newMemories >= 4);
    assert.ok(briefing.activity.newSources >= 1);
    assert.ok(briefing.activity.supersessions >= 1);
    assert.ok(briefing.activity.recalls >= 1);
    assert.ok(briefing.vitality.superseded >= 1);
    assert.ok(briefing.vitality.contested >= 1);
    assert.ok(briefing.attention.some((item) => item.nodeId === openQuestion.node.id && item.kind === "contradiction"));
    assert.ok(briefing.topics.some((topic) => topic.slug === hub.node.slug));

    // Topic brief compilation + cache hit + invalidation on 1-hop change.
    const first = await buildTopicBrief(store, hub.node.slug, context);
    assert.ok(first, "expected compiled topic brief");
    assert.equal(first.cached, false);
    assert.match(first.markdown, new RegExp(`# Billing Hub ${tag}`));
    assert.match(first.markdown, /## Active beliefs/);
    assert.match(first.markdown, /## Superseded history/);
    assert.match(first.markdown, /## Open questions & conflicts/);
    assert.match(first.markdown, /## Sources/);
    assert.match(first.markdown, new RegExp(`Billing Architecture ${tag}`));
    assert.ok(first.citations.length >= 1);
    assert.ok(first.supersededBeliefs.some((item) => item.nodeId === oldClaim.node.id));
    assert.ok(first.openQuestions.some((item) => item.nodeId === openQuestion.node.id));

    // Crisp structured digest for the Overview UI.
    assert.ok(first.digest.tldr.length > 0 && first.digest.tldr.length <= 200);
    assert.ok(first.digest.current.length >= 1 && first.digest.current.length <= 5);
    const activeDigestItem = first.digest.current.find((item) => item.nodeId === activeClaim.node.id);
    assert.ok(activeDigestItem, "expected active claim in digest.current");
    assert.equal(activeDigestItem.cited, true);
    assert.ok(activeDigestItem.takeaway.length > 0 && activeDigestItem.takeaway.length <= 120);
    assert.ok(first.digest.changed.length >= 1 && first.digest.changed.length <= 3);
    assert.equal(first.digest.changed[0]?.title, `Old refund window ${tag}`);
    assert.equal(first.digest.changed[0]?.replacedBy, `Annual refund window ${tag}`);
    assert.ok(first.digest.issues.length >= 1 && first.digest.issues.length <= 3);
    assert.ok(
      first.digest.issues.every((issue) => !issue.label.includes("reconcile_") && !issue.label.includes("_")),
      `expected plain-English issue labels, got ${JSON.stringify(first.digest.issues)}`,
    );
    assert.ok(first.digest.sources.length >= 1 && first.digest.sources.length <= 4);
    assert.equal(first.digest.sources[0]?.title, `Billing Architecture ${tag}`);

    const second = await buildTopicBrief(store, hub.node.id, context);
    assert.ok(second);
    assert.equal(second.cached, true);
    assert.equal(second.sourceFingerprint, first.sourceFingerprint);
    assert.equal(second.compiledAt, first.compiledAt);
    assert.deepEqual(second.digest, first.digest);

    // Adding a new 1-hop memory changes the neighborhood fingerprint -> recompiles.
    await remember(
      store,
      {
        title: `Invoice grace period ${tag}`,
        type: "claim",
        summary: "Failed renewals retry for 7 days before pausing.",
        links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
      },
      context,
    );

    const third = await buildTopicBrief(store, hub.node.slug, context);
    assert.ok(third);
    assert.equal(third.cached, false);
    assert.notEqual(third.sourceFingerprint, first.sourceFingerprint);
    assert.match(third.markdown, new RegExp(`Invoice grace period ${tag}`));

    // Unknown slug returns null.
    assert.equal(await buildTopicBrief(store, `nonexistent-hub-${tag}`, context), null);

    // Memory index whispers the unresolved contradiction concisely.
    const index = await buildMemoryIndex(store, context);
    assert.match(index.text, /## Attention/);
    assert.match(index.text, new RegExp(openQuestion.node.slug));

    // MCP resources expose both trove://briefing/latest and trove://brief/{slug}.
    const server = createTroveMcpServer(store);
    const client = new Client({ name: "briefing-test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const briefingRes = await client.request({
        method: "resources/read",
        params: { uri: "trove://briefing/latest" },
      });
      assert.equal(briefingRes.contents.length, 1);
      const parsedBriefing = JSON.parse((briefingRes.contents[0] as { text: string }).text) as { headline: string };
      assert.ok(parsedBriefing.headline.length > 0);

      const briefRes = await client.request({
        method: "resources/read",
        params: { uri: `trove://brief/${hub.node.slug}` },
      });
      assert.equal(briefRes.contents.length, 1);
      assert.match((briefRes.contents[0] as { text: string }).text, new RegExp(`# Billing Hub ${tag}`));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("omits ## Attention in memory index when the graph has no urgent whispers", () => {
    const now = new Date("2026-11-12T00:00:00.000Z");
    const hub: GraphNode = {
      id: "00000000-0000-4000-8000-000000000101",
      type: "project",
      slug: "clean-hub",
      title: "Clean Hub",
      summary: "All good.",
      content: null,
      revisionId: "00000000-0000-4000-8000-000000000101",
      updatedAt: "2026-11-11T00:00:00.000Z",
      accessCount: 3,
      lastAccessedAt: "2026-11-11T12:00:00.000Z",
    };
    const leaf: GraphNode = {
      id: "00000000-0000-4000-8000-000000000102",
      type: "claim",
      slug: "clean-leaf",
      title: "Clean Leaf",
      summary: "Healthy fact.",
      content: null,
      revisionId: "00000000-0000-4000-8000-000000000102",
      updatedAt: "2026-11-11T00:00:00.000Z",
      accessCount: 1,
      lastAccessedAt: "2026-11-11T12:00:00.000Z",
    };
    const link: GraphEdge = {
      id: "10000000-0000-4000-8000-000000000101",
      fromNodeId: leaf.id,
      toNodeId: hub.id,
      predicate: "part_of",
      weight: 1,
      recordedAt: "2026-11-11T00:00:00.000Z",
      validFrom: "2026-11-11T00:00:00.000Z",
      validUntil: null,
      expiredAt: null,
      invalidatedBy: null,
      invalidationReason: null,
    };
    const index = renderMemoryIndex({ nodes: [hub, leaf], edges: [link] }, { now, lintFindings: [] });
    assert.doesNotMatch(index.text, /## Attention/);
  });

  it("strips markdown frontmatter and noise from topic digests and enforces concise caps", async () => {
    const tag = `noisy${stamp}`;
    const hub = await remember(
      store,
      {
        title: `Deploy Pipeline ${tag}`,
        type: "project",
        summary:
          "---\ntitle: Deploy\n---\n# Deploy Pipeline\n**Zero-downtime** rollouts use [blue-green](https://example.com/bg) switches. " +
          "```bash\nnpm run deploy\n```\nSecond sentence confirms automated rollback on failed health checks. Third sentence should be trimmed.",
      },
      context,
    );

    for (let i = 1; i <= 7; i += 1) {
      await remember(
        store,
        {
          title: `Deploy rule ${i} ${tag}`,
          type: "claim",
          summary: `## Heading ${i}\n- **Rule ${i}** ensures \`canary\` traffic shifts safely across regions with automatic verification and zero dropped requests.`,
          links: [{ toSlug: hub.node.slug, predicate: "part_of" }],
        },
        context,
      );
    }

    const brief = await buildTopicBrief(store, hub.node.slug, context);
    assert.ok(brief, "expected compiled topic brief");
    assert.ok(brief.digest.tldr.length <= 200);
    assert.doesNotMatch(brief.digest.tldr, /---|```|\*\*|#|\(https?:\/\//);
    assert.match(brief.digest.tldr, /Zero-downtime rollouts use blue-green switches/i);
    assert.equal(brief.digest.current.length, 5, "digest.current must cap at 5 crisp items");
    for (const item of brief.digest.current) {
      assert.ok(item.takeaway.length <= 120, `takeaway too long: ${item.takeaway}`);
      assert.doesNotMatch(item.takeaway, /\*\*|`|##/);
    }
  });
});
