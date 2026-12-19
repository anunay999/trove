import {
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from "react";
import { AnimatePresence, motion } from "motion/react";
import { Maximize2, Minus, Plus } from "lucide-react";
import type { GraphSnapshot, NodeType, VitalityState } from "@/lib/api";
import { typeColor } from "@/lib/viz";
import {
  highlightInk,
  usePrefersReducedMotion,
  type ChatHighlightState,
  type ChatHighlights,
} from "@/lib/graphChatState";
import { playTick } from "@/components/bencho/sounds";
import "./rings.css";

/**
 * Unified Memory Graph: Organic Obsidian Force Graph → Smooth Orbital Ring Morph on Click.
 *
 * 60fps rendering architecture:
 * - Fast capped initial layout (<= 65 ticks) + incremental local relaxation (20 ticks
 *   on newly injected nodes only, pinning all existing resting coordinates with zero jump).
 * - Imperative 60fps camera (`camGroupRef` + floating overlay refs) with zero React
 *   re-renders during drag-pan, wheel zoom, or smooth camera glides (~120ms settle commit).
 * - Memoized static background layer (`StaticBgEdges` + `StaticBgNodes`) inside a single
 *   receding `<g>` wrapper, paired with an imperative 460ms Ring Morph on the small
 *   Ring 0/1/2 foreground subset (zero background re-renders, single React commit at t=1).
 * - Zero `<feGaussianBlur>` SVG filters; capped SMIL `<animateMotion>` beads (<= 4 ring,
 *   <= 8 chat) paused while panning or morphing.
 * - Purely local canvas hover + honest corpus totals & `+N` unloaded link indicators.
 */

export type RingsHandle = {
  fit: () => void;
  fitNodes: (nodeIds: string[]) => void;
};

export type RingsTotals = {
  nodes: number;
  edges: number;
  review: number;
  orphans: number;
  byType?: Record<string, number>;
};

type RawGraphNode = GraphSnapshot["nodes"][number] & { degree?: number };
type RawGraphEdge = GraphSnapshot["edges"][number] & { expiredAt?: string | null };
type RawGraphSnapshot = GraphSnapshot & { totals?: RingsTotals };

type NodeHealth = "active" | "review";

type Bounds = {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
};

type Camera = {
  tx: number;
  ty: number;
  k: number;
};

type Point = {
  x: number;
  y: number;
};

type AdjEntry = {
  id: string;
  predicate: string;
  outbound: boolean;
};

type ObsidianNode = {
  id: string;
  title: string;
  type: NodeType;
  vitality?: VitalityState;
  health: NodeHealth;
  /** Number of edges currently loaded in the snapshot. */
  degree: number;
  /** Exact global active degree reported by server (falls back to loaded degree). */
  globalDegree: number;
  /** Number of unloaded links (`Math.max(0, globalDegree - degree)`). */
  unloadedLinks: number;
  accessCount: number;
  clusterId: number;
  isHub: boolean;
  isFeaturedHub: boolean;
  isOrphan: boolean;
  restX: number;
  restY: number;
  restR: number;
};

type ObsidianEdge = {
  key: string;
  from: string;
  to: string;
  predicate: string;
  health: NodeHealth;
  bridge: boolean;
};

type ClusterLabelInfo = {
  clusterId: number;
  hubId: string;
  title: string;
  count: number;
  x: number;
  y: number;
  health: NodeHealth;
};

type ObsidianLayout = {
  nodes: ObsidianNode[];
  byId: Map<string, ObsidianNode>;
  edges: ObsidianEdge[];
  adjacent: Map<string, AdjEntry[]>;
  clusterLabels: ClusterLabelInfo[];
  restBounds: Bounds;
  reviewCount: number;
  isIncremental: boolean;
};

type ActiveRingEdge = {
  key: string;
  from: string;
  to: string;
  predicate: string;
  hop: 1 | 2 | "chord";
  health: NodeHealth;
  bend: number;
  pulse: boolean;
};

type RingMorphLayout = {
  focusId: string;
  r1: number;
  r2: number;
  hasRing2: boolean;
  guideGapAngle: number;
  ringOf: Map<string, 0 | 1 | 2>;
  ringNodeIds: string[];
  angleOf: Map<string, number>;
  parentOf: Map<string, { parentId: string; predicate: string; outbound: boolean }>;
  targetPos: Map<string, Point>;
  activeEdges: ActiveRingEdge[];
  activeEdgeKeys: Set<string>;
  activeEdgeByKey: Map<string, ActiveRingEdge>;
  pulsedEdges: ActiveRingEdge[];
  pulsedNodeIds: Set<string>;
  ring1Count: number;
  ring2Count: number;
  focusBounds: Bounds;
};

type QuadNode = {
  cx: number;
  cy: number;
  half: number;
  mass: number;
  mx: number;
  my: number;
  bodyIdx: number;
  children: (QuadNode | null)[] | null;
};

const TAU = Math.PI * 2;
const MORPH_MS = 460;
const EXPAND_MORPH_MS = 320;
const CAM_COMMIT_DEBOUNCE_MS = 120;
const LIVE_PULSE_DURATION_MS = 2200;
const CHAT_HOP_PULSE_MS = 1400;
const CHAT_PAN_INTERVAL_MS = 420;
const MAX_RING_SMIL_BEADS = 4;
const MAX_CHAT_SMIL_BEADS = 8;
const DEFAULT_MIN_ZOOM = 0.22;
const MAX_ZOOM = 3.6;

const OUT = [0.22, 1, 0.36, 1] as const;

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

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function easeOutCubic(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

/** Deterministic 32-bit FNV-1a hash from string. */
function hash32(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic [0, 1) value from string. */
function hash01(input: string): number {
  return hash32(input) / 4294967296;
}

function healthOf(vitality?: VitalityState): NodeHealth {
  if (vitality === "fading" || vitality === "contested" || vitality === "superseded") {
    return "review";
  }
  return "active";
}

function trunc(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function quadCurvePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bend: number,
): { d: string; dRev: string } {
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const cx = mx - dy * bend;
  const cy = my + dx * bend;
  return {
    d: `M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`,
    dRev: `M${x2.toFixed(1)},${y2.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`,
  };
}

/**
 * Circular minimum-separation relaxation so no two nodes on the same ring
 * overlap, while strictly preserving their cyclic order.
 */
function relaxRingAngles(angles: number[], minGap: number): number[] {
  const n = angles.length;
  if (n <= 1 || minGap <= 0) return angles;
  const maxFeasibleGap = (TAU / n) * 0.92;
  const gap = Math.min(minGap, maxFeasibleGap);
  const out = [...angles];

  for (let i = 1; i < n; i++) {
    while (out[i]! < out[i - 1]!) out[i]! += TAU;
  }

  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const a = out[i]!;
      const b = next === 0 ? out[0]! + TAU : out[next]!;
      const diff = b - a;
      if (diff < gap) {
        const push = (gap - diff) * 0.5;
        out[i] = a - push;
        if (next === 0) out[0] = out[0]! + push;
        else out[next] = b + push;
        moved = true;
      }
    }
    if (!moved) break;
  }

  return out;
}

/** Fast deterministic Barnes-Hut quadtree for O(N log N) repulsion on large graphs. */
function makeQuadNode(cx: number, cy: number, half: number): QuadNode {
  return { cx, cy, half, mass: 0, mx: 0, my: 0, bodyIdx: -1, children: null };
}

function quadInsert(
  node: QuadNode,
  idx: number,
  px: number,
  py: number,
  xs: Float64Array,
  ys: Float64Array,
  depth: number,
): void {
  if (node.mass === 0) {
    node.mass = 1;
    node.mx = px;
    node.my = py;
    node.bodyIdx = idx;
    return;
  }

  if (depth >= 12) {
    const m = node.mass + 1;
    node.mx = (node.mx * node.mass + px) / m;
    node.my = (node.my * node.mass + py) / m;
    node.mass = m;
    return;
  }

  if (!node.children) {
    node.children = [null, null, null, null];
    const oldIdx = node.bodyIdx;
    node.bodyIdx = -1;
    if (oldIdx >= 0) {
      const ox = xs[oldIdx]!;
      const oy = ys[oldIdx]!;
      const q = (ox >= node.cx ? 1 : 0) + (oy >= node.cy ? 2 : 0);
      const nh = node.half * 0.5;
      const ncx = node.cx + (q & 1 ? nh : -nh);
      const ncy = node.cy + (q & 2 ? nh : -nh);
      node.children[q] = makeQuadNode(ncx, ncy, nh);
      quadInsert(node.children[q]!, oldIdx, ox, oy, xs, ys, depth + 1);
    }
  }

  const m = node.mass + 1;
  node.mx = (node.mx * node.mass + px) / m;
  node.my = (node.my * node.mass + py) / m;
  node.mass = m;

  const q = (px >= node.cx ? 1 : 0) + (py >= node.cy ? 2 : 0);
  if (!node.children[q]) {
    const nh = node.half * 0.5;
    const ncx = node.cx + (q & 1 ? nh : -nh);
    const ncy = node.cy + (q & 2 ? nh : -nh);
    node.children[q] = makeQuadNode(ncx, ncy, nh);
  }
  quadInsert(node.children[q]!, idx, px, py, xs, ys, depth + 1);
}

function quadRepel(
  node: QuadNode,
  idx: number,
  px: number,
  py: number,
  alpha: number,
  repStrength: number,
  vx: Float64Array,
  vy: Float64Array,
): void {
  if (node.mass === 0) return;
  if (node.bodyIdx === idx && !node.children) return;

  const dx = node.mx - px;
  const dy = node.my - py;
  const d2 = dx * dx + dy * dy + 1;
  const d = Math.sqrt(d2);

  if (!node.children || (node.half * 2) / d < 0.82) {
    const f = ((repStrength * node.mass) / d2) * alpha;
    vx[idx]! -= (dx / d) * f;
    vy[idx]! -= (dy / d) * f;
    if (!node.children && d < 36) {
      const push = ((36 - d) / 36) * 1.35 * alpha;
      vx[idx]! -= (dx / d) * push;
      vy[idx]! -= (dy / d) * push;
    }
    return;
  }

  for (let q = 0; q < 4; q++) {
    const child = node.children[q];
    if (child) quadRepel(child, idx, px, py, alpha, repStrength, vx, vy);
  }
}

/**
 * Deterministic organic Obsidian force-directed layout with incremental pinning.
 *
 * - Fresh graph (initial load or scope switch with 0 overlap): capped <= 65 ticks (< 4ms on ~180 nodes).
 * - Dynamic injection (overlap > 0 with `pinnedPositions`): every existing node stays pinned at its
 *   exact `(restX, restY)`, new nodes seed beside their already-placed neighbors (or calm outer slots
 *   for disconnected components/orphans), and relax for 20 fast local ticks (< 2ms, zero galaxy jump).
 */
function computeObsidianLayout(
  snapshot: GraphSnapshot,
  pinnedPositions: ReadonlyMap<string, Point>,
): ObsidianLayout {
  const rawNodes = snapshot.nodes as RawGraphNode[];
  if (rawNodes.length === 0) {
    return {
      nodes: [],
      byId: new Map(),
      edges: [],
      adjacent: new Map(),
      clusterLabels: [],
      restBounds: { minX: -160, maxX: 160, minY: -160, maxY: 160 },
      reviewCount: 0,
      isIncremental: false,
    };
  }

  const rawById = new Map<string, RawGraphNode>();
  let overlapCount = 0;
  for (const n of rawNodes) {
    rawById.set(n.id, n);
    if (pinnedPositions.has(n.id)) overlapCount++;
  }
  const isIncremental = pinnedPositions.size > 0 && overlapCount > 0;

  const adjacent = new Map<string, AdjEntry[]>();
  const addAdj = (from: string, to: string, predicate: string, outbound: boolean) => {
    let list = adjacent.get(from);
    if (!list) {
      list = [];
      adjacent.set(from, list);
    }
    list.push({ id: to, predicate, outbound });
  };

  // Deduplicate undirected non-expired edges.
  const seenPairs = new Set<string>();
  const rawEdges: Array<{ key: string; from: string; to: string; predicate: string }> = [];
  for (const rawEdge of snapshot.edges as RawGraphEdge[]) {
    if (rawEdge.expiredAt || rawEdge.fromNodeId === rawEdge.toNodeId) continue;
    if (!rawById.has(rawEdge.fromNodeId) || !rawById.has(rawEdge.toNodeId)) continue;
    const key =
      rawEdge.fromNodeId < rawEdge.toNodeId
        ? `${rawEdge.fromNodeId}|${rawEdge.toNodeId}`
        : `${rawEdge.toNodeId}|${rawEdge.fromNodeId}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    rawEdges.push({
      key,
      from: rawEdge.fromNodeId,
      to: rawEdge.toNodeId,
      predicate: rawEdge.predicate,
    });
    addAdj(rawEdge.fromNodeId, rawEdge.toNodeId, rawEdge.predicate, true);
    addAdj(rawEdge.toNodeId, rawEdge.fromNodeId, rawEdge.predicate, false);
  }

  const loadedDegreeOf = (id: string) => adjacent.get(id)?.length ?? 0;
  const globalDegreeOf = (id: string) => {
    const loaded = loadedDegreeOf(id);
    const reported = rawById.get(id)?.degree;
    return typeof reported === "number" && reported > loaded ? reported : loaded;
  };
  const sortByImportance = (a: string, b: string) => {
    const degDiff = globalDegreeOf(b) - globalDegreeOf(a);
    if (degDiff !== 0) return degDiff;
    const loadedDiff = loadedDegreeOf(b) - loadedDegreeOf(a);
    if (loadedDiff !== 0) return loadedDiff;
    const na = rawById.get(a)!;
    const nb = rawById.get(b)!;
    if (nb.accessCount !== na.accessCount) return nb.accessCount - na.accessCount;
    return na.title.localeCompare(nb.title) || a.localeCompare(b);
  };

  // 1. Partition into connected components (loaded degree >= 1) and 0-loaded-degree orphans.
  const visited = new Set<string>();
  const multiComponents: string[][] = [];
  const orphanIds: string[] = [];

  for (const node of rawNodes) {
    if (visited.has(node.id)) continue;
    if (loadedDegreeOf(node.id) === 0) {
      visited.add(node.id);
      orphanIds.push(node.id);
      continue;
    }
    const comp: string[] = [];
    const queue: string[] = [node.id];
    visited.add(node.id);
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head]!;
      comp.push(cur);
      for (const next of adjacent.get(cur) ?? []) {
        if (visited.has(next.id)) continue;
        visited.add(next.id);
        queue.push(next.id);
      }
    }
    comp.sort(sortByImportance);
    multiComponents.push(comp);
  }

  multiComponents.sort(
    (a, b) => b.length - a.length || sortByImportance(a[0]!, b[0]!),
  );
  orphanIds.sort(sortByImportance);

  // 2. Assign organic topic clusters (splitting large connected components around separated hubs).
  type ClusterMeta = {
    id: number;
    hubId: string;
    members: string[];
    cx: number;
    cy: number;
    featured: boolean;
  };
  const clusters: ClusterMeta[] = [];
  const clusterOf = new Map<string, number>();

  for (const comp of multiComponents) {
    if (comp.length <= 14) {
      const cid = clusters.length;
      clusters.push({
        id: cid,
        hubId: comp[0]!,
        members: [...comp],
        cx: 0,
        cy: 0,
        featured: false,
      });
      for (const id of comp) clusterOf.set(id, cid);
    } else {
      const targetK = clamp(Math.round(Math.sqrt(comp.length / 4.2)), 2, 6);
      const seeds: string[] = [];
      const blocked = new Set<string>();

      for (const candidate of comp) {
        if (seeds.length >= targetK) break;
        if (blocked.has(candidate)) continue;
        seeds.push(candidate);
        blocked.add(candidate);
        for (const nbr of adjacent.get(candidate) ?? []) {
          blocked.add(nbr.id);
        }
      }
      if (seeds.length === 0) seeds.push(comp[0]!);

      const seedClusterIds = seeds.map((hubId) => {
        const cid = clusters.length;
        clusters.push({
          id: cid,
          hubId,
          members: [hubId],
          cx: 0,
          cy: 0,
          featured: false,
        });
        clusterOf.set(hubId, cid);
        return cid;
      });

      const q: Array<{ id: string; cid: number }> = seeds.map((id, i) => ({
        id,
        cid: seedClusterIds[i]!,
      }));
      for (let head = 0; head < q.length; head++) {
        const { id, cid } = q[head]!;
        const nbrs = [...(adjacent.get(id) ?? [])].sort((a, b) => sortByImportance(a.id, b.id));
        for (const nbr of nbrs) {
          if (clusterOf.has(nbr.id)) continue;
          clusterOf.set(nbr.id, cid);
          clusters[cid]!.members.push(nbr.id);
          q.push({ id: nbr.id, cid });
        }
      }
    }
  }

  // Mark top 4-6 largest clusters as featured hubs.
  const rankedClusters = [...clusters].sort(
    (a, b) => b.members.length - a.members.length || sortByImportance(a.hubId, b.hubId),
  );
  const maxFeatured = clusters.length <= 4 ? clusters.length : Math.min(6, clusters.length);
  const featuredSet = new Set<number>();
  for (let i = 0; i < rankedClusters.length && featuredSet.size < maxFeatured; i++) {
    const cl = rankedClusters[i]!;
    if (cl.members.length >= 2) {
      cl.featured = true;
      featuredSet.add(cl.id);
    }
  }

  // 3. Connected node arrays.
  const connectedIds: string[] = [];
  for (const cl of clusters) {
    for (const id of cl.members) connectedIds.push(id);
  }
  const connectedCount = connectedIds.length;
  const idxOf = new Map<string, number>();
  connectedIds.forEach((id, i) => idxOf.set(id, i));

  const xs = new Float64Array(connectedCount);
  const ys = new Float64Array(connectedCount);
  const vx = new Float64Array(connectedCount);
  const vy = new Float64Array(connectedCount);
  const isHubArr = new Uint8Array(connectedCount);
  const clusterArr = new Int32Array(connectedCount);

  for (let i = 0; i < connectedCount; i++) {
    const id = connectedIds[i]!;
    const cid = clusterOf.get(id) ?? 0;
    const cl = clusters[cid]!;
    isHubArr[i] = cl.hubId === id ? 1 : 0;
    clusterArr[i] = cid;
  }

  const simEdges: Array<{ a: number; b: number; bridge: boolean; touchesHub: boolean }> = [];
  for (const e of rawEdges) {
    const ai = idxOf.get(e.from);
    const bi = idxOf.get(e.to);
    if (ai === undefined || bi === undefined) continue;
    const bridge = clusterArr[ai] !== clusterArr[bi];
    simEdges.push({
      a: ai,
      b: bi,
      bridge,
      touchesHub: isHubArr[ai] === 1 || isHubArr[bi] === 1,
    });
  }

  let maxConnectedR = 0;

  if (!isIncremental) {
    // 4A. Full fresh layout (capped <= 65 ticks -> < 4ms on ~180 skeleton nodes).
    const baseSpread = Math.max(150, Math.sqrt(Math.max(12, connectedCount)) * 34);
    rankedClusters.forEach((cl, rank) => {
      if (rankedClusters.length === 1) {
        cl.cx = 0;
        cl.cy = 0;
      } else if (rank === 0 && rankedClusters.length >= 4) {
        cl.cx = -16;
        cl.cy = -10;
      } else if (rank < 7) {
        const slot = rankedClusters.length >= 4 ? rank - 1 : rank;
        const ringCount =
          rankedClusters.length >= 4
            ? Math.min(6, rankedClusters.length - 1)
            : rankedClusters.length;
        const ang =
          -Math.PI * 0.72 +
          (slot / Math.max(1, ringCount)) * TAU +
          (hash01(cl.hubId) - 0.5) * 0.18;
        const rad = baseSpread * (0.94 + (slot % 2) * 0.14);
        cl.cx = Math.cos(ang) * rad * 1.12;
        cl.cy = Math.sin(ang) * rad * 0.88;
      } else {
        const outerSlot = rank - 7;
        const ang = outerSlot * 2.3999632297 + hash01(cl.hubId) * 0.25;
        const rad = baseSpread * (1.42 + Math.sqrt(outerSlot + 1) * 0.28);
        cl.cx = Math.cos(ang) * rad * 1.1;
        cl.cy = Math.sin(ang) * rad * 0.9;
      }
    });

    for (let i = 0; i < connectedCount; i++) {
      const id = connectedIds[i]!;
      const cl = clusters[clusterArr[i]!]!;
      const isHub = isHubArr[i] === 1;
      const ang = hash01(`${id}:a`) * TAU;
      const dist = isHub
        ? 3
        : 28 + hash01(`${id}:r`) * Math.min(110, 26 + Math.sqrt(cl.members.length) * 18);
      xs[i] = cl.cx + Math.cos(ang) * dist;
      ys[i] = cl.cy + Math.sin(ang) * dist;
    }

    const ticks = connectedCount > 450 ? 58 : 65;
    const useQuadtree = connectedCount > 220;

    for (let iter = 0; iter < ticks; iter++) {
      const alpha = Math.max(0.05, 1 - iter / (ticks + 8));

      if (useQuadtree) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < connectedCount; i++) {
          const x = xs[i]!;
          const y = ys[i]!;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        const span = Math.max(maxX - minX, maxY - minY, 200) * 0.55 + 10;
        const root = makeQuadNode((minX + maxX) * 0.5, (minY + maxY) * 0.5, span);
        for (let i = 0; i < connectedCount; i++) {
          quadInsert(root, i, xs[i]!, ys[i]!, xs, ys, 0);
        }
        for (let i = 0; i < connectedCount; i++) {
          quadRepel(root, i, xs[i]!, ys[i]!, alpha, 1750, vx, vy);
        }
      } else {
        for (let i = 0; i < connectedCount; i++) {
          const ax = xs[i]!;
          const ay = ys[i]!;
          const ac = clusterArr[i]!;
          for (let j = i + 1; j < connectedCount; j++) {
            const dx = xs[j]! - ax;
            const dy = ys[j]! - ay;
            const d2 = dx * dx + dy * dy + 1;
            const d = Math.sqrt(d2);
            const same = ac === clusterArr[j]!;
            const rep = same ? 1650 : 2400;
            const f = (rep / d2) * alpha;
            let fx = (dx / d) * f;
            let fy = (dy / d) * f;
            const minSep = same ? 34 : 52;
            if (d < minSep) {
              const push = ((minSep - d) / minSep) * 1.48 * alpha;
              fx += (dx / d) * push;
              fy += (dy / d) * push;
            }
            vx[i]! -= fx;
            vy[i]! -= fy;
            vx[j]! += fx;
            vy[j]! += fy;
          }
        }
      }

      for (let i = 0; i < simEdges.length; i++) {
        const e = simEdges[i]!;
        const dx = xs[e.b]! - xs[e.a]!;
        const dy = ys[e.b]! - ys[e.a]!;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const ideal = e.bridge ? 195 : e.touchesHub ? 70 : 50;
        const k = e.bridge ? 0.012 : 0.062;
        const f = (d - ideal) * k * alpha;
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        vx[e.a]! += fx;
        vy[e.a]! += fy;
        vx[e.b]! -= fx;
        vy[e.b]! -= fy;
      }

      for (let i = 0; i < connectedCount; i++) {
        const cl = clusters[clusterArr[i]!]!;
        const g = isHubArr[i] === 1 ? 0.072 : 0.018;
        vx[i]! += (cl.cx - xs[i]!) * g * alpha;
        vy[i]! += (cl.cy - ys[i]!) * g * alpha;
        vx[i]! *= 0.80;
        vy[i]! *= 0.80;
        const speed = Math.hypot(vx[i]!, vy[i]!);
        if (speed > 42) {
          const s = 42 / speed;
          vx[i]! *= s;
          vy[i]! *= s;
        }
        xs[i]! += vx[i]!;
        ys[i]! += vy[i]!;
      }
    }

    // Recenter settled connected galaxy around (0, 0).
    let cMinX = Infinity;
    let cMaxX = -Infinity;
    let cMinY = Infinity;
    let cMaxY = -Infinity;
    for (let i = 0; i < connectedCount; i++) {
      const x = xs[i]!;
      const y = ys[i]!;
      if (x < cMinX) cMinX = x;
      if (x > cMaxX) cMaxX = x;
      if (y < cMinY) cMinY = y;
      if (y > cMaxY) cMaxY = y;
    }
    const shiftX = connectedCount > 0 ? (cMinX + cMaxX) * 0.5 : 0;
    const shiftY = connectedCount > 0 ? (cMinY + cMaxY) * 0.5 : 0;
    for (let i = 0; i < connectedCount; i++) {
      xs[i]! -= shiftX;
      ys[i]! -= shiftY;
      const r = Math.hypot(xs[i]!, ys[i]!);
      if (r > maxConnectedR) maxConnectedR = r;
    }
  } else {
    // 4B. Incremental layout: pin all existing nodes, seed new nodes beside placed neighbors,
    // and run 20 fast local relaxation ticks on new nodes ONLY (< 2ms, zero galaxy jump).
    const pinnedMask = new Uint8Array(connectedCount);
    const placedMask = new Uint8Array(connectedCount);
    const newIndices: number[] = [];
    const seedX = new Float64Array(connectedCount);
    const seedY = new Float64Array(connectedCount);
    let existingMaxR = 0;

    for (let i = 0; i < connectedCount; i++) {
      const id = connectedIds[i]!;
      const prev = pinnedPositions.get(id);
      if (prev) {
        pinnedMask[i] = 1;
        placedMask[i] = 1;
        xs[i] = prev.x;
        ys[i] = prev.y;
        seedX[i] = prev.x;
        seedY[i] = prev.y;
        const r = Math.hypot(prev.x, prev.y);
        if (r > existingMaxR) existingMaxR = r;
      } else {
        newIndices.push(i);
      }
    }

    // Seed newly injected connected nodes outward in BFS waves from already-placed neighbors.
    if (newIndices.length > 0) {
      let remaining = newIndices.length;
      for (let wave = 0; wave < 4 && remaining > 0; wave++) {
        let placedThisWave = 0;
        for (const ni of newIndices) {
          if (placedMask[ni] === 1) continue;
          const id = connectedIds[ni]!;
          let sumX = 0;
          let sumY = 0;
          let count = 0;
          for (const nbr of adjacent.get(id) ?? []) {
            const j = idxOf.get(nbr.id);
            if (j !== undefined && placedMask[j] === 1) {
              sumX += xs[j]!;
              sumY += ys[j]!;
              count++;
            }
          }
          if (count > 0) {
            const baseX = sumX / count;
            const baseY = sumY / count;
            const ang = hash01(`${id}:incA`) * TAU;
            const dist = 42 + hash01(`${id}:incR`) * 32;
            const sx = baseX + Math.cos(ang) * dist;
            const sy = baseY + Math.sin(ang) * dist;
            xs[ni] = sx;
            ys[ni] = sy;
            seedX[ni] = baseX;
            seedY[ni] = baseY;
            placedMask[ni] = 1;
            placedThisWave++;
            remaining--;
          }
        }
        if (placedThisWave === 0) break;
      }

      // Any remaining new nodes belong to a newly injected disconnected cluster (e.g. search hit).
      if (remaining > 0) {
        const outerCenterByCluster = new Map<number, Point>();
        let newCompSlot = 0;
        for (const ni of newIndices) {
          if (placedMask[ni] === 1) continue;
          const cid = clusterArr[ni]!;
          let center = outerCenterByCluster.get(cid);
          if (!center) {
            const cl = clusters[cid]!;
            const ang = hash01(`${cl.hubId}:outer`) * TAU + newCompSlot * 0.55;
            const rad = Math.max(185, existingMaxR + 88 + (newCompSlot % 3) * 26);
            center = { x: Math.cos(ang) * rad * 1.08, y: Math.sin(ang) * rad * 0.92 };
            outerCenterByCluster.set(cid, center);
            newCompSlot++;
          }
          const id = connectedIds[ni]!;
          const isHub = isHubArr[ni] === 1;
          const ang = hash01(`${id}:a`) * TAU;
          const dist = isHub ? 4 : 26 + hash01(`${id}:r`) * 48;
          xs[ni] = center.x + Math.cos(ang) * dist;
          ys[ni] = center.y + Math.sin(ang) * dist;
          seedX[ni] = center.x;
          seedY[ni] = center.y;
          placedMask[ni] = 1;
        }
      }

      // Edges incident to at least one newly injected node.
      const activeSimEdges = simEdges.filter(
        (e) => pinnedMask[e.a] === 0 || pinnedMask[e.b] === 0,
      );
      const localTicks = 20;
      const useQuadtree = newIndices.length * connectedCount > 55000;

      for (let iter = 0; iter < localTicks; iter++) {
        const alpha = Math.max(0.06, 1 - iter / (localTicks + 4));

        if (useQuadtree) {
          let minX = Infinity;
          let maxX = -Infinity;
          let minY = Infinity;
          let maxY = -Infinity;
          for (let i = 0; i < connectedCount; i++) {
            const x = xs[i]!;
            const y = ys[i]!;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
          const span = Math.max(maxX - minX, maxY - minY, 200) * 0.55 + 10;
          const root = makeQuadNode((minX + maxX) * 0.5, (minY + maxY) * 0.5, span);
          for (let i = 0; i < connectedCount; i++) {
            quadInsert(root, i, xs[i]!, ys[i]!, xs, ys, 0);
          }
          for (let k = 0; k < newIndices.length; k++) {
            const ni = newIndices[k]!;
            quadRepel(root, ni, xs[ni]!, ys[ni]!, alpha, 1550, vx, vy);
          }
        } else {
          for (let k = 0; k < newIndices.length; k++) {
            const ni = newIndices[k]!;
            const ax = xs[ni]!;
            const ay = ys[ni]!;
            const ac = clusterArr[ni]!;
            for (let j = 0; j < connectedCount; j++) {
              if (j === ni) continue;
              const dx = xs[j]! - ax;
              const dy = ys[j]! - ay;
              const d2 = dx * dx + dy * dy + 1;
              if (d2 > 90000) continue; // Local neighborhood cutoff (~300px)
              const d = Math.sqrt(d2);
              const same = ac === clusterArr[j]!;
              const rep = same ? 1450 : 2000;
              const f = (rep / d2) * alpha;
              let fx = (dx / d) * f;
              let fy = (dy / d) * f;
              const minSep = same ? 34 : 48;
              if (d < minSep) {
                const push = ((minSep - d) / minSep) * 1.45 * alpha;
                fx += (dx / d) * push;
                fy += (dy / d) * push;
              }
              vx[ni]! -= fx;
              vy[ni]! -= fy;
            }
          }
        }

        for (let i = 0; i < activeSimEdges.length; i++) {
          const e = activeSimEdges[i]!;
          const dx = xs[e.b]! - xs[e.a]!;
          const dy = ys[e.b]! - ys[e.a]!;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const ideal = e.bridge ? 160 : e.touchesHub ? 68 : 52;
          const k = e.bridge ? 0.014 : 0.065;
          const f = (d - ideal) * k * alpha;
          const fx = (dx / d) * f;
          const fy = (dy / d) * f;
          if (pinnedMask[e.a] === 0) {
            vx[e.a]! += fx;
            vy[e.a]! += fy;
          }
          if (pinnedMask[e.b] === 0) {
            vx[e.b]! -= fx;
            vy[e.b]! -= fy;
          }
        }

        for (let k = 0; k < newIndices.length; k++) {
          const ni = newIndices[k]!;
          vx[ni]! += (seedX[ni]! - xs[ni]!) * 0.024 * alpha;
          vy[ni]! += (seedY[ni]! - ys[ni]!) * 0.024 * alpha;
          vx[ni]! *= 0.78;
          vy[ni]! *= 0.78;
          const speed = Math.hypot(vx[ni]!, vy[ni]!);
          if (speed > 28) {
            const s = 28 / speed;
            vx[ni]! *= s;
            vy[ni]! *= s;
          }
          xs[ni]! += vx[ni]!;
          ys[ni]! += vy[ni]!;
        }
      }
    }

    for (let i = 0; i < connectedCount; i++) {
      const r = Math.hypot(xs[i]!, ys[i]!);
      if (r > maxConnectedR) maxConnectedR = r;
    }
  }

  // 5. Build ObsidianNode records for connected nodes + calm outer-perimeter orphans.
  const nodes: ObsidianNode[] = [];
  const byId = new Map<string, ObsidianNode>();
  let reviewCount = 0;

  for (let i = 0; i < connectedCount; i++) {
    const id = connectedIds[i]!;
    const raw = rawById.get(id)!;
    const cid = clusterArr[i]!;
    const isHub = isHubArr[i] === 1;
    const isFeaturedHub = isHub && featuredSet.has(cid);
    const loadedDeg = loadedDegreeOf(id);
    const globalDeg = globalDegreeOf(id);
    const unloadedLinks = Math.max(0, globalDeg - loadedDeg);
    const health = healthOf(raw.vitality);
    if (health === "review") reviewCount++;
    const restR = isFeaturedHub ? 4.8 : isHub ? 4.0 : Math.min(3.5, 2.0 + globalDeg * 0.2);
    const item: ObsidianNode = {
      id,
      title: raw.title,
      type: raw.type,
      vitality: raw.vitality,
      health,
      degree: loadedDeg,
      globalDegree: globalDeg,
      unloadedLinks,
      accessCount: raw.accessCount,
      clusterId: cid,
      isHub,
      isFeaturedHub,
      isOrphan: false,
      restX: xs[i]!,
      restY: ys[i]!,
      restR,
    };
    nodes.push(item);
    byId.set(id, item);
  }

  // Place 0-loaded-degree orphans gracefully along the calm outer perimeter (preserving pinned positions).
  if (orphanIds.length > 0) {
    const unpinnedOrphans: string[] = [];
    for (const id of orphanIds) {
      const pinned = isIncremental ? pinnedPositions.get(id) : undefined;
      if (pinned) {
        const raw = rawById.get(id)!;
        const globalDeg = globalDegreeOf(id);
        const health = healthOf(raw.vitality);
        if (health === "review") reviewCount++;
        const item: ObsidianNode = {
          id,
          title: raw.title,
          type: raw.type,
          vitality: raw.vitality,
          health,
          degree: 0,
          globalDegree: globalDeg,
          unloadedLinks: globalDeg,
          accessCount: raw.accessCount,
          clusterId: -1,
          isHub: false,
          isFeaturedHub: false,
          isOrphan: globalDeg === 0,
          restX: pinned.x,
          restY: pinned.y,
          restR: globalDeg > 0 ? 2.6 : 2.0,
        };
        nodes.push(item);
        byId.set(id, item);
      } else {
        unpinnedOrphans.push(id);
      }
    }

    if (unpinnedOrphans.length > 0) {
      let shellR = connectedCount > 0 ? Math.max(150, maxConnectedR + 68) : 120;
      let cursor = 0;
      let shellIdx = 0;
      while (cursor < unpinnedOrphans.length) {
        const circumference = TAU * shellR;
        const cap = Math.max(8, Math.floor(circumference / 34));
        const count = Math.min(cap, unpinnedOrphans.length - cursor);
        const startPhase = 0.22 + shellIdx * 0.41;

        for (let s = 0; s < count; s++) {
          const id = unpinnedOrphans[cursor + s]!;
          const raw = rawById.get(id)!;
          const globalDeg = globalDegreeOf(id);
          const health = healthOf(raw.vitality);
          if (health === "review") reviewCount++;
          const jitterA = (hash01(`${id}:oa`) - 0.5) * (TAU / Math.max(8, count)) * 0.34;
          const jitterR = (hash01(`${id}:or`) - 0.5) * 24;
          const ang = isIncremental
            ? hash01(`${id}:oa`) * TAU
            : startPhase + (s / count) * TAU + jitterA;
          const rx = (shellR + jitterR) * (connectedCount > 0 ? 1.08 : 1.0);
          const ry = (shellR + jitterR) * (connectedCount > 0 ? 0.94 : 1.0);
          const item: ObsidianNode = {
            id,
            title: raw.title,
            type: raw.type,
            vitality: raw.vitality,
            health,
            degree: 0,
            globalDegree: globalDeg,
            unloadedLinks: globalDeg,
            accessCount: raw.accessCount,
            clusterId: -1,
            isHub: false,
            isFeaturedHub: false,
            isOrphan: globalDeg === 0,
            restX: Math.cos(ang) * rx,
            restY: Math.sin(ang) * ry,
            restR: globalDeg > 0 ? 2.6 : 2.0,
          };
          nodes.push(item);
          byId.set(id, item);
        }
        cursor += count;
        shellIdx++;
        shellR += 36;
      }
    }
  }

  // 6. Quiet floating cluster labels for top 4-6 featured clusters at rest.
  const clusterLabels: ClusterLabelInfo[] = [];
  for (const cl of rankedClusters) {
    if (!cl.featured) continue;
    const hub = byId.get(cl.hubId);
    if (!hub) continue;
    let sumX = 0;
    let sumY = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const mId of cl.members) {
      const m = byId.get(mId);
      if (!m) continue;
      sumX += m.restX;
      sumY += m.restY;
      if (m.restY < minY) minY = m.restY;
      if (m.restY > maxY) maxY = m.restY;
    }
    const cx = sumX / Math.max(1, cl.members.length);
    const cy = sumY / Math.max(1, cl.members.length);
    const placeBelow = cy > 60 && maxY - cy < 160;
    const ly = placeBelow ? Math.min(cy + 135, maxY + 20) : Math.max(cy - 135, minY - 18);
    clusterLabels.push({
      clusterId: cl.id,
      hubId: hub.id,
      title: hub.title,
      count: cl.members.length,
      x: cx * 0.65 + hub.restX * 0.35,
      y: ly,
      health: hub.health,
    });
  }

  // 7. Build final ObsidianEdge list.
  const edges: ObsidianEdge[] = rawEdges.map((e) => {
    const a = byId.get(e.from)!;
    const b = byId.get(e.to)!;
    return {
      key: e.key,
      from: e.from,
      to: e.to,
      predicate: e.predicate,
      health: a.health === "review" || b.health === "review" ? "review" : "active",
      bridge: a.clusterId !== b.clusterId,
    };
  });

  // 8. Compute resting bounding box.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    const pad = n.restR + 54;
    if (n.restX - pad < minX) minX = n.restX - pad;
    if (n.restX + pad > maxX) maxX = n.restX + pad;
    if (n.restY - pad < minY) minY = n.restY - pad;
    if (n.restY + pad > maxY) maxY = n.restY + pad;
  }
  const restBounds: Bounds = Number.isFinite(minX)
    ? { minX, maxX, minY, maxY }
    : { minX: -160, maxX: 160, minY: -160, maxY: 160 };

  return {
    nodes,
    byId,
    edges,
    adjacent,
    clusterLabels,
    restBounds,
    reviewCount,
    isIncremental,
  };
}

/**
 * Compute smooth Orbital Ring Morph targets around `focusId` (Ring 0/1/2 subset only).
 * Precomputes `pulsedEdges` (capped <= 4), `pulsedNodeIds`, and `activeEdgeByKey` once
 * per focus change so rendering loops remain O(1).
 */
function computeRingMorph(obsidian: ObsidianLayout, focusId: string): RingMorphLayout | null {
  const centerNode = obsidian.byId.get(focusId);
  if (!centerNode) return null;

  const ringOf = new Map<string, 0 | 1 | 2>([[focusId, 0]]);
  const angleOf = new Map<string, number>([[focusId, 0]]);
  const parentOf = new Map<string, { parentId: string; predicate: string; outbound: boolean }>();
  const targetPos = new Map<string, Point>([[focusId, { x: 0, y: 0 }]]);

  // 1. Direct 1-hop neighbors, sorted by their natural Obsidian direction from centerNode.
  const r1Entries = [...(obsidian.adjacent.get(focusId) ?? [])];
  const r1Ids: string[] = [];
  const r1Seen = new Set<string>([focusId]);
  for (const entry of r1Entries) {
    if (r1Seen.has(entry.id)) continue;
    r1Seen.add(entry.id);
    r1Ids.push(entry.id);
    ringOf.set(entry.id, 1);
    parentOf.set(entry.id, {
      parentId: focusId,
      predicate: entry.predicate,
      outbound: entry.outbound,
    });
  }

  const naturalAngleFromCenter = (id: string) => {
    const n = obsidian.byId.get(id)!;
    const dx = n.restX - centerNode.restX;
    const dy = n.restY - centerNode.restY;
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return hash01(id) * TAU - Math.PI;
    return Math.atan2(dy, dx);
  };
  r1Ids.sort((a, b) => naturalAngleFromCenter(a) - naturalAngleFromCenter(b));

  // 2. Gather 2-hop neighbors grouped cleanly under their Ring 1 parent.
  const r2ByParent = new Map<string, string[]>();
  for (const id of r1Ids) r2ByParent.set(id, []);
  const r2Seen = new Set<string>([focusId, ...r1Ids]);
  const r2Ids: string[] = [];

  for (const pId of r1Ids) {
    const pNode = obsidian.byId.get(pId)!;
    const nbrs = [...(obsidian.adjacent.get(pId) ?? [])].sort((a, b) => {
      const na = obsidian.byId.get(a.id)!;
      const nb = obsidian.byId.get(b.id)!;
      return nb.globalDegree - na.globalDegree || na.title.localeCompare(nb.title);
    });
    for (const nbr of nbrs) {
      if (r2Seen.has(nbr.id)) continue;
      r2Seen.add(nbr.id);
      r2Ids.push(nbr.id);
      ringOf.set(nbr.id, 2);
      parentOf.set(nbr.id, {
        parentId: pId,
        predicate: nbr.predicate,
        outbound: nbr.outbound,
      });
      r2ByParent.get(pId)!.push(nbr.id);
    }
    const kids = r2ByParent.get(pId)!;
    kids.sort((a, b) => {
      const na = obsidian.byId.get(a)!;
      const nb = obsidian.byId.get(b)!;
      const aa = Math.atan2(na.restY - pNode.restY, na.restX - pNode.restX);
      const ab = Math.atan2(nb.restY - pNode.restY, nb.restX - pNode.restX);
      return aa - ab;
    });
  }

  // 3. Dynamic concentric radii so 100% of 1-hop & 2-hop neighbors sit cleanly with zero overlap.
  const r1 = Math.max(146, (r1Ids.length * 46) / TAU);
  const r2 = r2Ids.length > 0 ? Math.max(r1 + 128, (r2Ids.length * 32) / TAU) : r1 + 124;

  // 4. Weighted non-crossing sector assignment on Ring 1 & Ring 2.
  const sectorSpan = new Map<string, number>();
  if (r1Ids.length > 0) {
    const weights = r1Ids.map((id) => 0.72 + (r2ByParent.get(id)?.length ?? 0) * 0.62);
    const totalW = weights.reduce((s, w) => s + w, 0);
    const startAngle =
      naturalAngleFromCenter(r1Ids[0]!) - (weights[0]! / Math.max(1e-6, totalW)) * Math.PI;

    let cursor = startAngle;
    const rawR1Angles: number[] = [];
    r1Ids.forEach((id, i) => {
      const span = (weights[i]! / Math.max(1e-6, totalW)) * TAU;
      sectorSpan.set(id, span);
      rawR1Angles.push(cursor + span * 0.5);
      cursor += span;
    });

    const relaxedR1 = relaxRingAngles(rawR1Angles, 42 / Math.max(1, r1));
    r1Ids.forEach((id, i) => {
      const ang = relaxedR1[i]!;
      angleOf.set(id, ang);
      targetPos.set(id, {
        x: Math.cos(ang) * r1,
        y: Math.sin(ang) * r1,
      });
    });

    const r2Ordered: Array<{ id: string; ang: number }> = [];
    for (const pId of r1Ids) {
      const kids = r2ByParent.get(pId) ?? [];
      if (kids.length === 0) continue;
      const pAng = angleOf.get(pId) ?? 0;
      const span = Math.min(sectorSpan.get(pId) ?? 0.6, Math.max(0.36, kids.length * 0.28));
      kids.forEach((cid, idx) => {
        const offset =
          kids.length === 1 ? 0 : (idx / (kids.length - 1) - 0.5) * span * 0.84;
        r2Ordered.push({ id: cid, ang: pAng + offset });
      });
    }

    if (r2Ordered.length > 0) {
      const relaxedR2 = relaxRingAngles(
        r2Ordered.map((item) => item.ang),
        30 / Math.max(1, r2),
      );
      r2Ordered.forEach((item, i) => {
        const ang = relaxedR2[i]!;
        angleOf.set(item.id, ang);
        targetPos.set(item.id, {
          x: Math.cos(ang) * r2,
          y: Math.sin(ang) * r2,
        });
      });
    }
  }

  // 5. Find a clean unobstructed angle for the `1-HOP` / `2-HOP` micro-markers.
  let guideGapAngle = -2.14;
  if (r1Ids.length >= 2) {
    const sorted = r1Ids
      .map((id) => {
        let a = angleOf.get(id) ?? 0;
        while (a <= -Math.PI) a += TAU;
        while (a > Math.PI) a -= TAU;
        return a;
      })
      .sort((a, b) => a - b);
    let bestScore = -Infinity;
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i]!;
      const b = i + 1 < sorted.length ? sorted[i + 1]! : sorted[0]! + TAU;
      const gap = b - a;
      const mid = a + gap * 0.5;
      const pref = 1 - Math.min(1, Math.abs(Math.sin((mid + 2.14) * 0.5)));
      const score = gap + pref * 0.45;
      if (score > bestScore) {
        bestScore = score;
        guideGapAngle = mid;
      }
    }
  } else if (r1Ids.length === 1) {
    guideGapAngle = (angleOf.get(r1Ids[0]!) ?? 0) + Math.PI * 0.65;
  }

  // 6. Build active curved Bezier edges & precomputed lookup maps inside the focused neighborhood.
  const activeEdges: ActiveRingEdge[] = [];
  const activeEdgeKeys = new Set<string>();
  const activeEdgeByKey = new Map<string, ActiveRingEdge>();

  const healthyR1Ranked = r1Ids
    .filter((id) => obsidian.byId.get(id)?.health === "active")
    .sort((a, b) => {
      const na = obsidian.byId.get(a)!;
      const nb = obsidian.byId.get(b)!;
      const aScore =
        (na.vitality === "thriving" ? 12 : 0) +
        na.globalDegree +
        na.accessCount * 0.5 +
        (r2ByParent.get(a)?.length ?? 0);
      const bScore =
        (nb.vitality === "thriving" ? 12 : 0) +
        nb.globalDegree +
        nb.accessCount * 0.5 +
        (r2ByParent.get(b)?.length ?? 0);
      return bScore - aScore || na.title.localeCompare(nb.title);
    });

  // Select up to MAX_RING_SMIL_BEADS (<= 4) highest-signal live edges for pulsing.
  const hasTopR2 =
    healthyR1Ranked.length > 0 && (r2ByParent.get(healthyR1Ranked[0]!)?.length ?? 0) > 0;
  const r1PulseBudget = hasTopR2 ? Math.min(3, MAX_RING_SMIL_BEADS - 1) : MAX_RING_SMIL_BEADS;
  const pulsedR1 = new Set(healthyR1Ranked.slice(0, r1PulseBudget));
  const topR2Parent = hasTopR2 ? healthyR1Ranked[0]! : null;

  const r1IndexMap = new Map<string, number>();
  r1Ids.forEach((id, i) => r1IndexMap.set(id, i));

  const pulsedEdges: ActiveRingEdge[] = [];
  const pulsedNodeIds = new Set<string>();

  for (const edge of obsidian.edges) {
    const rA = ringOf.get(edge.from);
    const rB = ringOf.get(edge.to);
    if (rA === undefined || rB === undefined) continue;

    let ae: ActiveRingEdge;
    if (rA === 0 || rB === 0) {
      const childId = rA === 0 ? edge.to : edge.from;
      const idx = r1IndexMap.get(childId) ?? 0;
      const shouldPulse =
        edge.health === "active" &&
        pulsedR1.has(childId) &&
        pulsedEdges.length < MAX_RING_SMIL_BEADS;
      ae = {
        key: edge.key,
        from: focusId,
        to: childId,
        predicate: edge.predicate,
        hop: 1,
        health: edge.health,
        bend: idx % 2 === 0 ? 0.13 : -0.11,
        pulse: shouldPulse,
      };
    } else if (
      (rA === 1 && rB === 2 && parentOf.get(edge.to)?.parentId === edge.from) ||
      (rB === 1 && rA === 2 && parentOf.get(edge.from)?.parentId === edge.to)
    ) {
      const pId = rA === 1 ? edge.from : edge.to;
      const cId = rA === 1 ? edge.to : edge.from;
      const siblings = r2ByParent.get(pId) ?? [];
      const sIdx = siblings.indexOf(cId);
      const shouldPulse =
        edge.health === "active" &&
        pId === topR2Parent &&
        sIdx === 0 &&
        pulsedEdges.length < MAX_RING_SMIL_BEADS;
      ae = {
        key: edge.key,
        from: pId,
        to: cId,
        predicate: edge.predicate,
        hop: 2,
        health: edge.health,
        bend: sIdx % 2 === 0 ? 0.11 : -0.1,
        pulse: shouldPulse,
      };
    } else {
      ae = {
        key: edge.key,
        from: edge.from,
        to: edge.to,
        predicate: edge.predicate,
        hop: "chord",
        health: edge.health,
        bend: 0.14,
        pulse: false,
      };
    }

    activeEdgeKeys.add(ae.key);
    activeEdgeByKey.set(ae.key, ae);
    activeEdges.push(ae);
    if (ae.pulse) {
      pulsedEdges.push(ae);
      pulsedNodeIds.add(ae.from);
      pulsedNodeIds.add(ae.to);
    }
  }

  const ringNodeIds = [focusId, ...r1Ids, ...r2Ids];
  const outerRingR = r2Ids.length > 0 ? r2 : r1;
  const pad = 96;
  const focusBounds: Bounds = {
    minX: -(outerRingR + pad),
    maxX: outerRingR + pad,
    minY: -(outerRingR + pad),
    maxY: outerRingR + pad,
  };

  return {
    focusId,
    r1,
    r2,
    hasRing2: r2Ids.length > 0,
    guideGapAngle,
    ringOf,
    ringNodeIds,
    angleOf,
    parentOf,
    targetPos,
    activeEdges,
    activeEdgeKeys,
    activeEdgeByKey,
    pulsedEdges,
    pulsedNodeIds,
    ring1Count: r1Ids.length,
    ring2Count: r2Ids.length,
    focusBounds,
  };
}

/** Memoized resting background edges (zero re-renders on hover, pan, zoom, morph, or chat hops). */
const StaticBgEdges = memo(function StaticBgEdges({
  edges,
  byId,
  ringOf,
  focusType,
  invScale,
}: {
  edges: ObsidianEdge[];
  byId: Map<string, ObsidianNode>;
  ringOf: Map<string, 0 | 1 | 2> | null;
  focusType: NodeType | null;
  invScale: number;
}) {
  const sw = Math.min(2.2, Math.max(0.65, 0.9 * invScale));
  const swBridge = Math.min(1.8, Math.max(0.55, 0.72 * invScale));

  return (
    <g
      className="rings-bg-links"
      style={
        {
          "--r-bg-sw": `${sw.toFixed(2)}px`,
          "--r-bg-sw-bridge": `${swBridge.toFixed(2)}px`,
        } as CSSProperties
      }
    >
      {edges.map((edge) => {
        if (ringOf && (ringOf.has(edge.from) || ringOf.has(edge.to))) return null;
        const a = byId.get(edge.from);
        const b = byId.get(edge.to);
        if (!a || !b) return null;
        const typeCold =
          focusType !== null && a.type !== focusType && b.type !== focusType;
        return (
          <line
            key={edge.key}
            x1={a.restX.toFixed(1)}
            y1={a.restY.toFixed(1)}
            x2={b.restX.toFixed(1)}
            y2={b.restY.toFixed(1)}
            className="rings-link"
            data-bridge={edge.bridge || undefined}
            data-status={edge.health}
            opacity={typeCold ? 0.22 : undefined}
          />
        );
      })}
    </g>
  );
});

/** Memoized resting background star-dots (zero re-renders on hover, pan, zoom, morph, or chat hops). */
const StaticBgNodes = memo(function StaticBgNodes({
  nodes,
  ringOf,
  dark,
  focusType,
  teamIds,
  uid,
  hitScale,
  onEnter,
  onLeave,
  onPress,
}: {
  nodes: ObsidianNode[];
  ringOf: Map<string, 0 | 1 | 2> | null;
  dark: boolean;
  focusType: NodeType | null;
  teamIds?: Set<string>;
  uid: string;
  hitScale: number;
  onEnter: (id: string) => void;
  onLeave: () => void;
  onPress: (id: string, event: React.SyntheticEvent) => void;
}) {
  return (
    <g className="rings-bg-nodes">
      {nodes.map((node) => {
        if (ringOf && ringOf.has(node.id)) return null;
        const isTypeMatch = focusType !== null && node.type === focusType;
        const typeDim = focusType !== null && !isTypeMatch;
        const isTeam = Boolean(teamIds?.has(node.id));
        const hitR = Math.max(node.restR + 8, 12 * hitScale);

        return (
          <g
            key={node.id}
            className="rings-node"
            transform={`translate(${node.restX.toFixed(2)}, ${node.restY.toFixed(2)})`}
            opacity={typeDim ? 0.18 : undefined}
            style={
              isTypeMatch
                ? ({ "--ring-type-color": typeColor(node.type, dark) } as CSSProperties)
                : undefined
            }
            data-ring={-1}
            data-status={node.health}
            data-hub={node.isFeaturedHub || undefined}
            data-orphan={node.isOrphan || undefined}
            data-type-match={isTypeMatch || undefined}
            tabIndex={0}
            role="button"
            aria-label={`${node.title}, ${node.type}`}
            onPointerEnter={() => onEnter(node.id)}
            onPointerLeave={onLeave}
            onFocus={() => onEnter(node.id)}
            onBlur={onLeave}
            onClick={(event) => onPress(node.id, event)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onPress(node.id, event);
              }
            }}
          >
            <g className="rings-mark">
              <circle className="rings-hit" r={hitR} />
              {node.isFeaturedHub && node.health === "active" ? (
                <>
                  <circle r={13} fill={`url(#${uid}-halo-emerald)`} />
                  <circle className="rings-hub-ring" r={node.restR + 3.6} />
                </>
              ) : null}
              {node.health === "review" ? (
                <circle className="rings-status-review" r={node.restR + 3.6} />
              ) : null}
              {isTypeMatch ? (
                <circle className="rings-type-ring" r={node.restR + 4.2} />
              ) : null}
              <circle
                className={
                  node.health === "review"
                    ? "rings-dot rings-dot-review"
                    : node.isFeaturedHub
                      ? "rings-dot rings-dot-emerald"
                      : node.isOrphan
                        ? "rings-dot rings-dot-orphan"
                        : node.globalDegree >= 3
                          ? "rings-dot rings-dot-bright"
                          : "rings-dot rings-dot-muted"
                }
                r={node.restR}
              />
              {isTeam ? <circle className="rings-team-ring" r={node.restR + 6.5} /> : null}
            </g>
          </g>
        );
      })}
    </g>
  );
});

/** A figure that rolls vertically a few px rather than snapping when counts change. */
function RollingFig({ value, reducedMotion }: { value: number; reducedMotion: boolean }) {
  const formatted = value.toLocaleString();
  if (reducedMotion) {
    return <b className="rings-fig-static">{formatted}</b>;
  }
  return (
    <b className="rings-fig">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          initial={{ y: 7, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: -7, opacity: 0 }}
          transition={{
            y: { duration: 0.22, ease: OUT },
            opacity: { duration: 0.16, ease: "easeOut" },
          }}
        >
          {formatted}
        </motion.span>
      </AnimatePresence>
    </b>
  );
}

export default function Rings({
  ref: forwardedRef,
  snapshot,
  totals,
  focusNodeId,
  width,
  height,
  dark,
  highlights,
  chatFocusId = null,
  hudOpen = false,
  externalHoverId = null,
  focusType = null,
  teamIds,
  livePulses,
  livePulseVersion: _livePulseVersion = 0,
  onHover: _onHover,
  onSelect,
}: {
  ref?: Ref<RingsHandle>;
  snapshot: GraphSnapshot;
  /** Optional full-corpus totals when `snapshot` is a capped skeleton. */
  totals?: RingsTotals;
  /** Focused node id (null = resting organic Obsidian graph; non-null = Orbital Ring morph). */
  focusNodeId: string | null;
  width: number;
  height: number;
  dark: boolean;
  highlights: ChatHighlights;
  /** Latest node visited by live GraphChat hop-by-hop traversal. */
  chatFocusId?: string | null;
  /** Whether the RetrievalHud popover is open. */
  hudOpen?: boolean;
  /** A node pointed at elsewhere (e.g. a citation in the chat). */
  externalHoverId?: string | null;
  /** Optional node type filter from GraphView: dims non-matching node types cleanly. */
  focusType?: NodeType | null;
  /** Optional set of team node IDs to wear a subtle emerald ring in `All` scope. */
  teamIds?: Set<string>;
  /** Live SSE timestamps by node id for subtle emerald ripples. */
  livePulses?: Map<string, number>;
  /** Monotonic version counter bumped whenever livePulses mutates. */
  livePulseVersion?: number;
  /** Kept optional for backwards compatibility; canvas hover stays purely local inside Rings. */
  onHover?: (id: string | null) => void;
  onSelect: (id: string | null) => void;
}) {
  const uid = useId();
  const still = usePrefersReducedMotion();
  const compact = width < 1040;
  const effectiveTotals = totals ?? (snapshot as RawGraphSnapshot).totals;

  // 1. Incremental deterministic Obsidian layout (existing nodes pinned across dynamic injections).
  const pinnedPositionsRef = useRef<Map<string, Point>>(new Map());
  const fullResetCounterRef = useRef(0);

  const layoutSig = useMemo(() => {
    const rawNodes = snapshot.nodes as RawGraphNode[];
    const nKey = rawNodes
      .map((n) => `${n.id}:${n.vitality ?? ""}:${n.degree ?? ""}`)
      .join(",");
    const rawEdges = snapshot.edges as RawGraphEdge[];
    const eKey = rawEdges
      .filter((e) => !e.expiredAt && e.fromNodeId !== e.toNodeId)
      .map((e) => `${e.fromNodeId}>${e.toNodeId}`)
      .join(",");
    return `${nKey}#${eKey}`;
  }, [snapshot]);

  const obsidianBundle = useMemo(() => {
    const layout = computeObsidianLayout(snapshot, pinnedPositionsRef.current);
    const resetId = layout.isIncremental
      ? fullResetCounterRef.current
      : fullResetCounterRef.current + 1;
    return { layout, resetId };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSig]);

  const obsidian = obsidianBundle.layout;
  const resetId = obsidianBundle.resetId;

  // Commit pinned coordinates after render so React StrictMode stays pure & deterministic.
  useLayoutEffect(() => {
    fullResetCounterRef.current = resetId;
    const nextPinned = new Map<string, Point>();
    for (const n of obsidian.nodes) {
      nextPinned.set(n.id, { x: n.restX, y: n.restY });
    }
    pinnedPositionsRef.current = nextPinned;
  }, [obsidian, resetId]);

  // Valid focused id (if the requested id exists in the current snapshot).
  const activeFocusId = focusNodeId && obsidian.byId.has(focusNodeId) ? focusNodeId : null;
  const inspectorOpen = activeFocusId !== null && width >= 640;

  // 2. Orbital Ring Morph target layout (null at rest).
  const ringMorph = useMemo(
    () => (activeFocusId ? computeRingMorph(obsidian, activeFocusId) : null),
    [obsidian, activeFocusId],
  );

  // Retain the last RingMorphLayout during the un-morph transition so ring guides & curves fade smoothly out.
  const lastRingMorphRef = useRef<RingMorphLayout | null>(ringMorph);
  if (ringMorph) lastRingMorphRef.current = ringMorph;

  // 3. Imperative 460ms Ring Morph state (0 React re-renders during rAF; single commit at t = 1).
  const morphKey = activeFocusId
    ? `focus:${activeFocusId}:${ringMorph?.ring1Count ?? 0}:${ringMorph?.ring2Count ?? 0}:${resetId}`
    : `rest:${resetId}`;

  const [settledMorphKey, setSettledMorphKey] = useState<string>(() => morphKey);
  const lastResetIdRef = useRef<number>(resetId);
  const lastMorphFocusRef = useRef<string | null>(activeFocusId);
  const isFullResetPending = lastResetIdRef.current !== resetId;
  const isMorphing = !still && !isFullResetPending && settledMorphKey !== morphKey;

  const displayRing =
    ringMorph ?? (isMorphing && !isFullResetPending ? lastRingMorphRef.current : null);
  const morphSettled = ringMorph !== null && !isMorphing;

  // Live coordinates map updated imperatively during morph (read by overlay positioning & hit transitions).
  const livePosRef = useRef<Map<string, Point>>(new Map());
  const morphProgressRef = useRef<number>(activeFocusId ? 1 : 0);
  const morphRafRef = useRef<number>(0);

  // Imperative DOM refs for 60fps camera + morph updates.
  const containerRef = useRef<HTMLDivElement>(null);
  const camGroupRef = useRef<SVGGElement>(null);
  const bgLayerRef = useRef<SVGGElement>(null);
  const guidesGroupRef = useRef<SVGGElement>(null);
  const guideR1Ref = useRef<SVGCircleElement>(null);
  const guideR2Ref = useRef<SVGCircleElement>(null);
  const fgLinksGroupRef = useRef<SVGGElement>(null);
  const clusterLabelsContainerRef = useRef<HTMLDivElement>(null);
  const clusterLabelElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const hopPillRef = useRef<HTMLDivElement>(null);
  const hoverCardRef = useRef<HTMLDivElement>(null);
  const ringNodeElsRef = useRef<Map<string, SVGGElement>>(new Map());
  const ringEdgeElsRef = useRef<
    Map<string, { main: SVGPathElement | null; glow: SVGPathElement | null }>
  >(new Map());

  // 4. Local hover + camera refs & debounced committed camera state.
  const [hover, setHover] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);

  const [cam, setCam] = useState<Camera>({ tx: width / 2, ty: height / 2, k: 1 });
  const camRef = useRef<Camera>(cam);
  const camCommitTimerRef = useRef<number>(0);
  const animRafRef = useRef<number>(0);
  const dragRef = useRef<null | { x: number; y: number; tx: number; ty: number; moved: number }>(
    null,
  );
  const draggedRef = useRef(false);
  const chatCamInterruptedRef = useRef(false);
  const userPannedWhileFocusedRef = useRef(false);
  const lastChatPanRef = useRef(0);
  const didInitFitRef = useRef(false);
  const prevFitDepsRef = useRef<{
    resetId: number;
    focusId: string | null;
    width: number;
    height: number;
    rOuter: number;
  }>({
    resetId: -1,
    focusId: null,
    width,
    height,
    rOuter: 0,
  });

  // Hover & active highlight references needed by imperative overlay sync.
  const hot =
    (hover && obsidian.byId.has(hover) ? hover : null) ??
    (externalHoverId && obsidian.byId.has(externalHoverId) ? externalHoverId : null);

  const overlayMetaRef = useRef<{
    clusterLabels: ClusterLabelInfo[];
    chatFocusId: string | null;
    hotId: string | null;
    width: number;
    height: number;
    obsidian: ObsidianLayout;
  }>({
    clusterLabels: obsidian.clusterLabels,
    chatFocusId,
    hotId: hot,
    width,
    height,
    obsidian,
  });
  overlayMetaRef.current = {
    clusterLabels: obsidian.clusterLabels,
    chatFocusId,
    hotId: hot,
    width,
    height,
    obsidian,
  };

  const getCurrentCoord = useCallback((id: string): Point | null => {
    const live = livePosRef.current.get(id);
    if (live) return live;
    const n = overlayMetaRef.current.obsidian.byId.get(id);
    return n ? { x: n.restX, y: n.restY } : null;
  }, []);

  const syncFloatingOverlays = useCallback(
    (c: Camera) => {
      const meta = overlayMetaRef.current;

      // Keep floating cluster labels frame-locked with SVG camera at 60fps.
      if (clusterLabelElsRef.current.size > 0) {
        for (const cl of meta.clusterLabels) {
          const el = clusterLabelElsRef.current.get(cl.clusterId);
          if (!el) continue;
          const sx = cl.x * c.k + c.tx;
          const sy = cl.y * c.k + c.ty;
          el.style.left = `${sx.toFixed(1)}px`;
          el.style.top = `${sy.toFixed(1)}px`;
        }
      }

      // Keep live GraphChat HOP pill frame-locked during camera glides & pans.
      if (hopPillRef.current && meta.chatFocusId) {
        const pt = getCurrentCoord(meta.chatFocusId);
        if (pt) {
          const sx = pt.x * c.k + c.tx;
          const sy = pt.y * c.k + c.ty;
          const inView =
            sx >= -24 && sx <= meta.width + 24 && sy >= -24 && sy <= meta.height + 24;
          hopPillRef.current.style.visibility = inView ? "visible" : "hidden";
          if (inView) {
            hopPillRef.current.style.left = `${clamp(sx, 96, meta.width - 96).toFixed(1)}px`;
            hopPillRef.current.style.top = `${clamp(sy - 26, 16, meta.height - 110).toFixed(1)}px`;
          }
        }
      }

      // Keep hover preview card frame-locked during zoom or glide.
      if (hoverCardRef.current && meta.hotId) {
        const pt = getCurrentCoord(meta.hotId);
        if (pt) {
          const sx = pt.x * c.k + c.tx;
          const sy = pt.y * c.k + c.ty;
          const left = clamp(
            sx + (sx > meta.width / 2 ? -258 : 20),
            12,
            Math.max(12, meta.width - 256),
          );
          const top = clamp(
            sy < meta.height / 2 ? sy + 20 : sy - 138,
            12,
            Math.max(12, meta.height - 208),
          );
          hoverCardRef.current.style.left = `${left.toFixed(1)}px`;
          hoverCardRef.current.style.top = `${top.toFixed(1)}px`;
        }
      }
    },
    [getCurrentCoord],
  );

  const clearCamDebounce = useCallback(() => {
    if (camCommitTimerRef.current) {
      window.clearTimeout(camCommitTimerRef.current);
      camCommitTimerRef.current = 0;
    }
  }, []);

  /** Apply camera transform imperatively to SVG `<g>` & overlays (zero React re-renders). */
  const applyCamImperative = useCallback(
    (next: Camera) => {
      camRef.current = next;
      if (camGroupRef.current) {
        camGroupRef.current.setAttribute(
          "transform",
          `translate(${next.tx.toFixed(2)}, ${next.ty.toFixed(2)}) scale(${next.k.toFixed(4)})`,
        );
      }
      syncFloatingOverlays(next);
    },
    [syncFloatingOverlays],
  );

  /** Commit React camera state immediately (used on initial fit & end of animations). */
  const commitCamNow = useCallback(
    (next: Camera) => {
      clearCamDebounce();
      applyCamImperative(next);
      setCam(next);
    },
    [applyCamImperative, clearCamDebounce],
  );

  /** Schedule debounced React camera commit ~120ms after pan/zoom settles (for label culling). */
  const scheduleCamCommit = useCallback(() => {
    clearCamDebounce();
    camCommitTimerRef.current = window.setTimeout(() => {
      camCommitTimerRef.current = 0;
      setCam({ ...camRef.current });
    }, CAM_COMMIT_DEBOUNCE_MS);
  }, [clearCamDebounce]);

  const stopAnim = useCallback(() => {
    if (animRafRef.current) {
      cancelAnimationFrame(animRafRef.current);
      animRafRef.current = 0;
    }
  }, []);

  const animateCamTo = useCallback(
    (target: Camera, durationMs = 440) => {
      stopAnim();
      clearCamDebounce();
      if (still || durationMs <= 0) {
        commitCamNow(target);
        return;
      }
      const start = camRef.current;
      const dx = target.tx - start.tx;
      const dy = target.ty - start.ty;
      const dk = target.k - start.k;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dk) < 0.001) {
        commitCamNow(target);
        return;
      }
      const t0 = performance.now();
      const step = (now: number) => {
        const p = clamp((now - t0) / durationMs, 0, 1);
        const ease = easeOutCubic(p);
        const next: Camera = {
          tx: start.tx + dx * ease,
          ty: start.ty + dy * ease,
          k: start.k + dk * ease,
        };
        if (p < 1) {
          applyCamImperative(next);
          animRafRef.current = requestAnimationFrame(step);
        } else {
          animRafRef.current = 0;
          commitCamNow(target);
        }
      };
      animRafRef.current = requestAnimationFrame(step);
    },
    [applyCamImperative, clearCamDebounce, commitCamNow, still, stopAnim],
  );

  // Sync live positions & run imperative 460ms Ring Morph (zero React re-renders during glide).
  useLayoutEffect(() => {
    if (morphRafRef.current) {
      cancelAnimationFrame(morphRafRef.current);
      morphRafRef.current = 0;
    }

    const fullReset = lastResetIdRef.current !== resetId;
    const prevFocus = lastMorphFocusRef.current;
    lastResetIdRef.current = resetId;
    lastMorphFocusRef.current = activeFocusId;

    const targetProgress = activeFocusId ? 1 : 0;

    // Seed any newly injected nodes in livePosRef without overwriting existing positions.
    if (fullReset) {
      livePosRef.current = new Map();
    }
    for (const n of obsidian.nodes) {
      if (!livePosRef.current.has(n.id)) {
        livePosRef.current.set(n.id, { x: n.restX, y: n.restY });
      }
    }

    const activeDisplay = ringMorph ?? (!fullReset ? lastRingMorphRef.current : null);

    // Instant settle on reduced-motion, full scope switch, or already-settled initial mount.
    if (still || fullReset || settledMorphKey === morphKey || !activeDisplay) {
      morphProgressRef.current = targetProgress;
      for (const n of obsidian.nodes) {
        const tp = ringMorph?.targetPos.get(n.id);
        livePosRef.current.set(n.id, tp ? { x: tp.x, y: tp.y } : { x: n.restX, y: n.restY });
      }
      if (!activeFocusId) lastRingMorphRef.current = null;
      if (settledMorphKey !== morphKey) {
        setSettledMorphKey(morphKey);
      }
      return;
    }

    // Imperative 60fps rAF morph strictly over the ~10-40 Ring 0/1/2 foreground nodes & edges.
    const fromProgress = morphProgressRef.current;
    const fromPos = new Map<string, Point>();
    const toPos = new Map<string, Point>();

    for (const id of activeDisplay.ringNodeIds) {
      const node = obsidian.byId.get(id);
      if (!node) continue;
      const cur = livePosRef.current.get(id);
      fromPos.set(id, cur ? { x: cur.x, y: cur.y } : { x: node.restX, y: node.restY });
      const tgt = ringMorph?.targetPos.get(id);
      toPos.set(id, tgt ? { x: tgt.x, y: tgt.y } : { x: node.restX, y: node.restY });
    }

    const isSameFocusExpand = prevFocus !== null && prevFocus === activeFocusId;
    const durationMs = isSameFocusExpand ? EXPAND_MORPH_MS : MORPH_MS;
    const hasChat = highlights !== null;

    const paintFrame = (e: number) => {
      const progress = fromProgress + (targetProgress - fromProgress) * e;
      morphProgressRef.current = progress;

      if (bgLayerRef.current) {
        const bgOp = hasChat ? 0.15 : 1 - progress * 0.87;
        bgLayerRef.current.style.opacity = bgOp.toFixed(3);
      }
      if (clusterLabelsContainerRef.current) {
        clusterLabelsContainerRef.current.style.opacity = clamp(1 - progress * 3.4, 0, 1).toFixed(
          3,
        );
      }
      if (guidesGroupRef.current) {
        guidesGroupRef.current.style.opacity = (hasChat ? progress * 0.48 : progress).toFixed(3);
      }
      if (guideR1Ref.current) {
        guideR1Ref.current.setAttribute(
          "r",
          (activeDisplay.r1 * (0.88 + 0.12 * progress)).toFixed(2),
        );
      }
      if (guideR2Ref.current) {
        guideR2Ref.current.setAttribute(
          "r",
          (activeDisplay.r2 * (0.9 + 0.1 * progress)).toFixed(2),
        );
      }
      if (fgLinksGroupRef.current) {
        fgLinksGroupRef.current.style.opacity = progress.toFixed(3);
      }

      for (const id of activeDisplay.ringNodeIds) {
        const a = fromPos.get(id);
        const b = toPos.get(id);
        if (!a || !b) continue;
        const x = a.x + (b.x - a.x) * e;
        const y = a.y + (b.y - a.y) * e;
        livePosRef.current.set(id, { x, y });
        const el = ringNodeElsRef.current.get(id);
        if (el) {
          el.setAttribute("transform", `translate(${x.toFixed(2)}, ${y.toFixed(2)})`);
        }
      }

      for (const ae of activeDisplay.activeEdges) {
        const pa = livePosRef.current.get(ae.from);
        const pb = livePosRef.current.get(ae.to);
        if (!pa || !pb) continue;
        const refs = ringEdgeElsRef.current.get(ae.key);
        if (!refs) continue;
        const { d } = quadCurvePath(pa.x, pa.y, pb.x, pb.y, ae.bend);
        if (refs.main) refs.main.setAttribute("d", d);
        if (refs.glow) refs.glow.setAttribute("d", d);
      }

      syncFloatingOverlays(camRef.current);
    };

    // Paint initial frame synchronously before browser paint to eliminate any 1-frame flash.
    paintFrame(0);

    const t0 = performance.now();
    const step = (now: number) => {
      const raw = clamp((now - t0) / durationMs, 0, 1);
      const e = easeOutCubic(raw);
      paintFrame(e);
      if (raw < 1) {
        morphRafRef.current = requestAnimationFrame(step);
      } else {
        morphRafRef.current = 0;
        if (!activeFocusId) {
          lastRingMorphRef.current = null;
          // Ensure non-focused nodes are exactly at resting positions.
          for (const id of activeDisplay.ringNodeIds) {
            const n = obsidian.byId.get(id);
            if (n) livePosRef.current.set(id, { x: n.restX, y: n.restY });
          }
        }
        setSettledMorphKey(morphKey);
      }
    };

    morphRafRef.current = requestAnimationFrame(step);
    return () => {
      if (morphRafRef.current) {
        cancelAnimationFrame(morphRafRef.current);
        morphRafRef.current = 0;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [morphKey, still]);

  // Clean up debounce timer on unmount.
  useEffect(() => () => clearCamDebounce(), [clearCamDebounce]);

  // Safe viewport box clear of top search, bottom compact bar, and optional right inspector / HUD.
  const safeRect = useMemo(() => {
    const top = 62;
    const bottom = height > 420 ? (compact ? 116 : 86) : 56;
    const left = width >= 900 ? 48 : 24;
    const right = inspectorOpen ? Math.min(352, width * 0.36) : hudOpen && width >= 900 ? 84 : 24;
    const w = Math.max(180, width - left - right);
    const h = Math.max(160, height - top - bottom);
    return {
      left,
      top,
      w,
      h,
      cx: left + w / 2,
      cy: top + h / 2,
    };
  }, [width, height, compact, inspectorOpen, hudOpen]);

  const cameraForBounds = useCallback(
    (b: Bounds, maxK = 1.25): Camera => {
      const bw = Math.max(140, b.maxX - b.minX);
      const bh = Math.max(140, b.maxY - b.minY);
      const k = clamp(Math.min(safeRect.w / bw, safeRect.h / bh), 0.12, maxK);
      const midX = (b.minX + b.maxX) * 0.5;
      const midY = (b.minY + b.maxY) * 0.5;
      return {
        tx: safeRect.cx - midX * k,
        ty: safeRect.cy - midY * k,
        k,
      };
    },
    [safeRect],
  );

  const fitRestCamera = useMemo(
    () => cameraForBounds(obsidian.restBounds, 1.22),
    [cameraForBounds, obsidian.restBounds],
  );

  const fitFocusCamera = useMemo(
    () => (ringMorph ? cameraForBounds(ringMorph.focusBounds, 1.26) : fitRestCamera),
    [cameraForBounds, ringMorph, fitRestCamera],
  );

  const minZoom = useMemo(
    () => Math.min(DEFAULT_MIN_ZOOM, fitRestCamera.k * 0.78),
    [fitRestCamera.k],
  );

  const fitCurrent = useCallback(
    (animate = true) => {
      const target = ringMorph ? fitFocusCamera : fitRestCamera;
      animateCamTo(target, animate ? MORPH_MS : 0);
    },
    [animateCamTo, fitFocusCamera, fitRestCamera, ringMorph],
  );

  const getNodeTargetCoord = useCallback(
    (id: string): Point | null => {
      if (ringMorph) {
        const tp = ringMorph.targetPos.get(id);
        if (tp) return tp;
      }
      const n = obsidian.byId.get(id);
      return n ? { x: n.restX, y: n.restY } : null;
    },
    [obsidian.byId, ringMorph],
  );

  const fitNodes = useCallback(
    (nodeIds: string[]) => {
      if (nodeIds.length === 0 || chatCamInterruptedRef.current) return;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let count = 0;
      for (const id of nodeIds) {
        const pt = getNodeTargetCoord(id);
        if (!pt) continue;
        count++;
        const pad = 74;
        if (pt.x - pad < minX) minX = pt.x - pad;
        if (pt.x + pad > maxX) maxX = pt.x + pad;
        if (pt.y - pad < minY) minY = pt.y - pad;
        if (pt.y + pad > maxY) maxY = pt.y + pad;
      }
      if (count === 0) return;
      const bw = Math.max(180, maxX - minX);
      const bh = Math.max(180, maxY - minY);
      const k = clamp(Math.min(safeRect.w / bw, safeRect.h / bh), minZoom, 1.55);
      const midX = (minX + maxX) * 0.5;
      const midY = (minY + maxY) * 0.5;
      animateCamTo(
        {
          tx: safeRect.cx - midX * k,
          ty: safeRect.cy - midY * k,
          k,
        },
        480,
      );
    },
    [animateCamTo, getNodeTargetCoord, minZoom, safeRect],
  );

  useImperativeHandle(
    forwardedRef,
    () => ({
      fit: () => fitCurrent(true),
      fitNodes,
    }),
    [fitCurrent, fitNodes],
  );

  // Auto-fit on initial load, full graph reset (scope switch), focus change, or resize —
  // NEVER yank the camera when nodes are incrementally injected in the background at rest.
  const currentOuterR = ringMorph ? (ringMorph.hasRing2 ? ringMorph.r2 : ringMorph.r1) : 0;
  useEffect(() => {
    if (obsidian.nodes.length === 0) return;
    const prev = prevFitDepsRef.current;
    const resetChanged = prev.resetId !== resetId;
    const focusChanged = prev.focusId !== activeFocusId;
    const sizeChanged = prev.width !== width || prev.height !== height;
    const ringGrew =
      !focusChanged &&
      activeFocusId !== null &&
      Math.abs(currentOuterR - prev.rOuter) > 24 &&
      !userPannedWhileFocusedRef.current;

    prevFitDepsRef.current = {
      resetId,
      focusId: activeFocusId,
      width,
      height,
      rOuter: currentOuterR,
    };

    if (focusChanged) {
      userPannedWhileFocusedRef.current = false;
    }

    if (!didInitFitRef.current || resetChanged) {
      didInitFitRef.current = true;
      fitCurrent(false);
      return;
    }

    if (highlights === null && (focusChanged || sizeChanged || ringGrew)) {
      fitCurrent(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetId, activeFocusId, width, height, currentOuterR, obsidian.nodes.length]);

  useEffect(() => stopAnim, [stopAnim]);

  // Handle GraphChat highlight lifecycle (frame full graph on start, fit packed results, restore on close).
  const prevHighlightsNullRef = useRef(true);
  useEffect(() => {
    const isNull = highlights === null;
    if (!isNull) {
      if (highlights.size === 0) {
        chatCamInterruptedRef.current = false;
        lastChatPanRef.current = 0;
        animateCamTo(fitRestCamera, 360);
      } else if (prevHighlightsNullRef.current) {
        chatCamInterruptedRef.current = false;
        fitNodes([...highlights.keys()]);
      }
    } else if (!prevHighlightsNullRef.current) {
      chatCamInterruptedRef.current = false;
      lastChatPanRef.current = 0;
      fitCurrent(true);
    }
    prevHighlightsNullRef.current = isNull;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlights]);

  // Smoothly pan toward active live GraphChat hops when outside the comfortable viewport zone.
  useEffect(() => {
    if (!chatFocusId || !highlights || chatCamInterruptedRef.current) return;
    const pt = getNodeTargetCoord(chatFocusId);
    if (!pt) return;

    const panToHop = () => {
      if (chatCamInterruptedRef.current) return;
      const cur = camRef.current;
      const sx = pt.x * cur.k + cur.tx;
      const sy = pt.y * cur.k + cur.ty;
      const marginX = safeRect.w * 0.18;
      const marginY = safeRect.h * 0.18;
      const inComfortZone =
        sx >= safeRect.left + marginX &&
        sx <= safeRect.left + safeRect.w - marginX &&
        sy >= safeRect.top + marginY &&
        sy <= safeRect.top + safeRect.h - marginY;

      const targetK = Math.max(cur.k, Math.min(1.05, Math.max(fitRestCamera.k, 0.58)));
      if (inComfortZone && Math.abs(targetK - cur.k) < 0.05) return;

      lastChatPanRef.current = performance.now();
      const desiredTx = safeRect.cx - pt.x * targetK;
      const desiredTy = safeRect.cy - pt.y * targetK;
      animateCamTo(
        {
          tx: cur.tx + (desiredTx - cur.tx) * 0.65,
          ty: cur.ty + (desiredTy - cur.ty) * 0.65,
          k: targetK,
        },
        380,
      );
    };

    const now = performance.now();
    const wait =
      lastChatPanRef.current === 0
        ? 0
        : Math.max(0, CHAT_PAN_INTERVAL_MS - (now - lastChatPanRef.current));
    if (wait === 0) {
      panToHop();
      return;
    }
    const timer = window.setTimeout(panToHop, wait);
    return () => window.clearTimeout(timer);
  }, [chatFocusId, highlights, getNodeTargetCoord, safeRect, fitRestCamera.k, animateCamTo]);

  // Cursor-centered smooth wheel / trackpad pinch zoom (imperative 60fps, debounced settle commit).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if ((event.target as Element)?.closest?.(".rings-ctl")) return;
      event.preventDefault();
      stopAnim();
      chatCamInterruptedRef.current = true;
      userPannedWhileFocusedRef.current = true;
      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const cur = camRef.current;
      const intensity = event.ctrlKey ? 0.01 : 0.0018;
      const factor = Math.exp(-clamp(event.deltaY, -180, 180) * intensity);
      const nextK = clamp(cur.k * factor, minZoom, MAX_ZOOM);
      const ratio = nextK / cur.k;
      applyCamImperative({
        tx: px - (px - cur.tx) * ratio,
        ty: py - (py - cur.ty) * ratio,
        k: nextK,
      });
      scheduleCamCommit();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyCamImperative, minZoom, scheduleCamCommit, stopAnim]);

  // Keyboard shortcuts: + / - / 0 for zoom & fit.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        (event.target as HTMLElement)?.isContentEditable
      ) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "0") {
        userPannedWhileFocusedRef.current = false;
        fitCurrent(true);
      } else if (event.key === "=" || event.key === "+") {
        userPannedWhileFocusedRef.current = true;
        const cur = camRef.current;
        const nextK = clamp(cur.k * 1.32, minZoom, MAX_ZOOM);
        const ratio = nextK / cur.k;
        animateCamTo(
          {
            tx: safeRect.cx - (safeRect.cx - cur.tx) * ratio,
            ty: safeRect.cy - (safeRect.cy - cur.ty) * ratio,
            k: nextK,
          },
          220,
        );
      } else if (event.key === "-") {
        userPannedWhileFocusedRef.current = true;
        const cur = camRef.current;
        const nextK = clamp(cur.k / 1.32, minZoom, MAX_ZOOM);
        const ratio = nextK / cur.k;
        animateCamTo(
          {
            tx: safeRect.cx - (safeRect.cx - cur.tx) * ratio,
            ty: safeRect.cy - (safeRect.cy - cur.ty) * ratio,
            k: nextK,
          },
          220,
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [animateCamTo, fitCurrent, minZoom, safeRect]);

  const zoomBy = useCallback(
    (factor: number) => {
      playTick(0.3);
      chatCamInterruptedRef.current = true;
      userPannedWhileFocusedRef.current = true;
      const cur = camRef.current;
      const nextK = clamp(cur.k * factor, minZoom, MAX_ZOOM);
      const ratio = nextK / cur.k;
      animateCamTo(
        {
          tx: safeRect.cx - (safeRect.cx - cur.tx) * ratio,
          ty: safeRect.cy - (safeRect.cy - cur.ty) * ratio,
          k: nextK,
        },
        220,
      );
    },
    [animateCamTo, minZoom, safeRect],
  );

  // Settled position helper (used for React-level label culling & overlays).
  const settledPosOf = useCallback(
    (id: string): Point => {
      if (ringMorph) {
        const tp = ringMorph.targetPos.get(id);
        if (tp) return tp;
      }
      const n = obsidian.byId.get(id);
      return n ? { x: n.restX, y: n.restY } : { x: 0, y: 0 };
    },
    [obsidian.byId, ringMorph],
  );

  // Hover & neighbor highlight sets.
  const hotNeighbors = useMemo(() => {
    const s = new Set<string>();
    if (!hot) return s;
    s.add(hot);
    if (displayRing) {
      let at: string | null = hot;
      while (at) {
        s.add(at);
        at = displayRing.parentOf.get(at)?.parentId ?? null;
      }
    }
    for (const nbr of obsidian.adjacent.get(hot) ?? []) {
      s.add(nbr.id);
    }
    return s;
  }, [hot, displayRing, obsidian.adjacent]);

  // Collision-free screen-space visible labels (recomputed ONLY on camera settle / focus / hover / chat).
  const visibleNodeLabelIds = useMemo(() => {
    const accepted = new Set<string>();
    const k = cam.k;
    const candidates: Array<{ node: ObsidianNode; priority: number; ring: number }> = [];

    for (const node of obsidian.nodes) {
      const chat = highlights?.get(node.id);
      const isChatFocus = chatFocusId === node.id;
      const isHot = hot === node.id;
      const isTypeMatch = focusType !== null && node.type === focusType;
      const ring = ringMorph ? (ringMorph.ringOf.get(node.id) ?? -1) : -1;

      let priority = -1;
      if (isChatFocus || isHot) {
        priority = 6;
      } else if (ring === 0 || chat?.state === "cited") {
        priority = 5;
      } else if (chat?.state === "packed" || chat?.state === "seed") {
        priority = 4;
      } else if (ring === 1) {
        priority = 3;
      } else if (chat || isTypeMatch) {
        priority = 2;
      } else if (ring === 2) {
        priority = 1;
      } else if (!ringMorph && hot && hotNeighbors.has(node.id)) {
        priority = 2;
      } else if (!ringMorph && k >= 1.45 && node.globalDegree >= 2) {
        priority = 0;
      }

      if (priority >= 0) {
        candidates.push({ node, priority, ring });
      }
    }

    candidates.sort(
      (a, b) =>
        b.priority - a.priority ||
        b.node.globalDegree - a.node.globalDegree ||
        a.node.title.localeCompare(b.node.title),
    );

    const occupied: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const { node, priority, ring } of candidates) {
      if (priority >= 6) {
        accepted.add(node.id);
        continue;
      }
      const p = settledPosOf(node.id);
      const sx = p.x * k + cam.tx;
      const sy = p.y * k + cam.ty;
      if (sx < -160 || sx > width + 160 || sy < -60 || sy > height + 60) continue;

      const maxChars = ring === 0 ? 34 : ring === 1 ? 26 : 22;
      const textLen = Math.min(node.title.length, maxChars);
      const fontPx = ring === 0 ? 14 : ring === 1 ? 12 : 11;
      const boxW = textLen * (fontPx * 0.56) + 12;
      const boxH = fontPx + 6;

      let lx: number;
      let ly: number;
      if (ring === 0) {
        lx = sx - boxW * 0.5;
        ly = sy + 20;
      } else if (ring > 0 && ringMorph) {
        const ang = ringMorph.angleOf.get(node.id) ?? 0;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        const off = ring === 1 ? 16 : 14;
        if (sinA < -0.82) {
          lx = sx - boxW * 0.5;
          ly = sy - off - boxH;
        } else if (sinA > 0.82) {
          lx = sx - boxW * 0.5;
          ly = sy + off;
        } else if (cosA >= 0) {
          lx = sx + off;
          ly = sy - boxH * 0.5;
        } else {
          lx = sx - off - boxW;
          ly = sy - boxH * 0.5;
        }
      } else {
        lx = sx + 10;
        ly = sy - boxH * 0.5;
      }

      const box = { x1: lx - 3, y1: ly - 2, x2: lx + boxW + 3, y2: ly + boxH + 2 };
      const collides =
        priority < 5 &&
        occupied.some(
          (o) => box.x1 < o.x2 && box.x2 > o.x1 && box.y1 < o.y2 && box.y2 > o.y1,
        );
      if (collides) continue;

      occupied.push(box);
      accepted.add(node.id);
    }

    return accepted;
  }, [
    obsidian.nodes,
    highlights,
    chatFocusId,
    hot,
    hotNeighbors,
    focusType,
    ringMorph,
    cam,
    settledPosOf,
    width,
    height,
  ]);

  // Collision-free quiet floating cluster labels at rest (fade out cleanly during focus morph).
  const visibleClusterLabels = useMemo(() => {
    if ((ringMorph !== null && !isMorphing) || highlights !== null) return [];
    const k = cam.k;
    const occupied: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const out: Array<ClusterLabelInfo & { sx: number; sy: number }> = [];

    for (const cl of obsidian.clusterLabels) {
      const sx = cl.x * k + cam.tx;
      const sy = cl.y * k + cam.ty;
      if (sx < 16 || sx > width - 16 || sy < 16 || sy > height - 16) continue;
      const title = trunc(cl.title, 22);
      const boxW = title.length * 6.4 + 28;
      const boxH = 18;
      const box = {
        x1: sx - boxW * 0.5 - 6,
        y1: sy - boxH * 0.5 - 4,
        x2: sx + boxW * 0.5 + 6,
        y2: sy + boxH * 0.5 + 4,
      };
      if (
        occupied.some(
          (o) => box.x1 < o.x2 && box.x2 > o.x1 && box.y1 < o.y2 && box.y2 > o.y1,
        )
      ) {
        continue;
      }
      occupied.push(box);
      out.push({ ...cl, title, sx, sy });
    }
    return out;
  }, [ringMorph, isMorphing, highlights, cam, obsidian.clusterLabels, width, height]);

  // Dynamic overlay edges for resting hover + live GraphChat traversal (keeps StaticBgEdges untouched).
  const overlayEdges = useMemo(() => {
    const out: Array<{
      edge: ObsidianEdge;
      chatLit: boolean;
      chatActive: boolean;
      hoverLit: boolean;
    }> = [];
    if (!highlights && (!hot || displayRing !== null)) return out;

    for (const edge of obsidian.edges) {
      if (displayRing && displayRing.activeEdgeKeys.has(edge.key)) continue;
      const chatLit =
        highlights !== null && highlights.has(edge.from) && highlights.has(edge.to);
      const chatActive = Boolean(
        chatLit && chatFocusId && (edge.from === chatFocusId || edge.to === chatFocusId),
      );
      const hoverLit =
        hot !== null && displayRing === null && (edge.from === hot || edge.to === hot);
      if (chatLit || chatActive || hoverLit) {
        out.push({ edge, chatLit, chatActive, hoverLit });
      }
    }
    return out;
  }, [obsidian.edges, displayRing, highlights, chatFocusId, hot]);

  // Capped <= 8 traveling emerald signal beads for live GraphChat traversal (O(1) activeEdge lookup).
  const chatSignalPulses = useMemo(() => {
    if (still || panning || isMorphing || !highlights || highlights.size === 0) return [];
    const active: Array<{ key: string; path: string; strong: boolean }> = [];
    const secondary: Array<{ key: string; path: string; strong: boolean }> = [];

    for (const edge of obsidian.edges) {
      const hFrom = highlights.get(edge.from);
      const hTo = highlights.get(edge.to);
      if (!hFrom || !hTo) continue;

      const touchesFocus = Boolean(
        chatFocusId && (edge.from === chatFocusId || edge.to === chatFocusId),
      );
      let forward = true;
      if (chatFocusId && edge.from === chatFocusId) forward = false;
      else if (chatFocusId && edge.to === chatFocusId) forward = true;
      else if (hFrom.hops !== hTo.hops) forward = hFrom.hops < hTo.hops;
      else forward = hFrom.at <= hTo.at;

      const activeRingEdge = ringMorph ? ringMorph.activeEdgeByKey.get(edge.key) : undefined;
      let d: string;
      if (activeRingEdge) {
        const qa = settledPosOf(activeRingEdge.from);
        const qb = settledPosOf(activeRingEdge.to);
        const q = quadCurvePath(qa.x, qa.y, qb.x, qb.y, activeRingEdge.bend);
        const matchesDir = activeRingEdge.from === edge.from ? forward : !forward;
        d = matchesDir ? q.d : q.dRev;
      } else {
        const pa = settledPosOf(edge.from);
        const pb = settledPosOf(edge.to);
        d = forward
          ? `M${pa.x.toFixed(1)},${pa.y.toFixed(1)} L${pb.x.toFixed(1)},${pb.y.toFixed(1)}`
          : `M${pb.x.toFixed(1)},${pb.y.toFixed(1)} L${pa.x.toFixed(1)},${pa.y.toFixed(1)}`;
      }

      if (touchesFocus) active.push({ key: edge.key, path: d, strong: true });
      else if (secondary.length < MAX_CHAT_SMIL_BEADS) {
        secondary.push({ key: edge.key, path: d, strong: false });
      }
    }

    return [...active, ...secondary].slice(0, MAX_CHAT_SMIL_BEADS);
  }, [still, panning, isMorphing, highlights, obsidian.edges, chatFocusId, ringMorph, settledPosOf]);

  // Stable callbacks so memoized `StaticBgNodes` never invalidates on hover/pan/zoom/morph.
  const handleNodeEnter = useCallback((id: string) => {
    if (dragRef.current) return;
    setHover(id);
  }, []);

  const handleNodeLeave = useCallback(() => {
    setHover(null);
  }, []);

  const handleNodePress = useCallback(
    (id: string, event: React.SyntheticEvent) => {
      event.stopPropagation();
      if (draggedRef.current) return;
      playTick(0.42);
      onSelect(id);
    },
    [onSelect],
  );

  // Drag anywhere on canvas to pan smoothly at 60fps; clean click on empty canvas un-morphs.
  const onDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest?.(".rings-ctl")) return;
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      tx: camRef.current.tx,
      ty: camRef.current.ty,
      moved: 0,
    };
    draggedRef.current = false;
  };
  const onMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const g = dragRef.current;
    if (!g) return;
    const dx = event.clientX - g.x;
    const dy = event.clientY - g.y;
    g.moved = Math.hypot(dx, dy);
    if (!draggedRef.current && g.moved > 4) {
      draggedRef.current = true;
      stopAnim();
      clearCamDebounce();
      chatCamInterruptedRef.current = true;
      userPannedWhileFocusedRef.current = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        /* scripted pointer */
      }
      setHover(null);
      setPanning(true);
    }
    if (!draggedRef.current) return;
    applyCamImperative({
      tx: g.tx + dx,
      ty: g.ty + dy,
      k: camRef.current.k,
    });
  };
  const onUp = () => {
    const g = dragRef.current;
    dragRef.current = null;
    if (!g || !draggedRef.current) return;
    setPanning(false);
    scheduleCamCommit();
    window.setTimeout(() => {
      draggedRef.current = false;
    }, 0);
  };
  const onStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (draggedRef.current) return;
    if ((event.target as Element).closest?.(".rings-ctl,.rings-node")) return;
    if (activeFocusId) {
      playTick(0.32);
      onSelect(null);
    }
  };

  if (obsidian.nodes.length === 0) return null;

  const nowMs = performance.now();
  const invScale = clamp(1 / Math.max(0.24, cam.k), 0.72, 2.25);
  const hitScale = Math.min(1.5, invScale);

  const liveCam = camRef.current;
  const toScreen = (id: string) => {
    const p = livePosRef.current.get(id) ?? settledPosOf(id);
    return {
      x: p.x * liveCam.k + liveCam.tx,
      y: p.y * liveCam.k + liveCam.ty,
    };
  };

  const hotNode = hot ? obsidian.byId.get(hot) : undefined;
  const hotScreen = hotNode ? toScreen(hotNode.id) : null;
  const hotRing = hotNode && ringMorph ? (ringMorph.ringOf.get(hotNode.id) ?? -1) : -1;
  const hotParentMeta = hotNode && ringMorph ? ringMorph.parentOf.get(hotNode.id) : undefined;
  const hotParentNode = hotParentMeta ? obsidian.byId.get(hotParentMeta.parentId) : undefined;

  const chatFocusNode = chatFocusId ? obsidian.byId.get(chatFocusId) : undefined;
  const chatFocusHighlight = chatFocusId ? highlights?.get(chatFocusId) : undefined;
  const chatFocusScreen =
    chatFocusNode && chatFocusHighlight && highlights !== null ? toScreen(chatFocusNode.id) : null;
  const chatFocusInView = Boolean(
    chatFocusScreen &&
      chatFocusScreen.x >= -24 &&
      chatFocusScreen.x <= width + 24 &&
      chatFocusScreen.y >= -24 &&
      chatFocusScreen.y <= height + 24,
  );

  // Receding background opacity: 1.0 at rest -> 0.13 in rings -> 0.15 in chat -> 0.36 on rest hover.
  const settledProgress = activeFocusId ? 1 : 0;
  const bgLayerOpacity =
    highlights !== null
      ? 0.15
      : displayRing !== null
        ? 1 - (isMorphing ? morphProgressRef.current : settledProgress) * 0.87
        : hot !== null
          ? 0.36
          : 1;

  const orbitOpacity = isMorphing ? morphProgressRef.current : settledProgress;
  const restLabelOpacity = clamp(1 - orbitOpacity * 3.4, 0, 1);

  // Active non-ring nodes needing dynamic foreground treatment (hover, chat, live SSE pulse, or label).
  const dynamicNonRingNodes: ObsidianNode[] = [];
  for (const node of obsidian.nodes) {
    if (displayRing && displayRing.ringOf.has(node.id)) continue;
    const hasChat = Boolean(highlights?.has(node.id) || chatFocusId === node.id);
    const hasHover =
      hot !== null && displayRing === null && (node.id === hot || hotNeighbors.has(node.id));
    const pulseAt = livePulses?.get(node.id);
    const hasPulse = pulseAt !== undefined && nowMs - pulseAt < LIVE_PULSE_DURATION_MS;
    const hasLabel = visibleNodeLabelIds.has(node.id) && chatFocusId !== node.id;
    if (hasChat || hasHover || hasPulse || hasLabel) {
      dynamicNonRingNodes.push(node);
    }
  }

  // Honest full-corpus totals readout.
  const totalNodes = effectiveTotals?.nodes ?? obsidian.nodes.length;
  const totalEdges = effectiveTotals?.edges ?? obsidian.edges.length;
  const totalReview = effectiveTotals?.review ?? obsidian.reviewCount;
  const isCapped = Boolean(effectiveTotals && effectiveTotals.nodes > obsidian.nodes.length);

  const focusedTitle = activeFocusId ? obsidian.byId.get(activeFocusId)?.title : null;
  const showRingSmil =
    Boolean(displayRing) &&
    morphSettled &&
    !still &&
    !panning &&
    !isMorphing &&
    highlights === null &&
    (displayRing?.pulsedEdges.length ?? 0) > 0;

  return (
    <div
      ref={containerRef}
      className="rings"
      data-dark={dark || undefined}
      data-live={panning || undefined}
      data-compact={compact || undefined}
      data-focused={activeFocusId ? "true" : undefined}
      style={{ width, height }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onClick={onStageClick}
      onDoubleClick={(event) => {
        if ((event.target as Element).closest?.(".rings-ctl,.rings-node")) return;
        userPannedWhileFocusedRef.current = false;
        fitCurrent(true);
      }}
    >
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={
          focusedTitle
            ? `Orbital rings around ${focusedTitle} (${totalNodes.toLocaleString()} notes)`
            : `Memory graph (${obsidian.nodes.length} of ${totalNodes.toLocaleString()} notes, ${totalEdges.toLocaleString()} links)`
        }
      >
        <defs>
          {/* Crisp radial gradients only — zero feGaussianBlur SVG filters for 60fps compositing. */}
          <radialGradient id={`${uid}-halo-emerald`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--r-sig)" stopOpacity="0.42" />
            <stop offset="44%" stopColor="var(--r-sig)" stopOpacity="0.14" />
            <stop offset="100%" stopColor="var(--r-sig)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-halo-amber`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#e3a15f" stopOpacity="0.34" />
            <stop offset="52%" stopColor="#e3a15f" stopOpacity="0.09" />
            <stop offset="100%" stopColor="#e3a15f" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-bead-grad`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--r-sig-core)" stopOpacity="1" />
            <stop offset="42%" stopColor="var(--r-sig-bright)" stopOpacity="0.92" />
            <stop offset="100%" stopColor="var(--r-sig)" stopOpacity="0" />
          </radialGradient>
        </defs>

        <g
          ref={camGroupRef}
          transform={`translate(${liveCam.tx.toFixed(2)}, ${liveCam.ty.toFixed(2)}) scale(${liveCam.k.toFixed(4)})`}
        >
          {/* Layer 1: Memoized Static Background Galaxy (single receding <g>, zero re-renders on hover/pan/morph) */}
          <g
            ref={bgLayerRef}
            className="rings-bg-layer"
            style={{ opacity: bgLayerOpacity.toFixed(3) }}
          >
            <StaticBgEdges
              edges={obsidian.edges}
              byId={obsidian.byId}
              ringOf={displayRing ? displayRing.ringOf : null}
              focusType={focusType}
              invScale={invScale}
            />
            <StaticBgNodes
              nodes={obsidian.nodes}
              ringOf={displayRing ? displayRing.ringOf : null}
              dark={dark}
              focusType={focusType}
              teamIds={teamIds}
              uid={uid}
              hitScale={hitScale}
              onEnter={handleNodeEnter}
              onLeave={handleNodeLeave}
              onPress={handleNodePress}
            />
          </g>

          {/* Layer 1B: Lightweight Dynamic Overlay Edges (hover-lit & GraphChat traversal edges only) */}
          {overlayEdges.length > 0 ? (
            <g className="rings-overlay-passive">
              {overlayEdges.map(({ edge, chatLit, chatActive, hoverLit }) => {
                const pa = settledPosOf(edge.from);
                const pb = settledPosOf(edge.to);
                return (
                  <line
                    key={`ov-${edge.key}`}
                    x1={pa.x.toFixed(1)}
                    y1={pa.y.toFixed(1)}
                    x2={pb.x.toFixed(1)}
                    y2={pb.y.toFixed(1)}
                    className="rings-link"
                    vectorEffect="non-scaling-stroke"
                    data-status={edge.health}
                    data-lit={hoverLit || undefined}
                    data-chat-lit={chatLit || undefined}
                    data-chat-active={chatActive || undefined}
                  />
                );
              })}
            </g>
          ) : null}

          {/* Layer 2: Subtle 1-HOP and 2-HOP Orbital Ring Guides */}
          {displayRing ? (
            <g
              ref={guidesGroupRef}
              className="rings-guides"
              aria-hidden
              style={{
                opacity: (highlights !== null ? orbitOpacity * 0.48 : orbitOpacity).toFixed(3),
              }}
            >
              <circle
                ref={guideR1Ref}
                className="rings-guide-r1"
                cx={0}
                cy={0}
                r={displayRing.r1 * (0.88 + 0.12 * orbitOpacity)}
                vectorEffect="non-scaling-stroke"
              />
              {displayRing.hasRing2 ? (
                <circle
                  ref={guideR2Ref}
                  className="rings-guide-r2"
                  cx={0}
                  cy={0}
                  r={displayRing.r2 * (0.9 + 0.1 * orbitOpacity)}
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              <text
                className="rings-guide-tag"
                x={
                  Math.cos(displayRing.guideGapAngle) *
                  (displayRing.r1 + 12 * Math.min(1.5, invScale))
                }
                y={
                  Math.sin(displayRing.guideGapAngle) *
                  (displayRing.r1 + 12 * Math.min(1.5, invScale))
                }
                textAnchor={Math.cos(displayRing.guideGapAngle) >= 0 ? "start" : "end"}
                style={{ fontSize: `${(9.5 * Math.min(1.6, invScale)).toFixed(1)}px` }}
              >
                1-HOP
              </text>
              {displayRing.hasRing2 ? (
                <text
                  className="rings-guide-tag rings-guide-tag-outer"
                  x={
                    Math.cos(displayRing.guideGapAngle) *
                    (displayRing.r2 + 12 * Math.min(1.5, invScale))
                  }
                  y={
                    Math.sin(displayRing.guideGapAngle) *
                    (displayRing.r2 + 12 * Math.min(1.5, invScale))
                  }
                  textAnchor={Math.cos(displayRing.guideGapAngle) >= 0 ? "start" : "end"}
                  style={{ fontSize: `${(9.5 * Math.min(1.6, invScale)).toFixed(1)}px` }}
                >
                  2-HOP
                </text>
              ) : null}
            </g>
          ) : null}

          {/* Layer 3: Focused Curved Bezier Spokes & Luminous Emerald / Amber Paths */}
          {displayRing ? (
            <g
              ref={fgLinksGroupRef}
              className="rings-fg-links"
              style={{ opacity: orbitOpacity.toFixed(3) }}
            >
              {displayRing.activeEdges.map((ae) => {
                const pa = livePosRef.current.get(ae.from) ?? settledPosOf(ae.from);
                const pb = livePosRef.current.get(ae.to) ?? settledPosOf(ae.to);
                const { d } = quadCurvePath(pa.x, pa.y, pb.x, pb.y, ae.bend);

                const chatLit =
                  highlights !== null && highlights.has(ae.from) && highlights.has(ae.to);
                const chatActive = Boolean(
                  chatLit &&
                    chatFocusId &&
                    (ae.from === chatFocusId || ae.to === chatFocusId),
                );
                const chatCold = highlights !== null && !chatLit && !chatActive;

                const hoverLit =
                  hot !== null &&
                  hotNeighbors.has(ae.from) &&
                  hotNeighbors.has(ae.to) &&
                  (ae.from === hot || ae.to === hot || ae.hop === 1);
                const isLiveHighlight =
                  ae.health === "active" && (ae.pulse || hoverLit || chatLit || chatActive);
                const nodeA = obsidian.byId.get(ae.from);
                const nodeB = obsidian.byId.get(ae.to);
                const typeCold =
                  focusType !== null &&
                  nodeA !== undefined &&
                  nodeB !== undefined &&
                  nodeA.type !== focusType &&
                  nodeB.type !== focusType;

                const cold =
                  chatCold ||
                  (hot !== null && !hoverLit && highlights === null) ||
                  (typeCold && !chatLit && !hoverLit);

                return (
                  <g key={ae.key}>
                    {isLiveHighlight && !cold ? (
                      <path
                        ref={(el) => {
                          const prev = ringEdgeElsRef.current.get(ae.key) ?? {
                            main: null,
                            glow: null,
                          };
                          prev.glow = el;
                          ringEdgeElsRef.current.set(ae.key, prev);
                        }}
                        d={d}
                        className="rings-fg-glow"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                    <path
                      ref={(el) => {
                        if (el) {
                          const prev = ringEdgeElsRef.current.get(ae.key) ?? {
                            main: null,
                            glow: null,
                          };
                          prev.main = el;
                          ringEdgeElsRef.current.set(ae.key, prev);
                        } else {
                          ringEdgeElsRef.current.delete(ae.key);
                        }
                      }}
                      d={d}
                      className="rings-link rings-fg-link"
                      vectorEffect="non-scaling-stroke"
                      data-hop={String(ae.hop)}
                      data-status={ae.health}
                      data-live-path={(ae.pulse && ae.health === "active") || undefined}
                      data-lit={hoverLit || undefined}
                      data-chat-lit={chatLit || undefined}
                      data-chat-active={chatActive || undefined}
                      data-cold={cold || undefined}
                    />
                  </g>
                );
              })}
            </g>
          ) : null}

          {/* Layer 4A: Capped <= 4 Animated Gliding Emerald Pulse Beads (paused while panning or morphing) */}
          {showRingSmil && displayRing ? (
            <g className="rings-signals" aria-hidden>
              {displayRing.pulsedEdges.map((ae, idx) => {
                const pa = settledPosOf(ae.from);
                const pb = settledPosOf(ae.to);
                const { d } = quadCurvePath(pa.x, pa.y, pb.x, pb.y, ae.bend);
                const dur = ae.hop === 1 ? "2.4s" : "2.9s";
                const begin = `${((idx * 0.48) % 2.1).toFixed(2)}s`;
                const rScale = Math.min(1.5, invScale);
                return (
                  <g key={`ring-pulse-${ae.key}`}>
                    <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={d} />
                    <circle r={7.2 * rScale} fill={`url(#${uid}-bead-grad)`} />
                    <circle className="rings-bead-core" r={2.3 * rScale} />
                  </g>
                );
              })}
            </g>
          ) : null}

          {/* Layer 4B: Capped <= 8 Animated Glowing Emerald Signal Dots for Live GraphChat Traversal */}
          {chatSignalPulses.length > 0 ? (
            <g className="rings-signals" aria-hidden>
              {chatSignalPulses.map((sig, idx) => {
                const rScale = Math.min(1.55, invScale);
                return (
                  <g key={`chat-sig-${sig.key}`}>
                    <animateMotion
                      dur={sig.strong ? "0.78s" : "1.35s"}
                      begin={`${((idx % 5) * 0.14).toFixed(2)}s`}
                      repeatCount="indefinite"
                      path={sig.path}
                    />
                    {sig.strong ? (
                      <>
                        <circle r={6.8 * rScale} fill={`url(#${uid}-bead-grad)`} />
                        <circle className="rings-bead-core" r={2.4 * rScale} />
                      </>
                    ) : (
                      <circle className="rings-signal-dot" r={2.9 * rScale} />
                    )}
                  </g>
                );
              })}
            </g>
          ) : null}

          {/* Layer 5A: Lightweight Dynamic Non-Ring Overlay (hover illumination, chat highlights, SSE ripples, labels) */}
          {dynamicNonRingNodes.length > 0 ? (
            <g className="rings-overlay-passive">
              {dynamicNonRingNodes.map((node) => {
                const chat = highlights?.get(node.id);
                const isChatFocus = chatFocusId === node.id;
                const chatRecent = Boolean(
                  chat && chat.at > 0 && nowMs - chat.at < CHAT_HOP_PULSE_MS,
                );
                const pulseAt = livePulses?.get(node.id);
                const pulsing =
                  pulseAt !== undefined && nowMs - pulseAt < LIVE_PULSE_DURATION_MS;
                const isHot = hot === node.id;
                const isRestHoverLit =
                  hot !== null && displayRing === null && (isHot || hotNeighbors.has(node.id));
                const chatStroke = chat ? highlightInk(chat.state, dark) : undefined;
                const showLabel = visibleNodeLabelIds.has(node.id) && !isChatFocus;
                const labelScale =
                  isHot || Boolean(chat)
                    ? Math.min(1.55, invScale)
                    : Math.min(1.22, invScale);
                const fontSize = 11.5 * labelScale;
                const r = node.restR;

                return (
                  <g
                    key={`ov-n-${node.id}`}
                    transform={`translate(${node.restX.toFixed(2)}, ${node.restY.toFixed(2)})`}
                  >
                    {isRestHoverLit || chat || isChatFocus ? (
                      <>
                        {node.isFeaturedHub && node.health === "active" ? (
                          <>
                            <circle r={13} fill={`url(#${uid}-halo-emerald)`} />
                            <circle
                              className="rings-hub-ring"
                              r={r + 3.6}
                              style={
                                isHot
                                  ? { stroke: "var(--r-sig-bright)", strokeWidth: 1.4 }
                                  : undefined
                              }
                            />
                          </>
                        ) : null}
                        {node.health === "review" ? (
                          <circle
                            className="rings-status-review"
                            r={r + 3.6}
                            style={
                              isHot ? { stroke: "var(--r-warn)", strokeWidth: 1.5 } : undefined
                            }
                          />
                        ) : null}
                        <circle
                          className={
                            node.health === "review"
                              ? "rings-dot rings-dot-review"
                              : node.isFeaturedHub || isHot
                                ? "rings-dot rings-dot-emerald"
                                : node.isOrphan
                                  ? "rings-dot rings-dot-orphan"
                                  : node.globalDegree >= 3
                                    ? "rings-dot rings-dot-bright"
                                    : "rings-dot rings-dot-muted"
                          }
                          r={isHot ? r * 1.32 : r}
                        />
                      </>
                    ) : null}

                    {pulsing ? (
                      <>
                        <circle className="rings-live-ring" r={r + 6.5} />
                        <circle
                          key={`pulse-${pulseAt}`}
                          className="rings-live-ripple"
                          r={r + 6.5}
                        />
                      </>
                    ) : null}

                    {chat ? (
                      <circle className="rings-chat" r={r + 6.8} stroke={chatStroke} />
                    ) : null}
                    {isChatFocus ? (
                      <circle
                        className="rings-hop-ring"
                        r={r + 10.5 * Math.min(1.45, invScale)}
                        style={
                          chat?.state === "cited" && chatStroke
                            ? { stroke: chatStroke }
                            : undefined
                        }
                      />
                    ) : null}
                    {chat && (isChatFocus || chatRecent) && chat.at > 0 ? (
                      <circle
                        key={`hop-${node.id}-${chat.at}`}
                        className="rings-hop-ripple"
                        r={r + 8.5 * Math.min(1.45, invScale)}
                        style={
                          chat.state === "cited" && chatStroke
                            ? { stroke: chatStroke }
                            : undefined
                        }
                      />
                    ) : null}

                    {showLabel ? (
                      <text
                        className="rings-label"
                        x={r + 9}
                        y={3.5}
                        textAnchor="start"
                        data-ring={-1}
                        data-review={node.health === "review" || undefined}
                        data-struck={node.vitality === "superseded" || undefined}
                        style={{
                          fontSize: `${fontSize.toFixed(1)}px`,
                          strokeWidth:
                            node.vitality === "superseded"
                              ? "0px"
                              : `${(3.8 * labelScale).toFixed(1)}px`,
                        }}
                      >
                        {trunc(node.title, 22)}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </g>
          ) : null}

          {/* Layer 5B: Focused Orbital Ring Nodes (small ~10-40 Ring 0/1/2 subset driven imperatively during morph) */}
          {displayRing ? (
            <g className="rings-fg-nodes">
              {displayRing.ringNodeIds.map((nodeId) => {
                const node = obsidian.byId.get(nodeId);
                if (!node) return null;
                const pos = livePosRef.current.get(node.id) ?? settledPosOf(node.id);
                const ring = displayRing.ringOf.get(node.id) ?? 0;
                const isFocusedCenter = ring === 0;

                const chat = highlights?.get(node.id);
                const isChatFocus = chatFocusId === node.id;
                const chatRecent = Boolean(
                  chat && chat.at > 0 && nowMs - chat.at < CHAT_HOP_PULSE_MS,
                );
                const pulseAt = livePulses?.get(node.id);
                const pulsing =
                  pulseAt !== undefined && nowMs - pulseAt < LIVE_PULSE_DURATION_MS;
                const isTeam = Boolean(teamIds?.has(node.id));
                const isHot = hot === node.id;
                const isNeighborHot = hot !== null && hotNeighbors.has(node.id);
                const isTypeMatch = focusType !== null && node.type === focusType;
                const typeDim = focusType !== null && !isTypeMatch && !isHot && !isChatFocus;

                let nodeOpacity = 1;
                if (highlights !== null) {
                  nodeOpacity = chat || isChatFocus ? 1 : 0.14;
                } else if (typeDim) {
                  nodeOpacity = 0.18;
                } else if (hot !== null && !isNeighborHot && !isFocusedCenter) {
                  nodeOpacity = 0.42;
                }
                if (isHot || isChatFocus || (chat && highlights !== null)) {
                  nodeOpacity = 1;
                }

                const r =
                  ring === 0
                    ? 7.2
                    : ring === 1
                      ? node.health === "review"
                        ? 5.0
                        : 4.8
                      : 3.5;
                const hitR = Math.max(r + 8, 12 * hitScale);

                // O(1) lookup via precomputed `displayRing.pulsedNodeIds`.
                const isLiveHighlightNode =
                  node.health === "active" &&
                  (ring === 0 ||
                    node.vitality === "thriving" ||
                    isHot ||
                    displayRing.pulsedNodeIds.has(node.id));

                const chatStroke = chat ? highlightInk(chat.state, dark) : undefined;
                const showLabel =
                  !isMorphing && visibleNodeLabelIds.has(node.id) && !isChatFocus;

                let anchor: "start" | "end" | "middle" = "start";
                let lx = r + 9;
                let ly = 3.5;
                let subAbove = false;
                const labelScale =
                  isFocusedCenter || isHot || Boolean(chat)
                    ? Math.min(1.55, invScale)
                    : Math.min(1.22, invScale);

                if (isFocusedCenter) {
                  anchor = "middle";
                  lx = 0;
                  ly = 31 * labelScale;
                } else {
                  const ang = displayRing.angleOf.get(node.id) ?? 0;
                  const cosA = Math.cos(ang);
                  const sinA = Math.sin(ang);
                  const isTop = sinA < -0.82;
                  const isBottom = sinA > 0.82;
                  const pad = (ring === 1 ? 14 : 13) * labelScale;
                  if (isTop) {
                    anchor = "middle";
                    lx = 0;
                    ly = -pad - 2;
                    subAbove = true;
                  } else if (isBottom) {
                    anchor = "middle";
                    lx = 0;
                    ly = pad + 8 * labelScale;
                  } else if (cosA >= 0) {
                    anchor = "start";
                    lx = pad;
                    ly = (ring === 1 ? (sinA >= 0 ? 10 : -4) : 3.5) * labelScale;
                  } else {
                    anchor = "end";
                    lx = -pad;
                    ly = (ring === 1 ? (sinA >= 0 ? 10 : -4) : 3.5) * labelScale;
                  }
                }

                const baseFont = isFocusedCenter ? 14.5 : ring === 1 ? 12.2 : 11.2;
                const fontSize = baseFont * labelScale;

                return (
                  <g
                    key={node.id}
                    ref={(el) => {
                      if (el) ringNodeElsRef.current.set(node.id, el);
                      else ringNodeElsRef.current.delete(node.id);
                    }}
                    className="rings-node"
                    transform={`translate(${pos.x.toFixed(2)}, ${pos.y.toFixed(2)})`}
                    style={
                      {
                        opacity: nodeOpacity.toFixed(3),
                        "--ring-type-color": typeColor(node.type, dark),
                      } as CSSProperties
                    }
                    data-ring={ring}
                    data-status={node.health}
                    data-hub={node.isFeaturedHub || undefined}
                    data-hot={isHot || undefined}
                    data-type-match={isTypeMatch || undefined}
                    data-chat-focus={isChatFocus || undefined}
                    tabIndex={0}
                    role="button"
                    aria-label={
                      isFocusedCenter
                        ? `${node.title}, ${node.type}, focused`
                        : `${node.title}, ${node.type}, ${ring} ${ring === 1 ? "hop" : "hops"} away`
                    }
                    onPointerEnter={() => handleNodeEnter(node.id)}
                    onPointerLeave={handleNodeLeave}
                    onFocus={() => handleNodeEnter(node.id)}
                    onBlur={handleNodeLeave}
                    onClick={(event) => handleNodePress(node.id, event)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        handleNodePress(node.id, event);
                      }
                    }}
                  >
                    <g className="rings-mark">
                      <circle className="rings-hit" r={hitR} />

                      {isFocusedCenter ? (
                        <>
                          <circle
                            r={27}
                            fill={
                              node.health === "review"
                                ? `url(#${uid}-halo-amber)`
                                : `url(#${uid}-halo-emerald)`
                            }
                          />
                          <circle
                            className={
                              node.health === "review"
                                ? "rings-center-ring rings-center-ring-review"
                                : "rings-center-ring"
                            }
                            r={14.5}
                          />
                          <circle
                            className={
                              node.health === "review"
                                ? "rings-dot rings-dot-review"
                                : "rings-dot rings-dot-emerald"
                            }
                            r={r}
                          />
                          {node.health === "active" ? (
                            <circle className="rings-dot-core" r={3.0} />
                          ) : null}
                        </>
                      ) : node.health === "review" ? (
                        <>
                          <circle r={r + 10.5} fill={`url(#${uid}-halo-amber)`} />
                          <circle className="rings-status-review" r={r + 4.8} />
                          <circle className="rings-dot rings-dot-review" r={r} />
                        </>
                      ) : isLiveHighlightNode ? (
                        <>
                          <circle r={r + 12} fill={`url(#${uid}-halo-emerald)`} />
                          <circle
                            className="rings-ring-halo rings-ring-halo-emerald"
                            r={r + 4.2}
                          />
                          <circle className="rings-dot rings-dot-emerald" r={r} />
                          <circle className="rings-dot-core" r={1.9} />
                        </>
                      ) : (
                        <>
                          <circle
                            className="rings-ring-halo"
                            data-ring={ring}
                            r={r + 3.2}
                          />
                          <circle className="rings-dot" data-ring={ring} r={r} />
                        </>
                      )}

                      {isTypeMatch ? (
                        <circle className="rings-type-ring" r={r + 5.2} />
                      ) : null}

                      {isTeam && !chat ? (
                        <circle className="rings-team-ring" r={r + 6.5} />
                      ) : null}

                      {pulsing ? (
                        <>
                          <circle className="rings-live-ring" r={r + 6.5} />
                          <circle
                            key={`pulse-${pulseAt}`}
                            className="rings-live-ripple"
                            r={r + 6.5}
                          />
                        </>
                      ) : null}

                      {chat ? (
                        <circle className="rings-chat" r={r + 6.8} stroke={chatStroke} />
                      ) : null}
                      {isChatFocus ? (
                        <circle
                          className="rings-hop-ring"
                          r={r + 10.5 * Math.min(1.45, invScale)}
                          style={
                            chat?.state === "cited" && chatStroke
                              ? { stroke: chatStroke }
                              : undefined
                          }
                        />
                      ) : null}
                      {chat && (isChatFocus || chatRecent) && chat.at > 0 ? (
                        <circle
                          key={`hop-${node.id}-${chat.at}`}
                          className="rings-hop-ripple"
                          r={r + 8.5 * Math.min(1.45, invScale)}
                          style={
                            chat.state === "cited" && chatStroke
                              ? { stroke: chatStroke }
                              : undefined
                          }
                        />
                      ) : null}
                    </g>

                    {showLabel ? (
                      <g className="rings-label-group">
                        <text
                          className="rings-label"
                          x={lx}
                          y={ly}
                          textAnchor={anchor}
                          data-ring={ring}
                          data-live={isLiveHighlightNode || undefined}
                          data-review={node.health === "review" || undefined}
                          data-struck={node.vitality === "superseded" || undefined}
                          style={{
                            fontSize: `${fontSize.toFixed(1)}px`,
                            strokeWidth:
                              node.vitality === "superseded"
                                ? "0px"
                                : `${(3.8 * labelScale).toFixed(1)}px`,
                          }}
                        >
                          {trunc(node.title, isFocusedCenter ? 36 : ring === 1 ? 26 : 22)}
                        </text>
                        {ring === 1 && node.vitality && REVIEW_VITALITY[node.vitality] ? (
                          <text
                            className="rings-label-sub"
                            x={lx}
                            y={ly + (subAbove ? -13 : 12.5) * labelScale}
                            textAnchor={anchor}
                            style={{ fontSize: `${(9.5 * labelScale).toFixed(1)}px` }}
                          >
                            {REVIEW_VITALITY[node.vitality]!.toLowerCase()}
                          </text>
                        ) : null}
                      </g>
                    ) : null}
                  </g>
                );
              })}
            </g>
          ) : null}
        </g>
      </svg>

      {/* Quiet floating topic cluster labels at rest (frame-locked imperatively on pan/zoom/glide) */}
      {visibleClusterLabels.length > 0 ? (
        <div
          ref={clusterLabelsContainerRef}
          className="rings-cluster-labels"
          aria-hidden
          style={{ opacity: restLabelOpacity.toFixed(3) }}
        >
          {visibleClusterLabels.map((cl) => (
            <div
              key={`cl-${cl.clusterId}`}
              ref={(el) => {
                if (el) clusterLabelElsRef.current.set(cl.clusterId, el);
                else clusterLabelElsRef.current.delete(cl.clusterId);
              }}
              className="rings-cluster-label"
              data-dim={(hot !== null || focusType !== null) || undefined}
              style={{
                left: `${(cl.x * liveCam.k + liveCam.tx).toFixed(1)}px`,
                top: `${(cl.y * liveCam.k + liveCam.ty).toFixed(1)}px`,
              }}
            >
              <span className="rings-cluster-name">{cl.title}</span>
              <span className="rings-cluster-count">{cl.count}</span>
            </div>
          ))}
        </div>
      ) : null}

      {/* Crisp screen-space floating HOP pill on the currently visited live GraphChat node */}
      {chatFocusNode && chatFocusHighlight && chatFocusScreen && chatFocusInView ? (
        <div
          ref={hopPillRef}
          className="rings-hop-pill"
          style={{
            left: clamp(chatFocusScreen.x, 96, width - 96),
            top: clamp(chatFocusScreen.y - 26, 16, height - 110),
          }}
        >
          <span
            className="rings-hop-pill-tag"
            style={{ color: highlightInk(chatFocusHighlight.state, dark) }}
          >
            {CHAT_STATE_SHORT[chatFocusHighlight.state]}
          </span>
          <span className="rings-hop-pill-title">{trunc(chatFocusNode.title, 34)}</span>
        </div>
      ) : null}

      {/* Clean hover preview card (with quiet +N indicator when unloaded links exist) */}
      {hotNode && hotScreen && hotNode.id !== activeFocusId && !panning ? (
        <div
          ref={hoverCardRef}
          className="rings-card"
          style={{
            left: clamp(
              hotScreen.x + (hotScreen.x > width / 2 ? -258 : 20),
              12,
              Math.max(12, width - 256),
            ),
            top: clamp(
              hotScreen.y < height / 2 ? hotScreen.y + 20 : hotScreen.y - 138,
              12,
              Math.max(12, height - 208),
            ),
          }}
        >
          <div className="rings-card-type">
            <span
              className="rings-card-swatch"
              style={{ background: typeColor(hotNode.type, dark) }}
              aria-hidden
            />
            <span>{hotNode.type}</span>
            {hotNode.vitality && REVIEW_VITALITY[hotNode.vitality] ? (
              <span className="rings-card-status">{REVIEW_VITALITY[hotNode.vitality]}</span>
            ) : null}
            <span className="rings-card-hops">
              {hotRing > 0
                ? `${hotRing} hop${hotRing > 1 ? "s" : ""}`
                : hotNode.globalDegree === 0
                  ? "Unlinked"
                  : `${hotNode.degree} ${hotNode.degree === 1 ? "link" : "links"}`}
              {hotNode.unloadedLinks > 0 ? (
                <span className="rings-card-more">+{hotNode.unloadedLinks}</span>
              ) : null}
            </span>
          </div>
          <div
            className="rings-card-title"
            data-struck={hotNode.vitality === "superseded" || undefined}
          >
            {hotNode.title}
          </div>
          {hotParentNode && hotParentMeta && hotRing > 0 ? (
            <div className="rings-card-via">
              {hotParentMeta.outbound ? (
                <>
                  {trunc(hotParentNode.title, 24)}{" "}
                  <b>{hotParentMeta.predicate.replace(/_/g, " ")}</b> this
                </>
              ) : (
                <>
                  this <b>{hotParentMeta.predicate.replace(/_/g, " ")}</b>{" "}
                  {trunc(hotParentNode.title, 24)}
                </>
              )}
            </div>
          ) : null}
          <div
            className="rings-card-hint"
            data-expandable={hotNode.unloadedLinks > 0 || undefined}
          >
            {hotNode.unloadedLinks > 0
              ? `${hotNode.unloadedLinks} more ${hotNode.unloadedLinks === 1 ? "link" : "links"} — click to load`
              : activeFocusId
                ? "Click to re-center rings"
                : "Click to inspect rings"}
          </div>
        </div>
      ) : null}

      {/* Minimal Compact Bottom Bar: zoom (− / Fit / +), honest memory readout, and `Full graph Esc` */}
      <div className="rings-ctl" role="group" aria-label="Graph controls">
        <div className="rings-zoom" role="group" aria-label="Zoom controls">
          <button
            type="button"
            className="rings-ctl-btn rings-zoom-btn"
            onClick={() => zoomBy(1 / 1.35)}
            title="Zoom out (−)"
            aria-label="Zoom out"
          >
            <Minus size={13} strokeWidth={2.2} />
          </button>
          <button
            type="button"
            className="rings-ctl-btn rings-zoom-btn rings-zoom-fit"
            onClick={() => {
              playTick(0.35);
              chatCamInterruptedRef.current = false;
              userPannedWhileFocusedRef.current = false;
              fitCurrent(true);
            }}
            title="Fit graph (0)"
            aria-label="Fit graph"
          >
            <Maximize2 size={12} strokeWidth={2.1} />
          </button>
          <button
            type="button"
            className="rings-ctl-btn rings-zoom-btn"
            onClick={() => zoomBy(1.35)}
            title="Zoom in (+)"
            aria-label="Zoom in"
          >
            <Plus size={13} strokeWidth={2.2} />
          </button>
        </div>

        <span className="rings-ctl-div" aria-hidden />

        <div className="rings-stats" aria-label="Memory counts">
          {ringMorph ? (
            <>
              <span className="rings-stat">
                <RollingFig value={ringMorph.ring1Count} reducedMotion={still} />
                <span>direct</span>
              </span>
              {ringMorph.ring2Count > 0 ? (
                <>
                  <span className="rings-sep" aria-hidden>
                    ·
                  </span>
                  <span className="rings-stat">
                    <RollingFig value={ringMorph.ring2Count} reducedMotion={still} />
                    <span>2-hop</span>
                  </span>
                </>
              ) : null}
              <span className="rings-sep" aria-hidden>
                ·
              </span>
              <span className="rings-stat">
                <RollingFig value={totalNodes} reducedMotion={still} />
                <span>total</span>
              </span>
            </>
          ) : (
            <>
              <span className="rings-stat">
                <RollingFig value={obsidian.nodes.length} reducedMotion={still} />
                {isCapped ? (
                  <>
                    <span>of</span>
                    <b className="rings-fig-static">{totalNodes.toLocaleString()}</b>
                    <span>memories</span>
                  </>
                ) : (
                  <span>{obsidian.nodes.length === 1 ? "memory" : "memories"}</span>
                )}
              </span>
              <span className="rings-sep" aria-hidden>
                ·
              </span>
              <span className="rings-stat">
                <RollingFig value={totalEdges} reducedMotion={still} />
                <span>{totalEdges === 1 ? "link" : "links"}</span>
              </span>
              {totalReview > 0 ? (
                <>
                  <span className="rings-sep" aria-hidden>
                    ·
                  </span>
                  <span className="rings-stat" data-review>
                    <span className="rings-stat-dot rings-stat-dot-amber" aria-hidden />
                    <RollingFig value={totalReview} reducedMotion={still} />
                    <span>review</span>
                  </span>
                </>
              ) : null}
            </>
          )}
        </div>

        {activeFocusId ? (
          <>
            <span className="rings-ctl-div" aria-hidden />
            <button
              type="button"
              className="rings-full-btn"
              onClick={() => {
                playTick(0.32);
                onSelect(null);
              }}
            >
              <span>Full graph</span>
              <kbd className="rings-kbd">Esc</kbd>
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
