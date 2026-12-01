import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeItems, pairs, retireItems } from "../bench/doctor-eval/corpus.js";
import { parseMerge, parsePair } from "../bench/doctor-eval/judge.js";
import { agreement, classScores, factsPreserved, retireScore } from "../bench/doctor-eval/score.js";

test("doctor eval scoring counts precision, recall and the costly retire error", () => {
  const scores = classScores(["a", "a", "b", "b"], ["a", "b", "b", null], ["a", "b"] as const);
  assert.deepEqual([scores.a.precision, scores.a.recall], [1, 0.5]);
  assert.deepEqual([scores.b.precision, scores.b.recall], [0.5, 0.5]);

  const retire = retireScore(["retire", "keep", "keep"], ["retire", "retire", null]);
  assert.equal(retire.precision, 0.5);
  assert.equal(retire.wronglyRetired, 1);
  assert.equal(retireScore(["keep"], ["keep"]).precision, null);

  assert.equal(factsPreserved("Host pg-staging-3, moved Nov 3", [{ patterns: ["pg-staging-3"] }, { patterns: ["PGHOST"] }]), 1);
  assert.equal(agreement(["x", "y"], ["x", "z"]), 0.5);
});

test("doctor eval parsers reject replies outside the asked shape", () => {
  assert.equal(parsePair('{"verdict":"maybe"}'), null);
  assert.deepEqual(parsePair('noise {"verdict":"supersedes","newer":2,"confidence":0.9}'), { verdict: "supersedes", newer: "b", confidence: 0.9 });
  assert.equal(parseMerge('{"survivor":3,"merged":"x"}', 2), null);
});

test("doctor eval corpus is large enough and internally consistent", () => {
  assert.ok(pairs.length + retireItems.length + mergeItems.length >= 120);
  for (const verdict of ["duplicate", "supersedes", "contradicts", "related", "unrelated"]) {
    assert.ok(pairs.filter((p) => p.gold === verdict).length >= 10, verdict);
  }
  assert.ok(pairs.filter((p) => p.gold === "supersedes").every((p) => p.newer && p[p.newer].date > p[p.newer === "a" ? "b" : "a"].date));
  assert.equal(new Set([...pairs, ...retireItems, ...mergeItems].map((i) => i.id)).size, pairs.length + retireItems.length + mergeItems.length);
  for (const item of mergeItems) assert.ok(item.survivor.every((s) => s >= 1 && s <= item.notes.length), item.id);
});
