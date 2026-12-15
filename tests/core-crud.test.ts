import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { suiteStore, closeStore, isolateDatabase } from "./helpers.js";

await isolateDatabase("core_crud");

const { store, context, stamp } = suiteStore("core-crud");

after(async () => {
  await closeStore(store);
});

describe("sources", () => {
  let sourceId: string;

  it("ingests a domain-dated markdown document", async () => {
    const ingested = await store.ingest({
      kind: "markdown_page",
      title: `Sources smoke ${stamp}`,
      contentText: "---\ncreated: 2026-05-13\n---\n\n# Sources smoke\n\nDomain-dated document body.",
      metadata: { relPath: `worklog-${stamp}.md`, frontmatter: { created: "2026-05-13" } },
    }, context);
    sourceId = ingested.source.id;
  });

  it("lists the source with its ingest metadata preserved", async () => {
    const listed = await store.sources({ limit: 1000 });
    const mine = listed.find((row) => row.id === sourceId);
    assert.ok(mine, "sources() must list the ingested source");
    assert.ok(mine.createdAt, "sources() rows must carry createdAt");
    const frontmatter = (mine.metadata as { frontmatter?: { created?: string } }).frontmatter;
    assert.equal(frontmatter?.created, "2026-05-13", "sources() rows must preserve ingest frontmatter");
  });

  it("reads back the full document text", async () => {
    const document = await store.readSource({ sourceId });
    assert.ok(document, "readSource() must return the ingested source");
    assert.ok(document.contentText.includes("Domain-dated document body."), "readSource() must return the full text");
  });
});

describe("update", () => {
  let nodeId: string;
  let baseRevisionId: string;
  let currentRevisionId: string;

  it("captures a node with a base revision", async () => {
    const captured = await store.capture({
      title: `Update smoke ${stamp}`,
      type: "claim",
      summary: "graph.update should create a new revision.",
      content: "Original content before update.",
      evidence: [],
      links: [],
    }, context);
    assert.ok(captured.revisionId, "capture did not return a revision id");
    nodeId = captured.id;
    baseRevisionId = captured.revisionId;
  });

  it("update creates a new revision and persists content", async () => {
    const updated = await store.update({
      nodeId,
      baseRevisionId,
      summary: "Updated summary after supersession.",
      content: "Updated content after update.",
    }, context);
    assert.ok(updated && !("conflict" in updated), "expected a successful update");
    assert.notEqual(updated.revisionId, baseRevisionId, "update did not create a new revision");
    currentRevisionId = updated.revisionId;

    const readBack = await store.read({ nodeId });
    assert.equal(readBack?.content, "Updated content after update.", "updated content did not persist");
  });

  it("renames via slug, normalizing it, and read-by-slug follows", async () => {
    const renamed = await store.update({
      nodeId,
      baseRevisionId: currentRevisionId,
      slug: `Update Smoke Renamed ${stamp}`,
    }, context);
    assert.ok(renamed && !("conflict" in renamed), "expected a successful slug update");
    assert.match(renamed.slug, /^update-smoke-renamed-\d+$/, "expected a normalized slug");

    const bySlug = await store.read({ slug: renamed.slug });
    assert.equal(bySlug?.id, nodeId, "read by new slug did not resolve to the renamed node");
  });

  it("returns a conflict for a stale base revision", async () => {
    const stale = await store.update({
      nodeId,
      baseRevisionId,
      content: "Should not apply.",
    }, context);
    assert.ok(stale && "conflict" in stale, "expected a conflict on a stale base revision");
  });
});

describe("views", () => {
  it("saves a durable view over a node neighborhood", async () => {
    const root = await store.capture({
      title: `View smoke root ${stamp}`,
      type: "project",
      summary: "Saved views should persist durable mind-map projections.",
      content: "This node is the root for a saved Trove view smoke test.",
      evidence: [],
      links: [],
    }, context);
    const leaf = await store.capture({
      title: `View smoke leaf ${stamp}`,
      type: "claim",
      summary: "Saved views should include linked nodes and edges.",
      content: "This node should appear in the root neighborhood view.",
      evidence: [],
      links: [],
    }, context);
    const edge = await store.link({
      fromNodeId: root.id,
      toNodeId: leaf.id,
      predicate: "supports",
      weight: 1,
    }, context);
    assert.ok(edge, "expected smoke edge to be created");

    const view = await store.createView({
      title: `View Smoke ${stamp}`,
      rootNodeId: root.id,
      depth: 1,
      summary: "A durable saved mind-map view created by the smoke test.",
      layout: {},
    }, context);
    assert.ok(view.nodes.some((node) => node.id === root.id), "saved view must include the root node");
    assert.ok(view.nodes.some((node) => node.id === leaf.id), "saved view must include the leaf node");
    assert.ok(view.edges.some((candidate) => candidate.id === edge.id), "saved view must include the edge");

    const read = await store.readView({ slug: view.slug });
    assert.equal(read?.id, view.id, "saved view could not be read back by slug");

    const listed = await store.views({ query: "View Smoke", limit: 10 });
    assert.ok(listed.some((candidate) => candidate.id === view.id), "saved view was not listed");

    const graph = await store.exportGraph();
    assert.ok(graph.views?.some((candidate) => candidate.id === view.id), "saved view was not included in graph export");
  });
});

describe("retrieval", () => {
  let nodeId: string;
  let ingestedUnitIds: Set<string>;

  it("captures a node and ingests a source", async () => {
    const node = await store.capture({
      title: `Retrieval smoke ${stamp}`,
      type: "claim",
      summary: "Lexical graph search should rank semantic nodes.",
      content: "The retrieval smoke node checks ranked full text search over node revisions.",
      evidence: [],
      links: [],
    }, context);
    nodeId = node.id;

    const ingested = await store.ingest({
      kind: "agent_note",
      title: `Retrieval source ${stamp}`,
      contentText: [
        "# Retrieval source",
        "",
        "Trove stores long-form evidence with transactional provenance and indexed source spans.",
        "Agents need to find this text without scanning markdown files directly.",
      ].join("\n"),
      metadata: { smoke: true },
    }, context);
    ingestedUnitIds = new Set(ingested.textUnits.map((unit) => unit.id));
  });

  it("finds the node through lexical search over node revisions", async () => {
    const nodeSearch = await store.search({
      query: "ranked full text search",
      includeTextUnits: false,
      mode: "lexical",
      limit: 10,
    });
    assert.ok(nodeSearch.nodes.some((candidate) => candidate.id === nodeId), "lexical search did not find the smoke node");
  });

  it("finds the ingested text unit through lexical search over sources", async () => {
    const sourceSearch = await store.search({
      query: "indexed source spans",
      includeTextUnits: true,
      mode: "lexical",
      limit: 10,
    });
    assert.ok(
      sourceSearch.textUnits.some((unit) => ingestedUnitIds.has(unit.id)),
      "lexical search did not find the smoke text unit",
    );
  });
});
