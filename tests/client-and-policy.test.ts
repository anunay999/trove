import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TroveHttpClient } from "../src/httpClient.js";
import {
  DEFAULT_SEMANTIC_MAX_DISTANCE,
  GIANT_CONTENT_CHARS,
  compileGrepPattern,
  grepExcerpt,
  maxSemanticDistanceFor,
  reciprocalRankFusion,
  reportSearchArm,
} from "../src/retrievalPolicy.js";
import { makeNode } from "./helpers.js";

describe("retrievalPolicy", () => {
  it("resolves semantic max distance with 0.55 default and finite overrides", () => {
    assert.equal(DEFAULT_SEMANTIC_MAX_DISTANCE, 0.55);
    assert.equal(GIANT_CONTENT_CHARS, 12_000);

    const base = { query: "test", mode: "hybrid" as const, includeTextUnits: false, limit: 10 };
    assert.equal(maxSemanticDistanceFor(base), 0.55);
    assert.equal(maxSemanticDistanceFor({ ...base, maxSemanticDistance: 0 }), 0);
    assert.equal(maxSemanticDistanceFor({ ...base, maxSemanticDistance: 0.35 }), 0.35);
    assert.equal(maxSemanticDistanceFor({ ...base, maxSemanticDistance: 1.8 }), 1.8);
    assert.equal(maxSemanticDistanceFor({ ...base, maxSemanticDistance: Number.NaN }), 0.55);
    assert.equal(maxSemanticDistanceFor({ ...base, maxSemanticDistance: Number.POSITIVE_INFINITY }), 0.55);
  });

  it("reportSearchArm invokes observers and swallows instrumentation errors", () => {
    const node = makeNode({ title: "Observed node" });
    const seen: Array<{ arm: string; count: number }> = [];

    assert.doesNotThrow(() => reportSearchArm(undefined, "lexical", [node]));
    assert.doesNotThrow(() => reportSearchArm({}, "semantic", [node]));
    reportSearchArm({ onArm: (arm, nodes) => seen.push({ arm, count: nodes.length }) }, "lexical", [node]);
    assert.deepEqual(seen, [{ arm: "lexical", count: 1 }]);

    assert.doesNotThrow(() =>
      reportSearchArm(
        {
          onArm: () => {
            throw new Error("observer boom");
          },
        },
        "semantic",
        [node],
      ),
    );
  });

  it("compileGrepPattern degrades invalid regex to literal match and grepExcerpt clips with ellipses", () => {
    const ci = compileGrepPattern("port\\s+\\d+", false);
    assert.equal(ci.test("PORT 8787"), true);

    const cs = compileGrepPattern("PORT\\s+\\d+", true);
    assert.equal(cs.test("port 8787"), false);
    assert.equal(cs.test("PORT 8787"), true);

    const broken = compileGrepPattern("[unclosed(group", false);
    assert.equal(broken.test("prefix [UNCLOSED(GROUP suffix"), true);
    assert.equal(broken.test("unrelated"), false);

    assert.equal(grepExcerpt("nothing here", /missing/i), null);
    assert.equal(grepExcerpt("short match text", /match/i, 20), "short match text");
    const clipped = grepExcerpt("0123456789TARGET0123456789", /TARGET/, 4);
    assert.equal(clipped, "…6789TARGET0123…");
  });

  it("reciprocalRankFusion boosts overlapping items, preserves minimum distance, and breaks ties deterministically", () => {
    const list1 = [
      { id: "a", distance: 0.4 },
      { id: "b", distance: 0.3 },
      { id: "c" },
    ];
    const list2 = [
      { id: "b", distance: 0.15 },
      { id: "d", distance: 0.2 },
    ];

    const fused = reciprocalRankFusion(list1, list2);
    // "b" appears in both lists so it ranks first and keeps its minimum distance (0.15).
    assert.equal(fused[0]?.id, "b");
    assert.equal(fused[0]?.distance, 0.15);
    // "a" (rank 1 in list1) and "d" (rank 2 in list2) precede "c" (rank 3 in list1).
    assert.deepEqual(fused.map((item) => item.id), ["b", "a", "d", "c"]);

    // Equal fused score & equal bestRank tie-break lexicographically by id.
    const tied = reciprocalRankFusion([{ id: "node-z" }], [{ id: "node-a" }]);
    assert.deepEqual(tied.map((item) => item.id), ["node-a", "node-z"]);
  });
});

describe("TroveHttpClient", () => {
  type RecordedRequest = {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
  };

  async function withStubbedFetch<T>(
    responder: (req: RecordedRequest) => Response,
    run: (recorded: RecordedRequest[]) => Promise<T>,
  ): Promise<T> {
    const recorded: RecordedRequest[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const req: RecordedRequest = {
        url: String(url),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : undefined,
      };
      recorded.push(req);
      return responder(req);
    }) as unknown as typeof globalThis.fetch;
    try {
      return await run(recorded);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  it("normalizes baseUrl, sets interface & auth headers, and builds paths/queries/bodies across endpoints", async () => {
    await withStubbedFetch(
      () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      async (recorded) => {
        const authed = new TroveHttpClient({
          baseUrl: "https://trove.example.com///",
          token: "tok-secret",
          interfaceId: "custom-agent",
        });

        await authed.ready();
        await authed.search({ query: "billing", mode: "hybrid", includeTextUnits: true, limit: 5 });
        await authed.capture({ title: "Note", type: "claim", summary: "Summary", evidence: [], links: [] });
        await authed.lint();
        await authed.events();
        await authed.events({ afterCursor: "c1", limit: 25 });
        await authed.jobs({ status: "pending", kind: "dream", limit: 10 });
        await authed.views({ query: "ops", limit: 5 });
        await authed.createView({ title: "Ops", query: "ops", depth: 1, layout: {} });
        await authed.readView({ slug: "ops" });
        await authed.deleteView({ slug: "ops" });
        await authed.enqueueJob({ kind: "lint_graph", payload: {}, priority: 1 });
        await authed.runJob({ jobId: "job-1" });
        await authed.memoryIndex();
        await authed.exportObsidian();

        assert.equal(recorded.length, 15);
        assert.equal(recorded[0]?.url, "https://trove.example.com/ready");
        assert.equal(recorded[0]?.method, "GET");
        assert.equal(recorded[0]?.headers.authorization, "Bearer tok-secret");
        assert.equal(recorded[0]?.headers["x-trove-interface"], "custom-agent");
        assert.equal(recorded[0]?.headers["content-type"], "application/json");
        assert.equal(recorded[0]?.body, undefined);

        assert.equal(recorded[1]?.url, "https://trove.example.com/v1/search");
        assert.equal(recorded[1]?.method, "POST");
        assert.deepEqual(JSON.parse(recorded[1]!.body!), { query: "billing", mode: "hybrid", includeTextUnits: true, limit: 5 });

        assert.equal(recorded[2]?.url, "https://trove.example.com/v1/capture");
        assert.equal(recorded[3]?.url, "https://trove.example.com/v1/lint");
        assert.equal(recorded[4]?.url, "https://trove.example.com/v1/events");
        assert.equal(recorded[5]?.url, "https://trove.example.com/v1/events?afterCursor=c1&limit=25");
        assert.equal(recorded[6]?.url, "https://trove.example.com/v1/jobs?status=pending&kind=dream&limit=10");
        assert.equal(recorded[7]?.url, "https://trove.example.com/v1/views?query=ops&limit=5");
        assert.equal(recorded[8]?.url, "https://trove.example.com/v1/views");
        assert.equal(recorded[9]?.url, "https://trove.example.com/v1/views/read");
        assert.equal(recorded[10]?.url, "https://trove.example.com/v1/views/delete");
        assert.equal(recorded[11]?.url, "https://trove.example.com/v1/jobs");
        assert.equal(recorded[12]?.url, "https://trove.example.com/v1/jobs/run");
        assert.equal(recorded[13]?.url, "https://trove.example.com/v1/index");
        assert.equal(recorded[14]?.url, "https://trove.example.com/v1/export/obsidian");
      },
    );
  });

  it("omits authorization header when token is unset, defaults interfaceId to cli, and throws descriptive HTTP errors", async () => {
    await withStubbedFetch(
      (req) =>
        req.url.endsWith("/ready")
          ? new Response(JSON.stringify({ ok: true, service: "trove", store: "memory" }), { status: 200 })
          : new Response("invalid token", { status: 401 }),
      async (recorded) => {
        const unauthed = new TroveHttpClient({ baseUrl: "http://127.0.0.1:8787" });
        const ready = await unauthed.ready();
        assert.equal(ready.ok, true);
        assert.equal(recorded[0]?.headers.authorization, undefined);
        assert.equal(recorded[0]?.headers["x-trove-interface"], "cli");

        await assert.rejects(
          () => unauthed.lint(),
          /GET \/v1\/lint failed with 401: invalid token/,
        );
      },
    );
  });
});
