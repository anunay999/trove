import { GIANT_CONTENT_CHARS } from "./retrievalPolicy.js";
import {
  type GraphEdge,
  type GraphNode,
  type RecallInput,
  recallInputSchema,
  type TextUnit,
} from "./contracts.js";
import {
  matchesMetadataFilter,
  type GraphOperationContext,
  type GraphStore,
  type RecallAtom,
  type RecallCallOptions,
  type RecallEvidence,
  type RecallNode,
  type RecallCitation,
  type RecallResult as GraphCoreRecallResult,
  type RecallTrace,
  type RecallTraceEvent,
  type SourceSummary,
  type ThreadEventRecord,
} from "./graphCore.js";
import { computeLaplaceUtilityPrior, type UtilityCounts } from "./receipts.js";
import { contentTerms, normalizeMatchToken, tokenizeForMatch } from "./queryNormalize.js";
import {
  mmrOrder,
  RERANK_MAX_CANDIDATES,
  rerankCandidates,
  type Reranker,
  toRerankCandidate,
} from "./rerank.js";
import { parseTemporalScope, temporalAffinity, type TemporalScope } from "./temporalScope.js";
import { observe, withTraceAttributes } from "./tracing.js";

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function activationScore(node: GraphNode, nowMs: number): number {
  const recency = node.lastAccessedAt
    ? Math.exp(-Math.max(0, nowMs - Date.parse(node.lastAccessedAt)) / (1000 * 60 * 60 * 168))
    : 0;
  const frequency = Math.min(1, Math.log1p(node.accessCount) / Math.log(101));
  return 0.6 * recency + 0.4 * frequency;
}

/**
 * Weight of the parsed temporal scope in the candidate score. Sized to flip a
 * rank or two among otherwise comparable candidates — a note that was true in
 * the asked-about window beats its neighbour — without outweighing the lexical
 * match itself (0.35 at rank 0), because the parse is a heuristic.
 */
const TEMPORAL_SCOPE_WEIGHT = 0.25;
/** Candidates with no dated evidence either way sit between a hit and a miss. */
const TEMPORAL_NEUTRAL_AFFINITY = 0.5;

/**
 * Reweight — never filter — the ranked candidates by how well each fits the
 * temporal scope parsed out of the query.
 *
 * Filtering was the tempting option and is the wrong one. The parse is
 * heuristic, world time in Trove lives on edges only, and a node carries
 * recorded time that says nothing about when its fact was true; a filter would
 * therefore drop the right note whenever the parse misfired or a fact simply
 * had no dated edge. That is the same class of silent wrongness that got asOf
 * removed from recall: a pack that looks coherent and is not. A boost can only
 * reorder what present-day recall already found, so the worst case is the
 * ranking recall would have produced anyway.
 *
 * The sort is stable and keyed on score alone, so every tie-break the caller's
 * comparator established survives.
 */
function rescoreForTemporalScope<T extends { node: GraphNode; score: number }>(
  scored: T[],
  scope: TemporalScope,
  edges: Iterable<GraphEdge>,
  now: Date,
): T[] {
  const incident = new Map<string, { validFrom: string | null; validUntil: string | null }[]>();
  for (const edge of edges) {
    const validity = { validFrom: edge.validFrom, validUntil: edge.validUntil };
    for (const nodeId of [edge.fromNodeId, edge.toNodeId]) {
      const list = incident.get(nodeId);
      if (list) list.push(validity);
      else incident.set(nodeId, [validity]);
    }
  }
  return scored
    .map((candidate) => {
      const affinity = temporalAffinity(scope, {
        updatedAt: candidate.node.updatedAt,
        eventTime: candidate.node.eventTime ?? null,
        validFrom: candidate.node.validFrom ?? null,
        validUntil: candidate.node.validUntil ?? null,
        edges: incident.get(candidate.node.id) ?? [],
      }, now);
      return { ...candidate, score: candidate.score + TEMPORAL_SCOPE_WEIGHT * (affinity ?? TEMPORAL_NEUTRAL_AFFINITY) };
    })
    .sort((left, right) => right.score - left.score);
}

/**
 * Weights of the hand blend, measured on bench/retrieval-eval (2026-11-28).
 * Before: match rank 0.35, alignment 0.30, activation 0.20, degree 0.15, hop-0
 * 0.15 — the two popularity priors together weighed as much as the best
 * lexical rank, so a busy hub or a much-read note that shared the question's
 * common words took rank 1 on every broad question (0/10 answered at rank 1).
 * Relevance now carries the score; popularity breaks ties.
 */
const BLEND = {
  // On an OR-fallback query the lexical rank orders by term frequency — the
  // signal coverage replaces — so it only breaks ties now.
  matchRank: 0.10,
  coverage: 0.50,
  alignment: 0.20,
  activation: 0.05,
  degree: 0.05,
  directHit: 0.10,
} as const;

/**
 * Weak-match floor on the best direct hit's term coverage. On
 * bench/retrieval-eval (2026-11-28) answerable broad questions bottomed out
 * at 0.50 and unanswerable ones topped out at 0.09; 0.25 sits clear of both.
 */
const WEAK_COVERAGE = 0.25;
/**
 * A semantic hit this close vetoes the weak flag: a note can answer in other
 * words. Borrowed from reconcile's SKIP_DISTANCE, which was calibrated on
 * note-to-note pairs; it is NOT calibrated for question-to-note distance.
 */
const STRONG_SEMANTIC_DISTANCE = 0.45;

/** Body slice term coverage reads: enough for a runbook's opening, bounded on a giant page. */
const COVERAGE_TEXT_CHARS = 4_000;

/**
 * How much of the question each candidate holds: the IDF-weighted share of the
 * question's content terms found in its title, summary and opening body.
 *
 * Rank position alone could not tell a note that matched the question's rare
 * words from one that matched its common ones. "Where are we hitting limits in
 * our agent workflows…" OR-matched every note that said "agent" or "workflow",
 * and those ranked by how often they said it. IDF is taken over the candidate
 * pool — the population recall actually chooses from — so a word every
 * candidate has ("agent") is worth little and a word two have ("limits") a lot.
 * A question term no candidate holds keeps the highest weight: it is either
 * filler or the concept the graph is missing, and the weak-match flag reads
 * exactly that.
 */
export function termCoverage(query: string, nodes: GraphNode[]): Map<string, number> {
  const terms = [...new Set(contentTerms(query).map(normalizeMatchToken))];
  const coverage = new Map<string, number>();
  if (terms.length === 0) {
    for (const node of nodes) coverage.set(node.id, 0);
    return coverage;
  }
  const vocabularies = nodes.map((node) => tokenizeForMatch(
    `${node.title}\n${node.summary ?? ""}\n${(node.content ?? "").slice(0, COVERAGE_TEXT_CHARS)}`,
  ));
  const weights = terms.map((term) => {
    const documentFrequency = vocabularies.filter((vocabulary) => vocabulary.has(term)).length;
    // Lucene's BM25 idf: always positive, and a word half the pool holds is
    // worth a fraction of one that two notes hold.
    return Math.log(1 + (nodes.length - documentFrequency + 0.5) / (documentFrequency + 0.5));
  });
  const total = weights.reduce((left, right) => left + right, 0);
  nodes.forEach((node, index) => {
    const vocabulary = vocabularies[index]!;
    const held = terms.reduce((sum, term, termIndex) => sum + (vocabulary.has(term) ? weights[termIndex]! : 0), 0);
    coverage.set(node.id, total > 0 ? held / total : 0);
  });
  return coverage;
}

/** Cosine distance (0..2; lower = closer) → alignment in [0,1] (higher = closer). */
export function semanticAlignment(distance: number): number {
  return Math.min(1, Math.max(0, 1 - distance));
}

/** Vault-import stubs used to point at sources without storing the body. */
function isPlaceholderContent(content: string | null | undefined): boolean {
  if (!content) return true;
  return content.includes("The source document remains the evidence layer.");
}

/**
 * Soft rank penalty for those pages, applied by BOTH ranking paths — the hand
 * blend and the reranked one. See the note at its second use for why a
 * relevance reranker cannot subsume it.
 */
const GIANT_RANK_PENALTY = 0.12;
function giantContentPenalty(node: GraphNode): number {
  return (node.content?.length ?? 0) > GIANT_CONTENT_CHARS ? GIANT_RANK_PENALTY : 0;
}
/**
 * Weights of the reranked score. Relevance dominates because that is the whole
 * point of paying for a second pass; activation is a prior, not a competitor.
 */
const RERANK_RELEVANCE_WEIGHT = 0.85;
const RERANK_ACTIVATION_WEIGHT = 0.15;
/** Body slice the diversity pass compares. See its use in performRecall. */
const MMR_TEXT_CHARS = 2_000;
/** Hard cap for giant pages in a pack (summary + opening). */
const GIANT_PACK_CHARS = 2_500;
/** Soft cap for a single non-giant hop-0 page so one match doesn't exhaust the budget. */
const PRIMARY_PACK_CHARS = 24_000;
/** Slack for envelope counters whose digits are only known at the end. */
const ENVELOPE_SLACK_CHARS = 24;
/** Below this much room no atom header (title + summary + JSON) fits. */
const MIN_ATOM_ROOM_CHARS = 160;
/** Share of the remaining room a single body may take on the first pass. */
const FIRST_PASS_ROOM_SHARE = 0.5;
/** Leftover room too small to be worth re-rendering a body for. */
const MIN_TOP_UP_CHARS = 48;

/**
 * Render a node for the recall pack.
 * - Primary (hop 0) non-giant pages: full body up to remaining budget / soft cap
 *   so runbooks match Scribe depth.
 * - Giant pages (index, event log): summary + short opening only.
 * - Linked neighbors: short teaser.
 *
 * Returns the rendered context block plus the exact body slice the budgeter
 * chose, so the wire atom can carry that slice (never the untruncated body).
 */
type RenderOptions = {
  primaryMatch?: boolean;
  maxContentChars?: number;
  /** Skip the per-kind caps and take maxContentChars as the only limit (leftover top-up, fidelity trim). */
  ignoreCaps?: boolean;
  supersededByTitle?: string;
  agentInference?: boolean;
  space?: "mine" | "team" | undefined;
};

function renderRecallAtom(
  node: GraphNode,
  hops: number,
  remainingTokens: number,
  options: RenderOptions = {},
): { block: string; body: string; contentTruncated: boolean } {
  const origin = hops === 0 ? "match" : "linked";
  const supersedeMark = options.supersededByTitle ? ` — SUPERSEDED by ${options.supersededByTitle}` : "";
  const inferenceMark = options.agentInference ? " — AGENT INFERENCE" : "";
  const spaceMark = options.space ? ` — ${options.space.toUpperCase()}` : "";
  const factTime = node.eventTime ?? node.validFrom ?? node.updatedAt;
  const dateLabel = node.eventTime || node.validFrom
    ? `dated ${factTime.slice(0, 10)}`
    : `updated ${factTime.slice(0, 10)}`;
  const headerLines = [
    // Anchor each atom in time using world/event time when recorded (falling
    // back to updatedAt so consolidation revisions never overwrite fact dates).
    `## ${node.title} [${node.type}/${origin}] (${node.slug}) — ${dateLabel}${spaceMark}${supersedeMark}${inferenceMark}`,
    node.summary ?? "",
  ].filter(Boolean);
  const header = headerLines.join("\n") + "\n";
  const headerCost = estimateTokens(header);
  const budgetForContent = Math.max(0, remainingTokens - headerCost);

  let body = "";
  const raw = node.content ?? "";
  if (raw && !isPlaceholderContent(raw) && (budgetForContent > 0 || options.ignoreCaps)) {
    const giant = raw.length > GIANT_CONTENT_CHARS;
    let maxChars: number;
    if (options.ignoreCaps) {
      maxChars = raw.length;
    } else if (giant) {
      maxChars = Math.min(raw.length, GIANT_PACK_CHARS, budgetForContent * 4);
    } else if (options.primaryMatch) {
      // Primary lexical hits and fidelity-floor successors get a full-body
      // allocation. The latter preserves current truth without reranking.
      maxChars = Math.min(raw.length, PRIMARY_PACK_CHARS, budgetForContent * 4);
    } else if (hops > 0) {
      maxChars = Math.min(raw.length, 600, budgetForContent * 4);
    } else {
      // Other hop-0 hits: leave room for the primary page + neighbors.
      maxChars = Math.min(raw.length, 4_000, Math.floor(budgetForContent * 4 * 0.35));
    }
    if (options.maxContentChars !== undefined) {
      maxChars = Math.min(maxChars, Math.max(0, options.maxContentChars));
    }
    body = raw.slice(0, Math.max(0, maxChars));
  }

  const hasRealContent = Boolean(raw) && !isPlaceholderContent(raw);
  const contentTruncated = hasRealContent && body.length < raw.length;

  const displayBody = contentTruncated && body ? `${body}\n…` : body;
  const block = displayBody ? `${header}${displayBody}\n` : header;
  return { block, body, contentTruncated };
}

function renderRecallEvidence(unit: TextUnit, maxChars = 1200, source?: SourceSummary): string {
  const text = unit.text.length > maxChars ? `${unit.text.slice(0, maxChars)}\n…` : unit.text;
  if (source) {
    const label = source.uri ? `${source.title} — ${source.uri}` : source.title;
    return `> ${text} [source:${unit.sourceId}] (${label})\n`;
  }
  return `> ${text} [source:${unit.sourceId}]\n`;
}

function renderRecentEvent(event: ThreadEventRecord, maxChars = 500): string {
  const roleLabel = event.toolName ? `${event.role}(${event.toolName})` : event.role;
  const compact = event.content.replace(/\s+/g, " ").trim();
  const body = compact.length > maxChars ? `${compact.slice(0, maxChars)}…` : compact;
  return `- [${event.occurredAt.slice(0, 19)}] ${roleLabel}: ${body}\n`;
}

function resolveMetadataFilter(
  inputMetadata: Record<string, unknown> | undefined,
  optionMetadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!inputMetadata && !optionMetadata) return undefined;
  const merged = { ...optionMetadata, ...inputMetadata };
  const entries = Object.entries(merged).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export type RecallUtilityCounts = Map<string, UtilityCounts>;

export type RecallOptions = Pick<RecallCallOptions, "reservedResponseChars"> & {
  reranker?: Reranker | null;
  rerankTimeoutMs?: number;
  temporalScope?: boolean;
  metadata?: Record<string, unknown>;
  onTrace?: RecallTrace;
  utilityCounts?: RecallUtilityCounts | null;
  loadUtilityCounts?: (
    nodeIds: string[],
  ) => Promise<RecallUtilityCounts | null | undefined> | RecallUtilityCounts | null | undefined;
  sessionId?: string;
  recentEvents?: ThreadEventRecord[];
  loadRecentEvents?: (
    sessionId: string,
  ) => Promise<ThreadEventRecord[] | null | undefined> | ThreadEventRecord[] | null | undefined;
};

export type RecallResult = GraphCoreRecallResult & {
  receiptId?: string;
  replayUrl?: string;
};

export async function performRecall(
  store: GraphStore,
  rawInput: RecallInput,
  context?: GraphOperationContext,
  options: RecallOptions = {},
): Promise<RecallResult> {
  const parsed = recallInputSchema.parse(rawInput);
  // A retriever, and the root of its own trace when an agent calls recall over
  // MCP; a child of `graph-chat` when the panel asked. Same subtree either way,
  // because nesting comes from context rather than from a flag passed in — one
  // instrumentation, both surfaces, and the query is comparable across them.
  return withTraceAttributes(
    {
      ...(context?.ownerId ? { userId: context.ownerId } : {}),
      tags: ["recall"],
    },
    () => observe("recall", {
      asType: "retriever",
      input: { query: parsed.query, tokenBudget: parsed.tokenBudget, depth: parsed.depth },
    }, async (retrieval) => {
      const pack = await performRecallInner(store, parsed, context, options);
      retrieval.update({
        output: {
          atoms: pack.atoms.map((atom) => ({ slug: atom.node.slug, score: atom.score, hops: atom.hops })),
        },
        metadata: {
          atoms: pack.atoms.length,
          spentTokens: pack.spentTokens,
          truncated: pack.truncated,
          ...(pack.temporalScope ? { temporalScope: pack.temporalScope.label } : {}),
        },
      });
      return pack;
    }),
  );
}

async function performRecallInner(
  store: GraphStore,
  // The PARSED input: defaults already applied, so the body keeps reading
  // `input.includeEvidence` as the boolean the schema guarantees.
  input: ReturnType<(typeof recallInputSchema)["parse"]>,
  context?: GraphOperationContext,
  options: RecallOptions = {},
): Promise<RecallResult> {
  // A watcher never breaks the thing it watches: recall must return the same
  // pack whether or not anyone is listening, so a throwing observer is
  // swallowed here rather than failing an interactive read.
  const emit = (event: RecallTraceEvent): void => {
    if (!options.onTrace) return;
    try {
      options.onTrace(event);
    } catch {
      // A trace consumer's problem is not recall's problem.
    }
  };
  // Temporal intent belongs in the question, not in a parameter: recall lost
  // asOf because it reached only the expansion, but "what did we deploy in
  // January" is still a question the graph can answer better than a present-
  // day pack. parseTemporalScope reads the date out of the query text and
  // returns nothing whenever the reading is ambiguous, so a query with no
  // temporal words takes exactly the path it took before.
  const temporal = (options.temporalScope ?? true)
    ? parseTemporalScope(input.query)
    : { scope: null, query: input.query };
  // The lexical arm ANDs every term: a month name that appears in no note
  // empties the result set, and it dilutes the query embedding besides. Search
  // sees the question without its date phrase; ranking below sees the date.
  const searchQuery = temporal.scope && contentTerms(temporal.query).length > 0
    ? temporal.query
    : input.query;
  const activeMetadataFilter = resolveMetadataFilter(input.metadata, options.metadata);
  const search = await store.search({
    query: searchQuery,
    ...(input.types ? { types: input.types } : {}),
    includeTextUnits: input.includeEvidence,
    mode: "hybrid",
    // The seed pool, not the pack size: the budgeter below decides how many of
    // these fit. At 10 the pack was silently narrower than search, and a
    // generous budget could never reach the eleventh hit.
    limit: 50,
    ...(input.maxSemanticDistance !== undefined ? { maxSemanticDistance: input.maxSemanticDistance } : {}),
    ...(activeMetadataFilter ? { metadata: activeMetadataFilter } : {}),
  }, context, { onArm: (arm, nodes) => emit({ stage: "seeds", arm, nodes }) });
  emit({ stage: "fused", nodes: search.nodes });

  const sourceCache: Record<string, SourceSummary> = { ...search.sources };

  const nowMs = Date.now();
  type Candidate = {
    node: GraphNode;
    matchRank: number | null;
    hops: number;
    degree: number;
    distance: number | undefined;
  };
  const candidates = new Map<string, Candidate>();
  search.nodes.forEach((node, index) => {
    candidates.set(node.id, { node, matchRank: index, hops: 0, degree: 0, distance: node.distance });
  });

  const edgePool = new Map<string, GraphEdge>();
  if (input.depth > 0) {
    const seeds = search.nodes.slice(0, 5);
    const expansions = await Promise.all(
      seeds.map((seed) =>
        store.neighborhood({
          nodeId: seed.id,
          depth: input.depth,
          includeExpired: false,
        }, context),
      ),
    );
    let allowedExpandedIds: Set<string> | null = null;
    if (activeMetadataFilter) {
      allowedExpandedIds = new Set<string>();
      const needsSourceCheck: string[] = [];
      const seenExpanded = new Set<string>();
      for (const expansion of expansions) {
        for (const node of expansion.nodes) {
          if (candidates.has(node.id) || seenExpanded.has(node.id)) continue;
          seenExpanded.add(node.id);
          if (matchesMetadataFilter(node.metadata, activeMetadataFilter)) {
            allowedExpandedIds.add(node.id);
          } else {
            needsSourceCheck.push(node.id);
          }
        }
      }
      if (needsSourceCheck.length > 0) {
        let sourceIdsByNode: Map<string, string[]>;
        if (store.evidenceSourceIdsForNodes) {
          sourceIdsByNode = await store.evidenceSourceIdsForNodes(needsSourceCheck, context);
        } else {
          const expandedEvidence = await store.getEvidenceForNodes(needsSourceCheck, context);
          sourceIdsByNode = new Map(
            [...expandedEvidence.entries()].map(([nodeId, units]) => [
              nodeId,
              [...new Set(units.map((unit) => unit.sourceId))],
            ]),
          );
        }
        const missingSourceIds = new Set<string>();
        for (const sourceIds of sourceIdsByNode.values()) {
          for (const sourceId of sourceIds) {
            if (!(sourceId in sourceCache)) missingSourceIds.add(sourceId);
          }
        }
        if (missingSourceIds.size > 0) {
          Object.assign(sourceCache, await store.readSourcesByIds([...missingSourceIds], context));
        }
        for (const nodeId of needsSourceCheck) {
          const sourceIds = sourceIdsByNode.get(nodeId) ?? [];
          if (
            sourceIds.some((sourceId) => {
              const source = sourceCache[sourceId];
              return Boolean(source && matchesMetadataFilter(source.metadata, activeMetadataFilter));
            })
          ) {
            allowedExpandedIds.add(nodeId);
          }
        }
      }
    }
    for (let i = 0; i < seeds.length; i += 1) {
      const seed = seeds[i]!;
      const expansion = expansions[i]!;
      for (const edge of expansion.edges) edgePool.set(edge.id, edge);
      const reached: Array<{ node: GraphNode; hops: number }> = [];
      for (const node of expansion.nodes) {
        if (allowedExpandedIds && !candidates.has(node.id) && !allowedExpandedIds.has(node.id)) {
          continue;
        }
        if (!candidates.has(node.id)) {
          // True BFS depth from the seed: depth-2 neighbors are hops 2.
          const hops = Math.max(1, node.level);
          candidates.set(node.id, {
            node,
            matchRank: null,
            hops,
            degree: 0,
            distance: undefined,
          });
          reached.push({ node, hops });
        }
      }
      // Only what this walk ADDED. A neighbor that was already a seed was not
      // reached by traversal, and a trace that claimed otherwise would light a
      // node for work the expansion did not do.
      if (options.onTrace) emit({ stage: "expanded", seedNodeId: seed.id, nodes: reached });
    }
    if (activeMetadataFilter) {
      for (const [edgeId, edge] of edgePool) {
        if (!candidates.has(edge.fromNodeId) || !candidates.has(edge.toNodeId)) {
          edgePool.delete(edgeId);
        }
      }
    }
  }

  for (const edge of edgePool.values()) {
    const from = candidates.get(edge.fromNodeId);
    if (from) from.degree += 1;
    const to = candidates.get(edge.toNodeId);
    if (to) to.degree += 1;
  }

  const maxDegree = Math.max(1, ...[...candidates.values()].map((candidate) => candidate.degree));
  const knownAlignments = [...candidates.values()]
    .filter((candidate) => candidate.distance !== undefined)
    .map((candidate) => semanticAlignment(candidate.distance as number));
  const neutralAlignment = knownAlignments.length
    ? knownAlignments.reduce((left, right) => left + right, 0) / knownAlignments.length
    : 0.5;
  // Prefer hop-0 (direct matches) over linked neighbors so budget goes to full pages.
  // Soft-penalize giant catalog/log pages so they don't outrank a specific runbook.
  const byScore = (left: Scored, right: Scored): number =>
    right.score - left.score ||
    left.hops - right.hops ||
    // Prefer more specific (shorter) pages when scores tie.
    (left.node.content?.length ?? 0) - (right.node.content?.length ?? 0) ||
    left.node.slug.localeCompare(right.node.slug);
  const utilityCounts =
    options.utilityCounts ??
    (options.loadUtilityCounts && candidates.size > 0
      ? await options.loadUtilityCounts([...candidates.keys()])
      : null) ??
    null;
  const utilityPrior = (nodeId: string): number => {
    if (!utilityCounts) return 0;
    const counts = utilityCounts.get(nodeId);
    if (!counts) return 0;
    return computeLaplaceUtilityPrior(counts.helped, counts.misled);
  };

  type Scored = Candidate & { score: number };
  const coverage = termCoverage(searchQuery, [...candidates.values()].map((candidate) => candidate.node));
  const blended = [...candidates.values()]
    .map((candidate) => {
      const align = candidate.distance !== undefined
        ? semanticAlignment(candidate.distance)
        : neutralAlignment;
      const covered = coverage.get(candidate.node.id) ?? 0;
      return {
        ...candidate,
        score:
          (candidate.matchRank === null ? 0 : BLEND.matchRank / (1 + candidate.matchRank)) +
          BLEND.coverage * covered +
          BLEND.alignment * align +
          // Popularity amplifies relevance, it never stands in for it: a busy
          // hub that holds a quarter of the question gets a quarter of the lift.
          covered * (
            BLEND.activation * activationScore(candidate.node, nowMs) +
            BLEND.degree * (candidate.degree / maxDegree)
          ) +
          (candidate.hops === 0 ? BLEND.directHit : 0) +
          utilityPrior(candidate.node.id) -
          giantContentPenalty(candidate.node),
      };
    })
    .sort(byScore);

  // Reranking (finding 08 / R5). The blend above is seven hand-set constants
  // nobody measured, and bench/FINDINGS.md prices them: Hit@K 100% against
  // precision 23.3%. It stays exactly as it is as the CANDIDATE GENERATOR —
  // RRF fusion plus expansion is cheap, recalls everything, and orders badly —
  // and a reranker reorders its head when one is configured.
  //
  // Head only, and the tail keeps its place behind it. Scores either side of
  // that boundary come from different scales and are deliberately not compared;
  // what packing consumes is the order, not the number.
  const reranker = options.reranker ?? null;
  const rerankHead = blended.slice(0, RERANK_MAX_CANDIDATES);
  const rerankScores = await rerankCandidates(
    reranker,
    {
      query: input.query,
      candidates: rerankHead.map((candidate) => toRerankCandidate(candidate.node)),
    },
    options.rerankTimeoutMs !== undefined ? { timeoutMs: options.rerankTimeoutMs } : {},
  );
  let scored: Scored[] = rerankScores
    ? [
      ...rerankHead
        .map((candidate) => ({
          ...candidate,
          // Two terms, not seven. The reranker already weighs everything match
          // rank, alignment, degree and the hop bonus were proxies for — it
          // reads the candidate against the query instead of guessing from its
          // position in a fused list — so those four go. Two survive:
          //
          // - activation, because it is the one thing a cross-encoder cannot
          //   know: which atoms THIS owner actually works from. Small on
          //   purpose. It breaks ties; it does not overturn relevance.
          // - the giant penalty, because it is not a relevance signal at all.
          //   It is a budget-shape signal: a 12k-char catalog page can be the
          //   most relevant hit and still be the wrong thing to spend a pack
          //   on, and renderRecallAtom truncates it to 2.5k anyway. The
          //   reranker is asked about relevance and answers about relevance,
          //   so it cannot subsume this.
          score:
            RERANK_RELEVANCE_WEIGHT * (rerankScores.get(candidate.node.id) ?? 0) +
            RERANK_ACTIVATION_WEIGHT * activationScore(candidate.node, nowMs) +
            utilityPrior(candidate.node.id) -
            giantContentPenalty(candidate.node),
        }))
        .sort(byScore),
      ...blended.slice(RERANK_MAX_CANDIDATES),
    ]
    : blended;
  // Diversity, over the reranked head only. A reranker is a relevance function
  // and nothing more: shown four restatements of the one fact that answers the
  // query, it scores all four at the top and they take the whole pack, so the
  // budget buys one fact instead of four. MMR spends the slots after the first
  // on atoms that add something. Deliberately not applied to the hand blend —
  // with the flag off, recall is what it was.
  if (rerankScores) {
    const head = mmrOrder(scored.slice(0, RERANK_MAX_CANDIDATES), {
      score: (candidate) => candidate.score,
      // Redundancy is judged on the same text the reader would see. The body
      // slice is bounded for the same reason the reranker's is: term extraction
      // should cost the same on a runbook and on an event log.
      text: (candidate) => [
        candidate.node.title,
        candidate.node.summary ?? "",
        (candidate.node.content ?? "").slice(0, MMR_TEXT_CHARS),
      ].filter(Boolean).join("\n"),
    });
    scored.splice(0, head.length, ...head);
  }

  // Temporal reweight last, so it applies to whichever ranking produced the
  // order above: it is a preference about WHEN a fact was true, orthogonal to
  // how relevant the ranker thinks it is.
  if (temporal.scope) scored = rescoreForTemporalScope(scored, temporal.scope, edgePool.values(), new Date(nowMs));

  // The order everything downstream consumes. Emitted before packing, which is
  // itself several round trips (supersession, batched evidence) — a watcher
  // sees ranking land and then waits for the pack, exactly as recall does.
  if (options.onTrace) {
    emit({
      stage: "ranked",
      reranked: Boolean(rerankScores),
      nodes: scored.map((candidate) => ({ node: candidate.node, score: candidate.score, hops: candidate.hops })),
    });
  }

  // A pack that cannot answer must say so rather than return a confident list.
  const directHits = scored.filter((candidate) => candidate.hops === 0);
  const bestCoverage = Math.max(0, ...directHits.map((candidate) => coverage.get(candidate.node.id) ?? 0));
  const nearestDistance = Math.min(Infinity, ...directHits.map((candidate) => candidate.distance ?? Infinity));
  const weakMatch = directHits.length === 0 || (bestCoverage < WEAK_COVERAGE && nearestDistance > STRONG_SEMANTIC_DISTANCE);

  // The header names the scope so the pack itself says which time it answers
  // about; an agent reading only the context text can then say "as of January".
  const header = `Recall: ${input.query}\n${temporal.scope
    ? `Temporal scope: ${temporal.scope.label} — ranked toward facts true then; use read/neighborhood asOf for exact history.\n`
    : ""}${weakMatch
    ? "Weak match: no note here covers most of this question. Treat these as leads, not answers — the graph may not hold this yet.\n"
    : ""}`;
  const temporalField = temporal.scope
    ? { temporalScope: { ...temporal.scope, applied: "reweight" as const, searchQuery } }
    : {};
  let truncated = false;

  // The budget covers the whole response as the client receives it: compact
  // JSON, tokens estimated as chars/4. Every piece is charged at its exact
  // JSON-escaped length, so `context` (where bodies live) and the structured
  // fields share one budget and nothing is counted twice or left out. Before
  // 2026-11 bodies travelled in context AND atoms[], spend counted one copy,
  // and the MCP layer pretty-printed on top: 1.5-1.7x the budget on the wire.
  const budgetChars = input.tokenBudget * 4 - (options.reservedResponseChars ?? 0);
  const jsonChars = (value: unknown): number => JSON.stringify(value).length;
  /** A context part joined with "\n", inside the context string. */
  const partChars = (block: string): number => jsonChars(`\n${block}`) - 2;
  const leanNode = (node: GraphNode, body: string): RecallNode => input.bodies
    ? { ...node, content: body }
    : {
        id: node.id,
        type: node.type,
        slug: node.slug,
        title: node.title,
        revisionId: node.revisionId,
        updatedAt: node.updatedAt,
        ...(node.eventTime != null ? { eventTime: node.eventTime } : {}),
        ...(node.validFrom != null ? { validFrom: node.validFrom } : {}),
        ...(node.validUntil != null ? { validUntil: node.validUntil } : {}),
      };
  const leanUnit = (unit: TextUnit): RecallEvidence => input.bodies
    ? unit
    : { id: unit.id, sourceId: unit.sourceId, ordinal: unit.ordinal, sectionPath: unit.sectionPath };

  // Two-pass packing: first the best non-giant hop-0 match (full body), then the rest.
  const primary = scored.find(
    (candidate) =>
      candidate.hops === 0 &&
      candidate.matchRank !== null &&
      (candidate.node.content?.length ?? 0) <= GIANT_CONTENT_CHARS &&
      !isPlaceholderContent(candidate.node.content),
  ) ?? scored.find((candidate) => candidate.hops === 0 && candidate.matchRank === 0);
  const ordered = primary
    ? [primary, ...scored.filter((candidate) => candidate.node.id !== primary.node.id)]
    : scored;

  // A node a newer fact supersedes is marked in its header, so the reader
  // prefers the successor instead of weighing two co-equal "truths".
  // Run all independent post-rank metadata lookups in parallel.
  const orderedIds = ordered.map((candidate) => candidate.node.id);
  const effectiveSessionId = input.sessionId ?? options.sessionId;
  const [superseded, teamIds, evidenceByNode, evidenceNodeIds, loadedRecentEvents] = await Promise.all([
    store.supersededBy(orderedIds, context),
    context?.sharedOwnerIds?.length && store.teamNoteIds
      ? store.teamNoteIds(orderedIds, context)
      : Promise.resolve(null),
    orderedIds.length > 0
      ? store.getEvidenceForNodes(orderedIds, context, { query: input.query, perNodeLimit: 5 })
      : Promise.resolve(new Map<string, TextUnit[]>()),
    orderedIds.length > 0
      ? store.evidenceNodeIds(orderedIds, context)
      : Promise.resolve(new Set<string>()),
    options.recentEvents !== undefined
      ? Promise.resolve(options.recentEvents)
      : effectiveSessionId && options.loadRecentEvents
        ? Promise.resolve(options.loadRecentEvents(effectiveSessionId))
        : Promise.resolve(null),
  ]);

  // Transitive `derived_from` leaf source hydration: consolidated reflections
  // and cross-summary patterns link to their contributing summaries/episodes
  // via `derived_from`. Follow up to 2 hops so multi-hop provenance hydrates
  // leaf text_unit citations and sources instead of degrading to AGENT INFERENCE.
  if (input.includeEvidence && orderedIds.length > 0) {
    const derivedAdj = new Map<string, Set<string>>();
    const addDerivedEdge = (fromId: string, toId: string): void => {
      if (fromId === toId) return;
      let targets = derivedAdj.get(fromId);
      if (!targets) {
        targets = new Set<string>();
        derivedAdj.set(fromId, targets);
      }
      targets.add(toId);
    };
    for (const edge of edgePool.values()) {
      if (edge.predicate === "derived_from" && edge.expiredAt === null) {
        addDerivedEdge(edge.fromNodeId, edge.toNodeId);
      }
    }
    const probeIds = orderedIds
      .filter((id) => !evidenceNodeIds.has(id) || derivedAdj.has(id))
      .slice(0, 10);
    if (probeIds.length > 0) {
      const derivedWalks = await Promise.all(
        probeIds.map((nodeId) =>
          store.neighborhood({
            nodeId,
            depth: 2,
            predicates: ["derived_from"],
            includeExpired: false,
          }, context),
        ),
      );
      for (const walk of derivedWalks) {
        for (const edge of walk.edges) {
          if (edge.predicate === "derived_from" && edge.expiredAt === null) {
            addDerivedEdge(edge.fromNodeId, edge.toNodeId);
          }
        }
      }
    }

    const derivedTargetsByRoot = new Map<string, string[]>();
    const allDerivedLeafIds = new Set<string>();
    for (const rootId of orderedIds) {
      const hop1 = derivedAdj.get(rootId);
      if (!hop1 || hop1.size === 0) continue;
      const visited = new Set<string>([rootId]);
      const targets: string[] = [];
      let frontier = [...hop1];
      for (let hop = 0; hop < 2 && frontier.length > 0; hop += 1) {
        const next: string[] = [];
        for (const targetId of frontier) {
          if (visited.has(targetId)) continue;
          visited.add(targetId);
          targets.push(targetId);
          allDerivedLeafIds.add(targetId);
          const deeper = derivedAdj.get(targetId);
          if (deeper) {
            for (const d of deeper) {
              if (!visited.has(d)) next.push(d);
            }
          }
        }
        frontier = next;
      }
      if (targets.length > 0) derivedTargetsByRoot.set(rootId, targets);
    }

    if (allDerivedLeafIds.size > 0) {
      const missingLeafIds = [...allDerivedLeafIds].filter((id) => !evidenceByNode.has(id));
      const [leafEvidenceMap, leafEvidenceIds] = missingLeafIds.length > 0
        ? await Promise.all([
            store.getEvidenceForNodes(missingLeafIds, context, { query: input.query, perNodeLimit: 3 }),
            store.evidenceNodeIds(missingLeafIds, context),
          ])
        : [new Map<string, TextUnit[]>(), new Set<string>()];

      for (const [rootId, targets] of derivedTargetsByRoot) {
        const existingUnits = evidenceByNode.get(rootId) ?? [];
        const seenUnitIds = new Set(existingUnits.map((unit) => unit.id));
        const mergedUnits = [...existingUnits];
        let hasLeafCitation = evidenceNodeIds.has(rootId);

        for (const targetId of targets) {
          if (evidenceNodeIds.has(targetId) || leafEvidenceIds.has(targetId)) {
            hasLeafCitation = true;
          }
          const units = evidenceByNode.get(targetId) ?? leafEvidenceMap.get(targetId) ?? [];
          for (const unit of units) {
            if (seenUnitIds.has(unit.id)) continue;
            seenUnitIds.add(unit.id);
            mergedUnits.push(unit);
            hasLeafCitation = true;
          }
        }
        if (mergedUnits.length > existingUnits.length) {
          evidenceByNode.set(rootId, mergedUnits);
        }
        if (hasLeafCitation) {
          evidenceNodeIds.add(rootId);
        }
      }
    }
  }

  if (input.includeEvidence) {
    const missingSourceIds = new Set<string>();
    for (const units of evidenceByNode.values()) {
      for (const unit of units) {
        if (!(unit.sourceId in sourceCache)) missingSourceIds.add(unit.sourceId);
      }
    }
    for (const unit of search.textUnits) {
      if (!(unit.sourceId in sourceCache)) missingSourceIds.add(unit.sourceId);
    }
    if (missingSourceIds.size > 0) {
      Object.assign(sourceCache, await store.readSourcesByIds([...missingSourceIds], context));
    }
  }
  const spaceOf = (nodeId: string): "mine" | "team" | undefined => (teamIds ? (teamIds.has(nodeId) ? "team" : "mine") : undefined);
  // Supersession is annotation-first, not a ranking signal. Preserve `ordered`
  // exactly, but transfer body fidelity toward an in-pack successor: a stale
  // atom gets at most a linked-note teaser, while its successor is eligible
  // for the full-body slot even when graph traversal found it at hops > 0.
  const candidateIds = new Set(orderedIds);
  const fidelityFloorSuccessorIds = new Set(
    [...superseded.values()]
      .map((entry) => entry.byNodeId)
      .filter((nodeId) => candidateIds.has(nodeId)),
  );

  type Packed = {
    candidate: (typeof ordered)[number];
    rendered: ReturnType<typeof renderRecallAtom>;
    atom: RecallAtom;
    /** Wire chars of the context part and the atom, edges excluded. */
    cost: number;
    options: RenderOptions;
  };
  type PackedEvidence = { block: string; unit: TextUnit; citation: RecallCitation; cost: number };
  type PackedRecentEvent = { line: string; event: ThreadEventRecord };
  const RECENT_EVENTS_HEADER = "## Recent Session Events\n";
  const packed: Packed[] = [];
  const packedById = new Map<string, Packed>();
  const packedEvidence: PackedEvidence[] = [];
  const packedEvidenceIds = new Set<string>();
  const packedRecentEvents: PackedRecentEvent[] = [];
  const citationKeys = new Set<string>();
  const citationKey = (citation: RecallCitation): string => `${citation.nodeId}:${citation.sourceId}:${citation.textUnitId}`;

  // The primary is packed first for budget, but the pack reads in rank order:
  // a summary-only note that outranks it must not be listed below it.
  const rankOf = new Map(scored.map((candidate, index) => [candidate.node.id, index]));
  const build = (): RecallResult => {
    packed.sort((left, right) => (rankOf.get(left.candidate.node.id) ?? 0) - (rankOf.get(right.candidate.node.id) ?? 0));
    const recentBlock = packedRecentEvents.length > 0
      ? [`${RECENT_EVENTS_HEADER}${packedRecentEvents.map((entry) => entry.line).join("")}`]
      : [];
    const context = [
      header,
      ...packed.map((entry) => entry.rendered.block),
      ...packedEvidence.map((entry) => entry.block),
      ...recentBlock,
    ]
      .join("\n").trimEnd();
    const seen = new Set<string>();
    const citations = packedEvidence
      .map((entry) => entry.citation)
      .filter((citation) => {
        const key = citationKey(citation);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    const sources: Record<string, SourceSummary> = {};
    for (const entry of packedEvidence) {
      const sid = entry.unit.sourceId;
      if (sid && sourceCache[sid]) sources[sid] = sourceCache[sid];
    }
    for (const citation of citations) {
      const sid = citation.sourceId;
      if (sid && sourceCache[sid]) sources[sid] = sourceCache[sid];
    }
    return {
      context,
      atoms: packed.map((entry) => entry.atom),
      edges: [...edgePool.values()].filter((edge) => packedById.has(edge.fromNodeId) && packedById.has(edge.toNodeId)),
      evidence: packedEvidence.map((entry) => leanUnit(entry.unit)),
      citations,
      sources,
      tokenBudget: input.tokenBudget,
      spentTokens: input.tokenBudget,
      contextTokens: estimateTokens(context),
      truncated,
      weakMatch,
      ...temporalField,
      ...(packedRecentEvents.length > 0 ? { recentEvents: packedRecentEvents.map((entry) => entry.event) } : {}),
    };
  };

  // The envelope: every fixed key, the header, and slack for counters whose
  // digits are not known yet. Measured, not guessed.
  let wireChars = jsonChars(build()) + ENVELOPE_SLACK_CHARS;
  const roomChars = (): number => budgetChars - wireChars;

  /** Wire chars of the edges a node would close against what is already packed. */
  const marginalEdgeChars = (nodeId: string): number => {
    let chars = 0;
    for (const edge of edgePool.values()) {
      if (edge.fromNodeId !== nodeId && edge.toNodeId !== nodeId) continue;
      const otherEnd = edge.fromNodeId === nodeId ? edge.toNodeId : edge.fromNodeId;
      if (otherEnd === nodeId || packedById.has(otherEnd)) chars += jsonChars(edge) + 1;
    }
    return chars;
  };

  const renderPacked = (
    candidate: (typeof ordered)[number],
    options: RenderOptions,
  ): { rendered: ReturnType<typeof renderRecallAtom>; atom: RecallAtom; cost: number } => {
    const provenance: RecallAtom["provenance"] =
      evidenceNodeIds.has(candidate.node.id) ? "citation" : "agent_inference";
    // Phase 1 offers a body only a share of what is left, so every candidate
    // after it still gets a seat; phase 3 hands the rest back in rank order.
    // A bodies pack carries each body twice, so its share is halved.
    const share = FIRST_PASS_ROOM_SHARE / (input.bodies ? 2 : 1);
    const rendered = renderRecallAtom(candidate.node, candidate.hops, Math.max(0, Math.floor((roomChars() * share) / 4)), {
      ...options,
      ...(provenance === "agent_inference" ? { agentInference: true } : {}),
      space: spaceOf(candidate.node.id),
    });
    const atom: RecallAtom = {
      node: leanNode(candidate.node, rendered.body),
      provenance,
      score: candidate.score,
      hops: candidate.hops,
      tokens: estimateTokens(rendered.block),
      contentTruncated: rendered.contentTruncated,
      ...(spaceOf(candidate.node.id) ? { space: spaceOf(candidate.node.id)! } : {}),
    };
    return { rendered, atom, cost: partChars(rendered.block) + jsonChars(atom) + 1 };
  };

  /**
   * Render within `room` chars, shrinking the body by the measured overflow
   * until it fits, then header-only. Returns null when not even the header fits.
   */
  const fitWithin = (
    candidate: (typeof ordered)[number],
    options: RenderOptions,
    room: number,
  ): ({ options: RenderOptions } & ReturnType<typeof renderPacked>) | null => {
    let attempt = options;
    for (let tries = 0; tries < 6; tries += 1) {
      const result = renderPacked(candidate, attempt);
      if (result.cost <= room) return { ...result, options: attempt };
      if (result.rendered.body.length === 0) return null;
      const over = result.cost - room;
      const nextCap = Math.max(0, result.rendered.body.length - over - 8);
      attempt = { ...attempt, maxContentChars: nextCap < 40 ? 0 : nextCap };
    }
    const headerOnly = renderPacked(candidate, { ...attempt, maxContentChars: 0 });
    return headerOnly.cost <= room ? { ...headerOnly, options: { ...attempt, maxContentChars: 0 } } : null;
  };

  // Phase 1: pack atom bodies/teasers for every candidate in rank order. No
  // per-node store.read — candidates from search/expansion already carry
  // current content, and internal reads must not bump access activation.
  for (const candidate of ordered) {
    // Need room for at least a title + summary.
    if (roomChars() < MIN_ATOM_ROOM_CHARS) {
      truncated = true;
      break;
    }
    const hasInPackSuccessor = superseded.has(candidate.node.id);
    const isPrimary =
      (primary?.node.id === candidate.node.id && !hasInPackSuccessor) ||
      fidelityFloorSuccessorIds.has(candidate.node.id);
    const supersededByTitle = superseded.get(candidate.node.id)?.byTitle;
    const edgeChars = marginalEdgeChars(candidate.node.id);
    const fit = fitWithin(candidate, {
      primaryMatch: isPrimary,
      ...(hasInPackSuccessor ? { maxContentChars: 600 } : {}),
      ...(supersededByTitle ? { supersededByTitle } : {}),
    }, roomChars() - edgeChars);
    if (!fit) {
      truncated = true;
      continue;
    }
    wireChars += fit.cost + edgeChars;
    const entry: Packed = { candidate, rendered: fit.rendered, atom: fit.atom, cost: fit.cost, options: fit.options };
    packed.push(entry);
    packedById.set(candidate.node.id, entry);
  }

  const replacePacked = (entry: Packed, next: { rendered: Packed["rendered"]; atom: RecallAtom; cost: number; options: RenderOptions }): void => {
    wireChars += next.cost - entry.cost;
    entry.rendered = next.rendered;
    entry.atom = next.atom;
    entry.cost = next.cost;
    entry.options = next.options;
  };
  const fullLength = (node: GraphNode): number => (isPlaceholderContent(node.content) ? 0 : (node.content ?? "").length);
  const fidelity = (entry: Packed): number => {
    const full = fullLength(entry.candidate.node);
    return full === 0 ? 1 : entry.rendered.body.length / full;
  };

  // Annotation-first supersession still needs a real fidelity floor. Packing
  // order and rank remain untouched; if both versions made the pack, trim the
  // stale body's achieved fraction to no more than the successor's fraction.
  // This can only return budget, never consume more or promote either atom.
  // Iterate to a fixed point so A→B→C chains are independent of edge/map
  // insertion order. Every change only shortens a stale body, so at most one
  // propagation per packed atom is needed.
  const hasPackedSuccessor = (nodeId: string): boolean => {
    const successor = superseded.get(nodeId);
    return Boolean(successor && packedById.has(successor.byNodeId));
  };
  const enforceFidelityFloor = (): void => {
    for (let pass = 0; pass < packed.length; pass += 1) {
      let changed = false;
      for (const [staleNodeId, successor] of superseded) {
        const stale = packedById.get(staleNodeId);
        const fresh = packedById.get(successor.byNodeId);
        if (!stale || !fresh) continue;
        const successorFidelity = fidelity(fresh);
        if (fidelity(stale) <= successorFidelity) continue;
        const maxContentChars = Math.floor(fullLength(stale.candidate.node) * successorFidelity);
        const options = { ...stale.options, maxContentChars, ignoreCaps: true };
        replacePacked(stale, { ...renderPacked(stale.candidate, options), options });
        truncated = truncated || stale.rendered.contentTruncated;
        changed = true;
      }
      if (!changed) break;
    }
  };
  enforceFidelityFloor();

  // Phase 2: evidence, only after every atom had its body/teaser allocation —
  // one node's citations can no longer crowd out other atoms' bodies. A single
  // batched evidence fetch covers all packed hop-0 nodes (query-ranked, ≤5
  // units per node), followed by leftover search-hit units.
  const packedSourceIds = new Set<string>();
  const unitMatchesMetadata = (unit: TextUnit): boolean => {
    if (!activeMetadataFilter) return true;
    const source = sourceCache[unit.sourceId];
    return Boolean(source && matchesMetadataFilter(source.metadata, activeMetadataFilter));
  };
  const tryPackEvidence = (unit: TextUnit, citation: RecallCitation, maxChars = 1200): boolean => {
    const source = sourceCache[unit.sourceId];
    const block = renderRecallEvidence(unit, maxChars, source);
    const newCitation = !citationKeys.has(citationKey(citation));
    const newSource = Boolean(source && !packedSourceIds.has(unit.sourceId));
    const sourceCost = newSource && source ? jsonChars(unit.sourceId) + 1 + jsonChars(source) + 1 : 0;
    const cost = partChars(block) + jsonChars(leanUnit(unit)) + 1 + (newCitation ? jsonChars(citation) + 1 : 0) + sourceCost;
    if (cost > roomChars()) {
      truncated = true;
      return false;
    }
    wireChars += cost;
    packedEvidence.push({ block, unit, citation, cost });
    packedEvidenceIds.add(unit.id);
    citationKeys.add(citationKey(citation));
    if (newSource) packedSourceIds.add(unit.sourceId);
    return true;
  };

  if (input.includeEvidence) {
    for (const entry of packed) {
      for (const item of evidenceByNode.get(entry.candidate.node.id) ?? []) {
        if (packedEvidenceIds.has(item.id)) continue;
        if (!unitMatchesMetadata(item)) continue;
        const text = item.text.trim();
        if (!text || text === "---") continue;
        if (!tryPackEvidence(item, { nodeId: entry.candidate.node.id, sourceId: item.sourceId, textUnitId: item.id }, 2000)) break;
      }
    }

    for (const unit of search.textUnits) {
      if (packedEvidenceIds.has(unit.id)) continue;
      if (!unitMatchesMetadata(unit)) continue;
      const text = unit.text.trim();
      if (!text || text === "---") continue;
      if (!tryPackEvidence(unit, { nodeId: null, sourceId: unit.sourceId, textUnitId: unit.id })) break;
    }
  }

  // Phase 2b: working-memory tail from live thread events (when provided via
  // options.recentEvents or options.loadRecentEvents for sessionId). Pack from
  // newest backwards so the latest turns always win under a tight budget, then
  // emit them in chronological (seq ascending) order.
  if (loadedRecentEvents && loadedRecentEvents.length > 0) {
    const deduped = new Map<string, ThreadEventRecord>();
    for (const event of loadedRecentEvents) {
      deduped.set(event.id, event);
    }
    const chronological = [...deduped.values()].sort((left, right) => left.seq - right.seq);
    const headerOverhead = partChars(RECENT_EVENTS_HEADER) + `,"recentEvents":[]`.length;
    const selectedNewestFirst: PackedRecentEvent[] = [];
    for (let i = chronological.length - 1; i >= 0; i -= 1) {
      const event = chronological[i]!;
      const line = renderRecentEvent(event);
      const lineChars = jsonChars(line) - 2;
      const itemCost = lineChars + jsonChars(event) + 1 + (selectedNewestFirst.length === 0 ? headerOverhead : 0);
      if (itemCost > roomChars()) {
        truncated = true;
        break;
      }
      wireChars += itemCost;
      selectedNewestFirst.push({ line, event });
    }
    selectedNewestFirst.reverse();
    packedRecentEvents.push(...selectedNewestFirst);
  }

  // Phase 3: leftover budget goes back to cut bodies, in rank order. The
  // per-note caps above exist so one page cannot starve the rest of the pack;
  // once everything has had its seat they have done their job, and a pack that
  // reports truncated with budget still unspent is lying about why. A stale
  // note whose successor is packed stays a teaser — the floor above owns it.
  for (const entry of packed) {
    if (!entry.rendered.contentTruncated || hasPackedSuccessor(entry.candidate.node.id)) continue;
    const room = roomChars();
    if (room < MIN_TOP_UP_CHARS) break;
    const grow = input.bodies ? Math.floor(room / 2) : room;
    const options = { ...entry.options, maxContentChars: entry.rendered.body.length + grow, ignoreCaps: true };
    const fit = fitWithin(entry.candidate, options, entry.cost + room);
    if (fit && fit.rendered.body.length > entry.rendered.body.length) replacePacked(entry, fit);
  }
  enforceFidelityFloor();
  if (packed.some((entry) => entry.rendered.contentTruncated)) truncated = true;

  // Backstop: measure what will actually be sent. The accounting above is
  // exact up to counter digits, so this should never fire; if it does, the
  // least relevant evidence goes first, then oldest working-memory events,
  // then the lowest-ranked atom — never the first one.
  let result = build();
  while (jsonChars({ ...result, spentTokens: input.tokenBudget }) > budgetChars) {
    truncated = true;
    if (packedEvidence.length > 0) {
      packedEvidence.pop();
    } else if (packedRecentEvents.length > 0) {
      packedRecentEvents.shift();
    } else if (packed.length > 1) {
      const dropped = packed.pop();
      if (dropped) packedById.delete(dropped.candidate.node.id);
    } else {
      break;
    }
    result = build();
  }
  result.truncated = truncated;
  result.spentTokens = estimateTokens(JSON.stringify(result));
  // Provenance guard (backlog #9b): only the evidence that survived EVERY cut
  // counts as served — units fetched but dropped by the budget were never
  // shown, and a later citation of them was never "given" to the agent.
  if (result.evidence.length > 0) {
    await store.markTextUnitsServed(result.evidence.map((unit) => unit.id), context);
  }
  return result;
}
