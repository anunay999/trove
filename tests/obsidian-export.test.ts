import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryGraphStore } from "../src/store.js";
import { sha256 } from "../src/graphCore.js";
import { buildObsidianVaultExport, writeObsidianVaultExport } from "../src/obsidianExport.js";
import { closeStore, isolateDatabase, suiteStore } from "./helpers.js";

await isolateDatabase("obsidian_export");

describe("obsidian vault export", () => {
  const store = new InMemoryGraphStore();
  let vaultExport: ReturnType<typeof buildObsidianVaultExport>;
  let outputDir: string;
  let result: Awaited<ReturnType<typeof writeObsidianVaultExport>>;

  before(async () => {
    vaultExport = buildObsidianVaultExport(
      store.exportMarkdown(),
      store.timeline(),
      store.exportGraph(),
      "2026-07-04T00:00:00.000Z",
    );
    outputDir = await mkdtemp(join(tmpdir(), "trove-obsidian-"));
    result = await writeObsidianVaultExport(outputDir, vaultExport);
  });

  after(async () => {
    if (outputDir) await rm(outputDir, { recursive: true, force: true });
  });

  it("writes every file in the vault export", () => {
    assert.equal(result.written, Object.keys(vaultExport.files).length);
  });

  it("produces the index, log, and canvas files", () => {
    assert.ok(vaultExport.files["Trove Index.md"]?.includes("# Trove Index"));
    assert.ok(vaultExport.files["Trove Log.md"]?.includes("# Trove Log"));
    assert.ok(vaultExport.files["Trove.canvas"]?.includes("\"nodes\""));
    assert.ok(vaultExport.files["Trove.canvas"]?.includes("\"edges\""));
    assert.ok(
      Object.keys(vaultExport.files).some((path) => path.startsWith("nodes/") && path.endsWith(".md")),
    );
  });

  it("writes a manifest that matches the in-memory export", async () => {
    const manifestRaw = await readFile(join(outputDir, ".trove", "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw) as typeof vaultExport.manifest;
    assert.equal(manifest.contentSha256, vaultExport.manifest.contentSha256);
    assert.equal(manifest.fileCount, vaultExport.manifest.fileCount);
  });

  it("hashes and sizes each written file to match the manifest", async () => {
    const manifestRaw = await readFile(join(outputDir, ".trove", "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw) as typeof vaultExport.manifest;
    for (const file of manifest.files) {
      const content = await readFile(join(outputDir, file.path), "utf8");
      assert.equal(sha256(content), file.sha256);
      assert.equal(Buffer.byteLength(content, "utf8"), file.bytes);
    }
  });
});

// exportMarkdown used to call project() once per node. The Postgres driver now
// assembles the whole vault from three bulk reads instead; assert the bulk
// export matches per-node project() output on whichever driver is bound.
describe("exportMarkdown matches per-node projection", () => {
  const { store, context, stamp } = suiteStore("export-markdown-parity");

  after(async () => {
    await closeStore(store);
  });

  it("renders every node identically to project()", async () => {
    const hub = await store.capture({
      title: `Export parity hub ${stamp}`,
      type: "project",
      summary: "Hub node linking out to several neighbours.",
      content: "The hub should list every neighbour under Related.",
      evidence: [],
      links: [],
    }, context);

    const spokes = [];
    for (const index of [1, 2, 3]) {
      spokes.push(await store.capture({
        title: `Export parity spoke ${index} ${stamp}`,
        type: "claim",
        summary: `Spoke ${index} hangs off the hub.`,
        content: `Spoke ${index} content.`,
        evidence: [],
        links: [],
      }, context));
    }
    for (const spoke of spokes) {
      const edge = await store.link({
        fromNodeId: hub.id,
        toNodeId: spoke.id,
        predicate: "supports",
        weight: 1,
      }, context);
      assert.ok(edge, "expected the parity edge to be created");
    }
    // An isolated node exercises the no-neighbour path (empty Related list).
    const orphan = await store.capture({
      title: `Export parity orphan ${stamp}`,
      type: "entity",
      summary: "No edges at all.",
      content: "This node has no neighbours.",
      evidence: [],
      links: [],
    }, context);

    const files = await store.exportMarkdown(context);
    assert.ok(Object.keys(files).length > 0, "expected the export to produce files");

    for (const node of [hub, ...spokes, orphan]) {
      const projected = await store.project({ nodeId: node.id, format: "markdown", depth: 1 }, context);
      assert.ok(projected && projected.format === "markdown", `expected a markdown projection for ${node.slug}`);
      assert.equal(
        files[`${node.slug}.md`],
        projected.content,
        `bulk export diverged from project() for ${node.slug}`,
      );
    }
  });
});
