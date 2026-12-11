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

export type TopicBriefDigestCurrent = {
  nodeId: string;
  slug: string;
  title: string;
  takeaway: string;
  cited: boolean;
  updatedAt: string;
};

export type TopicBriefDigestChanged = {
  title: string;
  replacedBy?: string;
};

export type TopicBriefDigestIssue = {
  title: string;
  label: string;
};

export type TopicBriefDigestSource = {
  sourceId: string;
  title: string;
};

export interface TopicBriefVisualNode {
  nodeId: string;
  label: string;
  relation: string;
  summary: string;
  kind: "core" | "changed" | "review";
}

export interface TopicBriefChange {
  before: string;
  after: string;
}

export interface TopicBriefKeyPoint {
  title: string;
  detail: string;
  nodeId?: string;
}

export type TopicBriefDigest = {
  tldr: string;
  current: TopicBriefDigestCurrent[];
  changed: TopicBriefDigestChanged[];
  issues: TopicBriefDigestIssue[];
  sources: TopicBriefDigestSource[];
  simpleSummary?: string;
  keyPoints?: TopicBriefKeyPoint[];
  visualNodes?: TopicBriefVisualNode[];
  beforeAfter?: TopicBriefChange[];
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
  digest: TopicBriefDigest;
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

function shortWindowPhrase(windowHours: number): string {
  if (windowHours <= 24) return "today";
  const days = Math.round(windowHours / 24);
  if (days === 7) return "this week";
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
    return "Your memory is empty — save your first note from any connected agent.";
  }

  const issueCount = attention.length;
  const activeCount = vitality.thriving + vitality.steady;
  const span = shortWindowPhrase(windowHours);

  const issueTail =
    issueCount === 1
      ? "1 needs a quick fix"
      : issueCount > 1
        ? `${issueCount} need a quick fix`
        : "Everything looks clean";

  const savedCount = activity.newMemories + activity.updatedMemories;
  if (savedCount > 0) {
    const verb = activity.newMemories > 0 ? "saved" : "updated";
    const count = activity.newMemories > 0 ? activity.newMemories : activity.updatedMemories;
    return `${plural(count, "memory", "memories")} ${verb} ${span} · ${issueTail}`;
  }

  if (activity.newSources > 0) {
    return `${plural(activity.newSources, "source")} added ${span} · ${issueTail}`;
  }

  if (activity.recalls > 0) {
    return `${plural(activity.recalls, "memory", "memories")} recalled ${span} · ${issueTail}`;
  }

  if (issueCount > 0) {
    const base = activeCount > 0 ? `${plural(activeCount, "memory", "memories")} active` : `${plural(nodeCount, "memory", "memories")} saved`;
    return `${base} · ${issueTail}`;
  }

  return `Everything looks clean · ${plural(activeCount > 0 ? activeCount : nodeCount, "memory", "memories")} active`;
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

function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const slice = text.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-\s]+$/, "")}…`;
}

const GENERIC_HEADING_RE = /^(?:summary|overview|tl;?dr|notes?|context|details?|background|description|heading\s*\d+)$/i;
const INLINE_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const DANGLING_LABEL_WORDS = new Set([
  "a",
  "an",
  "and",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

const HUMAN_NODE_TYPE: Record<GraphNode["type"], string> = {
  entity: "topic",
  project: "project",
  pattern: "pattern",
  domain: "area",
  person: "person",
  infrastructure: "system",
  claim: "note",
  decision: "decision",
  task: "task",
  question: "open question",
  community: "group",
  view: "view",
};

const OUTBOUND_RELATION_LABELS: Record<string, string> = {
  governed_by: "governed by",
  governs: "governs",
  backed_by: "powered by",
  powered_by: "powered by",
  dispatches_to: "sends to",
  emits_metrics_to: "reports to",
  reports_to: "reports to",
  enforces: "enforces",
  enforced_by: "enforced by",
  depends_on: "depends on",
  requires: "needs",
  uses: "uses",
  used_by: "used by",
  consumes: "uses",
  produces: "creates",
  emits: "sends",
  part_of: "part of",
  belongs_to: "part of",
  contains: "includes",
  includes: "includes",
  has_part: "includes",
  supports: "supports",
  supported_by: "backed by",
  supersedes: "replaces",
  replaces: "replaces",
  superseded_by: "replaced by",
  replaced_by: "replaced by",
  contradicts: "conflicts with",
  conflicts_with: "conflicts with",
  relates_to: "connects to",
  related_to: "connects to",
  links_to: "connects to",
  connected_to: "connects to",
  connects_to: "connects to",
  documented_by: "explained by",
  documents: "explains",
  explains: "explains",
  summarizes: "summarizes",
  cites: "backed by",
  cited_by: "cited by",
  mentions: "mentions",
  triggers: "triggers",
  triggered_by: "triggered by",
  reads_from: "reads from",
  writes_to: "writes to",
  owned_by: "owned by",
  owns: "owns",
  built_with: "built with",
  built_on: "built on",
  implements: "implements",
  extends: "builds on",
  derived_from: "comes from",
  blocks: "blocks",
  blocked_by: "blocked by",
  follows: "follows",
  precedes: "leads to",
  causes: "causes",
  caused_by: "caused by",
  mitigates: "prevents",
  solves: "solves",
  answers: "answers",
  asks: "asks about",
};

const INBOUND_RELATION_LABELS: Record<string, string> = {
  part_of: "includes",
  belongs_to: "includes",
  contains: "part of",
  includes: "part of",
  has_part: "part of",
  depends_on: "powers",
  requires: "needed by",
  uses: "used by",
  used_by: "uses",
  consumes: "feeds",
  produces: "created by",
  emits: "receives from",
  backed_by: "powers",
  powered_by: "powers",
  governed_by: "governs",
  governs: "governed by",
  enforces: "enforced by",
  enforced_by: "enforces",
  dispatches_to: "receives from",
  emits_metrics_to: "tracks",
  reports_to: "receives from",
  supersedes: "replaced by",
  replaces: "replaced by",
  superseded_by: "replaces",
  replaced_by: "replaces",
  supports: "backed by",
  supported_by: "supports",
  contradicts: "conflicts with",
  conflicts_with: "conflicts with",
  relates_to: "connects to",
  related_to: "connects to",
  links_to: "connects to",
  connected_to: "connects to",
  connects_to: "connects to",
  documents: "explained by",
  documented_by: "explains",
  explains: "explained by",
  summarizes: "summarized by",
  cites: "cited by",
  cited_by: "backed by",
  mentions: "mentioned in",
  triggers: "triggered by",
  triggered_by: "triggers",
  reads_from: "read by",
  writes_to: "updated by",
  owns: "owned by",
  owned_by: "owns",
  built_with: "powers",
  built_on: "powers",
  implements: "implemented by",
  extends: "extended by",
  derived_from: "feeds",
  blocks: "blocked by",
  blocked_by: "blocks",
  follows: "leads to",
  precedes: "follows",
  causes: "caused by",
  caused_by: "causes",
  mitigates: "protected by",
  solves: "solved by",
  answers: "answered by",
  asks: "asked by",
};

/**
 * Convert a raw graph edge predicate into a short, plain-English verb phrase
 * reading from the hub toward its connected node (`[Hub] --relation--> [Node]`).
 */
export function humanizeRelation(
  predicate: string | null | undefined,
  direction: "outbound" | "inbound" = "outbound",
): string {
  const raw = (predicate ?? "").trim();
  if (!raw) return "connects to";
  const key = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/gi, "")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
  if (!key) return "connects to";

  const table = direction === "inbound" ? INBOUND_RELATION_LABELS : OUTBOUND_RELATION_LABELS;
  const mapped = table[key];
  if (mapped) return mapped;

  const words = key
    .split("_")
    .filter((token) => token.length > 0)
    .slice(0, 3);
  if (words.length === 0) return "connects to";
  return truncateAtWord(words.join(" "), 24);
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isRedundantTitleText(candidate: string, title: string): boolean {
  const normCandidate = normalizeForComparison(candidate);
  const normTitle = normalizeForComparison(title);
  if (!normCandidate) return true;
  if (!normTitle) return false;
  if (normCandidate === normTitle) return true;
  if (normCandidate.length >= 3 && normTitle.startsWith(normCandidate) && normCandidate.split(" ").length <= 5) {
    return true;
  }
  return false;
}

function stripInlineMarkup(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[\[[^|\]]+\|([^\]]+)\]\]/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, (_match, slug: string) => slug.replace(/[-_]+/g, " "))
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/\((?:id|node|nodeId|slug)\s*:\s*[^)]+\)/gi, " ")
    .replace(/\(https?:\/\/[^)]+\)/gi, " ")
    .replace(INLINE_UUID_RE, " ")
    .replace(/,\s*\)/g, ")")
    .replace(/\(\s*,?\s*\)/g, " ")
    .replace(/\[\d+\]/g, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,!?;:])/g, "$1$2");
}

function ensureSentencePunctuation(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const capitalized = /^[a-z]/.test(trimmed) ? trimmed[0]!.toUpperCase() + trimmed.slice(1) : trimmed;
  if (/[.!?…]$/.test(capitalized)) return capitalized;
  return `${capitalized.replace(/[,;:\-\s]+$/, "")}.`;
}

/**
 * Normalize raw note markdown into clean, plain-English ELI5 prose: strips
 * frontmatter, code fences, headings that duplicate the title or precede prose,
 * wikilinks, UUIDs, and citation noise, and returns crisp complete sentences.
 */
export function cleanEli5Text(
  text: string | null | undefined,
  options: { stripTitle?: string; maxSentences?: number; maxLen?: number } = {},
): string {
  if (!text) return "";
  const maxSentences = options.maxSentences ?? 2;
  const maxLen = options.maxLen ?? 220;
  const stripTitle = options.stripTitle?.trim() ?? "";

  const withoutBlocks = text
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "\n")
    .replace(/```[\s\S]*?```/g, "\n");

  const parsedLines: Array<{ text: string; isHeading: boolean }> = [];
  for (const rawLine of withoutBlocks.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) continue;

    const headingMatch = /^\s{0,3}#{1,6}\s+(.*)$/.exec(rawLine);
    if (headingMatch) {
      const headingText = stripInlineMarkup(headingMatch[1] ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (!headingText) continue;
      if (GENERIC_HEADING_RE.test(headingText)) continue;
      if (stripTitle && isRedundantTitleText(headingText, stripTitle)) continue;
      parsedLines.push({ text: headingText, isHeading: true });
      continue;
    }

    const bodyText = stripInlineMarkup(
      rawLine
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
        .replace(/^\|\s*|\s*\|$/g, ""),
    )
      .replace(/\s*\|\s*/g, ", ")
      .replace(/\s+/g, " ")
      .trim();
    if (!bodyText) continue;
    parsedLines.push({ text: bodyText, isHeading: false });
  }

  const hasBody = parsedLines.some((line) => !line.isHeading);
  const keptLines = (hasBody ? parsedLines.filter((line) => !line.isHeading) : parsedLines)
    .map((line) => line.text)
    .filter((line) => line.length > 0);

  if (keptLines.length === 0) return "";

  const merged = keptLines
    .map((line, index) => {
      if (index === keptLines.length - 1) return line;
      if (/[.!?:;]$/.test(line)) return line;
      return `${line}.`;
    })
    .join(" ")
    .replace(/\s+([.,!?;:])/g, "$1")
    .replace(/([.!?])\s*\./g, "$1")
    .replace(/\s+/g, " ")
    .trim();

  let cleaned = merged.replace(/^[\s\-—–:;]+/, "").trim();
  if (stripTitle) {
    const escaped = stripTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const prefixMatch = new RegExp(`^${escaped}\\s*(?:[:\\-—–|]+)\\s*(.+)$`, "i").exec(cleaned);
    if (prefixMatch?.[1] && prefixMatch[1].trim().length >= 8) {
      cleaned = prefixMatch[1].trim();
    }
  }

  if (!cleaned) return "";
  if (stripTitle && isRedundantTitleText(cleaned, stripTitle)) return "";

  const sentences = cleaned.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [cleaned];
  const picked: string[] = [];
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    const candidate = picked.length > 0 ? `${picked.join(" ")} ${sentence}` : sentence;
    if (picked.length > 0 && candidate.length > maxLen) break;
    picked.push(sentence);
    if (picked.length >= maxSentences) break;
  }

  const joined = truncateAtWord(picked.join(" "), maxLen);
  return ensureSentencePunctuation(joined);
}

/**
 * Produce a clean, short 2–5 word label for visual concept-map pills.
 */
export function shortenVisualLabel(title: string, maxWords = 5, maxLen = 38): string {
  const cleaned = stripInlineMarkup(title)
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?:;,\-\s]+$/, "");
  if (!cleaned) return "Untitled";

  const words = cleaned.split(" ").filter(Boolean);
  if (words.length <= maxWords && cleaned.length <= maxLen) {
    return cleaned;
  }

  const chosen: string[] = [];
  for (const word of words) {
    if (chosen.length >= maxWords) break;
    const next = chosen.length > 0 ? `${chosen.join(" ")} ${word}` : word;
    if (chosen.length > 0 && next.length > maxLen - 1) break;
    chosen.push(word);
  }

  while (chosen.length > 2 && DANGLING_LABEL_WORDS.has(chosen[chosen.length - 1]!.toLowerCase())) {
    chosen.pop();
  }

  const candidate = chosen.join(" ").replace(/[,;:\-\s]+$/, "");
  if (!candidate) return truncateAtWord(cleaned, maxLen);
  if (candidate.length >= cleaned.length) return candidate;
  return `${truncateAtWord(candidate, maxLen - 1).replace(/…$/, "")}…`;
}

function cleanPlainTitle(title: string, maxLen = 72): string {
  const cleaned = stripInlineMarkup(title)
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[:;\-\s]+$/, "");
  return truncateAtWord(cleaned || title.trim() || "Untitled", maxLen);
}

/**
 * Strip YAML frontmatter, fenced code, headings, links, and markdown punctuation
 * so topic digests read as crisp plain English rather than raw note dumps.
 */
function stripMarkdownNoise(text: string | null | undefined, maxLen = 200): string {
  if (!text) return "";
  const cleaned = text
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[\[[^|\]]+\|([^\]]+)\]\]/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, (_match, slug: string) => slug.replace(/[-_]+/g, " "))
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,!?;:])/g, "$1$2")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return truncateAtWord(cleaned, maxLen);
}

function takeSentences(text: string | null | undefined, maxSentences: number, maxLen: number): string {
  const plain = stripMarkdownNoise(text, maxLen * 2);
  if (!plain) return "";
  const sentences = plain.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [plain];
  const picked: string[] = [];
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const candidate = picked.length > 0 ? `${picked.join(" ")} ${sentence}` : sentence;
    if (picked.length > 0 && candidate.length > maxLen) break;
    picked.push(sentence);
    if (picked.length >= maxSentences) break;
  }
  return truncateAtWord(picked.join(" "), maxLen);
}

function cleanLine(text: string | null | undefined, maxLen = 220): string {
  return stripMarkdownNoise(text, maxLen);
}

function plainIssueLabel(kind: string): string {
  switch (kind) {
    case "reconcile_contradiction":
    case "contradiction":
      return "Conflicts with another note";
    case "revised_after_superseded":
    case "revived_supersession":
      return "Edited after being replaced";
    case "reconcile_duplicate":
    case "duplicate":
      return "Looks like a duplicate";
    case "weak_evidence":
      return "Weak source";
    case "missing_evidence":
      return "Needs a source";
    case "fading_hub":
      return "Not used recently";
    case "question":
      return "Open question";
    default:
      return "Needs review";
  }
}

const DIGEST_VITALITY_RANK: Record<VitalityState, number> = {
  thriving: 0,
  steady: 1,
  contested: 2,
  fading: 3,
  superseded: 4,
};

function buildTopicDigest(input: {
  hub: GraphNode;
  hubVitality: { state: VitalityState };
  nodeById: Map<string, GraphNode>;
  activeBeliefs: TopicBriefItem[];
  supersededBeliefs: TopicBriefItem[];
  openQuestions: TopicBriefOpenQuestion[];
  citations: TopicBriefCitation[];
  sourceIndexByNodeId: Map<string, number[]>;
}): TopicBriefDigest {
  const {
    hub,
    hubVitality,
    nodeById,
    activeBeliefs,
    supersededBeliefs,
    openQuestions,
    citations,
    sourceIndexByNodeId,
  } = input;

  let tldr = takeSentences(hub.summary, 2, 200) || takeSentences(hub.content, 2, 200);
  if (!tldr) {
    if (activeBeliefs.length === 1) {
      tldr = truncateAtWord(`Tracks ${activeBeliefs[0]!.title}.`, 200);
    } else if (activeBeliefs.length >= 2) {
      const lead = activeBeliefs
        .slice(0, 2)
        .map((item) => item.title)
        .join(" and ");
      tldr = truncateAtWord(
        `Covers ${lead}${activeBeliefs.length > 2 ? ` plus ${activeBeliefs.length - 2} more active notes` : ""}.`,
        200,
      );
    } else {
      tldr = "No active notes connected to this topic yet.";
    }
  }

  const rankedCurrent = [...activeBeliefs].sort(
    (left, right) =>
      DIGEST_VITALITY_RANK[left.vitality] - DIGEST_VITALITY_RANK[right.vitality] ||
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.title.localeCompare(right.title),
  );

  const current: TopicBriefDigestCurrent[] = rankedCurrent.slice(0, 5).map((item) => {
    const rawNode = nodeById.get(item.nodeId);
    const summaryLine = takeSentences(item.summary, 1, 120);
    const contentLine = summaryLine ? "" : takeSentences(rawNode?.content, 1, 120);
    const takeaway = summaryLine || contentLine || truncateAtWord(item.title, 120);
    const cited = (sourceIndexByNodeId.get(item.nodeId)?.length ?? 0) > 0;
    return {
      nodeId: item.nodeId,
      slug: item.slug,
      title: item.title,
      takeaway,
      cited,
      updatedAt: item.updatedAt,
    };
  });

  const changed: TopicBriefDigestChanged[] = supersededBeliefs.slice(0, 3).map((item) => ({
    title: item.title,
    ...(item.supersededBy ? { replacedBy: item.supersededBy.title } : {}),
  }));

  const issues: TopicBriefDigestIssue[] = [];
  const seenIssue = new Set<string>();
  for (const q of openQuestions) {
    if (issues.length >= 3) break;
    const label = plainIssueLabel(q.kind);
    const key = `${q.title.toLowerCase()}:${label}`;
    if (seenIssue.has(key)) continue;
    seenIssue.add(key);
    issues.push({ title: q.title, label });
  }
  if (hubVitality.state === "fading" && issues.length < 3) {
    const label = plainIssueLabel("fading_hub");
    const key = `${hub.title.toLowerCase()}:${label}`;
    if (!seenIssue.has(key)) {
      issues.push({ title: hub.title, label });
    }
  }

  const sources: TopicBriefDigestSource[] = citations.slice(0, 4).map((cite) => ({
    sourceId: cite.sourceId,
    title: stripMarkdownNoise(cite.title, 80) || "Cited source",
  }));

  // --- ELI5 plain-English digest fields ---
  const hubPlainTitle = cleanPlainTitle(hub.title, 64);
  const hubHumanType = HUMAN_NODE_TYPE[hub.type] ?? "topic";

  const describeItemPlain = (item: TopicBriefItem, maxLen = 145): string => {
    const rawNode = nodeById.get(item.nodeId);
    const fromSummary = cleanEli5Text(item.summary, { stripTitle: item.title, maxSentences: 1, maxLen });
    if (fromSummary) return fromSummary;
    const fromContent = cleanEli5Text(rawNode?.content, { stripTitle: item.title, maxSentences: 1, maxLen });
    if (fromContent) return fromContent;
    const relation = humanizeRelation(item.predicate, item.direction);
    const itemType = HUMAN_NODE_TYPE[item.type] ?? "note";
    return ensureSentencePunctuation(truncateAtWord(`${hubPlainTitle} ${relation} this ${itemType}`, maxLen));
  };

  let simpleSummary =
    cleanEli5Text(hub.summary, { stripTitle: hub.title, maxSentences: 2, maxLen: 220 }) ||
    cleanEli5Text(hub.content, { stripTitle: hub.title, maxSentences: 2, maxLen: 220 });

  if (!simpleSummary) {
    if (rankedCurrent.length === 1) {
      const only = rankedCurrent[0]!;
      const onlyTitle = cleanPlainTitle(only.title, 48);
      const onlySentence = cleanEli5Text(only.summary, { stripTitle: only.title, maxSentences: 1, maxLen: 120 });
      const base = `${hubPlainTitle} is a ${hubHumanType} centered on ${onlyTitle}.`;
      simpleSummary =
        onlySentence && base.length + 1 + onlySentence.length <= 220
          ? `${base} ${onlySentence}`
          : truncateAtWord(base, 220);
    } else if (rankedCurrent.length >= 2) {
      const topLabels = rankedCurrent.slice(0, 3).map((item) => cleanPlainTitle(item.title, 42));
      const joinedNames =
        topLabels.length === 2
          ? `${topLabels[0]} and ${topLabels[1]}`
          : `${topLabels[0]}, ${topLabels[1]}, and ${topLabels[2]}`;
      const extra = rankedCurrent.length > 3 ? ` plus ${rankedCurrent.length - 3} more` : "";
      const leadSentence = `${hubPlainTitle} brings together ${joinedNames}${extra}.`;
      const topDetail = cleanEli5Text(rankedCurrent[0]!.summary, {
        stripTitle: rankedCurrent[0]!.title,
        maxSentences: 1,
        maxLen: 110,
      });
      simpleSummary =
        topDetail && leadSentence.length + 1 + topDetail.length <= 220
          ? `${leadSentence} ${topDetail}`
          : truncateAtWord(leadSentence, 220);
    } else if (supersededBeliefs.length > 0) {
      simpleSummary = truncateAtWord(
        `${hubPlainTitle} only has older notes that have since been replaced.`,
        220,
      );
    } else {
      simpleSummary = truncateAtWord(
        `${hubPlainTitle} is a saved ${hubHumanType} with no connected notes yet.`,
        220,
      );
    }
  }

  // Deduplicated top 3–5 highest-signal plain-English takeaways.
  const keyPoints: TopicBriefKeyPoint[] = [];
  const seenPointTitle = new Set<string>();
  const seenPointDetail = new Set<string>();
  for (const item of rankedCurrent) {
    if (keyPoints.length >= 5) break;
    const title = cleanPlainTitle(item.title, 68);
    const titleKey = normalizeForComparison(title);
    if (!titleKey || seenPointTitle.has(titleKey)) continue;
    const detail = describeItemPlain(item, 150);
    const detailKey = normalizeForComparison(detail);
    if (detailKey && seenPointDetail.has(detailKey)) continue;
    seenPointTitle.add(titleKey);
    if (detailKey) seenPointDetail.add(detailKey);
    keyPoints.push({
      title,
      detail,
      nodeId: item.nodeId,
    });
  }

  // Up to 5 cleanest visual concept-map connections (core + changed + review).
  const openQuestionByNodeId = new Map<string, TopicBriefOpenQuestion>();
  for (const q of openQuestions) {
    if (!openQuestionByNodeId.has(q.nodeId)) {
      openQuestionByNodeId.set(q.nodeId, q);
    }
  }
  const isReviewItem = (item: TopicBriefItem): boolean =>
    item.vitality === "contested" || item.type === "question" || openQuestionByNodeId.has(item.nodeId);

  const coreActive = rankedCurrent.filter((item) => !isReviewItem(item));
  const reviewActive = rankedCurrent.filter((item) => isReviewItem(item));

  const maxVisual = 5;
  const reserveChanged = supersededBeliefs.length > 0 ? 1 : 0;
  const reserveReview = reviewActive.length > 0 ? 1 : 0;
  const coreQuota = Math.max(1, maxVisual - reserveChanged - reserveReview);

  const selectedCore = coreActive.slice(0, coreQuota);
  const selectedReview = reviewActive.slice(0, reserveReview);
  const selectedChanged = supersededBeliefs.slice(0, reserveChanged);

  let remaining = maxVisual - (selectedCore.length + selectedReview.length + selectedChanged.length);
  if (remaining > 0) {
    const extraCore = coreActive.slice(selectedCore.length, selectedCore.length + remaining);
    selectedCore.push(...extraCore);
    remaining -= extraCore.length;
  }
  if (remaining > 0) {
    const extraReview = reviewActive.slice(selectedReview.length, selectedReview.length + remaining);
    selectedReview.push(...extraReview);
    remaining -= extraReview.length;
  }
  if (remaining > 0) {
    const extraChanged = supersededBeliefs.slice(selectedChanged.length, selectedChanged.length + remaining);
    selectedChanged.push(...extraChanged);
  }

  const visualNodes: TopicBriefVisualNode[] = [];
  const seenVisualIds = new Set<string>();

  for (const item of selectedCore) {
    if (seenVisualIds.has(item.nodeId)) continue;
    seenVisualIds.add(item.nodeId);
    visualNodes.push({
      nodeId: item.nodeId,
      label: shortenVisualLabel(item.title),
      relation: humanizeRelation(item.predicate, item.direction),
      summary: describeItemPlain(item, 140),
      kind: "core",
    });
  }

  for (const item of selectedChanged) {
    if (seenVisualIds.has(item.nodeId)) continue;
    seenVisualIds.add(item.nodeId);
    const replacementTitle = item.supersededBy ? cleanPlainTitle(item.supersededBy.title, 54) : null;
    const summary = replacementTitle
      ? ensureSentencePunctuation(truncateAtWord(`Replaced by ${replacementTitle}`, 140))
      : "This older note is no longer active.";
    visualNodes.push({
      nodeId: item.nodeId,
      label: shortenVisualLabel(item.title),
      relation: replacementTitle ? "replaced" : "formerly",
      summary,
      kind: "changed",
    });
  }

  for (const item of selectedReview) {
    if (seenVisualIds.has(item.nodeId)) continue;
    seenVisualIds.add(item.nodeId);
    const q = openQuestionByNodeId.get(item.nodeId);
    const rawRelation = humanizeRelation(item.predicate, item.direction);
    const relation =
      item.type === "question" && rawRelation === "connects to" ? "asks about" : rawRelation;
    const rawNode = nodeById.get(item.nodeId);
    const itemPlain =
      cleanEli5Text(item.summary, { stripTitle: item.title, maxSentences: 1, maxLen: 140 }) ||
      cleanEli5Text(rawNode?.content, { stripTitle: item.title, maxSentences: 1, maxLen: 140 });
    const fallbackReview = q
      ? ensureSentencePunctuation(plainIssueLabel(q.kind))
      : describeItemPlain(item, 140);
    visualNodes.push({
      nodeId: item.nodeId,
      label: shortenVisualLabel(item.title),
      relation,
      summary: itemPlain || fallbackReview,
      kind: "review",
    });
  }

  // Clean before -> after pairs for superseded beliefs.
  const beforeAfter: TopicBriefChange[] = [];
  const seenChangePair = new Set<string>();
  for (const item of supersededBeliefs) {
    if (beforeAfter.length >= 3) break;
    const rawOld = nodeById.get(item.nodeId);
    const oldCleanTitle = cleanPlainTitle(item.title, 90);
    const oldSummary =
      cleanEli5Text(item.summary, { stripTitle: item.title, maxSentences: 1, maxLen: 110 }) ||
      cleanEli5Text(rawOld?.content, { stripTitle: item.title, maxSentences: 1, maxLen: 110 });
    let before = oldSummary || oldCleanTitle;

    let after = "No longer active";
    if (item.supersededBy) {
      const successorNode = nodeById.get(item.supersededBy.nodeId);
      const newCleanTitle = cleanPlainTitle(item.supersededBy.title, 90);
      const newSummary = successorNode
        ? cleanEli5Text(successorNode.summary, { stripTitle: successorNode.title, maxSentences: 1, maxLen: 110 }) ||
          cleanEli5Text(successorNode.content, { stripTitle: successorNode.title, maxSentences: 1, maxLen: 110 })
        : "";
      after = newSummary || newCleanTitle;
      if (normalizeForComparison(before) === normalizeForComparison(after)) {
        before = oldCleanTitle;
        after = newCleanTitle;
      }
    }

    const pairKey = `${normalizeForComparison(before)}->${normalizeForComparison(after)}`;
    if (!before || seenChangePair.has(pairKey)) continue;
    seenChangePair.add(pairKey);
    beforeAfter.push({ before, after });
  }

  return {
    tldr,
    current,
    changed,
    issues,
    sources,
    simpleSummary,
    keyPoints,
    visualNodes,
    beforeAfter,
  };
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
    v: 2,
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
  digest: TopicBriefDigest;
  activeBeliefs: TopicBriefItem[];
  supersededBeliefs: TopicBriefItem[];
  citations: TopicBriefCitation[];
  openQuestions: TopicBriefOpenQuestion[];
  sourceIndexByNodeId: Map<string, number[]>;
}): string {
  const {
    hub,
    digest,
    activeBeliefs,
    supersededBeliefs,
    citations,
    openQuestions,
    sourceIndexByNodeId,
  } = input;

  const lines: string[] = [
    `# ${hub.title}`,
    "",
    "## Summary",
    digest.tldr,
  ];

  if (activeBeliefs.length > 0) {
    lines.push("", "## Active beliefs");
    for (const item of activeBeliefs.slice(0, 8)) {
      const cites = sourceIndexByNodeId.get(item.nodeId) ?? [];
      const citeSuffix = cites.length > 0 ? ` ${cites.map((idx) => `[${idx}]`).join("")}` : "";
      const takeaway = takeSentences(item.summary, 1, 120);
      const summaryText =
        takeaway && takeaway.toLowerCase() !== item.title.toLowerCase() ? ` — ${takeaway}` : "";
      lines.push(`- **${item.title}**${summaryText}${citeSuffix}`);
    }
  }

  if (supersededBeliefs.length > 0) {
    lines.push("", "## Superseded history");
    for (const item of supersededBeliefs.slice(0, 5)) {
      const replacement = item.supersededBy
        ? ` → replaced by **${item.supersededBy.title}**`
        : " — replaced";
      lines.push(`- ~~${item.title}~~${replacement}`);
    }
  }

  if (openQuestions.length > 0) {
    lines.push("", "## Open questions & conflicts");
    for (const item of openQuestions.slice(0, 5)) {
      lines.push(`- **${item.title}**: ${plainIssueLabel(item.kind)}`);
    }
  }

  if (citations.length > 0) {
    lines.push("", "## Sources");
    citations.slice(0, 6).forEach((cite, index) => {
      const title = stripMarkdownNoise(cite.title, 80) || "Cited source";
      lines.push(`${index + 1}. **${title}**`);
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

  const digest = buildTopicDigest({
    hub,
    hubVitality,
    nodeById,
    activeBeliefs,
    supersededBeliefs,
    openQuestions,
    citations,
    sourceIndexByNodeId,
  });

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
      digest,
      activeBeliefs,
      supersededBeliefs,
      citations,
      openQuestions,
    };
  }

  const markdown = renderTopicBriefMarkdown({
    hub,
    digest,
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
    digest,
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
