import type { DreamModel } from "./jobs.js";
import { defaultUtilityModel, llmFetch, resolveLlmProvider, type LlmProvider } from "./llmProvider.js";
import { normalizeSkillSlug } from "./graduatedSkills.js";

/** Default hard cap on LLM calls per Hybrid Dream v2 model instance. */
export const DREAM_MODEL_DEFAULT_MAX_CALLS = 18;
const DREAM_LLM_TIMEOUT_MS = 25_000;

export type ConflictClassificationInput = {
  noteTitle: string;
  noteSummary: string;
  sourceExcerpt: string;
};

export type ConflictClassificationResult = {
  verdict: "superseded" | "compatible" | "contradiction";
  confidence: number;
  revisedSummary?: string;
  reason: string;
};

export type SynthesizePatternInput = {
  hubTitle: string;
  notes: Array<{ title: string; summary: string }>;
};

export type SynthesizedPatternDraft = {
  title: string;
  summary: string;
  content: string;
};

export type WriteEntityNarrativeInput = {
  hubTitle: string;
  notes: Array<{ title: string; summary: string; updatedAt: string; eventTime?: string }>;
};

export type DraftSkillInput = {
  title: string;
  notes: Array<{ title: string; summary: string; content: string }>;
};

export type DraftedSkillOutput = {
  slug: string;
  title: string;
  description: string;
  bodyMarkdown: string;
};

/**
 * Structured Stage 2 LLM interface for 2-Stage Hybrid Dream v2.
 *
 * Compatible with `JobHost.dreamModel` (`DreamModel` in `src/jobs.ts`):
 * - Implementations created by `createLlmDreamModel()` satisfy BOTH
 *   `HybridDreamModel` and `DreamModel`.
 * - A bare `DreamModel` (exposing only `complete(...)`) can also be passed to
 *   `performDream()` and is adapted automatically via `adaptDreamModel()`.
 */
export type HybridDreamModel = {
  readonly model?: string;
  /** Optional raw completion hook for compatibility with `JobHost.dreamModel`. */
  complete?: DreamModel["complete"];
  classifyConflict(input: ConflictClassificationInput): Promise<ConflictClassificationResult>;
  synthesizePattern(input: SynthesizePatternInput): Promise<SynthesizedPatternDraft | null>;
  writeEntityNarrative(input: WriteEntityNarrativeInput): Promise<string | null>;
  draftSkill(input: DraftSkillInput): Promise<DraftedSkillOutput | null>;
};

export type LlmDreamModelOptions = {
  /** Hard per-run LLM call budget (default 18). */
  maxCallsPerRun?: number;
  /** Explicit model override; defaults to `defaultUtilityModel(provider)`. */
  model?: string;
  /** Per-call HTTP timeout in milliseconds (default 25000). */
  timeoutMs?: number;
  /** Optional provider override (defaults to `resolveLlmProvider()`). */
  provider?: LlmProvider | null;
};

const VALID_CONFLICT_VERDICTS = new Set<ConflictClassificationResult["verdict"]>([
  "superseded",
  "compatible",
  "contradiction",
]);

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const candidates = [unfenced];
  const braceMatch = /\{[\s\S]*\}/.exec(unfenced);
  if (braceMatch && braceMatch[0] !== unfenced) {
    candidates.push(braceMatch[0]);
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next candidate or fail-open below.
    }
  }
  return null;
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength).trim() : trimmed;
}

export function parseConflictClassification(raw: string): ConflictClassificationResult {
  const parsed = extractJsonObject(raw);
  if (!parsed) {
    return { verdict: "compatible", confidence: 0, reason: "unparseable_dream_model_reply" };
  }
  const rawVerdict = typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
  const verdict: ConflictClassificationResult["verdict"] = VALID_CONFLICT_VERDICTS.has(
    rawVerdict as ConflictClassificationResult["verdict"],
  )
    ? (rawVerdict as ConflictClassificationResult["verdict"])
    : "compatible";
  const numericConfidence = Number(parsed.confidence);
  const confidence = Number.isFinite(numericConfidence)
    ? Math.max(0, Math.min(1, numericConfidence))
    : 0;
  const revisedSummary = cleanText(parsed.revisedSummary ?? parsed.revised_summary, 600) ?? undefined;
  const reason = cleanText(parsed.reason, 500) ?? "classified by dream model";
  return {
    verdict,
    confidence,
    ...(revisedSummary ? { revisedSummary } : {}),
    reason,
  };
}

export function parseSynthesizedPattern(raw: string): SynthesizedPatternDraft | null {
  const parsed = extractJsonObject(raw);
  if (!parsed || parsed.skip === true) return null;
  const title = cleanText(parsed.title, 160);
  const summary = cleanText(parsed.summary, 600);
  const content = cleanText(parsed.content, 6000);
  if (!title || !summary || !content) return null;
  return { title, summary, content };
}

export function parseEntityNarrative(raw: string): string | null {
  const parsed = extractJsonObject(raw);
  if (parsed) {
    if (parsed.skip === true) return null;
    return cleanText(parsed.narrative ?? parsed.markdown ?? parsed.content, 8000);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("{") || trimmed.startsWith("[")) return null;
  return trimmed.length > 8000 ? trimmed.slice(0, 8000).trim() : trimmed;
}

export function parseDraftedSkill(raw: string): DraftedSkillOutput | null {
  const parsed = extractJsonObject(raw);
  if (!parsed || parsed.skip === true) return null;
  const title = cleanText(parsed.title, 160);
  const description = cleanText(parsed.description, 400);
  const bodyMarkdown = cleanText(parsed.bodyMarkdown ?? parsed.body_markdown, 12000);
  if (!title || !description || !bodyMarkdown) return null;
  const rawSlug = cleanText(parsed.slug, 80) ?? title;
  return {
    slug: normalizeSkillSlug(rawSlug),
    title,
    description,
    bodyMarkdown,
  };
}

function buildConflictPrompt(input: ConflictClassificationInput): { system: string; prompt: string } {
  return {
    system:
      "You adjudicate whether a newer source excerpt supersedes, contradicts, or is compatible with an existing memory note. Return strict JSON only.",
    prompt: [
      "Compare the existing memory note against the newer source excerpt.",
      'Return JSON: {"verdict":"superseded"|"compatible"|"contradiction","confidence":0.0-1.0,"revisedSummary":"optional concise updated summary","reason":"brief explanation"}.',
      "- Use `superseded` when the newer source clearly updates or replaces the note's policy, owner, configuration, or value.",
      "- Use `contradiction` when the newer source conflicts with the note without clear chronological replacement.",
      "- Use `compatible` when both can be true together or the excerpt is about a different topic.",
      "",
      `Note title: ${input.noteTitle}`,
      `Note summary: ${input.noteSummary}`,
      `Newer source excerpt: ${input.sourceExcerpt}`,
    ].join("\n"),
  };
}

function buildSynthesizePatternPrompt(input: SynthesizePatternInput): { system: string; prompt: string } {
  const lines = input.notes.slice(0, 12).map((note, idx) => `${idx + 1}. ${note.title}: ${note.summary}`);
  return {
    system:
      "You distill recurring cross-note engineering or operational patterns from related memory notes. Return strict JSON only.",
    prompt: [
      `Hub: ${input.hubTitle}`,
      "Notes:",
      ...lines,
      "",
      "If these notes reveal a concrete reusable rule, convention, or operational pattern, return JSON:",
      '{"title":"short pattern title","summary":"1-2 sentence summary","content":"markdown pattern body with concise rationale and guidance"}',
      'If there is no meaningful shared pattern, return {"skip":true}.',
    ].join("\n"),
  };
}

function buildEntityNarrativePrompt(input: WriteEntityNarrativeInput): { system: string; prompt: string } {
  const lines = input.notes
    .slice(0, 20)
    .map((note) => `- [${(note.eventTime ?? note.updatedAt).slice(0, 10)}] ${note.title}: ${note.summary}`);
  return {
    system:
      "You write crisp, plain-English ELI5 entity overview pages strictly grounded in the provided notes. Never invent facts. Return strict JSON only.",
    prompt: [
      `Write a concise, easy-to-scan ELI5 overview in markdown for "${input.hubTitle}" grounded ONLY in these current notes:`,
      ...lines,
      "",
      'Return JSON: {"narrative":"markdown overview (<= 250 words) with key facts and plain-English takeaways"}',
    ].join("\n"),
  };
}

function buildDraftSkillPrompt(input: DraftSkillInput): { system: string; prompt: string } {
  const lines = input.notes.slice(0, 8).map((note, idx) =>
    `### ${idx + 1}. ${note.title}\nSummary: ${note.summary}\n${note.content ? `Details: ${note.content.slice(0, 800)}` : ""}`.trim(),
  );
  return {
    system:
      "You compile proven, high-utility operational patterns into concise agent SKILL.md playbooks. Return strict JSON only.",
    prompt: [
      `Compile a reusable agent skill playbook for "${input.title}" from these high-utility patterns:`,
      "",
      ...lines,
      "",
      "Return JSON:",
      '{"slug":"kebab-case-skill-slug","title":"Skill Title","description":"1-sentence description of when to use this skill","bodyMarkdown":"# Skill Title\\n\\n## When to use\\n...\\n\\n## Steps\\n..."}',
      'If the notes are too sparse for a concrete procedure, return {"skip":true}.',
    ].join("\n"),
  };
}

export function isHybridDreamModel(model: DreamModel | HybridDreamModel): model is HybridDreamModel {
  return (
    typeof (model as Partial<HybridDreamModel>).classifyConflict === "function"
    && typeof (model as Partial<HybridDreamModel>).synthesizePattern === "function"
    && typeof (model as Partial<HybridDreamModel>).writeEntityNarrative === "function"
    && typeof (model as Partial<HybridDreamModel>).draftSkill === "function"
  );
}

/**
 * Adapt a raw `DreamModel` (`JobHost.dreamModel` from `src/jobs.ts`) into a
 * full `HybridDreamModel` with budget enforcement and fail-open JSON parsing.
 */
export function adaptDreamModel(
  model: DreamModel | HybridDreamModel,
  options?: { maxCallsPerRun?: number },
): HybridDreamModel {
  if (isHybridDreamModel(model)) return model;

  const maxCalls = Math.max(0, Math.trunc(options?.maxCallsPerRun ?? DREAM_MODEL_DEFAULT_MAX_CALLS));
  let callsUsed = 0;

  const callComplete = async (input: {
    system: string;
    prompt: string;
    maxTokens?: number;
    json?: boolean;
  }): Promise<string | null> => {
    if (callsUsed >= maxCalls) return null;
    callsUsed += 1;
    try {
      return await model.complete(input);
    } catch {
      return null;
    }
  };

  return {
    ...(model.model ? { model: model.model } : {}),
    async complete(input) {
      return (await callComplete(input)) ?? "";
    },
    async classifyConflict(input) {
      const { system, prompt } = buildConflictPrompt(input);
      const raw = await callComplete({ system, prompt, maxTokens: 400, json: true });
      if (raw === null) {
        return { verdict: "compatible", confidence: 0, reason: "dream_model_unavailable_or_budget_exhausted" };
      }
      return parseConflictClassification(raw);
    },
    async synthesizePattern(input) {
      const { system, prompt } = buildSynthesizePatternPrompt(input);
      const raw = await callComplete({ system, prompt, maxTokens: 700, json: true });
      return raw === null ? null : parseSynthesizedPattern(raw);
    },
    async writeEntityNarrative(input) {
      const { system, prompt } = buildEntityNarrativePrompt(input);
      const raw = await callComplete({ system, prompt, maxTokens: 700, json: true });
      return raw === null ? null : parseEntityNarrative(raw);
    },
    async draftSkill(input) {
      const { system, prompt } = buildDraftSkillPrompt(input);
      const raw = await callComplete({ system, prompt, maxTokens: 1000, json: true });
      return raw === null ? null : parseDraftedSkill(raw);
    },
  };
}

function createRawLlmDreamCompleter(
  provider: LlmProvider,
  modelId: string,
  timeoutMs: number,
): DreamModel["complete"] {
  return async (input) => {
    try {
      const body: Record<string, unknown> = {
        temperature: 0,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.prompt },
        ],
        ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
        ...(input.json ? { response_format: { type: "json_object" } } : {}),
      };
      const response = await llmFetch(provider, {
        label: "dream",
        model: modelId,
        body,
        timeoutMs,
      });
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content ?? "";
    } catch {
      return "";
    }
  };
}

/**
 * Build a stateless LLM-backed `DreamModel` from the environment using
 * `resolveLlmProvider()`, or return `null` when no LLM provider is configured.
 *
 * Each `performDream()` run adapts this via `adaptDreamModel(..., { maxCallsPerRun })`,
 * giving every dream run its own fresh per-run LLM call budget.
 */
export function createLlmDreamModelFromEnv(): DreamModel | null {
  const provider = resolveLlmProvider();
  if (!provider) return null;
  const modelId = defaultUtilityModel(provider);
  return {
    model: modelId,
    complete: createRawLlmDreamCompleter(provider, modelId, DREAM_LLM_TIMEOUT_MS),
  };
}

/**
 * Create a budgeted LLM-backed `HybridDreamModel` (also satisfying `DreamModel`
 * in `src/jobs.ts`) using Trove's shared `src/llmProvider.ts`.
 *
 * Gracefully returns `null` when no LLM API key/provider is configured.
 * Enforces a hard per-run call budget (`default maxCallsPerRun = 18`) and
 * parses all JSON outputs fail-open so a bad LLM response never crashes a dream.
 */
export function createLlmDreamModel(
  options?: LlmDreamModelOptions,
): (HybridDreamModel & DreamModel) | null {
  const provider = options?.provider !== undefined ? options.provider : resolveLlmProvider();
  if (!provider) return null;

  const modelId = options?.model?.trim() || defaultUtilityModel(provider);
  const maxCalls = Math.max(0, Math.trunc(options?.maxCallsPerRun ?? DREAM_MODEL_DEFAULT_MAX_CALLS));
  const timeoutMs = Math.max(1_000, Math.trunc(options?.timeoutMs ?? DREAM_LLM_TIMEOUT_MS));
  const rawComplete = createRawLlmDreamCompleter(provider, modelId, timeoutMs);
  let callsUsed = 0;

  const complete: DreamModel["complete"] = async (input) => {
    if (callsUsed >= maxCalls) return "";
    callsUsed += 1;
    return rawComplete(input);
  };

  return {
    model: modelId,
    complete,
    async classifyConflict(input) {
      if (callsUsed >= maxCalls) {
        return { verdict: "compatible", confidence: 0, reason: "dream_model_budget_exhausted" };
      }
      const { system, prompt } = buildConflictPrompt(input);
      const raw = await complete({ system, prompt, maxTokens: 400, json: true });
      if (!raw) {
        return { verdict: "compatible", confidence: 0, reason: "dream_model_unavailable" };
      }
      return parseConflictClassification(raw);
    },
    async synthesizePattern(input) {
      if (callsUsed >= maxCalls) return null;
      const { system, prompt } = buildSynthesizePatternPrompt(input);
      const raw = await complete({ system, prompt, maxTokens: 700, json: true });
      return raw ? parseSynthesizedPattern(raw) : null;
    },
    async writeEntityNarrative(input) {
      if (callsUsed >= maxCalls) return null;
      const { system, prompt } = buildEntityNarrativePrompt(input);
      const raw = await complete({ system, prompt, maxTokens: 700, json: true });
      return raw ? parseEntityNarrative(raw) : null;
    },
    async draftSkill(input) {
      if (callsUsed >= maxCalls) return null;
      const { system, prompt } = buildDraftSkillPrompt(input);
      const raw = await complete({ system, prompt, maxTokens: 1000, json: true });
      return raw ? parseDraftedSkill(raw) : null;
    },
  };
}
