import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { remember } from "../src/agentOps.js";
import { citationContradictsRevision, supersessionRevivedBy } from "../src/evidence.js";
import { closeStore, isolateDatabase, sleep, suiteStore } from "./helpers.js";

await isolateDatabase("evidence_integrity");

const { store, context, stamp } = suiteStore("evidence-integrity");

after(async () => {
  await closeStore(store);
});

describe("citations that contradict a revision", () => {
  it("flags only units that state a replaced term and none of its replacement", () => {
    const before = "billing port\nbilling-service port is 8787";
    const afterText = "billing port\nbilling-service port is 9090";
    assert.deepEqual(citationContradictsRevision(before, afterText, "Event: billing-service port is 8787."), ["8787"]);
    assert.equal(citationContradictsRevision(before, afterText, "Moved billing-service from port 8787 to 9090."), null, "a unit stating the new value supports it");
    assert.equal(citationContradictsRevision(before, afterText, "The billing service runs on Kubernetes."), null, "unrelated units are not contradictions");
    assert.equal(citationContradictsRevision(before, `${before}\nOwned by Platform.`, "billing-service port is 8787"), null, "pure additions never flag");
  });

  it("remember reports the stale citation and marks the write incomplete", async () => {
    const marker = `stalecite${stamp}`;
    await store.ingest({ kind: "agent_note", title: `${marker} deploy log`, contentText: `Event: ${marker} port is 8787.`, metadata: {} }, context);
    const first = await remember(store, {
      title: `${marker} port`,
      type: "claim",
      summary: `${marker} port is 8787`,
      evidence: [{ quote: `${marker} port is 8787` }],
    }, context);
    assert.equal(first.complete, true);

    const revised = await remember(store, { title: `${marker} port`, type: "claim", summary: `${marker} port is 9090` }, context);
    assert.equal(revised.action, "updated");
    assert.equal(revised.complete, false);
    assert.equal(revised.evidenceStale?.length, 1);
    assert.deepEqual(revised.evidenceStale?.[0]?.staleTerms, ["8787"]);
  });

  it("citing the new span in the same call keeps the write complete", async () => {
    const marker = `freshcite${stamp}`;
    await store.ingest({
      kind: "agent_note",
      title: `${marker} deploy log`,
      contentText: `Event: ${marker} port is 8787.\n\nEvent: ${marker} port moved to 9090.`,
      metadata: {},
    }, context);
    await remember(store, { title: `${marker} port`, type: "claim", summary: `${marker} port is 8787`, evidence: [{ quote: `${marker} port is 8787` }] }, context);
    const revised = await remember(store, {
      title: `${marker} port`,
      type: "claim",
      summary: `${marker} port is 9090`,
      evidence: [{ quote: `${marker} port moved to 9090` }],
    }, context);
    assert.equal(revised.evidenceStale?.length, 1, "the old citation is still reported");
    assert.equal(revised.complete, true, "but the revision brought its own support");
  });

  it("an unchanged revision reports nothing", async () => {
    const marker = `samecite${stamp}`;
    await store.ingest({ kind: "agent_note", title: `${marker} log`, contentText: `Event: ${marker} region is eu-west.`, metadata: {} }, context);
    await remember(store, { title: `${marker} region`, type: "claim", summary: `${marker} region is eu-west`, evidence: [{ quote: `${marker} region is eu-west` }] }, context);
    const again = await remember(store, { title: `${marker} region`, type: "claim", summary: `${marker} region is eu-west` }, context);
    assert.equal(again.evidenceStale, undefined);
    assert.equal(again.complete, true);
  });
});

/**
 * A note revised after something superseded it re-asserts itself. Before this
 * fix recall kept labelling the freshest value "SUPERSEDED by <stale note>",
 * and a reader that respects the label answered with the stale value.
 */
describe("supersession revival", () => {
  it("only a strictly later fact revision revives the target", () => {
    assert.equal(supersessionRevivedBy("2026-01-02T00:00:00.000Z", "2026-01-01T00:00:00.000Z"), true);
    assert.equal(supersessionRevivedBy("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"), false);
    assert.equal(supersessionRevivedBy("2025-12-31T00:00:00.000Z", "2026-01-01T00:00:00.000Z"), false);
    assert.equal(supersessionRevivedBy(null, "2026-01-01T00:00:00.000Z"), false);
  });

  it("revising a superseded note clears its SUPERSEDED mark and lints the edge", async () => {
    const marker = `revivalport${stamp}`;
    const oldNote = await remember(store, { title: `${marker} port`, type: "claim", summary: `${marker} listens on v1001.` }, context);
    const newer = await remember(store, { title: `port for ${marker}`, type: "claim", summary: `${marker} listens on v1002.` }, context);
    const edge = await store.link({ fromSlug: newer.node.slug, toSlug: oldNote.node.slug, predicate: "supersedes", weight: 1 }, context);
    assert.ok(edge, "supersedes edge must be written");

    const before = await store.supersededBy([oldNote.node.id], context);
    assert.equal(before.get(oldNote.node.id)?.byNodeId, newer.node.id, "freshly superseded note is marked");

    await sleep(5);
    const revised = await remember(store, { title: `${marker} port`, type: "claim", summary: `${marker} listens on v1003.` }, context);
    assert.equal(revised.action, "updated");
    assert.equal(revised.node.id, oldNote.node.id);

    const afterRevision = await store.supersededBy([oldNote.node.id], context);
    assert.equal(afterRevision.has(oldNote.node.id), false, "a revision after the edge re-asserts the note");

    const pack = await store.recall({ query: `${marker} port`, tokenBudget: 4000, depth: 0, includeEvidence: false }, context);
    const header = pack.context.split("\n").find((line) => line.includes(`(${oldNote.node.slug})`));
    assert.ok(header, "revised note is recalled");
    assert.doesNotMatch(header, /SUPERSEDED/, "recall no longer labels the current value outdated");

    const lint = await store.lint(context);
    const finding = lint.findings.find((item) => item.code === "revised_after_superseded" && item.entityId === edge.id);
    assert.ok(finding, "the edge it stopped honouring is reported for curation");
  });

  it("a no-op remember does not clear the mark", async () => {
    const marker = `revivalnoop${stamp}`;
    const oldNote = await remember(store, { title: `${marker} owner`, type: "claim", summary: `${marker} is owned by Platform.` }, context);
    const newer = await remember(store, { title: `owner of ${marker}`, type: "claim", summary: `${marker} is owned by Billing.` }, context);
    await store.link({ fromSlug: newer.node.slug, toSlug: oldNote.node.slug, predicate: "supersedes", weight: 1 }, context);

    await sleep(5);
    // Same title and summary: no new fact revision, so the edge still applies.
    await remember(store, { title: `${marker} owner`, type: "claim", summary: `${marker} is owned by Platform.` }, context);
    const marks = await store.supersededBy([oldNote.node.id], context);
    assert.equal(marks.get(oldNote.node.id)?.byNodeId, newer.node.id);
  });

  it("an edge recorded after the revision still supersedes", async () => {
    const marker = `revivalorder${stamp}`;
    const oldNote = await remember(store, { title: `${marker} region`, type: "claim", summary: `${marker} runs in eu-west-1.` }, context);
    await sleep(5);
    await remember(store, { title: `${marker} region`, type: "claim", summary: `${marker} runs in eu-west-2.` }, context);
    await sleep(5);
    const newer = await remember(store, { title: `${marker} region (moved)`, type: "claim", summary: `${marker} runs in us-east-1.` }, context);
    await store.link({ fromSlug: newer.node.slug, toSlug: oldNote.node.slug, predicate: "supersedes", weight: 1 }, context);
    const marks = await store.supersededBy([oldNote.node.id], context);
    assert.equal(marks.get(oldNote.node.id)?.byNodeId, newer.node.id);
  });
});
