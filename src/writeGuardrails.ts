import type { GraphEdge, GraphNode } from "./contracts.js";
import type { GraphSnapshot } from "./graphCore.js";
import { contentTerms, normalizeMatchToken } from "./queryNormalize.js";
import { GIANT_CONTENT_CHARS } from "./retrievalPolicy.js";
import type { ResolvedWorkspacePolicy } from "./workspacePolicy.js";

/**
 * Pure, deterministic, zero-LLM write-time guardrails ("make creating a bad
 * graph hard"). Every check here is synchronous, additive, and non-blocking:
 * writes still land, while structured warnings and a 0..1 quality scorecard
 * give agents a single concrete repair when a note is unlinked, uncited,
 * oversized, or near-duplicate.
 */

export { GIANT_CONTENT_CHARS };

/** Anchor node types that facts cluster around. Matches memoryIndex.ts / briefing.ts. */
export const HUB_TYPES: ReadonlySet<GraphNode["type"]> = new Set([
  "entity",
  "project",
  "domain",
  "person",
  "infrastructure",
  "community",
]);

/** Fact/leaf node types that should attach to hubs rather than float as orphans. */
export const FACT_TYPES: ReadonlySet<GraphNode["type"]> = new Set([
  "claim",
  "decision",
  "pattern",
  "task",
  "question",
]);

/** Fact types that require either source evidence or explicit `inferred: true`. */
export const CITED_FACT_TYPES: ReadonlySet<GraphNode["type"]> = new Set([
  "claim",
  "decision",
  "pattern",
]);

/** Compact canonical predicate vocabulary suggested by connect hygiene (open, never blocking). */
export const CANONICAL_PREDICATES = [
  "part_of",
  "relates_to",
  "supersedes",
  "depends_on",
  "decided_for",
  "contradicts",
  "solves",
  "backed_by",
  "enforces",
  "owns",
  "uses",
  "derived_from",
  "mentions",
] as const;

export const CANONICAL_PREDICATE_SET: ReadonlySet<string> = new Set(CANONICAL_PREDICATES);

/** Similarity thresholds for actionable duplicate/supersession nudges. */
export const DUPLICATE_MIN_TITLE_SIMILARITY = 0.65;
export const DUPLICATE_MAX_SEMANTIC_DISTANCE = 0.30;

export const UNCITED_CLAIM_HINT =
  "Attach evidence [{ quote }] from a served source span, or pass inferred: true for an ungrounded synthesis.";

export type SuggestedHub = {
  slug: string;
  title: string;
  type: GraphNode["type"];
  degree: number;
};

export type OrphanWarning = {
  message: string;
  suggestedHubs: SuggestedHub[];
};

export type DuplicateWarning = {
  slug: string;
  title: string;
  hint: string;
};

export type OversizedAtomWarning = {
  chars: number;
  limit: number;
  hint: string;
};

export type UncitedClaimWarning = {
  hint: string;
};

export type RememberQuality = {
  score: number;
  checks: {
    linked: boolean;
    cited: boolean;
    atomic: boolean;
    unique: boolean;
  };
  hint?: string;
};

export type SupersededTargetWarning = {
  targetSlug: string;
  replacedBySlug: string;
  replacedByTitle: string;
  hint: string;
};

export type SimilarCandidate = {
  nodeId: string;
  slug: string;
  title: string;
  score: number;
  match?: "title" | "meaning" | undefined;
  /** Optional cosine distance (0..2, lower = closer) when known directly. */
  distance?: number | undefined;
};

export type RememberGuardrailsInput = {
  action: "created" | "updated";
  node: Pick<GraphNode, "id" | "type" | "slug" | "title" | "summary" | "content">;
  /** Resulting active edge count attached to this node after the write. */
  edgeCount: number;
  /** True when the node has at least one attached evidence citation (new or carried from prior revision). */
  hasEvidence: boolean;
  /** Explicit caller flag acknowledging an ungrounded synthesis. */
  inferred?: boolean | undefined;
  /** Near-match candidates surfaced by dedupe lookup. */
  similar: SimilarCandidate[];
  /** Candidate hubs in the workspace (computed from snapshot when relevant). */
  suggestedHubs?: SuggestedHub[] | undefined;
  /** True when at least one suggested hub matched this note lexically (title/summary overlap > 0). */
  hasLexicalHubMatch?: boolean | undefined;
  /** Optional domain kind (`metadata.kind`) for policy kind-rule lookup. */
  kind?: string | undefined;
  /** Optional resolved Living Workspace Policy for anchors, kind defaults, and citation norms. */
  policy?: ResolvedWorkspacePolicy | undefined;
};

export type RememberGuardrailsResult = {
  orphanWarning?: OrphanWarning;
  /**
   * True when an orphan warning should also mark the write `complete: false`
   * (either a suggested hub matched this note lexically, or the workspace
   * already has established hubs with degree > 0). Keeps unseeded/seed-only
   * cold-start stores backwards-compatible while still surfacing suggestions.
   */
  orphanIncomplete: boolean;
  duplicateWarning?: DuplicateWarning;
  oversizedAtom?: OversizedAtomWarning;
  uncitedClaim?: UncitedClaimWarning;
  quality: RememberQuality;
};

export type ConnectGuardrailsInput = {
  predicate: string;
  fromDegree: number;
  toDegree: number;
  supersededTarget?: {
    targetSlug: string;
    replacedBySlug: string;
    replacedByTitle: string;
  } | null;
  /** Optional resolved Living Workspace Policy for custom predicates and predicateAliases. */
  policy?: ResolvedWorkspacePolicy | undefined;
};

export type ConnectGuardrailsResult = {
  fromDegree: number;
  toDegree: number;
  supersededTargetWarning?: SupersededTargetWarning;
  predicateHint?: string;
  /** Present when `policy.predicateAliases` maps `predicate` to a canonical target. */
  normalizedPredicate?: string;
};

/**
 * Character trigram Jaccard similarity (matching Postgres pg_trgm spirit) so
 * both in-memory and Postgres stores reliably detect near-duplicate titles.
 */
export function trigramSimilarity(left: string, right: string): number {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const a = norm(left);
  const b = norm(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const trigrams = (value: string): Set<string> => {
    const padded = `  ${value} `;
    const out = new Set<string>();
    for (let i = 0; i <= padded.length - 3; i += 1) {
      out.add(padded.slice(i, i + 3));
    }
    return out;
  };
  const setA = trigrams(a);
  const setB = trigrams(b);
  let shared = 0;
  for (const gram of setA) {
    if (setB.has(gram)) shared += 1;
  }
  const union = setA.size + setB.size - shared;
  return union > 0 ? shared / union : 0;
}

/**
 * Rank existing workspace hubs by lexical/token overlap against `queryText`,
 * falling back to top-degree hubs when overlap ties or is zero. Excludes
 * superseded hubs and an optional `excludeNodeId`. Returns `[]` when the
 * workspace has no live hubs yet.
 */
export function rankHubSuggestions(
  snapshot: Pick<GraphSnapshot, "nodes" | "edges">,
  queryText: string,
  options: {
    excludeNodeId?: string;
    limit?: number;
    policy?: ResolvedWorkspacePolicy | undefined;
    kind?: string | undefined;
  } = {},
): Array<{ hub: SuggestedHub; overlap: number }> {
  const limit = Math.max(1, options.limit ?? 3);
  const liveById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) {
    liveById.set(node.id, node);
  }

  const activeEdges = snapshot.edges.filter(
    (edge) => edge.expiredAt === null && liveById.has(edge.fromNodeId) && liveById.has(edge.toNodeId),
  );

  const degree = new Map<string, number>();
  const superseded = new Set<string>();
  for (const edge of activeEdges) {
    degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
    degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
    if (edge.predicate === "supersedes") {
      const target = liveById.get(edge.toNodeId);
      if (target && Date.parse(edge.recordedAt) >= Date.parse(target.updatedAt)) {
        superseded.add(target.id);
      }
    }
  }

  const hubs = snapshot.nodes.filter(
    (node) =>
      HUB_TYPES.has(node.type) &&
      node.id !== options.excludeNodeId &&
      !superseded.has(node.id),
  );
  if (hubs.length === 0) return [];

  const policy = options.policy;
  const kindSpec = options.kind && policy ? policy.kinds[options.kind.trim()] : undefined;
  const defaultHubSlug = kindSpec?.defaultHub;
  const anchorSet = policy?.anchorSet;

  const queryTerms = new Set(contentTerms(queryText).map(normalizeMatchToken));

  const ranked = hubs.map((hub) => {
    let overlap = 0;
    if (queryTerms.size > 0) {
      const titleTerms = new Set(contentTerms(hub.title).map(normalizeMatchToken));
      const allTerms = new Set(contentTerms(`${hub.title} ${hub.summary ?? ""}`).map(normalizeMatchToken));
      let titleHits = 0;
      let totalHits = 0;
      for (const term of queryTerms) {
        if (titleTerms.has(term)) titleHits += 1;
        if (allTerms.has(term)) totalHits += 1;
      }
      const summaryOnlyHits = totalHits - titleHits;
      overlap = (titleHits * 2 + summaryOnlyHits) / (queryTerms.size * 2);
    }
    const isDefaultHub = defaultHubSlug !== undefined && hub.slug === defaultHubSlug ? 1 : 0;
    const isAnchor = anchorSet?.has(hub.slug) ? 1 : 0;
    return {
      hub,
      overlap,
      isDefaultHub,
      isAnchor,
      effectiveScore: overlap + isAnchor * 0.25,
      degree: degree.get(hub.id) ?? 0,
    };
  });

  ranked.sort(
    (left, right) =>
      right.isDefaultHub - left.isDefaultHub ||
      right.effectiveScore - left.effectiveScore ||
      right.isAnchor - left.isAnchor ||
      right.degree - left.degree ||
      right.hub.accessCount - left.hub.accessCount ||
      left.hub.slug.localeCompare(right.hub.slug),
  );

  return ranked.slice(0, limit).map(({ hub, degree: hubDegree, overlap }) => ({
    hub: {
      slug: hub.slug,
      title: hub.title,
      type: hub.type,
      degree: hubDegree,
    },
    overlap,
  }));
}

export function suggestHubs(
  snapshot: Pick<GraphSnapshot, "nodes" | "edges">,
  queryText: string,
  options: {
    excludeNodeId?: string;
    limit?: number;
    policy?: ResolvedWorkspacePolicy | undefined;
    kind?: string | undefined;
  } = {},
): SuggestedHub[] {
  return rankHubSuggestions(snapshot, queryText, options).map((entry) => entry.hub);
}

/** True when `candidate` clears the high-similarity bar for a duplicate/supersession nudge. */
export function isHighSimilarityMatch(candidate: SimilarCandidate, inputTitle: string): boolean {
  if (candidate.distance !== undefined) {
    return candidate.distance <= DUPLICATE_MAX_SEMANTIC_DISTANCE;
  }
  if (candidate.match === "meaning") {
    return 1 - candidate.score <= DUPLICATE_MAX_SEMANTIC_DISTANCE;
  }
  return (
    candidate.score >= DUPLICATE_MIN_TITLE_SIMILARITY ||
    trigramSimilarity(inputTitle, candidate.title) >= DUPLICATE_MIN_TITLE_SIMILARITY
  );
}

/**
 * Evaluate all write-time guardrails for a `remember` call and produce the
 * compact 0..1 quality scorecard. Pure function: zero I/O, zero LLM calls.
 */
export function evaluateRememberGuardrails(input: RememberGuardrailsInput): RememberGuardrailsResult {
  const { action, node, edgeCount, hasEvidence, inferred, similar, policy } = input;
  const rawSuggestedHubs = input.suggestedHubs ?? [];
  const isFact = FACT_TYPES.has(node.type);
  const normalizedKind = input.kind?.trim();
  const kindSpec = normalizedKind && policy ? policy.kinds[normalizedKind] : undefined;
  const preferredHubSlug = kindSpec?.defaultHub;
  const preferredPredicate = kindSpec?.predicate ?? "part_of";

  // Promote a kind's configured defaultHub to index 0 of suggestedHubs when applicable.
  let suggestedHubs = rawSuggestedHubs;
  if (preferredHubSlug) {
    const existingIdx = rawSuggestedHubs.findIndex((hub) => hub.slug === preferredHubSlug);
    if (existingIdx > 0) {
      suggestedHubs = [
        rawSuggestedHubs[existingIdx]!,
        ...rawSuggestedHubs.filter((_, idx) => idx !== existingIdx),
      ];
    } else if (existingIdx === -1) {
      suggestedHubs = [
        { slug: preferredHubSlug, title: preferredHubSlug, type: "domain" as const, degree: 0 },
        ...rawSuggestedHubs,
      ].slice(0, 3);
    }
  }

  // 1. Orphan prevention (new fact nodes with 0 edges when workspace has hubs or kind specifies defaultHub).
  let orphanWarning: OrphanWarning | undefined;
  if (action === "created" && isFact && edgeCount === 0 && suggestedHubs.length > 0) {
    const topHub = suggestedHubs[0]!;
    orphanWarning = {
      message:
        `Created unlinked ${node.type} "${node.title}" (${node.slug}) with 0 edges. ` +
        `Attach it to a hub with connect(fromSlug: '${node.slug}', toSlug: '${topHub.slug}', predicate: '${preferredPredicate}').`,
      suggestedHubs,
    };
  }

  // 2. Actionable duplicate / supersession nudge (created nodes whose top match clears high similarity).
  let duplicateWarning: DuplicateWarning | undefined;
  const topSimilar = similar[0];
  if (action === "created" && topSimilar && isHighSimilarityMatch(topSimilar, node.title)) {
    duplicateWarning = {
      slug: topSimilar.slug,
      title: topSimilar.title,
      hint: `Revise with slug: '${topSimilar.slug}' or link with connect(..., toSlug: '${topSimilar.slug}', predicate: 'supersedes')`,
    };
  }

  // 3. Oversized atom nudge (content exceeds recall's GIANT_CONTENT_CHARS threshold).
  let oversizedAtom: OversizedAtomWarning | undefined;
  const contentLength = node.content?.length ?? 0;
  if (contentLength > GIANT_CONTENT_CHARS) {
    oversizedAtom = {
      chars: contentLength,
      limit: GIANT_CONTENT_CHARS,
      hint:
        `Note content is ${contentLength} chars (limit ${GIANT_CONTENT_CHARS}; recall penalizes and truncates giant notes). ` +
        "Ingest raw material with ingest() and remember 3–5 atomic notes citing its spans instead.",
    };
  }

  // 4. Provenance accountability (honoring kindSpec.requireCitation override when configured).
  let uncitedClaim: UncitedClaimWarning | undefined;
  const requiresCitation =
    kindSpec?.requireCitation !== undefined
      ? kindSpec.requireCitation
      : CITED_FACT_TYPES.has(node.type);
  if (requiresCitation && !hasEvidence && inferred !== true) {
    uncitedClaim = { hint: UNCITED_CLAIM_HINT };
  }

  // 5. Compact 0..1 quality scorecard in 0.25 increments.
  const linked = !isFact || edgeCount > 0;
  const cited = !requiresCitation || hasEvidence || inferred === true;
  const atomic = oversizedAtom === undefined;
  const unique = duplicateWarning === undefined;

  const passedCount = [linked, cited, atomic, unique].filter(Boolean).length;
  const score = passedCount * 0.25;

  let hint: string | undefined;
  if (score < 1) {
    if (!unique && duplicateWarning) {
      hint = duplicateWarning.hint;
    } else if (!linked) {
      hint = orphanWarning?.suggestedHubs[0]
        ? `Link this note to a hub with connect(fromSlug: '${node.slug}', toSlug: '${orphanWarning.suggestedHubs[0].slug}', predicate: '${preferredPredicate}').`
        : `Create a topic hub (project/domain/entity) and link this note with connect(..., predicate: '${preferredPredicate}').`;
    } else if (!atomic && oversizedAtom) {
      hint = oversizedAtom.hint;
    } else if (!cited && uncitedClaim) {
      hint = uncitedClaim.hint;
    }
  }

  const quality: RememberQuality = {
    score,
    checks: { linked, cited, atomic, unique },
    ...(hint ? { hint } : {}),
  };

  const orphanIncomplete =
    orphanWarning !== undefined &&
    (Boolean(input.hasLexicalHubMatch) ||
      Boolean(preferredHubSlug) ||
      suggestedHubs.some((hub) => hub.degree > 0));

  return {
    ...(orphanWarning ? { orphanWarning } : {}),
    orphanIncomplete,
    ...(duplicateWarning ? { duplicateWarning } : {}),
    ...(oversizedAtom ? { oversizedAtom } : {}),
    ...(uncitedClaim ? { uncitedClaim } : {}),
    quality,
  };
}

function lookupPolicyPredicateAlias(
  predicate: string,
  policy?: ResolvedWorkspacePolicy,
): string | undefined {
  if (!policy || Object.keys(policy.predicateAliases).length === 0) return undefined;
  const trimmed = predicate.trim();
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  const direct = policy.predicateAliases[trimmed] ?? policy.predicateAliases[normalized];
  if (direct && direct !== predicate) return direct;
  for (const [alias, target] of Object.entries(policy.predicateAliases)) {
    if (alias.trim().toLowerCase().replace(/[\s-]+/g, "_") === normalized && target !== predicate) {
      return target;
    }
  }
  return undefined;
}

/**
 * Soft, non-blocking predicate hygiene check for `connect`. Never rejects
 * custom predicates; nudges off-vocabulary or aliased predicates toward the
 * workspace's canonical set.
 */
export function evaluatePredicateHygiene(
  predicate: string,
  policy?: ResolvedWorkspacePolicy,
): string | undefined {
  const aliasTarget = lookupPolicyPredicateAlias(predicate, policy);
  if (aliasTarget) {
    return `Predicate "${predicate}" is aliased to "${aliasTarget}" by workspace policy (prefer "${aliasTarget}").`;
  }
  const allowedSet = policy?.predicateSet ?? CANONICAL_PREDICATE_SET;
  const allowedList = policy?.predicates ?? CANONICAL_PREDICATES;
  if (allowedSet.has(predicate)) return undefined;
  const normalized = predicate.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (allowedSet.has(normalized)) {
    return `Predicate "${predicate}" is non-canonical (edge still created). Did you mean "${normalized}"? Canonical predicates: ${allowedList.join(", ")}.`;
  }
  return `Predicate "${predicate}" is outside the canonical set (edge still created). Prefer canonical predicates when they fit: ${allowedList.join(", ")}.`;
}

/**
 * Evaluate write-time link hygiene for `connect`: superseded target warning,
 * soft predicate hint (policy-aware), alias target, and endpoint degrees. Pure function.
 */
export function evaluateConnectGuardrails(input: ConnectGuardrailsInput): ConnectGuardrailsResult {
  const normalizedPredicate = lookupPolicyPredicateAlias(input.predicate, input.policy);
  const predicateHint = evaluatePredicateHygiene(input.predicate, input.policy);
  let supersededTargetWarning: SupersededTargetWarning | undefined;
  if (input.supersededTarget) {
    const { targetSlug, replacedBySlug, replacedByTitle } = input.supersededTarget;
    supersededTargetWarning = {
      targetSlug,
      replacedBySlug,
      replacedByTitle,
      hint: `Target '${targetSlug}' is superseded by '${replacedBySlug}' ("${replacedByTitle}"). Consider linking to '${replacedBySlug}' instead.`,
    };
  }
  return {
    fromDegree: input.fromDegree,
    toDegree: input.toDegree,
    ...(supersededTargetWarning ? { supersededTargetWarning } : {}),
    ...(predicateHint ? { predicateHint } : {}),
    ...(normalizedPredicate ? { normalizedPredicate } : {}),
  };
}

/** Count active incident edges for a node from a depth-1 neighborhood result. */
export function countIncidentActiveEdges(nodeId: string, edges: GraphEdge[]): number {
  let count = 0;
  for (const edge of edges) {
    if (edge.expiredAt !== null) continue;
    if (edge.fromNodeId === nodeId || edge.toNodeId === nodeId) count += 1;
  }
  return count;
}
