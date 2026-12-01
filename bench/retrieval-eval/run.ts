/**
 * npx tsx bench/retrieval-eval/run.ts [--json]
 *
 * Loads the synthetic corpus into a fresh in-memory store with the
 * deterministic fake embeddings (lexical + semantic arms both run, no
 * network) and prints one row per question.
 */
import { FakeEmbeddingProvider } from "../../src/embeddings.js";
import { InMemoryGraphStore } from "../../src/store.js";
import { loadCorpus, runEval } from "./eval.js";

const store = new InMemoryGraphStore({ embeddings: new FakeEmbeddingProvider() });
const context = { actorId: "retrieval-eval", interfaceId: "retrieval-eval", requestId: "retrieval-eval" };
const ids = await loadCorpus(store, context, "");
const summary = await runEval(store, context, ids);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  for (const result of summary.results) {
    console.log(`${result.pass ? "PASS" : "FAIL"}  ${result.id.padEnd(28)} top3=${result.top3Hit ? "y" : "n"} r@5=${result.recallAt5.toFixed(2)} rr=${result.reciprocalRank.toFixed(2)} weak=${result.weakMatch ? "y" : "n"}  top: ${result.top.slice(0, 3).join(", ")}`);
  }
  const { answerable, unanswerable } = summary;
  console.log(`\npassed ${summary.passed}/${summary.total} | answerable: top3 ${answerable.top3Hit}/${answerable.total}, mean recall@5 ${answerable.meanRecallAt5}, MRR ${answerable.mrr}, wrongly weak ${answerable.flaggedWeak} | unanswerable flagged weak ${unanswerable.flaggedWeak}/${unanswerable.total}`);
}
