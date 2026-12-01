/** Pure scoring for the doctor eval: no model, no network, unit-tested in tests/doctor-eval.test.ts. */

export type ClassScore = { precision: number; recall: number; f1: number; support: number; predicted: number };

/** Per-class precision/recall/F1. A null prediction (invalid reply) counts as a miss for its gold class. */
export function classScores<L extends string>(gold: L[], predicted: Array<L | null>, classes: readonly L[]): Record<L, ClassScore> {
  const out = {} as Record<L, ClassScore>;
  for (const label of classes) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    gold.forEach((g, i) => {
      const p = predicted[i];
      if (p === label && g === label) tp += 1;
      else if (p === label) fp += 1;
      else if (g === label) fn += 1;
    });
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    out[label] = { precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0, support: tp + fn, predicted: tp + fp };
  }
  return out;
}

export function macroF1(scores: Record<string, ClassScore>): number {
  const values = Object.values(scores);
  return values.length ? values.reduce((sum, s) => sum + s.f1, 0) / values.length : 0;
}

/** Retire precision with the costly error broken out: a lasting fact retired. */
export function retireScore(gold: Array<"retire" | "keep">, predicted: Array<"retire" | "keep" | null>): {
  precision: number | null; recall: number; wronglyRetired: number; retired: number; shouldRetire: number;
} {
  let tp = 0;
  let wrong = 0;
  gold.forEach((g, i) => {
    if (predicted[i] !== "retire") return;
    if (g === "retire") tp += 1;
    else wrong += 1;
  });
  const shouldRetire = gold.filter((g) => g === "retire").length;
  return { precision: tp + wrong ? tp / (tp + wrong) : null, recall: shouldRetire ? tp / shouldRetire : 0, wronglyRetired: wrong, retired: tp + wrong, shouldRetire };
}

/** Facts whose any-of patterns (case-insensitive regex) appear in the merged text. */
export function factsPreserved(text: string, facts: Array<{ patterns: string[] }>): number {
  return facts.filter((f) => f.patterns.some((p) => new RegExp(p, "i").test(text))).length;
}

/** Share of items whose two runs gave the same primary label (null counts as a label). */
export function agreement<T>(first: T[], second: T[]): number {
  if (first.length === 0) return 0;
  return first.filter((value, i) => value === second[i]).length / first.length;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0;
}
