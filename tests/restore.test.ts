import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { suiteStore, closeStore, sleep, isolateDatabase } from "./helpers.js";
import { forget, readAny } from "../src/agentOps.js";

await isolateDatabase("restore");

describe("restoring a retired note", () => {
  const { store, context, stamp } = suiteStore("restore");
  after(async () => closeStore(store));

  const capture = (suffix: string) =>
    store.capture({
      title: `Restore ${suffix} ${stamp}`,
      type: "claim",
      summary: `Fixture for restore: ${suffix}.`,
      evidence: [],
      links: [],
    }, context);

  it("brings the note and its links back as new versions, leaving the retirement on the record", async () => {
    const hub = await capture("hub");
    const note = await capture("note");
    const other = await capture("other");
    const kept = await store.link({ fromNodeId: hub.id, toNodeId: note.id, predicate: "relates_to", weight: 1 }, context);
    const dropped = await store.link({ fromNodeId: note.id, toNodeId: other.id, predicate: "cites", weight: 1 }, context);
    assert.ok(kept && dropped);
    await sleep(5);
    // Expired by hand before the retirement: restore must not undo that.
    await store.invalidateEdge({ edgeId: dropped.id }, context);
    await sleep(5);

    await forget(store, { nodeIds: [note.id] }, context);
    assert.equal(await store.read({ nodeId: note.id }, context), null, "a retired note is not readable");

    const result = await forget(store, { nodeIds: [note.id], restore: true }, context);
    assert.equal(result.restored, 1);
    assert.equal(result.restoredLinks, 1);
    assert.equal((await store.read({ nodeId: note.id }, context))?.title, note.title);

    const live = await store.neighborhood({ nodeId: note.id, depth: 1 }, context);
    const relates = live.edges.filter((edge) => edge.predicate === "relates_to");
    assert.equal(relates.length, 1, "the retired link comes back once");
    assert.notEqual(relates[0]?.id, kept.id, "as a new version, not by rewriting the old one");
    assert.equal(live.edges.some((edge) => edge.predicate === "cites"), false, "a link expired by hand stays expired");

    const history = await store.neighborhood({ nodeId: note.id, depth: 1, includeExpired: true }, context);
    assert.equal(history.edges.find((edge) => edge.id === kept.id)?.invalidationReason, "tombstoned");

    const again = await forget(store, { nodeIds: [note.id], restore: true }, context);
    assert.equal(again.restored, 0, "restoring a live note is a no-op");
    assert.equal(again.skipped?.length, 1);
  });

  it("leaves a link down while its other end is still retired, and brings it back with that end", async () => {
    const left = await capture("left");
    const right = await capture("right");
    const edge = await store.link({ fromNodeId: left.id, toNodeId: right.id, predicate: "relates_to", weight: 1 }, context);
    assert.ok(edge);
    await sleep(5);
    await forget(store, { nodeIds: [left.id] }, context);
    await forget(store, { nodeIds: [right.id] }, context);

    assert.equal((await forget(store, { nodeIds: [left.id], restore: true }, context)).restoredLinks, 0);
    assert.equal((await forget(store, { nodeIds: [right.id], restore: true }, context)).restoredLinks, 1);
    const live = await store.neighborhood({ nodeId: left.id, depth: 1 }, context);
    assert.equal(live.edges.filter((candidate) => candidate.toNodeId === right.id).length, 1);
  });

  it("reading a merged-away slug opens the note that superseded it, and forget does not follow it", async () => {
    const survivor = await capture("merge survivor");
    const absorbed = await capture("merge absorbed");
    const alone = await capture("retired alone");
    assert.ok(await store.link({ fromNodeId: survivor.id, toNodeId: absorbed.id, predicate: "supersedes", weight: 1 }, context));
    await forget(store, { nodeIds: [absorbed.id, alone.id] }, context);

    const read = await readAny(store, { slug: absorbed.slug }, context);
    assert.equal(read?.kind, "node");
    assert.equal(read?.kind === "node" ? read.node.id : null, survivor.id);
    assert.equal(read?.kind === "node" ? read.redirectedFrom : null, absorbed.slug);
    assert.equal(await readAny(store, { slug: alone.slug }, context), null, "a note nothing replaced stays gone");
    await assert.rejects(forget(store, { slugs: [absorbed.slug] }, context), /no node with slug/, "forget never retires the survivor through an old slug");
    assert.ok(await store.read({ nodeId: survivor.id }, context));
  });
});
