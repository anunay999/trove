/**
 * The private half of the broad-question eval: your own questions against
 * your own graph, over HTTP, read-only.
 *
 *   TROVE_API_KEY=<read-only trove_ key> [TROVE_URL=https://mytrove.in] \
 *     npx tsx bench/retrieval-eval/remote.ts [questions.json]
 *
 * Questions default to bench/retrieval-eval/private/questions.json, which is
 * gitignored: questions and slugs from a real graph never enter the repo.
 * Expected notes are slugs; an empty list means the graph has no answer and
 * the pack should be flagged weak. Scored with the same bar as the synthetic
 * eval. Also prints response size and truncation, for rollout before/after.
 *
 * The server runs whatever code is deployed, so "before" is today's
 * production and "after" is the same run once the change is deployed.
 */
import { readFileSync } from "node:fs";

type Question = { id: string; question: string; expected: string[] };
type Pack = {
  atoms: Array<{ node: { slug: string } }>;
  spentTokens: number;
  tokenBudget: number;
  truncated: boolean;
  weakMatch?: boolean;
};

const key = process.env.TROVE_API_KEY;
if (!key) {
  console.error("Set TROVE_API_KEY to a read-only trove_ key.");
  process.exit(2);
}
const base = (process.env.TROVE_URL ?? "https://mytrove.in").replace(/\/$/, "");
const file = process.argv[2] ?? "bench/retrieval-eval/private/questions.json";
const questions = JSON.parse(readFileSync(file, "utf8")) as Question[];
const tokenBudget = Number(process.env.TROVE_EVAL_BUDGET ?? 4000);

let passed = 0;
let truncated = 0;
let overBudget = 0;
const reciprocal: number[] = [];
for (const item of questions) {
  const response = await fetch(`${base}/v1/recall`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ query: item.question, tokenBudget, depth: 1, includeEvidence: true }),
  });
  const text = await response.text();
  if (!response.ok) {
    console.log(`ERROR ${item.id}: HTTP ${response.status}`);
    continue;
  }
  const pack = JSON.parse(text) as Pack;
  const top = pack.atoms.map((atom) => atom.node.slug);
  const expected = new Set(item.expected);
  const firstHit = top.findIndex((slug) => expected.has(slug));
  const recallAt5 = item.expected.length ? top.slice(0, 5).filter((slug) => expected.has(slug)).length / item.expected.length : 0;
  const weak = pack.weakMatch === true;
  const pass = item.expected.length ? firstHit === 0 && recallAt5 >= 0.5 && !weak : weak;
  const wireTokens = Math.ceil(text.length / 4);
  if (pass) passed += 1;
  if (pack.truncated) truncated += 1;
  if (wireTokens > tokenBudget) overBudget += 1;
  if (item.expected.length) reciprocal.push(firstHit >= 0 ? 1 / (firstHit + 1) : 0);
  console.log(
    `${pass ? "PASS" : "FAIL"}  ${item.id.padEnd(30)} rank=${firstHit >= 0 ? firstHit + 1 : "-"} r@5=${recallAt5.toFixed(2)} weak=${weak ? "y" : "n"} ` +
    `wire=${wireTokens}/${tokenBudget} truncated=${pack.truncated ? "y" : "n"}  top: ${top.slice(0, 3).join(", ")}`,
  );
}
const mrr = reciprocal.length ? reciprocal.reduce((left, right) => left + right, 0) / reciprocal.length : 0;
console.log(`\n${base}: passed ${passed}/${questions.length}, MRR ${mrr.toFixed(3)}, truncated ${truncated}/${questions.length}, over budget ${overBudget}/${questions.length} (HTTP JSON, chars/4)`);
