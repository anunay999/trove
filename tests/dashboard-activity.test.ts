import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AuthContext } from "../src/auth.js";
import type { GraphEvent } from "../src/graphCore.js";
import { createApp } from "../src/server.js";
import { InMemoryGraphStore } from "../src/store.js";

type Activity = GraphEvent & { title: string | null };
type Stats = {
  recentEvents: Activity[];
  lint: { summary: { findings: number }; findings: unknown[]; byCode: Array<{ key: string; count: number }> };
};

function fixture() {
  const store = new InMemoryGraphStore({ embeddings: null });
  // Inject already-authorized owners. No keys, network services or database.
  const app = createApp({
    store,
    authorizeRequest: async (headers): Promise<AuthContext> => {
      const account = headers.get("x-test-account") ?? "alice";
      const space = headers.get("x-trove-space");
      return {
        actorId: account,
        ownerId: space ?? account,
        sharedOwnerIds: account === "alice" && !space ? ["team"] : [],
        mode: "clerk",
        scopes: ["graph:read"],
        interfaceId: "dashboard",
        requestId: "test-request",
      };
    },
  });
  function capture(ownerId: string, title: string) {
    return store.capture({
      type: "claim", title, summary: "Synthetic note", evidence: [], links: [],
    }, { ownerId });
  }
  async function stats(account = "alice", scope = "mine", space?: string): Promise<Stats> {
    const response = await app.request(`/v1/stats?scope=${scope}`, {
      headers: { "x-test-account": account, ...(space ? { "x-trove-space": space } : {}) },
    });
    assert.equal(response.status, 200);
    return await response.json() as Stats;
  }
  return { app, store, stats, capture };
}

describe("dashboard activity", () => {
  it("resolves current note, link and source titles separately for each graph and account", async () => {
    const { store, stats, capture } = fixture();
    const owners = ["alice", "bob", "team", "example/one", "example/two"];
    for (const ownerId of owners) {
      const from = capture(ownerId, `${ownerId} first note`);
      const to = capture(ownerId, `${ownerId} second note`);
      store.link({ fromNodeId: from.id, toNodeId: to.id, predicate: "relates_to", weight: 1 }, { ownerId });
      store.ingest({ kind: "agent_note", title: `${ownerId} source`, contentText: "Fixture", metadata: {} }, { ownerId });
    }

    for (const owner of [...owners, "alice"]) {
      const result = await stats(owner === "bob" ? "bob" : "alice", owner === "team" ? "team" : "mine",
        owner.includes("/") ? owner : undefined);
      assert.deepEqual(result.recentEvents.map((event) => event.title).sort(), [
        `${owner} first note`, `${owner} second note`, `${owner} first note → ${owner} second note`, `${owner} source`,
      ].sort());
    }
  });

  it("matches each event to the detail returned for that ID, even when the same title occurs twice", async () => {
    const { app, capture, stats } = fixture();
    const first = capture("alice", "Release checklist");
    const second = capture("alice", "Onboarding notes");
    capture("bob", "Onboarding notes");
    const { recentEvents } = await stats();
    assert.equal(recentEvents.length, 2);
    for (const expected of [second, first]) {
      const row = recentEvents.find((event) => event.entityId === expected.id);
      assert.ok(row);
      const res = await app.request("/v1/read", {
        method: "POST", body: JSON.stringify({ nodeId: row.entityId }),
      });
      assert.equal(res.status, 200);
      const { node } = await res.json() as { node: { id: string; title: string } };
      assert.deepEqual([node.id, node.title, row.title], [expected.id, expected.title, expected.title]);
    }
  });

  it("drops deleted source and view titles without losing event history", async () => {
    const { store, stats, capture } = fixture();
    const owner = { ownerId: "alice" };
    const root = capture("alice", "Root");
    const { source } = store.ingest({
      kind: "agent_note", title: "Temporary source", contentText: "Sample document", metadata: {},
    }, owner);
    const view = store.createView({ title: "Temporary view", rootNodeId: root.id, depth: 1, layout: {} }, owner);
    const before = await stats();
    for (const target of [source, view]) {
      assert.equal(before.recentEvents.find((row) => row.entityId === target.id)?.title, target.title);
    }
    assert.equal(store.deleteSources([source.id], owner).deleted, 1);
    assert.equal(store.deleteView({ viewId: view.id }, owner).deleted, true);
    const after = await stats();
    for (const target of [source, view]) {
      const rows = after.recentEvents.filter((event) => event.entityId === target.id);
      assert.ok(rows.length > 0 && rows.every((row) => row.title === null));
    }
    assert.equal(after.recentEvents.find((row) => row.entityId === root.id)?.title, root.title);
  });

  it("keeps IDs and no titles for retired notes, expired links and out-of-scope targets", async () => {
    const { store, stats, capture } = fixture();
    const live = capture("alice", "Visible");
    const retired = capture("alice", "Retired");
    const other = capture("bob", "Only visible to Bob");
    const edge = store.link({
      fromNodeId: live.id, toNodeId: retired.id, predicate: "relates_to", weight: 1,
    }, { ownerId: "alice" });
    assert.ok(edge);
    assert.equal((await stats()).recentEvents.find((e) => e.entityId === edge.id)?.title, "Visible → Retired");
    assert.equal((await stats("bob")).recentEvents[0]?.title, other.title);
    store.tombstoneNodes([retired.id], { ownerId: "alice" });

    // Model a retained event after access to its target has changed.
    const events = store.events.bind(store);
    store.events = (input, context) => {
      const page = events(input, context);
      const original = page.events.find((event) => event.entityId === live.id);
      assert.ok(original);
      page.events.push({ ...original, id: "orphaned-event", entityId: other.id });
      return page;
    };
    const { recentEvents } = await stats();
    assert.equal(recentEvents.find((e) => e.entityId === live.id)?.title, live.title);
    for (const id of [retired.id, edge.id, other.id]) {
      const rows = recentEvents.filter((event) => event.entityId === id);
      assert.ok(rows.length > 0);
      assert.ok(rows.every((row) => row.title === null));
    }
  });

  it("keeps the newest 12 user events through cursor pages of job noise and counts the whole lint report", async (t) => {
    const { store, stats, capture } = fixture();
    const context = { ownerId: "alice" };
    for (let index = 0; index < 15; index++) capture("alice", `History ${index}`);
    // Newer timestamps force the first page to contain only maintenance events.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
    for (let index = 0; index < 105; index++) {
      store.enqueueJob({ kind: "lint_graph", payload: {}, priority: 50 }, context);
    }
    const firstPage = store.events({ limit: 100, order: "desc" }, context);
    assert.equal(firstPage.events.length, 100);
    assert.ok(firstPage.hasMore && firstPage.events.every((row) => row.action === "enqueue_job"));
    const expected = store.events({ limit: 200, order: "desc" }, context).events
      .filter((row) => row.action === "capture");
    assert.equal(expected.length, 15);
    const { recentEvents, lint } = await stats();
    assert.deepEqual(recentEvents.map((e) => e.id), expected.slice(0, 12).map((e) => e.id));
    assert.ok(recentEvents.every((event) => event.title?.startsWith("History ")));
    assert.equal(lint.findings.length, 8);
    assert.ok(lint.summary.findings > lint.findings.length);
    assert.equal(lint.byCode.reduce((total, row) => total + row.count, 0), lint.summary.findings);
  });
});
