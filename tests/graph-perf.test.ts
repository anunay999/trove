import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { InMemoryGraphStore } from "../src/store.js";
import type { GraphNode } from "../src/contracts.js";
import type { GraphSkeletonEdge, GraphSkeletonNode, GraphTotals } from "../src/graphCore.js";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("could not allocate ephemeral port")));
        return;
      }
      server.close(() => resolve(address.port));
    });
    server.on("error", reject);
  });
}

describe("graphSkeleton, searchGraphStubs, expandGraph (unit)", () => {
  it("computes exact totals, global degree, reconcile/superseded vitality, and respects limit/focus", () => {
    const store = new InMemoryGraphStore({ embeddings: null });
    const hub = store.capture({ title: "Core Hub", type: "project", content: "hub body", summary: "hub summary", evidence: [], links: [] });
    const oldClaim = store.capture({ title: "Old Protocol", type: "claim", summary: "old summary", content: "old", evidence: [], links: [] });
    const newClaim = store.capture({ title: "New Protocol", type: "claim", summary: "new summary", content: "new", evidence: [], links: [] });
    const dupNode = store.capture({ title: "Duplicate Memo", type: "entity", summary: "dup summary", content: "dup", evidence: [], links: [] });
    const otherNode = store.capture({ title: "Counterpart Memo", type: "entity", summary: "other summary", content: "other", evidence: [], links: [] });

    store.link({ fromNodeId: newClaim.id, toNodeId: oldClaim.id, predicate: "supersedes", weight: 1 });
    store.link({ fromNodeId: hub.id, toNodeId: newClaim.id, predicate: "relates_to", weight: 1 });
    store.link({ fromNodeId: hub.id, toNodeId: dupNode.id, predicate: "relates_to", weight: 1 });
    store.link({ fromNodeId: hub.id, toNodeId: otherNode.id, predicate: "relates_to", weight: 1 });
    store.recordReconcileFlags({
      nodeId: dupNode.id,
      flags: [{ code: "possible_duplicate", otherNodeId: otherNode.id, detail: "similar" }],
    });

    // Verify graphSkeleton, searchGraphStubs, and expandGraph NEVER call lint() or views()
    store.lint = () => {
      throw new Error("lint() must never be called by fast graph skeleton/search/expand paths");
    };
    store.views = () => {
      throw new Error("views() must never be called by fast graph skeleton/search/expand paths");
    };

    const skel = store.graphSkeleton(undefined, { limit: 50 });
    assert.equal(skel.truncated, false);
    assert.equal(skel.totals.nodes, 6); // 1 seed ("Trove") + 5 captured
    assert.equal(skel.totals.edges, 4);
    assert.equal(skel.totals.orphans, 1); // seed "Trove" has degree 0
    assert.ok(skel.totals.review >= 2, `expected at least 2 review nodes (superseded + duplicate), got ${skel.totals.review}`);

    const byId = new Map(skel.nodes.map((node) => [node.id, node]));
    assert.equal(byId.get(hub.id)?.degree, 3);
    assert.equal(byId.get(oldClaim.id)?.vitality, "superseded");
    assert.equal(byId.get(dupNode.id)?.vitality, "contested");

    // Verify lightweight wire shape (no summary, content, revisionId; no edge validity bloat)
    for (const node of skel.nodes) {
      assert.equal("summary" in node, false);
      assert.equal("content" in node, false);
      assert.equal("revisionId" in node, false);
    }
    for (const edge of skel.edges) {
      assert.equal("recordedAt" in edge, false);
      assert.equal("expiredAt" in edge, false);
      assert.equal("validFrom" in edge, false);
    }

    // 2-char search works; 1-char returns empty
    assert.deepEqual(store.searchGraphStubs(undefined, { q: "c", limit: 10 }), []);
    const hits = store.searchGraphStubs(undefined, { q: "co", limit: 10 });
    assert.ok(hits.some((node) => node.id === hub.id), "2-char prefix 'co' should match 'Core Hub'");
    assert.equal(hits.find((node) => node.id === hub.id)?.degree, 3);

    // Expand by slug
    const expanded = store.expandGraph(undefined, { focus: oldClaim.slug, depth: 2, limit: 20 });
    const expIds = new Set(expanded.nodes.map((node) => node.id));
    assert.ok(expIds.has(oldClaim.id));
    assert.ok(expIds.has(newClaim.id));
    assert.ok(expIds.has(hub.id));
    assert.ok(expanded.edges.some((e) => e.fromNodeId === newClaim.id && e.toNodeId === oldClaim.id));
  });
});

describe("fast graph skeleton, search & expand HTTP endpoints (400-node graph)", () => {
  let server: ChildProcess;
  let baseUrl = "";

  const expectedByType: Record<string, number> = { project: 1 }; // seed "Trove" is type "project"
  const trueDegree = new Map<string, number>();
  const clusterHubs: Array<{ id: string; slug: string }> = [];
  let totalSeededEdges = 0;
  let supersededNodeIds: string[] = [];
  let deepLeafNode!: { id: string; slug: string; title: string };
  let deepMidNode!: { id: string; slug: string; title: string };
  let deepHubNode!: { id: string; slug: string; title: string };
  let hiddenSearchOrphan!: { id: string; slug: string; title: string };
  let batchSeedA!: { id: string; slug: string };
  let batchSeedANeighbor!: { id: string; slug: string };
  let batchSeedB!: { id: string; slug: string };
  let batchSeedBNeighbor!: { id: string; slug: string };

  async function apiGet<T>(path: string): Promise<{ status: number; json: T }> {
    const res = await fetch(`${baseUrl}${path}`);
    return { status: res.status, json: (await res.json()) as T };
  }

  async function apiPost<T>(path: string, body: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as T };
  }

  async function captureNode(input: {
    title: string;
    type: GraphNode["type"];
    slug?: string;
    summary?: string;
    content?: string;
  }): Promise<GraphNode> {
    const res = await apiPost<{ node: GraphNode }>("/v1/capture", {
      title: input.title,
      type: input.type,
      ...(input.slug ? { slug: input.slug } : {}),
      summary: input.summary ?? `Summary for ${input.title}`,
      content: input.content ?? `Long body content for ${input.title} that should never ship in skeleton.`,
      evidence: [],
      links: [],
    });
    assert.ok(res.status === 200 || res.status === 201, `capture failed for ${input.title} (${res.status})`);
    expectedByType[input.type] = (expectedByType[input.type] ?? 0) + 1;
    trueDegree.set(res.json.node.id, 0);
    return res.json.node;
  }

  async function linkNodes(fromNodeId: string, toNodeId: string, predicate = "relates_to", weight = 1): Promise<void> {
    const res = await apiPost<{ edge: { id: string } }>("/v1/link", {
      fromNodeId,
      toNodeId,
      predicate,
      weight,
    });
    assert.ok(res.status === 200 || res.status === 201, `link failed ${fromNodeId} -> ${toNodeId} (${res.status})`);
    totalSeededEdges += 1;
    trueDegree.set(fromNodeId, (trueDegree.get(fromNodeId) ?? 0) + 1);
    trueDegree.set(toNodeId, (trueDegree.get(toNodeId) ?? 0) + 1);
  }

  before(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: {
        ...process.env,
        PORT: String(port),
        TROVE_STORE: "memory",
        DATABASE_URL: "",
        TROVE_SERVICE_TOKENS: "",
        TROVE_AUTORUN_JOBS: "0",
        TROVE_EMBEDDING_PROVIDER: "fake",
        CLERK_SECRET_KEY: "",
        CLERK_PUBLISHABLE_KEY: "",
        OPENAI_API_KEY: "",
        ANTHROPIC_API_KEY: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 30_000);
      let stderr = "";
      server.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      server.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("Trove listening")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited ${code}: ${stderr}`));
      });
    });

    // Seed 399 nodes (+ 1 built-in "Trove" seed = 400 total live nodes):
    // - 5 major clusters × 56 nodes = 280 connected nodes (hubs, sub-hubs, leaves)
    // - 1 small deep chain cluster (20 nodes: small degrees so excluded from top-120 skeleton)
    // - 10 superseded pairs (20 connected nodes, 10 `supersedes` edges)
    // - 79 orphan nodes (+ 1 built-in "Trove" seed = 80 orphans)
    const types: GraphNode["type"][] = ["entity", "claim", "decision", "pattern", "task", "domain"];

    // 1. Five dense hubs clusters (5 × 56 = 280 nodes)
    for (let c = 0; c < 5; c += 1) {
      const hub = await captureNode({
        title: `Cluster ${c} Core Hub`,
        type: "project",
      });
      clusterHubs.push({ id: hub.id, slug: hub.slug });
      const subHubs: GraphNode[] = [];
      for (let s = 0; s < 5; s += 1) {
        const sub = await captureNode({
          title: `Cluster ${c} Subhub ${s}`,
          type: types[(c + s) % types.length]!,
          slug: `cluster-${c}-sub-${s}`,
        });
        subHubs.push(sub);
        await linkNodes(hub.id, sub.id, "part_of", 2);
      }
      // 50 leaves attached to sub-hubs (and first 10 also linked to main hub so main hub has degree 15)
      for (let i = 0; i < 50; i += 1) {
        const leaf = await captureNode({
          title: `Cluster ${c} Leaf ${i}`,
          type: types[(c + i) % types.length]!,
          slug: `cluster-${c}-leaf-${i}`,
        });
        const parentSub = subHubs[i % subHubs.length]!;
        await linkNodes(parentSub.id, leaf.id, "relates_to", 1);
        if (i < 10) {
          await linkNodes(hub.id, leaf.id, "supports", 1.5);
        }
      }
    }

    // 2. Small deep-chain cluster (20 nodes, max degree 2 so NOT in top-120 hubs)
    const chain: GraphNode[] = [];
    for (let i = 0; i < 20; i += 1) {
      const title =
        i === 0
          ? "Zephyr Deep Anchor"
          : i === 1
            ? "Zephyr Deep Mid"
            : i === 2
              ? "Zephyr Deep Leaf"
              : `Zephyr Chain Node ${i}`;
      const slug =
        i === 0
          ? "zephyr-deep-anchor"
          : i === 1
            ? "zephyr-deep-mid"
            : i === 2
              ? "zephyr-deep-leaf"
              : `zephyr-chain-${i}`;
      const node = await captureNode({ title, type: "claim", slug });
      chain.push(node);
      if (i > 0) {
        await linkNodes(chain[i - 1]!.id, node.id, "follows", 1);
      }
    }
    deepHubNode = { id: chain[0]!.id, slug: chain[0]!.slug, title: chain[0]!.title };
    deepMidNode = { id: chain[1]!.id, slug: chain[1]!.slug, title: chain[1]!.title };
    deepLeafNode = { id: chain[2]!.id, slug: chain[2]!.slug, title: chain[2]!.title };
    batchSeedA = { id: chain[8]!.id, slug: chain[8]!.slug };
    batchSeedANeighbor = { id: chain[9]!.id, slug: chain[9]!.slug };
    batchSeedB = { id: chain[15]!.id, slug: chain[15]!.slug };
    batchSeedBNeighbor = { id: chain[16]!.id, slug: chain[16]!.slug };

    // 3. 10 superseded pairs (20 nodes, 10 `supersedes` edges)
    for (let i = 0; i < 10; i += 1) {
      const oldNode = await captureNode({
        title: `Legacy Policy v${i}`,
        type: "decision",
        slug: `legacy-policy-v${i}`,
      });
      const newNode = await captureNode({
        title: `Current Policy v${i}`,
        type: "decision",
        slug: `current-policy-v${i}`,
      });
      await linkNodes(newNode.id, oldNode.id, "supersedes", 1);
      supersededNodeIds.push(oldNode.id);
    }

    // 4. 79 orphan nodes (+ 1 built-in "Trove" seed = 80 orphans total)
    // Put our searchable hidden orphan FIRST so newer orphans push it out of the 12-orphan recent sample.
    const hidden = await captureNode({
      title: "Xylophone Quasar Almanac",
      type: "entity",
      slug: "xylophone-quasar-almanac",
    });
    hiddenSearchOrphan = { id: hidden.id, slug: hidden.slug, title: hidden.title };
    for (let i = 1; i < 79; i += 1) {
      await captureNode({
        title: `Standalone Note ${i}`,
        type: types[i % types.length]!,
        slug: `standalone-note-${i}`,
      });
    }
  });

  after(() => {
    server?.kill("SIGTERM");
  });

  let initialSkeletonIds = new Set<string>();

  it("GET /v1/graph?limit=120 returns capped lightweight skeleton with exact totals and global degrees", async () => {
    type SkeletonResponse = {
      nodes: GraphSkeletonNode[];
      edges: GraphSkeletonEdge[];
      truncated: boolean;
      totals: GraphTotals;
    };

    const { status, json } = await apiGet<SkeletonResponse>("/v1/graph?limit=120");
    assert.equal(status, 200);
    assert.equal(json.truncated, true);
    assert.ok(json.nodes.length <= 120 && json.nodes.length >= 100, `expected <=120 nodes, got ${json.nodes.length}`);

    // Exact global totals across the full 400-node corpus
    assert.equal(json.totals.nodes, 400);
    assert.equal(json.totals.edges, totalSeededEdges);
    assert.equal(json.totals.orphans, 80);
    assert.equal(json.totals.review, 10);

    // Invalid limit returns 400
    const badLimit = await apiGet<{ error: string }>("/v1/graph?limit=0");
    assert.equal(badLimit.status, 400);
    assert.equal(badLimit.json.error, "invalid_input");

    const byTypeSum = Object.values(json.totals.byType).reduce((acc, n) => acc + n, 0);
    assert.equal(byTypeSum, 400);
    assert.deepEqual(json.totals.byType, expectedByType);

    initialSkeletonIds = new Set(json.nodes.map((node) => node.id));

    // Verify top hubs are selected and report exact global active degree (not truncated degree)
    for (const expectedHub of clusterHubs) {
      const hub = json.nodes.find((node) => node.id === expectedHub.id);
      assert.ok(hub, `expected ${expectedHub.slug} in top-120 skeleton`);
      assert.equal(hub.degree, 15, `expected exact global degree 15 for ${expectedHub.slug}, got ${hub.degree}`);
    }

    // Verify every returned node has exact global degree and strips summary/content/revisionId
    for (const node of json.nodes) {
      if (trueDegree.has(node.id)) {
        assert.equal(node.degree, trueDegree.get(node.id), `degree mismatch for ${node.slug}`);
      }
      assert.equal("summary" in node, false, `skeleton node ${node.slug} must omit summary`);
      assert.equal("content" in node, false, `skeleton node ${node.slug} must omit content`);
      assert.equal("revisionId" in node, false, `skeleton node ${node.slug} must omit revisionId`);
      assert.ok(
        ["thriving", "steady", "fading", "contested", "superseded"].includes(node.vitality),
        `unexpected vitality ${String(node.vitality)}`,
      );
    }

    // Verify edges only connect returned nodes and strip validity/invalidation bloat
    for (const edge of json.edges) {
      assert.ok(initialSkeletonIds.has(edge.fromNodeId), "dangling edge fromNodeId");
      assert.ok(initialSkeletonIds.has(edge.toNodeId), "dangling edge toNodeId");
      assert.equal("recordedAt" in edge, false);
      assert.equal("validFrom" in edge, false);
      assert.equal("validUntil" in edge, false);
      assert.equal("expiredAt" in edge, false);
      assert.equal("invalidatedBy" in edge, false);
      assert.equal("invalidationReason" in edge, false);
    }

    // Confirm our deep chain leaf and hidden orphan are NOT in the initial 120 skeleton
    assert.equal(initialSkeletonIds.has(deepLeafNode.id), false, "deep leaf should not be in default top-120 skeleton");
    assert.equal(initialSkeletonIds.has(hiddenSearchOrphan.id), false, "older hidden orphan should not be in initial 120 skeleton");
  });

  it("GET /v1/graph?limit=120&focus=<deep-slug> always includes focused node and its neighborhood", async () => {
    type SkeletonResponse = {
      nodes: GraphSkeletonNode[];
      edges: GraphSkeletonEdge[];
      truncated: boolean;
      totals: GraphTotals;
    };

    const { status, json } = await apiGet<SkeletonResponse>(
      `/v1/graph?limit=120&focus=${encodeURIComponent(deepLeafNode.slug)}`,
    );
    assert.equal(status, 200);
    assert.equal(json.truncated, true);
    assert.ok(json.nodes.length <= 120);
    assert.equal(json.totals.nodes, 400);

    const ids = new Set(json.nodes.map((node) => node.id));
    assert.ok(ids.has(deepLeafNode.id), "focused node must be included");
    assert.ok(ids.has(deepMidNode.id), "1-hop neighbor of focus must be included");
    assert.ok(ids.has(deepHubNode.id), "2-hop neighbor of focus must be included");
    assert.ok(
      json.edges.some(
        (e) =>
          (e.fromNodeId === deepMidNode.id && e.toNodeId === deepLeafNode.id) ||
          (e.fromNodeId === deepLeafNode.id && e.toNodeId === deepMidNode.id),
      ),
      "connecting edge to focus must be included",
    );
  });

  it("GET /v1/graph/search finds unloaded nodes from 2+ chars with exact degree and vitality", async () => {
    type SearchResponse = { nodes: GraphSkeletonNode[] };

    // 1-char returns empty cleanly
    const short = await apiGet<SearchResponse>("/v1/graph/search?q=x&limit=12");
    assert.equal(short.status, 200);
    assert.deepEqual(short.json.nodes, []);

    // 2-char search finds unloaded node
    const twoChar = await apiGet<SearchResponse>("/v1/graph/search?q=xy&limit=12");
    assert.equal(twoChar.status, 200);
    const match = twoChar.json.nodes.find((node) => node.id === hiddenSearchOrphan.id);
    assert.ok(match, "2-char query 'xy' should find 'Xylophone Quasar Almanac'");
    assert.equal(match.degree, 0);
    assert.equal("summary" in match, false);
    assert.equal("content" in match, false);

    // Substring search finds unloaded superseded node with accurate vitality
    const supersededSearch = await apiGet<SearchResponse>("/v1/graph/search?q=legacy%20policy&limit=12");
    assert.equal(supersededSearch.status, 200);
    assert.equal(supersededSearch.json.nodes.length, 10);
    for (const node of supersededSearch.json.nodes) {
      assert.ok(supersededNodeIds.includes(node.id));
      assert.equal(node.vitality, "superseded");
      assert.equal(node.degree, 1);
    }
  });

  it("POST /v1/graph/expand supports single focus (depth 2) and batch ids[] (depth 1)", async () => {
    type ExpandResponse = { nodes: GraphSkeletonNode[]; edges: GraphSkeletonEdge[] };

    // Single focus by slug (default depth 2)
    const focusRes = await apiPost<ExpandResponse>("/v1/graph/expand", {
      focus: deepLeafNode.slug,
      limit: 60,
    });
    assert.equal(focusRes.status, 200);
    const focusIds = new Set(focusRes.json.nodes.map((node) => node.id));
    assert.ok(focusIds.has(deepLeafNode.id), "focus seed present");
    assert.ok(focusIds.has(deepMidNode.id), "1-hop neighbor present");
    assert.ok(focusIds.has(deepHubNode.id), "2-hop neighbor present");
    assert.ok(focusRes.json.edges.length >= 2, "connecting edges returned");
    for (const node of focusRes.json.nodes) {
      assert.equal(node.degree, trueDegree.get(node.id), `exact global degree for ${node.slug}`);
      assert.equal("summary" in node, false);
      assert.equal("content" in node, false);
    }

    // Batch ids[] (default depth 1) across separate parts of the graph
    const batchRes = await apiPost<ExpandResponse>("/v1/graph/expand", {
      ids: [batchSeedA.id, batchSeedB.id],
      depth: 1,
      limit: 60,
    });
    assert.equal(batchRes.status, 200);
    const batchIds = new Set(batchRes.json.nodes.map((node) => node.id));
    assert.ok(batchIds.has(batchSeedA.id), "batch seed A present");
    assert.ok(batchIds.has(batchSeedANeighbor.id), "batch seed A 1-hop neighbor present");
    assert.ok(batchIds.has(batchSeedB.id), "batch seed B present");
    assert.ok(batchIds.has(batchSeedBNeighbor.id), "batch seed B 1-hop neighbor present");
    assert.ok(
      batchRes.json.edges.some(
        (e) =>
          (e.fromNodeId === batchSeedA.id && e.toNodeId === batchSeedANeighbor.id) ||
          (e.fromNodeId === batchSeedANeighbor.id && e.toNodeId === batchSeedA.id),
      ),
      "connecting edge for seed A returned",
    );
    assert.ok(
      batchRes.json.edges.some(
        (e) =>
          (e.fromNodeId === batchSeedB.id && e.toNodeId === batchSeedBNeighbor.id) ||
          (e.fromNodeId === batchSeedBNeighbor.id && e.toNodeId === batchSeedB.id),
      ),
      "connecting edge for seed B returned",
    );
  });

  it("GET /v1/graph without limit stays backwards-compatible and returns all 400 nodes", async () => {
    const { status, json } = await apiGet<{ nodes: Array<GraphNode & { vitality: string }>; edges: unknown[] }>(
      "/v1/graph",
    );
    assert.equal(status, 200);
    assert.equal(json.nodes.length, 400);
    assert.equal(json.edges.length, totalSeededEdges);
    assert.ok("summary" in json.nodes[0]!, "legacy export preserves summary field");
  });
});
