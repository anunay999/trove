import { contentTerms } from "./queryNormalize.js";
import type { GraphNode } from "./contracts.js";
import type { GraphOperationContext, GraphStore } from "./graphCore.js";
import { remember } from "./agentOps.js";
import type { DreamModel } from "./jobs.js";
import { adaptDreamModel, type HybridDreamModel } from "./dreamModel.js";
import {
  normalizeSkillSlug,
  type GraduatedSkillStatus,
  type GraduatedSkillStore,
} from "./graduatedSkills.js";
import type { WorkspaceRetentionPolicy } from "./workspacePolicy.js";
import { CANONICAL_PREDICATE_SET } from "./writeGuardrails.js";

/**
 * Dreaming: 2-Stage Hybrid offline consolidation pass over one owner's memory.
 *
 * Stage 1 (Zero-LLM Sieve — runs always at $0):
 *   1. resolve supersessions a later revision turned around (edge writes only)
 *   2. verify notes against newer source spans (numeric conflicts + semantic
 *      conflict candidates, report only)
 *   3. report sources nothing cites yet (report only)
 *   4. discover orphan-to-hub attachment candidates, off-vocabulary predicate
 *      spikes / unmapped kind clusters (`policyProposals`), and high-utility
 *      procedural pattern clusters (`skillCandidates`)
 *   5. rebuild entity pages from current notes (deterministic by default)
 *   6. retire what something newer replaced / never-used noise (opt-in,
 *      tombstone only — nothing is ever hard-deleted)
 *
 * Stage 2 (Optional Budgeted LLM Pass — runs ONLY when `dreamModel` is supplied):
 *   Enforces `llmBudget` (default 15 calls/run) and tracks `llmCallsUsed`:
 *   1. resolves top semantic conflicts (`superseded` | `contradiction`) via
 *      non-destructive review annotations (never hard-deletes)
 *   2. synthesizes cross-note patterns for dense hubs (>= 4 current claims)
 *   3. writes crisp narrative ELI5 entity pages (falling back seamlessly to
 *      deterministic `renderEntityPage` when absent or budget exhausted)
 *   4. compiles top `skillCandidates` into `graduatedSkillStore` as `candidate`
 *      drafts awaiting 1-click human approval
 */

export const DREAM_PAGE_MARKER = "Page kept by Trove dreaming";
const HUB_TYPES = new Set(["entity", "project", "domain", "person", "infrastructure"]);
const FACT_TYPES = new Set(["claim", "decision", "pattern", "task", "question"]);
const BUILTIN_NODE_TYPES = new Set([
  "entity",
  "project",
  "pattern",
  "domain",
  "person",
  "infrastructure",
  "claim",
  "decision",
  "task",
  "question",
  "community",
  "view",
]);
const PAGE_MIN_NOTES = 3;
const PAGE_MAX_NOTES = 40;
const DENSE_HUB_MIN_CLAIMS = 4;
const POLICY_PROPOSAL_MIN_COUNT = 3;
const SKILL_CANDIDATE_LIMIT = 10;
const REPORT_LIMIT = 50;
const DATED = /\d{4}-\d{2}-\d{2}/;
const DATED_ALL = /\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?/g;
const CONFLICT_MIN_CONFIDENCE = 0.5;

const POLICY_CHANGE_CUES = new Set([
  "replaced",
  "replace",
  "deprecated",
  "deprecate",
  "switched",
  "switch",
  "migrated",
  "migrate",
  "moved",
  "move",
  "disabled",
  "disable",
  "enabled",
  "enable",
  "instead",
  "changed",
  "change",
  "updated",
  "update",
  "removed",
  "remove",
  "forbidden",
  "prohibited",
  "required",
  "require",
  "must",
  "never",
  "policy",
  "owner",
  "now",
  "longer",
  "sunset",
  "retired",
]);

/** Notes a scheduled dream checks against newer sources. */
export const DREAM_DEFAULT_BUDGET = 200;

/** Default hard cap on Stage 2 LLM calls per dream run. */
export const DREAM_DEFAULT_LLM_BUDGET = 15;

export type SemanticConflictCandidate = {
  nodeId: string;
  slug: string;
  title: string;
  summary: string;
  textUnitId: string;
  sourceId: string;
  excerpt: string;
  overlapScore: number;
  numericChange: boolean;
};

export type OrphanAttachmentCandidate = {
  nodeId: string;
  slug: string;
  title: string;
  type: GraphNode["type"];
  suggestedHubId: string;
  suggestedHubSlug: string;
  suggestedHubTitle: string;
  score: number;
};

export type DreamPolicyProposal = {
  kind: "predicate" | "node_kind";
  value: string;
  count: number;
  sampleNodeIds: string[];
  rationale: string;
};

export type DreamSkillCandidate = {
  clusterKey: string;
  title: string;
  hubId: string | null;
  hubSlug: string | null;
  nodeIds: string[];
  totalAccessCount: number;
  totalHelpedCount: number;
  utilityScore: number;
};

export type SemanticConflictResolution = {
  nodeId: string;
  slug: string;
  title: string;
  textUnitId: string;
  sourceId: string;
  verdict: "superseded" | "compatible" | "contradiction";
  confidence: number;
  reason: string;
  revisedSummary?: string;
  action: "superseded_flagged" | "review_queued";
};

export type SynthesizedPatternRecord = {
  nodeId: string;
  slug: string;
  title: string;
  hubId: string;
  hubSlug: string;
  sourceNodeIds: string[];
};

export type GraduatedSkillDraftSummary = {
  id: string;
  slug: string;
  title: string;
  description: string;
  status: GraduatedSkillStatus;
  sourceNodeIds: string[];
};

export type DreamOptions = {
  /** Notes checked against newer sources per run (default 200). */
  budget?: number;
  /** Rebuild entity pages (default true). */
  pages?: boolean;
  /** Tombstone unused, unlinked, uncited claims older than this many days. Null/absent = never. */
  retireAfterDays?: number | null;
  /** Tombstone notes a live note has superseded for this many days. Null/absent = never. */
  retireSupersededAfterDays?: number | null;
  /** Keep this many newest notes of a dated series ("Night sweep 2026-11-20"); tombstone older ones. Null/absent = keep all. */
  keepSeries?: number | null;
  /** Optional workspace retention policy defaults (honored when explicit retire/keepSeries fields are omitted). */
  policyRetention?: WorkspaceRetentionPolicy | null;
  now?: Date;
  /** Optional Stage 2 LLM model (`HybridDreamModel` or `JobHost.dreamModel`). Omitted/null = $0 Stage 1 only. */
  dreamModel?: HybridDreamModel | DreamModel | null;
  /** Hard ceiling on Stage 2 LLM calls per run (default 15). */
  llmBudget?: number;
  /** Optional store where Stage 2 persists drafted `SKILL.md` candidates. */
  graduatedSkillStore?: GraduatedSkillStore | null;
  /** Optional known workspace predicates (defaults to canonical Trove predicates). */
  knownPredicates?: ReadonlySet<string> | readonly string[];
  /** Optional known workspace node kinds (from workspace policy) for unmapped-kind detection. */
  knownKinds?: ReadonlySet<string> | readonly string[];
  /** Optional per-node helped evidence counts (e.g. from outcome receipts). */
  helpedCounts?: ReadonlyMap<string, number> | Record<string, number>;
};

export type DreamResult = {
  ownerId: string | null;
  notes: number;
  checked: number;
  supersessionsResolved: Array<{ expiredEdgeId: string; currentNodeId: string; supersededNodeId: string }>;
  supersessionsAmbiguous: Array<{ edgeId: string; reason: string }>;
  newerSourceConflicts: Array<{ nodeId: string; slug: string; title: string; textUnitId: string; sourceId: string; excerpt: string }>;
  uncitedSources: { count: number; sample: Array<{ sourceId: string; title: string; createdAt: string }> };
  pages: { written: string[]; unchanged: number };
  retired: Array<{ nodeId: string; slug: string; title: string; reason?: "superseded" | "series" | "unused" | "expired" }>;
  // Stage 1 zero-LLM candidate discovery
  semanticConflictCandidates: SemanticConflictCandidate[];
  orphanCandidates: OrphanAttachmentCandidate[];
  policyProposals: DreamPolicyProposal[];
  skillCandidates: DreamSkillCandidate[];
  // Stage 2 budgeted LLM outputs (empty / 0 when `dreamModel` is omitted)
  llmCallsUsed: number;
  semanticConflictsResolved: SemanticConflictResolution[];
  synthesizedPatterns: SynthesizedPatternRecord[];
  graduatedSkillDrafts: GraduatedSkillDraftSummary[];
};

function nodeEffectiveTime(node: GraphNode): string {
  return node.eventTime ?? node.validFrom ?? node.updatedAt;
}

function sourceEffectiveTime(source: { createdAt: string; occurredAt?: string | null | undefined }): string {
  return source.occurredAt ?? source.createdAt;
}

function isNodeExpired(node: GraphNode, nowMs: number): boolean {
  if (!node.expiresAt) return false;
  const parsed = Date.parse(node.expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

export function isDreamPage(node: Pick<GraphNode, "type" | "content">): boolean {
  return node.type === "community" && (node.content ?? "").startsWith(DREAM_PAGE_MARKER);
}

function getHelpedCount(
  node: GraphNode,
  helpedCounts?: ReadonlyMap<string, number> | Record<string, number>,
): number {
  let count = 0;
  if (helpedCounts instanceof Map) {
    const val = helpedCounts.get(node.id);
    if (typeof val === "number" && Number.isFinite(val) && val > 0) count = Math.max(count, Math.trunc(val));
  } else if (helpedCounts && typeof helpedCounts === "object") {
    const val = (helpedCounts as Record<string, number>)[node.id];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) count = Math.max(count, Math.trunc(val));
  }
  const nodeHelped = (node as { helpedCount?: unknown }).helpedCount;
  if (typeof nodeHelped === "number" && Number.isFinite(nodeHelped) && nodeHelped > 0) {
    count = Math.max(count, Math.trunc(nodeHelped));
  }
  return count;
}

function extractNodeKind(node: GraphNode): string | null {
  const meta = (node as { metadata?: Record<string, unknown> }).metadata;
  if (meta && typeof meta.kind === "string" && meta.kind.trim()) {
    return meta.kind.trim().toLowerCase();
  }
  const haystack = `${node.summary ?? ""}\n${node.content ?? ""}`;
  const bracketMatch = /\[kind:\s*([a-z0-9][a-z0-9_-]{1,48})\]/i.exec(haystack);
  if (bracketMatch?.[1]) return bracketMatch[1].trim().toLowerCase();
  const lineMatch = /(?:^|\n)kind:\s*([a-z0-9][a-z0-9_-]{1,48})(?:\s|$)/i.exec(haystack);
  if (lineMatch?.[1]) return lineMatch[1].trim().toLowerCase();
  return null;
}

/**
 * Deterministic Stage 1 sieve for non-numeric semantic conflict candidates
 * (policy changes, owner/routing changes, behavioral reversals).
 */
export function newerSpanMayConflict(
  node: Pick<GraphNode, "title" | "summary" | "content">,
  unitText: string,
): { matched: boolean; overlapScore: number } {
  const unitTermList = contentTerms(unitText);
  const unitTerms = new Set(unitTermList);
  const titleTerms = contentTerms(node.title).filter((term) => !/^\d+$/.test(term));
  if (titleTerms.length === 0 || unitTerms.size === 0) return { matched: false, overlapScore: 0 };

  const overlapScore = titleTerms.filter((term) => unitTerms.has(term)).length / titleTerms.length;
  const minOverlap = titleTerms.length <= 2 ? 0.99 : 0.6;
  if (overlapScore < minOverlap) return { matched: false, overlapScore };

  const noteTerms = new Set(contentTerms(`${node.title}\n${node.summary ?? ""}\n${node.content ?? ""}`));
  const novelTerms = unitTermList.filter((term) => !noteTerms.has(term));
  const uniqueNovel = new Set(novelTerms);
  if (uniqueNovel.size < 2) return { matched: false, overlapScore };

  const hasCue = unitTermList.some((term) => POLICY_CHANGE_CUES.has(term));
  if (!hasCue && uniqueNovel.size < 4) return { matched: false, overlapScore };

  return { matched: true, overlapScore };
}

function buildActiveNeighbours(
  activeEdges: Array<{ fromNodeId: string; toNodeId: string; predicate: string }>,
): Map<string, Set<string>> {
  const neighbours = new Map<string, Set<string>>();
  for (const edge of activeEdges) {
    if (edge.predicate === "supersedes") continue;
    for (const [hub, other] of [[edge.fromNodeId, edge.toNodeId], [edge.toNodeId, edge.fromNodeId]] as const) {
      const set = neighbours.get(hub) ?? new Set<string>();
      set.add(other);
      neighbours.set(hub, set);
    }
  }
  return neighbours;
}

function discoverOrphanCandidates(
  facts: GraphNode[],
  hubs: GraphNode[],
  degree: Map<string, number>,
): OrphanAttachmentCandidate[] {
  if (hubs.length === 0) return [];
  const hubIndex = hubs.map((hub) => {
    const titleTerms = contentTerms(hub.title);
    const allTerms = new Set(contentTerms(`${hub.title} ${hub.summary ?? ""}`));
    return { hub, titleTerms, allTerms };
  });

  const candidates: OrphanAttachmentCandidate[] = [];
  for (const fact of facts) {
    if ((degree.get(fact.id) ?? 0) > 0) continue;
    const factTerms = new Set(contentTerms(`${fact.title} ${fact.summary ?? ""}`));
    if (factTerms.size === 0) continue;

    let best: { hub: GraphNode; score: number } | null = null;
    for (const entry of hubIndex) {
      if (entry.titleTerms.length === 0) continue;
      const titleHits = entry.titleTerms.filter((term) => factTerms.has(term)).length;
      const titleRatio = titleHits / entry.titleTerms.length;
      let sharedAll = 0;
      for (const term of entry.allTerms) {
        if (factTerms.has(term)) sharedAll += 1;
      }
      const unionSize = factTerms.size + entry.allTerms.size - sharedAll;
      const jaccard = unionSize > 0 ? sharedAll / unionSize : 0;
      if (titleHits === 0 && jaccard < 0.3) continue;
      const score = Number(Math.max(titleRatio * 0.8 + jaccard * 0.2, jaccard).toFixed(3));
      if (score < 0.3) continue;
      if (!best || score > best.score) {
        best = { hub: entry.hub, score };
      }
    }
    if (best) {
      candidates.push({
        nodeId: fact.id,
        slug: fact.slug,
        title: fact.title,
        type: fact.type,
        suggestedHubId: best.hub.id,
        suggestedHubSlug: best.hub.slug,
        suggestedHubTitle: best.hub.title,
        score: best.score,
      });
    }
  }

  candidates.sort((left, right) => right.score - left.score || left.slug.localeCompare(right.slug));
  return candidates.slice(0, REPORT_LIMIT);
}

function discoverPolicyProposals(
  nodes: GraphNode[],
  activeEdges: Array<{ fromNodeId: string; toNodeId: string; predicate: string }>,
  superseded: Set<string>,
  options: Pick<DreamOptions, "knownPredicates" | "knownKinds">,
): DreamPolicyProposal[] {
  const proposals: DreamPolicyProposal[] = [];

  const knownPredicates = options.knownPredicates
    ? new Set([...options.knownPredicates].map((value) => value.trim().toLowerCase()))
    : new Set([...CANONICAL_PREDICATE_SET, "summarizes"]);

  const predicateBuckets = new Map<string, { count: number; nodeIds: Set<string> }>();
  for (const edge of activeEdges) {
    const normalized = edge.predicate.trim().toLowerCase();
    if (!normalized || knownPredicates.has(normalized)) continue;
    const bucket = predicateBuckets.get(normalized) ?? { count: 0, nodeIds: new Set<string>() };
    bucket.count += 1;
    if (bucket.nodeIds.size < 5) bucket.nodeIds.add(edge.fromNodeId);
    if (bucket.nodeIds.size < 5) bucket.nodeIds.add(edge.toNodeId);
    predicateBuckets.set(normalized, bucket);
  }
  for (const [predicate, bucket] of predicateBuckets.entries()) {
    if (bucket.count < POLICY_PROPOSAL_MIN_COUNT) continue;
    proposals.push({
      kind: "predicate",
      value: predicate,
      count: bucket.count,
      sampleNodeIds: [...bucket.nodeIds],
      rationale: `Off-vocabulary predicate "${predicate}" appeared on ${bucket.count} active edges; consider adding it to workspace policy predicates.`,
    });
  }

  const knownKinds = new Set<string>(BUILTIN_NODE_TYPES);
  if (options.knownKinds) {
    for (const kind of options.knownKinds) {
      const normalized = kind.trim().toLowerCase();
      if (normalized) knownKinds.add(normalized);
    }
  }
  const kindBuckets = new Map<string, { count: number; nodeIds: string[] }>();
  for (const node of nodes) {
    if (superseded.has(node.id) || isDreamPage(node)) continue;
    const rawKind = extractNodeKind(node);
    if (!rawKind || knownKinds.has(rawKind)) continue;
    const bucket = kindBuckets.get(rawKind) ?? { count: 0, nodeIds: [] };
    bucket.count += 1;
    if (bucket.nodeIds.length < 5) bucket.nodeIds.push(node.id);
    kindBuckets.set(rawKind, bucket);
  }
  for (const [nodeKind, bucket] of kindBuckets.entries()) {
    if (bucket.count < POLICY_PROPOSAL_MIN_COUNT) continue;
    proposals.push({
      kind: "node_kind",
      value: nodeKind,
      count: bucket.count,
      sampleNodeIds: bucket.nodeIds,
      rationale: `Unmapped kind "${nodeKind}" appeared across ${bucket.count} live notes; consider registering it in workspace policy kinds.`,
    });
  }

  proposals.sort((left, right) => right.count - left.count || left.value.localeCompare(right.value));
  return proposals.slice(0, REPORT_LIMIT);
}

function discoverSkillCandidates(
  facts: GraphNode[],
  hubsById: Map<string, GraphNode>,
  neighbours: Map<string, Set<string>>,
  helpedCounts?: ReadonlyMap<string, number> | Record<string, number>,
): DreamSkillCandidate[] {
  const patterns = facts.filter((node) => node.type === "pattern");
  if (patterns.length === 0) return [];

  type Cluster = {
    clusterKey: string;
    title: string;
    hubId: string | null;
    hubSlug: string | null;
    nodes: GraphNode[];
    totalAccessCount: number;
    totalHelpedCount: number;
  };
  const clusters = new Map<string, Cluster>();

  for (const pattern of patterns) {
    const linkedIds = [...(neighbours.get(pattern.id) ?? [])];
    const linkedHubs = linkedIds
      .map((id) => hubsById.get(id))
      .filter((hub): hub is GraphNode => Boolean(hub))
      .sort((left, right) => left.slug.localeCompare(right.slug));
    const primaryHub = linkedHubs[0] ?? null;

    const clusterKey = primaryHub ? `hub:${primaryHub.id}` : `node:${pattern.id}`;
    const existing = clusters.get(clusterKey) ?? {
      clusterKey,
      title: primaryHub ? `${primaryHub.title} playbook` : pattern.title,
      hubId: primaryHub?.id ?? null,
      hubSlug: primaryHub?.slug ?? null,
      nodes: [],
      totalAccessCount: 0,
      totalHelpedCount: 0,
    };
    existing.nodes.push(pattern);
    existing.totalAccessCount += pattern.accessCount;
    existing.totalHelpedCount += getHelpedCount(pattern, helpedCounts);
    clusters.set(clusterKey, existing);
  }

  const candidates: DreamSkillCandidate[] = [];
  for (const cluster of clusters.values()) {
    const utilityScore = cluster.totalHelpedCount * 3 + cluster.totalAccessCount;
    const qualifies = cluster.totalHelpedCount >= 2
      || cluster.totalAccessCount >= 5
      || (cluster.nodes.length >= 2 && utilityScore >= 4);
    if (!qualifies) continue;
    cluster.nodes.sort(
      (left, right) =>
        (getHelpedCount(right, helpedCounts) * 3 + right.accessCount)
        - (getHelpedCount(left, helpedCounts) * 3 + left.accessCount)
        || right.updatedAt.localeCompare(left.updatedAt),
    );
    candidates.push({
      clusterKey: cluster.clusterKey,
      title: cluster.title,
      hubId: cluster.hubId,
      hubSlug: cluster.hubSlug,
      nodeIds: cluster.nodes.map((node) => node.id),
      totalAccessCount: cluster.totalAccessCount,
      totalHelpedCount: cluster.totalHelpedCount,
      utilityScore,
    });
  }

  candidates.sort((left, right) => right.utilityScore - left.utilityScore || left.title.localeCompare(right.title));
  return candidates.slice(0, SKILL_CANDIDATE_LIMIT);
}

export async function performDream(
  store: GraphStore,
  input: { ownerId?: string | null } & DreamOptions,
): Promise<DreamResult> {
  const ownerId = input.ownerId ?? null;
  const context: GraphOperationContext = {
    ...(ownerId ? { ownerId } : {}),
    actorId: "trove-dream",
    interfaceId: "dream",
  };
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const snapshot = await store.exportGraph(context, { includeExpired: true });
  const allNonViewNodes = snapshot.nodes.filter((node) => node.type !== "view");
  const expiredNodes = allNonViewNodes.filter((node) => isNodeExpired(node, nowMs));
  const expiredNodeIds = new Set(expiredNodes.map((node) => node.id));
  const nodes = allNonViewNodes.filter((node) => !expiredNodeIds.has(node.id));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const activeEdges = snapshot.edges.filter((edge) => edge.expiredAt === null && byId.has(edge.fromNodeId) && byId.has(edge.toNodeId));

  const llmBudget = input.dreamModel
    ? Math.max(0, Math.trunc(input.llmBudget ?? DREAM_DEFAULT_LLM_BUDGET))
    : 0;
  const model = input.dreamModel && llmBudget > 0
    ? adaptDreamModel(input.dreamModel, { maxCallsPerRun: llmBudget })
    : null;

  const result: DreamResult = {
    ownerId,
    notes: nodes.length,
    checked: 0,
    supersessionsResolved: [],
    supersessionsAmbiguous: [],
    newerSourceConflicts: [],
    uncitedSources: { count: 0, sample: [] },
    pages: { written: [], unchanged: 0 },
    retired: [],
    semanticConflictCandidates: [],
    orphanCandidates: [],
    policyProposals: [],
    skillCandidates: [],
    llmCallsUsed: 0,
    semanticConflictsResolved: [],
    synthesizedPatterns: [],
    graduatedSkillDrafts: [],
  };

  const canSpendLlm = (): boolean => Boolean(model) && result.llmCallsUsed < llmBudget;

  // =========================================================================
  // STAGE 1: ZERO-LLM SIEVE (runs always at $0)
  // =========================================================================

  // 1. Supersessions a later revision turned around. Lint already knows which
  // edges supersededBy stopped honouring; the dream decides the direction.
  const lint = await store.lint(context);
  const edgeById = new Map(snapshot.edges.map((edge) => [edge.id, edge]));
  for (const finding of lint.findings) {
    if (finding.code !== "revised_after_superseded" || !finding.entityId) continue;
    const edge = edgeById.get(finding.entityId);
    if (!edge || edge.expiredAt !== null) continue;
    const successor = byId.get(edge.fromNodeId);
    const revived = byId.get(edge.toNodeId);
    if (!successor || !revived) continue;
    // Both sides changed after the edge: which belief is current is a
    // judgement call, so leave the lint finding for a person or agent.
    if (Date.parse(successor.updatedAt) > Date.parse(edge.recordedAt)) {
      result.supersessionsAmbiguous.push({ edgeId: edge.id, reason: "both notes were revised after the edge was recorded" });
      continue;
    }
    const replacement = await store.link({
      fromNodeId: revived.id,
      toNodeId: successor.id,
      predicate: "supersedes",
      weight: 1,
      supersedesEdgeId: edge.id,
    }, context);
    if (replacement) {
      result.supersessionsResolved.push({ expiredEdgeId: edge.id, currentNodeId: revived.id, supersededNodeId: successor.id });
    }
  }

  // Notes that still read as current after step 1.
  const superseded = new Set((await store.supersededBy(nodes.map((node) => node.id), context)).keys());
  const facts = nodes.filter((node) => FACT_TYPES.has(node.type) && !superseded.has(node.id) && !isDreamPage(node));
  const hubs = nodes.filter((node) => HUB_TYPES.has(node.type) && !superseded.has(node.id) && !isDreamPage(node));
  const hubsById = new Map(hubs.map((hub) => [hub.id, hub]));
  const neighbours = buildActiveNeighbours(activeEdges);
  const degree = new Map<string, number>();
  for (const edge of activeEdges) {
    degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
    degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
  }

  // 2. Verify against newer sources: deterministic numeric conflicts (existing
  // report) PLUS hybrid/lexical semantic conflict candidates (catching
  // non-numeric policy/config changes too). Compare world/event timestamps
  // (`source.occurredAt ?? source.createdAt` vs `node.eventTime ?? node.validFrom ?? node.updatedAt`)
  // so backfilling older traces never flags newer facts as conflicted.
  const evidence = await store.getEvidenceForNodes(nodes.map((node) => node.id), context);
  const sources = await store.sources({ limit: 5000 }, context);
  const sourceTime = new Map(sources.map((source) => [source.id, sourceEffectiveTime(source)]));
  const budget = Math.max(0, Math.trunc(input.budget ?? DREAM_DEFAULT_BUDGET));
  const toCheck = [...facts]
    .sort((left, right) => right.accessCount - left.accessCount || right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, budget);
  const seenConflictKeys = new Set<string>();
  for (const node of toCheck) {
    result.checked += 1;
    if (
      result.newerSourceConflicts.length >= REPORT_LIMIT
      && result.semanticConflictCandidates.length >= REPORT_LIMIT
    ) {
      break;
    }
    const cited = new Set((evidence.get(node.id) ?? []).map((unit) => unit.id));
    const found = await store.search({ query: node.title, mode: "hybrid", includeTextUnits: true, limit: 8 }, context);
    const nodeTimeMs = Date.parse(nodeEffectiveTime(node));
    let recordedNumeric = false;
    let recordedSemantic = false;
    for (const unit of found.textUnits) {
      if (cited.has(unit.id)) continue;
      const effectiveSourceTime = sourceTime.get(unit.sourceId);
      if (!effectiveSourceTime || Date.parse(effectiveSourceTime) <= nodeTimeMs) continue;
      const excerpt = unit.text.replace(/\s+/g, " ").trim().slice(0, 240);
      const conflictKey = `${node.id}:${unit.id}`;

      const isNumeric = newerSpanChangesValue(node, unit.text);
      if (isNumeric && !recordedNumeric && result.newerSourceConflicts.length < REPORT_LIMIT) {
        result.newerSourceConflicts.push({
          nodeId: node.id,
          slug: node.slug,
          title: node.title,
          textUnitId: unit.id,
          sourceId: unit.sourceId,
          excerpt,
        });
        recordedNumeric = true;
        if (!seenConflictKeys.has(conflictKey) && result.semanticConflictCandidates.length < REPORT_LIMIT) {
          seenConflictKeys.add(conflictKey);
          result.semanticConflictCandidates.push({
            nodeId: node.id,
            slug: node.slug,
            title: node.title,
            summary: node.summary ?? "",
            textUnitId: unit.id,
            sourceId: unit.sourceId,
            excerpt,
            overlapScore: 1,
            numericChange: true,
          });
          recordedSemantic = true;
        }
        continue;
      }

      if (!recordedSemantic && !seenConflictKeys.has(conflictKey) && result.semanticConflictCandidates.length < REPORT_LIMIT) {
        const semanticCheck = newerSpanMayConflict(node, unit.text);
        if (semanticCheck.matched) {
          seenConflictKeys.add(conflictKey);
          result.semanticConflictCandidates.push({
            nodeId: node.id,
            slug: node.slug,
            title: node.title,
            summary: node.summary ?? "",
            textUnitId: unit.id,
            sourceId: unit.sourceId,
            excerpt,
            overlapScore: Number(semanticCheck.overlapScore.toFixed(3)),
            numericChange: false,
          });
          recordedSemantic = true;
        }
      }

      if (recordedNumeric && recordedSemantic) break;
    }
  }

  // 3. Sources no note cites: material that was saved but never distilled.
  const citedSources = new Set<string>();
  for (const units of evidence.values()) for (const unit of units) citedSources.add(unit.sourceId);
  const uncited = sources.filter((source) => !citedSources.has(source.id));
  result.uncitedSources = {
    count: uncited.length,
    sample: uncited.slice(0, 10).map((source) => ({ sourceId: source.id, title: source.title, createdAt: source.createdAt })),
  };

  // Stage 1 extra candidate discovery (zero-LLM, $0):
  result.orphanCandidates = discoverOrphanCandidates(facts, hubs, degree);
  result.policyProposals = discoverPolicyProposals(nodes, activeEdges, superseded, {
    ...(input.knownPredicates !== undefined ? { knownPredicates: input.knownPredicates } : {}),
    ...(input.knownKinds !== undefined ? { knownKinds: input.knownKinds } : {}),
  });
  result.skillCandidates = discoverSkillCandidates(facts, hubsById, neighbours, input.helpedCounts);

  // =========================================================================
  // STAGE 2A: OPTIONAL BUDGETED LLM CONFLICT RESOLUTION & PATTERN SYNTHESIS
  // =========================================================================

  if (model && canSpendLlm()) {
    // 2A.1 Resolve top semantic conflicts (never hard-deletes!)
    const orderedConflicts = [...result.semanticConflictCandidates].sort(
      (left, right) =>
        Number(left.numericChange) - Number(right.numericChange)
        || right.overlapScore - left.overlapScore,
    );
    for (const candidate of orderedConflicts) {
      if (!canSpendLlm()) break;
      result.llmCallsUsed += 1;
      try {
        const verdict = await model.classifyConflict({
          noteTitle: candidate.title,
          noteSummary: candidate.summary,
          sourceExcerpt: candidate.excerpt,
        });
        if (
          (verdict.verdict === "superseded" || verdict.verdict === "contradiction")
          && verdict.confidence >= CONFLICT_MIN_CONFIDENCE
        ) {
          const action: SemanticConflictResolution["action"] =
            verdict.verdict === "superseded" ? "superseded_flagged" : "review_queued";
          result.semanticConflictsResolved.push({
            nodeId: candidate.nodeId,
            slug: candidate.slug,
            title: candidate.title,
            textUnitId: candidate.textUnitId,
            sourceId: candidate.sourceId,
            verdict: verdict.verdict,
            confidence: verdict.confidence,
            reason: verdict.reason,
            ...(verdict.revisedSummary ? { revisedSummary: verdict.revisedSummary } : {}),
            action,
          });
          // Non-destructive review record attached to the note (never deletes).
          try {
            await store.annotate(
              {
                motivation: verdict.verdict === "superseded" ? "supersedes" : "contradicts",
                nodeId: candidate.nodeId,
                sourceId: candidate.sourceId,
                textUnitId: candidate.textUnitId,
                body: {
                  via: "hybrid-dream-v2",
                  verdict: verdict.verdict,
                  confidence: verdict.confidence,
                  reason: verdict.reason,
                  ...(verdict.revisedSummary ? { revisedSummary: verdict.revisedSummary } : {}),
                },
                selector: {},
              },
              context,
            );
          } catch {
            // Fail-open if store rejects annotation ref.
          }
        }
      } catch {
        // Fail-open: never crash a dream run on model error.
      }
    }

    // 2A.2 Synthesize cross-note patterns for dense hubs (>= 4 recent related claims)
    const currentFacts = new Map(facts.map((node) => [node.id, node]));
    for (const hub of hubs) {
      if (!canSpendLlm()) break;
      const claims = [...(neighbours.get(hub.id) ?? [])]
        .map((id) => currentFacts.get(id))
        .filter((node): node is GraphNode => node !== undefined && node.type === "claim")
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, 12);
      if (claims.length < DENSE_HUB_MIN_CLAIMS) continue;
      result.llmCallsUsed += 1;
      try {
        const draft = await model.synthesizePattern({
          hubTitle: hub.title,
          notes: claims.map((note) => ({ title: note.title, summary: note.summary ?? "" })),
        });
        if (!draft) continue;
        const saved = await remember(
          store,
          {
            title: draft.title,
            type: "pattern",
            summary: draft.summary,
            content: draft.content,
            inferred: true,
            links: [
              { toSlug: hub.slug, predicate: "part_of" },
              ...claims.map((note) => ({ toSlug: note.slug, predicate: "derived_from" })),
            ],
          },
          context,
        );
        result.synthesizedPatterns.push({
          nodeId: saved.node.id,
          slug: saved.node.slug,
          title: saved.node.title,
          hubId: hub.id,
          hubSlug: hub.slug,
          sourceNodeIds: claims.map((note) => note.id),
        });
      } catch {
        // Fail-open on model or remember error.
      }
    }
  }

  // 4. Entity pages: one page per hub. When Stage 2 `dreamModel` is supplied
  // and budget allows, generates a crisp narrative ELI5 page via
  // `writeEntityNarrative`; otherwise falls back seamlessly to deterministic
  // `renderEntityPage`.
  if (input.pages !== false) {
    const current = new Map(facts.map((node) => [node.id, node]));
    for (const hub of hubs) {
      const notes = [...(neighbours.get(hub.id) ?? [])]
        .map((id) => current.get(id))
        .filter((node): node is GraphNode => Boolean(node))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, PAGE_MAX_NOTES);
      if (notes.length < PAGE_MIN_NOTES) continue;

      let content = renderEntityPage(hub, notes);
      if (model && canSpendLlm()) {
        result.llmCallsUsed += 1;
        try {
          const narrative = await model.writeEntityNarrative({
            hubTitle: hub.title,
            notes: notes.map((note) => ({
              title: note.title,
              summary: note.summary ?? "",
              updatedAt: note.updatedAt,
              eventTime: nodeEffectiveTime(note),
            })),
          });
          if (narrative && narrative.trim().length > 0) {
            content = renderNarrativeEntityPage(hub, notes, narrative);
          }
        } catch {
          // Seamless fallback to deterministic renderEntityPage.
        }
      }

      const title = `${hub.title} page`;
      const existing = await store.read({ slug: `${hub.slug}-page` }, context, { trackAccess: false });
      if (existing && existing.content === content) {
        result.pages.unchanged += 1;
        continue;
      }
      if (existing && !isDreamPage(existing)) continue; // someone else's note owns the slug
      const written = await remember(store, {
        ...(existing ? { nodeId: existing.id } : {}),
        title,
        type: "community",
        summary: `Current notes about ${hub.title}, as of ${notes[0]!.updatedAt.slice(0, 10)}.`,
        content,
        links: [{ toSlug: hub.slug, predicate: "summarizes" }],
      }, context);
      result.pages.written.push(written.node.slug);
    }
  }

  // =========================================================================
  // STAGE 2B: COMPILE TOP SKILL CANDIDATES INTO GRADUATED SKILL DRAFTS
  // =========================================================================

  if (model && canSpendLlm()) {
    for (const candidate of result.skillCandidates) {
      if (!canSpendLlm()) break;
      const candidateNodes = candidate.nodeIds
        .map((id) => byId.get(id))
        .filter((node): node is GraphNode => Boolean(node));
      if (candidateNodes.length === 0) continue;

      result.llmCallsUsed += 1;
      try {
        const draft = await model.draftSkill({
          title: candidate.title,
          notes: candidateNodes.map((node) => ({
            title: node.title,
            summary: node.summary ?? "",
            content: node.content ?? "",
          })),
        });
        if (!draft) continue;
        if (input.graduatedSkillStore) {
          const saved = await input.graduatedSkillStore.upsertCandidate(ownerId ?? "", {
            slug: draft.slug,
            title: draft.title,
            description: draft.description,
            bodyMarkdown: draft.bodyMarkdown,
            sourceNodeIds: candidate.nodeIds,
            helpedEvidenceCount: candidate.totalHelpedCount,
          });
          // The store leaves approved and retired skills unchanged, so there is no draft to report.
          if (saved.status !== "candidate") continue;
          result.graduatedSkillDrafts.push({
            id: saved.id,
            slug: saved.slug,
            title: saved.title,
            description: saved.description,
            status: saved.status,
            sourceNodeIds: saved.sourceNodeIds,
          });
        } else {
          const slug = normalizeSkillSlug(draft.slug || draft.title);
          result.graduatedSkillDrafts.push({
            id: slug,
            slug,
            title: draft.title,
            description: draft.description,
            status: "candidate",
            sourceNodeIds: candidate.nodeIds,
          });
        }
      } catch {
        // Fail-open on model or skill store error.
      }
    }
  }

  // Resolve effective retention rules: explicit caller options override `policyRetention`.
  const effectiveRetireSupersededDays =
    input.retireSupersededAfterDays !== undefined
      ? input.retireSupersededAfterDays
      : (input.policyRetention?.retireSupersededAfterDays ?? null);
  const effectiveKeepSeries =
    input.keepSeries !== undefined
      ? input.keepSeries
      : (input.policyRetention?.keepSeries ?? null);
  const effectiveRetireAfterDays =
    input.retireAfterDays !== undefined
      ? input.retireAfterDays
      : (input.policyRetention?.retireAfterDays ?? null);

  // 5. Retire what something newer replaced. A shared space waits for its
  // admin: these run only where one person owns every note.
  const replacing = (effectiveRetireSupersededDays ?? 0) > 0 || (effectiveKeepSeries ?? 0) > 0;
  if (replacing && (!ownerId || (await store.spaceKind?.(ownerId)) !== "shared")) {
    const doomed = new Map<string, "superseded" | "series">();
    const supersededDays = effectiveRetireSupersededDays ?? 0;
    if (supersededDays > 0) {
      const cutoff = nowMs - supersededDays * 86_400_000;
      for (const edge of activeEdges) {
        if (edge.predicate === "supersedes" && superseded.has(edge.toNodeId) && Date.parse(edge.recordedAt) < cutoff) {
          doomed.set(edge.toNodeId, "superseded");
        }
      }
    }
    const keep = effectiveKeepSeries ?? 0;
    if (keep > 0) {
      const series = new Map<string, GraphNode[]>();
      for (const node of nodes) {
        if (HUB_TYPES.has(node.type) || isDreamPage(node) || !DATED.test(node.title)) continue;
        const key = node.title.replace(DATED_ALL, " ").replace(/\s+/g, " ").trim().toLowerCase();
        if (key.length < 8) continue;
        series.set(key, [...(series.get(key) ?? []), node]);
      }
      for (const group of series.values()) {
        group.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
        for (const node of group.slice(keep)) if (!doomed.has(node.id)) doomed.set(node.id, "series");
      }
    }
    const batch = [...doomed].slice(0, REPORT_LIMIT);
    if (batch.length > 0) {
      const done = new Set((await store.tombstoneNodes(batch.map(([id]) => id), context)).tombstoned);
      for (const [id, reason] of batch) {
        const node = byId.get(id);
        if (node && done.has(id)) result.retired.push({ nodeId: id, slug: node.slug, title: node.title, reason });
      }
    }
  }

  // 6. Retire noise, only when asked (or configured via policy.retention):
  // never read, never linked, never cited, and old. Tombstoned, so history and asOf reads keep it.
  if (effectiveRetireAfterDays !== null && effectiveRetireAfterDays !== undefined && effectiveRetireAfterDays > 0) {
    const cutoff = nowMs - effectiveRetireAfterDays * 86_400_000;
    const linked = new Set<string>();
    for (const edge of activeEdges) {
      linked.add(edge.fromNodeId);
      linked.add(edge.toNodeId);
    }
    const evidenced = await store.evidenceNodeIds(nodes.map((node) => node.id), context);
    const noise = nodes.filter((node) =>
      node.type === "claim" &&
      node.accessCount === 0 &&
      !linked.has(node.id) &&
      !evidenced.has(node.id) &&
      Date.parse(node.updatedAt) < cutoff,
    ).slice(0, REPORT_LIMIT);
    if (noise.length > 0) {
      await store.tombstoneNodes(noise.map((node) => node.id), context);
      result.retired.push(...noise.map((node) => ({ nodeId: node.id, slug: node.slug, title: node.title, reason: "unused" as const })));
    }
  }

  // 7. TTL expiry tombstoning pass: tombstone nodes whose `expiresAt <= now`
  // (soft-delete only; history and historical `asOf` reads remain intact).
  if (expiredNodes.length > 0) {
    const batch = expiredNodes.slice(0, REPORT_LIMIT);
    const expiredById = new Map(batch.map((node) => [node.id, node]));
    const done = new Set((await store.tombstoneNodes(batch.map((node) => node.id), context)).tombstoned);
    for (const id of done) {
      const node = expiredById.get(id);
      if (node) {
        result.retired.push({ nodeId: id, slug: node.slug, title: node.title, reason: "expired" });
      }
    }
  }

  return result;
}

/**
 * Does a newer span look like it changes this note's value? It has to name the
 * same thing (most of the title's terms) and disagree on a number: it states a
 * number the note does not, and leaves out one the note states. Narrow on
 * purpose: a false conflict sends a person to check a note that was fine.
 */
export function newerSpanChangesValue(node: Pick<GraphNode, "title" | "summary" | "content">, unitText: string): boolean {
  const unitTerms = new Set(contentTerms(unitText));
  const titleTerms = contentTerms(node.title).filter((term) => !/^\d+$/.test(term));
  if (titleTerms.length === 0) return false;
  const named = titleTerms.filter((term) => unitTerms.has(term)).length / titleTerms.length;
  if (named < 0.75) return false;
  const numbers = (terms: Iterable<string>) => new Set([...terms].filter((term) => /^\d+$/.test(term)));
  const noteNumbers = numbers(contentTerms(`${node.summary ?? ""}\n${node.content ?? ""}`));
  const unitNumbers = numbers(unitTerms);
  if (noteNumbers.size === 0 || unitNumbers.size === 0) return false;
  const statesNew = [...unitNumbers].some((value) => !noteNumbers.has(value));
  const dropsOld = [...noteNumbers].some((value) => !unitNumbers.has(value));
  return statesNew && dropsOld;
}

export function renderEntityPage(hub: Pick<GraphNode, "title" | "slug">, notes: Array<Pick<GraphNode, "title" | "slug" | "summary" | "updatedAt">>): string {
  const lines = [
    `${DREAM_PAGE_MARKER} for ${hub.title} (${hub.slug}). It quotes the current notes linked to it; a note updated after the date below is newer than this page.`,
    "",
    ...notes.map((note) => `- ${note.title} (${note.slug}, ${note.updatedAt.slice(0, 10)}): ${(note.summary ?? "").replace(/\s+/g, " ").trim()}`),
  ];
  return lines.join("\n");
}

export function renderNarrativeEntityPage(
  hub: Pick<GraphNode, "title" | "slug">,
  notes: Array<Pick<GraphNode, "title" | "slug" | "summary" | "updatedAt">>,
  narrative: string,
): string {
  const latestDate = notes[0]?.updatedAt.slice(0, 10) ?? "";
  const lines = [
    `${DREAM_PAGE_MARKER} for ${hub.title} (${hub.slug})${latestDate ? `, as of ${latestDate}` : ""}.`,
    "",
    narrative.trim(),
    "",
    "## Current Notes",
    ...notes.map((note) => `- ${note.title} (${note.slug}, ${note.updatedAt.slice(0, 10)}): ${(note.summary ?? "").replace(/\s+/g, " ").trim()}`),
  ];
  return lines.join("\n");
}

/**
 * Options for one run, from the job payload (budget, pages, retireAfterDays,
 * retireSupersededAfterDays, keepSeries, and optional llmBudget).
 * Retiring is never a default: it runs only when a payload asks for it.
 */
export function dreamOptionsFromPayload(payload: Record<string, unknown>): Required<Pick<DreamOptions, "budget" | "pages" | "retireAfterDays" | "retireSupersededAfterDays" | "keepSeries">> & Pick<DreamOptions, "llmBudget"> {
  const positive = (value: unknown) => (typeof value === "number" && value > 0 ? value : null);
  const llmBudget = typeof payload.llmBudget === "number" && Number.isFinite(payload.llmBudget) && payload.llmBudget >= 0
    ? Math.trunc(payload.llmBudget)
    : undefined;
  return {
    retireSupersededAfterDays: positive(payload.retireSupersededAfterDays),
    keepSeries: positive(payload.keepSeries),
    budget: typeof payload.budget === "number" && payload.budget >= 0 ? payload.budget : DREAM_DEFAULT_BUDGET,
    pages: typeof payload.pages === "boolean" ? payload.pages : true,
    retireAfterDays: typeof payload.retireAfterDays === "number" && payload.retireAfterDays > 0 ? payload.retireAfterDays : null,
    ...(llmBudget !== undefined ? { llmBudget } : {}),
  };
}
