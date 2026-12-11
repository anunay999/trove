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

export interface DotSwarmSeries {
  key: string;
  label: string;
  hint?: string;
  total: number;
  buckets: number[];
}

export interface DotSwarmData {
  axisLabel: string;
  labels: string[];
  series: DotSwarmSeries[];
}

const SWARM_BUCKET_COUNT = 24;
const HOUR_MS = 60 * 60 * 1000;
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const NODE_TYPE_META: Record<string, { label: string; hint: string }> = {
  claim: { label: "Claim", hint: "Facts & assertions" },
  entity: { label: "Entity", hint: "Named concepts & subjects" },
  decision: { label: "Decision", hint: "Choices & rationale" },
  project: { label: "Project", hint: "Initiatives & workstreams" },
  pattern: { label: "Pattern", hint: "Reusable workflows" },
  domain: { label: "Domain", hint: "Knowledge areas" },
  person: { label: "Person", hint: "People & collaborators" },
  infrastructure: { label: "Infra", hint: "Systems & services" },
  task: { label: "Task", hint: "Action items" },
  question: { label: "Question", hint: "Open questions" },
  community: { label: "Topic", hint: "Topic clusters" },
  view: { label: "View", hint: "Saved views" },
};

function emptySwarmBuckets(): number[] {
  return Array.from({ length: SWARM_BUCKET_COUNT }, () => 0);
}

function formatNodeTypeMeta(key: string): { label: string; hint?: string } {
  const known = NODE_TYPE_META[key];
  if (known) return known;
  return {
    label: key.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase()),
  };
}

function formatUtcMonthDay(ms: number, includeYear = false): string {
  const date = new Date(ms);
  const base = `${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
  return includeYear ? `${base} '${String(date.getUTCFullYear()).slice(-2)}` : base;
}

function formatUtcHour(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getUTCHours()).padStart(2, "0")}:00`;
}

function formatUtcDayHour(ms: number): string {
  const date = new Date(ms);
  return `${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()} ${String(date.getUTCHours()).padStart(2, "0")}h`;
}

/**
 * Bucket live memories by top node types across 24 real time intervals.
 *
 * Uses up to 4 tracks: when >4 distinct types exist, top 3 get dedicated
 * tracks and the rest fold into "Other" so every memory is accounted for
 * (`sum(buckets) === total`). Adapts the 24-column axis to the graph's real
 * span (24h, 2-12d, 24d, or full date span) with outlier folding so rare
 * ancient imports never compress recent history into a single column.
 */
export function buildCompositionSwarm(
  rows: ReadonlyArray<{ type: GraphNode["type"]; createdAt: string }>,
  now: Date = new Date(),
): DotSwarmData {
  const nowMs = now.getTime();
  const todayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS;

  if (rows.length === 0) {
    const startDayMs = todayStartMs - (SWARM_BUCKET_COUNT - 1) * DAY_MS;
    return {
      axisLabel: "Last 24 days",
      labels: Array.from({ length: SWARM_BUCKET_COUNT }, (_, i) =>
        formatUtcMonthDay(startDayMs + i * DAY_MS),
      ),
      series: [],
    };
  }

  const parsed = rows.map((row) => {
    const raw = parseMs(row.createdAt);
    const ms = raw === null ? nowMs : Math.min(nowMs, raw);
    return { type: row.type, ms };
  });

  const sortedMs = parsed.map((row) => row.ms).sort((a, b) => a - b);
  const rawMinMs = sortedMs[0] ?? nowMs;
  let anchorMs = rawMinMs;
  let hasOlderFold = false;
  if (sortedMs.length >= 20) {
    const p05Ms = sortedMs[Math.floor(sortedMs.length * 0.05)] ?? rawMinMs;
    const p05Span = Math.max(0, nowMs - p05Ms);
    if (p05Span > 0 && nowMs - rawMinMs > 3 * p05Span) {
      anchorMs = p05Ms;
      hasOlderFold = true;
    }
  }
  const spanMs = Math.max(0, nowMs - anchorMs);

  let axisLabel: string;
  let labels: string[];
  let bucketFor: (ms: number) => number;

  if (spanMs < DAY_MS) {
    const endHourMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
    const startHourMs = endHourMs - SWARM_BUCKET_COUNT * HOUR_MS;
    axisLabel = hasOlderFold ? "Last 24 hours (incl. earlier)" : "Last 24 hours";
    labels = Array.from({ length: SWARM_BUCKET_COUNT }, (_, i) => {
      const label = formatUtcHour(startHourMs + i * HOUR_MS);
      return i === 0 && hasOlderFold ? `≤${label}` : label;
    });
    bucketFor = (ms) =>
      ms < startHourMs
        ? 0
        : Math.min(SWARM_BUCKET_COUNT - 1, Math.floor((ms - startHourMs) / HOUR_MS));
  } else if (spanMs >= 12 * DAY_MS && spanMs <= SWARM_BUCKET_COUNT * DAY_MS) {
    const startDayMs = todayStartMs - (SWARM_BUCKET_COUNT - 1) * DAY_MS;
    axisLabel = hasOlderFold ? "Last 24 days (incl. earlier)" : "Last 24 days";
    labels = Array.from({ length: SWARM_BUCKET_COUNT }, (_, i) => {
      const label = formatUtcMonthDay(startDayMs + i * DAY_MS);
      return i === 0 && hasOlderFold ? `≤${label}` : label;
    });
    bucketFor = (ms) =>
      ms < startDayMs
        ? 0
        : Math.min(SWARM_BUCKET_COUNT - 1, Math.floor((ms - startDayMs) / DAY_MS));
  } else if (spanMs < 12 * DAY_MS) {
    const stepMs = spanMs / SWARM_BUCKET_COUNT;
    const daysSpan = Math.max(2, Math.ceil(spanMs / DAY_MS));
    axisLabel = hasOlderFold ? `Last ${daysSpan} days (incl. earlier)` : `Last ${daysSpan} days`;
    labels = Array.from({ length: SWARM_BUCKET_COUNT }, (_, i) => {
      const label = formatUtcDayHour(anchorMs + (i + 0.5) * stepMs);
      return i === 0 && hasOlderFold ? `≤${label}` : label;
    });
    bucketFor = (ms) =>
      ms <= anchorMs
        ? 0
        : Math.min(SWARM_BUCKET_COUNT - 1, Math.floor(((ms - anchorMs) / spanMs) * SWARM_BUCKET_COUNT));
  } else {
    const startDayMs = Math.floor(anchorMs / DAY_MS) * DAY_MS;
    const endDayMs = todayStartMs + DAY_MS;
    const totalSpanMs = Math.max(DAY_MS, endDayMs - startDayMs);
    const stepMs = totalSpanMs / SWARM_BUCKET_COUNT;
    const includeYear = totalSpanMs > 300 * DAY_MS;
    axisLabel = `${formatUtcMonthDay(startDayMs, includeYear)} – ${formatUtcMonthDay(nowMs, includeYear)}`;
    labels = Array.from({ length: SWARM_BUCKET_COUNT }, (_, i) => {
      const label = formatUtcMonthDay(startDayMs + (i + 0.5) * stepMs, includeYear);
      return i === 0 && hasOlderFold ? `≤${label}` : label;
    });
    bucketFor = (ms) =>
      ms <= startDayMs
        ? 0
        : Math.min(SWARM_BUCKET_COUNT - 1, Math.floor(((ms - startDayMs) / totalSpanMs) * SWARM_BUCKET_COUNT));
  }

  const typeCounts = new Map<string, number>();
  for (const row of parsed) {
    typeCounts.set(row.type, (typeCounts.get(row.type) ?? 0) + 1);
  }
  const rankedTypes = [...typeCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([type]) => type);

  const hasOther = rankedTypes.length > 4;
  const primaryTypes = hasOther ? rankedTypes.slice(0, 3) : rankedTypes;
  const trackIndexByType = new Map<string, number>();
  const series: DotSwarmSeries[] = primaryTypes.map((type, idx) => {
    trackIndexByType.set(type, idx);
    const meta = formatNodeTypeMeta(type);
    return {
      key: type,
      label: meta.label,
      ...(meta.hint ? { hint: meta.hint } : {}),
      total: 0,
      buckets: emptySwarmBuckets(),
    };
  });

  if (hasOther) {
    const otherCount = rankedTypes.length - 3;
    series.push({
      key: "other",
      label: "Other",
      hint: `${otherCount} other type${otherCount === 1 ? "" : "s"}`,
      total: 0,
      buckets: emptySwarmBuckets(),
    });
  }

  for (const row of parsed) {
    const trackIdx = trackIndexByType.get(row.type) ?? (hasOther ? 3 : -1);
    if (trackIdx < 0) continue;
    const track = series[trackIdx]!;
    const bucketIdx = bucketFor(row.ms);
    track.buckets[bucketIdx] = (track.buckets[bucketIdx] ?? 0) + 1;
    track.total += 1;
  }

  return { axisLabel, labels, series };
}

/**
 * Bucket classified nodes across 4 unmistakable vitality tracks over 24 real
 * vitality-score bands (0% → 100%).
 *
 * `contested` and `superseded` combine into the `attention` ("Needs review")
 * track so all 4 tracks partition 100% of non-view memories cleanly and show
 * thriving memories clustered on the right while fading/attention ones trail
 * across the lower score bands.
 */
export function buildVitalitySwarm(byNodeId: Map<string, NodeVitality>): DotSwarmData {
  const labels = Array.from({ length: SWARM_BUCKET_COUNT }, (_, i) => {
    const lo = Math.round((i / SWARM_BUCKET_COUNT) * 100);
    const hi = Math.round(((i + 1) / SWARM_BUCKET_COUNT) * 100);
    return `${lo}–${hi}%`;
  });

  const series: DotSwarmSeries[] = [
    {
      key: "thriving",
      label: "Thriving",
      hint: "Recalled or updated recently",
      total: 0,
      buckets: emptySwarmBuckets(),
    },
    {
      key: "steady",
      label: "Steady",
      hint: "Healthy & grounded",
      total: 0,
      buckets: emptySwarmBuckets(),
    },
    {
      key: "fading",
      label: "Going stale",
      hint: "Untouched & decaying",
      total: 0,
      buckets: emptySwarmBuckets(),
    },
    {
      key: "attention",
      label: "Needs review",
      hint: "Replaced, weak, or conflicted",
      total: 0,
      buckets: emptySwarmBuckets(),
    },
  ];

  const trackForState = (state: VitalityState): number => {
    switch (state) {
      case "thriving":
        return 0;
      case "steady":
        return 1;
      case "fading":
        return 2;
      case "contested":
      case "superseded":
        return 3;
    }
  };

  for (const vitality of byNodeId.values()) {
    const track = series[trackForState(vitality.state)]!;
    const bucketIdx = Math.min(SWARM_BUCKET_COUNT - 1, Math.floor(clamp01(vitality.vitalityScore) * SWARM_BUCKET_COUNT));
    track.buckets[bucketIdx] = (track.buckets[bucketIdx] ?? 0) + 1;
    track.total += 1;
  }

  return {
    axisLabel: "Vitality score (0% → 100%)",
    labels,
    series,
  };
}
