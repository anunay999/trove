import type { GraphEdge, GraphNode } from "./contracts.js";
import type { GraphLintFinding } from "./graphCore.js";

/**
 * Deterministic atom vitality classifier.
 *
 * Every memory in Trove has a living state derived purely from its observed
 * signals — ACT-R recency/frequency activation, structural degree, supersession
 * edges, and open lint findings — with zero LLM calls and zero idle cost.
 */
export type VitalityState = "thriving" | "steady" | "fading" | "contested" | "superseded";

export type NodeVitality = {
  nodeId: string;
  state: VitalityState;
  vitalityScore: number;
  reason: string;
  degree: number;
};

export type VitalityAttentionKind =
  | "contradiction"
  | "duplicate"
  | "weak_evidence"
  | "revived_supersession"
  | "missing_evidence"
  | "fading_hub";

export type VitalityAttentionItem = {
  nodeId: string;
  slug: string;
  title: string;
  kind: VitalityAttentionKind;
  state: VitalityState;
  degree: number;
  message: string;
};

export type VitalityCounts = Record<VitalityState, number>;

export type VitalitySummary = {
  counts: VitalityCounts;
  averageScore: number;
  attention: VitalityAttentionItem[];
};

const DAY_MS = 24 * 60 * 60 * 1000;
const ACCESS_DECAY_MS = 14 * DAY_MS;
const UPDATE_DECAY_MS = 21 * DAY_MS;
const THRIVING_ACCESS_WINDOW_MS = 14 * DAY_MS;
const THRIVING_RECENT_WINDOW_MS = 7 * DAY_MS;
const THRIVING_HUB_UPDATE_WINDOW_MS = 3 * DAY_MS;
const FADING_IDLE_LOW_ACCESS_MS = 30 * DAY_MS;
const FADING_IDLE_ANY_MS = 60 * DAY_MS;
const THRIVING_SCORE_FLOOR = 0.65;
const FADING_SCORE_CEILING = 0.25;
export const HUB_DEGREE_THRESHOLD = 3;

const ATTENTION_PRIORITY: Record<VitalityAttentionKind, number> = {
  contradiction: 0,
  revived_supersession: 1,
  duplicate: 2,
  weak_evidence: 3,
  fading_hub: 4,
  missing_evidence: 5,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round3(value: number): number {
  return Math.round(clamp01(value) * 1000) / 1000;
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatDaysAgo(ageMs: number): string {
  const days = Math.max(0, Math.floor(ageMs / DAY_MS));
  if (days === 0) return "today";
  if (days === 1) return "1 day ago";
  return `${days} days ago`;
}

export type ClassifyNodeInput = {
  node: GraphNode;
  degree: number;
  findings: GraphLintFinding[];
  supersededByTitle: string | null;
  revivedSupersession: boolean;
  nowMs: number;
};

/**
 * Pure, deterministic vitality classification for a single node.
 */
export function classifyNodeVitality(input: ClassifyNodeInput): NodeVitality {
  const { node, degree, findings, supersededByTitle, revivedSupersession, nowMs } = input;

  const lastAccessedMs = parseMs(node.lastAccessedAt);
  const updatedMs = parseMs(node.updatedAt) ?? nowMs;
  const accessAgeMs = lastAccessedMs === null ? Infinity : Math.max(0, nowMs - lastAccessedMs);
  const updateAgeMs = Math.max(0, nowMs - updatedMs);
  const idleAgeMs = Math.min(accessAgeMs, updateAgeMs);

  const accessRecency = lastAccessedMs === null ? 0 : Math.exp(-accessAgeMs / ACCESS_DECAY_MS);
  const updateRecency = Math.exp(-updateAgeMs / UPDATE_DECAY_MS);
  const frequency = Math.min(1, Math.log1p(Math.max(0, node.accessCount)) / Math.log(21));
  const degreeBoost = Math.min(0.15, (Math.log1p(Math.max(0, degree)) / Math.log(21)) * 0.15);

  const baseScore = clamp01(
    0.45 * Math.max(accessRecency, updateRecency * 0.85) + 0.40 * frequency + degreeBoost,
  );

  if (supersededByTitle !== null) {
    return {
      nodeId: node.id,
      state: "superseded",
      vitalityScore: round3(Math.min(0.15, baseScore * 0.2)),
      reason: supersededByTitle ? `Superseded by "${supersededByTitle}"` : "Superseded by a newer memory",
      degree,
    };
  }

  const codes = new Set(findings.map((finding) => finding.code));

  if (codes.has("reconcile_contradiction")) {
    return {
      nodeId: node.id,
      state: "contested",
      vitalityScore: round3(baseScore * 0.5),
      reason: "Contradicts another memory",
      degree,
    };
  }

  if (revivedSupersession) {
    return {
      nodeId: node.id,
      state: "contested",
      vitalityScore: round3(baseScore * 0.6),
      reason: "Revised after being superseded",
      degree,
    };
  }

  if (codes.has("reconcile_duplicate")) {
    return {
      nodeId: node.id,
      state: "contested",
      vitalityScore: round3(Math.max(0.1, baseScore - 0.25)),
      reason: "Possible duplicate of another memory",
      degree,
    };
  }

  if (codes.has("weak_evidence")) {
    return {
      nodeId: node.id,
      state: "contested",
      vitalityScore: round3(Math.max(0.1, baseScore - 0.25)),
      reason: "Cited evidence weakly supports this memory",
      degree,
    };
  }

  let adjustedScore = baseScore;
  if (codes.has("missing_evidence")) adjustedScore -= 0.08;
  if (codes.has("orphan_node")) adjustedScore -= 0.08;
  const finalScore = round3(adjustedScore);

  const recentlyRecalled =
    (node.accessCount >= 2 && accessAgeMs <= THRIVING_ACCESS_WINDOW_MS) ||
    (node.accessCount >= 1 && accessAgeMs <= THRIVING_RECENT_WINDOW_MS);
  const activeFreshHub = updateAgeMs <= THRIVING_HUB_UPDATE_WINDOW_MS && degree >= HUB_DEGREE_THRESHOLD;

  if (finalScore >= THRIVING_SCORE_FLOOR && (recentlyRecalled || activeFreshHub)) {
    const reason = recentlyRecalled
      ? `Recalled ${node.accessCount}×, last ${formatDaysAgo(accessAgeMs)}`
      : `Active hub with ${degree} links, updated ${formatDaysAgo(updateAgeMs)}`;
    return {
      nodeId: node.id,
      state: "thriving",
      vitalityScore: finalScore,
      reason,
      degree,
    };
  }

  const isIdleFading =
    finalScore < FADING_SCORE_CEILING ||
    (idleAgeMs >= FADING_IDLE_LOW_ACCESS_MS && node.accessCount <= 1) ||
    idleAgeMs >= FADING_IDLE_ANY_MS;

  if (isIdleFading) {
    const idleDays = Math.floor(idleAgeMs / DAY_MS);
    const reason =
      codes.has("orphan_node") && idleDays < 30
        ? "Unlinked with low activation"
        : idleDays >= 1
          ? `Untouched for ${idleDays} day${idleDays === 1 ? "" : "s"}`
          : "Low activation";
    return {
      nodeId: node.id,
      state: "fading",
      vitalityScore: finalScore,
      reason,
      degree,
    };
  }

  const reason =
    node.accessCount > 0 && lastAccessedMs !== null
      ? `Recalled ${node.accessCount}×, last ${formatDaysAgo(accessAgeMs)}`
      : `Updated ${formatDaysAgo(updateAgeMs)}`;

  return {
    nodeId: node.id,
    state: "steady",
    vitalityScore: finalScore,
    reason,
    degree,
  };
}

/**
 * Classify every non-view node in a graph snapshot and build a rollup summary.
 */
export function classifyGraphVitality(
  nodes: GraphNode[],
  edges: GraphEdge[],
  lintFindings: GraphLintFinding[],
  now: Date = new Date(),
): { byNodeId: Map<string, NodeVitality>; summary: VitalitySummary } {
  const nowMs = now.getTime();
  const contentNodes = nodes.filter((node) => node.type !== "view");
  const nodeById = new Map(contentNodes.map((node) => [node.id, node]));
  const activeEdges = edges.filter((edge) => edge.expiredAt === null);

  const degree = new Map<string, number>();
  const edgeById = new Map<string, GraphEdge>();
  for (const edge of activeEdges) {
    edgeById.set(edge.id, edge);
    if (!nodeById.has(edge.fromNodeId) || !nodeById.has(edge.toNodeId)) continue;
    degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
    degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
  }

  // Incoming active `supersedes` edge marks target as superseded when recorded
  // at or after target's latest update (mirrors memoryIndex.ts semantics).
  const supersededByTitle = new Map<string, string>();
  for (const edge of activeEdges) {
    if (edge.predicate !== "supersedes") continue;
    const target = nodeById.get(edge.toNodeId);
    if (!target) continue;
    const edgeMs = parseMs(edge.recordedAt);
    const targetMs = parseMs(target.updatedAt);
    if (edgeMs !== null && targetMs !== null && edgeMs >= targetMs) {
      const successor = nodeById.get(edge.fromNodeId);
      supersededByTitle.set(target.id, successor?.title ?? "");
    }
  }

  const findingsByNode = new Map<string, GraphLintFinding[]>();
  const revivedNodes = new Map<string, GraphLintFinding>();
  for (const finding of lintFindings) {
    if (finding.entityTable === "node" && finding.entityId) {
      const list = findingsByNode.get(finding.entityId);
      if (list) list.push(finding);
      else findingsByNode.set(finding.entityId, [finding]);
    } else if (finding.code === "revised_after_superseded" && finding.entityTable === "edge" && finding.entityId) {
      const edge = edgeById.get(finding.entityId);
      if (edge && nodeById.has(edge.toNodeId)) {
        revivedNodes.set(edge.toNodeId, finding);
      }
    }
  }

  const counts: VitalityCounts = {
    thriving: 0,
    steady: 0,
    fading: 0,
    contested: 0,
    superseded: 0,
  };
  const byNodeId = new Map<string, NodeVitality>();
  const attentionCandidates: VitalityAttentionItem[] = [];
  let scoreTotal = 0;

  for (const node of contentNodes) {
    const nodeFindings = findingsByNode.get(node.id) ?? [];
    const nodeDegree = degree.get(node.id) ?? 0;
    const revivedFinding = revivedNodes.get(node.id);
    const vitality = classifyNodeVitality({
      node,
      degree: nodeDegree,
      findings: nodeFindings,
      supersededByTitle: supersededByTitle.get(node.id) ?? null,
      revivedSupersession: Boolean(revivedFinding),
      nowMs,
    });
    byNodeId.set(node.id, vitality);
    counts[vitality.state] += 1;
    scoreTotal += vitality.vitalityScore;

    if (vitality.state === "superseded") continue;

    const contradiction = nodeFindings.find((f) => f.code === "reconcile_contradiction");
    const duplicate = nodeFindings.find((f) => f.code === "reconcile_duplicate");
    const weakEvidence = nodeFindings.find((f) => f.code === "weak_evidence");
    const missingEvidence = nodeFindings.find((f) => f.code === "missing_evidence");

    if (contradiction) {
      attentionCandidates.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        kind: "contradiction",
        state: vitality.state,
        degree: nodeDegree,
        message: contradiction.message,
      });
    } else if (revivedFinding) {
      attentionCandidates.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        kind: "revived_supersession",
        state: vitality.state,
        degree: nodeDegree,
        message: revivedFinding.message,
      });
    } else if (duplicate) {
      attentionCandidates.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        kind: "duplicate",
        state: vitality.state,
        degree: nodeDegree,
        message: duplicate.message,
      });
    } else if (weakEvidence) {
      attentionCandidates.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        kind: "weak_evidence",
        state: vitality.state,
        degree: nodeDegree,
        message: weakEvidence.message,
      });
    } else if (vitality.state === "fading" && nodeDegree >= HUB_DEGREE_THRESHOLD) {
      attentionCandidates.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        kind: "fading_hub",
        state: vitality.state,
        degree: nodeDegree,
        message: `Hub "${node.title}" (${nodeDegree} links) is fading — ${vitality.reason.toLowerCase()}.`,
      });
    } else if (missingEvidence && nodeDegree >= HUB_DEGREE_THRESHOLD) {
      attentionCandidates.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        kind: "missing_evidence",
        state: vitality.state,
        degree: nodeDegree,
        message: `Active hub "${node.title}" (${nodeDegree} links) has no cited evidence.`,
      });
    }
  }

  attentionCandidates.sort(
    (left, right) =>
      ATTENTION_PRIORITY[left.kind] - ATTENTION_PRIORITY[right.kind] ||
      right.degree - left.degree ||
      left.title.localeCompare(right.title),
  );

  return {
    byNodeId,
    summary: {
      counts,
      averageScore: contentNodes.length > 0 ? round3(scoreTotal / contentNodes.length) : 0,
      attention: attentionCandidates.slice(0, 12),
    },
  };
}

/**
 * Summarize vitality counts and top attention items across a graph snapshot.
 */
export function summarizeVitality(
  nodes: GraphNode[],
  edges: GraphEdge[],
  lintFindings: GraphLintFinding[],
  now: Date = new Date(),
): VitalitySummary {
  return classifyGraphVitality(nodes, edges, lintFindings, now).summary;
}
