import type { CaptureInput, GraphNode, NodeType, TextUnit } from "./contracts.js";
import { sha256, type GraphOperationContext, type GraphStore } from "./graphCore.js";
import { defaultUtilityModel, llmFetch, resolveLlmProvider, type LlmProvider } from "./llmProvider.js";
import { contentTerms } from "./queryNormalize.js";
import { resolveSkillPromptTemplate } from "./skills.js";
import type { ThreadEventRecord, ThreadStore } from "./threadStore.js";
import {
  DEFAULT_MEMORY_STRATEGIES,
  resolveEffectiveWorkspacePolicy,
  resolveWorkspacePolicy,
  type MemoryStrategyConfig,
  type MemoryStrategyKind,
  type WorkspacePolicyStore,
} from "./workspacePolicy.js";

/**
 * Async Declarative Memory Extraction (Stage 1) & Cross-Summary Consolidation
 * (Stage 2 / Dream v3).
 *
 * Stage 1 (`runThreadExtraction`):
 *   raw `thread_event`s -> immutable Layer 1 transcript `source` (`occurredAt`)
 *   -> declarative strategy extraction (`summary`, `semantic_facts`,
 *      `preferences`, `episodes`) with verbatim `text_unit` citations,
 *      bi-temporal bounds, optional TTL (`expiresAt`), and non-destructive
 *      supersession (`new node + supersedes edge`).
 *
 * Stage 2 (`runCrossSummaryConsolidation`):
 *   episodic summaries/episodes -> cross-episode `reflections` (`type: "pattern"`)
 *   with `validFrom = min(child.validFrom)`, `validUntil = max(child.validUntil)`,
 *   `eventTime = max(child.eventTime)`, `consolidatedAt = now()`, `derived_from`
 *   edges to every contributing summary, propagated leaf `sourceId` annotations,
 *   and non-destructive supersession of prior reflections.
 */

const STRATEGY_LLM_TIMEOUT_MS = 25_000;
const EXTRACTION_KINDS = new Set<MemoryStrategyKind>([
  "summary",
  "semantic_facts",
  "preferences",
  "episodes",
]);
const CONSOLIDATION_WATERMARK_SESSION = "__consolidation__";

export type StrategyLlmRequest = {
  system: string;
  prompt: string;
  model?: string;
  maxTokens?: number;
  json?: boolean;
};

/** Optional injectable LLM completer (defaults to `resolveLlmProvider()` + `llmFetch()`). */
export type StrategyLlmCompleter = (input: StrategyLlmRequest) => Promise<string | null>;

export type SpaceByPathResolver = (
  namespacePath: string,
) => Promise<{ spaceId: string; namespacePath?: string; ancestorSpaceIds?: string[] } | null>;

export type RunThreadExtractionOptions = {
  store: GraphStore;
  threadStore: ThreadStore;
  ownerId?: string | null;
  sessionId: string;
  /** Explicit strategies to evaluate. If omitted, resolves from `policyStore` or `DEFAULT_MEMORY_STRATEGIES`. */
  strategies?: readonly MemoryStrategyConfig[];
  policyStore?: WorkspacePolicyStore | null;
  /** Optional hierarchical owner chain (root -> leaf) for effective policy inheritance. */
  ownerChain?: string[];
  /** True when the session explicitly ended (satisfies `trigger.onSessionEnd`). */
  sessionEnded?: boolean;
  /** Bypass trigger thresholds (`minEvents` / `idleSeconds` / `onSessionEnd`). */
  force?: boolean;
  /** Max events to load per extraction run (default 500). */
  maxEvents?: number;
  /** Optional namespace path of the source space (e.g. `"/acme/payments/user-42/"`) for `targetNamespaceTemplate`. */
  namespacePath?: string;
  /** Optional resolver mapping a rendered `targetNamespaceTemplate` path to a target space ID. */
  resolveSpaceByPath?: SpaceByPathResolver | null;
  /** Optional custom skills directory for `skillPromptRef` lookup. */
  skillsDir?: string;
  /** Optional custom LLM completer (`null` forces deterministic offline extraction). */
  llm?: StrategyLlmCompleter | null;
  now?: Date;
};

export type StrategyExtractionReport = {
  strategyName: string;
  kind: MemoryStrategyKind;
  targetOwnerId: string | null;
  eventsConsidered: number;
  usedLlm: boolean;
  skippedReason?: "disabled" | "no_new_events" | "trigger_not_met";
  nodesCreated: Array<{ nodeId: string; slug: string; title: string; supersededNodeId?: string }>;
  duplicatesSkipped: number;
  watermarkSeq: number;
};

export type ThreadExtractionResult = {
  ownerId: string | null;
  sessionId: string;
  transcriptSourceId: string | null;
  eventsProcessed: number;
  markedExtracted: number;
  strategies: StrategyExtractionReport[];
};

export type RunCrossSummaryConsolidationOptions = {
  store: GraphStore;
  threadStore?: ThreadStore | null;
  ownerId?: string | null;
  /** Optional list of source space owner IDs to roll summaries up FROM (e.g. child user spaces). */
  sourceOwnerIds?: string[];
  /** Explicit target owner ID to write synthesized reflections INTO (overrides `ownerId` and template). */
  targetOwnerId?: string | null;
  /** Explicit reflection strategy config. If omitted, resolves from `policyStore` or default reflection strategy. */
  strategy?: MemoryStrategyConfig;
  policyStore?: WorkspacePolicyStore | null;
  ownerChain?: string[];
  namespacePath?: string;
  resolveSpaceByPath?: SpaceByPathResolver | null;
  /** Minimum summary/episode nodes required to synthesize a reflection (defaults to strategy trigger or 2). */
  minSummaries?: number;
  /** Force consolidation even when no new summaries arrived since last watermark (still requires >= 2 summaries). */
  force?: boolean;
  skillsDir?: string;
  llm?: StrategyLlmCompleter | null;
  now?: Date;
};

export type ConsolidatedReflectionRecord = {
  nodeId: string;
  slug: string;
  title: string;
  topic: string;
  derivedFromNodeIds: string[];
  propagatedSourceIds: string[];
  validFrom: string;
  validUntil: string;
  eventTime: string;
  consolidatedAt: string;
  supersededNodeId?: string;
};

export type CrossSummaryConsolidationResult = {
  ownerId: string | null;
  targetOwnerId: string | null;
  strategyName: string;
  summariesEvaluated: number;
  usedLlm: boolean;
  skippedReason?: "disabled" | "insufficient_summaries" | "no_new_summaries";
  reflections: ConsolidatedReflectionRecord[];
};

type ExtractedMemoryDraft = {
  title: string;
  summary: string;
  content: string;
  type: NodeType;
  quote?: string;
  topic?: string;
  tags?: string[];
};

const VALID_EXTRACTED_TYPES = new Set<NodeType>([
  "claim",
  "decision",
  "pattern",
  "task",
  "question",
  "entity",
  "project",
  "domain",
  "person",
  "infrastructure",
]);

/** Built-in prompt templates for each declarative memory strategy kind. */
export function builtInStrategyPrompt(kind: MemoryStrategyKind): string {
  switch (kind) {
    case "summary":
      return [
        "Summarize this conversation session into 1 concise, durable session summary memory.",
        "Focus on what the user asked to accomplish, key decisions reached, tool outcomes, and unresolved next steps.",
        "Quote a verbatim anchor phrase from the transcript so source attribution is preserved.",
      ].join("\n");
    case "semantic_facts":
      return [
        "Extract durable, atomic factual claims and technical decisions stated in this conversation.",
        "Include concrete values (ports, models, architecture choices, owners, constraints, deadlines).",
        "Omit transient small talk. Every extracted fact must cite a verbatim quote from the transcript.",
      ].join("\n");
    case "preferences":
      return [
        "Extract explicit user preferences, working-style rules, formatting habits, and tool/workflow likes or dislikes.",
        "Write each preference as a clear actionable statement with a verbatim quote from the transcript.",
      ].join("\n");
    case "episodes":
      return [
        "Extract a structured episodic memory capturing the chronological arc of this session: goal, actions/tools used, obstacles encountered, and final outcome.",
        "Include a verbatim quote anchoring the episode to the transcript.",
      ].join("\n");
    case "reflections":
      return [
        "Synthesize higher-order cross-session reflections and recurring patterns across these episodic summaries.",
        "Highlight durable lessons, evolving beliefs, recurring bottlenecks, or behavioral trends supported by multiple episodes.",
        "Do not invent facts unsupported by the provided summaries.",
      ].join("\n");
  }
}

/**
 * Resolve the effective prompt text for a declarative strategy:
 * `strategy.promptOverride ?? resolveSkillPromptTemplate(strategy.skillPromptRef) ?? builtInStrategyPrompt(strategy.kind)`.
 */
export function resolveStrategyPrompt(strategy: MemoryStrategyConfig, skillsDir?: string): string {
  if (strategy.promptOverride && strategy.promptOverride.trim().length > 0) {
    return strategy.promptOverride.trim();
  }
  if (strategy.skillPromptRef && strategy.skillPromptRef.trim().length > 0) {
    const skillBody = resolveSkillPromptTemplate(strategy.skillPromptRef, skillsDir);
    if (skillBody) return skillBody;
  }
  return builtInStrategyPrompt(strategy.kind);
}

/**
 * Resolve a `targetNamespaceTemplate` (e.g. `"/{tenant}/{product}/"`) against a
 * source hierarchical namespace path (e.g. `"/acme/payments/user-42/"`).
 *
 * Supports named placeholders `{tenant}` (segment 0), `{org}` (segment 0),
 * `{product}` (segment 1), `{user}` (segment 2), `{parent}` (parent path),
 * and positional `{0}`, `{1}`, `{2}`... Returns `null` if any placeholder
 * cannot be resolved.
 */
export function resolveTargetNamespace(
  template: string,
  sourceNamespacePath?: string | null,
  extraVars?: Record<string, string | undefined>,
): string | null {
  const trimmed = template.trim();
  if (!trimmed) return null;

  const segments = (sourceNamespacePath ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);

  const vars: Record<string, string | undefined> = {
    tenant: segments[0],
    org: segments[0],
    product: segments[1],
    app: segments[1],
    user: segments[2],
    parent: segments.length > 1 ? segments.slice(0, -1).join("/") : undefined,
    ...extraVars,
  };
  for (let i = 0; i < segments.length; i += 1) {
    vars[String(i)] = segments[i];
  }

  let unresolved = false;
  const rendered = trimmed.replace(/\{([a-zA-Z0-9_-]+)\}/g, (_match, key: string) => {
    const val = vars[key];
    if (!val) {
      unresolved = true;
      return "";
    }
    return val;
  });

  if (unresolved) return null;
  const cleanedSegments = rendered
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (cleanedSegments.length === 0) return null;
  return `/${cleanedSegments.join("/")}/`;
}

function createProviderCompleter(provider: LlmProvider): StrategyLlmCompleter {
  return async (input) => {
    const modelId = input.model?.trim() || defaultUtilityModel(provider);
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
        label: "strategy",
        model: modelId,
        body,
        timeoutMs: STRATEGY_LLM_TIMEOUT_MS,
      });
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content?.trim();
      return text && text.length > 0 ? text : null;
    } catch {
      return null;
    }
  };
}

function resolveCompleter(override?: StrategyLlmCompleter | null): StrategyLlmCompleter | null {
  if (override !== undefined) return override;
  const provider = resolveLlmProvider();
  return provider ? createProviderCompleter(provider) : null;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const candidates = [unfenced];
  const braceMatch = /\{[\s\S]*\}/.exec(unfenced);
  if (braceMatch && braceMatch[0] !== unfenced) candidates.push(braceMatch[0]);
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function cleanStr(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trim() : trimmed;
}

function cleanMultiline(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trim() : trimmed;
}

function formatTranscriptForIngest(events: readonly ThreadEventRecord[]): string {
  const sections: string[] = [];
  for (const ev of events) {
    const roleLabel = ev.toolName ? `${ev.role}:${ev.toolName}` : ev.role;
    const actorSuffix = ev.actorId ? ` (${ev.actorId})` : "";
    sections.push(`## Turn #${ev.seq} [${ev.occurredAt}] ${roleLabel}${actorSuffix}\n${ev.content.trim()}`);
  }
  return sections.join("\n\n");
}

function truncateForTokenBudget(text: string, maxTokens?: number): string {
  // Reserve roughly half the token budget for input context (approx 4 chars/token).
  const maxChars = maxTokens ? Math.max(1200, Math.floor(maxTokens * 3)) : 16_000;
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.45);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n\n[... middle turns truncated for token budget ...]\n\n${text.slice(-tail)}`;
}

function defaultNodeTypeForKind(kind: MemoryStrategyKind): NodeType {
  if (kind === "reflections") return "pattern";
  return "claim";
}

function parseExtractedItemsJson(raw: string, kind: MemoryStrategyKind): ExtractedMemoryDraft[] | null {
  const obj = extractJsonObject(raw);
  if (!obj) return null;
  if (obj.skip === true) return [];

  const rawItems = Array.isArray(obj.items)
    ? obj.items
    : typeof obj.title === "string" && typeof obj.summary === "string"
      ? [obj]
      : [];

  const out: ExtractedMemoryDraft[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const title = cleanStr(rec.title, 160);
    const summary = cleanStr(rec.summary, 600);
    if (!title || !summary) continue;
    const content = cleanMultiline(rec.content, 6000) ?? summary;
    const rawType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
    const type: NodeType = VALID_EXTRACTED_TYPES.has(rawType as NodeType)
      ? (rawType as NodeType)
      : defaultNodeTypeForKind(kind);
    const quote = cleanStr(rec.quote, 320) ?? undefined;
    const topic = cleanStr(rec.topic, 80) ?? undefined;
    const tags = Array.isArray(rec.tags)
      ? rec.tags
          .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          .map((t) => t.trim().toLowerCase())
          .slice(0, 8)
      : undefined;
    out.push({
      title,
      summary,
      content,
      type,
      ...(quote ? { quote } : {}),
      ...(topic ? { topic } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
    });
  }
  return out.slice(0, 8);
}

/** Split text into concise candidate sentences for deterministic offline extraction. */
function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.replace(/^[-*•]\s+/, "").trim())
    .filter((s) => s.length >= 12);
}

const PREFERENCE_PATTERN =
  /\b(prefer|prefers|preferred|always|never|don't|do not|avoid|please use|rather use|i like|dislike|stick to|default to|must use|format as)\b/i;

const FACT_PATTERN =
  /\b(is|are|was|were|uses|use|using|runs on|deployed|migrated|switched|decided|set to|port|version|endpoint|database|region|limit|timeout|budget|owner|sla|key|token|postgres|redis|stripe|kubernetes|\d+(?:ms|s|m|h|d|gb|mb|%|x))\b/i;

function firstAnchorQuote(events: readonly ThreadEventRecord[]): string {
  const meaningful =
    events.find((e) => e.role === "user" && e.content.trim().length > 0) ??
    events.find((e) => e.content.trim().length > 0);
  if (!meaningful) return "";
  return meaningful.content.replace(/\s+/g, " ").trim().slice(0, 180);
}

/** Deterministic zero-LLM extraction fallback so offline self-hosters and tests get clean memories. */
function deterministicExtract(
  kind: MemoryStrategyKind,
  sessionId: string,
  events: readonly ThreadEventRecord[],
): ExtractedMemoryDraft[] {
  if (events.length === 0) return [];
  const firstDate = events[0]!.occurredAt.slice(0, 10);
  const userEvents = events.filter((e) => e.role === "user");
  const assistantEvents = events.filter((e) => e.role === "assistant");
  const toolEvents = events.filter((e) => e.role === "tool");

  if (kind === "summary") {
    const firstUser = userEvents[0]?.content.replace(/\s+/g, " ").trim() ?? "";
    const lastAssistant = assistantEvents[assistantEvents.length - 1]?.content.replace(/\s+/g, " ").trim() ?? "";
    const toolsUsed = [...new Set(toolEvents.map((e) => e.toolName).filter((t): t is string => Boolean(t)))];
    const summaryParts: string[] = [];
    if (firstUser) summaryParts.push(`User asked: ${firstUser.slice(0, 180)}`);
    if (toolsUsed.length > 0) summaryParts.push(`Tools used: ${toolsUsed.join(", ")}`);
    if (lastAssistant) summaryParts.push(`Outcome: ${lastAssistant.slice(0, 220)}`);
    if (summaryParts.length === 0) {
      summaryParts.push(`Session ${sessionId} recorded ${events.length} events on ${firstDate}.`);
    }
    const contentLines = [
      `Session \`${sessionId}\` (${events.length} turns, ${events[0]!.occurredAt} to ${events[events.length - 1]!.occurredAt}).`,
      "",
      ...events.slice(0, 12).map((ev) => {
        const label = ev.toolName ? `${ev.role}:${ev.toolName}` : ev.role;
        return `- [${label}] ${ev.content.replace(/\s+/g, " ").trim().slice(0, 220)}`;
      }),
    ];
    return [
      {
        title: `Session ${sessionId} summary (${firstDate})`,
        summary: summaryParts.join(" — ").slice(0, 560),
        content: contentLines.join("\n"),
        type: "claim",
        quote: firstAnchorQuote(events),
        topic: `session:${sessionId}`,
      },
    ];
  }

  if (kind === "episodes") {
    const goal = (userEvents[0]?.content ?? events[0]!.content).replace(/\s+/g, " ").trim().slice(0, 200);
    const outcome = (
      assistantEvents[assistantEvents.length - 1]?.content ??
      events[events.length - 1]!.content
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 220);
    const actions = toolEvents.map((e) => e.toolName ?? "tool").filter(Boolean);
    const uniqueActions = [...new Set(actions)];
    const summary = `Episode (${firstDate}): Goal "${goal.slice(0, 120)}" -> ${
      uniqueActions.length > 0 ? `via ${uniqueActions.join(", ")} -> ` : ""
    }${outcome.slice(0, 180)}`;
    const content = [
      `## Episode: ${sessionId}`,
      `- **Window**: ${events[0]!.occurredAt} → ${events[events.length - 1]!.occurredAt}`,
      `- **Goal**: ${goal}`,
      ...(uniqueActions.length > 0 ? [`- **Tools**: ${uniqueActions.join(", ")}`] : []),
      `- **Outcome**: ${outcome}`,
    ].join("\n");
    return [
      {
        title: `Episode ${sessionId} (${firstDate})`,
        summary: summary.slice(0, 560),
        content,
        type: "claim",
        quote: firstAnchorQuote(events),
        topic: `episode:${sessionId}`,
      },
    ];
  }

  if (kind === "preferences") {
    const drafts: ExtractedMemoryDraft[] = [];
    const seen = new Set<string>();
    for (const ev of userEvents) {
      for (const sentence of splitSentences(ev.content)) {
        if (!PREFERENCE_PATTERN.test(sentence)) continue;
        const normalized = sentence.toLowerCase().replace(/\s+/g, " ");
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        const titleWords = sentence.replace(/[^a-zA-Z0-9\s-]/g, " ").trim().split(/\s+/).slice(0, 8).join(" ");
        drafts.push({
          title: `Preference: ${titleWords}`.slice(0, 120),
          summary: sentence.slice(0, 500),
          content: sentence,
          type: "claim",
          quote: sentence.slice(0, 220),
          topic: "preferences",
        });
        if (drafts.length >= 5) return drafts;
      }
    }
    return drafts;
  }

  if (kind === "semantic_facts") {
    const drafts: ExtractedMemoryDraft[] = [];
    const seen = new Set<string>();
    const factualEvents = events.filter((e) => e.role === "user" || e.role === "assistant");
    for (const ev of factualEvents) {
      for (const sentence of splitSentences(ev.content)) {
        if (sentence.endsWith("?")) continue;
        if (!FACT_PATTERN.test(sentence)) continue;
        const normalized = sentence.toLowerCase().replace(/\s+/g, " ");
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        const titleWords = sentence.replace(/[^a-zA-Z0-9\s._/-]/g, " ").trim().split(/\s+/).slice(0, 8).join(" ");
        drafts.push({
          title: titleWords.slice(0, 120) || `Fact from ${sessionId}`,
          summary: sentence.slice(0, 500),
          content: sentence,
          type: /\b(decided|decision|chose|adopted)\b/i.test(sentence) ? "decision" : "claim",
          quote: sentence.slice(0, 220),
        });
        if (drafts.length >= 5) return drafts;
      }
    }
    return drafts;
  }

  return [];
}

function matchTextUnitForQuote(
  quote: string | undefined,
  summary: string,
  textUnits: readonly TextUnit[],
): { unit: TextUnit; matchedQuote: string } | null {
  if (textUnits.length === 0) return null;
  const cleanQuote = quote?.trim();
  if (cleanQuote) {
    const lowerQuote = cleanQuote.toLowerCase();
    // 1. Exact substring match
    const exact = textUnits.find((unit) => unit.text.toLowerCase().includes(lowerQuote));
    if (exact) return { unit: exact, matchedQuote: cleanQuote };

    // 2. Best lexical term overlap
    const quoteTerms = new Set(contentTerms(cleanQuote));
    if (quoteTerms.size > 0) {
      let best: { unit: TextUnit; score: number } | null = null;
      for (const unit of textUnits) {
        const unitTerms = new Set(contentTerms(unit.text));
        let hits = 0;
        for (const term of quoteTerms) {
          if (unitTerms.has(term)) hits += 1;
        }
        const score = hits / quoteTerms.size;
        if (!best || score > best.score) best = { unit, score };
      }
      if (best && best.score > 0) {
        return { unit: best.unit, matchedQuote: cleanQuote };
      }
    }
  }

  // 3. Term overlap against summary
  const summaryTerms = new Set(contentTerms(summary));
  if (summaryTerms.size > 0) {
    let best: { unit: TextUnit; score: number } | null = null;
    for (const unit of textUnits) {
      const unitTerms = new Set(contentTerms(unit.text));
      let hits = 0;
      for (const term of summaryTerms) {
        if (unitTerms.has(term)) hits += 1;
      }
      const score = hits / summaryTerms.size;
      if (!best || score > best.score) best = { unit, score };
    }
    if (best && best.score > 0) {
      return {
        unit: best.unit,
        matchedQuote: best.unit.text.replace(/\s+/g, " ").trim().slice(0, 180),
      };
    }
  }

  // 4. Fallback to first unit so 100% of extracted nodes remain attributed to the transcript.
  const first = textUnits[0]!;
  return {
    unit: first,
    matchedQuote: first.text.replace(/\s+/g, " ").trim().slice(0, 180),
  };
}

function normalizedText(text: string | null | undefined): string {
  return (text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function termJaccard(a: string, b: string): number {
  const ta = new Set(contentTerms(a));
  const tb = new Set(contentTerms(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const term of ta) {
    if (tb.has(term)) shared += 1;
  }
  return shared / (ta.size + tb.size - shared);
}

function hasContradictoryValue(oldNode: GraphNode, nextTitle: string, nextSummary: string): boolean {
  const oldNorm = normalizedText(oldNode.summary ?? oldNode.content);
  const nextNorm = normalizedText(nextSummary);
  if (!oldNorm || !nextNorm || oldNorm === nextNorm) return false;

  // Same or very similar title with a changed value/statement
  if (normalizedText(oldNode.title) === normalizedText(nextTitle)) return true;
  if (termJaccard(oldNode.title, nextTitle) >= 0.65) return true;

  // Same subject with differing numbers or polarity
  const oldTerms = contentTerms(`${oldNode.title} ${oldNode.summary ?? ""}`);
  const nextTerms = contentTerms(`${nextTitle} ${nextSummary}`);
  const oldNums = new Set(oldTerms.filter((t) => /^\d+$/.test(t)));
  const nextNums = new Set(nextTerms.filter((t) => /^\d+$/.test(t)));
  if (oldNums.size > 0 && nextNums.size > 0) {
    const numChanged =
      [...nextNums].some((n) => !oldNums.has(n)) && [...oldNums].some((n) => !nextNums.has(n));
    if (numChanged && termJaccard(`${oldNode.title} ${oldNode.summary ?? ""}`, `${nextTitle} ${nextSummary}`) >= 0.35) {
      return true;
    }
  }

  return false;
}

async function resolveExtractionStrategies(opts: RunThreadExtractionOptions): Promise<MemoryStrategyConfig[]> {
  if (opts.strategies !== undefined) {
    return [...opts.strategies];
  }
  if (opts.policyStore) {
    const chain =
      opts.ownerChain && opts.ownerChain.length > 0
        ? opts.ownerChain
        : [opts.ownerId ?? ""];
    const effective = await resolveEffectiveWorkspacePolicy(opts.policyStore, chain);
    const resolved = resolveWorkspacePolicy(effective);
    if (resolved.strategies.length > 0) {
      return resolved.strategies;
    }
  }
  return [...DEFAULT_MEMORY_STRATEGIES];
}

function computeExpiresAt(nowMs: number, ttlDays?: number): string | undefined {
  if (typeof ttlDays !== "number" || !Number.isFinite(ttlDays) || ttlDays <= 0) return undefined;
  return new Date(nowMs + ttlDays * 86_400_000).toISOString();
}

function getNodeEventTime(node: GraphNode): string {
  return node.eventTime ?? node.validFrom ?? node.updatedAt;
}

function getNodeValidFrom(node: GraphNode): string {
  return node.validFrom ?? node.eventTime ?? node.updatedAt;
}

function getNodeValidUntil(node: GraphNode): string {
  return node.validUntil ?? node.eventTime ?? node.validFrom ?? node.updatedAt;
}

/**
 * Stage 1 Async Extraction Engine:
 * Reads un-extracted `thread_event`s for `(ownerId, sessionId)` after each
 * strategy's watermark, persists an immutable Layer 1 transcript source, runs
 * enabled extraction strategies (`summary`, `semantic_facts`, `preferences`,
 * `episodes`), writes cited bi-temporal Layer 2 nodes with non-destructive
 * supersession, advances watermarks, and marks events extracted.
 */
export async function runThreadExtraction(opts: RunThreadExtractionOptions): Promise<ThreadExtractionResult> {
  const ownerId = opts.ownerId ?? null;
  const sessionId = opts.sessionId.trim();
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const sourceContext: GraphOperationContext = {
    ...(ownerId ? { ownerId } : {}),
    actorId: "trove-strategy-extractor",
    interfaceId: "strategy",
  };

  const allConfigured = await resolveExtractionStrategies(opts);
  const extractionStrategies = allConfigured.filter((s) => EXTRACTION_KINDS.has(s.kind));
  const reports: StrategyExtractionReport[] = [];

  if (!sessionId || extractionStrategies.length === 0) {
    return {
      ownerId,
      sessionId,
      transcriptSourceId: null,
      eventsProcessed: 0,
      markedExtracted: 0,
      strategies: reports,
    };
  }

  // Load each strategy's watermark for this session
  const enabledStrategies: Array<{ strategy: MemoryStrategyConfig; watermarkSeq: number }> = [];
  for (const strategy of extractionStrategies) {
    if (!strategy.enabled) {
      reports.push({
        strategyName: strategy.name,
        kind: strategy.kind,
        targetOwnerId: ownerId,
        eventsConsidered: 0,
        usedLlm: false,
        skippedReason: "disabled",
        nodesCreated: [],
        duplicatesSkipped: 0,
        watermarkSeq: 0,
      });
      continue;
    }
    const wm = await opts.threadStore.getWatermark(ownerId, strategy.name, sessionId);
    enabledStrategies.push({ strategy, watermarkSeq: wm?.lastSeq ?? 0 });
  }

  if (enabledStrategies.length === 0) {
    return {
      ownerId,
      sessionId,
      transcriptSourceId: null,
      eventsProcessed: 0,
      markedExtracted: 0,
      strategies: reports,
    };
  }

  const lowestWatermark = Math.min(...enabledStrategies.map((entry) => entry.watermarkSeq));
  const limit = Math.max(1, Math.trunc(opts.maxEvents ?? 500));
  const loadedEvents = await opts.threadStore.listEvents(ownerId, sessionId, {
    afterSeq: lowestWatermark,
    limit,
  });

  if (loadedEvents.length === 0) {
    for (const { strategy, watermarkSeq } of enabledStrategies) {
      reports.push({
        strategyName: strategy.name,
        kind: strategy.kind,
        targetOwnerId: ownerId,
        eventsConsidered: 0,
        usedLlm: false,
        skippedReason: "no_new_events",
        nodesCreated: [],
        duplicatesSkipped: 0,
        watermarkSeq,
      });
    }
    return {
      ownerId,
      sessionId,
      transcriptSourceId: null,
      eventsProcessed: 0,
      markedExtracted: 0,
      strategies: reports,
    };
  }

  // Determine which enabled strategies meet their trigger condition
  const eligible: Array<{
    strategy: MemoryStrategyConfig;
    watermarkSeq: number;
    events: ThreadEventRecord[];
  }> = [];

  for (const entry of enabledStrategies) {
    const events = loadedEvents.filter((ev) => ev.seq > entry.watermarkSeq);
    if (events.length === 0) {
      reports.push({
        strategyName: entry.strategy.name,
        kind: entry.strategy.kind,
        targetOwnerId: ownerId,
        eventsConsidered: 0,
        usedLlm: false,
        skippedReason: "no_new_events",
        nodesCreated: [],
        duplicatesSkipped: 0,
        watermarkSeq: entry.watermarkSeq,
      });
      continue;
    }

    const trigger = entry.strategy.trigger;
    const newestEventMs = Date.parse(events[events.length - 1]!.occurredAt);
    const idleElapsedMs = Number.isFinite(newestEventMs) ? nowMs - newestEventMs : 0;
    const triggerMet =
      opts.force === true ||
      events.length >= trigger.minEvents ||
      (opts.sessionEnded === true && trigger.onSessionEnd) ||
      idleElapsedMs >= trigger.idleSeconds * 1000;

    if (!triggerMet) {
      reports.push({
        strategyName: entry.strategy.name,
        kind: entry.strategy.kind,
        targetOwnerId: ownerId,
        eventsConsidered: events.length,
        usedLlm: false,
        skippedReason: "trigger_not_met",
        nodesCreated: [],
        duplicatesSkipped: 0,
        watermarkSeq: entry.watermarkSeq,
      });
      continue;
    }

    eligible.push({ ...entry, events });
  }

  if (eligible.length === 0) {
    return {
      ownerId,
      sessionId,
      transcriptSourceId: null,
      eventsProcessed: 0,
      markedExtracted: 0,
      strategies: reports,
    };
  }

  // Persist one clean immutable Layer 1 transcript source covering all eligible events
  const minEligibleSeq = Math.min(...eligible.map((e) => e.events[0]!.seq));
  const maxEligibleSeq = Math.max(...eligible.map((e) => e.events[e.events.length - 1]!.seq));
  const transcriptEvents = loadedEvents.filter(
    (ev) => ev.seq >= minEligibleSeq && ev.seq <= maxEligibleSeq,
  );
  const transcriptMinTime = transcriptEvents[0]!.occurredAt;
  const transcriptText = formatTranscriptForIngest(transcriptEvents);

  const ingested = await opts.store.ingest(
    {
      kind: "transcript",
      title: `Session ${sessionId} transcript (seq ${minEligibleSeq}-${maxEligibleSeq})`,
      contentText: transcriptText,
      occurredAt: transcriptMinTime,
      metadata: {
        sessionId,
        strategy: "thread_transcript",
        eventSeqRange: [minEligibleSeq, maxEligibleSeq],
        eventCount: transcriptEvents.length,
      },
    },
    sourceContext,
  );

  const completer = resolveCompleter(opts.llm);
  const finalWatermarks = new Map<string, number>();
  for (const { strategy, watermarkSeq } of enabledStrategies) {
    finalWatermarks.set(strategy.name, watermarkSeq);
  }

  for (const { strategy, events } of eligible) {
    const minSeq = events[0]!.seq;
    const maxSeq = events[events.length - 1]!.seq;
    const minEventTime = events[0]!.occurredAt;
    const maxEventTime = events[events.length - 1]!.occurredAt;
    const expiresAt = computeExpiresAt(nowMs, strategy.ttlDays);

    // Optional upward/redirected target namespace resolution
    let targetOwnerId: string | null = ownerId;
    if (strategy.targetNamespaceTemplate && opts.resolveSpaceByPath) {
      const renderedPath = resolveTargetNamespace(strategy.targetNamespaceTemplate, opts.namespacePath);
      if (renderedPath) {
        const resolvedSpace = await opts.resolveSpaceByPath(renderedPath).catch(() => null);
        if (resolvedSpace?.spaceId) {
          targetOwnerId = resolvedSpace.spaceId;
        }
      }
    }
    const targetContext: GraphOperationContext = {
      ...(targetOwnerId ? { ownerId: targetOwnerId } : {}),
      actorId: `trove-strategy:${strategy.name}`,
      interfaceId: "strategy",
    };
    const sameSpace = targetOwnerId === ownerId;

    // Extract structured items via LLM (when configured) or deterministic offline fallback
    let usedLlm = false;
    let drafts: ExtractedMemoryDraft[] | null = null;
    if (completer) {
      const strategyPrompt = resolveStrategyPrompt(strategy, opts.skillsDir);
      const strategyTranscript = truncateForTokenBudget(
        formatTranscriptForIngest(events),
        strategy.maxTokensPerRun,
      );
      const system = [
        strategyPrompt,
        "",
        "Return strict JSON only with shape:",
        '{"items":[{"title":"concise title","summary":"1-2 sentence summary","content":"markdown details","type":"claim|decision|pattern|task|question","quote":"exact verbatim substring from the transcript","topic":"optional short topic key"}]}',
        'If nothing durable should be extracted, return {"items":[]}.',
      ].join("\n");
      const prompt = [
        `Strategy: ${strategy.name} (kind: ${strategy.kind})`,
        `Session: ${sessionId} (seq ${minSeq}-${maxSeq}, ${minEventTime} to ${maxEventTime})`,
        "",
        strategyTranscript,
      ].join("\n");

      const rawReply = await completer({
        system,
        prompt,
        ...(strategy.model ? { model: strategy.model } : {}),
        ...(strategy.maxTokensPerRun ? { maxTokens: strategy.maxTokensPerRun } : { maxTokens: 1500 }),
        json: true,
      });
      if (rawReply !== null) {
        const parsed = parseExtractedItemsJson(rawReply, strategy.kind);
        if (parsed !== null) {
          usedLlm = true;
          drafts = parsed;
        }
      }
    }

    if (drafts === null) {
      drafts = deterministicExtract(strategy.kind, sessionId, events);
    }

    // Load current live non-superseded nodes in target space for dedupe & contradiction checks
    const targetSnapshot = await opts.store.exportGraph(targetContext, {
      includeContent: false,
      includeViews: false,
    });
    const supersededMap = await opts.store.supersededBy(
      targetSnapshot.nodes.map((n) => n.id),
      targetContext,
    );
    const liveTargetNodes = targetSnapshot.nodes.filter(
      (n) => n.type !== "view" && !supersededMap.has(n.id),
    );

    const nodesCreated: StrategyExtractionReport["nodesCreated"] = [];
    let duplicatesSkipped = 0;

    for (const draft of drafts) {
      // Find existing node that is either an exact duplicate or a prior belief to supersede
      let duplicateFound = false;
      let toSupersede: GraphNode | null = null;

      // 1. For incremental summary/episodes of the same session & strategy, supersede prior version
      if (strategy.kind === "summary" || strategy.kind === "episodes") {
        const priorSessionNode = liveTargetNodes.find((existing) => {
          const meta = existing.metadata;
          return meta?.sessionId === sessionId && meta?.strategy === strategy.name;
        });
        if (priorSessionNode) {
          if (normalizedText(priorSessionNode.summary) === normalizedText(draft.summary)) {
            duplicateFound = true;
          } else {
            toSupersede = priorSessionNode;
          }
        }
      }

      // 2. General title/subject contradiction & duplicate check (for semantic_facts / preferences only;
      // session summaries & episodes are strictly scoped to their own sessionId above).
      const isSessionScoped = strategy.kind === "summary" || strategy.kind === "episodes";
      if (!isSessionScoped && !duplicateFound && !toSupersede) {
        const similar = await opts.store.findSimilarTitles(draft.title, 6, targetContext);
        const candidates = new Map<string, GraphNode>();
        for (const hit of similar) {
          if (
            !supersededMap.has(hit.node.id) &&
            hit.node.metadata?.strategyKind !== "summary" &&
            hit.node.metadata?.strategyKind !== "episodes"
          ) {
            candidates.set(hit.node.id, hit.node);
          }
        }
        for (const existing of liveTargetNodes) {
          if (
            existing.metadata?.strategyKind === "summary" ||
            existing.metadata?.strategyKind === "episodes"
          ) {
            continue;
          }
          if (
            normalizedText(existing.title) === normalizedText(draft.title) ||
            termJaccard(existing.title, draft.title) >= 0.65 ||
            (draft.topic && existing.metadata?.topic === draft.topic && existing.metadata?.strategyKind === strategy.kind)
          ) {
            candidates.set(existing.id, existing);
          }
        }

        for (const existing of candidates.values()) {
          if (
            normalizedText(existing.title) === normalizedText(draft.title) &&
            normalizedText(existing.summary) === normalizedText(draft.summary)
          ) {
            duplicateFound = true;
            break;
          }
          if (
            hasContradictoryValue(existing, draft.title, draft.summary) ||
            (draft.topic &&
              existing.metadata?.topic === draft.topic &&
              existing.metadata?.strategyKind === strategy.kind &&
              normalizedText(existing.summary) !== normalizedText(draft.summary))
          ) {
            toSupersede = existing;
            break;
          }
        }
      }

      if (duplicateFound) {
        duplicatesSkipped += 1;
        continue;
      }

      // Verbatim transcript text_unit attribution (100% source attribution when same space)
      const matched = matchTextUnitForQuote(draft.quote, draft.summary, ingested.textUnits);
      const evidence =
        sameSpace && matched
          ? [
              {
                sourceId: ingested.source.id,
                textUnitId: matched.unit.id,
                selector: {
                  quote: matched.matchedQuote,
                  strategy: strategy.name,
                  sessionId,
                },
              },
            ]
          : [];

      const isWindowed = strategy.kind === "summary" || strategy.kind === "episodes";
      const capturePayload: CaptureInput = {
        title: draft.title,
        type: draft.type,
        summary: draft.summary,
        content: draft.content,
        evidence,
        links: [],
        metadata: {
          strategy: strategy.name,
          strategyKind: strategy.kind,
          sessionId,
          eventSeqRange: [minSeq, maxSeq],
          transcriptSourceId: ingested.source.id,
          ...(draft.topic ? { topic: draft.topic } : {}),
          ...(draft.tags ? { tags: draft.tags } : {}),
          ...(!sameSpace && ownerId ? { rolledUpFromOwnerId: ownerId } : {}),
        },
        eventTime: minEventTime,
        validFrom: isWindowed ? minEventTime : maxEventTime,
        ...(isWindowed ? { validUntil: maxEventTime } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };

      const created = await opts.store.capture(capturePayload, targetContext);
      liveTargetNodes.push(created);

      // Non-destructive contradiction/update resolution: new node + supersedes edge (NEVER silent overwrite)
      if (toSupersede) {
        await opts.store.link(
          {
            fromNodeId: created.id,
            toNodeId: toSupersede.id,
            predicate: "supersedes",
            weight: 1,
            validFrom: maxEventTime,
          },
          targetContext,
        );
        supersededMap.set(toSupersede.id, { byNodeId: created.id, byTitle: created.title });
      }

      nodesCreated.push({
        nodeId: created.id,
        slug: created.slug,
        title: created.title,
        ...(toSupersede ? { supersededNodeId: toSupersede.id } : {}),
      });
    }

    const digest = sha256(`${sessionId}:${strategy.name}:${minSeq}:${maxSeq}:${nodesCreated.length}`);
    await opts.threadStore.setWatermark(ownerId, strategy.name, sessionId, {
      lastSeq: maxSeq,
      lastDigest: digest,
    });
    finalWatermarks.set(strategy.name, maxSeq);

    reports.push({
      strategyName: strategy.name,
      kind: strategy.kind,
      targetOwnerId,
      eventsConsidered: events.length,
      usedLlm,
      nodesCreated,
      duplicatesSkipped,
      watermarkSeq: maxSeq,
    });
  }

  // Mark events extracted up to the minimum watermark across all enabled extraction strategies
  // so slower strategies never lose pending events, while once all catch up every event is marked.
  const minAdvancedSeq = Math.min(...finalWatermarks.values());
  const markedExtracted =
    minAdvancedSeq > lowestWatermark
      ? await opts.threadStore.markExtracted(ownerId, sessionId, minAdvancedSeq)
      : 0;

  return {
    ownerId,
    sessionId,
    transcriptSourceId: ingested.source.id,
    eventsProcessed: transcriptEvents.length,
    markedExtracted,
    strategies: reports,
  };
}

function isSummaryOrEpisodeNode(node: GraphNode): boolean {
  if (node.type === "view") return false;
  const meta = node.metadata;
  if (!meta) return false;
  if (meta.strategyKind === "summary" || meta.strategyKind === "episodes") return true;
  if (meta.kind === "summary" || meta.kind === "episode") return true;
  return false;
}

function deriveClusterTopic(nodes: readonly GraphNode[]): string {
  // Prefer shared non-session topic tag, otherwise top recurring content terms
  const termCounts = new Map<string, number>();
  for (const node of nodes) {
    const terms = new Set(contentTerms(`${node.title} ${node.summary ?? ""}`));
    for (const term of terms) {
      if (term === "session" || term === "episode" || term === "summary" || /^\d+$/.test(term)) continue;
      termCounts.set(term, (termCounts.get(term) ?? 0) + 1);
    }
  }
  const ranked = [...termCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([term]) => term);
  if (ranked.length > 0) return ranked.join("-");
  return "general-sessions";
}

function clusterSummaries(nodes: readonly GraphNode[]): Array<{ topic: string; nodes: GraphNode[] }> {
  if (nodes.length === 0) return [];
  if (nodes.length <= 8) {
    const sorted = [...nodes].sort((a, b) => getNodeEventTime(a).localeCompare(getNodeEventTime(b)));
    return [{ topic: deriveClusterTopic(sorted), nodes: sorted }];
  }

  // Group by explicit non-session topic tag if present, else by lexical affinity
  const buckets = new Map<string, GraphNode[]>();
  const ungrouped: GraphNode[] = [];
  for (const node of nodes) {
    const rawTopic = typeof node.metadata?.topic === "string" ? node.metadata.topic.trim() : "";
    if (rawTopic && !rawTopic.startsWith("session:") && !rawTopic.startsWith("episode:")) {
      const list = buckets.get(rawTopic) ?? [];
      list.push(node);
      buckets.set(rawTopic, list);
    } else {
      ungrouped.push(node);
    }
  }

  const clusters: Array<{ topic: string; nodes: GraphNode[] }> = [];
  for (const [topic, list] of buckets.entries()) {
    list.sort((a, b) => getNodeEventTime(a).localeCompare(getNodeEventTime(b)));
    clusters.push({ topic, nodes: list });
  }
  if (ungrouped.length > 0) {
    ungrouped.sort((a, b) => getNodeEventTime(a).localeCompare(getNodeEventTime(b)));
    clusters.push({ topic: deriveClusterTopic(ungrouped), nodes: ungrouped });
  }
  return clusters;
}

function deterministicReflection(
  topic: string,
  summaries: readonly GraphNode[],
  validFrom: string,
  validUntil: string,
): { title: string; summary: string; content: string } {
  const readableTopic = topic.replace(/[-_]+/g, " ");
  const title = `Reflection: ${readableTopic} (${validFrom.slice(0, 10)} to ${validUntil.slice(0, 10)})`;
  const highlights = summaries
    .slice(-5)
    .map((n) => (n.summary ?? n.title).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const summary = `Cross-session reflection across ${summaries.length} episodes (${validFrom.slice(0, 10)} to ${validUntil.slice(0, 10)}): ${highlights.join(" | ").slice(0, 460)}`;
  const contentLines = [
    `# Reflection: ${readableTopic}`,
    "",
    `Synthesized across **${summaries.length}** episodes spanning ${validFrom} to ${validUntil}.`,
    "",
    "## Contributing Episodes",
    ...summaries.map(
      (n) => `- [${getNodeEventTime(n).slice(0, 10)}] **${n.title}**: ${(n.summary ?? "").replace(/\s+/g, " ").trim()}`,
    ),
  ];
  return {
    title: title.slice(0, 160),
    summary: summary.slice(0, 600),
    content: contentLines.join("\n"),
  };
}

async function resolveReflectionStrategy(
  opts: RunCrossSummaryConsolidationOptions,
): Promise<MemoryStrategyConfig> {
  if (opts.strategy) return opts.strategy;
  if (opts.policyStore) {
    const chain =
      opts.ownerChain && opts.ownerChain.length > 0
        ? opts.ownerChain
        : [opts.ownerId ?? ""];
    const effective = await resolveEffectiveWorkspacePolicy(opts.policyStore, chain);
    const resolved = resolveWorkspacePolicy(effective);
    const configured = resolved.strategies.find((s) => s.kind === "reflections");
    if (configured) return configured;
  }
  return (
    DEFAULT_MEMORY_STRATEGIES.find((s) => s.kind === "reflections") ?? {
      name: "cross-session-reflections",
      kind: "reflections",
      enabled: true,
      trigger: { minEvents: 2, idleSeconds: 1800, onSessionEnd: false },
      maxTokensPerRun: 4096,
    }
  );
}

/**
 * Stage 2 Cross-Summary Consolidation Engine (Dream v3):
 * Finds summary/episode nodes created/updated since the `reflections` strategy
 * watermark (optionally rolling up from child spaces into an ancestor namespace),
 * synthesizes cross-episode `pattern` reflections with exact bi-temporal bounds,
 * links `derived_from` edges to every contributing summary AND propagates leaf
 * `sourceId` annotations, and evolves existing reflections non-destructively via
 * `new reflection + supersedes edge` (never mutating prior reflections' `updated_at`).
 */
export async function runCrossSummaryConsolidation(
  opts: RunCrossSummaryConsolidationOptions,
): Promise<CrossSummaryConsolidationResult> {
  const ownerId = opts.ownerId ?? null;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const consolidatedAt = now.toISOString();

  const strategy = await resolveReflectionStrategy(opts);

  // Resolve target space: explicit targetOwnerId > targetNamespaceTemplate > ownerId
  let targetOwnerId: string | null =
    opts.targetOwnerId !== undefined ? opts.targetOwnerId : ownerId;
  if (opts.targetOwnerId === undefined && strategy.targetNamespaceTemplate && opts.resolveSpaceByPath) {
    const renderedPath = resolveTargetNamespace(strategy.targetNamespaceTemplate, opts.namespacePath);
    if (renderedPath) {
      const resolvedSpace = await opts.resolveSpaceByPath(renderedPath).catch(() => null);
      if (resolvedSpace?.spaceId) {
        targetOwnerId = resolvedSpace.spaceId;
      }
    }
  }

  if (!strategy.enabled) {
    return {
      ownerId,
      targetOwnerId,
      strategyName: strategy.name,
      summariesEvaluated: 0,
      usedLlm: false,
      skippedReason: "disabled",
      reflections: [],
    };
  }

  const watermarkOwnerId = targetOwnerId ?? ownerId;
  const watermark = opts.threadStore
    ? await opts.threadStore.getWatermark(watermarkOwnerId, strategy.name, CONSOLIDATION_WATERMARK_SESSION)
    : null;
  const watermarkMs = watermark ? Date.parse(watermark.lastRunAt) : 0;

  // Gather candidate summary/episode nodes across all source spaces
  const sourceOwners: Array<string | null> =
    opts.sourceOwnerIds && opts.sourceOwnerIds.length > 0 ? [...opts.sourceOwnerIds] : [ownerId];

  type SourcedSummary = {
    ownerId: string | null;
    node: GraphNode;
    leafUnits: TextUnit[];
    leafSourceIds: string[];
  };

  const sourcedSummaries: SourcedSummary[] = [];
  const seenSummaryIds = new Set<string>();

  for (const srcOwner of sourceOwners) {
    const srcCtx: GraphOperationContext = {
      ...(srcOwner ? { ownerId: srcOwner } : {}),
      actorId: "trove-consolidation",
      interfaceId: "strategy",
    };
    const snapshot = await opts.store.exportGraph(srcCtx, {
      includeContent: true,
      includeViews: false,
    });
    const supersededMap = await opts.store.supersededBy(
      snapshot.nodes.map((n) => n.id),
      srcCtx,
    );
    const liveSummaries = snapshot.nodes.filter(
      (n) => !supersededMap.has(n.id) && isSummaryOrEpisodeNode(n),
    );
    if (liveSummaries.length === 0) continue;

    const summaryIds = liveSummaries.map((n) => n.id);
    const evidenceMap = await opts.store.getEvidenceForNodes(summaryIds, srcCtx);
    const sourceIdsMap = opts.store.evidenceSourceIdsForNodes
      ? await opts.store.evidenceSourceIdsForNodes(summaryIds, srcCtx)
      : null;

    for (const node of liveSummaries) {
      if (seenSummaryIds.has(node.id)) continue;
      seenSummaryIds.add(node.id);
      const leafUnits = evidenceMap.get(node.id) ?? [];
      const sourceIdSet = new Set<string>(sourceIdsMap?.get(node.id) ?? []);
      for (const unit of leafUnits) sourceIdSet.add(unit.sourceId);
      if (typeof node.metadata?.transcriptSourceId === "string") {
        sourceIdSet.add(node.metadata.transcriptSourceId);
      }
      sourcedSummaries.push({
        ownerId: srcOwner,
        node,
        leafUnits,
        leafSourceIds: [...sourceIdSet],
      });
    }
  }

  const minSummaries = Math.max(2, Math.trunc(opts.minSummaries ?? (opts.force ? 2 : strategy.trigger.minEvents)));
  if (sourcedSummaries.length < minSummaries) {
    return {
      ownerId,
      targetOwnerId,
      strategyName: strategy.name,
      summariesEvaluated: sourcedSummaries.length,
      usedLlm: false,
      skippedReason: "insufficient_summaries",
      reflections: [],
    };
  }

  // Check whether at least one summary is newer than the last consolidation watermark
  if (watermark && !opts.force) {
    const hasNewSinceWatermark = sourcedSummaries.some(({ node }) => {
      const updatedMs = Date.parse(node.updatedAt);
      const eventMs = Date.parse(getNodeEventTime(node));
      return (
        (Number.isFinite(updatedMs) && updatedMs > watermarkMs) ||
        (Number.isFinite(eventMs) && eventMs > watermarkMs)
      );
    });
    const digest = sha256(
      sourcedSummaries
        .map((s) => `${s.node.id}:${s.node.revisionId}`)
        .sort()
        .join("|"),
    );
    if (!hasNewSinceWatermark && watermark.lastDigest === digest) {
      return {
        ownerId,
        targetOwnerId,
        strategyName: strategy.name,
        summariesEvaluated: sourcedSummaries.length,
        usedLlm: false,
        skippedReason: "no_new_summaries",
        reflections: [],
      };
    }
  }

  const targetContext: GraphOperationContext = {
    ...(targetOwnerId ? { ownerId: targetOwnerId } : {}),
    actorId: `trove-consolidation:${strategy.name}`,
    interfaceId: "strategy",
  };
  const nonNullSourceOwners = sourceOwners.filter((id): id is string => Boolean(id) && id !== targetOwnerId);
  const crossSpaceContext: GraphOperationContext = {
    ...targetContext,
    ...(nonNullSourceOwners.length > 0 ? { sharedOwnerIds: nonNullSourceOwners } : {}),
  };

  // Load existing live reflections in target space for non-destructive supersession
  const targetSnapshot = await opts.store.exportGraph(targetContext, {
    includeContent: false,
    includeViews: false,
  });
  const targetSuperseded = await opts.store.supersededBy(
    targetSnapshot.nodes.map((n) => n.id),
    targetContext,
  );
  const existingReflections = targetSnapshot.nodes.filter(
    (n) =>
      n.type === "pattern" &&
      !targetSuperseded.has(n.id) &&
      (n.metadata?.strategyKind === "reflections" || n.metadata?.strategy === strategy.name),
  );

  const byNodeId = new Map(sourcedSummaries.map((s) => [s.node.id, s]));
  const clusters = clusterSummaries(sourcedSummaries.map((s) => s.node));
  const completer = resolveCompleter(opts.llm);
  const expiresAt = computeExpiresAt(nowMs, strategy.ttlDays);

  let usedLlm = false;
  const reflections: ConsolidatedReflectionRecord[] = [];

  for (const cluster of clusters) {
    if (cluster.nodes.length < 2) continue;

    // Exact bi-temporal bounds across contributing summaries
    let minValidFrom = getNodeValidFrom(cluster.nodes[0]!);
    let maxValidUntil = getNodeValidUntil(cluster.nodes[0]!);
    let maxEventTime = getNodeEventTime(cluster.nodes[0]!);
    for (const child of cluster.nodes) {
      const vf = getNodeValidFrom(child);
      const vu = getNodeValidUntil(child);
      const et = getNodeEventTime(child);
      if (Date.parse(vf) < Date.parse(minValidFrom)) minValidFrom = vf;
      if (Date.parse(vu) > Date.parse(maxValidUntil)) maxValidUntil = vu;
      if (Date.parse(et) > Date.parse(maxEventTime)) maxEventTime = et;
    }

    // Collect propagated leaf source/unit evidence
    const propagatedUnits = new Map<string, { sourceId: string; textUnitId: string; sameSpace: boolean }>();
    const propagatedSourceIds = new Set<string>();
    const sameSpaceSourceIds = new Set<string>();

    for (const child of cluster.nodes) {
      const entry = byNodeId.get(child.id);
      if (!entry) continue;
      const isSameSpace = entry.ownerId === targetOwnerId;
      for (const unit of entry.leafUnits) {
        propagatedSourceIds.add(unit.sourceId);
        if (isSameSpace) sameSpaceSourceIds.add(unit.sourceId);
        if (!propagatedUnits.has(unit.id) && propagatedUnits.size < 16) {
          propagatedUnits.set(unit.id, {
            sourceId: unit.sourceId,
            textUnitId: unit.id,
            sameSpace: isSameSpace,
          });
        }
      }
      for (const sid of entry.leafSourceIds) {
        propagatedSourceIds.add(sid);
        if (isSameSpace) sameSpaceSourceIds.add(sid);
      }
    }

    // Synthesize reflection via LLM or deterministic fallback
    let draft: { title: string; summary: string; content: string } | null = null;
    if (completer) {
      const systemPrompt = [
        resolveStrategyPrompt(strategy, opts.skillsDir),
        "",
        "Return strict JSON only:",
        '{"title":"concise reflection title","summary":"1-2 sentence cross-episode takeaway","content":"markdown reflection body"}',
        'If there is no meaningful cross-episode insight, return {"skip":true}.',
      ].join("\n");
      const summaryLines = cluster.nodes.map(
        (n, idx) =>
          `${idx + 1}. [${getNodeEventTime(n).slice(0, 10)}] ${n.title}\nSummary: ${n.summary ?? ""}${
            n.content ? `\nDetails: ${n.content.slice(0, 600)}` : ""
          }`,
      );
      const userPrompt = truncateForTokenBudget(
        [`Topic: ${cluster.topic}`, `Episodes (${cluster.nodes.length}):`, "", ...summaryLines].join("\n"),
        strategy.maxTokensPerRun,
      );
      const rawReply = await completer({
        system: systemPrompt,
        prompt: userPrompt,
        ...(strategy.model ? { model: strategy.model } : {}),
        ...(strategy.maxTokensPerRun ? { maxTokens: strategy.maxTokensPerRun } : { maxTokens: 1500 }),
        json: true,
      });
      if (rawReply !== null) {
        const parsedObj = extractJsonObject(rawReply);
        if (parsedObj?.skip === true) {
          usedLlm = true;
          continue;
        }
        const title = parsedObj ? cleanStr(parsedObj.title, 160) : null;
        const summary = parsedObj ? cleanStr(parsedObj.summary, 600) : null;
        const content = parsedObj ? cleanMultiline(parsedObj.content, 6000) ?? summary : null;
        if (title && summary && content) {
          usedLlm = true;
          draft = { title, summary, content };
        }
      }
    }

    if (!draft) {
      draft = deterministicReflection(cluster.topic, cluster.nodes, minValidFrom, maxValidUntil);
    }

    // Check for prior reflection for the same topic/scope -> evolve via NEW node + supersedes edge
    const clusterNodeIdSet = new Set(cluster.nodes.map((n) => n.id));
    const priorReflection = existingReflections.find((existing) => {
      if (targetSuperseded.has(existing.id)) return false;
      if (existing.metadata?.reflectionTopic === cluster.topic) return true;
      if (termJaccard(existing.title, draft.title) >= 0.65) return true;
      if (Array.isArray(existing.metadata?.derivedFromNodeIds) && existing.metadata.derivedFromNodeIds.length > 0) {
        const priorIds = existing.metadata.derivedFromNodeIds.filter((id): id is string => typeof id === "string");
        const overlap = priorIds.filter((id) => clusterNodeIdSet.has(id)).length;
        if (overlap >= Math.ceil(priorIds.length / 2) && overlap >= 2) return true;
      }
      return false;
    });
    if (
      priorReflection &&
      normalizedText(priorReflection.summary) === normalizedText(draft.summary) &&
      Array.isArray(priorReflection.metadata?.derivedFromNodeIds) &&
      priorReflection.metadata.derivedFromNodeIds.length === cluster.nodes.length
    ) {
      continue;
    }

    // Direct evidence refs that live in the target space (guaranteed FK/owner-scope valid)
    const directEvidence: CaptureInput["evidence"] = [];
    const seenDirectSources = new Set<string>();
    for (const unitRef of propagatedUnits.values()) {
      if (!unitRef.sameSpace) continue;
      seenDirectSources.add(unitRef.sourceId);
      directEvidence.push({
        sourceId: unitRef.sourceId,
        textUnitId: unitRef.textUnitId,
        selector: {
          via: "cross_summary_consolidation",
          strategy: strategy.name,
          topic: cluster.topic,
        },
      });
    }
    for (const sid of sameSpaceSourceIds) {
      if (seenDirectSources.has(sid) || directEvidence.length >= 16) continue;
      directEvidence.push({
        sourceId: sid,
        selector: {
          via: "cross_summary_consolidation",
          strategy: strategy.name,
          topic: cluster.topic,
        },
      });
    }

    const derivedFromNodeIds = cluster.nodes.map((n) => n.id);
    const allLeafSourceIds = [...propagatedSourceIds];

    const created = await opts.store.capture(
      {
        title: draft.title,
        type: "pattern",
        summary: draft.summary,
        content: draft.content,
        evidence: directEvidence,
        links: [],
        metadata: {
          strategy: strategy.name,
          strategyKind: "reflections",
          reflectionTopic: cluster.topic,
          derivedFromNodeIds,
          derivedFromSourceIds: allLeafSourceIds,
          ...(nonNullSourceOwners.length > 0 ? { rolledUpFromOwnerIds: nonNullSourceOwners } : {}),
        },
        validFrom: minValidFrom,
        validUntil: maxValidUntil,
        eventTime: maxEventTime,
        consolidatedAt,
        ...(expiresAt ? { expiresAt } : {}),
      },
      targetContext,
    );

    // Attach `derived_from` edges to every contributing summary/episode node
    for (const child of cluster.nodes) {
      const entry = byNodeId.get(child.id);
      const linkCtx = entry?.ownerId === targetOwnerId ? targetContext : crossSpaceContext;
      try {
        await opts.store.link(
          {
            fromNodeId: created.id,
            toNodeId: child.id,
            predicate: "derived_from",
            weight: 1,
            validFrom: minValidFrom,
          },
          linkCtx,
        );
      } catch {
        // Fail-open when rolling up across strictly isolated spaces without cross-space edge FKs.
      }
    }

    // For cross-space upward rollups, also propagate leaf source annotations fail-open
    if (nonNullSourceOwners.length > 0) {
      let attached = 0;
      for (const unitRef of propagatedUnits.values()) {
        if (unitRef.sameSpace || attached >= 12) continue;
        try {
          await opts.store.annotate(
            {
              motivation: "supports",
              nodeId: created.id,
              sourceId: unitRef.sourceId,
              textUnitId: unitRef.textUnitId,
              body: {
                via: "cross_summary_consolidation",
                strategy: strategy.name,
                topic: cluster.topic,
              },
              selector: {},
            },
            crossSpaceContext,
          );
          attached += 1;
        } catch {
          // Fail-open if target space cannot directly annotate child-space text units.
        }
      }
    }

    // Non-destructive evolution: supersede prior reflection without mutating its `updated_at`
    if (priorReflection) {
      await opts.store.link(
        {
          fromNodeId: created.id,
          toNodeId: priorReflection.id,
          predicate: "supersedes",
          weight: 1,
          validFrom: maxEventTime,
        },
        targetContext,
      );
      targetSuperseded.set(priorReflection.id, { byNodeId: created.id, byTitle: created.title });
    }
    existingReflections.push(created);

    reflections.push({
      nodeId: created.id,
      slug: created.slug,
      title: created.title,
      topic: cluster.topic,
      derivedFromNodeIds,
      propagatedSourceIds: allLeafSourceIds,
      validFrom: minValidFrom,
      validUntil: maxValidUntil,
      eventTime: maxEventTime,
      consolidatedAt,
      ...(priorReflection ? { supersededNodeId: priorReflection.id } : {}),
    });
  }

  // Advance consolidation watermark
  if (opts.threadStore) {
    const digest = sha256(
      sourcedSummaries
        .map((s) => `${s.node.id}:${s.node.revisionId}`)
        .sort()
        .join("|"),
    );
    await opts.threadStore.setWatermark(watermarkOwnerId, strategy.name, CONSOLIDATION_WATERMARK_SESSION, {
      lastSeq: (watermark?.lastSeq ?? 0) + 1,
      lastDigest: digest,
    });
  }

  return {
    ownerId,
    targetOwnerId,
    strategyName: strategy.name,
    summariesEvaluated: sourcedSummaries.length,
    usedLlm,
    reflections,
  };
}
