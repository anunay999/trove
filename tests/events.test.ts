import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { InMemoryGraphStore } from "../src/store.js";
import type { GraphEvent } from "../src/graphCore.js";
import { isSmokeEvent, WRITE_ACTIONS } from "../src/events.js";
import { suiteStore, closeStore, hasPostgres, isolateDatabase } from "./helpers.js";

await isolateDatabase("events");

const PAST_OLD_PAGE_BUDGET = 10_600;

function syntheticEvent(index: number, date: string, overrides: Partial<GraphEvent> = {}): GraphEvent {
  return {
    id: `event-${index}`,
    action: "capture",
    entityTable: "node",
    entityId: `node-${index}`,
    actorId: "cadence-test",
    actorHandle: "cadence-test",
    interfaceId: "cadence-test",
    requestId: `cadence-${index}`,
    createdAt: `${date}T0${index % 10}:00:00.000Z`,
    ...overrides,
  };
}

/**
 * The memory store owns its log privately; a test that needs a log larger than
 * it is worth writing one event at a time reaches past that on purpose. The
 * seeded demo graph's own events are cleared so the fixture counts are exact.
 */
function storeWithLog(events: GraphEvent[]): InMemoryGraphStore {
  const store = new InMemoryGraphStore();
  const log = (store as unknown as { eventLog: GraphEvent[] }).eventLog;
  log.length = 0;
  log.push(...events);
  return store;
}

const { store, context, stamp } = suiteStore("event");

after(async () => {
  await closeStore(store);
});

describe("events", () => {
  let nodeId: string;
  let cursor: string | null = null;

  it("captures a node after parking a cursor at the tail of the feed", async () => {
    // Take the tail cursor newest-first rather than paging forward to find it:
    // a forward drain needs a page budget, and any budget is eventually
    // smaller than the log, which parks the cursor mid-history and makes every
    // assertion below look at events from months ago.
    const newest = await store.events({ limit: 1, order: "desc" });
    cursor = newest.nextCursor;

    const node = await store.capture({
      title: `Event smoke ${stamp}`,
      type: "claim",
      summary: "Interfaces should consume graph changes through a cursor event feed.",
      content: "This node verifies cursor-based event sync.",
      evidence: [],
      links: [],
    }, context);
    nodeId = node.id;
  });

  it("the cursor feed includes the attributed capture event", async () => {
    const feed = await store.events({ afterCursor: cursor ?? undefined, limit: 20 });
    const captureEvent = feed.events.find((event) =>
      event.action === "capture" &&
      event.entityTable === "node" &&
      event.entityId === nodeId &&
      event.actorHandle === context.actorId &&
      event.interfaceId === context.interfaceId &&
      event.requestId === context.requestId
    );
    assert.ok(captureEvent, "cursor event feed did not include the attributed capture event");
    assert.ok(feed.nextCursor, "cursor event feed did not return a next cursor");
  });

  it("the descending feed is newest-first and sees fresh writes", async () => {
    const recent = await store.events({ limit: 20, order: "desc" });
    assert.ok(recent.events.length >= 2, "descending feed returned too few events");
    for (let i = 1; i < recent.events.length; i += 1) {
      assert.ok(
        (recent.events[i - 1]?.createdAt ?? "") >= (recent.events[i]?.createdAt ?? ""),
        "descending feed is not newest-first",
      );
    }
    assert.ok(recent.events.some((event) => event.entityId === nodeId), "descending feed missed the just-captured event");
  });

  /**
   * Postgres keeps created_at to the microsecond; a JS ISO string stops at the
   * millisecond. A cursor built from the mapped event therefore pointed at a
   * moment just before the row it was meant to resume after, and the keyset
   * predicate handed that row back at the top of the next page. Paging with a
   * page size of one makes every row a boundary, so any re-serve shows up.
   */
  it("never re-serves a row across page boundaries", async () => {
    const newest = await store.events({ limit: 1, order: "desc" }, context);
    const start = newest.nextCursor ?? undefined;

    for (let index = 0; index < 3; index += 1) {
      await store.capture({
        title: `Cursor boundary ${stamp}-${index}`,
        type: "claim",
        summary: "Paging the event feed one row at a time must not repeat a row.",
        content: "This node verifies keyset pagination excludes the cursor row.",
        evidence: [],
        links: [],
      }, context);
    }

    const seen = new Set<string>();
    let served = 0;
    let pageCursor = start;
    for (let page = 0; page < 50; page += 1) {
      const feed = await store.events({ afterCursor: pageCursor, limit: 1 }, context);
      for (const event of feed.events) {
        served += 1;
        seen.add(event.id);
      }
      if (!feed.hasMore || !feed.nextCursor) break;
      pageCursor = feed.nextCursor;
    }

    assert.ok(served > 0, "feed served nothing after three captures");
    assert.equal(served, seen.size, `feed re-served ${served - seen.size} row(s) at page boundaries`);
  });
});

/**
 * The dashboard's day/action rollups used to be built by paging the event feed
 * oldest-first, capped at 20 pages of 500. Once the log passed 10,000 events
 * the walk ran out before it reached the newest days, so the write-cadence
 * chart read zero for the most recent week while writes were still landing —
 * and the truncation flag compared the post-filter count against the raw cap,
 * so nothing ever announced the blind spot.
 */
describe("event stats", () => {
  it("counts the newest day in a log past the old page budget", async () => {
    const events: GraphEvent[] = [];
    for (let index = 0; index < PAST_OLD_PAGE_BUDGET; index += 1) {
      events.push(syntheticEvent(index, "2026-07-01"));
    }
    for (let index = 0; index < 100; index += 1) {
      events.push(syntheticEvent(PAST_OLD_PAGE_BUDGET + index, "2026-08-14"));
    }

    const stats = await storeWithLog(events).eventStats();
    const newest = stats.perDay.at(-1);

    assert.equal(newest?.date, "2026-08-14", "rollup stopped before the newest day");
    assert.equal(newest?.total, 100, "newest day lost events");
    assert.equal(stats.total, PAST_OLD_PAGE_BUDGET + 100, "rollup dropped events for size");
  });

  it("separates writes from reads, and drops smoke actors", async () => {
    const stats = await storeWithLog([
      syntheticEvent(1, "2026-08-14", { action: "capture" }),
      syntheticEvent(2, "2026-08-14", { action: "link" }),
      syntheticEvent(3, "2026-08-14", { action: "recall" }),
      syntheticEvent(4, "2026-08-14", { action: "capture", actorHandle: "suite-smoke" }),
      syntheticEvent(5, "2026-08-14", { action: "capture", interfaceId: "mcp-smoke" }),
    ]).eventStats();

    const day = stats.perDay.at(-1);
    assert.equal(day?.total, 3, "smoke events leaked into the day rollup");
    assert.equal(day?.writes, 2, "write count did not match the write actions");
    assert.equal(stats.actions.find((row) => row.key === "capture")?.count, 1);
    assert.equal(stats.total, 3);
  });

  it("days with no events are absent rather than zero", async () => {
    const stats = await storeWithLog([
      syntheticEvent(1, "2026-08-10"),
      syntheticEvent(2, "2026-08-14"),
    ]).eventStats();

    assert.deepEqual(stats.perDay.map((row) => row.date), ["2026-08-10", "2026-08-14"]);
  });
});

describe("event stats against the live driver", () => {
  it("buckets a fresh write on the same day the feed reports it", async () => {
    await store.capture({
      title: `Cadence rollup ${stamp}`,
      type: "claim",
      summary: "The day rollup and the event feed must agree on a write's date.",
      content: "This node verifies day bucketing matches the feed.",
      evidence: [],
      links: [],
    }, context);

    const recent = await store.events({ limit: 1, order: "desc" }, context);
    const newest = recent.events[0];
    assert.ok(newest, "feed returned no events after a capture");

    const stats = await store.eventStats(context);
    const day = stats.perDay.find((row) => row.date === newest.createdAt.slice(0, 10));

    assert.ok(day, `rollup has no bucket for ${newest.createdAt.slice(0, 10)}`);
    assert.ok(day.writes >= 1, "a capture did not count as a write");
    assert.ok(
      (stats.actions.find((row) => row.key === "capture")?.count ?? 0) >= 1,
      "capture missing from the action rollup",
    );
  });

  /**
   * The aggregate and the feed are two independent readings of one log, and
   * they must agree exactly — same days, same totals, same write split.
   * Postgres only: the memory driver shares one filter between both paths.
   */
  it("matches a full drain of the feed, day for day", { skip: hasPostgres() ? false : "postgres only" }, async () => {
    const writeActions = new Set(WRITE_ACTIONS);
    const drained = new Map<string, { total: number; writes: number }>();
    let total = 0;
    let pageCursor: string | undefined;
    for (let page = 0; page < 500; page += 1) {
      const feed = await store.events(pageCursor ? { afterCursor: pageCursor, limit: 500 } : { limit: 500 }, context);
      for (const event of feed.events) {
        if (isSmokeEvent(event)) continue;
        const date = event.createdAt.slice(0, 10);
        const entry = drained.get(date) ?? { total: 0, writes: 0 };
        entry.total += 1;
        if (writeActions.has(event.action)) entry.writes += 1;
        drained.set(date, entry);
        total += 1;
      }
      if (!feed.hasMore || !feed.nextCursor) break;
      pageCursor = feed.nextCursor;
    }

    const stats = await store.eventStats(context);
    assert.equal(stats.total, total, "aggregate and feed disagree on the event count");
    assert.equal(stats.perDay.length, drained.size, "aggregate and feed disagree on which days have events");
    for (const [date, want] of drained) {
      const got = stats.perDay.find((row) => row.date === date);
      assert.deepEqual(
        { total: got?.total, writes: got?.writes },
        want,
        `aggregate and feed disagree on ${date}`,
      );
    }
  });
});
