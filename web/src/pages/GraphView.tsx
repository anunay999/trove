import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SlidersHorizontal, Upload, X } from "lucide-react";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import Rings, { type RingsHandle } from "@/components/Rings";
import { Theme } from "@astryxdesign/core/theme";
import { gothicTheme } from "@/themes/gothic";
import { useResizable } from "@astryxdesign/core/Resizable";
import { Skeleton } from "@/components/ui/skeleton";
import { GraphChat, RetrievalHud, type ChatTurn, type Stage } from "@/components/GraphChat";
import { UploadDocumentModal } from "@/components/UploadDocumentModal";
import { usePrefersReducedMotion, type ChatHighlights } from "@/lib/graphChatState";
import { plainText, renderDocument } from "@/lib/markdown";
import {
  displayableMetadataEntries,
  formatMetadataFilterSummary,
  matchesClientMetadata,
  parseMetadataFilterInput,
} from "@/lib/metadataFilter";
import { formatSpaceDisplay } from "@/lib/spaceState";
import { typeColor } from "@/lib/viz";
import {
  expandGraphNodes,
  fetchDocument,
  fetchNode,
  fetchRecallReceipt,
  fetchSource,
  fetchSourceAsset,
  HttpError,
  searchGraphNodes,
  streamLiveEvents,
  type GraphEdge,
  type GraphNode,
  type GraphSnapshot,
  type LiveEvent,
  type NodeDetail,
  type NodeType,
  type RecallReplay,
  type Scope,
  type SourceAsset,
  type SourceDocument,
  type SourceSummary,
  type VitalityState,
} from "@/lib/api";

type VizNode = {
  id: string;
  title: string;
  type: NodeType;
  slug: string;
  accessCount: number;
  degree: number;
  loadedDegree: number;
  hasGlobalDegree: boolean;
  vitality?: VitalityState;
};

type SearchMatch = {
  id: string;
  title: string;
  type: NodeType;
  slug: string;
  degree: number;
  loaded: boolean;
  loadedDegree: number;
  hasGlobalDegree: boolean;
};

type GraphDelta = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  teamNodeIds?: string[];
};

const EMPTY_SEARCH_NODES: GraphNode[] = [];

function mergeGraphDelta(prev: GraphSnapshot, delta: GraphDelta): GraphSnapshot {
  const nodeMap = new Map<string, GraphNode>();
  for (const node of prev.nodes) nodeMap.set(node.id, node);

  let nodesChanged = false;
  for (const incoming of delta.nodes) {
    const existing = nodeMap.get(incoming.id);
    if (!existing) {
      nodeMap.set(incoming.id, incoming);
      nodesChanged = true;
    } else {
      const nextDegree = incoming.degree ?? existing.degree;
      const nextVitality = incoming.vitality ?? existing.vitality;
      const nextSummary = existing.summary ?? incoming.summary;
      const nextMetadata = incoming.metadata ?? existing.metadata;
      if (
        nextDegree !== existing.degree ||
        nextVitality !== existing.vitality ||
        nextSummary !== existing.summary ||
        nextMetadata !== existing.metadata ||
        incoming.title !== existing.title
      ) {
        nodeMap.set(incoming.id, {
          ...existing,
          ...incoming,
          ...(nextDegree !== undefined ? { degree: nextDegree } : {}),
          ...(nextVitality !== undefined ? { vitality: nextVitality } : {}),
          ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
          ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
        });
        nodesChanged = true;
      }
    }
  }

  const edgeMap = new Map<string, GraphEdge>();
  for (const edge of prev.edges) edgeMap.set(edge.id, edge);

  let edgesChanged = false;
  for (const incoming of delta.edges) {
    if (!edgeMap.has(incoming.id)) {
      edgeMap.set(incoming.id, incoming);
      edgesChanged = true;
    }
  }

  let teamNodeIds = prev.teamNodeIds;
  let teamChanged = false;
  if (delta.teamNodeIds && delta.teamNodeIds.length > 0) {
    const teamSet = new Set<string>(prev.teamNodeIds ?? []);
    const before = teamSet.size;
    for (const id of delta.teamNodeIds) teamSet.add(id);
    if (teamSet.size !== before) {
      teamNodeIds = [...teamSet];
      teamChanged = true;
    }
  }

  if (!nodesChanged && !edgesChanged && !teamChanged) {
    return prev;
  }

  const mergedNodes = [...nodeMap.values()];
  const mergedEdges = [...edgeMap.values()];
  const totalNodes = prev.totals?.nodes;
  const truncated =
    totalNodes !== undefined ? mergedNodes.length < totalNodes : Boolean(prev.truncated);

  return {
    ...prev,
    nodes: mergedNodes,
    edges: mergedEdges,
    ...(teamNodeIds ? { teamNodeIds } : {}),
    truncated,
  };
}

/** Click-to-copy node id, shown in the node card and document reader. */
function NodeIdChip({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title="Copy node id"
      onClick={() => {
        void navigator.clipboard.writeText(id).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        });
      }}
      className="mt-1.5 flex max-w-full items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
    >
      <span className="shrink-0 uppercase tracking-[0.08em]">id</span>
      <span className="truncate">{id}</span>
      {copied ? (
        <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden className="shrink-0">
          <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden className="shrink-0">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      )}
    </button>
  );
}

/**
 * How wide the chat rail starts, and how wide it is ever allowed to be.
 *
 * A fixed pixel width cannot serve both ends: 380px wrapped the prose every
 * few words on a laptop, and 40% of a large monitor is a rail wider than the
 * graph it is meant to accompany. So it is a fraction of the viewport, smaller
 * where space is scarce, and hard-capped at half the width — past that the
 * canvas stops being the canvas, which is the whole point of the page.
 */
const RAIL_BREAKPOINT_PX = 1280;
const RAIL_FRACTION_NARROW = 0.3;
const RAIL_FRACTION_WIDE = 0.4;
const RAIL_MAX_FRACTION = 0.5;
const RAIL_MIN_PX = 320;

function railSizing(): { defaultSize: number; minSizePx: number; maxSizePx: number; autoSaveId: string } {
  const viewport = window.innerWidth;
  const fraction = viewport >= RAIL_BREAKPOINT_PX ? RAIL_FRACTION_WIDE : RAIL_FRACTION_NARROW;
  const ceiling = Math.round(viewport * RAIL_MAX_FRACTION);
  const floor = Math.min(RAIL_MIN_PX, ceiling);
  return {
    defaultSize: Math.round(Math.min(ceiling, Math.max(floor, viewport * fraction))),
    minSizePx: floor,
    maxSizePx: ceiling,
    autoSaveId: "trove:graph-chat-rail:v3",
  };
}

const SCOPE_SEARCH: Record<Scope, string> = {
  mine: "Search your memories",
  team: "Search team memories",
  all: "Search memories",
};

const LIVE_PULSE_DURATION_MS = 2200;
const LIVE_ACTIVITY_TTL_MS = 8000;

function formatLiveActivity(event: LiveEvent): string {
  const actor = event.actorId?.trim() || "agent";
  const shortActor = actor.length > 22 ? `${actor.slice(0, 21)}…` : actor;
  const shortTitle =
    event.title && event.title.length > 34 ? `${event.title.slice(0, 33)}…` : event.title;
  switch (event.type) {
    case "recall": {
      const n = event.count ?? event.nodeIds.length;
      return `${shortActor} recalled ${n} ${n === 1 ? "memory" : "memories"}`;
    }
    case "remember":
      return shortTitle ? `${shortActor} remembered ${shortTitle}` : `${shortActor} remembered a memory`;
    case "capture":
      return shortTitle ? `${shortActor} captured ${shortTitle}` : `${shortActor} captured a memory`;
    case "update":
      return shortTitle ? `${shortActor} updated ${shortTitle}` : `${shortActor} updated a memory`;
    case "link":
      return `${shortActor} linked ${Math.max(2, event.nodeIds.length)} memories`;
    case "ingest":
      return shortTitle ? `${shortActor} ingested ${shortTitle}` : `${shortActor} ingested a source`;
    case "forget": {
      const n = event.count ?? event.nodeIds.length;
      return `${shortActor} retired ${n || 1} ${(n || 1) === 1 ? "memory" : "memories"}`;
    }
  }
}

const NODE_VITALITY_LABEL: Record<VitalityState, { label: string; badgeClass: string; struck?: boolean }> = {
  thriving: {
    label: "Thriving",
    badgeClass: "border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 text-[var(--cta-bg)]",
  },
  steady: {
    label: "Steady",
    badgeClass: "border-border/70 bg-muted/40 text-muted-foreground",
  },
  fading: {
    label: "Fading",
    badgeClass: "border-[var(--signal)]/40 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
  contested: {
    label: "Contested",
    badgeClass: "border-[var(--signal)]/40 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
  superseded: {
    label: "Superseded",
    badgeClass: "border-[var(--signal)]/40 bg-[var(--signal)]/10 text-[var(--signal)]",
    struck: true,
  },
};

function readNodeParam(search: string): string | null {
  const value = new URLSearchParams(search).get("node");
  return value && value.trim() ? value.trim() : null;
}

function readReceiptParam(search: string): string | null {
  const value = new URLSearchParams(search).get("receipt");
  return value && value.trim() ? value.trim() : null;
}

function clearReceiptParam(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("receipt")) return;
  url.searchParams.delete("receipt");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

function formatReplayTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(parsed));
}

function writeNodeParam(nodeId: string | null): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  const current = url.searchParams.get("node");
  if (nodeId) {
    if (current === nodeId) return;
    url.searchParams.set("node", nodeId);
  } else {
    if (!current) return;
    url.searchParams.delete("node");
  }
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

function resolveDeepLinkNode(target: string | null, nodes: VizNode[]): VizNode | null {
  const trimmed = target?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  return (
    nodes.find((node) => node.id === trimmed) ??
    nodes.find((node) => node.slug === trimmed) ??
    nodes.find((node) => node.slug.toLowerCase() === lower) ??
    null
  );
}

export function GraphView({
  snapshot,
  dark,
  layoutOwner: _layoutOwner = null,
  scope = "mine",
  activeSpace = null,
  canUpload = false,
  uploadTargetSpace,
  onUploaded,
  onScopeChange,
  onNavigateUsage,
  initialNodeId = null,
}: {
  snapshot: GraphSnapshot | null;
  dark: boolean;
  /** Retained for caller compatibility; Rings layout is deterministic and needs no cache. */
  layoutOwner?: string | null;
  scope?: Scope;
  /** Active isolated graph space (`<org>/<graph>`) when selected or pinned. */
  activeSpace?: string | null;
  /** True when caller has write/ingest permission (graph:write, graph:admin, or disabled local auth). */
  canUpload?: boolean;
  /** Explicit X-Trove-Space header override for uploads (null for pinned keys or default space). */
  uploadTargetSpace?: string | null;
  /** Refresh graph data after a document upload succeeds. */
  onUploaded?: () => void;
  /** Set only when the caller is in a team; without it the scope control is hidden. */
  onScopeChange?: (scope: Scope) => void;
  /** Jump to Settings → Usage & billing (optionally to `#cleanup`). */
  onNavigateUsage?: (hash?: string) => void;
  /** Optional node id or slug to select & center (also reads `?node=` from the URL). */
  initialNodeId?: string | null;
}) {
  const [mergedState, setMergedState] = useState<{
    base: GraphSnapshot | null;
    value: GraphSnapshot | null;
  }>(() => ({ base: snapshot, value: snapshot }));
  const graph = mergedState.base === snapshot ? mergedState.value : snapshot;
  const graphRef = useRef<GraphSnapshot | null>(graph);
  useLayoutEffect(() => {
    graphRef.current = graph;
  }, [graph]);

  const snapshotGenRef = useRef(0);
  const expandedNodeIdsRef = useRef<Set<string>>(new Set());
  const inFlightExpandRef = useRef<Set<string>>(new Set());
  const attemptedDeepLinksRef = useRef<Set<string>>(new Set());
  const pendingChatIdsRef = useRef<Set<string>>(new Set());
  const chatBatchTimerRef = useRef<number | null>(null);
  const pendingFitIdsRef = useRef<string[] | null>(null);
  const appliedReceiptKeyRef = useRef<string | null>(null);

  useEffect(() => {
    snapshotGenRef.current += 1;
    expandedNodeIdsRef.current.clear();
    inFlightExpandRef.current.clear();
    attemptedDeepLinksRef.current.clear();
    pendingChatIdsRef.current.clear();
    pendingFitIdsRef.current = null;
    appliedReceiptKeyRef.current = null;
    if (chatBatchTimerRef.current !== null) {
      window.clearTimeout(chatBatchTimerRef.current);
      chatBatchTimerRef.current = null;
    }
  }, [snapshot]);

  useEffect(() => {
    return () => {
      if (chatBatchTimerRef.current !== null) {
        window.clearTimeout(chatBatchTimerRef.current);
        chatBatchTimerRef.current = null;
      }
    };
  }, []);

  const applyDelta = useCallback(
    (delta: GraphDelta, expectedGen: number) => {
      if (snapshotGenRef.current !== expectedGen) return;
      if (
        delta.nodes.length === 0 &&
        delta.edges.length === 0 &&
        (!delta.teamNodeIds || delta.teamNodeIds.length === 0)
      ) {
        return;
      }
      setMergedState((prev) => {
        const current = prev.base === snapshot ? prev.value : snapshot;
        if (!current) return prev;
        const next = mergeGraphDelta(current, delta);
        if (next === current) return prev;
        return { base: snapshot, value: next };
      });
    },
    [snapshot],
  );

  const teamIds = useMemo(() => new Set(graph?.teamNodeIds ?? []), [graph]);
  const containerRef = useRef<HTMLDivElement>(null);
  const ringsRef = useRef<RingsHandle>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const [size, setSize] = useState({ width: 800, height: 600 });
  const [query, setQuery] = useState("");
  const [metadataFilterInput, setMetadataFilterInput] = useState("");
  const [metadataFilterOpen, setMetadataFilterOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [activeMatch, setActiveMatch] = useState(0);
  const parsedMetadataFilter = useMemo(
    () => parseMetadataFilterInput(metadataFilterInput),
    [metadataFilterInput],
  );
  const activeMetadataFilter = parsedMetadataFilter.filter;
  const activeMetadataSummary = useMemo(
    () => formatMetadataFilterSummary(activeMetadataFilter),
    [activeMetadataFilter],
  );
  const [urlNodeParam, setUrlNodeParam] = useState<string | null>(() =>
    typeof window !== "undefined" ? readNodeParam(window.location.search) : null,
  );
  const [urlReceiptParam, setUrlReceiptParam] = useState<string | null>(() =>
    typeof window !== "undefined" ? readReceiptParam(window.location.search) : null,
  );
  const [receiptReplayState, setReceiptReplayState] = useState<{
    id: string;
    status: "ready" | "error";
    replay: RecallReplay | null;
    error: string | null;
  } | null>(null);
  const [userSelection, setUserSelection] = useState<{ key: string; id: string | null } | null>(null);
  const [chatCitationHoverId, setChatCitationHoverId] = useState<string | null>(null);
  const [focusType, setFocusType] = useState<NodeType | null>(null);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [documentState, setDocumentState] = useState<{
    nodeId: string;
    sourceId: string;
    doc: SourceDocument;
  } | null>(null);
  const [docErrorKey, setDocErrorKey] = useState<string | null>(null);
  const [docOpenForId, setDocOpenForId] = useState<string | null>(null);
  const [sourceAssetState, setSourceAssetState] = useState<{
    docId: string;
    asset: SourceAsset | null;
  } | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  // null: the chat is not driving the graph. A Map (even an empty one): it is,
  // so every node NOT in it is dimmed and every node in it wears its state.
  const [highlights, setHighlights] = useState<ChatHighlights>(null);
  // The retrieval stages live in the chat but are drawn over the canvas, so
  // they come back up here on their way to the HUD.
  const [chatStages, setChatStages] = useState<Stage[]>([]);
  // Keep the conversation thread across close/reopen within the current graph
  // scope; switching scope remounts GraphView via key={snapshotScope}.
  const [chatTurns, setChatTurns] = useState<ChatTurn[]>([]);
  const reducedMotion = usePrefersReducedMotion();
  const [liveConnected, setLiveConnected] = useState(false);
  const [liveActivity, setLiveActivity] = useState<{ label: string; at: number } | null>(null);
  const [livePulses, setLivePulses] = useState<Map<string, number>>(() => new Map());
  const [livePulseVersion, setLivePulseVersion] = useState(0);

  const activeReceiptReplay =
    urlReceiptParam && receiptReplayState?.id === urlReceiptParam ? receiptReplayState : null;
  const receiptReplayLoading = Boolean(urlReceiptParam && !activeReceiptReplay);

  const clearReceiptReplay = useCallback(() => {
    clearReceiptParam();
    setUrlReceiptParam(null);
    setReceiptReplayState(null);
    appliedReceiptKeyRef.current = null;
    pendingFitIdsRef.current = null;
  }, []);

  const receiptHighlights = useMemo<ChatHighlights>(() => {
    if (!urlReceiptParam || activeReceiptReplay?.status !== "ready" || !activeReceiptReplay.replay) {
      return null;
    }
    const replay = activeReceiptReplay.replay;
    const supersededSet = new Set(replay.supersededNow.map((item) => item.nodeId));
    const atomIds =
      replay.receipt.atomIds.length > 0
        ? replay.receipt.atomIds
        : replay.nodes.map((node) => node.id);
    const map: NonNullable<ChatHighlights> = new Map();
    for (const nodeId of atomIds) {
      map.set(nodeId, {
        state: supersededSet.has(nodeId) ? "cited" : "packed",
        hops: 0,
        at: 0,
      });
    }
    return map;
  }, [urlReceiptParam, activeReceiptReplay]);

  const effectiveHighlights = highlights ?? receiptHighlights;

  // Latest live-promoted hop node from GraphChat replay (at > 0 distinguishes
  // live streaming hops from static historical turns inspected later).
  const chatFocusId = useMemo(() => {
    if (!effectiveHighlights || effectiveHighlights.size === 0) return null;
    let latestId: string | null = null;
    let latestAt = 0;
    for (const [id, entry] of effectiveHighlights) {
      if (entry.at > 0 && entry.at >= latestAt) {
        latestAt = entry.at;
        latestId = id;
      }
    }
    return latestId;
  }, [effectiveHighlights]);

  // Subscribe to the live SSE event stream only while mounted AND tab is visible.
  useEffect(() => {
    let disposed = false;
    let activeController: AbortController | null = null;
    let reconnectTimer: number | null = null;
    let clearActivityTimer: number | null = null;
    let prunePulseTimer: number | null = null;
    let backoffMs = 2000;

    const clearTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (clearActivityTimer !== null) {
        window.clearTimeout(clearActivityTimer);
        clearActivityTimer = null;
      }
      if (prunePulseTimer !== null) {
        window.clearTimeout(prunePulseTimer);
        prunePulseTimer = null;
      }
    };

    const stopStream = () => {
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
      setLiveConnected(false);
    };

    const schedulePrune = () => {
      if (prunePulseTimer !== null) window.clearTimeout(prunePulseTimer);
      prunePulseTimer = window.setTimeout(() => {
        prunePulseTimer = null;
        const now = performance.now();
        setLivePulses((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const [id, stampedAt] of next) {
            if (now - stampedAt >= LIVE_PULSE_DURATION_MS) {
              next.delete(id);
              changed = true;
            }
          }
          if (changed) setLivePulseVersion((v) => v + 1);
          return changed ? next : prev;
        });
      }, LIVE_PULSE_DURATION_MS + 60);
    };

    const connect = () => {
      if (disposed || window.document.hidden) return;
      stopStream();
      const controller = new AbortController();
      activeController = controller;

      void streamLiveEvents(
        (event) => {
          if (disposed) return;
          const now = performance.now();
          if (event.nodeIds.length > 0) {
            setLivePulses((prev) => {
              const next = new Map(prev);
              for (const id of event.nodeIds) {
                next.set(id, now);
              }
              return next;
            });
            setLivePulseVersion((v) => v + 1);
            schedulePrune();
          }
          setLiveActivity({ label: formatLiveActivity(event), at: now });
          if (clearActivityTimer !== null) window.clearTimeout(clearActivityTimer);
          clearActivityTimer = window.setTimeout(() => {
            setLiveActivity(null);
          }, LIVE_ACTIVITY_TTL_MS);
        },
        controller.signal,
        {
          scope,
          space: activeSpace,
          onConnect: () => {
            if (!disposed) {
              backoffMs = 2000;
              setLiveConnected(true);
            }
          },
        },
      )
        .catch(() => {
          // Stream closed or errored; schedule reconnect if still visible.
        })
        .finally(() => {
          if (activeController === controller) activeController = null;
          if (disposed) return;
          setLiveConnected(false);
          if (!window.document.hidden) {
            const delay = backoffMs;
            backoffMs = Math.min(15_000, backoffMs * 2);
            reconnectTimer = window.setTimeout(() => {
              reconnectTimer = null;
              connect();
            }, delay);
          }
        });
    };

    const onVisibilityChange = () => {
      if (window.document.hidden) {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        stopStream();
      } else {
        backoffMs = 2000;
        connect();
      }
    };

    window.document.addEventListener("visibilitychange", onVisibilityChange);
    if (!window.document.hidden) connect();

    return () => {
      disposed = true;
      window.document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimers();
      stopStream();
    };
  }, [scope, activeSpace]);

  const closeChat = useCallback(() => {
    setChatOpen(false);
    setHighlights(null);
    setChatStages([]);
    setChatCitationHoverId(null);
    pendingFitIdsRef.current = null;
  }, []);

  /**
   * The chat rail. The graph is the canvas and this is the companion beside it,
   * so it starts narrow and the reader can trade one for the other.
   */
  const rail = useResizable(railSizing());

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const visibleGraph = useMemo<GraphSnapshot | null>(() => {
    if (!graph || !activeMetadataFilter) return graph;
    const matchedNodes = graph.nodes.filter((node) =>
      matchesClientMetadata(node.metadata, activeMetadataFilter),
    );
    const matchedIds = new Set(matchedNodes.map((node) => node.id));
    const matchedEdges = graph.edges.filter(
      (edge) => matchedIds.has(edge.fromNodeId) && matchedIds.has(edge.toNodeId),
    );
    const byType: Record<string, number> = {};
    for (const node of matchedNodes) {
      byType[node.type] = (byType[node.type] ?? 0) + 1;
    }
    const connectedIds = new Set<string>();
    for (const edge of matchedEdges) {
      if (!edge.expiredAt && edge.fromNodeId !== edge.toNodeId) {
        connectedIds.add(edge.fromNodeId);
        connectedIds.add(edge.toNodeId);
      }
    }
    const orphans = matchedNodes.filter((node) => !connectedIds.has(node.id)).length;
    const review = matchedNodes.filter(
      (node) =>
        node.type !== "view" &&
        (node.vitality === "fading" ||
          node.vitality === "contested" ||
          node.vitality === "superseded"),
    ).length;
    return {
      ...graph,
      nodes: matchedNodes,
      edges: matchedEdges,
      ...(graph.teamNodeIds
        ? { teamNodeIds: graph.teamNodeIds.filter((id) => matchedIds.has(id)) }
        : {}),
      truncated: false,
      totals: {
        nodes: matchedNodes.length,
        edges: matchedEdges.length,
        review,
        orphans,
        byType,
      },
    };
  }, [graph, activeMetadataFilter]);

  const nodes = useMemo<VizNode[]>(() => {
    if (!visibleGraph) return [];
    const loadedDegreeMap = new Map<string, number>();
    for (const edge of visibleGraph.edges) {
      if (edge.expiredAt || edge.fromNodeId === edge.toNodeId) continue;
      loadedDegreeMap.set(edge.fromNodeId, (loadedDegreeMap.get(edge.fromNodeId) ?? 0) + 1);
      loadedDegreeMap.set(edge.toNodeId, (loadedDegreeMap.get(edge.toNodeId) ?? 0) + 1);
    }
    return visibleGraph.nodes.map((node) => {
      const loadedDegree = loadedDegreeMap.get(node.id) ?? 0;
      const hasGlobalDegree = !activeMetadataFilter && typeof node.degree === "number";
      const globalDegree = hasGlobalDegree ? Math.max(node.degree!, loadedDegree) : loadedDegree;
      return {
        id: node.id,
        title: node.title,
        type: node.type,
        slug: node.slug,
        accessCount: node.accessCount,
        degree: globalDegree,
        loadedDegree,
        hasGlobalDegree,
        ...(node.vitality ? { vitality: node.vitality } : {}),
      };
    });
  }, [visibleGraph, activeMetadataFilter]);

  const initialTarget = initialNodeId?.trim() || null;
  const urlTarget = urlNodeParam?.trim() || null;
  const deepLinkKey = `${initialTarget ?? ""}|${urlTarget ?? ""}`;
  const resolvedDeepLinkId = useMemo(() => {
    if (nodes.length === 0) return null;
    return (
      resolveDeepLinkNode(initialTarget, nodes)?.id ??
      resolveDeepLinkNode(urlTarget, nodes)?.id ??
      null
    );
  }, [initialTarget, urlTarget, nodes]);

  const selectedId =
    userSelection && userSelection.key === deepLinkKey
      ? userSelection.id
      : resolvedDeepLinkId;

  const selectNode = useCallback(
    (id: string | null) => {
      const nextKey = `${initialTarget ?? ""}|${id ?? ""}`;
      setUrlNodeParam(id);
      setUserSelection({ key: nextKey, id });
      writeNodeParam(id);
    },
    [initialTarget],
  );

  // Keep `?node=` synced in URL history when an initial/slug deep-link resolves.
  useEffect(() => {
    if (selectedId) writeNodeParam(selectedId);
  }, [selectedId]);

  useEffect(() => {
    const onPopState = () => {
      const next = readNodeParam(window.location.search);
      setUrlNodeParam(next);
      if (!next) {
        setUserSelection({ key: `${initialTarget ?? ""}|`, id: null });
      } else {
        setUserSelection(null);
      }
      const nextReceipt = readReceiptParam(window.location.search);
      setUrlReceiptParam(nextReceipt);
      if (!nextReceipt) {
        setReceiptReplayState(null);
        appliedReceiptKeyRef.current = null;
        pendingFitIdsRef.current = null;
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [initialTarget]);

  // Fetch immutable recall receipt whenever `?receipt=<id>` is present.
  useEffect(() => {
    if (!urlReceiptParam) return;
    let cancelled = false;
    const controller = new AbortController();
    const receiptId = urlReceiptParam;
    void fetchRecallReceipt(receiptId, controller.signal)
      .then((replay) => {
        if (cancelled) return;
        setReceiptReplayState({ id: receiptId, status: "ready", replay, error: null });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message =
          error instanceof HttpError && error.status === 404
            ? "Recall receipt not found."
            : "Could not load recall receipt.";
        setReceiptReplayState({ id: receiptId, status: "error", replay: null, error: message });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [urlReceiptParam]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if (event.key === "Escape") {
        if (query) {
          setQuery("");
          setActiveMatch(0);
        } else if (selectedId) selectNode(null);
        else if (chatOpen) closeChat();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [query, selectedId, chatOpen, closeChat, selectNode]);

  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const nodeByIdRef = useRef(nodeById);
  useLayoutEffect(() => {
    nodeByIdRef.current = nodeById;
  }, [nodeById]);

  const lastWritten = useMemo(
    () => new Map((graph?.nodes ?? []).map((node) => [node.id, node.updatedAt])),
    [graph],
  );

  const expandNodeNeighborhood = useCallback(
    async (focus: string, limit: number): Promise<GraphDelta | null> => {
      const key = `focus:${focus}`;
      if (inFlightExpandRef.current.has(key)) return null;
      const gen = snapshotGenRef.current;
      inFlightExpandRef.current.add(key);
      try {
        const delta = await expandGraphNodes({ scope, focus, depth: 2, limit });
        applyDelta(delta, gen);
        if (snapshotGenRef.current === gen) {
          expandedNodeIdsRef.current.add(focus);
          const lower = focus.toLowerCase();
          const resolved = delta.nodes.find(
            (node) => node.id === focus || node.slug === focus || node.slug.toLowerCase() === lower,
          );
          if (resolved) expandedNodeIdsRef.current.add(resolved.id);
        }
        return delta;
      } catch {
        return null;
      } finally {
        inFlightExpandRef.current.delete(key);
      }
    },
    [scope, applyDelta],
  );

  // Click-to-expand: immediately morph with loaded edges, and concurrently fetch
  // any unloaded 1-2 hop neighbors in the background.
  useEffect(() => {
    if (!selectedId || !graph) return;
    const node = nodeByIdRef.current.get(selectedId);
    if (!node) return;
    if (expandedNodeIdsRef.current.has(node.id)) return;
    const needsExpand = node.hasGlobalDegree
      ? node.loadedDegree < node.degree
      : Boolean(graph.truncated);
    if (!needsExpand) {
      expandedNodeIdsRef.current.add(node.id);
      return;
    }
    void expandNodeNeighborhood(node.id, 80);
  }, [selectedId, graph, expandNodeNeighborhood]);

  // Late `?node=` / `initialNodeId` deep-link navigation: if the target isn't in
  // the currently loaded skeleton, expand & inject it and select the resolved node.
  const deepLinkDismissed =
    userSelection !== null && userSelection.key === deepLinkKey && userSelection.id === null;
  const unresolvedDeepLinkTarget = useMemo(() => {
    if (!graph || deepLinkDismissed) return null;
    if (initialTarget && !resolveDeepLinkNode(initialTarget, nodes)) return initialTarget;
    if (urlTarget && !resolveDeepLinkNode(urlTarget, nodes)) return urlTarget;
    return null;
  }, [graph, deepLinkDismissed, initialTarget, urlTarget, nodes]);

  useEffect(() => {
    if (!unresolvedDeepLinkTarget) return;
    if (attemptedDeepLinksRef.current.has(unresolvedDeepLinkTarget)) return;
    attemptedDeepLinksRef.current.add(unresolvedDeepLinkTarget);
    const gen = snapshotGenRef.current;
    void expandNodeNeighborhood(unresolvedDeepLinkTarget, 80).then((delta) => {
      if (!delta || snapshotGenRef.current !== gen) return;
      const lower = unresolvedDeepLinkTarget.toLowerCase();
      const resolved =
        delta.nodes.find((node) => node.id === unresolvedDeepLinkTarget) ??
        delta.nodes.find((node) => node.slug === unresolvedDeepLinkTarget) ??
        delta.nodes.find((node) => node.slug.toLowerCase() === lower) ??
        null;
      if (resolved) selectNode(resolved.id);
    });
  }, [unresolvedDeepLinkTarget, expandNodeNeighborhood, selectNode]);

  // Batch-inject any missing nodes seen during live GraphChat SSE traversal.
  const handleNodesSeen = useCallback(
    (ids: string[]) => {
      let added = false;
      for (const id of ids) {
        if (!id) continue;
        if (nodeByIdRef.current.has(id)) continue;
        if (inFlightExpandRef.current.has(`id:${id}`)) continue;
        if (pendingChatIdsRef.current.has(id)) continue;
        pendingChatIdsRef.current.add(id);
        added = true;
      }
      if (!added) return;
      if (chatBatchTimerRef.current !== null) return;
      chatBatchTimerRef.current = window.setTimeout(() => {
        chatBatchTimerRef.current = null;
        const batch = [...pendingChatIdsRef.current];
        pendingChatIdsRef.current.clear();
        const missing = batch.filter(
          (id) => !nodeByIdRef.current.has(id) && !inFlightExpandRef.current.has(`id:${id}`),
        );
        if (missing.length === 0) return;
        const gen = snapshotGenRef.current;
        for (const id of missing) inFlightExpandRef.current.add(`id:${id}`);
        void expandGraphNodes({ scope, ids: missing, depth: 1, limit: 80 })
          .then((delta) => {
            applyDelta(delta, gen);
          })
          .catch(() => {
            // Non-fatal: replay still renders loaded nodes.
          })
          .finally(() => {
            for (const id of missing) inFlightExpandRef.current.delete(`id:${id}`);
          });
      }, 40);
    },
    [scope, applyDelta],
  );

  // Refit the camera once dynamically injected GraphChat pack or receipt replay nodes land in `graph`.
  useEffect(() => {
    if (!graph || activeReceiptReplay?.status !== "ready" || !activeReceiptReplay.replay) return;
    const replay = activeReceiptReplay.replay;
    const applyKey = `${snapshotGenRef.current}:${replay.receipt.id}`;
    if (appliedReceiptKeyRef.current === applyKey) return;
    appliedReceiptKeyRef.current = applyKey;

    const supersededSet = new Set(replay.supersededNow.map((item) => item.nodeId));
    const replayNodes: GraphNode[] = replay.nodes.map((node) =>
      supersededSet.has(node.id) ? { ...node, vitality: "superseded" } : node,
    );
    applyDelta({ nodes: replayNodes, edges: replay.edges }, snapshotGenRef.current);

    const atomIds =
      replay.receipt.atomIds.length > 0
        ? replay.receipt.atomIds
        : replay.nodes.map((node) => node.id);
    if (atomIds.length > 0) {
      const allLoaded = atomIds.every((id) => nodeByIdRef.current.has(id));
      if (allLoaded) {
        pendingFitIdsRef.current = null;
        ringsRef.current?.fitNodes(atomIds);
      } else {
        pendingFitIdsRef.current = atomIds;
        const loadedNow = atomIds.filter((id) => nodeByIdRef.current.has(id));
        if (loadedNow.length > 0) ringsRef.current?.fitNodes(loadedNow);
      }
    }
  }, [activeReceiptReplay, graph, applyDelta]);

  useEffect(() => {
    const fitIds = pendingFitIdsRef.current;
    if (!fitIds || fitIds.length === 0) return;
    const hasPendingChat =
      pendingChatIdsRef.current.size > 0 ||
      [...inFlightExpandRef.current].some((key) => key.startsWith("id:"));
    const allLoaded = fitIds.every((id) => nodeById.has(id));
    if (allLoaded || !hasPendingChat) {
      pendingFitIdsRef.current = null;
      ringsRef.current?.fitNodes(fitIds);
    }
  }, [graph, nodeById]);

  const handleChatPacked = useCallback(
    (nodeIds: string[]) => {
      handleNodesSeen(nodeIds);
      const allLoaded = nodeIds.every((id) => nodeByIdRef.current.has(id));
      if (allLoaded) {
        pendingFitIdsRef.current = null;
        ringsRef.current?.fitNodes(nodeIds);
      } else {
        pendingFitIdsRef.current = nodeIds;
        const loadedNow = nodeIds.filter((id) => nodeByIdRef.current.has(id));
        if (loadedNow.length > 0) ringsRef.current?.fitNodes(loadedNow);
      }
    },
    [handleNodesSeen],
  );
  const selected = selectedId ? nodeById.get(selectedId) ?? null : null;
  const activeDetail = detail && detail.node.id === selectedId ? detail : null;
  const activeSourceId = primarySourceId(activeDetail);
  const inlineSources = activeDetail?.node.sources ?? activeDetail?.sources;
  const inlineSource: SourceSummary | null =
    activeSourceId && inlineSources ? (inlineSources[activeSourceId] ?? null) : null;
  const document =
    documentState &&
    documentState.nodeId === selectedId &&
    (!activeSourceId || documentState.sourceId === activeSourceId)
      ? documentState.doc
      : null;
  const activeSource: SourceDocument | SourceSummary | null = document ?? inlineSource;
  const docOpen = selectedId !== null && docOpenForId === selectedId;
  const activeDocKey = selectedId && activeSourceId ? `${selectedId}:${activeSourceId}` : null;
  const docFailed = activeDocKey !== null && docErrorKey === activeDocKey;
  const sourceAsset = activeSource && sourceAssetState?.docId === activeSource.id ? sourceAssetState.asset : null;
  const sourceAssetLoading = Boolean(
    docOpen && activeSource?.storageUri && sourceAssetState?.docId !== activeSource.id,
  );

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    const requestedId = selectedId;
    fetchNode(requestedId)
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        const sourceId = primarySourceId(result);
        if (!sourceId) return;
        const hydrated = (result.node.sources ?? result.sources)?.[sourceId] ?? null;
        if (hydrated) return;
        // Fallback for responses without inline source hydration.
        void loadFullSourceDocument(sourceId)
          .then((doc) => {
            if (!cancelled) {
              setDocumentState({ nodeId: requestedId, sourceId, doc });
            }
          })
          .catch(() => {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // Lazy full-text fetch: when /v1/read already hydrated source metadata, only
  // fetch /v1/source (+ /v1/document) once the reader opens the document drawer.
  useEffect(() => {
    if (!docOpen || !selectedId || !activeSourceId || document) return;
    let cancelled = false;
    const requestedNodeId = selectedId;
    const requestedSourceId = activeSourceId;
    const errorKey = `${requestedNodeId}:${requestedSourceId}`;
    void loadFullSourceDocument(requestedSourceId)
      .then((doc) => {
        if (cancelled) return;
        setDocErrorKey((current) => (current === errorKey ? null : current));
        setDocumentState({ nodeId: requestedNodeId, sourceId: requestedSourceId, doc });
      })
      .catch(() => {
        if (!cancelled) setDocErrorKey(errorKey);
      });
    return () => {
      cancelled = true;
    };
  }, [docOpen, selectedId, activeSourceId, document]);

  // Lazy binary asset fetch: only sign a 5-minute R2 URL once the reader opens
  // the source drawer for a multimodal source.
  useEffect(() => {
    if (!docOpen || !activeSource?.storageUri) return;
    let cancelled = false;
    const requestedDocId = activeSource.id;
    fetchSourceAsset(requestedDocId)
      .then((asset) => {
        if (!cancelled) setSourceAssetState({ docId: requestedDocId, asset });
      })
      .catch(() => {
        if (!cancelled) setSourceAssetState({ docId: requestedDocId, asset: null });
      });
    return () => {
      cancelled = true;
    };
  }, [docOpen, activeSource?.id, activeSource?.storageUri]);

  const selectedEdges = useMemo(() => {
    if (!visibleGraph || !selectedId) return [];
    return visibleGraph.edges
      .filter((edge) => edge.fromNodeId === selectedId || edge.toNodeId === selectedId)
      .map((edge) => {
        const otherId = edge.fromNodeId === selectedId ? edge.toNodeId : edge.fromNodeId;
        return {
          id: edge.id,
          predicate: edge.predicate,
          outbound: edge.fromNodeId === selectedId,
          other: nodeById.get(otherId) ?? null,
        };
      })
      .filter((row) => row.other !== null);
  }, [visibleGraph, selectedId, nodeById]);

  const typeCounts = useMemo(() => {
    const byType = visibleGraph?.totals?.byType;
    if (byType) {
      const entries = Object.entries(byType)
        .filter((entry): entry is [NodeType, number] => entry[1] > 0)
        .sort((left, right) => right[1] - left[1]);
      if (entries.length > 0) return entries;
    }
    const counts = new Map<NodeType, number>();
    for (const node of nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [visibleGraph?.totals?.byType, nodes]);

  const trimmedQuery = query.trim();
  const [serverSearch, setServerSearch] = useState<{
    query: string;
    loading: boolean;
    nodes: GraphNode[];
  }>({ query: "", loading: false, nodes: [] });

  useEffect(() => {
    if (trimmedQuery.length < 2) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setServerSearch((prev) => ({
        query: prev.query,
        loading: true,
        nodes: prev.query === trimmedQuery ? prev.nodes : [],
      }));
      void searchGraphNodes(trimmedQuery, scope, 12, controller.signal)
        .then((result) => {
          if (cancelled) return;
          setServerSearch({
            query: trimmedQuery,
            loading: false,
            nodes: result.nodes,
          });
        })
        .catch(() => {
          if (cancelled) return;
          setServerSearch((prev) => ({
            query: trimmedQuery,
            loading: false,
            nodes: prev.query === trimmedQuery ? prev.nodes : [],
          }));
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [trimmedQuery, scope]);

  const serverHitsPending =
    trimmedQuery.length >= 2 &&
    (serverSearch.loading || serverSearch.query !== trimmedQuery);
  const activeServerHits =
    trimmedQuery.length >= 2 && serverSearch.query === trimmedQuery
      ? serverSearch.nodes
      : EMPTY_SEARCH_NODES;

  const matches = useMemo<SearchMatch[]>(() => {
    const needle = trimmedQuery.toLowerCase();
    if (needle.length < 2) return [];

    const merged = new Map<string, SearchMatch>();
    for (const node of nodes) {
      if (node.title.toLowerCase().includes(needle) || node.slug.toLowerCase().includes(needle)) {
        merged.set(node.id, {
          id: node.id,
          title: node.title,
          type: node.type,
          slug: node.slug,
          degree: node.degree,
          loaded: true,
          loadedDegree: node.loadedDegree,
          hasGlobalDegree: node.hasGlobalDegree,
        });
      }
    }

    for (const hit of activeServerHits) {
      if (activeMetadataFilter && !matchesClientMetadata(hit.metadata, activeMetadataFilter)) {
        continue;
      }
      const existing = merged.get(hit.id);
      const hitDegree = typeof hit.degree === "number" ? hit.degree : 0;
      if (existing) {
        if (hitDegree > existing.degree) {
          merged.set(hit.id, {
            ...existing,
            degree: hitDegree,
            hasGlobalDegree: true,
          });
        }
      } else {
        const loadedNode = nodeById.get(hit.id);
        merged.set(hit.id, {
          id: hit.id,
          title: hit.title,
          type: hit.type,
          slug: hit.slug,
          degree: loadedNode ? Math.max(loadedNode.degree, hitDegree) : hitDegree,
          loaded: Boolean(loadedNode),
          loadedDegree: loadedNode?.loadedDegree ?? 0,
          hasGlobalDegree: typeof hit.degree === "number" || Boolean(loadedNode?.hasGlobalDegree),
        });
      }
    }

    const rank = (item: SearchMatch): number => {
      const title = item.title.toLowerCase();
      const slug = item.slug.toLowerCase();
      if (title === needle || slug === needle) return 3;
      if (title.startsWith(needle) || slug.startsWith(needle)) return 2;
      return 1;
    };

    return [...merged.values()]
      .sort((left, right) => {
        const rankDiff = rank(right) - rank(left);
        if (rankDiff !== 0) return rankDiff;
        return right.degree - left.degree;
      })
      .slice(0, 12);
  }, [trimmedQuery, nodes, activeServerHits, nodeById, activeMetadataFilter]);

  const safeActiveMatch = matches.length > 0 ? Math.min(activeMatch, matches.length - 1) : 0;

  const focusNode = useCallback(
    (node: VizNode) => {
      selectNode(node.id);
      setQuery("");
      setActiveMatch(0);
      searchRef.current?.blur();
    },
    [selectNode],
  );

  const pickSearchMatch = useCallback(
    (match: SearchMatch) => {
      setQuery("");
      setActiveMatch(0);
      searchRef.current?.blur();

      const existing = nodeByIdRef.current.get(match.id);
      if (existing) {
        selectNode(existing.id);
        const needsExpand =
          !expandedNodeIdsRef.current.has(existing.id) &&
          (existing.hasGlobalDegree
            ? existing.loadedDegree < existing.degree
            : Boolean(graphRef.current?.truncated));
        if (needsExpand) {
          void expandNodeNeighborhood(existing.id, 60);
        }
        return;
      }

      const gen = snapshotGenRef.current;
      void expandNodeNeighborhood(match.id, 60).then((delta) => {
        if (!delta || snapshotGenRef.current !== gen) return;
        const resolved =
          delta.nodes.find((node) => node.id === match.id) ??
          delta.nodes.find((node) => node.slug === match.slug);
        selectNode(resolved ? resolved.id : match.id);
      });
    },
    [selectNode, expandNodeNeighborhood],
  );

  const focusNodeById = useCallback(
    (nodeId: string) => {
      const existing = nodeByIdRef.current.get(nodeId);
      if (existing) {
        focusNode(existing);
        return;
      }
      const gen = snapshotGenRef.current;
      void expandNodeNeighborhood(nodeId, 60).then((delta) => {
        if (!delta || snapshotGenRef.current !== gen) return;
        const resolved = delta.nodes.find((node) => node.id === nodeId);
        selectNode(resolved ? resolved.id : nodeId);
      });
    },
    [focusNode, expandNodeNeighborhood, selectNode],
  );

  const onSearchKey = (event: React.KeyboardEvent) => {
    if (matches.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveMatch((current) => (current + 1) % matches.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveMatch((current) => (current - 1 + matches.length) % matches.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const match = matches[safeActiveMatch];
      if (match) pickSearchMatch(match);
    }
  };

  // A container query in spirit: the chat docks to the side when there is room
  // for a graph beside it, and to the bottom when there is not.
  const narrow = size.width < 720;
  /** What the rail is currently taking from the canvas, or nothing when closed. */
  const railPx = chatOpen && !narrow ? rail.size : 0;
  const hudOpen = chatOpen && !narrow && chatStages.length > 0;
  const canvasWidth = Math.max(240, size.width - railPx);
  const canvasHeight = chatOpen && narrow ? Math.round(size.height * 0.38) : size.height;
  const detailNode = activeDetail?.node;
  const activeSnapshotNode = selectedId ? graph?.nodes.find((n) => n.id === selectedId) : undefined;
  const summary = detailNode?.summary ?? activeSnapshotNode?.summary ?? null;
  const nodeMetadataEntries = useMemo(
    () => displayableMetadataEntries(detailNode?.metadata ?? activeSnapshotNode?.metadata),
    [detailNode?.metadata, activeSnapshotNode?.metadata],
  );
  const evidenceTexts = (detailNode?.evidence ?? [])
    .flatMap((item) => ("text" in item ? [item.text] : []))
    .filter((text) => text.trim().length > 3 && !/^-+$/.test(text.trim()));

  return (
    <div
      ref={containerRef}
      className={`graph-stage relative h-full w-full overflow-hidden text-foreground ${dark ? "bg-[#07080a]" : "bg-background"}`}
    >
      {visibleGraph ? (
        <Rings
          ref={ringsRef}
          snapshot={visibleGraph}
          totals={visibleGraph.totals}
          focusNodeId={selectedId}
          width={canvasWidth}
          height={canvasHeight}
          dark={dark}
          highlights={effectiveHighlights}
          chatFocusId={chatFocusId}
          hudOpen={hudOpen}
          externalHoverId={chatCitationHoverId}
          focusType={focusType}
          teamIds={scope === "all" && !activeSpace ? teamIds : undefined}
          livePulses={livePulses}
          livePulseVersion={livePulseVersion}
          onSelect={selectNode}
        />
      ) : (
        <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
          Loading graph…
        </div>
      )}

      {graph && graph.nodes.length === 0 ? (
        <div role="status" className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <h2 className="text-[17px] font-medium">
            {activeSpace
              ? `No memories in ${formatSpaceDisplay(activeSpace)} yet`
              : scope === "team"
                ? "No team memories yet"
                : "No memories yet"}
          </h2>
          <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
            {activeSpace
              ? "Upload a document or tell a connected agent to remember something in this graph."
              : scope === "mine"
                ? "Upload a document or tell your agent to remember something."
                : "Tell your agent to save a memory to the team, or ask it which of your memories to share."}
          </p>
        </div>
      ) : visibleGraph && visibleGraph.nodes.length === 0 && activeMetadataFilter ? (
        <div role="status" className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2.5 px-6 text-center">
          <h2 className="text-[17px] font-medium">No matching memories</h2>
          <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
            No loaded nodes match metadata filter{" "}
            <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-foreground">
              {activeMetadataSummary}
            </code>
            .
          </p>
          <button
            type="button"
            onClick={() => {
              setMetadataFilterInput("");
              setMetadataFilterOpen(false);
            }}
            className="pointer-events-auto mt-1 h-8 rounded-md border border-border/70 bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            Clear metadata filter
          </button>
        </div>
      ) : null}

      <div className={`pointer-events-none absolute left-4 z-20 flex flex-col items-start gap-2.5 ${chatOpen && narrow ? "top-4" : "bottom-4"}`}>
        <details
          className={`pointer-events-auto rounded-xl border border-border/60 bg-card/95 p-2 shadow-sm backdrop-blur ${
            chatOpen && narrow ? "hidden" : ""
          }`}
        >
          <summary className="cursor-pointer rounded-lg px-2 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {focusType ? `Node types · ${focusType}` : "Node types"}
          </summary>
          <div className="mt-1 flex max-h-[min(22rem,calc(100dvh-17rem))] flex-col gap-0.5 overflow-y-auto pr-0.5">
            {typeCounts.map(([type, count]) => (
              <button
                key={type}
                type="button"
                onClick={() => setFocusType(focusType === type ? null : type)}
                aria-pressed={focusType === type}
                className={`flex min-h-8 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  focusType !== null && focusType !== type ? "opacity-50" : ""
                }`}
              >
                <span className="size-2 shrink-0 rounded-[2px]" style={{ background: typeColor(type, dark) }} aria-hidden />
                <span className="text-foreground">{type}</span>
                <span className="ml-auto pl-4 tabular-nums text-muted-foreground">{count}</span>
              </button>
            ))}
          </div>
        </details>
        <div className="pointer-events-auto flex flex-wrap items-center gap-2.5">
          <div
            role="status"
            aria-live="polite"
            title={liveConnected ? "Connected to live memory stream" : "Live memory stream paused"}
            className="flex h-9 max-w-[260px] items-center gap-2 rounded-full border border-border/70 bg-card/90 px-3 text-xs text-muted-foreground shadow-sm backdrop-blur"
          >
            <span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden>
              {liveConnected && liveActivity && !reducedMotion ? (
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-[var(--cta-bg)] opacity-60" />
              ) : null}
              <span
                className={`relative inline-flex size-1.5 rounded-full ${
                  liveConnected ? "bg-[var(--cta-bg)]" : "bg-muted-foreground/40"
                }`}
              />
            </span>
            <span className="truncate font-mono text-[11px] text-foreground/90">
              {liveActivity ? liveActivity.label : liveConnected ? "Live" : "Paused"}
            </span>
          </div>
        </div>
      </div>

      {/* At 375px the chat takes the bottom two thirds; the floating search
          card would then cover most of what is left of the graph. */}
      <div className={`absolute left-4 top-4 w-80 max-w-full pr-4 sm:pr-0 ${query.trim().length >= 2 ? "z-30" : "z-10"} ${chatOpen && narrow ? "hidden" : ""}`}>
        <div className="rounded-xl border border-border/70 bg-card shadow-sm focus-within:ring-2 focus-within:ring-ring">
          <div className="flex items-center gap-2 px-3.5">
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveMatch(0);
              }}
              onKeyDown={onSearchKey}
              placeholder={activeSpace ? `Search ${formatSpaceDisplay(activeSpace)}` : SCOPE_SEARCH[scope]}
              aria-label={activeSpace ? `Search ${formatSpaceDisplay(activeSpace)}` : SCOPE_SEARCH[scope]}
              className="h-11 min-w-0 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <button
              type="button"
              onClick={() => setMetadataFilterOpen((open) => !open)}
              aria-expanded={metadataFilterOpen}
              aria-label="Toggle metadata filter"
              title="Filter nodes by metadata (e.g. project=billing, env=prod)"
              className={`flex size-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
                activeMetadataFilter || metadataFilterOpen
                  ? "border-[var(--cta-bg)]/50 bg-[var(--cta-bg)]/10 text-[var(--cta-bg)]"
                  : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <SlidersHorizontal className="size-3.5" aria-hidden />
            </button>
            <kbd className="shrink-0 rounded-md border border-border/60 px-1.5 text-xs text-muted-foreground">
              ⌘K
            </kbd>
          </div>
          {metadataFilterOpen || activeMetadataFilter || parsedMetadataFilter.error ? (
            <div className="border-t border-border/70 px-3 py-2">
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={metadataFilterInput}
                  onChange={(event) => setMetadataFilterInput(event.target.value)}
                  placeholder="project=billing, env=prod or JSON"
                  aria-label="Metadata filter"
                  className={`h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-[11.5px] outline-none placeholder:text-muted-foreground focus:border-ring ${
                    parsedMetadataFilter.error ? "border-destructive" : "border-border/70"
                  }`}
                />
                {metadataFilterInput ? (
                  <button
                    type="button"
                    onClick={() => setMetadataFilterInput("")}
                    aria-label="Clear metadata filter"
                    className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                ) : null}
              </div>
              {parsedMetadataFilter.error ? (
                <p role="alert" className="mt-1.5 text-[11px] leading-snug text-destructive">
                  {parsedMetadataFilter.error}
                </p>
              ) : null}
              {activeMetadataFilter ? (
                <div className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 px-2 py-1 font-mono text-[11px] text-foreground">
                  <span className="truncate" title={`Filter: ${activeMetadataSummary}`}>
                    <span className="text-[var(--cta-bg)]">Filter:</span> {activeMetadataSummary}{" "}
                    <span className="text-muted-foreground">
                      ({nodes.length} matched)
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setMetadataFilterInput("");
                      setMetadataFilterOpen(false);
                    }}
                    aria-label="Clear active metadata filter"
                    className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {onScopeChange && !activeSpace ? (
            <div className="border-t border-border/70 p-2">
              <Theme theme={gothicTheme} mode={dark ? "dark" : "light"}>
                <ToggleButtonGroup
                  label="Whose memories"
                  type="single"
                  size="sm"
                  value={scope}
                  onChange={(value) => {
                    if (value === "mine" || value === "team" || value === "all") onScopeChange(value);
                  }}
                >
                  <ToggleButton value="mine" label="Mine" />
                  <ToggleButton value="team" label="Team" />
                  <ToggleButton value="all" label="All" />
                </ToggleButtonGroup>
              </Theme>
            </div>
          ) : null}
          {matches.length > 0 ? (
            <div className="border-t border-border/70 p-2">
              {matches.map((node, index) => (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => pickSearchMatch(node)}
                  onMouseEnter={() => setActiveMatch(index)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    index === safeActiveMatch ? "bg-muted" : ""
                  }`}
                >
                  <span className="truncate text-sm">{node.title}</span>
                  <span className="ml-auto inline-flex shrink-0 items-center gap-1.5">
                    {!node.loaded ? (
                      <span
                        title="Not yet on canvas — click to load"
                        className="rounded border border-dashed border-border/70 px-1 py-0.5 font-mono text-[10px] text-muted-foreground"
                      >
                        +load
                      </span>
                    ) : null}
                    <span className="inline-flex items-center gap-1.5 rounded border border-border/60 bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      <span
                        className="size-1.5 shrink-0 rounded-[2px]"
                        style={{ background: typeColor(node.type, dark) }}
                        aria-hidden
                      />
                      {node.type}
                    </span>
                  </span>
                </button>
              ))}
              <p className="mt-1 border-t border-border/70 px-2 pb-1 pt-2 text-xs text-muted-foreground">
                {visibleGraph?.totals?.nodes && visibleGraph.totals.nodes > nodes.length
                  ? `${matches.length} ${matches.length === 1 ? "match" : "matches"} · ${
                      serverHitsPending
                        ? "searching all memories…"
                        : `${nodes.length.toLocaleString()} of ${visibleGraph.totals.nodes.toLocaleString()} loaded`
                    } · Enter to open`
                  : `${matches.length} of ${nodes.length} · Enter to open`}
              </p>
            </div>
          ) : trimmedQuery.length >= 2 ? (
            <p className="border-t px-3 py-2 text-sm text-muted-foreground">
              {serverHitsPending ? "Searching…" : "No matches."}
            </p>
          ) : null}
        </div>
        {!chatOpen || canUpload ? (
          <div className="mt-2 flex items-center gap-2">
            {chatOpen ? null : (
              <button
                type="button"
                onClick={() => setChatOpen(true)}
                className="flex flex-1 items-center gap-2 rounded-xl border border-border/70 bg-card px-4 py-3 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>Ask the graph</span>
                <span className="ml-auto text-xs text-muted-foreground">→</span>
              </button>
            )}
            {canUpload ? (
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                title="Upload a document with optional metadata tags"
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl border border-border/70 bg-card px-3.5 py-3 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  chatOpen ? "w-full" : "shrink-0"
                }`}
              >
                <Upload className="size-3.5 text-muted-foreground" aria-hidden />
                <span>Upload</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* RetrievalHud stays cleanly anchored at top-right (or top-left below search
          when Node Inspector is open) so it never overlaps the bottom Rings toolbar. */}
      {urlReceiptParam ? (
        <div
          role="region"
          aria-label="Recall Replay"
          className="pointer-events-auto absolute top-4 z-20 w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 rounded-xl border border-border/70 bg-card/95 px-4 py-3 shadow-sm backdrop-blur"
          style={{ left: Math.max(180, Math.round(canvasWidth / 2)) }}
        >
          {receiptReplayLoading ? (
            <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
              <span>Loading recall replay…</span>
              <button
                type="button"
                onClick={clearReceiptReplay}
                className="shrink-0 rounded-md border border-border/70 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Clear replay
              </button>
            </div>
          ) : activeReceiptReplay?.status === "error" ? (
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted-foreground">{activeReceiptReplay.error ?? "Recall receipt unavailable."}</span>
              <button
                type="button"
                onClick={clearReceiptReplay}
                className="shrink-0 rounded-md border border-border/70 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Clear replay
              </button>
            </div>
          ) : activeReceiptReplay?.replay ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <span className="size-1.5 rounded-full bg-[var(--cta-bg)]" aria-hidden />
                    Recall replay
                  </span>
                  <span aria-hidden>·</span>
                  <span className="font-mono text-[11px]">
                    {formatReplayTimestamp(activeReceiptReplay.replay.receipt.asOf)}
                  </span>
                  <span aria-hidden>·</span>
                  <span>
                    {activeReceiptReplay.replay.receipt.atomIds.length}{" "}
                    {activeReceiptReplay.replay.receipt.atomIds.length === 1 ? "atom" : "atoms"}
                  </span>
                  {activeReceiptReplay.replay.receipt.outcomeStatus !== "pending" ? (
                    <span className="rounded border border-border/70 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-foreground/80">
                      {activeReceiptReplay.replay.receipt.outcomeStatus}
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={clearReceiptReplay}
                  className="shrink-0 rounded-md border border-border/70 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Clear replay
                </button>
              </div>
              <p
                className="truncate text-sm font-medium text-foreground"
                title={activeReceiptReplay.replay.receipt.query}
              >
                “{activeReceiptReplay.replay.receipt.query}”
              </p>
              {activeReceiptReplay.replay.supersededNow.length > 0 ? (
                <div className="rounded-lg border border-[var(--signal)]/35 bg-[var(--signal)]/10 px-2.5 py-2 text-xs">
                  <p className="font-medium text-[var(--signal)]">
                    {activeReceiptReplay.replay.supersededNow.length}{" "}
                    {activeReceiptReplay.replay.supersededNow.length === 1 ? "atom" : "atoms"} superseded since recall
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {activeReceiptReplay.replay.supersededNow.map((item) => (
                      <button
                        key={item.nodeId}
                        type="button"
                        onClick={() => focusNodeById(item.nodeId)}
                        className="inline-flex max-w-full items-center gap-1 rounded border border-[var(--signal)]/35 bg-card/90 px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        title={
                          item.replacedByTitle
                            ? `${item.title} → replaced by ${item.replacedByTitle}`
                            : item.title
                        }
                      >
                        <span className="truncate line-through opacity-80">{item.title}</span>
                        {item.replacedByTitle ? (
                          <span className="truncate text-[var(--signal)]">→ {item.replacedByTitle}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  All recalled atoms are still current.
                </p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {hudOpen ? (
        <div
          className={`pointer-events-auto absolute z-20 ${
            selected && !docOpen
              ? onScopeChange && !activeSpace
                ? "left-4 top-32"
                : "left-4 top-[4.5rem]"
              : "top-4"
          }`}
          style={selected && !docOpen ? undefined : { right: railPx + 16 }}
        >
          <RetrievalHud
            stages={chatStages}
            running={!chatStages.some((stage) => stage.key === "done")}
            dark={dark}
          />
        </div>
      ) : null}

      {chatOpen ? (
        <aside
          aria-label="Ask the graph"
          className={
            narrow
              ? "absolute inset-x-0 bottom-0 z-20 h-[62%] border-t border-border/70"
              : "absolute inset-y-0 right-0 z-20 border-l border-border/70"
          }
          style={narrow ? undefined : { width: rail.size }}
        >
          <GraphChat
            dark={dark}
            narrow={narrow}
            lastWritten={lastWritten}
            resizable={rail.props}
            turns={chatTurns}
            onTurnsChange={setChatTurns}
            metadataFilter={activeMetadataFilter}
            metadataFilterInput={metadataFilterInput}
            onMetadataFilterInputChange={setMetadataFilterInput}
            onStages={setChatStages}
            onHighlights={setHighlights}
            onHoverNode={setChatCitationHoverId}
            onNodesSeen={handleNodesSeen}
            onNavigateUsage={onNavigateUsage}
            onFocusNode={focusNodeById}
            onPacked={handleChatPacked}
            onClose={closeChat}
          />
        </aside>
      ) : null}

      {selected && !docOpen ? (
        <div
          className="absolute bottom-4 z-30 flex max-h-[calc(100%-6rem)] w-80 max-w-[calc(100%-2rem)] flex-col rounded-2xl border border-border/70 bg-card p-5 shadow-sm sm:bottom-auto sm:top-4 sm:max-h-[calc(100%-2rem)]"
          style={{ right: railPx > 0 ? railPx + 16 : 16 }}
        >
          <div className="flex items-start justify-between gap-3">
            <p className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded border border-border/70 bg-background/60 px-2 py-0.5 text-[11px] font-medium capitalize text-foreground/90">
                <span
                  className="size-1.5 shrink-0 rounded-[2px]"
                  style={{ background: typeColor(selected.type, dark) }}
                  aria-hidden
                />
                {selected.type}
              </span>
              {selected.vitality ? (
                <span
                  className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-normal ${NODE_VITALITY_LABEL[selected.vitality].badgeClass} ${
                    NODE_VITALITY_LABEL[selected.vitality].struck ? "line-through" : ""
                  }`}
                >
                  {NODE_VITALITY_LABEL[selected.vitality].label}
                </span>
              ) : null}
              {teamIds.has(selected.id) ? (
                <span className="rounded border border-emerald-500/30 bg-emerald-600/10 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300">
                  Team
                </span>
              ) : null}
            </p>
            <button
              type="button"
              onClick={() => selectNode(null)}
              aria-label="Close panel"
              className="flex size-7 shrink-0 items-center justify-center rounded-lg text-lg leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              ×
            </button>
          </div>
          <h2 className="mt-2 text-lg font-semibold leading-snug tracking-tight">{selected.title}</h2>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {selected.degree} connections · recalled{" "}
            {detailNode ? detailNode.accessCount : selected.accessCount}x
          </p>
          <NodeIdChip id={selected.id} />
          {!activeDetail ? (
            <div className="mt-3 flex flex-col gap-2">
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-4/5" />
            </div>
          ) : summary ? (
            <p className="mt-4 text-sm leading-6 text-muted-foreground">{plainText(summary)}</p>
          ) : evidenceTexts[0] ? (
            <p className="mt-4 text-sm leading-6 text-muted-foreground">
              {plainText(evidenceTexts[0]).slice(0, 280)}
            </p>
          ) : null}
          {nodeMetadataEntries.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Node metadata">
              {nodeMetadataEntries.map(([key, value]) => (
                <span
                  key={key}
                  className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-background/60 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                  title={`${key}: ${value}`}
                >
                  <span className="shrink-0 opacity-75">{key}:</span>
                  <span className="truncate text-foreground/90">{value}</span>
                </span>
              ))}
            </div>
          ) : null}
          {activeSource ? (
            <div className="mt-4 rounded-lg border border-border/70 bg-background/40">
              <button
                type="button"
                onClick={() => setDocOpenForId(selected.id)}
                className="flex w-full items-start justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={activeSource.uri ?? activeSource.title}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium leading-snug">
                    {sourceDisplayTitle(activeSource)}
                  </span>
                  {activeSource.uri ? (
                    <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
                      {activeSource.uri}
                    </span>
                  ) : sourceFilename(activeSource) && sourceFilename(activeSource) !== sourceDisplayTitle(activeSource) ? (
                    <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
                      {sourceFilename(activeSource)}
                    </span>
                  ) : null}
                </span>
                <span className="shrink-0 pt-0.5 text-xs text-muted-foreground">
                  {document
                    ? `${Math.max(1, Math.round(document.contentText.length / 1000))}k chars`
                    : typeof activeSource.byteSize === "number"
                      ? formatAssetBytes(activeSource.byteSize)
                      : "Open →"}
                </span>
              </button>
              {isHttpUrl(activeSource.uri) ? (
                <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-1.5 text-[11px] text-muted-foreground">
                  <span className="truncate font-mono uppercase tracking-[0.06em]">{activeSource.kind}</span>
                  <a
                    href={activeSource.uri}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shrink-0 text-[var(--cta-bg)] hover:underline"
                  >
                    Open link ↗
                  </a>
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="mt-4 min-h-0 flex-1 overflow-y-auto border-t border-border/70 pt-3">
            {selectedEdges.map((edge) => (
              <button
                key={edge.id}
                type="button"
                onClick={() => edge.other && focusNode(edge.other)}
                className="flex w-full items-baseline gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={edge.other?.title}
              >
                <span className="shrink-0 text-xs text-muted-foreground">
                  {edge.outbound ? "→" : "←"} {edge.predicate}
                </span>
                <span className="truncate text-sm">{edge.other?.title}</span>
              </button>
            ))}
            {selectedEdges.length === 0 ? (
              <p className="px-1 py-1 text-sm text-muted-foreground">No connections yet.</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {selected && docOpen && activeSource ? (
        <aside className="absolute inset-y-0 right-0 z-30 flex w-[28rem] max-w-full flex-col border-l border-border/70 bg-card">
          <header className="border-b border-border/70 px-6 py-5">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setDocOpenForId(null)}
                className="text-xs uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground"
              >
                ← Back
              </button>
              <button
                type="button"
                onClick={() => selectNode(null)}
                aria-label="Close panel"
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-lg leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                ×
              </button>
            </div>
            <h2 className="mt-3 text-xl font-semibold leading-snug tracking-tight">{selected.title}</h2>
            {activeSource.title && activeSource.title !== selected.title ? (
              <p className="mt-1 text-xs font-medium text-foreground/85">{activeSource.title}</p>
            ) : null}
            {activeSource.uri ? (
              isHttpUrl(activeSource.uri) ? (
                <a
                  href={activeSource.uri}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1.5 block truncate font-mono text-xs text-[var(--cta-bg)] hover:underline"
                  title={activeSource.uri}
                >
                  {activeSource.uri} ↗
                </a>
              ) : (
                <p className="mt-1.5 truncate font-mono text-xs text-muted-foreground" title={activeSource.uri}>
                  {activeSource.uri}
                </p>
              )
            ) : null}
            {displayableMetadataEntries(activeSource.metadata).length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {displayableMetadataEntries(activeSource.metadata).map(([key, value]) => (
                  <span
                    key={key}
                    className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-background/60 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                    title={`${key}: ${value}`}
                  >
                    <span className="shrink-0 opacity-75">{key}:</span>
                    <span className="truncate text-foreground/85">{value}</span>
                  </span>
                ))}
              </div>
            ) : null}
            <NodeIdChip id={selected.id} />
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {activeSource.storageUri ? (
              <div className="mb-5">
                {activeSource.mimeType?.startsWith("image/") ? (
                  <div className="overflow-hidden rounded-lg border border-border/70 bg-background/70">
                    {sourceAssetLoading ? (
                      <div className="p-3">
                        <Skeleton className="h-44 w-full rounded" />
                      </div>
                    ) : sourceAsset ? (
                      <img
                        src={sourceAsset.url}
                        alt={activeSource.title}
                        loading="lazy"
                        className="max-h-72 w-full bg-background object-contain p-2"
                      />
                    ) : null}
                    <div className="flex items-center justify-between gap-3 border-t border-border/70 px-3.5 py-2 font-mono text-[11px] text-muted-foreground">
                      <span className="truncate">
                        {activeSource.mimeType}
                        {typeof activeSource.byteSize === "number" ? ` · ${formatAssetBytes(activeSource.byteSize)}` : ""}
                      </span>
                      {sourceAsset ? (
                        <a
                          href={sourceAsset.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="shrink-0 text-[var(--cta-bg)] hover:underline"
                        >
                          Open original ↗
                        </a>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/70 px-3.5 py-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="rounded border border-border/70 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
                          {mediaKindBadge(activeSource.kind, activeSource.mimeType)}
                        </span>
                        <span className="truncate text-[13px] font-medium text-foreground">{activeSource.title}</span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                        {activeSource.mimeType ?? "application/octet-stream"}
                        {typeof activeSource.byteSize === "number" ? ` · ${formatAssetBytes(activeSource.byteSize)}` : ""}
                      </p>
                    </div>
                    {sourceAsset ? (
                      <a
                        href={sourceAsset.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 rounded-md border border-border/70 px-2.5 py-1.5 font-mono text-[11px] text-foreground transition-colors hover:bg-muted"
                      >
                        Open ↗
                      </a>
                    ) : sourceAssetLoading ? (
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">Loading…</span>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
            {document ? (
              <div
                className="doc-prose"
                dangerouslySetInnerHTML={{ __html: renderDocument(document.contentText) }}
              />
            ) : docFailed ? (
              <p className="text-sm text-muted-foreground">Could not load full document text.</p>
            ) : (
              <div className="flex flex-col gap-2.5">
                <Skeleton className="h-3.5 w-full" />
                <Skeleton className="h-3.5 w-11/12" />
                <Skeleton className="h-3.5 w-4/5" />
                <Skeleton className="mt-2 h-3.5 w-full" />
                <Skeleton className="h-3.5 w-3/4" />
              </div>
            )}
          </div>
        </aside>
      ) : null}

      {canUpload ? (
        <UploadDocumentModal
          open={uploadOpen}
          onClose={() => setUploadOpen(false)}
          targetSpace={uploadTargetSpace}
          targetLabel={activeSpace}
          onUploaded={() => onUploaded?.()}
        />
      ) : null}
    </div>
  );
}

function primarySourceId(detail: NodeDetail | null): string | null {
  if (!detail) return null;
  return (
    [...detail.node.annotations].reverse().find((annotation) => annotation.sourceId)?.sourceId ??
    detail.node.evidence.flatMap((item) => ("sourceId" in item ? [item.sourceId] : [])).at(-1) ??
    detail.node.evidence.find((item) => !("sourceId" in item) && "id" in item)?.id ??
    null
  );
}

async function loadFullSourceDocument(sourceId: string): Promise<SourceDocument> {
  const doc = await fetchSource(sourceId);
  const episodeOf = doc.metadata?.episodeOf;
  const logicalUri = typeof episodeOf === "string" ? episodeOf : doc.uri;
  if (logicalUri) {
    try {
      const full = await fetchDocument(logicalUri);
      return { ...doc, uri: full.uri, contentText: full.contentText };
    } catch {
      // fall through to the raw source
    }
  }
  return doc;
}

function isHttpUrl(uri: string | null | undefined): uri is string {
  if (!uri) return false;
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sourceFilename(source: { metadata?: Record<string, unknown> }): string | null {
  const raw = source.metadata?.filename;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sourceDisplayTitle(source: { title: string; metadata?: Record<string, unknown> }): string {
  const title = source.title.trim();
  return title.length > 0 ? title : (sourceFilename(source) ?? "Open document");
}

function formatAssetBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mediaKindBadge(kind: string, mimeType?: string | null): string {
  if (mimeType === "application/pdf" || kind === "pdf") return "PDF";
  if (mimeType?.startsWith("audio/") || kind === "audio") return "AUDIO";
  if (mimeType?.startsWith("image/") || kind === "image") return "IMAGE";
  return "FILE";
}
