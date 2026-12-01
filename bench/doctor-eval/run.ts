/**
 * npx tsx bench/doctor-eval/run.ts [--models a,b] [--repeats 2] [--concurrency 6]
 *   [--limit N] [--env-file path] [--out dir] [--baseline-only]
 *
 * Runs every corpus item through each model on Baseten's OpenAI-compatible
 * Model APIs (temperature 0, JSON mode), twice by default, and scores it
 * against the gold labels next to today's deterministic baseline. Raw replies
 * and the summary go to --out (default ~/.claude/evidence/trove-memory-doctor).
 * BASETEN_API_KEY comes from the environment or --env-file; it is never printed.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { LlmProvider } from "../../src/llmProvider.js";
import { mergeItems, pairs, retireItems, type PairVerdict } from "./corpus.js";
import {
  PAIR_VERDICTS, baselineMerge, baselinePair, baselineRetire, callModel, mergePrompt, pairPrompt,
  parseMerge, parsePair, parseRetire, retirePrompt, type CallStats, type MergeReply, type PairReply, type RetireReply,
} from "./judge.js";
import { agreement, classScores, factsPreserved, macroF1, percentile, retireScore } from "./score.js";

const { values: args } = parseArgs({
  options: {
    models: { type: "string", default: "deepseek-ai/DeepSeek-V4.1-Flash,zai-org/GLM-5.3-Flash" },
    repeats: { type: "string", default: "2" },
    concurrency: { type: "string", default: "6" },
    limit: { type: "string" },
    "env-file": { type: "string" },
    out: { type: "string", default: join(homedir(), ".claude/evidence/trove-memory-doctor") },
    "baseline-only": { type: "boolean", default: false },
  },
});

// Baseten Model APIs list prices per 1M tokens, https://www.baseten.co/pricing/ (read 2026-12-01).
const PRICES: Record<string, { input: number; output: number }> = {
  "deepseek-ai/DeepSeek-V4.1-Flash": { input: 0.3, output: 1.2 },
  "zai-org/GLM-5.3-Flash": { input: 0.15, output: 0.5 },
};
const BASE_URL = "https://inference.baseten.co/v1";
// Cost model for one owner sweep: each note gets one retire judgment and one pair judgment; ~5% of notes end in a merge draft.
const MERGE_SHARE = 0.05;

const limit = args.limit ? Number(args.limit) : undefined;
const items = {
  pairs: pairs.slice(0, limit),
  retire: retireItems.slice(0, limit),
  merge: mergeItems.slice(0, limit),
};

type Task = "pairs" | "retire" | "merge";
type Call = { task: Task; id: string; run: number; reply: string; parsed: PairReply | RetireReply | MergeReply | null; stats: CallStats | null; error?: string };

async function pool<T>(jobs: Array<() => Promise<T>>, width: number): Promise<T[]> {
  const results: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]!();
    }
  }));
  return results;
}

async function runModel(provider: LlmProvider, model: string, run: number): Promise<Call[]> {
  const job = (task: Task, id: string, prompt: string, parse: (reply: string) => Call["parsed"]) => async (): Promise<Call> => {
    try {
      const { reply, stats } = await callModel(provider, model, prompt);
      return { task, id, run, reply, parsed: parse(reply), stats };
    } catch (cause) {
      return { task, id, run, reply: "", parsed: null, stats: null, error: cause instanceof Error ? cause.message : String(cause) };
    }
  };
  const jobs = [
    ...items.pairs.map((item) => job("pairs", item.id, pairPrompt(item), parsePair)),
    ...items.retire.map((item) => job("retire", item.id, retirePrompt(item), parseRetire)),
    ...items.merge.map((item) => job("merge", item.id, mergePrompt(item), (reply) => parseMerge(reply, item.notes.length))),
  ];
  let done = 0;
  return pool(jobs.map((j) => async () => {
    const call = await j();
    done += 1;
    if (done % 25 === 0 || done === jobs.length) process.stderr.write(`${model} run ${run}: ${done}/${jobs.length}\n`);
    return call;
  }), Number(args.concurrency));
}

type Score = ReturnType<typeof score>;

function score(name: string, runs: Call[][]): ReturnType<typeof scoreRun> & { name: string; agreement: Record<Task | "all", number | null>; ops: ReturnType<typeof opStats> } {
  const first = runs[0]!;
  const agree = (task: Task): number | null => {
    if (runs.length < 2) return null;
    const key = (call: Call | undefined) => (call?.parsed ? JSON.stringify(primary(task, call.parsed)) : "invalid");
    const a = first.filter((c) => c.task === task);
    const b = runs[1]!.filter((c) => c.task === task);
    return agreement(a.map(key), a.map((c) => key(b.find((d) => d.id === c.id))));
  };
  const all = runs.length < 2 ? null : agreement(first.map((c) => JSON.stringify(c.parsed ? primary(c.task, c.parsed) : "invalid")),
    first.map((c) => { const d = runs[1]!.find((x) => x.id === c.id && x.task === c.task); return JSON.stringify(d?.parsed ? primary(c.task, d.parsed) : "invalid"); }));
  return { name, ...scoreRun(first), agreement: { pairs: agree("pairs"), retire: agree("retire"), merge: agree("merge"), all }, ops: opStats(name, runs.flat()) };
}

function primary(task: Task, parsed: NonNullable<Call["parsed"]>): unknown {
  if (task === "pairs") { const p = parsed as PairReply; return [p.verdict, p.verdict === "supersedes" ? p.newer : null]; }
  if (task === "retire") return (parsed as RetireReply).decision;
  return (parsed as MergeReply).survivor;
}

function scoreRun(calls: Array<Pick<Call, "task" | "id" | "parsed">>) {
  const byId = (task: Task, id: string) => calls.find((c) => c.task === task && c.id === id)?.parsed ?? null;

  const pairReplies = items.pairs.map((item) => byId("pairs", item.id) as PairReply | null);
  const gold = items.pairs.map((item) => item.gold);
  const perClass = classScores<PairVerdict>(gold, pairReplies.map((r) => r?.verdict ?? null), PAIR_VERDICTS);
  const supersedeHits = items.pairs.filter((item, i) => item.gold === "supersedes" && pairReplies[i]?.verdict === "supersedes");
  const direction = supersedeHits.filter((item) => (byId("pairs", item.id) as PairReply).newer === item.newer).length;
  // The reconcile actor's bars: a supersedes edge needs >= 0.8, a duplicate flag >= 0.9.
  const atBar = (verdict: PairVerdict, bar: number) => {
    const fired = items.pairs.map((item, i) => ({ item, r: pairReplies[i] })).filter(({ r }) => r?.verdict === verdict && r.confidence >= bar);
    const right = fired.filter(({ item, r }) => item.gold === verdict && (verdict !== "supersedes" || r?.newer === item.newer)).length;
    return { fired: fired.length, right, wrong: fired.length - right, missed: items.pairs.filter((i) => i.gold === verdict).length - right };
  };

  const retireReplies = items.retire.map((item) => byId("retire", item.id) as RetireReply | null);
  const retire = retireScore(items.retire.map((i) => i.gold), retireReplies.map((r) => r?.decision ?? null));
  const wronglyRetiredIds = items.retire.filter((item, i) => item.gold === "keep" && retireReplies[i]?.decision === "retire").map((i) => i.id);
  const missedRetireIds = items.retire.filter((item, i) => item.gold === "retire" && retireReplies[i]?.decision !== "retire").map((i) => i.id);

  let factsTotal = 0;
  let factsKept = 0;
  let survivorRight = 0;
  const lostFacts: string[] = [];
  for (const item of items.merge) {
    const reply = byId("merge", item.id) as MergeReply | null;
    factsTotal += item.facts.length;
    if (!reply) continue;
    if (item.survivor.includes(reply.survivor)) survivorRight += 1;
    for (const f of item.facts) {
      if (factsPreserved(reply.merged, [f]) === 1) factsKept += 1;
      else lostFacts.push(`${item.id}:${f.name}`);
    }
  }

  return {
    pairs: {
      perClass, macroF1: macroF1(perClass),
      accuracy: gold.filter((g, i) => pairReplies[i]?.verdict === g).length / gold.length,
      supersedeDirection: supersedeHits.length ? direction / supersedeHits.length : null,
      supersedesAt08: atBar("supersedes", 0.8), duplicateAt09: atBar("duplicate", 0.9), contradictsAt07: atBar("contradicts", 0.7),
      confusions: items.pairs.flatMap((item, i) => (pairReplies[i]?.verdict === item.gold ? [] : [`${item.id}: ${item.gold}->${pairReplies[i]?.verdict ?? "invalid"}`])),
    },
    retire: { ...retire, wronglyRetiredIds, missedRetireIds },
    merge: { factPreservation: factsTotal ? factsKept / factsTotal : 0, factsKept, factsTotal, survivorAccuracy: survivorRight / items.merge.length, lostFacts },
  };
}

function opStats(model: string, calls: Call[]) {
  const withStats = calls.filter((c) => c.stats);
  const latencies = withStats.map((c) => c.stats!.latencyMs);
  const price = PRICES[model];
  const perTask = (task: Task) => {
    const taskCalls = withStats.filter((c) => c.task === task);
    const mean = (f: (s: CallStats) => number) => (taskCalls.length ? taskCalls.reduce((sum, c) => sum + f(c.stats!), 0) / taskCalls.length : 0);
    const input = mean((s) => s.inputTokens);
    const output = mean((s) => s.outputTokens);
    return { calls: taskCalls.length, meanInput: input, meanOutput: output, meanReasoning: mean((s) => s.reasoningTokens), dollarsPerCall: price ? (input * price.input + output * price.output) / 1e6 : null };
  };
  const tasks = { pairs: perTask("pairs"), retire: perTask("retire"), merge: perTask("merge") };
  const per1kNotes = price ? 1000 * ((tasks.retire.dollarsPerCall ?? 0) + (tasks.pairs.dollarsPerCall ?? 0) + MERGE_SHARE * (tasks.merge.dollarsPerCall ?? 0)) : null;
  return {
    calls: calls.length,
    jsonValidity: withStats.length ? withStats.filter((c) => c.parsed).length / withStats.length : 0,
    errors: calls.filter((c) => c.error).length,
    errorSample: calls.find((c) => c.error)?.error ?? null,
    p50Ms: percentile(latencies, 0.5), p95Ms: percentile(latencies, 0.95),
    tasks, dollarsPer1kNotes: per1kNotes,
  };
}

function baselineScore(): Score {
  const calls: Call[] = [
    ...items.pairs.map((item) => ({ task: "pairs" as const, id: item.id, run: 1, reply: "", parsed: baselinePair(item), stats: null })),
    ...items.retire.map((item) => ({ task: "retire" as const, id: item.id, run: 1, reply: "", parsed: baselineRetire(), stats: null })),
    ...items.merge.map((item) => ({ task: "merge" as const, id: item.id, run: 1, reply: "", parsed: baselineMerge(item), stats: null })),
  ];
  return { name: "baseline (today)", ...scoreRun(calls), agreement: { pairs: 1, retire: 1, merge: 1, all: 1 }, ops: { calls: 0, jsonValidity: 1, errors: 0, errorSample: null, p50Ms: 0, p95Ms: 0, tasks: { pairs: { calls: 0, meanInput: 0, meanOutput: 0, meanReasoning: 0, dollarsPerCall: 0 }, retire: { calls: 0, meanInput: 0, meanOutput: 0, meanReasoning: 0, dollarsPerCall: 0 }, merge: { calls: 0, meanInput: 0, meanOutput: 0, meanReasoning: 0, dollarsPerCall: 0 } }, dollarsPer1kNotes: 0 } };
}

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const f2 = (v: number) => v.toFixed(2);

function table(scores: Score[]): string {
  const row = (label: string, f: (s: Score) => string) => `| ${label} | ${scores.map(f).join(" | ")} |`;
  return [
    `| metric | ${scores.map((s) => s.name).join(" | ")} |`,
    `|---|${scores.map(() => "---").join("|")}|`,
    ...PAIR_VERDICTS.map((v) => row(`pair F1: ${v}`, (s) => f2(s.pairs.perClass[v].f1))),
    row("pair macro F1", (s) => f2(s.pairs.macroF1)),
    row("pair accuracy", (s) => pct(s.pairs.accuracy)),
    row("supersedes: newer note right", (s) => pct(s.pairs.supersedeDirection)),
    row("supersedes >= 0.8: right / wrong", (s) => `${s.pairs.supersedesAt08.right} / ${s.pairs.supersedesAt08.wrong}`),
    row("duplicate >= 0.9: right / wrong", (s) => `${s.pairs.duplicateAt09.right} / ${s.pairs.duplicateAt09.wrong}`),
    row("retire precision", (s) => pct(s.retire.precision)),
    row("retire recall", (s) => pct(s.retire.recall)),
    row("wrongly retired (of 20 keep)", (s) => String(s.retire.wronglyRetired)),
    row("merge fact preservation", (s) => `${pct(s.merge.factPreservation)} (${s.merge.factsKept}/${s.merge.factsTotal})`),
    row("merge survivor right", (s) => pct(s.merge.survivorAccuracy)),
    row("JSON validity (of replies)", (s) => pct(s.ops.jsonValidity)),
    row("calls failed after retries", (s) => `${s.ops.errors} / ${s.ops.calls}`),
    row("repeat-run agreement", (s) => pct(s.agreement.all)),
    row("latency p50 / p95", (s) => `${(s.ops.p50Ms / 1000).toFixed(1)}s / ${(s.ops.p95Ms / 1000).toFixed(1)}s`),
    row("mean tokens in / out (pair)", (s) => `${s.ops.tasks.pairs.meanInput.toFixed(0)} / ${s.ops.tasks.pairs.meanOutput.toFixed(0)}`),
    row("$ per 1k notes", (s) => (s.ops.dollarsPer1kNotes === null ? "n/a" : `$${s.ops.dollarsPer1kNotes.toFixed(3)}`)),
  ].join("\n");
}

const envFile = args["env-file"] ?? (existsSync(".env") ? ".env" : undefined);
if (envFile) process.loadEnvFile(envFile);

const scores: Score[] = [];
const raw: Record<string, Call[][]> = {};
if (!args["baseline-only"]) {
  const apiKey = process.env.BASETEN_API_KEY?.trim();
  if (!apiKey) throw new Error("BASETEN_API_KEY is not set (environment or --env-file)");
  const provider: LlmProvider = { apiKey, baseUrl: BASE_URL, openRouter: false };
  for (const model of String(args.models).split(",")) {
    const runs: Call[][] = [];
    for (let run = 1; run <= Number(args.repeats); run += 1) runs.push(await runModel(provider, model, run));
    raw[model] = runs;
    scores.push(score(model, runs));
  }
}
scores.push(baselineScore());

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = join(String(args.out), `run-${stamp}`);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "raw.json"), JSON.stringify(raw, null, 1));
writeFileSync(join(outDir, "scores.json"), JSON.stringify(scores, null, 2));
const summary = `corpus: ${items.pairs.length} pairs, ${items.retire.length} retire, ${items.merge.length} merges; repeats ${args.repeats}\n\n${table(scores)}\n`;
writeFileSync(join(outDir, "summary.md"), summary);
console.log(summary);
console.log(`written to ${outDir}`);
