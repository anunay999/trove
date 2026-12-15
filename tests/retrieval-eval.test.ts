import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { suiteStore, closeStore, drainJobs, isolateDatabase } from "./helpers.js";
import { loadCorpus, runEval } from "../bench/retrieval-eval/eval.js";

// Deterministic semantic arm on both drivers; the default distance floor applies.
process.env.TROVE_EMBEDDING_PROVIDER = "fake";
// Its own database: the corpus titles are fixed, so reruns must not see a previous load.
await isolateDatabase("retrieval-eval");
const { store, context } = suiteStore("retrieval-eval");

describe("broad-question retrieval eval", () => {
  after(async () => {
    await closeStore(store);
  });

  it("answers every broad question at rank 1 and flags the unanswerable ones as weak", async () => {
    const ids = await loadCorpus(store, context, "");
    // pg: embeddings are written by maintenance jobs.
    await drainJobs(store, { limit: 500 });
    const summary = await runEval(store, context, ids);
    const failures = summary.results
      .filter((result) => !result.pass)
      .map((result) => `${result.id}: top ${result.top.join(", ") || "(empty)"}; weak=${result.weakMatch}`);
    assert.deepEqual(failures, [], `broad questions that failed:\n${failures.join("\n")}`);
    assert.equal(summary.answerable.mrr, 1);
  });
});
