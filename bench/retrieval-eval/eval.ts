/**
 * Runs the broad-question eval against any GraphStore and scores each pack.
 *
 * A question with expected notes passes when the FIRST atom is one of them,
 * at least half of them are in the first five, and the pack is not flagged
 * weak. Top-3 alone was too lenient: before the 2026-11-28 fix, 9 of 10 broad
 * questions had an answer in the top three while a hub or a shared-word trap
 * sat at rank 1 in every one of them. A question with no expected notes passes
 * only when the pack says the match is weak.
 */
import type { GraphOperationContext, GraphStore } from "../../src/graphCore.js";
import { notes, questions, type EvalQuestion } from "./corpus.js";

export type QuestionResult = {
  id: string;
  question: string;
  expected: string[];
  /** Corpus keys of the packed atoms, in pack order (unknown notes as "?"). */
  top: string[];
  top3Hit: boolean;
  recallAt5: number;
  reciprocalRank: number;
  weakMatch: boolean;
  pass: boolean;
};

export type EvalSummary = {
  passed: number;
  total: number;
  answerable: { top3Hit: number; meanRecallAt5: number; mrr: number; flaggedWeak: number; total: number };
  unanswerable: { flaggedWeak: number; total: number };
  results: QuestionResult[];
};

export const EVAL_TOKEN_BUDGET = 4000;

/** Load the corpus into a store; returns corpus key -> node id. Slugs carry `suffix` so reruns never collide. */
export async function loadCorpus(store: GraphStore, context: GraphOperationContext, suffix: string): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const note of notes) {
    const node = await store.capture({
      title: suffix ? `${note.title} ${suffix}` : note.title,
      type: "claim",
      summary: note.summary,
      ...(note.content ? { content: note.content } : {}),
      evidence: [],
      links: [],
    }, context);
    ids.set(note.key, node.id);
  }
  for (const note of notes) {
    for (const target of note.links ?? []) {
      await store.link({ fromNodeId: ids.get(note.key)!, toNodeId: ids.get(target)!, predicate: "relates_to", weight: 1 }, context);
    }
  }
  for (const note of notes) {
    for (let read = 0; read < (note.reads ?? 0); read += 1) await store.read({ nodeId: ids.get(note.key)! }, context);
  }
  await store.flushActivation();
  return ids;
}

export async function runEval(
  store: GraphStore,
  context: GraphOperationContext,
  ids: Map<string, string>,
  selected: EvalQuestion[] = questions,
): Promise<EvalSummary> {
  const keyById = new Map([...ids].map(([key, id]) => [id, key]));
  const results: QuestionResult[] = [];
  for (const item of selected) {
    const pack = await store.recall({ query: item.question, tokenBudget: EVAL_TOKEN_BUDGET, depth: 1, includeEvidence: false }, context);
    const top = pack.atoms.map((atom) => keyById.get(atom.node.id) ?? "?");
    const expected = new Set(item.expected);
    const firstHit = top.findIndex((key) => expected.has(key));
    const weakMatch = (pack as { weakMatch?: boolean }).weakMatch === true;
    const top3Hit = firstHit >= 0 && firstHit < 3;
    const recallAt5 = item.expected.length ? top.slice(0, 5).filter((key) => expected.has(key)).length / item.expected.length : 0;
    results.push({
      id: item.id,
      question: item.question,
      expected: item.expected,
      top: top.slice(0, 5),
      top3Hit,
      recallAt5,
      reciprocalRank: firstHit >= 0 ? 1 / (firstHit + 1) : 0,
      weakMatch,
      pass: item.expected.length ? firstHit === 0 && recallAt5 >= 0.5 && !weakMatch : weakMatch,
    });
  }
  const answerable = results.filter((result) => result.expected.length > 0);
  const unanswerable = results.filter((result) => result.expected.length === 0);
  const mean = (values: number[]): number => (values.length ? values.reduce((left, right) => left + right, 0) / values.length : 0);
  return {
    passed: results.filter((result) => result.pass).length,
    total: results.length,
    answerable: {
      top3Hit: answerable.filter((result) => result.top3Hit).length,
      meanRecallAt5: Number(mean(answerable.map((result) => result.recallAt5)).toFixed(3)),
      mrr: Number(mean(answerable.map((result) => result.reciprocalRank)).toFixed(3)),
      flaggedWeak: answerable.filter((result) => result.weakMatch).length,
      total: answerable.length,
    },
    unanswerable: { flaggedWeak: unanswerable.filter((result) => result.weakMatch).length, total: unanswerable.length },
    results,
  };
}
