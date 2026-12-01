/**
 * npx tsx bench/doctor-eval/silver.ts --dir <cleanup dir> [--env-file path] [--out dir] [--size 60]
 *
 * Agreement with a SILVER reference: another agent's cleanup actions over real
 * (masked) notes, which are judgments, not ground truth. Reads batch-N.json and
 * actions-batch-N.json from --dir, samples at most --size items, masks secrets
 * again, and writes everything under --out. Real note text never enters the repo.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { LlmProvider } from "../../src/llmProvider.js";
import type { Note } from "./corpus.js";
import { callModel, parsePair, parseRetire, pairPrompt, retirePrompt } from "./judge.js";

const { values: args } = parseArgs({
  options: {
    dir: { type: "string", default: join(homedir(), ".claude/evidence/trove-graph-cleanup/full") },
    models: { type: "string", default: "deepseek-ai/DeepSeek-V4.1-Flash,zai-org/GLM-5.3-Flash" },
    "env-file": { type: "string" },
    out: { type: "string", default: join(homedir(), ".claude/evidence/trove-memory-doctor") },
    size: { type: "string", default: "60" },
  },
});

type Member = { id: string; title: string; summary?: string; content?: string; updated_at: string };
type Group = { members: Member[] };
type Action = { action: string; ids: string[]; survivorId?: string };

const note = (m: Member): Note => ({
  title: m.title,
  date: m.updated_at.slice(0, 10),
  text: [m.summary ?? "", m.content ?? ""].filter(Boolean).join("\n").slice(0, 1500),
});

// Deterministic shuffle so a rerun samples the same items.
function shuffle<T>(values: T[], seed = 7): T[] {
  const out = [...values];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const groups: Group[] = [];
const actions: Action[] = [];
for (let batch = 1; batch <= 9; batch += 1) {
  const groupFile = join(String(args.dir), `batch-${batch}.json`);
  const actionFile = join(String(args.dir), `actions-batch-${batch}.json`);
  if (!existsSync(groupFile) || !existsSync(actionFile)) continue;
  groups.push(...(JSON.parse(readFileSync(groupFile, "utf8")) as { groups: Group[] }).groups);
  actions.push(...(JSON.parse(readFileSync(actionFile, "utf8")) as Action[]));
}

const touched = new Set(actions.flatMap((a) => [...a.ids, ...(a.survivorId ? [a.survivorId] : [])]));
const retired = new Set(actions.filter((a) => a.action === "retire").flatMap((a) => a.ids));
const groupOf = new Map<string, Group>();
for (const group of groups) for (const member of group.members) groupOf.set(member.id, group);
const member = (id: string) => groupOf.get(id)?.members.find((m) => m.id === id);

// Newer members of the same hub are the context a retire judgment needs.
const contextFor = (m: Member) => (groupOf.get(m.id)?.members ?? [])
  .filter((other) => other.id !== m.id && other.updated_at > m.updated_at)
  .slice(-3).map(note);

const size = Number(args.size);
const retireSample = shuffle([...retired].map(member).filter((m): m is Member => Boolean(m))).slice(0, Math.round(size * 0.4));
const keepSample = shuffle(groups.flatMap((g) => g.members).filter((m) => !touched.has(m.id))).slice(0, Math.round(size * 0.35));
const mergePairs = shuffle(actions.filter((a) => a.action === "merge").map((a) => [...new Set([...(a.survivorId ? [a.survivorId] : []), ...a.ids])])
  .filter((ids) => ids.length >= 2).map((ids) => [member(ids[0]!), member(ids[1]!)] as const)
  .filter((p): p is readonly [Member, Member] => Boolean(p[0] && p[1]))).slice(0, Math.round(size * 0.125));
const distinctPairs = shuffle(groups.map((g) => g.members.filter((m) => !touched.has(m.id))).filter((ms) => ms.length >= 2)
  .map((ms) => [ms[0]!, ms[1]!] as const)).slice(0, size - retireSample.length - keepSample.length - mergePairs.length);

const envFile = args["env-file"] ?? (existsSync(".env") ? ".env" : undefined);
if (envFile) process.loadEnvFile(envFile);
const apiKey = process.env.BASETEN_API_KEY?.trim();
if (!apiKey) throw new Error("BASETEN_API_KEY is not set");
const provider: LlmProvider = { apiKey, baseUrl: "https://inference.baseten.co/v1", openRouter: false };

const results: Record<string, unknown> = {};
const lines: string[] = [`silver sample: ${retireSample.length} retire, ${keepSample.length} keep, ${mergePairs.length} merge pairs, ${distinctPairs.length} untouched pairs (from ${groups.length} groups, ${actions.length} actions)`, ""];
for (const model of String(args.models).split(",")) {
  const run = async <T>(prompt: string, parse: (r: string) => T | null) => {
    try { return parse((await callModel(provider, model, prompt)).reply); } catch { return null; }
  };
  const retireAgree = await Promise.all(retireSample.map(async (m) => (await run(retirePrompt({ id: m.id, note: note(m), context: contextFor(m), gold: "retire", category: "log" }), parseRetire))?.decision));
  const keepAgree = await Promise.all(keepSample.map(async (m) => (await run(retirePrompt({ id: m.id, note: note(m), context: contextFor(m), gold: "keep", category: "lasting_fact" }), parseRetire))?.decision));
  const mergeAgree = await Promise.all(mergePairs.map(async ([a, b]) => (await run(pairPrompt({ id: a.id, a: note(a), b: note(b), gold: "duplicate" }), parsePair))?.verdict));
  const distinctAgree = await Promise.all(distinctPairs.map(async ([a, b]) => (await run(pairPrompt({ id: a.id, a: note(a), b: note(b), gold: "related" }), parsePair))?.verdict));
  const share = (values: unknown[], ok: (v: unknown) => boolean) => `${values.filter(ok).length}/${values.length}`;
  const mergeLike = (v: unknown) => v === "duplicate" || v === "supersedes";
  results[model] = { retireAgree, keepAgree, mergeAgree, distinctAgree };
  lines.push(`${model}:`,
    `  silver retire -> model retire: ${share(retireAgree, (v) => v === "retire")}`,
    `  silver keep   -> model keep:   ${share(keepAgree, (v) => v === "keep")}  (model retires a silver-keep: ${share(keepAgree, (v) => v === "retire")})`,
    `  silver merge  -> model duplicate|supersedes: ${share(mergeAgree, mergeLike)}`,
    `  untouched pair -> model related|unrelated: ${share(distinctAgree, (v) => v === "related" || v === "unrelated")}`,
    `  invalid replies: ${[...retireAgree, ...keepAgree, ...mergeAgree, ...distinctAgree].filter((v) => v === undefined).length}`);
}

const outDir = join(String(args.out), "silver");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "results.json"), JSON.stringify({ sample: { retire: retireSample.map((m) => m.id), keep: keepSample.map((m) => m.id), merge: mergePairs.map((p) => p.map((m) => m.id)), distinct: distinctPairs.map((p) => p.map((m) => m.id)) }, results }, null, 1));
writeFileSync(join(outDir, "summary.txt"), lines.join("\n"));
console.log(lines.join("\n"));
