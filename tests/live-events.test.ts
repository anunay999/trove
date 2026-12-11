import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  activeLiveListenerCount,
  createLiveEventStreamResponse,
  publishLiveEvent,
  subscribeLiveEvents,
  type LiveEvent,
} from "../src/liveEvents.js";
import { createTroveMcpServer } from "../src/mcpTools.js";
import { closeStore, isolateDatabase, suiteStore } from "./helpers.js";

await isolateDatabase("live_events");

describe("live event bus and SSE stream", () => {
  const { store } = suiteStore("live-events");

  after(async () => {
    await closeStore(store);
  });

  it("scopes published events strictly by owner and cleans up listeners on unsubscribe", () => {
    const ownerA = "owner-a-test";
    const ownerB = "owner-b-test";
    const seenA: LiveEvent[] = [];
    const seenB: LiveEvent[] = [];

    const unsubA = subscribeLiveEvents(ownerA, (event) => seenA.push(event));
    const unsubB = subscribeLiveEvents(ownerB, (event) => seenB.push(event));

    try {
      assert.equal(activeLiveListenerCount(ownerA), 1);
      assert.equal(activeLiveListenerCount(ownerB), 1);

      publishLiveEvent(ownerA, {
        type: "remember",
        actorId: "cursor",
        nodeIds: ["n1", "n1"],
        title: "Pricing rule",
      });

      assert.equal(seenA.length, 1);
      assert.equal(seenB.length, 0);
      assert.equal(seenA[0]?.type, "remember");
      assert.equal(seenA[0]?.actorId, "cursor");
      assert.deepEqual(seenA[0]?.nodeIds, ["n1"]);
      assert.equal(seenA[0]?.title, "Pricing rule");
    } finally {
      unsubA();
      unsubA(); // idempotent
      unsubB();
    }

    assert.equal(activeLiveListenerCount(ownerA), 0);
    assert.equal(activeLiveListenerCount(ownerB), 0);
  });

  it("streams SSE frames, emits keepalive pings, and cleans up on abort", async () => {
    const owner = "owner-sse-test";
    const controller = new AbortController();
    const response = createLiveEventStreamResponse([owner], controller.signal, { keepaliveMs: 60 });

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    assert.equal(activeLiveListenerCount(owner), 1);

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    // Hold a ref'd deadline timer while reading an in-memory ReadableStream
    // whose keepalive interval is intentionally unref'd for clean server exit.
    const guard = setTimeout(() => controller.abort(), 2000);

    try {
      // First chunk is `: connected\n\n`
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.match(decoder.decode(first.value), /^: connected/);

      publishLiveEvent(owner, {
        type: "recall",
        actorId: "claude-code",
        nodeIds: ["node-1", "node-2"],
        count: 2,
        title: "refund policy",
      });

      // Read until we see both our data frame and a `: ping` keepalive frame.
      let seenData: LiveEvent | null = null;
      let seenPing = false;
      let buffer = "";
      const deadline = Date.now() + 2000;
      while ((!seenData || !seenPing) && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let split = buffer.indexOf("\n\n");
        while (split >= 0) {
          const frame = buffer.slice(0, split).trim();
          buffer = buffer.slice(split + 2);
          if (frame === ": ping") seenPing = true;
          else if (frame.startsWith("data:")) {
            seenData = JSON.parse(frame.slice(5).trim()) as LiveEvent;
          }
          split = buffer.indexOf("\n\n");
        }
      }

      assert.ok(seenData, "expected live event SSE data frame");
      assert.equal(seenData.type, "recall");
      assert.equal(seenData.actorId, "claude-code");
      assert.deepEqual(seenData.nodeIds, ["node-1", "node-2"]);
      assert.equal(seenData.count, 2);
      assert.equal(seenPing, true, "expected keepalive : ping frame");
    } finally {
      clearTimeout(guard);
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }

    assert.equal(activeLiveListenerCount(owner), 0);
  });

  it("emits live events from MCP tool calls (remember and recall)", async () => {
    const events: LiveEvent[] = [];
    const unsubscribe = subscribeLiveEvents(null, (event) => events.push(event));

    const server = createTroveMcpServer(store);
    const client = new Client({ name: "live-mcp-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.request({
        method: "tools/call",
        params: {
          name: "remember",
          arguments: {
            title: "Live pulse test note",
            type: "claim",
            summary: "Emits a live pulse event on remember.",
          },
        },
      });
      await client.request({
        method: "tools/call",
        params: {
          name: "recall",
          arguments: {
            query: "Live pulse test note",
          },
        },
      });
    } finally {
      unsubscribe();
      await client.close();
      await server.close();
    }

    assert.ok(events.some((e) => e.type === "remember" && e.title === "Live pulse test note"));
    assert.ok(events.some((e) => e.type === "recall"));
  });
});
