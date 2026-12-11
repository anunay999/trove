import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { motion } from "motion/react";
import Rings from "@/components/Rings";
import { Theme } from "@astryxdesign/core/theme";
import { gothicTheme } from "@/themes/gothic";
import type { Graph3DHandle } from "@/components/Graph3D";
import ForceGraph2D from "react-force-graph-2d";
import { forceCollide, forceRadial, forceX, forceY } from "d3-force-3d";
import { useResizable } from "@astryxdesign/core/Resizable";
import { Skeleton } from "@/components/ui/skeleton";
import { GraphChat, RetrievalHud, type ChatTurn, type Stage } from "@/components/GraphChat";
import { playTick } from "@/components/bencho/sounds";
import {
  highlightInk,
  usePrefersReducedMotion,
  type ChatHighlights,
} from "@/lib/graphChatState";
import { plainText, renderDocument } from "@/lib/markdown";
import { loadLayout, saveLayout } from "@/lib/graphLayoutCache";
import { typeColor } from "@/lib/viz";
import {
  fetchDocument,
  fetchNode,
  fetchSource,
  fetchSourceAsset,
  streamLiveEvents,
  type GraphSnapshot,
  type LiveEvent,
  type NodeDetail,
  type Scope,
  type NodeType,
  type SourceAsset,
  type SourceDocument,
  type VitalityState,
} from "@/lib/api";

const Graph3D = lazy(() => import("@/components/Graph3D"));

class Graph3DBoundary extends Component<{ children: React.ReactNode; onFailure: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure(); }
  render() { return this.state.failed ? null : this.props.children; }
}

type VizNode = {
  id: string;
  title: string;
  type: NodeType;
  slug: string;
  accessCount: number;
  degree: number;
  vitality?: VitalityState;
  x?: number;
  y?: number;
};

type VizLink = {
  source: string | VizNode;
  target: string | VizNode;
  predicate: string;
};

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
/** Middle value, so an outlying atom cannot drag the framing toward itself. */
function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

const RAIL_BREAKPOINT_PX = 1280;
const RAIL_FRACTION_NARROW = 0.3;
const RAIL_FRACTION_WIDE = 0.4;
const RAIL_MAX_FRACTION = 0.5;
const RAIL_MIN_PX = 320;

function railSizing(): { defaultSize: number; minSizePx: number; maxSizePx: number; autoSaveId: string } {
  const viewport = window.innerWidth;
  const fraction = viewport >= RAIL_BREAKPOINT_PX ? RAIL_FRACTION_WIDE : RAIL_FRACTION_NARROW;
  const ceiling = Math.round(viewport * RAIL_MAX_FRACTION);
  // The floor is a readability minimum, but it must never beat the ceiling on a
  // small screen, or the rail would open past half the width to satisfy it.
  const floor = Math.min(RAIL_MIN_PX, ceiling);
  return {
    defaultSize: Math.round(Math.min(ceiling, Math.max(floor, viewport * fraction))),
    minSizePx: floor,
    maxSizePx: ceiling,
    // Moves with the sizing: a width dragged under the old rules is a
    // preference for a rule that no longer exists, and a stored 60% would
    // otherwise outlive the cap that exists to prevent it.
    autoSaveId: "trove:graph-chat-rail:v3",
  };
}

const SCOPE_SEARCH: Record<Scope, string> = { mine: "Search your memories", team: "Search team memories", all: "Search memories" };

const LIVE_PULSE_DURATION_MS = 2200;
const LIVE_ACTIVITY_TTL_MS = 8000;

function formatLiveActivity(event: LiveEvent): string {
  const actor = event.actorId?.trim() || "agent";
  const shortActor = actor.length > 22 ? `${actor.slice(0, 21)}…` : actor;
  const shortTitle = event.title && event.title.length > 34 ? `${event.title.slice(0, 33)}…` : event.title;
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

const NODE_VITALITY_LABEL: Record<VitalityState, { label: string; dot: string; struck?: boolean }> = {
  thriving: { label: "Thriving", dot: "bg-[var(--cta-bg)]" },
  steady: { label: "Steady", dot: "bg-muted-foreground/50" },
  fading: { label: "Fading", dot: "bg-[var(--signal)]" },
  contested: { label: "Contested", dot: "bg-[var(--signal)]" },
  superseded: { label: "Superseded", dot: "bg-[var(--signal)]", struck: true },
};

/** Team memories in the All view get this ring; the fill keeps the type colour. */
const teamInk = (dark: boolean) => (dark ? "#34d399" : "#0f8a63");

export function GraphView({
  snapshot,
  dark,
  layoutOwner,
  scope = "mine",
  onScopeChange,
  onNavigateUsage,
}: {
  snapshot: GraphSnapshot | null;
  dark: boolean;
  /** Whose layout this is. Null means do not restore and do not save. */
  layoutOwner: string | null;
  scope?: Scope;
  /** Set only when the caller is in a team; without it the scope control is hidden. */
  onScopeChange?: (scope: Scope) => void;
  /** Jump to Settings → Usage & billing (optionally to `#cleanup`). */
  onNavigateUsage?: (hash?: string) => void;
}) {
  const teamIds = useMemo(() => new Set(snapshot?.teamNodeIds ?? []), [snapshot]);
  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const graphRef = useRef<any>(null);
  const graph3DRef = useRef<Graph3DHandle>(null);
  const [mode, setMode] = useState<"2d" | "rings" | "3d">("rings");
  const [threeDError, setThreeDError] = useState(false);
  const on3DFailure = useCallback(() => { setMode("rings"); setThreeDError(true); }, []);
  const searchRef = useRef<HTMLInputElement>(null);
  const frameLabels = useRef<Array<{ text: string; x: number; y: number; priority: number; degree: number }>>([]);
  const didFitRef = useRef(false);
  const [size, setSize] = useState({ width: 800, height: 600 });
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [focusType, setFocusType] = useState<NodeType | null>(null);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [document, setDocument] = useState<SourceDocument | null>(null);
  const [docOpen, setDocOpen] = useState(false);
  const [sourceAsset, setSourceAsset] = useState<SourceAsset | null>(null);
  const [sourceAssetLoading, setSourceAssetLoading] = useState(false);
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
  const livePulsesRef = useRef<Map<string, number>>(new Map());
  const [livePulseVersion, setLivePulseVersion] = useState(0);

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
        let changed = false;
        for (const [id, stampedAt] of livePulsesRef.current) {
          if (now - stampedAt >= LIVE_PULSE_DURATION_MS) {
            livePulsesRef.current.delete(id);
            changed = true;
          }
        }
        if (changed) setLivePulseVersion((v) => v + 1);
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
            for (const id of event.nodeIds) {
              livePulsesRef.current.set(id, now);
            }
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
  }, [scope]);

  // In 2D mode, gently step canvas redraws only while live emerald ripples are active
  // (0 idle frames when quiet; static highlight under prefers-reduced-motion).
  useEffect(() => {
    if (mode !== "2d" || reducedMotion || livePulsesRef.current.size === 0) return;
    let raf = 0;
    const tick = () => {
      const now = performance.now();
      let anyActive = false;
      for (const stampedAt of livePulsesRef.current.values()) {
        if (now - stampedAt < LIVE_PULSE_DURATION_MS) {
          anyActive = true;
          break;
        }
      }
      if (!anyActive) return;
      // Nudge ForceGraph2D's canvas repaint without reheating the physics engine.
      const graph = graphRef.current;
      if (graph && typeof graph.zoom === "function") {
        const currentZoom = graph.zoom();
        if (typeof currentZoom === "number" && Number.isFinite(currentZoom)) {
          graph.zoom(currentZoom);
        }
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [livePulseVersion, mode, reducedMotion]);

  const closeChat = useCallback(() => {
    setChatOpen(false);
    setHighlights(null);
    setChatStages([]);
  }, []);

  /**
   * Read the remembered layout ONCE per owner, not on every render: the value
   * seeds the node objects, so a fresh Map each render would rebuild the graph
   * data and restart the simulation it is meant to shorten.
   */
  const savedLayout = useMemo(() => loadLayout(layoutOwner), [layoutOwner]);

  /**
   * The chat rail. The graph is the canvas and this is the companion beside it,
   * so it starts narrow and the reader can trade one for the other; the width
   * it settles on is what the canvas is sized against and what the camera
   * subtracts when it centres a pack.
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

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if (event.key === "Escape") {
        if (query) setQuery("");
        else if (selectedId) setSelectedId(null);
        else if (chatOpen) closeChat();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [query, selectedId, chatOpen, closeChat]);

  const data = useMemo(() => {
    if (!snapshot) return { nodes: [] as VizNode[], links: [] as VizLink[] };
    const degree = new Map<string, number>();
    for (const edge of snapshot.edges) {
      degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
      degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
    }
    return {
      nodes: snapshot.nodes.map((node): VizNode => {
        // Start each node where it settled last time. The simulation still
        // runs, so new nodes find a place and the shape stays live, but a
        // reload no longer rearranges a graph the reader had already learned.
        const saved = savedLayout?.get(node.id);
        return {
          id: node.id,
          title: node.title,
          type: node.type,
          slug: node.slug,
          accessCount: node.accessCount,
          degree: degree.get(node.id) ?? 0,
          ...(node.vitality ? { vitality: node.vitality } : {}),
          ...(saved ? { x: saved.x, y: saved.y } : {}),
        };
      }),
      links: snapshot.edges.map((edge) => ({
        source: edge.fromNodeId,
        target: edge.toNodeId,
        predicate: edge.predicate,
      })),
    };
  }, [snapshot, savedLayout]);

  // Links shape the layout: leaves sit tight around their hub, hubs repel each
  // other into separate clusters, and collision and gravity only prevent overlap
  // and keep orphans in frame.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || data.nodes.length === 0) return;
    const radiusOf = (node: VizNode) => 2.5 + Math.sqrt((node.degree ?? 0) + 1) * 1.3;
    const degreeOf = (end: string | VizNode) => (typeof end === "string" ? 1 : Math.max(1, end.degree));
    const linkMinDegree = (link: VizLink) => Math.min(degreeOf(link.source), degreeOf(link.target));

    graph
      .d3Force("charge")
      ?.strength((node: VizNode) => -(20 + Math.sqrt(node.degree ?? 0) * 12))
      .distanceMax(900)
      .theta(0.9);
    graph
      .d3Force("link")
      ?.distance((link: VizLink) => 16 + Math.sqrt(linkMinDegree(link)) * 4)
      .strength((link: VizLink) => 1 / Math.sqrt(linkMinDegree(link)));
    graph.d3Force(
      "collide",
      forceCollide().radius((node: VizNode) => radiusOf(node) + 1.5).strength(0.7).iterations(1),
    );
    // Unlinked notes sit on a ring outside the linked core. Pulled to the
    // centre, a thousand of them packed into a disc that hid every cluster.
    const pull = (node: VizNode) => (node.degree === 0 ? 0 : 0.015);
    graph.d3Force("x", forceX(0).strength(pull));
    graph.d3Force("y", forceY(0).strength(pull));
    const ring = 40 * Math.sqrt(data.nodes.filter((node) => node.degree > 0).length);
    graph.d3Force("ring", forceRadial(ring).strength((node: VizNode) => (node.degree === 0 ? 0.3 : 0)));

    // Re-shape from the new forces, and let onEngineStop refit to the result.
    didFitRef.current = false;
    graph.d3ReheatSimulation();
  }, [data, mode]);

  // Opening or closing the chat changes the canvas box, and whatever the camera
  // was framing before is now half off the edge. Re-fit the connected core so
  // the graph still reads; the pack's own fit takes over from there.
  const didMountChat = useRef(false);
  useEffect(() => {
    if (!didMountChat.current) {
      didMountChat.current = true;
      return;
    }
    if (mode === "3d") {
      const timer = window.setTimeout(() => graph3DRef.current?.fit(), 60);
      return () => window.clearTimeout(timer);
    }
    const graph = graphRef.current;
    if (!graph || data.nodes.length === 0) return;
    const timer = window.setTimeout(
      () => graph.zoomToFit(reducedMotion ? 0 : 400, 60, (node: VizNode) => node.degree > 0),
      60,
    );
    return () => window.clearTimeout(timer);
  // Deliberately keyed on chatOpen alone: a data change has its own fit path
  // (didFitRef + onEngineStop), and adding it here would fire this one before
  // the simulation has laid anything out.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatOpen]);

  const nodeById = useMemo(() => new Map(data.nodes.map((node) => [node.id, node])), [data]);
  /*
   * When each memory was last written, for the chat's freshness strip. The
   * snapshot is already in hand, so the strip costs no request; `updatedAt` is
   * the axis that answers "is what this answer rests on still current".
   */
  const lastWritten = useMemo(
    () => new Map((snapshot?.nodes ?? []).map((node) => [node.id, node.updatedAt])),
    [snapshot],
  );
  const selected = selectedId ? nodeById.get(selectedId) ?? null : null;

  useEffect(() => {
    setDetail(null);
    setDocument(null);
    setDocOpen(false);
    setSourceAsset(null);
    setSourceAssetLoading(false);
    if (!selectedId) return;
    let cancelled = false;
    fetchNode(selectedId)
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        // Newest evidence wins: after a rename/re-import the latest annotation
        // points at the current document, older ones at historical snapshots.
        const sourceId =
          [...result.node.annotations].reverse().find((annotation) => annotation.sourceId)?.sourceId ??
          result.node.evidence.flatMap((item) => ("sourceId" in item ? [item.sourceId] : [])).at(-1) ??
          null;
        if (sourceId) {
          fetchSource(sourceId)
            .then(async (doc) => {
              // A source can be one episode of a logical file, or a stale
              // whole-file snapshot; /v1/document returns the freshest
              // reconstruction either way (episodes first, snapshot fallback).
              const episodeOf = doc.metadata?.episodeOf;
              const logicalUri = typeof episodeOf === "string" ? episodeOf : doc.uri;
              if (logicalUri) {
                try {
                  const full = await fetchDocument(logicalUri);
                  if (!cancelled) {
                    setDocument({ ...doc, uri: full.uri, contentText: full.contentText });
                  }
                  return;
                } catch {
                  // fall through to the raw source
                }
              }
              if (!cancelled) setDocument(doc);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // Lazy binary asset fetch: only sign a 5-minute R2 URL once the reader opens
  // the source drawer for a multimodal source.
  useEffect(() => {
    setSourceAsset(null);
    setSourceAssetLoading(false);
    if (!docOpen || !document?.storageUri) return;
    let cancelled = false;
    setSourceAssetLoading(true);
    fetchSourceAsset(document.id)
      .then((asset) => {
        if (!cancelled) setSourceAsset(asset);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setSourceAssetLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [docOpen, document?.id, document?.storageUri]);

  const selectedEdges = useMemo(() => {
    if (!snapshot || !selectedId) return [];
    return snapshot.edges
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
  }, [snapshot, selectedId, nodeById]);

  const neighborIds = useMemo(
    () => new Set(selectedEdges.map((edge) => edge.other!.id)),
    [selectedEdges],
  );

  const typeCounts = useMemo(() => {
    const counts = new Map<NodeType, number>();
    for (const node of data.nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [data]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle.length < 2) return [];
    return data.nodes
      .filter((node) => node.title.toLowerCase().includes(needle) || node.slug.includes(needle))
      .sort((left, right) => right.degree - left.degree)
      .slice(0, 8);
  }, [query, data]);

  useEffect(() => setActiveMatch(0), [query]);

  const focusNode = useCallback(
    (node: VizNode) => {
      setSelectedId(node.id);
      setQuery("");
      searchRef.current?.blur();
      if (mode === "3d") { graph3DRef.current?.focus(node.id); return; }
      if (mode === "rings") return;
      const live = nodeById.get(node.id);
      if (graphRef.current && live && live.x !== undefined && live.y !== undefined) {
        graphRef.current.centerAt(live.x, live.y, 600);
        graphRef.current.zoom(3.2, 600);
      }
    },
    [nodeById, mode],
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
      const match = matches[activeMatch];
      if (match) focusNode(match);
    }
  };

  const ink = dark ? "#f5f5f2" : "#111111";
  const linkInk = dark ? "rgba(255,255,255,0.16)" : "rgba(17,17,17,0.13)";
  // While the chat drives the graph, edges between two lit nodes stay drawn and
  // the rest recede: the traversal's own path is the thing worth seeing.
  const litLinkInk = dark ? "rgba(255,255,255,0.34)" : "rgba(17,17,17,0.30)";
  const coldLinkInk = dark ? "rgba(255,255,255,0.05)" : "rgba(17,17,17,0.04)";
  const chatting = highlights !== null;
  // A container query in spirit: the chat docks to the side when there is room
  // for a graph beside it, and to the bottom when there is not.
  const narrow = size.width < 720;
  /** What the rail is currently taking from the canvas, or nothing when closed. */
  const railPx = chatOpen && !narrow ? rail.size : 0;
  /**
   * How much of the canvas the HUD covers from the bottom edge. The camera
   * frames the pack in the band above it, so the readout never lands on the
   * cluster it is describing. Roughly `styles.hud` at eight stages.
   */
  const HUD_HEIGHT_PX = 300;
  /** Matches the readout card's own width; see the HUD styles in GraphChat. */
  const HUD_WIDTH_PX = 368;
  const hudOpen = chatOpen && !narrow && chatStages.length > 0;
  /**
   * Ceiling for the post-pack camera. Close enough to read the labels, far
   * enough that the dark graph around the lit nodes is still on screen.
   */
  const MAX_PACK_ZOOM = 1.6;
  // How long a newly-lit node keeps its arrival ring. Long enough to notice on
  // a fast local recall, short enough that a 30-node pack is not a light show.
  const PULSE_MS = 900;
  const detailNode = detail?.node;
  const summary = detailNode?.summary ?? snapshot?.nodes.find((n) => n.id === selectedId)?.summary ?? null;
  const evidenceTexts = (detailNode?.evidence ?? [])
    .flatMap((item) => ("text" in item ? [item.text] : []))
    .filter((text) => text.trim().length > 3 && !/^-+$/.test(text.trim()));

  return (
    <div ref={containerRef} className="graph-stage relative h-full w-full overflow-hidden bg-background text-foreground">
      {snapshot && mode === "3d" ? (
        <Graph3DBoundary onFailure={on3DFailure}>
          <Suspense fallback={<p role="status" className="flex h-full items-center justify-center text-sm text-muted-foreground">Loading 3D graph...</p>}>
            <Graph3D ref={graph3DRef} snapshot={snapshot} dark={dark}
              width={Math.max(240, size.width - railPx)}
              height={chatOpen && narrow ? Math.round(size.height * 0.38) : size.height}
              selectedId={selectedId} neighborIds={neighborIds} focusType={focusType}
              highlights={highlights} reducedMotion={reducedMotion}
              livePulses={livePulsesRef.current} livePulseVersion={livePulseVersion}
              onFailure={on3DFailure}
              onSelect={(id) => { const node = id ? nodeById.get(id) : null; if (node) focusNode(node); else setSelectedId(null); }} />
          </Suspense>
        </Graph3DBoundary>
      ) : snapshot && mode === "rings" ? (
        <Rings
          snapshot={snapshot}
          centreId={selectedId}
          width={Math.max(240, size.width - railPx)}
          height={chatOpen && narrow ? Math.round(size.height * 0.38) : size.height}
          dark={dark}
          highlights={highlights}
          externalHoverId={hoverId}
          onHover={setHoverId}
          onSelect={(id) => setSelectedId(id)}
        />
      ) : snapshot ? (
        <ForceGraph2D
          ref={graphRef}
          // The chat takes real estate rather than floating over it. Handing
          // the canvas the reduced box is what makes zoomToFit land the lit
          // nodes where they can be seen instead of centring them under the
          // panel — and it keeps hit-testing honest at the same time.
          width={Math.max(240, size.width - railPx)}
          height={chatOpen && narrow ? Math.round(size.height * 0.38) : size.height}
          graphData={data}
          backgroundColor="rgba(0,0,0,0)"
          nodeLabel={() => ""}
          linkLabel={(link: VizLink) => link.predicate}
          linkColor={(link: VizLink) => {
            if (!highlights) return linkInk;
            const from = typeof link.source === "string" ? link.source : link.source.id;
            const to = typeof link.target === "string" ? link.target : link.target.id;
            return highlights.has(from) && highlights.has(to) ? litLinkInk : coldLinkInk;
          }}
          linkWidth={1}
          linkDirectionalArrowLength={1.8}
          linkDirectionalArrowRelPos={1}
          d3VelocityDecay={0.4}
          // Stop when settled, as d3 does (force-graph's own alphaMin is 0, which
          // never stops); the time cap is only a backstop for a slow machine.
          d3AlphaMin={0.001}
          cooldownTime={60_000}
          onEngineStop={() => {
            // Settled: this is the arrangement worth remembering.
            saveLayout(layoutOwner, data.nodes);
            if (!didFitRef.current && graphRef.current) {
              didFitRef.current = true;
              // Fit the connected core; disconnected orphans drift far out and
              // would otherwise shrink the whole graph to a dot.
              graphRef.current.zoomToFit(500, 60, (node: VizNode) => node.degree > 0);
            }
          }}
          onNodeClick={(node) => focusNode(node as VizNode)}
          onNodeHover={(node) => setHoverId(node ? (node as VizNode).id : null)}
          onBackgroundClick={() => setSelectedId(null)}
          onRenderFramePre={() => { frameLabels.current = []; }}
          onRenderFramePost={(ctx, globalScale) => {
            // Reserve space for the labels that matter most before painting the
            // rest. This changes text only: node positions and hit targets stay put.
            const occupied: Array<{ left: number; right: number; top: number; bottom: number }> = [];
            ctx.save();
            ctx.font = `${12 / globalScale}px "Geist Variable", system-ui, sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "top";
            ctx.fillStyle = ink;
            ctx.globalAlpha = 1;
            const padding = 4 / globalScale;
            // The canvas transform includes pan, zoom and device pixel ratio.
            const transform = ctx.getTransform();
            const viewport = {
              left: -transform.e / transform.a,
              right: (ctx.canvas.width - transform.e) / transform.a,
              top: -transform.f / transform.d,
              bottom: (ctx.canvas.height - transform.f) / transform.d,
            };
            let ordinaryCandidates = 0;
            for (const label of frameLabels.current.sort((a, b) => b.priority - a.priority || b.degree - a.degree)) {
              if (label.priority < 3 && ordinaryCandidates >= 120) break;
              const halfWidth = ctx.measureText(label.text).width / 2;
              const box = { left: label.x - halfWidth - padding, right: label.x + halfWidth + padding, top: label.y - padding, bottom: label.y + 12 / globalScale + padding };
              if (label.priority < 3) {
                if (box.right < viewport.left || box.left > viewport.right || box.bottom < viewport.top || box.top > viewport.bottom) continue;
                // Bound collision work even when zoom reveals a dense graph.
                // Sorting above gives cited and packed memories first choice.
                ordinaryCandidates += 1;
              }
              const overlaps = occupied.some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top);
              // A hovered or selected memory always gets its full label.
              if (label.priority < 3 && overlaps) continue;
              occupied.push(box);
              ctx.fillText(label.text, label.x, label.y);
            }
            ctx.restore();
          }}
          nodeCanvasObject={(rawNode, ctx, globalScale) => {
            const node = rawNode as VizNode;
            const radius = 2.5 + Math.sqrt(node.degree + 1) * 1.3;
            const isSelected = node.id === selectedId;
            const isNeighbor = neighborIds.has(node.id);
            // A chat turn dims everything retrieval has not touched. It layers
            // on top of the existing type-focus and selection dimming rather
            // than replacing either.
            const lit = highlights?.get(node.id);
            const isHovered = node.id === hoverId;
            const dimmed =
              !isHovered && (
                (focusType !== null && node.type !== focusType) ||
                (selectedId !== null && !isSelected && !isNeighbor) ||
                (chatting && !lit)
              );
            ctx.globalAlpha = dimmed ? (chatting && !lit ? 0.07 : 0.12) : 1;
            ctx.beginPath();
            ctx.arc(node.x ?? 0, node.y ?? 0, radius, 0, 2 * Math.PI);
            ctx.fillStyle = typeColor(node.type, dark);
            ctx.fill();
            // Ownership is a ring, never a fill. While a chat lights a node the ring belongs to retrieval.
            if (scope === "all" && !lit && teamIds.has(node.id)) {
              // A gap before the ring keeps it readable on the green type fills too.
              // Capped by the node's own size, so zoomed out the rings hug their dots instead of burying the structure.
              ctx.lineWidth = Math.min(1.5 / globalScale, radius * 0.35);
              ctx.strokeStyle = teamInk(dark);
              ctx.beginPath();
              ctx.arc(node.x ?? 0, node.y ?? 0, radius + Math.min(2.6 / globalScale, radius * 0.6), 0, 2 * Math.PI);
              ctx.stroke();
            }
            if (lit && !dimmed) {
              // The ring carries the retrieval state; the fill keeps carrying
              // the node's type, so the graph never stops being itself.
              const stateInk = highlightInk(lit.state, dark);
              if (lit.state === "cited") {
                // A ring alone cannot mark a cited node: the accent collides
                // with the amber the "pattern" type already owns. The halo is
                // a shape difference, legible over any fill.
                ctx.globalAlpha = 0.22;
                ctx.beginPath();
                ctx.arc(node.x ?? 0, node.y ?? 0, radius + 6 / globalScale, 0, 2 * Math.PI);
                ctx.fillStyle = stateInk;
                ctx.fill();
                ctx.globalAlpha = 1;
              }
              ctx.lineWidth = (lit.state === "cited" ? 2.4 : lit.state === "packed" ? 1.8 : 1.2) / globalScale;
              ctx.strokeStyle = stateInk;
              ctx.beginPath();
              ctx.arc(node.x ?? 0, node.y ?? 0, radius + 2 / globalScale, 0, 2 * Math.PI);
              ctx.stroke();
              // The arrival pulse marks WHEN this node was touched. Reduced
              // motion drops the animation; the state colour still changes.
              const age = performance.now() - lit.at;
              if (!reducedMotion && age < PULSE_MS) {
                const progress = age / PULSE_MS;
                ctx.globalAlpha = (1 - progress) * 0.55;
                ctx.lineWidth = 1.4 / globalScale;
                ctx.beginPath();
                ctx.arc(node.x ?? 0, node.y ?? 0, radius + (2 + progress * 9) / globalScale, 0, 2 * Math.PI);
                ctx.stroke();
                ctx.globalAlpha = 1;
              }
            }
            // Live breathing emerald pulse on recently touched nodes.
            const livePulseAt = livePulsesRef.current.get(node.id);
            if (livePulseAt !== undefined) {
              const pulseAge = performance.now() - livePulseAt;
              if (pulseAge >= 0 && pulseAge < LIVE_PULSE_DURATION_MS) {
                const progress = pulseAge / LIVE_PULSE_DURATION_MS;
                ctx.globalAlpha = reducedMotion ? 0.85 : (1 - progress) * 0.9;
                ctx.lineWidth = 1.8 / globalScale;
                ctx.strokeStyle = "#10b981";
                ctx.beginPath();
                ctx.arc(node.x ?? 0, node.y ?? 0, radius + 2.4 / globalScale, 0, 2 * Math.PI);
                ctx.stroke();
                if (!reducedMotion) {
                  ctx.globalAlpha = (1 - progress) * 0.5;
                  ctx.lineWidth = 1.4 / globalScale;
                  ctx.beginPath();
                  ctx.arc(node.x ?? 0, node.y ?? 0, radius + (2.5 + progress * 12) / globalScale, 0, 2 * Math.PI);
                  ctx.stroke();
                }
                ctx.globalAlpha = 1;
              }
            }
            if (isSelected) {
              ctx.lineWidth = 1.5 / globalScale;
              ctx.strokeStyle = ink;
              ctx.beginPath();
              ctx.arc(node.x ?? 0, node.y ?? 0, radius, 0, 2 * Math.PI);
              ctx.stroke();
            }
            const showLabel =
              isSelected || node.id === hoverId ||
              (!dimmed && (
                // Answer memories are eligible without hovering; the frame
                // pass gives cited and packed labels priority when space is tight.
                (lit?.state === "cited" || lit?.state === "packed") ||
                (isNeighbor && globalScale > 1.2) ||
                globalScale > 2.4 ||
                (node.degree >= 12 && globalScale > 1.1)));
            if (showLabel) {
              const label = !isSelected && node.id !== hoverId && node.title.length > 38
                ? `${node.title.slice(0, 37)}…`
                : node.title;
              frameLabels.current.push({
                text: label,
                x: node.x ?? 0,
                y: (node.y ?? 0) + radius + 5 / globalScale,
                priority: isSelected || node.id === hoverId ? 3 : lit?.state === "cited" ? 2 : lit?.state === "packed" ? 1 : 0,
                degree: node.degree,
              });
            }
            ctx.globalAlpha = 1;
          }}
          nodePointerAreaPaint={(rawNode, color, ctx) => {
            const node = rawNode as VizNode;
            const radius = 2.5 + Math.sqrt(node.degree + 1) * 1.3;
            ctx.beginPath();
            ctx.arc(node.x ?? 0, node.y ?? 0, radius + 3, 0, 2 * Math.PI);
            ctx.fillStyle = color;
            ctx.fill();
          }}
        />
      ) : (
        <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
          Loading graph…
        </div>
      )}

      {snapshot && snapshot.nodes.length === 0 ? (
        <div role="status" className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <h2 className="text-[17px] font-medium">{scope === "team" ? "No team memories yet" : "No memories yet"}</h2>
          <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
            {scope === "mine"
              ? "Tell your agent to remember something."
              : "Tell your agent to save a memory to the team, or ask it which of your memories to share."}
          </p>
        </div>
      ) : null}

      <div className={`pointer-events-none absolute left-4 z-20 flex flex-col items-start gap-2.5 ${chatOpen && narrow ? "top-4" : "bottom-4"}`}>
        {threeDError ? (
          <p role="status" className="pointer-events-auto max-w-xs rounded-lg border border-border bg-card p-3 text-sm shadow-sm">
            3D could not load on this device. You can keep exploring in Rings or 2D.
          </p>
        ) : null}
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
                <span className="size-2 shrink-0 rounded-full" style={{ background: typeColor(type, dark) }} aria-hidden />
                <span className="text-foreground">{type}</span>
                <span className="ml-auto pl-4 tabular-nums text-muted-foreground">{count}</span>
              </button>
            ))}
          </div>
        </details>
        <div className="pointer-events-auto flex flex-wrap items-center gap-3">
          <section aria-label="Graph view controls" className="rounded-full border border-border/70 bg-card/90 p-1 shadow-sm backdrop-blur">
            <ModeSwitch
              value={mode}
              onChange={(value) => { setMode(value); setThreeDError(false); setHoverId(null); }}
            />
          </section>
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
          {/* ponytail: the 3D scene has no team ring yet; the legend says what 2D shows. */}
          {scope === "all" && mode === "2d" ? (
            <p className="flex h-9 items-center gap-3.5 rounded-xl border border-border/70 bg-card px-3 text-xs shadow-sm">
              <span className="flex items-center gap-1.5">
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden><circle cx="7" cy="7" r="3.5" className="fill-muted-foreground" /></svg>
                Mine
              </span>
              <span className="flex items-center gap-1.5">
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
                  <circle cx="7" cy="7" r="5.6" fill="none" stroke={teamInk(dark)} strokeWidth="1.6" />
                  <circle cx="7" cy="7" r="3.5" className="fill-muted-foreground" />
                </svg>
                Team
              </span>
            </p>
          ) : null}
        </div>
      </div>
      {mode === "3d" && !chatOpen ? <p className="pointer-events-none absolute bottom-4 right-4 text-xs text-muted-foreground">Drag to orbit · Scroll to zoom</p> : null}

      {/* At 375px the chat takes the bottom two thirds; the floating search
          card would then cover most of what is left of the graph. */}
      <div className={`absolute left-4 top-4 z-10 w-80 max-w-full pr-4 sm:pr-0 ${chatOpen && narrow ? "hidden" : ""}`}>
        <div className="rounded-xl border border-border/70 bg-card shadow-sm focus-within:ring-2 focus-within:ring-ring">
          <div className="flex items-center gap-3 px-4">
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKey}
              placeholder={SCOPE_SEARCH[scope]}
              aria-label={SCOPE_SEARCH[scope]}
              className="h-11 min-w-0 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <kbd className="shrink-0 rounded-md border border-border/60 px-1.5 text-xs text-muted-foreground">
              ⌘K
            </kbd>
          </div>
          {onScopeChange ? (
            <div className="border-t border-border/70 p-2">
              <Theme theme={gothicTheme} mode={dark ? "dark" : "light"}>
                <ToggleButtonGroup label="Whose memories" type="single" size="sm" value={scope}
                  onChange={(value) => { if (value === "mine" || value === "team" || value === "all") onScopeChange(value); }}>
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
                  onClick={() => focusNode(node)}
                  onMouseEnter={() => setActiveMatch(index)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    index === activeMatch ? "bg-muted" : ""
                  }`}
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ background: typeColor(node.type, dark) }}
                    aria-hidden
                  />
                  <span className="truncate text-sm">{node.title}</span>
                  <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">
                    {node.type}
                  </span>
                </button>
              ))}
              <p className="mt-1 border-t border-border/70 px-2 pb-1 pt-2 text-xs text-muted-foreground">
                {matches.length} of {data.nodes.length} · Enter to open
              </p>
            </div>
          ) : query.trim().length >= 2 ? (
            <p className="border-t px-3 py-2 text-sm text-muted-foreground">No matches.</p>
          ) : null}
        </div>
        {chatOpen ? null : (
          <button
            type="button"
            onClick={() => setChatOpen(true)}
            className="mt-2 flex w-full items-center gap-2 rounded-xl border border-border/70 bg-card px-4 py-3 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>Ask the graph</span>
            <span className="ml-auto text-xs text-muted-foreground">
              →
            </span>
          </button>
        )}
      </div>

      {hudOpen ? (
        // The metrics, over the canvas rather than in the rail: they describe
        // what is happening on the graph, so they belong on the graph. Pinned
        // bottom-right — top-left is the search, top-right the node card,
        // bottom-left the type legend — and the camera above keeps the lit
        // cluster out from under it.
        <div
          className="pointer-events-auto absolute bottom-4 z-30"
          style={{ right: railPx + 16 }}
        >
          <RetrievalHud
            stages={chatStages}
            // The receipt is closed when the `done` row lands, so that is when
            // the HUD stops saying it is still working.
            running={!chatStages.some((stage) => stage.key === "done")}
            dark={dark}
          />
        </div>
      ) : null}

      {chatOpen ? (
        <aside
          aria-label="Ask the graph"
          // The panel's frame is the canvas's business, not the panel's: it is
          // the canvas that is giving up the room. A narrow rail beside the
          // canvas where there is width for both, and a sheet stacked under a
          // shortened canvas where there is not. Everything inside the aside is
          // Astryx; the aside itself is not.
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
            onStages={setChatStages}
            onHighlights={setHighlights}
            onHoverNode={setHoverId}
            onNavigateUsage={onNavigateUsage}
            onFocusNode={(nodeId) => {
              const node = nodeById.get(nodeId);
              if (node) focusNode(node);
            }}
            onPacked={(nodeIds) => {
              // Bring the crawl into frame once the pack is settled. Without it
              // the lit nodes sit wherever the layout put them — often off-screen
              // once the panel takes a third of a wide viewport, and nearly
              // always so at 375px. One move per turn; pan and zoom stay the
              // viewer's from here on.
              //
              // Not zoomToFit: fitting six nodes fills the canvas with six nodes
              // and the dimmed graph they were pulled out of disappears, which is
              // the context that makes the demonstration mean anything. Centre on
              // them, and clamp how close the camera is allowed to get.
              if (mode === "3d") { graph3DRef.current?.fit(nodeIds); return; }
              if (mode === "rings") return;
              const graph = graphRef.current;
              if (!graph || nodeIds.length === 0) return;
              const packed = new Set(nodeIds);
              const placed = data.nodes.filter(
                (node) => packed.has(node.id) && node.x !== undefined && node.y !== undefined,
              );
              if (placed.length === 0) return;
              const xs = placed.map((node) => node.x as number);
              const ys = placed.map((node) => node.y as number);
              const minX = Math.min(...xs);
              const maxX = Math.max(...xs);
              const minY = Math.min(...ys);
              const maxY = Math.max(...ys);
              const canvasWidth = Math.max(240, size.width - railPx);
              const canvasHeight = chatOpen && narrow ? Math.round(size.height * 0.38) : size.height;
              // The HUD is a card in the bottom-right corner, not a full-width
              // band, so correcting for its whole height pushed the cluster
              // roughly two and a half times too far up. Weight the lift by how
              // much of the width it actually covers.
              const hudInset = hudOpen ? HUD_HEIGHT_PX : 0;
              const hudShare = hudOpen ? Math.min(1, HUD_WIDTH_PX / canvasWidth) : 0;
              const usableHeight = Math.max(160, canvasHeight - hudInset * hudShare);
              const pad = 80;
              const zoom = Math.min(
                MAX_PACK_ZOOM,
                Math.max(0.2, (canvasWidth - pad * 2) / Math.max(40, maxX - minX)),
                Math.max(0.2, (usableHeight - pad * 2) / Math.max(40, maxY - minY)),
              );
              // Frame the middle of the cluster, not the middle of its bounding
              // box: one packed atom off in a corner drags a box centre halfway
              // to itself and leaves the mass everyone is looking at off to a
              // side. The median moves with the nodes, not with the extremes.
              const ms = reducedMotion ? 0 : 600;
              graph.centerAt(median(xs), median(ys) + (hudInset * hudShare) / 2 / zoom, ms);
              graph.zoom(zoom, ms);
            }}
            onClose={closeChat}
          />
        </aside>
      ) : null}

      {selected && !docOpen ? (
        <div
          className="absolute bottom-4 z-30 flex max-h-[calc(100%-6rem)] w-80 max-w-[calc(100%-2rem)] flex-col rounded-2xl border border-border/70 bg-card p-5 shadow-sm sm:bottom-auto sm:top-4 sm:max-h-[calc(100%-2rem)]"
          // The chat docks to the right edge on a wide viewport, so the node
          // card steps aside rather than hiding under it.
          style={{ right: railPx > 0 ? railPx + 16 : 16 }}
        >
          <div className="flex items-start justify-between gap-3">
            <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <span
                className="size-2 rounded-full"
                style={{ background: typeColor(selected.type, dark) }}
                aria-hidden
              />
              {selected.type}
              {selected.vitality ? (
                <span
                  className={`ml-1 inline-flex items-center gap-1.5 rounded-full border border-border/70 px-2 py-0.5 text-[11px] font-normal ${
                    NODE_VITALITY_LABEL[selected.vitality].struck ? "line-through text-muted-foreground" : "text-muted-foreground"
                  }`}
                >
                  <span
                    className={`size-1.5 rounded-full ${NODE_VITALITY_LABEL[selected.vitality].dot}`}
                    aria-hidden
                  />
                  {NODE_VITALITY_LABEL[selected.vitality].label}
                </span>
              ) : null}
              {teamIds.has(selected.id) ? (
                <span className="ml-1 rounded-full bg-emerald-600/10 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300">
                  Team
                </span>
              ) : null}
            </p>
            <button
              type="button"
              onClick={() => setSelectedId(null)}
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
          {!detail ? (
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
          {document ? (
            <button
              type="button"
              onClick={() => setDocOpen(true)}
              className="mt-4 w-full rounded-lg border border-border/70 px-3 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-muted"
            >
              Open document
              <span className="float-right text-xs text-muted-foreground">
                {Math.max(1, Math.round(document.contentText.length / 1000))}k chars
              </span>
            </button>
          ) : null}
          <div className="mt-4 min-h-0 flex-1 overflow-y-auto border-t border-border/70 pt-3">
            {selectedEdges.map((edge) => (
              <button
                key={edge.id}
                type="button"
                onClick={() => edge.other && focusNode(edge.other as VizNode)}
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

      {selected && docOpen && document ? (
        <aside className="absolute inset-y-0 right-0 z-30 flex w-[28rem] max-w-full flex-col border-l border-border/70 bg-card">
          <header className="border-b border-border/70 px-6 py-5">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setDocOpen(false)}
                className="text-xs uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground"
              >
                ← Back
              </button>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                aria-label="Close panel"
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-lg leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                ×
              </button>
            </div>
            <h2 className="mt-3 text-xl font-semibold leading-snug tracking-tight">{selected.title}</h2>
            {document.uri ? (
              <p className="mt-1.5 text-xs text-muted-foreground">{document.uri}</p>
            ) : null}
            <NodeIdChip id={selected.id} />
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {document.storageUri ? (
              <div className="mb-5">
                {document.mimeType?.startsWith("image/") ? (
                  <div className="overflow-hidden rounded-lg border border-border/70 bg-background/70">
                    {sourceAssetLoading ? (
                      <div className="p-3">
                        <Skeleton className="h-44 w-full rounded" />
                      </div>
                    ) : sourceAsset ? (
                      <img
                        src={sourceAsset.url}
                        alt={document.title}
                        loading="lazy"
                        className="max-h-72 w-full bg-background object-contain p-2"
                      />
                    ) : null}
                    <div className="flex items-center justify-between gap-3 border-t border-border/70 px-3.5 py-2 font-mono text-[11px] text-muted-foreground">
                      <span className="truncate">
                        {document.mimeType}
                        {typeof document.byteSize === "number" ? ` · ${formatAssetBytes(document.byteSize)}` : ""}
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
                          {mediaKindBadge(document.kind, document.mimeType)}
                        </span>
                        <span className="truncate text-[13px] font-medium text-foreground">{document.title}</span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                        {document.mimeType ?? "application/octet-stream"}
                        {typeof document.byteSize === "number" ? ` · ${formatAssetBytes(document.byteSize)}` : ""}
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
            <div
              className="doc-prose"
              dangerouslySetInnerHTML={{ __html: renderDocument(document.contentText) }}
            />
          </div>
        </aside>
      ) : null}
    </div>
  );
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

const MODES = [
  { value: "rings", label: "Rings", hint: "One note and what it touches, in hops" },
  { value: "2d", label: "Graph", hint: "Everything, laid out by its links" },
  { value: "3d", label: "3D", hint: "The whole graph in space" },
] as const;

/** Bencho-style segmented control: one pill that slides to the chosen view. */
function ModeSwitch({ value, onChange }: { value: "2d" | "rings" | "3d"; onChange: (value: "2d" | "rings" | "3d") => void }) {
  return (
    <div role="radiogroup" aria-label="Graph view" className="relative flex items-center">
      {MODES.map((mode) => {
        const on = mode.value === value;
        return (
          <button
            key={mode.value}
            type="button"
            role="radio"
            aria-checked={on}
            title={mode.hint}
            onClick={() => { if (!on) { playTick(0.4); onChange(mode.value); } }}
            className={`relative h-7 rounded-full px-3.5 text-[13px] transition-colors ${on ? "text-[var(--cta-fg)]" : "text-muted-foreground hover:text-foreground"}`}
          >
            {on ? (
              <motion.span
                layoutId="graph-mode-pill"
                className="absolute inset-0 rounded-full bg-[var(--cta-bg)]"
                transition={{ type: "spring", stiffness: 520, damping: 38 }}
              />
            ) : null}
            <span className="relative">{mode.label}</span>
          </button>
        );
      })}
    </div>
  );
}
