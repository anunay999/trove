import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import type { GraphSnapshot, NodeType, VitalityState } from "@/lib/api";
import { typeColor } from "@/lib/viz";
import { highlightInk, usePrefersReducedMotion, type ChatHighlightState, type ChatHighlights } from "@/lib/graphChatState";
import { playTick } from "@/components/bencho/sounds";
import "./rings.css";

/**
 * Rings: one note at the centre, what it links to on the first ring, and what
 * those link to on the second. Adapted from Bencho's network graph (blast
 * radius): pointing at a node lights its path home, Near/All springs the outer
 * ring in and out of its parents, and clicking recentres.
 *
 * It is also a dial, after Bencho's route-covered: drag anywhere to turn the
 * rings (fling it and it coasts), press a note to bring it round to the top
 * and light its path home, press it again to centre on it. Play tours the
 * first ring one note at a time; the bar under it has one leg per note.
 */

/** Where a pressed note comes to rest: straight up. */
const FRONT = -Math.PI / 2;
const LEG_MS = 1900;
const TAU = Math.PI * 2;
const LIVE_PULSE_DURATION_MS = 2200;

const OUT = [0.22, 1, 0.36, 1] as const;
const SETTLE = { type: "spring", stiffness: 380, damping: 34 } as const;

type Hops = 1 | 2;
type NodeHealth = "active" | "review";

type Placed = {
  id: string;
  title: string;
  type: NodeType;
  vitality?: VitalityState;
  health: NodeHealth;
  depth: 0 | 1 | 2;
  parent: string | null;
  predicate: string | null;
  /** True when the edge points from the parent to this node. */
  outbound: boolean;
  x: number;
  y: number;
  angle: number;
  /** Distance from the centre; with angle, enough to turn the dial. */
  rad: number;
  /** Deterministic order index within its ring, for staggered spring transitions. */
  order: number;
};

type IslandCompanion = {
  id: string;
  type: NodeType;
  angle: number;
};

type PlacedIsland = {
  id: string;
  title: string;
  type: NodeType;
  vitality?: VitalityState;
  health: NodeHealth;
  /** Total notes in this disconnected component (1 = true 0-degree orphan, >=2 = cluster island). */
  clusterSize: number;
  memberIds: string[];
  memberTypes: Set<NodeType>;
  companions: IslandCompanion[];
  x: number;
  y: number;
  angle: number;
  order: number;
};

const RING1_MAX = 24;
const RING2_MAX = 56;
const ISLANDS_MAX = 22;

/** Deterministic [0, 1) hash from a node id for stable orbital jitter. */
function hash01(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

const REVIEW_VITALITY: Record<VitalityState, string | null> = {
  thriving: null,
  steady: null,
  fading: "Fading",
  contested: "Contested",
  superseded: "Superseded",
};

const CHAT_STATE_SHORT: Record<ChatHighlightState, string> = {
  seed: "HIT",
  expanded: "HOP",
  packed: "CTX",
  cited: "CITE",
};

const CHAT_RECENTER_MS = 700;
const CHAT_HOP_PULSE_MS = 1400;

function healthOf(vitality?: VitalityState): NodeHealth {
  if (vitality === "fading" || vitality === "contested" || vitality === "superseded") {
    return "review";
  }
  return "active";
}

function pickCentre(snapshot: GraphSnapshot, preferred: string | null): string | null {
  if (preferred && snapshot.nodes.some((node) => node.id === preferred)) return preferred;
  const degree = new Map<string, number>();
  for (const edge of snapshot.edges) {
    if (edge.expiredAt) continue;
    degree.set(edge.fromNodeId, (degree.get(edge.fromNodeId) ?? 0) + 1);
    degree.set(edge.toNodeId, (degree.get(edge.toNodeId) ?? 0) + 1);
  }
  let best: string | null = snapshot.nodes[0]?.id ?? null;
  let most = -1;
  for (const [id, d] of degree) {
    if (d > most) {
      most = d;
      best = id;
    }
  }
  return best;
}

function layout(
  snapshot: GraphSnapshot,
  centre: string,
  width: number,
  height: number,
  inspectorOpen: boolean,
  hudOpen: boolean,
) {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const adjacent = new Map<string, Array<{ id: string; predicate: string; outbound: boolean }>>();
  const add = (from: string, to: string, predicate: string, outbound: boolean) => {
    const list = adjacent.get(from) ?? [];
    list.push({ id: to, predicate, outbound });
    adjacent.set(from, list);
  };
  for (const edge of snapshot.edges) {
    if (edge.expiredAt || edge.fromNodeId === edge.toNodeId) continue;
    add(edge.fromNodeId, edge.toNodeId, edge.predicate, true);
    add(edge.toNodeId, edge.fromNodeId, edge.predicate, false);
  }
  const degreeOf = (id: string) => adjacent.get(id)?.length ?? 0;
  const byWeight = (a: string, b: string) =>
    degreeOf(b) - degreeOf(a) || (byId.get(a)?.title ?? "").localeCompare(byId.get(b)?.title ?? "");

  const seen = new Set([centre]);
  const meta = new Map<string, { parent: string; predicate: string; outbound: boolean }>();
  const ring1: string[] = [];
  for (const next of adjacent.get(centre) ?? []) {
    if (seen.has(next.id) || !byId.has(next.id)) continue;
    seen.add(next.id);
    ring1.push(next.id);
    meta.set(next.id, { parent: centre, predicate: next.predicate, outbound: next.outbound });
  }
  ring1.sort(byWeight);
  const shown1 = ring1.slice(0, RING1_MAX);

  const ring2: string[] = [];
  for (const parent of shown1) {
    const kids: string[] = [];
    for (const next of adjacent.get(parent) ?? []) {
      if (seen.has(next.id) || !byId.has(next.id)) continue;
      seen.add(next.id);
      kids.push(next.id);
      meta.set(next.id, { parent, predicate: next.predicate, outbound: next.outbound });
    }
    kids.sort(byWeight);
    ring2.push(...kids);
  }
  const shown2 = ring2.slice(0, RING2_MAX);

  // Full connected component reachable from `centre`: nodes outside this set
  // are genuinely disjoint (cluster islands or true 0-degree orphans).
  const reachable = new Set<string>([centre]);
  const queue: string[] = [centre];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    for (const next of adjacent.get(cur) ?? []) {
      if (reachable.has(next.id) || !byId.has(next.id)) continue;
      reachable.add(next.id);
      queue.push(next.id);
    }
  }

  // Partition unreachable nodes into disconnected cluster islands (>=2 nodes)
  // and true 0-degree orphans (1 node).
  const visitedDisjoint = new Set<string>();
  const rawIslands: Array<{ anchorId: string; members: string[] }> = [];
  for (const node of snapshot.nodes) {
    if (reachable.has(node.id) || visitedDisjoint.has(node.id)) continue;
    const comp: string[] = [];
    const compQueue: string[] = [node.id];
    visitedDisjoint.add(node.id);
    for (let head = 0; head < compQueue.length; head++) {
      const cur = compQueue[head]!;
      comp.push(cur);
      for (const next of adjacent.get(cur) ?? []) {
        if (reachable.has(next.id) || visitedDisjoint.has(next.id) || !byId.has(next.id)) continue;
        visitedDisjoint.add(next.id);
        compQueue.push(next.id);
      }
    }
    comp.sort((a, b) => {
      const degDiff = degreeOf(b) - degreeOf(a);
      if (degDiff !== 0) return degDiff;
      const na = byId.get(a)!;
      const nb = byId.get(b)!;
      if (nb.accessCount !== na.accessCount) return nb.accessCount - na.accessCount;
      const timeDiff = (nb.updatedAt ?? "").localeCompare(na.updatedAt ?? "");
      if (timeDiff !== 0) return timeDiff;
      return na.title.localeCompare(nb.title);
    });
    rawIslands.push({ anchorId: comp[0]!, members: comp });
  }

  // Prioritize cluster islands (>=2 nodes, largest first), then most recently
  // updated / highest-recall 0-degree orphans.
  rawIslands.sort((a, b) => {
    const aCluster = a.members.length >= 2 ? 1 : 0;
    const bCluster = b.members.length >= 2 ? 1 : 0;
    if (bCluster !== aCluster) return bCluster - aCluster;
    if (b.members.length !== a.members.length) return b.members.length - a.members.length;
    const degDiff = degreeOf(b.anchorId) - degreeOf(a.anchorId);
    if (degDiff !== 0) return degDiff;
    const na = byId.get(a.anchorId)!;
    const nb = byId.get(b.anchorId)!;
    const timeDiff = (nb.updatedAt ?? "").localeCompare(na.updatedAt ?? "");
    if (timeDiff !== 0) return timeDiff;
    if (nb.accessCount !== na.accessCount) return nb.accessCount - na.accessCount;
    return na.title.localeCompare(nb.title);
  });

  const shownRawIslands = rawIslands.slice(0, ISLANDS_MAX);
  const hiddenIslandNodes = rawIslands
    .slice(ISLANDS_MAX)
    .reduce((sum, isl) => sum + isl.members.length, 0);
  const hasIslands = shownRawIslands.length > 0;

  // Reserve clear top/bottom bands so 12 o'clock & 6 o'clock ring-2 nodes and
  // labels never clip behind the bottom Rings toolbar + rolling legend.
  const compact = width < 1100;
  const topPad = 48;
  const bottomReserve = height > 420 ? (compact ? 156 : 114) : height > 300 ? 84 : 24;
  const usableHeight = Math.max(160, height - topPad - bottomReserve);
  const cx = width / 2;
  const cy = topPad + usableHeight / 2;
  const R = Math.max(
    64,
    Math.min(
      (width - (hasIslands ? 180 : 140)) / 2,
      usableHeight / 2 - (hasIslands ? (shown2.length ? 68 : 56) : 26),
    ),
  );
  const r1 = shown2.length ? R * 0.5 : R * 0.62;
  const r2 = R;

  const placed = new Map<string, Placed>();
  const centreNode = byId.get(centre)!;
  placed.set(centre, {
    id: centre,
    title: centreNode.title,
    type: centreNode.type,
    vitality: centreNode.vitality,
    health: healthOf(centreNode.vitality),
    depth: 0,
    parent: null,
    predicate: null,
    outbound: true,
    x: cx,
    y: cy,
    angle: 0,
    rad: 0,
    order: 0,
  });

  // A radial tree: each first-ring note owns a slice sized by its children, sits
  // in the middle of it, and its children fan out inside it, so no link has to
  // cross the centre to reach its parent.
  const n1 = shown1.length;
  const shownSet = new Set(shown2);
  const kidsOf = new Map(shown1.map((id) => [id, shown2.filter((kid) => meta.get(kid)!.parent === id)]));
  const weight = (id: string) => Math.max(1, kidsOf.get(id)?.length ?? 0);
  const total = shown1.reduce((sum, id) => sum + weight(id), 0);
  let cursor = -Math.PI / 2 - (weight(shown1[0] ?? "") / Math.max(1, total)) * Math.PI;
  let order2 = 0;
  shown1.forEach((id, order1) => {
    const span = (weight(id) / Math.max(1, total)) * Math.PI * 2;
    const angle = cursor + span / 2;
    const node = byId.get(id)!;
    const m = meta.get(id)!;
    placed.set(id, {
      id,
      title: node.title,
      type: node.type,
      vitality: node.vitality,
      health: healthOf(node.vitality),
      depth: 1,
      parent: m.parent,
      predicate: m.predicate,
      outbound: m.outbound,
      x: cx + Math.cos(angle) * r1,
      y: cy + Math.sin(angle) * r1,
      angle,
      rad: r1,
      order: order1,
    });
    const kids = kidsOf.get(id)!.filter((kid) => shownSet.has(kid));
    kids.forEach((kid, j) => {
      const a2 = cursor + ((j + 0.5) / kids.length) * span;
      const k = byId.get(kid)!;
      const km = meta.get(kid)!;
      placed.set(kid, {
        id: kid,
        title: k.title,
        type: k.type,
        vitality: k.vitality,
        health: healthOf(k.vitality),
        depth: 2,
        parent: km.parent,
        predicate: km.predicate,
        outbound: km.outbound,
        x: cx + Math.cos(a2) * r2,
        y: cy + Math.sin(a2) * r2,
        angle: a2,
        rad: r2,
        order: order2++,
      });
    });
    cursor += span;
  });
  const firstSpan = (weight(shown1[0] ?? "") / Math.max(1, total)) * Math.PI * 2;
  const secondSpan = n1 > 1 ? (weight(shown1[1]) / Math.max(1, total)) * Math.PI * 2 : firstSpan;

  // Place disjoint islands on a gentle elliptical outer belt outside r2, with
  // organic radial jitter and clean avoidance of both floating UI controls and
  // placed Ring-1 / Ring-2 outward text labels.
  const innerClearance = (shown2.length ? r2 + 52 : shown1.length ? r1 + 44 : 56);
  const ryIsland = Math.min(
    Math.max(innerClearance + 4, R + 58),
    Math.max(innerClearance + 2, usableHeight / 2 - 4),
  );
  const rxIsland = Math.min(
    Math.max(ryIsland, Math.min(R + 165, width / 2 - 56)),
    Math.max(ryIsland, width / 2 - 44),
  );

  type Rect = { x1: number; y1: number; x2: number; y2: number };
  const exclusions: Rect[] = [];
  if (width >= 680) {
    // Top-left search card + "Ask the graph" button.
    exclusions.push({ x1: 0, y1: 0, x2: 356, y2: 196 });
    // Bottom-left Node types + Mode switcher + Live SSE status pill.
    exclusions.push({ x1: 0, y1: height - 124, x2: 380, y2: height });
    // Right-side Node Inspector card (or top-right RetrievalHud during chat).
    if (inspectorOpen) {
      exclusions.push({ x1: width - 352, y1: 0, x2: width, y2: height });
    } else if (hudOpen) {
      exclusions.push({ x1: width - 368, y1: 0, x2: width, y2: 260 });
    }
  }
  // Bottom-center Rings toolbar + rolling legend.
  exclusions.push({
    x1: cx - Math.min(276, width / 2 - 12),
    y1: height - (width < 640 ? 188 : compact ? 156 : 114),
    x2: cx + Math.min(276, width / 2 - 12),
    y2: height,
  });

  // Keep outer islands clear of placed Ring-1 and Ring-2 nodes and their outward labels.
  const labelPad = 24;
  for (const node of placed.values()) {
    if (node.depth === 0) continue;
    const nodeR = node.depth === 1 ? 11 : 7;
    exclusions.push({
      x1: node.x - nodeR - labelPad,
      y1: node.y - nodeR - labelPad,
      x2: node.x + nodeR + labelPad,
      y2: node.y + nodeR + labelPad,
    });
    const maxChars = node.depth === 1 ? 30 : 26;
    const charW = node.depth === 1 ? 6.8 : 6.4;
    const textW = Math.min(node.title.length, maxChars) * charW + 14;
    const textH = node.depth === 1 ? 16 : 14;
    const lx = node.x + Math.cos(node.angle) * (nodeR + 11);
    const ly = node.y + Math.sin(node.angle) * (nodeR + 11) + 4;
    const cos = Math.cos(node.angle);
    const tx1 = cos > 0.25 ? lx : cos < -0.25 ? lx - textW : lx - textW / 2;
    exclusions.push({
      x1: tx1 - labelPad,
      y1: ly - textH - labelPad,
      x2: tx1 + textW + labelPad,
      y2: ly + 4 + labelPad,
    });
  }

  const inRect = (x: number, y: number, rect: Rect) =>
    x >= rect.x1 && x <= rect.x2 && y >= rect.y1 && y <= rect.y2;
  const isBlocked = (x: number, y: number) => exclusions.some((rect) => inRect(x, y, rect));
  const clampX = (x: number) => Math.max(28, Math.min(width - 28, x));
  const clampY = (y: number) => Math.max(28, Math.min(height - 28, y));

  const islands: PlacedIsland[] = [];
  if (shownRawIslands.length > 0) {
    const sampleCount = 120;
    const sampleBelt = (rx: number, ry: number) => {
      const all: Array<{ angle: number; x: number; y: number }> = [];
      const clear: Array<{ angle: number; x: number; y: number }> = [];
      for (let i = 0; i < sampleCount; i++) {
        // Start at upper-right (-45°) so cluster islands land in balanced sightlines.
        const angle = -Math.PI / 4 + (i / sampleCount) * TAU;
        const x = clampX(cx + Math.cos(angle) * rx);
        const y = clampY(cy + Math.sin(angle) * ry);
        const slot = { angle, x, y };
        all.push(slot);
        if (!isBlocked(x, y) && Math.hypot(x - cx, y - cy) >= innerClearance - 4) {
          clear.push(slot);
        }
      }
      return { all, clear };
    };

    const primary = sampleBelt(rxIsland, ryIsland);
    let pool = primary.clear;
    if (pool.length < shownRawIslands.length) {
      const outer = sampleBelt(
        Math.min(width / 2 - 36, rxIsland + 44),
        Math.min(height / 2 - 32, ryIsland + 22),
      );
      pool = [...primary.clear, ...outer.clear];
    }
    if (pool.length < shownRawIslands.length) {
      pool = primary.all;
    }
    const count = shownRawIslands.length;

    shownRawIslands.forEach((raw, idx) => {
      const anchor = byId.get(raw.anchorId)!;
      const slot = pool[Math.floor(((idx + 0.5) / count) * pool.length) % pool.length]!;
      const h1 = hash01(raw.anchorId);
      const h2 = hash01(`${raw.anchorId}:j`);
      // Organic radial jitter (±14px) plus gentle tangential offset.
      const jitterRad = (h1 - 0.5) * 28;
      const jitterAng = (h2 - 0.5) * 0.05;
      const baseAngle = slot.angle + jitterAng;
      const candX = clampX(slot.x + Math.cos(baseAngle) * jitterRad);
      const candY = clampY(slot.y + Math.sin(baseAngle) * jitterRad);
      const useJittered =
        !isBlocked(candX, candY) &&
        Math.hypot(candX - cx, candY - cy) >= innerClearance;
      const x = useJittered ? candX : slot.x;
      const y = useJittered ? candY : slot.y;

      const memberTypes = new Set<NodeType>();
      for (const mId of raw.members) {
        const mn = byId.get(mId);
        if (mn) memberTypes.add(mn.type);
      }

      // Micro-orbit of 1–3 tiny companion dots for cluster islands (>=2 notes).
      const companionMembers = raw.members.slice(1, 4);
      const startPhase = h1 * TAU;
      const companions: IslandCompanion[] = companionMembers.map((mId, ci) => ({
        id: mId,
        type: byId.get(mId)!.type,
        angle: startPhase + (ci / Math.max(1, companionMembers.length)) * TAU,
      }));

      islands.push({
        id: raw.anchorId,
        title: anchor.title,
        type: anchor.type,
        vitality: anchor.vitality,
        health: healthOf(anchor.vitality),
        clusterSize: raw.members.length,
        memberIds: raw.members,
        memberTypes,
        companions,
        x,
        y,
        angle: Math.atan2(y - cy, x - cx),
        order: idx,
      });
    });
  }

  return {
    placed,
    islands,
    islandById: new Map(islands.map((island) => [island.id, island])),
    r1,
    r2: shown2.length ? r2 : null,
    rxIsland: hasIslands ? rxIsland : null,
    ryIsland: hasIslands ? ryIsland : null,
    ring1Count: shown1.length,
    ring2Count: shown2.length,
    totalIslandsCount: rawIslands.length,
    gap: -Math.PI / 2 + (firstSpan / 2 + secondSpan / 2) / 2,
    cx,
    cy,
    hidden1: ring1.length - shown1.length,
    hidden2: ring2.length - shown2.length,
    hiddenIslands: rawIslands.length - shownRawIslands.length,
    beyond: Math.max(0, reachable.size - seen.size) + hiddenIslandNodes,
  };
}

function trunc(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A figure that rolls vertically a few px rather than snapping when counts change. */
function RollingFig({ value, reducedMotion }: { value: number; reducedMotion: boolean }) {
  if (reducedMotion) {
    return <b className="rings-fig-static">{value}</b>;
  }
  return (
    <b className="rings-fig">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          initial={{ y: 7, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: -7, opacity: 0 }}
          transition={{ y: { duration: 0.22, ease: OUT }, opacity: { duration: 0.16, ease: "easeOut" } }}
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </b>
  );
}

export default function Rings({
  snapshot,
  centreId,
  width,
  height,
  dark,
  highlights,
  chatFocusId = null,
  hudOpen = false,
  externalHoverId,
  focusType = null,
  livePulses,
  livePulseVersion: _livePulseVersion = 0,
  onHover,
  onSelect,
}: {
  snapshot: GraphSnapshot;
  centreId: string | null;
  width: number;
  height: number;
  dark: boolean;
  highlights: ChatHighlights;
  /** Latest node visited by live GraphChat hop-by-hop traversal. */
  chatFocusId?: string | null;
  /** Whether the RetrievalHud popover is open in the top-right corner. */
  hudOpen?: boolean;
  /** A node pointed at elsewhere (a citation in the chat). */
  externalHoverId: string | null;
  /** Optional node type filter from GraphView: dims non-matching node types cleanly. */
  focusType?: NodeType | null;
  /** Live SSE timestamps by node id for subtle emerald ripples. */
  livePulses?: Map<string, number>;
  /** Monotonic version counter bumped whenever livePulses mutates. */
  livePulseVersion?: number;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}) {
  const uid = useId();
  const still = usePrefersReducedMotion();
  const compact = width < 1100;
  const inspectorOpen = centreId !== null && width >= 640;
  const [chatCentreState, setChatCentreState] = useState<{
    baseCentreId: string | null;
    id: string;
  } | null>(null);
  const lastRecenterRef = useRef(0);
  const activeChatCentre =
    highlights !== null &&
    chatCentreState !== null &&
    chatCentreState.baseCentreId === centreId
      ? chatCentreState.id
      : null;
  const centre = useMemo(
    () => pickCentre(snapshot, activeChatCentre ?? centreId),
    [snapshot, activeChatCentre, centreId],
  );
  const geo = useMemo(
    () => (centre ? layout(snapshot, centre, width, height, inspectorOpen, hudOpen) : null),
    [snapshot, centre, width, height, inspectorOpen, hudOpen],
  );
  const [hops, setHops] = useState<Hops>(2);
  const [hover, setHover] = useState<string | null>(null);
  const [rot, setRot] = useState(0);
  const [live, setLive] = useState(false);
  const [front, setFront] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const dial = useRef({ x: 0, v: 0, to: 0, coast: false });
  const raf = useRef(0);
  const grab = useRef<null | { a: number; t: number; v: number; moved: number }>(null);
  const dragged = useRef(false);

  // Follow live GraphChat hops: open the outer ring if a hopped node sits at
  // 2 hops, or recenter cleanly when traversal leaps outside the visible rings.
  useEffect(() => {
    if (!chatFocusId || !highlights || !geo) return;
    const placedNode = geo.placed.get(chatFocusId);
    if (placedNode) {
      if (placedNode.depth === 2 && hops === 1) {
        setHops(2);
      }
      return;
    }
    if (!snapshot.nodes.some((node) => node.id === chatFocusId)) return;
    const now = performance.now();
    const wait = activeChatCentre === null ? 0 : Math.max(0, CHAT_RECENTER_MS - (now - lastRecenterRef.current));
    if (wait === 0) {
      lastRecenterRef.current = now;
      setChatCentreState({ baseCentreId: centreId, id: chatFocusId });
      return;
    }
    const timer = window.setTimeout(() => {
      lastRecenterRef.current = performance.now();
      setChatCentreState({ baseCentreId: centreId, id: chatFocusId });
    }, wait);
    return () => window.clearTimeout(timer);
  }, [chatFocusId, highlights, geo, hops, centreId, activeChatCentre, snapshot]);

  // A new centre starts the dial at rest.
  useEffect(() => {
    cancelAnimationFrame(raf.current);
    raf.current = 0;
    dial.current = { x: 0, v: 0, to: 0, coast: false };
    setRot(0);
    setLive(false);
    setFront(null);
    setPlaying(false);
  }, [centre]);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const run = () => {
    if (raf.current) return;
    setLive(true);
    let prev = 0;
    const tick = (t: number) => {
      const dt = prev ? Math.min(2.5, Math.max(0, (t - prev) / 16.67)) : 1;
      prev = t;
      const c = dial.current;
      if (c.coast) {
        c.x += c.v * dt;
        c.v *= Math.pow(0.95, dt);
        if (Math.abs(c.v) < 0.0004) {
          c.coast = false;
          c.to = c.x;
        }
      } else {
        c.v += ((c.to - c.x) * 0.05 - c.v * 0.34) * dt;
        c.x += c.v * dt;
        if (Math.abs(c.to - c.x) < 0.0005 && Math.abs(c.v) < 0.0005) {
          c.x = c.to;
          c.v = 0;
          setRot(c.x);
          raf.current = 0;
          setLive(false);
          return;
        }
      }
      setRot(c.x);
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
  };

  /** Turn the dial the short way round until this note sits at the top. */
  const bringRound = (id: string) => {
    const node = geo?.placed.get(id);
    if (!node || node.depth === 0) return;
    const c = dial.current;
    let target = FRONT - node.angle;
    target += Math.round((c.x - target) / TAU) * TAU;
    c.to = target;
    c.coast = false;
    setFront(id);
    if (still) {
      c.x = target;
      setRot(target);
      return;
    }
    run();
  };

  // The tour: the first ring, clockwise from the top as the dial sits now.
  const legs = useMemo(() => {
    if (!geo) return [];
    const ring = [...geo.placed.values()].filter((node) => node.depth === 1);
    const at = (node: Placed) => (((node.angle - FRONT) % TAU) + TAU) % TAU;
    return ring.sort((a, b) => at(a) - at(b)).map((node) => node.id);
  }, [geo]);
  const leg = front ? legs.indexOf(front) : -1;

  useEffect(() => {
    if (!playing) return;
    const id = window.setTimeout(() => {
      const next = leg + 1;
      if (next >= legs.length) setPlaying(false);
      else bringRound(legs[next]);
    }, leg < 0 ? 0 : LEG_MS);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, leg, legs]);

  if (!geo || !centre) return null;

  // Turned positions: every note keeps its slot and rides the dial.
  const placedAt = (id: string) => {
    const node = geo.placed.get(id)!;
    if (node.depth === 0) return node;
    const angle = node.angle + rot;
    return { ...node, angle, x: geo.cx + Math.cos(angle) * node.rad, y: geo.cy + Math.sin(angle) * node.rad };
  };
  const turned = new Map([...geo.placed.keys()].map((id) => [id, placedAt(id)]));

  const isVisible = (id: string | null) => {
    if (!id) return false;
    if (geo.islandById.has(id)) return true;
    const node = geo.placed.get(id);
    return !!node && (hops === 2 || node.depth < 2);
  };

  const hotCandidate =
    (isVisible(hover) ? hover : null) ??
    (isVisible(externalHoverId) ? externalHoverId : null) ??
    (isVisible(front) ? front : null);
  const hot = hotCandidate;
  const path = new Set<string>();
  for (let at = hot; at; at = geo.placed.get(at)?.parent ?? null) path.add(at);

  const chatFocusVisible = chatFocusId && isVisible(chatFocusId) ? chatFocusId : null;
  const chatPath = new Set<string>();
  if (chatFocusVisible && geo.placed.has(chatFocusVisible)) {
    for (let at: string | null = chatFocusVisible; at; at = geo.placed.get(at)?.parent ?? null) {
      chatPath.add(at);
    }
  }
  const chatFocusNode = chatFocusId ? turned.get(chatFocusId) : undefined;
  const chatFocusHighlight = chatFocusId ? highlights?.get(chatFocusId) : undefined;

  const allNodes = [...turned.values()];
  const baseNodes = allNodes.filter((node) => node.depth < 2);
  const ring2Nodes = allNodes.filter((node) => node.depth === 2);
  const visibleNodes = hops === 2 ? allNodes : baseNodes;

  const showAll2 = ring2Nodes.length <= 18;
  const hotNode = hot ? turned.get(hot) : undefined;
  const hotIsland = hot ? geo.islandById.get(hot) : undefined;
  const parentNode = hotNode?.parent ? turned.get(hotNode.parent) : undefined;
  const gap = geo.gap + rot;
  const nowMs = performance.now();

  const hop1Count = geo.ring1Count;
  const hop2Count = hops === 2 ? geo.ring2Count : 0;
  const islandsCount = geo.islands.length;
  const reviewCount =
    visibleNodes.filter((node) => node.health === "review").length +
    geo.islands.filter((island) => island.health === "review").length;

  const pickHops = (next: Hops) => {
    if (next === hops) return;
    playTick(0.35);
    setHops(next);
    if (next === 1) {
      if (hover && geo.placed.get(hover)?.depth === 2) {
        setHover(null);
        onHover(null);
      }
      if (front && geo.placed.get(front)?.depth === 2) {
        setFront(null);
      }
    }
  };

  const enter = (id: string) => {
    if (grab.current) return;
    setHover(id);
    onHover(id);
  };
  const leave = () => {
    setHover(null);
    onHover(null);
  };
  const press = (id: string) => {
    if (dragged.current) return;
    if (geo.islandById.has(id)) {
      setPlaying(false);
      playTick(0.45);
      onSelect(id);
      return;
    }
    const node = geo.placed.get(id);
    if (!node || node.depth === 0) return;
    setPlaying(false);
    playTick(0.45);
    // Pressed once: bring it round. Pressed at the top: centre on it.
    if (front === id && !raf.current) onSelect(id);
    else bringRound(id);
  };

  // Drag anywhere to turn: the angle swept around the centre is the turn.
  const angleAt = (event: React.PointerEvent) => {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    return Math.atan2(event.clientY - box.top - geo.cy, event.clientX - box.left - geo.cx);
  };
  const onDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest?.(".rings-ctl")) return;
    grab.current = { a: angleAt(event), t: performance.now(), v: 0, moved: 0 };
    dragged.current = false;
  };
  const onMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const g = grab.current;
    if (!g) return;
    const a = angleAt(event);
    let da = a - g.a;
    if (da > Math.PI) da -= TAU;
    if (da < -Math.PI) da += TAU;
    g.moved += Math.abs(da);
    if (!dragged.current && g.moved > 0.04) {
      dragged.current = true;
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* scripted pointer */ }
      cancelAnimationFrame(raf.current);
      raf.current = 0;
      setPlaying(false);
      setHover(null);
      setLive(true);
    }
    if (!dragged.current) return;
    const t = performance.now();
    const dt = Math.max(1, t - g.t) / 16.67;
    g.v = g.v * 0.5 + (da / dt) * 0.5;
    g.a = a;
    g.t = t;
    const c = dial.current;
    c.x += da;
    c.to = c.x;
    setRot(c.x);
  };
  const onUp = () => {
    const g = grab.current;
    grab.current = null;
    if (!g || !dragged.current) return;
    const c = dial.current;
    const v = performance.now() - g.t > 80 ? 0 : Math.max(-0.25, Math.min(0.25, g.v));
    setFront(null);
    if (Math.abs(v) > 0.002 && !still) {
      c.v = v;
      c.coast = true;
      run();
    } else setLive(false);
    // Let the click that ends a drag fall through without pressing a note.
    window.setTimeout(() => { dragged.current = false; }, 0);
  };

  const step = (dir: number) => {
    if (!legs.length) return;
    setPlaying(false);
    playTick(0.35);
    const at = leg < 0 ? (dir > 0 ? -1 : 0) : leg;
    bringRound(legs[(at + dir + legs.length) % legs.length]);
  };
  const togglePlay = () => {
    if (playing) { setPlaying(false); return; }
    if (leg >= legs.length - 1) setFront(null);
    setPlaying(true);
  };
  const frontNode = front && isVisible(front) ? turned.get(front) : undefined;
  const ring2Total = ring2Nodes.length;

  const isEdgeCold = (node: Placed, p: Placed, lit: boolean, chatActive: boolean, chatLit: boolean) => {
    const chatCold = highlights !== null && !chatLit && !chatActive;
    const typeCold = focusType !== null && node.type !== focusType && p.type !== focusType;
    return (hot !== null && !lit) || chatCold || typeCold;
  };

  const renderNodeContent = (node: Placed) => {
    const r = node.depth === 0 ? 22 : node.depth === 1 ? 11 : 7;
    const chat = highlights?.get(node.id);
    const isChatFocus = chatFocusId === node.id;
    const chatRecent = Boolean(chat && chat.at > 0 && nowMs - chat.at < CHAT_HOP_PULSE_MS);
    const showLabel =
      node.depth < 2 ||
      showAll2 ||
      path.has(node.id) ||
      Boolean(chat) ||
      isChatFocus ||
      (focusType !== null && node.type === focusType);
    const cos = Math.cos(node.angle);
    const anchor = node.depth === 0 ? "middle" : cos > 0.25 ? "start" : cos < -0.25 ? "end" : "middle";
    const lx = node.depth === 0 ? 0 : Math.cos(node.angle) * (r + 11);
    const ly = node.depth === 0 ? r + 22 : Math.sin(node.angle) * (r + 11) + 4;
    const pulseAt = livePulses?.get(node.id);
    const pulsing = pulseAt !== undefined && nowMs - pulseAt < LIVE_PULSE_DURATION_MS;
    const haloRadius = node.depth === 0 ? r + 10 : node.depth === 1 ? r + 3.5 : r + 3;
    const chatStroke = chat ? highlightInk(chat.state, dark) : undefined;

    return (
      <>
        <g className="rings-mark">
          {node.depth === 0 ? (
            <circle
              className={node.health === "review" ? "rings-halo rings-halo-review" : "rings-halo"}
              r={haloRadius}
            />
          ) : node.health === "review" ? (
            <circle className="rings-status-review" r={haloRadius} />
          ) : (
            <circle
              className="rings-status-ring"
              data-thriving={node.vitality === "thriving" || undefined}
              r={haloRadius}
            />
          )}
          {pulsing ? (
            <>
              <circle className="rings-live-ring" r={haloRadius + 2} />
              <circle key={`pulse-${pulseAt}`} className="rings-live-ripple" r={haloRadius + 2} />
            </>
          ) : null}
          {chat ? <circle className="rings-chat" r={haloRadius + 2.5} stroke={chatStroke} /> : null}
          {isChatFocus ? (
            <circle
              className="rings-hop-ring"
              r={haloRadius + 4.5}
              style={chat?.state === "cited" && chatStroke ? { stroke: chatStroke } : undefined}
            />
          ) : null}
          {chat && (isChatFocus || chatRecent) && chat.at > 0 ? (
            <circle
              key={`hop-${node.id}-${chat.at}`}
              className="rings-hop-ripple"
              r={haloRadius + 3}
              style={chat.state === "cited" && chatStroke ? { stroke: chatStroke } : undefined}
            />
          ) : null}
          <circle className="rings-dot" r={r} />
        </g>
        {showLabel ? (
          <text
            className="rings-label"
            x={lx}
            y={ly}
            textAnchor={anchor}
            data-depth={node.depth}
            data-struck={node.vitality === "superseded" || undefined}
          >
            {trunc(node.title, node.depth === 0 ? 40 : node.depth === 1 ? 30 : 26)}
          </text>
        ) : null}
      </>
    );
  };

  const isNodeDim = (node: Placed) => {
    const chat = highlights?.get(node.id);
    const isHot = hot === node.id;
    const focusDim = hot !== null && !path.has(node.id) && node.depth !== 0;
    const chatDim = highlights !== null && !chat;
    const typeDim = focusType !== null && node.type !== focusType && !isHot;
    return focusDim || chatDim || typeDim;
  };

  const clusterIslandCount = geo.islands.filter((isl) => isl.clusterSize >= 2).length;
  const showClusterLabels = clusterIslandCount <= 8;
  const showAllIslandLabels = geo.islands.length <= 6;

  const islandChatOf = (island: PlacedIsland) =>
    highlights?.get(island.id) ??
    island.memberIds.map((memberId) => highlights?.get(memberId)).find((entry) => entry !== undefined);

  const islandPulseOf = (island: PlacedIsland) => {
    const direct = livePulses?.get(island.id);
    if (direct !== undefined && nowMs - direct < LIVE_PULSE_DURATION_MS) return direct;
    for (const memberId of island.memberIds) {
      const ts = livePulses?.get(memberId);
      if (ts !== undefined && nowMs - ts < LIVE_PULSE_DURATION_MS) return ts;
    }
    return undefined;
  };

  const isIslandDim = (island: PlacedIsland) => {
    const chat = islandChatOf(island);
    const isHot = hot === island.id;
    const focusDim = hot !== null && !isHot;
    const chatDim = highlights !== null && !chat;
    const typeDim = focusType !== null && !island.memberTypes.has(focusType) && !isHot;
    return focusDim || chatDim || typeDim;
  };

  return (
    <div
      className="rings"
      data-dark={dark || undefined}
      data-live={live || undefined}
      data-compact={compact || undefined}
      style={{ width, height }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <svg width={width} height={height} role="img" aria-label={`Rings around ${geo.placed.get(centre)!.title}`}>
        <g className="rings-guides" aria-hidden>
          <circle cx={geo.cx} cy={geo.cy} r={geo.r1} />
          <AnimatePresence key={`guides-${centre}`} initial={false}>
            {hops === 2 && geo.r2 !== null ? (
              <motion.circle
                key="g2"
                cx={geo.cx}
                cy={geo.cy}
                initial={still ? false : { r: geo.r1, opacity: 0 }}
                animate={{
                  r: geo.r2,
                  opacity: 1,
                  transition: still ? { duration: 0 } : { duration: 0.56, ease: OUT, delay: 0.05 },
                }}
                exit={{
                  r: geo.r1,
                  opacity: 0,
                  transition: still ? { duration: 0 } : { duration: 0.38, ease: OUT },
                }}
              />
            ) : null}
          </AnimatePresence>
          {geo.rxIsland !== null && geo.ryIsland !== null ? (
            <ellipse
              className="rings-guide-islands"
              cx={geo.cx}
              cy={geo.cy}
              rx={geo.rxIsland}
              ry={geo.ryIsland}
            />
          ) : null}
          {/* Labels sit in the gap between the first two spokes, where no node is. */}
          {geo.ring1Count > 0 ? (
            <text x={geo.cx + Math.cos(gap) * (geo.r1 + 8)} y={geo.cy + Math.sin(gap) * (geo.r1 + 8)}>1 hop</text>
          ) : null}
          <AnimatePresence key={`guide-label-${centre}`} initial={false}>
            {hops === 2 && geo.r2 !== null ? (
              <motion.text
                key="g2-label"
                x={geo.cx + Math.cos(gap) * (geo.r2 + 8)}
                y={geo.cy + Math.sin(gap) * (geo.r2 + 8)}
                initial={still ? false : { opacity: 0 }}
                animate={{ opacity: 0.7, transition: still ? { duration: 0 } : { duration: 0.35, delay: 0.14 } }}
                exit={{ opacity: 0, transition: still ? { duration: 0 } : { duration: 0.18 } }}
              >
                2 hops
              </motion.text>
            ) : null}
          </AnimatePresence>
        </g>

        <g className="rings-links">
          {/* Centre → Ring 1 solid / review spokes */}
          {baseNodes.map((node) => {
            if (!node.parent) return null;
            const p = turned.get(node.parent)!;
            const lit = path.has(node.id) && path.has(p.id);
            const chatActive = chatPath.has(node.id) && chatPath.has(p.id);
            const chatLit = highlights !== null && highlights.has(node.id) && highlights.has(p.id);
            const cold = isEdgeCold(node, p, lit, chatActive, chatLit);
            return (
              <path
                key={`${p.id}>${node.id}`}
                d={`M${p.x},${p.y} L${node.x},${node.y}`}
                className="rings-link"
                data-status={node.health}
                data-lit={lit || undefined}
                data-chat-lit={chatLit || undefined}
                data-chat-active={chatActive || undefined}
                data-cold={cold || undefined}
              />
            );
          })}

          {/* Ring 1 → Ring 2 curved spokes that grow from / retract into their parent */}
          <AnimatePresence key={`links2-${centre}`} initial={false}>
            {hops === 2
              ? ring2Nodes.map((node) => {
                  if (!node.parent) return null;
                  const p = turned.get(node.parent)!;
                  const lit = path.has(node.id) && path.has(p.id);
                  const chatActive = chatPath.has(node.id) && chatPath.has(p.id);
                  const chatLit = highlights !== null && highlights.has(node.id) && highlights.has(p.id);
                  const cold = isEdgeCold(node, p, lit, chatActive, chatLit);
                  const qx = geo.cx + (p.x - geo.cx) * 1.6;
                  const qy = geo.cy + (p.y - geo.cy) * 1.6;
                  const enterDelay = Math.min(0.24, 0.08 + node.order * 0.012);
                  const exitDelay = Math.min(0.14, (ring2Total - 1 - node.order) * 0.006);
                  return (
                    <g key={`${p.id}>${node.id}`} transform={`translate(${p.x}, ${p.y})`}>
                      <motion.g
                        initial={still ? false : { scale: 0, opacity: 0 }}
                        animate={{
                          scale: 1,
                          opacity: 1,
                          transition: still
                            ? { duration: 0 }
                            : { scale: { duration: 0.42, ease: OUT, delay: enterDelay }, opacity: { duration: 0.24, ease: "easeOut", delay: enterDelay } },
                        }}
                        exit={
                          still
                            ? { opacity: 0, transition: { duration: 0 } }
                            : {
                                scale: 0,
                                opacity: 0,
                                transition: {
                                  scale: { duration: 0.22, ease: OUT, delay: exitDelay },
                                  opacity: { duration: 0.16, ease: "easeOut", delay: exitDelay },
                                },
                              }
                        }
                      >
                        <path
                          d={`M0,0 Q${qx - p.x},${qy - p.y} ${node.x - p.x},${node.y - p.y}`}
                          vectorEffect="non-scaling-stroke"
                          className="rings-link"
                          data-status={node.health}
                          data-lit={lit || undefined}
                          data-chat-lit={chatLit || undefined}
                          data-chat-active={chatActive || undefined}
                          data-cold={cold || undefined}
                        />
                      </motion.g>
                    </g>
                  );
                })
              : null}
          </AnimatePresence>
        </g>

        <g className="rings-nodes">
          {/* Ring 2 nodes: spring out from / retract into parent coordinates */}
          <AnimatePresence key={`nodes2-${centre}`} initial={false}>
            {hops === 2
              ? ring2Nodes.map((node) => {
                  const p = node.parent ? turned.get(node.parent) : undefined;
                  const dx = p ? p.x - node.x : 0;
                  const dy = p ? p.y - node.y : 0;
                  const dim = isNodeDim(node);
                  const enterDelay = Math.min(0.24, 0.08 + node.order * 0.012);
                  const exitDelay = Math.min(0.14, (ring2Total - 1 - node.order) * 0.006);
                  return (
                    <g
                      key={node.id}
                      className="rings-node"
                      data-depth={node.depth}
                      data-status={node.health}
                      data-dim={dim || undefined}
                      data-hot={hot === node.id || undefined}
                      data-front={front === node.id || undefined}
                      data-chat-focus={chatFocusId === node.id || undefined}
                      style={
                        {
                          transform: `translate(${node.x}px, ${node.y}px)`,
                          "--ring-node-color": typeColor(node.type, dark),
                        } as CSSProperties
                      }
                      tabIndex={0}
                      role="button"
                      aria-label={`${node.title}, ${node.type}, 2 hops away${node.vitality ? `, ${node.vitality}` : ""}`}
                      onPointerEnter={() => enter(node.id)}
                      onPointerLeave={leave}
                      onFocus={() => enter(node.id)}
                      onBlur={leave}
                      onClick={() => press(node.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          press(node.id);
                        }
                      }}
                    >
                      <motion.g
                        initial={still ? false : { x: dx, y: dy, scale: 0, opacity: 0 }}
                        animate={{
                          x: 0,
                          y: 0,
                          scale: 1,
                          opacity: 1,
                          transition: still
                            ? { duration: 0 }
                            : {
                                x: { ...SETTLE, delay: enterDelay },
                                y: { ...SETTLE, delay: enterDelay },
                                scale: { duration: 0.38, ease: OUT, delay: enterDelay },
                                opacity: { duration: 0.22, ease: "easeOut", delay: enterDelay },
                              },
                        }}
                        exit={
                          still
                            ? { opacity: 0, transition: { duration: 0 } }
                            : {
                                x: dx,
                                y: dy,
                                scale: 0,
                                opacity: 0,
                                transition: {
                                  duration: 0.24,
                                  ease: OUT,
                                  delay: exitDelay,
                                },
                              }
                        }
                      >
                        {renderNodeContent(node)}
                      </motion.g>
                    </g>
                  );
                })
              : null}
          </AnimatePresence>

          {/* Centre + Ring 1 nodes */}
          {baseNodes.map((node) => {
            const dim = isNodeDim(node);
            return (
              <g
                key={node.id}
                className="rings-node"
                data-depth={node.depth}
                data-status={node.health}
                data-dim={dim || undefined}
                data-hot={hot === node.id || undefined}
                data-front={front === node.id || undefined}
                data-chat-focus={chatFocusId === node.id || undefined}
                style={
                  {
                    transform: `translate(${node.x}px, ${node.y}px)`,
                    "--ring-node-color": typeColor(node.type, dark),
                  } as CSSProperties
                }
                tabIndex={0}
                role="button"
                aria-label={`${node.title}, ${node.type}${node.depth ? ", 1 hop away" : ", centre"}${node.vitality ? `, ${node.vitality}` : ""}`}
                onPointerEnter={() => enter(node.id)}
                onPointerLeave={leave}
                onFocus={() => enter(node.id)}
                onBlur={leave}
                onClick={() => press(node.id)}
                onKeyDown={(event) => {
                  if ((event.key === "Enter" || event.key === " ") && node.depth !== 0) {
                    event.preventDefault();
                    press(node.id);
                  }
                }}
              >
                {renderNodeContent(node)}
              </g>
            );
          })}
          {/* Outer disjoint islands (disconnected cluster hubs + 0-degree orphans) */}
          {geo.islands.map((island) => {
            const isCluster = island.clusterSize >= 2;
            const r = isCluster ? 6.5 : 4.5;
            const haloRadius = isCluster ? 12.5 : 7.5;
            const dim = isIslandDim(island);
            const isHot = hot === island.id;
            const chat = islandChatOf(island);
            const isChatFocus = Boolean(
              chatFocusId && (island.id === chatFocusId || island.memberIds.includes(chatFocusId)),
            );
            const chatRecent = Boolean(chat && chat.at > 0 && nowMs - chat.at < CHAT_HOP_PULSE_MS);
            const pulseAt = islandPulseOf(island);
            const pulsing = pulseAt !== undefined;
            const showLabel =
              isHot ||
              isChatFocus ||
              Boolean(chat) ||
              (focusType !== null && island.memberTypes.has(focusType)) ||
              showAllIslandLabels ||
              (isCluster && showClusterLabels);
            const cos = Math.cos(island.angle);
            const anchor = cos > 0.25 ? "start" : cos < -0.25 ? "end" : "middle";
            const labelOffset = haloRadius + 8;
            const lx = Math.cos(island.angle) * labelOffset;
            const ly = Math.sin(island.angle) * labelOffset + 3.5;

            return (
              <g
                key={island.id}
                className="rings-node rings-island"
                data-island={isCluster ? "cluster" : "orphan"}
                data-status={island.health}
                data-dim={dim || undefined}
                data-hot={isHot || undefined}
                data-chat-focus={isChatFocus || undefined}
                style={
                  {
                    transform: `translate(${island.x}px, ${island.y}px)`,
                    "--ring-node-color": typeColor(island.type, dark),
                  } as CSSProperties
                }
                tabIndex={0}
                role="button"
                aria-label={
                  isCluster
                    ? `${island.title}, ${island.type}, Island with ${island.clusterSize} connected notes`
                    : `${island.title}, ${island.type}, Unlinked orphan`
                }
                onPointerEnter={() => enter(island.id)}
                onPointerLeave={leave}
                onFocus={() => enter(island.id)}
                onBlur={leave}
                onClick={() => press(island.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    press(island.id);
                  }
                }}
              >
                <g className="rings-mark">
                  {/* Invisible hit target for effortless clicking on quiet outer satellites */}
                  <circle className="rings-island-hit" r={Math.max(15, haloRadius + 4)} />
                  <circle
                    className={
                      island.health === "review"
                        ? "rings-status-review rings-island-halo"
                        : "rings-island-halo"
                    }
                    r={haloRadius}
                  />
                  {pulsing ? (
                    <>
                      <circle className="rings-live-ring" r={haloRadius + 2.5} />
                      <circle key={`pulse-${pulseAt}`} className="rings-live-ripple" r={haloRadius + 2.5} />
                    </>
                  ) : null}
                  {chat ? (
                    <circle className="rings-chat" r={haloRadius + 3} stroke={highlightInk(chat.state, dark)} />
                  ) : null}
                  {isChatFocus ? (
                    <circle className="rings-hop-ring" r={haloRadius + 5} />
                  ) : null}
                  {chat && (isChatFocus || chatRecent) && chat.at > 0 ? (
                    <circle key={`hop-isl-${island.id}-${chat.at}`} className="rings-hop-ripple" r={haloRadius + 3.5} />
                  ) : null}
                  <circle className="rings-dot" r={r} />
                  {island.companions.map((companion) => (
                    <circle
                      key={companion.id}
                      className="rings-island-sat"
                      cx={Math.cos(companion.angle) * haloRadius}
                      cy={Math.sin(companion.angle) * haloRadius}
                      r={2.15}
                      style={{ "--ring-sat-color": typeColor(companion.type, dark) } as CSSProperties}
                    />
                  ))}
                </g>
                {showLabel ? (
                  <text
                    className="rings-label rings-label-island"
                    x={lx}
                    y={ly}
                    textAnchor={anchor}
                    data-struck={island.vitality === "superseded" || undefined}
                  >
                    {trunc(island.title, isCluster ? 20 : 18)}
                    {isCluster ? ` · ${island.clusterSize}` : ""}
                  </text>
                ) : null}
              </g>
            );
          })}
        </g>
      </svg>

      {hotNode && hotNode.depth > 0 && !live && !(width < 640 && hotNode.id === front) ? (
        <div
          className="rings-card"
          style={{
            left: Math.min(width - 252, Math.max(10, hotNode.x + (hotNode.x > width / 2 ? -252 : 18))),
            top: Math.min(height - 216, Math.max(10, hotNode.y < geo.cy ? hotNode.y + 22 : hotNode.y - 144)),
          }}
        >
          <div className="rings-card-type">
            <span className="rings-card-swatch" style={{ background: typeColor(hotNode.type, dark) }} aria-hidden />
            <span>{hotNode.type}</span>
            {hotNode.vitality && REVIEW_VITALITY[hotNode.vitality] ? (
              <span className="rings-card-status">{REVIEW_VITALITY[hotNode.vitality]}</span>
            ) : null}
            <span className="rings-card-hops">{hotNode.depth} hop{hotNode.depth > 1 ? "s" : ""}</span>
          </div>
          <div
            className="rings-card-title"
            data-struck={hotNode.vitality === "superseded" || undefined}
          >
            {hotNode.title}
          </div>
          {parentNode ? (
            <div className="rings-card-via">
              {hotNode.outbound ? (
                <>{trunc(parentNode.title, 26)} <b>{hotNode.predicate?.replace(/_/g, " ")}</b> this</>
              ) : (
                <>this <b>{hotNode.predicate?.replace(/_/g, " ")}</b> {trunc(parentNode.title, 26)}</>
              )}
            </div>
          ) : null}
          <div className="rings-card-hint">{front === hotNode.id ? "Press again to centre on it" : "Press to bring it round"}</div>
        </div>
      ) : hotIsland && !live ? (
        <div
          className="rings-card"
          style={{
            left: Math.min(width - 252, Math.max(10, hotIsland.x + (hotIsland.x > width / 2 ? -256 : 20))),
            top: Math.min(height - 216, Math.max(10, hotIsland.y < geo.cy ? hotIsland.y + 22 : hotIsland.y - 134)),
          }}
        >
          <div className="rings-card-type">
            <span className="rings-card-swatch" style={{ background: typeColor(hotIsland.type, dark) }} aria-hidden />
            <span>{hotIsland.type}</span>
            {hotIsland.vitality && REVIEW_VITALITY[hotIsland.vitality] ? (
              <span className="rings-card-status">{REVIEW_VITALITY[hotIsland.vitality]}</span>
            ) : null}
            <span className="rings-card-hops">{hotIsland.clusterSize >= 2 ? "Island" : "Orphan"}</span>
          </div>
          <div
            className="rings-card-title"
            data-struck={hotIsland.vitality === "superseded" || undefined}
          >
            {hotIsland.title}
          </div>
          <div className="rings-card-via">
            {hotIsland.clusterSize >= 2
              ? `Island · ${hotIsland.clusterSize} connected notes`
              : "Unlinked orphan"}
          </div>
          <div className="rings-card-hint">Press to centre on it</div>
        </div>
      ) : null}

      <div className="rings-ctl" role="group" aria-label="Rings controls">
        <div className="rings-ctl-top">
          {legs.length > 1 ? (
            <>
              <div className="rings-ctl-nav">
                <button type="button" className="rings-ctl-btn" onClick={() => step(-1)} aria-label="Previous note">
                  <ChevronLeft size={15} strokeWidth={2.2} />
                </button>
                <button type="button" className="rings-ctl-btn" data-main onClick={togglePlay} aria-label={playing ? "Pause tour" : "Play tour"}>
                  {playing ? <Pause size={12} strokeWidth={2.4} fill="currentColor" /> : <Play size={12} strokeWidth={2.4} fill="currentColor" />}
                </button>
                <button type="button" className="rings-ctl-btn" onClick={() => step(1)} aria-label="Next note">
                  <ChevronRight size={15} strokeWidth={2.2} />
                </button>
              </div>
              <div className="rings-ctl-body">
                <div className="rings-ctl-title" aria-live="polite">
                  {frontNode ? (
                    <><span className="rings-ctl-n">{String(leg + 1).padStart(2, "0")}</span>{trunc(frontNode.title, 30)}</>
                  ) : chatFocusNode && chatFocusHighlight ? (
                    <><span className="rings-ctl-n">{CHAT_STATE_SHORT[chatFocusHighlight.state]}</span>{trunc(chatFocusNode.title, 30)}</>
                  ) : (
                    <span className="rings-ctl-hint">Drag to turn · press a note</span>
                  )}
                </div>
                <div className="rings-legs">
                  {legs.map((id, k) => (
                    <button
                      key={id}
                      type="button"
                      className="rings-leg"
                      data-done={(leg >= 0 && k < leg) || undefined}
                      data-on={k === leg || undefined}
                      data-run={(playing && k === leg) || undefined}
                      style={{ "--leg-ms": `${LEG_MS}ms` } as CSSProperties}
                      aria-label={geo.placed.get(id)!.title}
                      onClick={() => { setPlaying(false); bringRound(id); }}
                    />
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="rings-ctl-body rings-ctl-body-solo">
              <div className="rings-ctl-title">
                <span className="rings-ctl-hint">{trunc(geo.placed.get(centre)!.title, 32)}</span>
              </div>
            </div>
          )}

          <div className="rings-seg" role="radiogroup" aria-label="Ring depth">
            {([1, 2] as Hops[]).map((h) => {
              const on = hops === h;
              return (
                <button
                  key={h}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-on={on || undefined}
                  onClick={() => pickHops(h)}
                >
                  {on ? (
                    <motion.span
                      layoutId={`${uid}-hops-pill`}
                      className="rings-seg-pill"
                      transition={still ? { duration: 0 } : SETTLE}
                    />
                  ) : null}
                  <span className="rings-seg-label">{h === 1 ? "Near" : "All"}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="rings-legend" aria-label="Visible ring counts">
          <span className="rings-stat">
            <svg className="rings-key" width={11} height={11} viewBox="0 0 12 12" aria-hidden>
              <circle className="rings-key-solid" cx={6} cy={6} r={4.5} />
              <circle className="rings-key-dot" cx={6} cy={6} r={2} />
            </svg>
            <span>1-hop</span>
            <RollingFig value={hop1Count} reducedMotion={still} />
          </span>
          <span className="rings-sep" aria-hidden>·</span>
          <span className="rings-stat">
            <span>2-hop</span>
            <RollingFig value={hop2Count} reducedMotion={still} />
          </span>
          <span className="rings-sep" aria-hidden>·</span>
          <span className="rings-stat" data-review={reviewCount > 0 || undefined}>
            <svg className="rings-key" width={11} height={11} viewBox="0 0 12 12" aria-hidden>
              <circle className="rings-key-review" cx={6} cy={6} r={4.5} />
              <circle className="rings-key-dot-review" cx={6} cy={6} r={2} />
            </svg>
            <span>Review</span>
            <RollingFig value={reviewCount} reducedMotion={still} />
          </span>
          {islandsCount > 0 ? (
            <>
              <span className="rings-sep" aria-hidden>·</span>
              <span className="rings-stat">
                <svg className="rings-key" width={11} height={11} viewBox="0 0 12 12" aria-hidden>
                  <circle className="rings-key-island" cx={6} cy={6} r={4.5} />
                  <circle className="rings-key-dot" cx={6} cy={6} r={1.8} />
                </svg>
                <span>Islands</span>
                <RollingFig value={islandsCount} reducedMotion={still} />
              </span>
            </>
          ) : null}
          {geo.hidden1 + geo.hidden2 + geo.beyond > 0 ? (
            <span
              className="rings-overflow"
              title={`${geo.hidden1 + geo.hidden2} more within 2 hops, ${geo.beyond} further${geo.hiddenIslands > 0 ? ` (incl. ${geo.hiddenIslands} more islands)` : ""}`}
            >
              +{geo.hidden1 + geo.hidden2 + geo.beyond} more
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
