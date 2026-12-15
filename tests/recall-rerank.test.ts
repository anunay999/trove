import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { performRecall } from "../src/recall.js";
import type { Reranker } from "../src/rerank.js";
import { suiteStore, closeStore, isolateDatabase } from "./helpers.js";

// Recall packs are budget-sensitive and this suite asserts on exact ordering,
// so nodes left by a parallel suite would change what gets packed. Own database.
await isolateDatabase("recall-rerank");

const { store, context, stamp } = suiteStore("recall-rerank");

after(async () => {
  await closeStore(store);
});

describe("recall reranking", () => {
  const query = `perihelion ledger ${stamp}`;
  const recallInput = { query, tokenBudget: 8000, depth: 0, includeEvidence: false };

  /** Ids in capture order, so a fake can promote a known one. */
  const ids: string[] = [];
  let baseline: Awaited<ReturnType<typeof performRecall>>;

  before(async () => {
    for (const [index, body] of [
      "The perihelion ledger reconciles orbital burn receipts once per quarter.",
      "Perihelion ledger retention keeps closed quarters for seven years before archival.",
      "The perihelion ledger dashboard renders a burn-down of unreconciled receipts.",
      "Perihelion ledger access is granted through the finance group, never per person.",
    ].entries()) {
      const node = await store.capture({
        title: `Perihelion ledger note ${index} ${stamp}`,
        type: "pattern",
        summary: `Perihelion ledger note ${index}.`,
        content: body,
        evidence: [],
        links: [],
      }, context);
      ids.push(node.id);
    }

    baseline = await performRecall(store, recallInput, context);
    assert.ok(baseline.atoms.length >= 2, "fixture did not produce a rankable pack");
  });

  const sameRanking = (
    actual: Awaited<ReturnType<typeof performRecall>>,
    message: string,
  ): void => {
    assert.deepEqual(actual.atoms.map((atom) => atom.node.id), baseline.atoms.map((atom) => atom.node.id), message);
    assert.equal(actual.context, baseline.context, `${message} (rendered context differs)`);
  };

  it("packs the candidate the reranker promoted, not the one the blend chose", async () => {
    const promoted = baseline.atoms.at(-1)?.node.id;
    assert.ok(promoted, "no trailing atom to promote");
    assert.notEqual(baseline.atoms[0]?.node.id, promoted, "the fixture already ranked it first");

    let calls = 0;
    const reranker: Reranker = async ({ candidates }) => {
      calls += 1;
      return candidates.map((candidate) => (candidate.id === promoted ? 1 : 0));
    };

    const reranked = await performRecall(store, recallInput, context, { reranker });
    assert.equal(calls, 1, "the reranker should be called once per recall, batched");
    assert.equal(reranked.atoms[0]?.node.id, promoted, "the promoted atom did not lead the pack");
    assert.ok(reranked.context.indexOf(String(reranked.atoms[0]?.node.slug)) >= 0);
  });

  it("keeps the reranker's relative order across the whole reranked head", async () => {
    // Score is the reverse of the fixture order, so the pack must invert too.
    const rank = new Map(ids.map((id, index) => [id, (index + 1) / ids.length]));
    const reranker: Reranker = async ({ candidates }) => candidates.map((candidate) => rank.get(candidate.id) ?? 0);
    const reranked = await performRecall(store, recallInput, context, { reranker });
    const order = reranked.atoms.map((atom) => atom.node.id).filter((id) => rank.has(id));
    const expected = [...order].sort((left, right) => (rank.get(right) ?? 0) - (rank.get(left) ?? 0));
    assert.deepEqual(order, expected);
  });

  it("falls back to today's ranking when the reranker throws", async () => {
    const reranker: Reranker = async () => {
      throw new Error("upstream 500");
    };
    sameRanking(await performRecall(store, recallInput, context, { reranker }), "a throwing reranker changed the ranking");
  });

  it("falls back to today's ranking when the reranker times out", async () => {
    const reranker: Reranker = () => new Promise<number[]>(() => {});
    sameRanking(
      await performRecall(store, recallInput, context, { reranker, rerankTimeoutMs: 25 }),
      "a hung reranker changed the ranking",
    );
  });

  it("falls back to today's ranking when the reranker returns an unusable answer", async () => {
    sameRanking(
      await performRecall(store, recallInput, context, { reranker: async () => [0.5] }),
      "a short reply changed the ranking",
    );
  });

  it("is byte-identical to today with the opt-in flag off", async () => {
    // No injected provider and no TROVE_RECALL_RERANK: the env-built reranker
    // is null, so recall must take exactly the path it took before this landed.
    assert.ok(!process.env.TROVE_RECALL_RERANK, "the suite must run with the flag unset");
    sameRanking(await performRecall(store, recallInput, context), "the unflagged path diverged");
    sameRanking(await performRecall(store, recallInput, context, { reranker: null }), "an explicit null reranker diverged");
  });
});

describe("recall diversity (MMR)", () => {
  const mmrTag = `mmr${stamp}`;
  const query = `syzygy manifest ${mmrTag}`;
  const recallInput = { query, tokenBudget: 8000, depth: 0, includeEvidence: false };

  const idByLabel = new Map<string, string>();
  const id = (label: string): string => {
    const value = idByLabel.get(label);
    assert.ok(value, `fixture ${label} was not captured`);
    return value;
  };

  before(async () => {
    const body = "The syzygy manifest reconciles orbital burn receipts once per quarter and closes the ledger.";
    for (const [label, summary, content] of [
      ["best", "Syzygy manifest reconciliation.", body],
      // A restatement of `best`: the same fact, the same vocabulary, nothing new.
      ["restatement", "Syzygy manifest reconciliation, restated.", `${body} Each quarter the syzygy manifest reconciles orbital burn receipts.`],
      // Same subject, a different fact — the atom a pack should spend its
      // second slot on.
      ["different", "Syzygy manifest custody.", "Syzygy manifest custody rotation hands the signing key to the finance group, never to a person."],
    ] as const) {
      const node = await store.capture({
        title: `Syzygy manifest ${label} ${mmrTag}`,
        type: "pattern",
        summary,
        content,
        evidence: [],
        links: [],
      }, context);
      idByLabel.set(label, node.id);
    }
  });

  // The reranker's own order is best > restatement > different. Diversity is
  // the only thing that can move `different` ahead of `restatement`.
  const scores = () => new Map([[id("best"), 1], [id("restatement"), 0.95], [id("different"), 0.9]]);
  const reranker: Reranker = async ({ candidates }) => {
    const byId = scores();
    return candidates.map((candidate) => byId.get(candidate.id) ?? 0);
  };

  it("spends the second slot on a different atom, not a restatement of the first", async () => {
    const pack = await performRecall(store, recallInput, context, { reranker });
    assert.deepEqual(
      pack.atoms.map((atom) => atom.node.id),
      [id("best"), id("different"), id("restatement")],
    );
  });

  it("drops the near-duplicate first when the budget only fits two atoms", async () => {
    // 400 tokens of whole response is room for two of these three atoms and no
    // more (two fit from 360 to 480). The length assertion is part of the
    // test: if the fixture ever grows, this fails loudly instead of passing
    // for the wrong reason.
    const tight = await performRecall(store, { ...recallInput, tokenBudget: 400 }, context, { reranker });
    const packed = tight.atoms.map((atom) => atom.node.id);
    assert.equal(packed.length, 2, "the budget did not cut exactly one atom");
    assert.deepEqual(packed, [id("best"), id("different")], "the restatement survived the cut");
    assert.equal(tight.truncated, true);
  });

  it("leaves the pack alone when the reranker did not run", async () => {
    const blended = await performRecall(store, recallInput, context);
    const failed = await performRecall(store, recallInput, context, {
      reranker: async () => {
        throw new Error("upstream 500");
      },
    });
    assert.deepEqual(failed.atoms.map((atom) => atom.node.id), blended.atoms.map((atom) => atom.node.id));
    assert.equal(failed.context, blended.context);
  });
});
