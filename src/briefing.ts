import type { GraphEdge, GraphNode, GraphSource, TextUnit } from "./contracts.js";
import { isDreamPage } from "./dream.js";
import { isSmokeEvent } from "./events.js";
import {
  ownerScope,
  sha256,
  type GraphEvent,
  type GraphLintFinding,
  type GraphOperationContext,
  type GraphStore,
  type TopicBriefCacheEntry,
} from "./graphCore.js";
import {
  classifyGraphVitality,
  HUB_DEGREE_THRESHOLD,
  type VitalityAttentionKind,
  type VitalityCounts,
  type VitalityState,
} from "./vitality.js";

const DEFAULT_WINDOW_HOURS = 24;
const FALLBACK_WINDOW_HOURS = 24 * 7;
const DEFAULT_MAX_ATTENTION = 6;
const DEFAULT_MAX_TOPICS = 6;
const BRIEFING_EVENT_SCAN_LIMIT = 500;
const BRIEF_NEIGHBORHOOD_LIMIT = 120;
const TOPIC_BRIEF_MEMORY_CACHE_MAX = 256;

const HUB_TYPES = new Set<GraphNode["type"]>([
  "entity",
  "project",
  "domain",
  "person",
  "infrastructure",
  "community",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MorningBriefingOptions = {
  now?: Date;
  windowHours?: number;
  fallbackWindowHours?: number;
  maxAttention?: number;
  maxTopics?: number;
};

export type MorningBriefingActivity = {
  newMemories: number;
  updatedMemories: number;
  newSources: number;
  supersessions: number;
  recalls: number;
};

export type MorningBriefingAttentionItem = {
  nodeId: string;
  slug: string;
  title: string;
  kind: VitalityAttentionKind;
  message: string;
};

export type MorningBriefingTopic = {
  nodeId: string;
  slug: string;
  title: string;
  type: GraphNode["type"];
  nodeCount: number;
  vitality: VitalityState;
  updatedAt: string;
};

export type MorningBriefing = {
  headline: string;
  since: string;
  windowHours: number;
  generatedAt: string;
  activity: MorningBriefingActivity;
  vitality: VitalityCounts;
  attention: MorningBriefingAttentionItem[];
  topics: MorningBriefingTopic[];
};

export type TopicBriefCitation = {
  sourceId: string;
  title: string;
  kind: GraphSource["kind"];
  uri: string | null;
  excerpt: string;
};

export type TopicBriefItem = {
  nodeId: string;
  slug: string;
  title: string;
  type: GraphNode["type"];
  predicate: string;
  direction: "inbound" | "outbound";
  summary: string | null;
  vitality: VitalityState;
  updatedAt: string;
  supersededBy?: { nodeId: string; slug: string; title: string };
};

export type TopicBriefOpenQuestion = {
  nodeId: string;
  slug: string;
  title: string;
  kind: string;
  message: string;
};

export type TopicBrief = {
  nodeId: string;
  slug: string;
  title: string;
  type: GraphNode["type"];
  vitality: VitalityState;
  vitalityScore: number;
  vitalityReason: string;
  updatedAt: string;
  compiledAt: string;
  cached: boolean;
  sourceFingerprint: string;
  markdown: string;
  activeBeliefs: TopicBriefItem[];
  supersededBeliefs: TopicBriefItem[];
  citations: TopicBriefCitation[];
  openQuestions: TopicBriefOpenQuestion[];
};

// Bounded fallback cache used when the active GraphStore has no Postgres cache
// table (in-memory driver or unit tests). Weakly keyed per store instance so
// separate test stores never leak cached markdown across suites.
const memoryBriefCache = new WeakMap<GraphStore, Map<string, TopicBriefCacheEntry>>();

function getMemoryCache(store: GraphStore): Map<string, TopicBriefCacheEntry> {
  let cache = memoryBriefCache.get(store);
  if (!cache) {
    cache = new Map();
    memoryBriefCache.set(store, cache);
  }
  return cache;
}

function readMemoryCache(store: GraphStore, ownerId: string, nodeId: string): TopicBriefCacheEntry | null {
  const cache = getMemoryCache(store);
  const key = `${ownerId}:${nodeId}`;
  const hit = cache.get(key);
  if (!hit) return null;
  // Refresh insertion order for LRU eviction.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function writeMemoryCache(store: GraphStore, entry: TopicBriefCacheEntry): void {
  const cache = getMemoryCache(store);
  const key = `${entry.ownerId}:${entry.nodeId}`;
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > TOPIC_BRIEF_MEMORY_CACHE_MAX) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function countWindowActivity(input: {
  sinceMs: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  events: GraphEvent[];
  sources: GraphSource[];
}): MorningBriefingActivity {
  const { sinceMs, nodes, edges, events, sources } = input;
  let newMemories = 0;
  let updatedMemories = 0;
  let ingestEvents = 0;

  for (const event of events) {
    if (isSmokeEvent(event)) continue;
    if (parseMs(event.createdAt) < sinceMs) continue;
    if (event.action === "capture" || event.action === "create_node") newMemories += 1;
    else if (event.action === "update" || event.action === "update_node") updatedMemories += 1;
    else if (event.action === "ingest") ingestEvents += 1;
  }

  let sourcesInWindow = 0;
  for (const source of sources) {
    if (parseMs(source.createdAt) >= sinceMs) sourcesInWindow += 1;
  }
  const newSources = Math.max(ingestEvents, sourcesInWindow);

  let supersessions = 0;
  for (const edge of edges) {
    if (edge.predicate === "supersedes" && edge.expiredAt === null && parseMs(edge.recordedAt) >= sinceMs) {
      supersessions += 1;
    } else if (edge.invalidationReason === "superseded" && edge.expiredAt && parseMs(edge.expiredAt) >= sinceMs) {
      supersessions += 1;
    }
  }

  let recalls = 0;
  for (const node of nodes) {
    if (node.type === "view") continue;
    if (node.lastAccessedAt && parseMs(node.lastAccessedAt) >= sinceMs) {
      recalls += 1;
    }
  }

  return { newMemories, updatedMemories, newSources, supersessions, recalls };
}

function activityTotal(activity: MorningBriefingActivity): number {
  return (
    activity.newMemories +
    activity.updatedMemories +
    activity.newSources +
    activity.supersessions +
    activity.recalls
  );
}

function windowLabel(windowHours: number): string {
  if (windowHours <= 24) return "in the last 24h";
  const days = Math.round(windowHours / 24);
  if (days === 7) return "in the last 7 days";
  return `in the last ${days} days`;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function composeHeadline(input: {
  nodeCount: number;
  windowHours: number;
  activity: MorningBriefingActivity;
  vitality: VitalityCounts;
  attention: MorningBriefingAttentionItem[];
}): string {
  const { nodeCount, windowHours, activity, vitality, attention } = input;
  if (nodeCount === 0) {
    return "Your memory graph is empty — save your first durable fact from any connected agent.";
  }

  const conflicts = attention.filter(
    (item) => item.kind === "contradiction" || item.kind === "revived_supersession" || item.kind === "duplicate",
  ).length;
  const fadingHubs = attention.filter((item) => item.kind === "fading_hub").length;

  const parts: string[] = [];
  if (activity.newMemories > 0) parts.push(plural(activity.newMemories, "new memory", "new memories"));
  if (activity.updatedMemories > 0) parts.push(plural(activity.updatedMemories, "update"));
  if (activity.newSources > 0) parts.push(plural(activity.newSources, "source"));
  if (activity.supersessions > 0) parts.push(plural(activity.supersessions, "supersession"));
  if (activity.recalls > 0 && parts.length < 3) parts.push(plural(activity.recalls, "recalled memory", "recalled memories"));

  const span = windowLabel(windowHours);

  if (parts.length > 0) {
    const activityPhrase =
      parts.length === 1
        ? parts[0]!
        : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
    const lead = `${activityPhrase.charAt(0).toUpperCase()}${activityPhrase.slice(1)} ${span}`;
    if (conflicts > 0) {
      return `${lead}; ${plural(conflicts, "conflict")} need${conflicts === 1 ? "s" : ""} review.`;
    }
    if (fadingHubs > 0) {
      return `${lead}, with ${plural(fadingHubs, "active hub")} starting to fade.`;
    }
    if (vitality.thriving > 0) {
      return `${lead} across ${plural(vitality.thriving, "thriving memory", "thriving memories")}.`;
    }
    return `${lead}.`;
  }

  if (conflicts > 0) {
    return `Quiet ${windowHours <= 24 ? "day" : "week"} — ${plural(conflicts, "conflict")} in ${plural(nodeCount, "memory", "memories")} need${conflicts === 1 ? "s" : ""} review.`;
  }
  if (fadingHubs > 0) {
    return `Quiet ${windowHours <= 24 ? "day" : "week"} — ${plural(vitality.steady + vitality.thriving, "active memory", "active memories")}, with ${plural(fadingHubs, "hub")} starting to fade.`;
  }
  return `Quiet ${windowHours <= 24 ? "day" : "week"} — ${plural(nodeCount, "memory", "memories")} steady with no open conflicts.`;
}

/**
 * Build a fast, deterministic, zero-LLM Morning Briefing for the caller's graph.
 */
export async function buildMorningBriefing(
  store: GraphStore,
  context?: GraphOperationContext,
  options: MorningBriefingOptions = {},
): Promise<MorningBriefing> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const primaryHours = Math.max(1, options.windowHours ?? DEFAULT_WINDOW_HOURS);
  const fallbackHours = Math.max(primaryHours, options.fallbackWindowHours ?? FALLBACK_WINDOW_HOURS);
  const maxAttention = Math.max(1, options.maxAttention ?? DEFAULT_MAX_ATTENTION);
  const maxTopics = Math.max(1, options.maxTopics ?? DEFAULT_MAX_TOPICS);

  const [snapshot, lintReport, sources, eventPage] = await Promise.all([
    store.exportGraph(context, { includeContent: false }),
    store.lint(context),
    store.sources({ limit: 500 }, context),
    store.events({ limit: BRIEFING_EVENT_SCAN_LIMIT, order: "desc" }, context),
  ]);

  const contentNodes = snapshot.nodes.filter((node) => node.type !== "view");
  const { byNodeId, summary: vitalitySummary } = classifyGraphVitality(
    contentNodes,
    snapshot.edges,
    lintReport.findings,
    now,
  );

  let windowHours = primaryHours;
  let sinceMs = nowMs - primaryHours * 60 * 60 * 1000;
  let activity = countWindowActivity({
    sinceMs,
    nodes: contentNodes,
    edges: snapshot.edges,
    events: eventPage.events,
    sources,
  });

  if (activityTotal(activity) === 0 && fallbackHours > primaryHours) {
    windowHours = fallbackHours;
    sinceMs = nowMs - fallbackHours * 60 * 60 * 1000;
    activity = countWindowActivity({
      sinceMs,
      nodes: contentNodes,
      edges: snapshot.edges,
      events: eventPage.events,
      sources,
    });
  }

  // Build adjacency for active edges to rank top living topic hubs.
  const nodeById = new Map(contentNodes.map((node) => [node.id, node]));
  const neighbors = new Map<string, Set<string>>();
  for (const edge of snapshot.edges) {
    if (edge.expiredAt !== null) continue;
    if (!nodeById.has(edge.fromNodeId) || !nodeById.has(edge.toNodeId)) continue;
    if (edge.fromNodeId === edge.toNodeId) continue;
    let fromSet = neighbors.get(edge.fromNodeId);
    if (!fromSet) {
      fromSet = new Set();
      neighbors.set(edge.fromNodeId, fromSet);
    }
    fromSet.add(edge.toNodeId);
    let toSet = neighbors.get(edge.toNodeId);
    if (!toSet) {
      toSet = new Set();
      neighbors.set(edge.toNodeId, toSet);
    }
    toSet.add(edge.fromNodeId);
  }

  const dayMs = 24 * 60 * 60 * 1000;
  const candidateTopics = contentNodes
    .filter((node) => {
      if (isDreamPage(node)) return false;
      const v = byNodeId.get(node.id);
      if (v?.state === "superseded") return false;
      return true;
    })
    .map((node) => {
      const peerIds = neighbors.get(node.id) ?? new Set<string>();
      const v = byNodeId.get(node.id);
      const isHubType = HUB_TYPES.has(node.type);
      // Latest update across the hub and its 1-hop peers.
      let freshestMs = parseMs(node.updatedAt);
      for (const peerId of peerIds) {
        const peer = nodeById.get(peerId);
        if (peer) freshestMs = Math.max(freshestMs, parseMs(peer.updatedAt));
      }
      const ageDays = Math.max(0, (nowMs - freshestMs) / dayMs);
      const recencyBonus = Math.exp(-ageDays / 14) * 3;
      const accessBonus = Math.min(2, Math.log1p(node.accessCount) * 0.6);
      const typeBonus = isHubType ? 2 : 0;
      const rankScore = peerIds.size * 2 + typeBonus + recencyBonus + accessBonus;
      return {
        node,
        peerCount: peerIds.size,
        isHubType,
        vitality: v?.state ?? "steady",
        freshestIso: freshestMs > 0 ? new Date(freshestMs).toISOString() : node.updatedAt,
        rankScore,
      };
    });

  // Prefer hubs with links; fall back to any remaining nodes if the graph is sparse.
  const linkedHubs = candidateTopics.filter((item) => item.peerCount > 0 && (item.isHubType || item.peerCount >= 2));
  const pool = linkedHubs.length > 0 ? linkedHubs : candidateTopics.filter((item) => item.peerCount > 0 || item.isHubType);
  const selectedTopics = (pool.length > 0 ? pool : candidateTopics)
    .sort((left, right) => right.rankScore - left.rankScore || left.node.title.localeCompare(right.node.title))
    .slice(0, maxTopics)
    .map((item): MorningBriefingTopic => ({
      nodeId: item.node.id,
      slug: item.node.slug,
      title: item.node.title,
      type: item.node.type,
      nodeCount: item.peerCount + 1,
      vitality: item.vitality,
      updatedAt: item.freshestIso,
    }));

  const attention: MorningBriefingAttentionItem[] = vitalitySummary.attention
    .slice(0, maxAttention)
    .map((item) => ({
      nodeId: item.nodeId,
      slug: item.slug,
      title: item.title,
      kind: item.kind,
      message: item.message,
    }));

  const headline = composeHeadline({
    nodeCount: contentNodes.length,
    windowHours,
    activity,
    vitality: vitalitySummary.counts,
    attention,
  });

  return {
    headline,
    since: new Date(sinceMs).toISOString(),
    windowHours,
    generatedAt: now.toISOString(),
    activity,
    vitality: vitalitySummary.counts,
    attention,
    topics: selectedTopics,
  };
}

function cleanLine(text: string | null | undefined, maxLen = 220): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

function computeTopicBriefFingerprint(input: {
  hub: GraphNode;
  neighbors: GraphNode[];
  edges: GraphEdge[];
  findings: GraphLintFinding[];
  supersededMap: Map<string, { byNodeId: string; byTitle: string }>;
  evidenceMap: Map<string, TextUnit[]>;
}): string {
  const payload = {
    v: 1,
    hub: {
      id: input.hub.id,
      revisionId: input.hub.revisionId,
      slug: input.hub.slug,
      title: input.hub.title,
      type: input.hub.type,
      updatedAt: input.hub.updatedAt,
    },
    neighbors: [...input.neighbors]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((node) => ({
        id: node.id,
        revisionId: node.revisionId,
        slug: node.slug,
        title: node.title,
        type: node.type,
        updatedAt: node.updatedAt,
      })),
    edges: [...input.edges]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((edge) => ({
        id: edge.id,
        from: edge.fromNodeId,
        to: edge.toNodeId,
        predicate: edge.predicate,
        recordedAt: edge.recordedAt,
        expiredAt: edge.expiredAt,
      })),
    findings: [...input.findings]
      .sort((a, b) => `${a.code}:${a.entityId ?? ""}:${a.message}`.localeCompare(`${b.code}:${b.entityId ?? ""}:${b.message}`))
      .map((f) => ({ code: f.code, entityId: f.entityId ?? null, message: f.message })),
    superseded: [...input.supersededMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([nodeId, info]) => [nodeId, info.byNodeId, info.byTitle]),
    evidence: [...input.evidenceMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([nodeId, units]) => [
        nodeId,
        [...units].sort((a, b) => a.id.localeCompare(b.id)).map((u) => [u.id, u.sourceId, u.contentSha256]),
      ]),
  };
  return sha256(JSON.stringify(payload));
}

function renderTopicBriefMarkdown(input: {
  hub: GraphNode;
  hubVitality: { state: VitalityState; reason: string };
  activeBeliefs: TopicBriefItem[];
  supersededBeliefs: TopicBriefItem[];
  citations: TopicBriefCitation[];
  openQuestions: TopicBriefOpenQuestion[];
  sourceIndexByNodeId: Map<string, number[]>;
}): string {
  const {
    hub,
    hubVitality,
    activeBeliefs,
    supersededBeliefs,
    citations,
    openQuestions,
    sourceIndexByNodeId,
  } = input;

  const lines: string[] = [
    `# ${hub.title}`,
    "",
    `_${hub.type} · ${hubVitality.state} (${hubVitality.reason}) · ${activeBeliefs.length} active belief${activeBeliefs.length === 1 ? "" : "s"}${supersededBeliefs.length > 0 ? `, ${supersededBeliefs.length} superseded` : ""}_`,
    "",
    "## Summary",
  ];

  const hubSummary = cleanLine(hub.summary ?? hub.content, 480);
  const hubCites = sourceIndexByNodeId.get(hub.id) ?? [];
  const hubCiteTag = hubCites.length > 0 ? ` ${hubCites.map((idx) => `[${idx}]`).join("")}` : "";
  if (hubSummary) {
    lines.push(`${hubSummary}${hubCiteTag}`);
  } else if (activeBeliefs.length > 0) {
    lines.push(
      `Hub tracking ${activeBeliefs.length} active connected belief${activeBeliefs.length === 1 ? "" : "s"} as of ${hub.updatedAt.slice(0, 10)}.`,
    );
  } else {
    lines.push("No summary or connected beliefs recorded yet.");
  }

  if (activeBeliefs.length > 0) {
    lines.push("", "## Active beliefs");
    for (const item of activeBeliefs) {
      const cites = sourceIndexByNodeId.get(item.nodeId) ?? [];
      const citeSuffix = cites.length > 0 ? ` ${cites.map((idx) => `[${idx}]`).join("")}` : " _(agent inference)_";
      const summaryText = item.summary ? ` — ${cleanLine(item.summary, 200)}` : "";
      const vitalityTag = item.vitality === "contested" ? " `[contested]`" : item.vitality === "fading" ? " `[fading]`" : "";
      lines.push(`- **${item.title}** (\`${item.slug}\`, _${item.predicate}_)${vitalityTag}${summaryText}${citeSuffix}`);
    }
  }

  if (supersededBeliefs.length > 0) {
    lines.push("", "## Superseded history");
    for (const item of supersededBeliefs) {
      const replacement = item.supersededBy
        ? ` — superseded by **${item.supersededBy.title}** (\`${item.supersededBy.slug}\`)`
        : " — superseded";
      lines.push(`- ~~${item.title}~~ (\`${item.slug}\`)${replacement}`);
    }
  }

  if (openQuestions.length > 0) {
    lines.push("", "## Open questions & conflicts");
    for (const item of openQuestions) {
      lines.push(`- **${item.title}** (\`${item.slug}\`): ${cleanLine(item.message, 220)}`);
    }
  }

  if (citations.length > 0) {
    lines.push("", "## Sources");
    citations.forEach((cite, index) => {
      const location = cite.uri ? ` — ${cite.uri}` : "";
      const excerpt = cite.excerpt ? `\n  > ${cleanLine(cite.excerpt, 180)}` : "";
      lines.push(`${index + 1}. **${cite.title}** (${cite.kind})${location}${excerpt}`);
    });
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Compile (or serve cached) Living Topic Brief for any hub/node by slug or UUID.
 * Recompiles Markdown ONLY when the hub or its 1-hop neighborhood fingerprint changes.
 */
export async function buildTopicBrief(
  store: GraphStore,
  slugOrId: string,
  context?: GraphOperationContext,
  options: { now?: Date } = {},
): Promise<TopicBrief | null> {
  const now = options.now ?? new Date();
  const ref = slugOrId.trim();
  if (!ref) return null;

  const hub = await store.read(
    UUID_RE.test(ref) ? { nodeId: ref } : { slug: ref },
    context,
    { trackAccess: false },
  );
  if (!hub) return null;

  const [neighborhood, lintReport, sources] = await Promise.all([
    store.neighborhood(
      { nodeId: hub.id, depth: 1, includeExpired: true, maxNodes: BRIEF_NEIGHBORHOOD_LIMIT },
      context,
    ),
    store.lint(context),
    store.sources({ limit: 500 }, context),
  ]);

  const neighborhoodNodes = neighborhood.nodes.filter((node) => node.type !== "view");
  const allNodeIds = [...new Set([hub.id, ...neighborhoodNodes.map((node) => node.id)])];
  const nodeById = new Map<string, GraphNode>([[hub.id, hub]]);
  for (const node of neighborhoodNodes) nodeById.set(node.id, node);

  const [supersededMap, evidenceMap] = await Promise.all([
    store.supersededBy(allNodeIds, context),
    store.getEvidenceForNodes(allNodeIds, context, { perNodeLimit: 2 }),
  ]);

  const allNodes = [...nodeById.values()];
  const relevantNodeIds = new Set(allNodeIds);
  const relevantEdgeIds = new Set(neighborhood.edges.map((edge) => edge.id));
  const relevantFindings = lintReport.findings.filter(
    (finding) =>
      (finding.entityTable === "node" && finding.entityId && relevantNodeIds.has(finding.entityId)) ||
      (finding.entityTable === "edge" && finding.entityId && relevantEdgeIds.has(finding.entityId)),
  );

  // Merge external supersededBy entries as synthetic active supersedes edges so
  // classifyGraphVitality recognizes superseded neighbors even when the successor
  // is outside the 1-hop neighborhood.
  const augmentedEdges: GraphEdge[] = [...neighborhood.edges];
  const augmentedNodes: GraphNode[] = [...allNodes];
  for (const [targetId, info] of supersededMap) {
    const target = nodeById.get(targetId);
    if (!target) continue;
    const alreadyPresent = neighborhood.edges.some(
      (edge) =>
        edge.predicate === "supersedes" &&
        edge.expiredAt === null &&
        edge.toNodeId === targetId &&
        edge.fromNodeId === info.byNodeId,
    );
    if (!alreadyPresent) {
      if (!nodeById.has(info.byNodeId)) {
        augmentedNodes.push({
          id: info.byNodeId,
          type: "claim",
          slug: info.byNodeId,
          title: info.byTitle,
          summary: null,
          content: null,
          revisionId: info.byNodeId,
          updatedAt: target.updatedAt,
          accessCount: 0,
          lastAccessedAt: null,
        });
      }
      augmentedEdges.push({
        id: `synthetic-supersedes-${info.byNodeId}-${targetId}`,
        fromNodeId: info.byNodeId,
        toNodeId: targetId,
        predicate: "supersedes",
        weight: 1,
        recordedAt: target.updatedAt,
        validFrom: target.updatedAt,
        validUntil: null,
        expiredAt: null,
        invalidatedBy: null,
        invalidationReason: null,
      });
    }
  }

  const { byNodeId } = classifyGraphVitality(augmentedNodes, augmentedEdges, relevantFindings, now);
  const hubVitality = byNodeId.get(hub.id) ?? {
    nodeId: hub.id,
    state: "steady" as VitalityState,
    vitalityScore: 0.5,
    reason: "Stable",
    degree: 0,
  };

  // Map 1-hop neighbor edges (active edges first, then expired superseded edges).
  const peerEdgeByNodeId = new Map<string, { predicate: string; direction: "inbound" | "outbound"; expired: boolean }>();
  for (const edge of neighborhood.edges) {
    const isOutbound = edge.fromNodeId === hub.id;
    const isInbound = edge.toNodeId === hub.id;
    if (!isOutbound && !isInbound) continue;
    const otherId = isOutbound ? edge.toNodeId : edge.fromNodeId;
    if (otherId === hub.id || !nodeById.has(otherId)) continue;
    const expired = edge.expiredAt !== null;
    const existing = peerEdgeByNodeId.get(otherId);
    if (!existing || (existing.expired && !expired)) {
      peerEdgeByNodeId.set(otherId, {
        predicate: edge.predicate,
        direction: isOutbound ? "outbound" : "inbound",
        expired,
      });
    }
  }

  const activeBeliefs: TopicBriefItem[] = [];
  const supersededBeliefs: TopicBriefItem[] = [];
  const openQuestions: TopicBriefOpenQuestion[] = [];

  for (const [peerId, edgeInfo] of peerEdgeByNodeId) {
    const peer = nodeById.get(peerId);
    if (!peer || isDreamPage(peer)) continue;
    const peerVitality = byNodeId.get(peerId)?.state ?? "steady";
    const sup = supersededMap.get(peerId);
    const supNode = sup ? nodeById.get(sup.byNodeId) : undefined;
    const supersededBy = sup
      ? { nodeId: sup.byNodeId, slug: supNode?.slug ?? sup.byNodeId, title: sup.byTitle }
      : undefined;

    const item: TopicBriefItem = {
      nodeId: peer.id,
      slug: peer.slug,
      title: peer.title,
      type: peer.type,
      predicate: edgeInfo.predicate,
      direction: edgeInfo.direction,
      summary: peer.summary,
      vitality: peerVitality,
      updatedAt: peer.updatedAt,
      ...(supersededBy ? { supersededBy } : {}),
    };

    if (peerVitality === "superseded" || edgeInfo.expired) {
      supersededBeliefs.push(item);
    } else {
      activeBeliefs.push(item);
      if (peer.type === "question") {
        openQuestions.push({
          nodeId: peer.id,
          slug: peer.slug,
          title: peer.title,
          kind: "question",
          message: peer.summary ?? peer.title,
        });
      }
    }
  }

  activeBeliefs.sort(
    (left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.title.localeCompare(right.title),
  );
  supersededBeliefs.sort(
    (left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.title.localeCompare(right.title),
  );

  // Add open conflicts / lint issues relevant to this topic cluster.
  const seenQuestions = new Set(openQuestions.map((q) => `${q.nodeId}:${q.kind}`));
  for (const finding of relevantFindings) {
    if (
      finding.code !== "reconcile_contradiction" &&
      finding.code !== "reconcile_duplicate" &&
      finding.code !== "weak_evidence" &&
      finding.code !== "revised_after_superseded"
    ) {
      continue;
    }
    const targetId =
      finding.entityTable === "node"
        ? finding.entityId
        : neighborhood.edges.find((e) => e.id === finding.entityId)?.toNodeId;
    const targetNode = targetId ? nodeById.get(targetId) : hub;
    if (!targetNode) continue;
    const key = `${targetNode.id}:${finding.code}`;
    if (seenQuestions.has(key)) continue;
    seenQuestions.add(key);
    openQuestions.push({
      nodeId: targetNode.id,
      slug: targetNode.slug,
      title: targetNode.title,
      kind: finding.code,
      message: finding.message,
    });
  }

  // Build deduplicated numbered source citations.
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const citations: TopicBriefCitation[] = [];
  const citationNumberBySourceId = new Map<string, number>();
  const sourceIndexByNodeId = new Map<string, number[]>();

  const orderedNodesForCitations = [hub.id, ...activeBeliefs.map((item) => item.nodeId)];
  for (const nodeId of orderedNodesForCitations) {
    const units = evidenceMap.get(nodeId) ?? [];
    const nums: number[] = [];
    for (const unit of units) {
      let num = citationNumberBySourceId.get(unit.sourceId);
      if (num === undefined) {
        const source = sourceById.get(unit.sourceId);
        num = citations.length + 1;
        citationNumberBySourceId.set(unit.sourceId, num);
        citations.push({
          sourceId: unit.sourceId,
          title: source?.title ?? "Cited source",
          kind: source?.kind ?? "agent_note",
          uri: source?.uri ?? null,
          excerpt: cleanLine(unit.text, 200),
        });
      }
      if (!nums.includes(num)) nums.push(num);
    }
    if (nums.length > 0) sourceIndexByNodeId.set(nodeId, nums);
  }

  // Include hub-level source annotations even when no text unit was attached.
  for (const item of hub.evidence) {
    if ("title" in item && "kind" in item && !citationNumberBySourceId.has(item.id)) {
      const num = citations.length + 1;
      citationNumberBySourceId.set(item.id, num);
      citations.push({
        sourceId: item.id,
        title: item.title,
        kind: item.kind,
        uri: item.uri,
        excerpt: "",
      });
      const existing = sourceIndexByNodeId.get(hub.id) ?? [];
      if (!existing.includes(num)) {
        existing.push(num);
        sourceIndexByNodeId.set(hub.id, existing);
      }
    }
  }

  const scope = ownerScope(context);
  const cacheOwnerId = scope.scoped && scope.ownerId ? scope.ownerId : "";
  const sourceFingerprint = computeTopicBriefFingerprint({
    hub,
    neighbors: neighborhoodNodes.filter((n) => n.id !== hub.id),
    edges: neighborhood.edges,
    findings: relevantFindings,
    supersededMap,
    evidenceMap,
  });

  const cachedEntry = store.readTopicBriefCache
    ? await store.readTopicBriefCache({ ownerId: cacheOwnerId, nodeId: hub.id })
    : readMemoryCache(store, cacheOwnerId, hub.id);

  if (cachedEntry && cachedEntry.sourceFingerprint === sourceFingerprint) {
    return {
      nodeId: hub.id,
      slug: hub.slug,
      title: hub.title,
      type: hub.type,
      vitality: hubVitality.state,
      vitalityScore: hubVitality.vitalityScore,
      vitalityReason: hubVitality.reason,
      updatedAt: hub.updatedAt,
      compiledAt: cachedEntry.compiledAt,
      cached: true,
      sourceFingerprint,
      markdown: cachedEntry.markdown,
      activeBeliefs,
      supersededBeliefs,
      citations,
      openQuestions,
    };
  }

  const markdown = renderTopicBriefMarkdown({
    hub,
    hubVitality,
    activeBeliefs,
    supersededBeliefs,
    citations,
    openQuestions,
    sourceIndexByNodeId,
  });
  const compiledAt = now.toISOString();
  const entry: TopicBriefCacheEntry = {
    ownerId: cacheOwnerId,
    nodeId: hub.id,
    slug: hub.slug,
    sourceFingerprint,
    markdown,
    compiledAt,
  };

  if (store.writeTopicBriefCache) {
    await store.writeTopicBriefCache(entry);
  } else {
    writeMemoryCache(store, entry);
  }

  return {
    nodeId: hub.id,
    slug: hub.slug,
    title: hub.title,
    type: hub.type,
    vitality: hubVitality.state,
    vitalityScore: hubVitality.vitalityScore,
    vitalityReason: hubVitality.reason,
    updatedAt: hub.updatedAt,
    compiledAt,
    cached: false,
    sourceFingerprint,
    markdown,
    activeBeliefs,
    supersededBeliefs,
    citations,
    openQuestions,
  };
}

/**
 * High-signal whisper items (1–3 lines) for session-start memory index.
 * Returns empty when there are no contradictions, contested hubs, or fading hubs.
 */
export function selectAttentionWhispers(
  nodes: GraphNode[],
  edges: GraphEdge[],
  lintFindings: GraphLintFinding[],
  now: Date = new Date(),
  limit = 3,
): string[] {
  const { summary } = classifyGraphVitality(nodes, edges, lintFindings, now);
  const whispers: string[] = [];
  for (const item of summary.attention) {
    if (whispers.length >= limit) break;
    if (item.kind === "contradiction") {
      whispers.push(`- Contradiction on ${item.title} (${item.slug}): ${cleanLine(item.message, 120)}`);
    } else if (item.kind === "revived_supersession") {
      whispers.push(`- Contested supersession on ${item.title} (${item.slug}): revised after being superseded.`);
    } else if (item.kind === "duplicate" && item.degree >= HUB_DEGREE_THRESHOLD) {
      whispers.push(`- Possible duplicate on hub ${item.title} (${item.slug}): ${cleanLine(item.message, 100)}`);
    } else if (item.kind === "weak_evidence" && item.degree >= HUB_DEGREE_THRESHOLD) {
      whispers.push(`- Weak citation on hub ${item.title} (${item.slug}): verify its backing source.`);
    } else if (item.kind === "fading_hub") {
      whispers.push(`- Fading hub ${item.title} (${item.slug}, ${item.degree} links): ${cleanLine(item.message, 110)}`);
    }
  }
  return whispers;
}
