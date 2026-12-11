import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  MB,
  PLANS,
  PlanLimitError,
  assertRoomForMediaIngest,
  assertRoomForStorage,
  resolvePlanLimits,
} from "../src/billing.js";
import { formatStorageUri } from "../src/blobStore.js";
import { createTroveMcpServer } from "../src/mcpTools.js";
import {
  assertNoSecretsInTeamMedia,
  extractMediaText,
  resolveUploadOwnerId,
} from "../src/multimodal.js";
import { TeamSpaceError } from "../src/spaces.js";
import { closeStore, isolateDatabase, suiteStore } from "./helpers.js";

await isolateDatabase("multimodal");

const NOW = new Date("2026-12-11T12:00:00Z");

describe("multimodal quotas", () => {
  it("enforces maxFileBytes, total storageBytesLimit, and monthlyMediaIngestLimit", () => {
    // Free: 5 MB single file, 50 MB total storage, 15 monthly media ingests.
    assert.doesNotThrow(() => assertRoomForStorage("free", 0, 5 * MB));
    assert.throws(() => assertRoomForStorage("free", 0, 5 * MB + 1), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "storage_bytes");
      assert.equal(error.limit, 5 * MB);
      assert.match(error.message, /single-file upload limit/);
      return true;
    });

    // Total storage cap: 48 MB used + 3 MB incoming > 50 MB limit.
    assert.doesNotThrow(() => assertRoomForStorage("free", 47 * MB, 3 * MB));
    assert.throws(() => assertRoomForStorage("free", 48 * MB, 3 * MB), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "storage_bytes");
      assert.equal(error.limit, 50 * MB);
      assert.match(error.message, /media storage/);
      return true;
    });

    // Pro allows 15 MB single file and 500 MB total.
    assert.doesNotThrow(() => assertRoomForStorage("pro", 485 * MB, 15 * MB));
    assert.throws(() => assertRoomForStorage("pro", 0, 15 * MB + 1), PlanLimitError);

    // Monthly media ingests: Free 15, Pro 200.
    assert.doesNotThrow(() => assertRoomForMediaIngest("free", 14, NOW));
    assert.throws(() => assertRoomForMediaIngest("free", 15, NOW), (error: unknown) => {
      assert.ok(error instanceof PlanLimitError);
      assert.equal(error.metric, "media_ingests");
      assert.equal(error.limit, 15);
      assert.equal(error.resetsAt, "2027-01-01T00:00:00.000Z");
      return true;
    });
    assert.doesNotThrow(() => assertRoomForMediaIngest("pro", 199, NOW));
    assert.throws(() => assertRoomForMediaIngest("pro", 200, NOW), PlanLimitError);

    // Per-account overrides can raise or remove (null) any media cap.
    const boosted = resolvePlanLimits(PLANS.free, {
      storageBytesLimit: null,
      maxFileBytes: 25 * MB,
      monthlyMediaIngestLimit: null,
    });
    assert.doesNotThrow(() => assertRoomForStorage(boosted, 1000 * MB, 20 * MB));
    assert.doesNotThrow(() => assertRoomForMediaIngest(boosted, 9999, NOW));
  });
});

describe("multimodal extraction & team secret-scan guard", () => {
  it("prefers caller contentText, then vision (failing open to caption/metadata)", async () => {
    const fromCaller = await extractMediaText({
      title: "Architecture",
      mimeType: "image/png",
      byteSize: 1024,
      objectKey: "u1/up1/arch.png",
      contentText: "Caller-supplied OCR text for search.",
    }, { provider: null });
    assert.deepEqual(fromCaller, { text: "Caller-supplied OCR text for search.", extraction: "caller" });

    const fakeProvider = { apiKey: "k", baseUrl: "https://api.example.com/v1", openRouter: false };
    const fromVision = await extractMediaText({
      title: "Incident screenshot",
      mimeType: "image/png",
      byteSize: 2048,
      objectKey: "u1/up2/incident.png",
      caption: "Production alert at 09:15 UTC",
      signedGetUrl: "https://r2.example.com/signed",
    }, {
      provider: fakeProvider,
      visionComplete: async () => "ERROR 503 upstream pool exhausted on replica-2",
    });
    assert.equal(fromVision.extraction, "vision");
    assert.match(fromVision.text, /Production alert at 09:15 UTC/);
    assert.match(fromVision.text, /replica-2/);

    // Vision failure fails open to caption.
    const fallbackCaption = await extractMediaText({
      title: "Incident screenshot",
      mimeType: "image/png",
      byteSize: 2048,
      objectKey: "u1/up3/incident.png",
      caption: "Staging deploy log",
      signedGetUrl: "https://r2.example.com/signed",
    }, {
      provider: fakeProvider,
      visionComplete: async () => { throw new Error("vision not supported"); },
    });
    assert.equal(fallbackCaption.extraction, "caption");
    assert.match(fallbackCaption.text, /Staging deploy log/);

    // No caller text, no vision, no caption -> structured metadata summary.
    const fallbackMeta = await extractMediaText({
      title: "Q4 Invoice",
      mimeType: "application/pdf",
      byteSize: 64_000,
      objectKey: "u1/up4/q4-invoice.pdf",
    }, { provider: null });
    assert.equal(fallbackMeta.extraction, "metadata");
    assert.match(fallbackMeta.text, /q4-invoice\.pdf/);
    assert.match(fallbackMeta.text, /application\/pdf/);
  });

  it("blocks secrets leaked in team media with TeamSpaceError secret_in_media", () => {
    const fakeKey = "sk-proj-1234567890abcdefghijklmnop";
    assert.throws(
      () => assertNoSecretsInTeamMedia("team", "Terminal screenshot", `OPENAI_API_KEY=${fakeKey}`),
      (error: unknown) => error instanceof TeamSpaceError && error.code === "secret_in_media",
    );

    const fakeAws = "AKIAIOSFODNN7EXAMPLE";
    assert.throws(
      () => assertNoSecretsInTeamMedia("team", ".env dump", `AWS_ACCESS_KEY_ID=${fakeAws}`),
      (error: unknown) => error instanceof TeamSpaceError && error.code === "secret_in_media",
    );

    // Clean team media passes.
    assert.doesNotThrow(() => assertNoSecretsInTeamMedia("team", "System diagram", "API gateway talks to Postgres primary."));
    // Non-team space skips the team-specific guard (agentOps.ingest handles general secret policy).
    assert.doesNotThrow(() => assertNoSecretsInTeamMedia("mine", "Local", "Clean personal note"));

    // Upload owner scoping enforces space_required / no_team before bytes are uploaded.
    assert.equal(resolveUploadOwnerId({ ownerId: "user-1", sharedOwnerIds: ["team-1"] }, "team"), "team-1");
    assert.equal(resolveUploadOwnerId({ ownerId: "user-1", sharedOwnerIds: ["team-1"] }, "mine"), "user-1");
    assert.throws(
      () => resolveUploadOwnerId({ ownerId: "user-1", sharedOwnerIds: ["team-1"] }, undefined),
      (error: unknown) => error instanceof TeamSpaceError && error.code === "space_required",
    );
    assert.throws(
      () => resolveUploadOwnerId({ ownerId: "user-1" }, "team"),
      (error: unknown) => error instanceof TeamSpaceError && error.code === "no_team",
    );
  });
});

describe("multimodal store persistence & MCP lazy delivery", () => {
  const { store, context, stamp } = suiteStore("multimodal");

  after(async () => {
    await closeStore(store);
  });

  it("persists storageUri, mimeType, and byteSize on binary sources and exposes lazy MCP asset links", async () => {
    const storageUri = formatStorageUri("trove-raw", `owner-1/up-${stamp}/diagram.png`);
    const ingested = await store.ingest({
      kind: "image",
      title: `Deployment topology ${stamp}`,
      contentText: `Deployment topology ${stamp}: CloudFront routes traffic to us-east-1 workers and R2 bucket.`,
      metadata: { mediaExtraction: "caller" },
      storageUri,
      mimeType: "image/png",
      byteSize: 18_432,
    }, context);

    assert.equal(ingested.source.kind, "image");
    assert.equal(ingested.source.storageUri, storageUri);
    assert.equal(ingested.source.mimeType, "image/png");
    assert.equal(ingested.source.byteSize, 18_432);
    assert.ok(ingested.textUnits.length > 0, "binary source must still produce searchable text units");

    const loaded = await store.readSource({ sourceId: ingested.source.id }, context);
    assert.ok(loaded);
    assert.equal(loaded.storageUri, storageUri);
    assert.equal(loaded.mimeType, "image/png");
    assert.equal(loaded.byteSize, 18_432);

    const listed = await store.sources({ limit: 50 }, context);
    const match = listed.find((row) => row.id === ingested.source.id);
    assert.ok(match);
    assert.equal(match.storageUri, storageUri);

    // Attach a note citing the binary source so MCP read & recall surface lightweight mediaAssets.
    const note = await store.capture({
      title: `Topology note ${stamp}`,
      type: "infrastructure",
      summary: `Deployment topology ${stamp} routes via CloudFront to R2.`,
      evidence: [{ sourceId: ingested.source.id, textUnitId: ingested.textUnits[0]!.id, selector: {} }],
      links: [],
    }, context);

    // Also create a plain text note so we verify text-only calls spend zero extra tokens (no mediaAssets key).
    const plainNote = await store.capture({
      title: `Plain text note ${stamp}`,
      type: "claim",
      summary: "No binary assets attached here.",
      evidence: [],
      links: [],
    }, context);

    const server = createTroveMcpServer(store);
    const client = new Client({ name: "multimodal-test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      // Reading the node backed by an image includes a lightweight mediaAssets pointer.
      const readNode = await client.request({
        method: "tools/call",
        params: { name: "read", arguments: { id: note.id } },
      });
      const parsedRead = JSON.parse((readNode.content[0] as { text: string }).text) as {
        kind: string;
        mediaAssets?: Array<{ uri: string; title: string; mimeType: string; byteSize: number | null }>;
      };
      assert.equal(parsedRead.kind, "node");
      assert.deepEqual(parsedRead.mediaAssets, [{
        uri: `trove://source/${ingested.source.id}/asset`,
        title: `Deployment topology ${stamp}`,
        mimeType: "image/png",
        byteSize: 18_432,
      }]);

      // Reading a plain text node omits mediaAssets completely.
      const readPlain = await client.request({
        method: "tools/call",
        params: { name: "read", arguments: { id: plainNote.id } },
      });
      const parsedPlain = JSON.parse((readPlain.content[0] as { text: string }).text) as Record<string, unknown>;
      assert.equal("mediaAssets" in parsedPlain, false, "text-only read must omit mediaAssets");

      // Recalling the binary-backed node attaches lightweight mediaAssets.
      const recalled = await client.request({
        method: "tools/call",
        params: { name: "recall", arguments: { query: `Deployment topology ${stamp}`, tokenBudget: 4000 } },
      });
      const parsedRecall = JSON.parse((recalled.content[0] as { text: string }).text) as {
        mediaAssets?: Array<{ uri: string; mimeType: string }>;
      };
      assert.ok(
        parsedRecall.mediaAssets?.some((asset) => asset.uri === `trove://source/${ingested.source.id}/asset`),
        "recall citing a binary source should attach its trove://source/{id}/asset link",
      );

      // Reading the MCP resource template returns metadata + downloadUrl (null when R2 env unset).
      const assetResource = await client.request({
        method: "resources/read",
        params: { uri: `trove://source/${ingested.source.id}/asset` },
      });
      assert.equal(assetResource.contents.length, 1);
      const parsedAsset = JSON.parse((assetResource.contents[0] as { text: string }).text) as {
        sourceId: string;
        mimeType: string;
        byteSize: number | null;
        downloadUrl: string | null;
      };
      assert.equal(parsedAsset.sourceId, ingested.source.id);
      assert.equal(parsedAsset.mimeType, "image/png");
      assert.equal(parsedAsset.byteSize, 18_432);
      assert.ok(parsedAsset.downloadUrl === null || parsedAsset.downloadUrl.startsWith("https://"));
    } finally {
      await client.close();
      await server.close();
    }
  });
});
