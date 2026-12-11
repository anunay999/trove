import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import Rings from "@/components/Rings";
import { Theme } from "@astryxdesign/core/theme";
import { gothicTheme } from "@/themes/gothic";
import { useResizable } from "@astryxdesign/core/Resizable";
import { Skeleton } from "@/components/ui/skeleton";
import { GraphChat, RetrievalHud, type ChatTurn, type Stage } from "@/components/GraphChat";
import { usePrefersReducedMotion, type ChatHighlights } from "@/lib/graphChatState";
import { plainText, renderDocument } from "@/lib/markdown";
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

type VizNode = {
  id: string;
  title: string;
  type: NodeType;
  slug: string;
  accessCount: number;
  degree: number;
  vitality?: VitalityState;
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

const noopPacked = () => {};

export function GraphView({
  snapshot,
  dark,
  scope = "mine",
  onScopeChange,
  onNavigateUsage,
  initialNodeId = null,
}: {
  snapshot: GraphSnapshot | null;
  dark: boolean;
  /** Retained for caller compatibility; Rings lays out concentrically from the active centre. */
  layoutOwner?: string | null;
  scope?: Scope;
  /** Set only when the caller is in a team; without it the scope control is hidden. */
  onScopeChange?: (scope: Scope) => void;
  /** Jump to Settings → Usage & billing (optionally to `#cleanup`). */
  onNavigateUsage?: (hash?: string) => void;
  /** Optional node id or slug to select & center (also reads `?node=` from the URL). */
  initialNodeId?: string | null;
}) {
  const teamIds = useMemo(() => new Set(snapshot?.teamNodeIds ?? []), [snapshot]);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [size, setSize] = useState({ width: 800, height: 600 });
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const [urlNodeParam, setUrlNodeParam] = useState<string | null>(() =>
    typeof window !== "undefined" ? readNodeParam(window.location.search) : null,
  );
  const [userSelection, setUserSelection] = useState<{ key: string; id: string | null } | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [focusType, setFocusType] = useState<NodeType | null>(null);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [documentState, setDocumentState] = useState<{ nodeId: string; doc: SourceDocument } | null>(null);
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

  const closeChat = useCallback(() => {
    setChatOpen(false);
    setHighlights(null);
    setChatStages([]);
  }, []);

  /**
   * The chat rail. The graph is the canvas and this is the companion beside it,
   * so it starts narrow and the reader can trade one for the other; the width
   * it settles on is what the canvas is sized against.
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

  const nodes = useMemo<VizNode[]>(() => {
    if (!snapshot) return [];
    const degree = new Map<string, number>();
    for (const edge of snapshot.edges) {
      degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
      degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
    }
    return snapshot.nodes.map((node): VizNode => ({
      id: node.id,
      title: node.title,
      type: node.type,
      slug: node.slug,
      accessCount: node.accessCount,
      degree: degree.get(node.id) ?? 0,
      ...(node.vitality ? { vitality: node.vitality } : {}),
    }));
  }, [snapshot]);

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
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [initialTarget]);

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
  const activeDetail = detail && detail.node.id === selectedId ? detail : null;
  const document = documentState && documentState.nodeId === selectedId ? documentState.doc : null;
  const docOpen = selectedId !== null && docOpenForId === selectedId;
  const sourceAsset = document && sourceAssetState?.docId === document.id ? sourceAssetState.asset : null;
  const sourceAssetLoading = Boolean(
    docOpen && document?.storageUri && sourceAssetState?.docId !== document.id,
  );

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    const requestedId = selectedId;
    fetchNode(requestedId)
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
                    setDocumentState({
                      nodeId: requestedId,
                      doc: { ...doc, uri: full.uri, contentText: full.contentText },
                    });
                  }
                  return;
                } catch {
                  // fall through to the raw source
                }
              }
              if (!cancelled) setDocumentState({ nodeId: requestedId, doc });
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
    if (!docOpen || !document?.storageUri) return;
    let cancelled = false;
    const requestedDocId = document.id;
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

  const typeCounts = useMemo(() => {
    const counts = new Map<NodeType, number>();
    for (const node of nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [nodes]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle.length < 2) return [];
    return nodes
      .filter((node) => node.title.toLowerCase().includes(needle) || node.slug.includes(needle))
      .sort((left, right) => right.degree - left.degree)
      .slice(0, 8);
  }, [query, nodes]);

  const focusNode = useCallback(
    (node: VizNode) => {
      selectNode(node.id);
      setQuery("");
      setActiveMatch(0);
      searchRef.current?.blur();
    },
    [selectNode],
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

  // A container query in spirit: the chat docks to the side when there is room
  // for a graph beside it, and to the bottom when there is not.
  const narrow = size.width < 720;
  /** What the rail is currently taking from the canvas, or nothing when closed. */
  const railPx = chatOpen && !narrow ? rail.size : 0;
  const hudOpen = chatOpen && !narrow && chatStages.length > 0;
  const detailNode = activeDetail?.node;
  const summary = detailNode?.summary ?? snapshot?.nodes.find((n) => n.id === selectedId)?.summary ?? null;
  const evidenceTexts = (detailNode?.evidence ?? [])
    .flatMap((item) => ("text" in item ? [item.text] : []))
    .filter((text) => text.trim().length > 3 && !/^-+$/.test(text.trim()));

  return (
    <div ref={containerRef} className="graph-stage relative h-full w-full overflow-hidden bg-background text-foreground">
      {snapshot ? (
        <Rings
          snapshot={snapshot}
          centreId={selectedId}
          width={Math.max(240, size.width - railPx)}
          height={chatOpen && narrow ? Math.round(size.height * 0.38) : size.height}
          dark={dark}
          highlights={highlights}
          externalHoverId={hoverId}
          focusType={focusType}
          livePulses={livePulses}
          livePulseVersion={livePulseVersion}
          onHover={setHoverId}
          onSelect={(id) => selectNode(id)}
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
        <div
          role="status"
          aria-live="polite"
          title={liveConnected ? "Connected to live memory stream" : "Live memory stream paused"}
          className="pointer-events-auto flex h-9 max-w-[260px] items-center gap-2 rounded-full border border-border/70 bg-card/90 px-3 text-xs text-muted-foreground shadow-sm backdrop-blur"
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

      {/* At 375px the chat takes the bottom two thirds; the floating search
          card would then cover most of what is left of the graph. */}
      <div className={`absolute left-4 top-4 z-10 w-80 max-w-full pr-4 sm:pr-0 ${chatOpen && narrow ? "hidden" : ""}`}>
        <div className="rounded-xl border border-border/70 bg-card shadow-sm focus-within:ring-2 focus-within:ring-ring">
          <div className="flex items-center gap-3 px-4">
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveMatch(0);
              }}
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
                  <span className="truncate text-sm">{node.title}</span>
                  <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded border border-border/60 bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    <span
                      className="size-1.5 shrink-0 rounded-[2px]"
                      style={{ background: typeColor(node.type, dark) }}
                      aria-hidden
                    />
                    {node.type}
                  </span>
                </button>
              ))}
              <p className="mt-1 border-t border-border/70 px-2 pb-1 pt-2 text-xs text-muted-foreground">
                {matches.length} of {nodes.length} · Enter to open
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
            onPacked={noopPacked}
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
          {document ? (
            <button
              type="button"
              onClick={() => setDocOpenForId(selected.id)}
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

      {selected && docOpen && document ? (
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
