import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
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
 * - Resting state (`focusNodeId === null`):
 *   Deterministic force-directed Obsidian layout placing 100% of `snapshot.nodes`
 *   (zero caps, zero dropped nodes) with natural clusters, 0-degree orphans along
 *   the calm outer perimeter, and quiet floating cluster labels at rest.
 *
 * - Focused state (`focusNodeId !== null`):
 *   Smooth ~460ms rAF morph (instant under `prefers-reduced-motion`) gliding the
 *   focused node to center (0, 0), its 1-hop neighbors onto Ring 1, and its 2-hop
 *   neighbors onto Ring 2 along non-crossing weighted angular sectors with curved
 *   Bezier paths, animated glowing emerald pulse beads, warm amber superseded
 *   markers, and the rest of the galaxy softly receding behind (~13% opacity).
 *
 * - Live `Ask the graph` (`GraphChat`) traversal works seamlessly in both resting
 *   and morphed states with illuminated emerald paths, traveling signal beads,
 *   pulsing hop ring + crisp `HOP` pill, and `fitNodes` camera framing.
 */

export type RingsHandle = {
  fit: () => void;
  fitNodes: (nodeIds: string[]) => void;
};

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
  degree: number;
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
  angleOf: Map<string, number>;
  parentOf: Map<string, { parentId: string; predicate: string; outbound: boolean }>;
  targetPos: Map<string, { x: number; y: number }>;
  activeEdges: ActiveRingEdge[];
  activeEdgeKeys: Set<string>;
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
const LIVE_PULSE_DURATION_MS = 2200;
const CHAT_HOP_PULSE_MS = 1400;
const CHAT_PAN_INTERVAL_MS = 420;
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
 * Deterministic organic Obsidian force-directed layout placing 100% of `snapshot.nodes`.
 * Connected components form cohesive natural clusters, bridges remain whisper-thin,
 * 0-degree orphans drift cleanly along the calm outer perimeter, and top clusters get
 * quiet floating topic labels.
 */
function computeObsidianLayout(snapshot: GraphSnapshot): ObsidianLayout {
  const rawNodes = snapshot.nodes;
  if (rawNodes.length === 0) {
    return {
      nodes: [],
      byId: new Map(),
      edges: [],
      adjacent: new Map(),
      clusterLabels: [],
      restBounds: { minX: -160, maxX: 160, minY: -160, maxY: 160 },
      reviewCount: 0,
    };
  }

  const rawById = new Map(rawNodes.map((n) => [n.id, n]));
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
  for (const edge of snapshot.edges) {
    if (edge.expiredAt || edge.fromNodeId === edge.toNodeId) continue;
    if (!rawById.has(edge.fromNodeId) || !rawById.has(edge.toNodeId)) continue;
    const key =
      edge.fromNodeId < edge.toNodeId
        ? `${edge.fromNodeId}|${edge.toNodeId}`
        : `${edge.toNodeId}|${edge.fromNodeId}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    rawEdges.push({
      key,
      from: edge.fromNodeId,
      to: edge.toNodeId,
      predicate: edge.predicate,
    });
    addAdj(edge.fromNodeId, edge.toNodeId, edge.predicate, true);
    addAdj(edge.toNodeId, edge.fromNodeId, edge.predicate, false);
  }

  const degreeOf = (id: string) => adjacent.get(id)?.length ?? 0;
  const sortByImportance = (a: string, b: string) => {
    const degDiff = degreeOf(b) - degreeOf(a);
    if (degDiff !== 0) return degDiff;
    const na = rawById.get(a)!;
    const nb = rawById.get(b)!;
    if (nb.accessCount !== na.accessCount) return nb.accessCount - na.accessCount;
    return na.title.localeCompare(nb.title) || a.localeCompare(b);
  };

  // 1. Partition into connected components (size >= 2) and 0-degree orphans.
  const visited = new Set<string>();
  const multiComponents: string[][] = [];
  const orphanIds: string[] = [];

  for (const node of rawNodes) {
    if (visited.has(node.id)) continue;
    if (degreeOf(node.id) === 0) {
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
      // Select K well-separated hub seeds inside this large component.
      const targetK = clamp(Math.round(Math.sqrt(comp.length / 4.2)), 2, 6);
      const seeds: string[] = [];
      const blocked = new Set<string>();

      for (const candidate of comp) {
        if (seeds.length >= targetK) break;
        if (blocked.has(candidate)) continue;
        seeds.push(candidate);
        // Block immediate 1-hop neighbors so hubs sit in distinct neighborhoods.
        blocked.add(candidate);
        for (const nbr of adjacent.get(candidate) ?? []) {
          blocked.add(nbr.id);
        }
      }
      if (seeds.length === 0) seeds.push(comp[0]!);

      // Multi-source BFS from hub seeds to partition component cleanly.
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

  // Mark top 4-6 largest clusters as featured hubs (for subtle emerald hub accent & quiet floating labels).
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

  // 3. Initial deterministic cluster centers & node seeding.
  const connectedIds: string[] = [];
  for (const cl of clusters) {
    for (const id of cl.members) connectedIds.push(id);
  }
  const connectedCount = connectedIds.length;
  const baseSpread = Math.max(150, Math.sqrt(Math.max(12, connectedCount)) * 34);

  rankedClusters.forEach((cl, rank) => {
    if (rankedClusters.length === 1) {
      cl.cx = 0;
      cl.cy = 0;
    } else if (rank === 0 && rankedClusters.length >= 4) {
      // Primary cluster sits subtly off-center for organic galaxy asymmetry.
      cl.cx = -16;
      cl.cy = -10;
    } else if (rank < 7) {
      const slot = rankedClusters.length >= 4 ? rank - 1 : rank;
      const ringCount = rankedClusters.length >= 4 ? Math.min(6, rankedClusters.length - 1) : rankedClusters.length;
      const ang = -Math.PI * 0.72 + (slot / Math.max(1, ringCount)) * TAU + (hash01(cl.hubId) - 0.5) * 0.18;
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
    const isHub = cl.hubId === id;
    isHubArr[i] = isHub ? 1 : 0;
    clusterArr[i] = cid;
    const h1 = hash01(`${id}:a`);
    const h2 = hash01(`${id}:r`);
    const ang = h1 * TAU;
    const dist = isHub ? 3 : 28 + h2 * Math.min(110, 26 + Math.sqrt(cl.members.length) * 18);
    xs[i] = cl.cx + Math.cos(ang) * dist;
    ys[i] = cl.cy + Math.sin(ang) * dist;
  }

  // Indexed edges among connected nodes for fast inner loop.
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

  // 4. Synchronous deterministic force-directed relaxation (~112 ticks).
  const ticks = connectedCount > 450 ? 92 : 114;
  const useQuadtree = connectedCount > 140;

  for (let iter = 0; iter < ticks; iter++) {
    const alpha = Math.max(0.04, 1 - iter / (ticks + 10));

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
          const rep = same ? 1600 : 2350;
          const f = (rep / d2) * alpha;
          let fx = (dx / d) * f;
          let fy = (dy / d) * f;
          const minSep = same ? 34 : 52;
          if (d < minSep) {
            const push = ((minSep - d) / minSep) * 1.45 * alpha;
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

    // Spring attraction along edges.
    for (let i = 0; i < simEdges.length; i++) {
      const e = simEdges[i]!;
      const dx = xs[e.b]! - xs[e.a]!;
      const dy = ys[e.b]! - ys[e.a]!;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const ideal = e.bridge ? 195 : e.touchesHub ? 70 : 50;
      const k = e.bridge ? 0.011 : 0.056;
      const f = (d - ideal) * k * alpha;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      vx[e.a]! += fx;
      vy[e.a]! += fy;
      vx[e.b]! -= fx;
      vy[e.b]! -= fy;
    }

    // Gentle cluster gravity & damped integration.
    for (let i = 0; i < connectedCount; i++) {
      const cl = clusters[clusterArr[i]!]!;
      const g = isHubArr[i] === 1 ? 0.068 : 0.016;
      vx[i]! += (cl.cx - xs[i]!) * g * alpha;
      vy[i]! += (cl.cy - ys[i]!) * g * alpha;
      vx[i]! *= 0.80;
      vy[i]! *= 0.80;
      const speed = Math.hypot(vx[i]!, vy[i]!);
      if (speed > 40) {
        const s = 40 / speed;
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
  let maxConnectedR = 0;
  for (let i = 0; i < connectedCount; i++) {
    xs[i]! -= shiftX;
    ys[i]! -= shiftY;
    const r = Math.hypot(xs[i]!, ys[i]!);
    if (r > maxConnectedR) maxConnectedR = r;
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
    const deg = degreeOf(id);
    const health = healthOf(raw.vitality);
    if (health === "review") reviewCount++;
    const restR = isFeaturedHub ? 4.8 : isHub ? 4.0 : Math.min(3.5, 2.0 + deg * 0.22);
    const item: ObsidianNode = {
      id,
      title: raw.title,
      type: raw.type,
      vitality: raw.vitality,
      health,
      degree: deg,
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

  // Place 100% of 0-degree orphans gracefully along the calm outer perimeter.
  if (orphanIds.length > 0) {
    let shellR = connectedCount > 0 ? Math.max(150, maxConnectedR + 68) : 120;
    let cursor = 0;
    let shellIdx = 0;
    while (cursor < orphanIds.length) {
      const circumference = TAU * shellR;
      const cap = Math.max(8, Math.floor(circumference / 34));
      const count = Math.min(cap, orphanIds.length - cursor);
      const startPhase = 0.22 + shellIdx * 0.41;

      for (let s = 0; s < count; s++) {
        const id = orphanIds[cursor + s]!;
        const raw = rawById.get(id)!;
        const health = healthOf(raw.vitality);
        if (health === "review") reviewCount++;
        const jitterA = (hash01(`${id}:oa`) - 0.5) * (TAU / Math.max(8, count)) * 0.34;
        const jitterR = (hash01(`${id}:or`) - 0.5) * 24;
        const ang = startPhase + (s / count) * TAU + jitterA;
        const rx = (shellR + jitterR) * (connectedCount > 0 ? 1.08 : 1.0);
        const ry = (shellR + jitterR) * (connectedCount > 0 ? 0.94 : 1.0);
        const item: ObsidianNode = {
          id,
          title: raw.title,
          type: raw.type,
          vitality: raw.vitality,
          health,
          degree: 0,
          accessCount: raw.accessCount,
          clusterId: -1,
          isHub: false,
          isFeaturedHub: false,
          isOrphan: true,
          restX: Math.cos(ang) * rx,
          restY: Math.sin(ang) * ry,
          restR: 2.0,
        };
        nodes.push(item);
        byId.set(id, item);
      }
      cursor += count;
      shellIdx++;
      shellR += 36;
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
    // Position quietly at the clean upper (or lower) crest of the cluster silhouette.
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

  // 8. Compute resting bounding box for 100% of nodes.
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
  };
}

/**
 * Compute smooth Orbital Ring Morph targets around `focusId`:
 * - Center node -> (0, 0)
 * - 1-hop neighbors -> Ring 1 (`r1`), preserving natural Obsidian angular order to minimize crossing
 * - 2-hop neighbors -> Ring 2 (`r2`), weighted non-crossing angular sectors around their Ring 1 parents
 * - Background galaxy -> gently breathes outside `clearRadius` so the ring stage stays pristine
 */
function computeRingMorph(obsidian: ObsidianLayout, focusId: string): RingMorphLayout | null {
  const centerNode = obsidian.byId.get(focusId);
  if (!centerNode) return null;

  const ringOf = new Map<string, 0 | 1 | 2>([[focusId, 0]]);
  const angleOf = new Map<string, number>([[focusId, 0]]);
  const parentOf = new Map<string, { parentId: string; predicate: string; outbound: boolean }>();
  const targetPos = new Map<string, { x: number; y: number }>([[focusId, { x: 0, y: 0 }]]);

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
      return nb.degree - na.degree || na.title.localeCompare(nb.title);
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
    // Sort this parent's 2-hop children by natural Obsidian angle around the parent.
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
    const startAngle = naturalAngleFromCenter(r1Ids[0]!) - (weights[0]! / Math.max(1e-6, totalW)) * Math.PI;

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

    // Place Ring 2 children inside each Ring 1 parent's weighted angular sector.
    const r2Ordered: Array<{ id: string; ang: number }> = [];
    for (const pId of r1Ids) {
      const kids = r2ByParent.get(pId) ?? [];
      if (kids.length === 0) continue;
      const pAng = angleOf.get(pId) ?? 0;
      const span = Math.min(sectorSpan.get(pId) ?? 0.6, Math.max(0.36, kids.length * 0.28));
      kids.forEach((cid, idx) => {
        const offset =
          kids.length === 1 ? 0 : ((idx / (kids.length - 1)) - 0.5) * span * 0.84;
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
      // Gently prefer the calm upper-left quadrant (~ -2.14 rad).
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

  // 6. Push any non-focused background galaxy nodes outside the orbital clearing so the rings stay crisp.
  const clearRadius = (r2Ids.length > 0 ? r2 : r1) + 78;
  for (const n of obsidian.nodes) {
    if (ringOf.has(n.id)) continue;
    const dx = n.restX;
    const dy = n.restY;
    const dist = Math.hypot(dx, dy);
    if (dist < clearRadius) {
      const ang = dist > 0.5 ? Math.atan2(dy, dx) : hash01(n.id) * TAU;
      const pushedR = clearRadius + 24 + (dist / Math.max(1, clearRadius)) * 46;
      targetPos.set(n.id, {
        x: Math.cos(ang) * pushedR,
        y: Math.sin(ang) * pushedR,
      });
    } else {
      targetPos.set(n.id, {
        x: dx * 1.07,
        y: dy * 1.07,
      });
    }
  }

  // 7. Build active curved Bezier edges inside the focused neighborhood.
  const activeEdges: ActiveRingEdge[] = [];
  const activeEdgeKeys = new Set<string>();

  // Rank Ring 1 healthy nodes so we pulse up to 6 active live paths cleanly without clutter.
  const healthyR1Ranked = r1Ids
    .filter((id) => obsidian.byId.get(id)?.health === "active")
    .sort((a, b) => {
      const na = obsidian.byId.get(a)!;
      const nb = obsidian.byId.get(b)!;
      const aScore = (na.vitality === "thriving" ? 10 : 0) + na.degree + (r2ByParent.get(a)?.length ?? 0);
      const bScore = (nb.vitality === "thriving" ? 10 : 0) + nb.degree + (r2ByParent.get(b)?.length ?? 0);
      return bScore - aScore || na.title.localeCompare(nb.title);
    });
  const pulsedR1 = new Set(healthyR1Ranked.slice(0, 4));

  for (const edge of obsidian.edges) {
    const rA = ringOf.get(edge.from);
    const rB = ringOf.get(edge.to);
    if (rA === undefined || rB === undefined) continue;

    if (rA === 0 || rB === 0) {
      const childId = rA === 0 ? edge.to : edge.from;
      const idx = r1Ids.indexOf(childId);
      activeEdgeKeys.add(edge.key);
      activeEdges.push({
        key: edge.key,
        from: focusId,
        to: childId,
        predicate: edge.predicate,
        hop: 1,
        health: edge.health,
        bend: idx % 2 === 0 ? 0.13 : -0.11,
        pulse: edge.health === "active" && pulsedR1.has(childId),
      });
    } else if (
      (rA === 1 && rB === 2 && parentOf.get(edge.to)?.parentId === edge.from) ||
      (rB === 1 && rA === 2 && parentOf.get(edge.from)?.parentId === edge.to)
    ) {
      const pId = rA === 1 ? edge.from : edge.to;
      const cId = rA === 1 ? edge.to : edge.from;
      const siblings = r2ByParent.get(pId) ?? [];
      const sIdx = siblings.indexOf(cId);
      activeEdgeKeys.add(edge.key);
      activeEdges.push({
        key: edge.key,
        from: pId,
        to: cId,
        predicate: edge.predicate,
        hop: 2,
        health: edge.health,
        bend: sIdx % 2 === 0 ? 0.11 : -0.1,
        pulse: edge.health === "active" && pulsedR1.has(pId) && sIdx === 0,
      });
    } else {
      // Subtle local cross-link between ring nodes.
      activeEdgeKeys.add(edge.key);
      activeEdges.push({
        key: edge.key,
        from: edge.from,
        to: edge.to,
        predicate: edge.predicate,
        hop: "chord",
        health: edge.health,
        bend: 0.14,
        pulse: false,
      });
    }
  }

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
    angleOf,
    parentOf,
    targetPos,
    activeEdges,
    activeEdgeKeys,
    ring1Count: r1Ids.length,
    ring2Count: r2Ids.length,
    focusBounds,
  };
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
          transition={{
            y: { duration: 0.22, ease: OUT },
            opacity: { duration: 0.16, ease: "easeOut" },
          }}
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </b>
  );
}

export default function Rings({
  ref: forwardedRef,
  snapshot,
  focusNodeId,
  width,
  height,
  dark,
  highlights,
  chatFocusId = null,
  hudOpen = false,
  externalHoverId,
  focusType = null,
  teamIds,
  livePulses,
  livePulseVersion: _livePulseVersion = 0,
  onHover,
  onSelect,
}: {
  ref?: Ref<RingsHandle>;
  snapshot: GraphSnapshot;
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
  externalHoverId: string | null;
  /** Optional node type filter from GraphView: dims non-matching node types cleanly. */
  focusType?: NodeType | null;
  /** Optional set of team node IDs to wear a subtle emerald ring in `All` scope. */
  teamIds?: Set<string>;
  /** Live SSE timestamps by node id for subtle emerald ripples. */
  livePulses?: Map<string, number>;
  /** Monotonic version counter bumped whenever livePulses mutates. */
  livePulseVersion?: number;
  onHover: (id: string | null) => void;
  onSelect: (id: string | null) => void;
}) {
  const uid = useId();
  const still = usePrefersReducedMotion();
  const compact = width < 1040;

  // 1. Memoized deterministic Obsidian layout (100% of nodes, stable by snapshot signature).
  const layoutSig = useMemo(() => {
    const nKey = snapshot.nodes.map((n) => `${n.id}:${n.vitality ?? ""}`).join(",");
    const eKey = snapshot.edges
      .filter((e) => !e.expiredAt && e.fromNodeId !== e.toNodeId)
      .map((e) => `${e.fromNodeId}>${e.toNodeId}`)
      .join(",");
    return `${nKey}#${eKey}`;
  }, [snapshot]);

  const obsidian = useMemo(
    () => computeObsidianLayout(snapshot),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layoutSig],
  );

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

  // 3. Smooth ~460ms rAF position & morph-progress interpolation.
  type MorphSnapshot = {
    progress: number;
    settled: boolean;
    positions: Map<string, { x: number; y: number }>;
  };

  const makeTargetPositions = useCallback(
    (obs: ObsidianLayout, rm: RingMorphLayout | null) => {
      const m = new Map<string, { x: number; y: number }>();
      for (const n of obs.nodes) {
        const tp = rm?.targetPos.get(n.id);
        m.set(n.id, tp ? { x: tp.x, y: tp.y } : { x: n.restX, y: n.restY });
      }
      return m;
    },
    [],
  );

  const [morphState, setMorphState] = useState<MorphSnapshot>(() => ({
    progress: activeFocusId ? 1 : 0,
    settled: true,
    positions: makeTargetPositions(obsidian, ringMorph),
  }));
  const morphStateRef = useRef<MorphSnapshot>(morphState);
  morphStateRef.current = morphState;
  const morphRafRef = useRef(0);
  const prevSigRef = useRef(layoutSig);
  const prevFocusRef = useRef<string | null>(activeFocusId);

  useEffect(() => {
    const targetProgress = activeFocusId ? 1 : 0;
    const targetPositions = makeTargetPositions(obsidian, ringMorph);
    const sigChanged = prevSigRef.current !== layoutSig;
    const focusChanged = prevFocusRef.current !== activeFocusId;
    prevSigRef.current = layoutSig;
    prevFocusRef.current = activeFocusId;

    if (!sigChanged && !focusChanged) return;

    if (morphRafRef.current) {
      cancelAnimationFrame(morphRafRef.current);
      morphRafRef.current = 0;
    }

    if (still || sigChanged) {
      if (!activeFocusId) lastRingMorphRef.current = null;
      const settled = { progress: targetProgress, settled: true, positions: targetPositions };
      morphStateRef.current = settled;
      setMorphState(settled);
      return;
    }

    const fromProgress = morphStateRef.current.progress;
    const fromPositions = new Map<string, { x: number; y: number }>();
    for (const n of obsidian.nodes) {
      const cur = morphStateRef.current.positions.get(n.id);
      fromPositions.set(n.id, cur ? { x: cur.x, y: cur.y } : { x: n.restX, y: n.restY });
    }

    const t0 = performance.now();
    const step = (now: number) => {
      const raw = clamp((now - t0) / MORPH_MS, 0, 1);
      const e = easeOutCubic(raw);
      const progress = fromProgress + (targetProgress - fromProgress) * e;
      const positions = new Map<string, { x: number; y: number }>();
      for (const n of obsidian.nodes) {
        const a = fromPositions.get(n.id)!;
        const b = targetPositions.get(n.id)!;
        positions.set(n.id, {
          x: a.x + (b.x - a.x) * e,
          y: a.y + (b.y - a.y) * e,
        });
      }
      const next = { progress, settled: raw >= 1, positions };
      morphStateRef.current = next;
      setMorphState(next);

      if (raw < 1) {
        morphRafRef.current = requestAnimationFrame(step);
      } else {
        morphRafRef.current = 0;
        if (!activeFocusId) lastRingMorphRef.current = null;
      }
    };

    morphRafRef.current = requestAnimationFrame(step);
    return () => {
      if (morphRafRef.current) {
        cancelAnimationFrame(morphRafRef.current);
        morphRafRef.current = 0;
      }
    };
  }, [activeFocusId, layoutSig, makeTargetPositions, obsidian, ringMorph, still]);

  // 4. Camera state, smooth animations, wheel zoom & drag pan.
  const [hover, setHover] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const [cam, setCam] = useState<Camera>({ tx: width / 2, ty: height / 2, k: 1 });
  const camRef = useRef<Camera>(cam);
  const animRafRef = useRef(0);
  const dragRef = useRef<null | { x: number; y: number; tx: number; ty: number; moved: number }>(
    null,
  );
  const draggedRef = useRef(false);
  const chatCamInterruptedRef = useRef(false);
  const lastChatPanRef = useRef(0);
  const didInitFitRef = useRef(false);

  const commitCam = useCallback((next: Camera) => {
    camRef.current = next;
    setCam(next);
  }, []);

  const stopAnim = useCallback(() => {
    if (animRafRef.current) {
      cancelAnimationFrame(animRafRef.current);
      animRafRef.current = 0;
    }
  }, []);

  const animateCamTo = useCallback(
    (target: Camera, durationMs = 440) => {
      stopAnim();
      if (still || durationMs <= 0) {
        commitCam(target);
        return;
      }
      const start = camRef.current;
      const dx = target.tx - start.tx;
      const dy = target.ty - start.ty;
      const dk = target.k - start.k;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dk) < 0.001) {
        commitCam(target);
        return;
      }
      const t0 = performance.now();
      const step = (now: number) => {
        const p = clamp((now - t0) / durationMs, 0, 1);
        const ease = easeOutCubic(p);
        commitCam({
          tx: start.tx + dx * ease,
          ty: start.ty + dy * ease,
          k: start.k + dk * ease,
        });
        if (p < 1) {
          animRafRef.current = requestAnimationFrame(step);
        } else {
          animRafRef.current = 0;
        }
      };
      animRafRef.current = requestAnimationFrame(step);
    },
    [commitCam, still, stopAnim],
  );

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
    (id: string): { x: number; y: number } | null => {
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

  // Auto-fit on mount, focus change, snapshot change, or viewport resize (unless actively chatting).
  useEffect(() => {
    if (obsidian.nodes.length === 0) return;
    if (!didInitFitRef.current) {
      didInitFitRef.current = true;
      fitCurrent(false);
      return;
    }
    if (highlights === null) {
      fitCurrent(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [obsidian, activeFocusId, width, height]);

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

  // Cursor-centered smooth wheel / trackpad pinch zoom.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if ((event.target as Element)?.closest?.(".rings-ctl")) return;
      event.preventDefault();
      stopAnim();
      chatCamInterruptedRef.current = true;
      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const cur = camRef.current;
      const intensity = event.ctrlKey ? 0.01 : 0.0018;
      const factor = Math.exp(-clamp(event.deltaY, -180, 180) * intensity);
      const nextK = clamp(cur.k * factor, minZoom, MAX_ZOOM);
      const ratio = nextK / cur.k;
      commitCam({
        tx: px - (px - cur.tx) * ratio,
        ty: py - (py - cur.ty) * ratio,
        k: nextK,
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [commitCam, minZoom, stopAnim]);

  // Keyboard shortcuts: + / - / 0 for zoom & fit.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || (event.target as HTMLElement)?.isContentEditable) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "0") {
        fitCurrent(true);
      } else if (event.key === "=" || event.key === "+") {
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

  // Active morph state & display ring layout (kept alive while fading back to 0).
  const m = morphState.progress;
  const displayRing = ringMorph ?? (m > 0.01 ? lastRingMorphRef.current : null);
  const morphSettled = ringMorph !== null && morphState.settled && m >= 0.98;

  // Current interpolated position helper.
  const posOf = useCallback(
    (id: string): { x: number; y: number } => {
      const p = morphState.positions.get(id);
      if (p) return p;
      const n = obsidian.byId.get(id);
      return n ? { x: n.restX, y: n.restY } : { x: 0, y: 0 };
    },
    [morphState.positions, obsidian.byId],
  );

  // Hover & neighbor highlight sets.
  const hot = (hover && obsidian.byId.has(hover) ? hover : null) ??
    (externalHoverId && obsidian.byId.has(externalHoverId) ? externalHoverId : null);

  const hotNeighbors = useMemo(() => {
    const s = new Set<string>();
    if (!hot) return s;
    s.add(hot);
    if (displayRing && m > 0.2) {
      // Trace path back to center in ring view + direct neighbors.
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
  }, [hot, displayRing, m, obsidian.adjacent]);

  // Collision-free screen-space visible labels for Ring view & Chat highlights.
  const visibleNodeLabelIds = useMemo(() => {
    const accepted = new Set<string>();
    const k = cam.k;
    const candidates: Array<{ node: ObsidianNode; priority: number; ring: number }> = [];

    for (const node of obsidian.nodes) {
      const chat = highlights?.get(node.id);
      const isChatFocus = chatFocusId === node.id;
      const isHot = hot === node.id;
      const isTypeMatch = focusType !== null && node.type === focusType;
      const ring = displayRing && m > 0.15 ? (displayRing.ringOf.get(node.id) ?? -1) : -1;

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
      } else if (m < 0.15 && hot && hotNeighbors.has(node.id)) {
        priority = 2;
      } else if (m < 0.15 && k >= 1.45 && node.degree >= 2) {
        priority = 0;
      }

      if (priority >= 0) {
        candidates.push({ node, priority, ring });
      }
    }

    candidates.sort(
      (a, b) =>
        b.priority - a.priority ||
        b.node.degree - a.node.degree ||
        a.node.title.localeCompare(b.node.title),
    );

    const occupied: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const { node, priority, ring } of candidates) {
      if (priority >= 6) {
        accepted.add(node.id);
        continue;
      }
      const p = posOf(node.id);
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
      } else if (ring > 0 && displayRing) {
        const ang = displayRing.angleOf.get(node.id) ?? 0;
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
  }, [obsidian.nodes, highlights, chatFocusId, hot, hotNeighbors, focusType, displayRing, m, cam, posOf, width, height]);

  // Collision-free quiet floating cluster labels at rest (Variation C enhancement).
  const visibleClusterLabels = useMemo(() => {
    if (m >= 0.32 || highlights !== null) return [];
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
  }, [m, highlights, cam, obsidian.clusterLabels, width, height]);

  // Animated traveling emerald signal beads for live GraphChat traversal.
  const chatSignalPulses = useMemo(() => {
    if (still || !highlights || highlights.size === 0) return [];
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

      const pa = posOf(edge.from);
      const pb = posOf(edge.to);
      const activeRingEdge =
        displayRing && m > 0.2
          ? displayRing.activeEdges.find((ae) => ae.key === edge.key)
          : undefined;

      let d: string;
      if (activeRingEdge) {
        const qa = posOf(activeRingEdge.from);
        const qb = posOf(activeRingEdge.to);
        const q = quadCurvePath(qa.x, qa.y, qb.x, qb.y, activeRingEdge.bend);
        const matchesDir = activeRingEdge.from === edge.from ? forward : !forward;
        d = matchesDir ? q.d : q.dRev;
      } else {
        d = forward
          ? `M${pa.x.toFixed(1)},${pa.y.toFixed(1)} L${pb.x.toFixed(1)},${pb.y.toFixed(1)}`
          : `M${pb.x.toFixed(1)},${pb.y.toFixed(1)} L${pa.x.toFixed(1)},${pa.y.toFixed(1)}`;
      }

      if (touchesFocus) active.push({ key: edge.key, path: d, strong: true });
      else secondary.push({ key: edge.key, path: d, strong: false });
    }

    return [...active, ...secondary.slice(0, 44)];
  }, [still, highlights, obsidian.edges, chatFocusId, posOf, displayRing, m]);

  if (obsidian.nodes.length === 0) return null;

  const nowMs = performance.now();
  const invScale = clamp(1 / Math.max(0.24, cam.k), 0.72, 2.25);

  const enter = (id: string) => {
    if (dragRef.current) return;
    setHover(id);
    onHover(id);
  };
  const leave = () => {
    setHover(null);
    onHover(null);
  };
  const pressNode = (id: string, event: React.SyntheticEvent) => {
    event.stopPropagation();
    if (draggedRef.current) return;
    playTick(0.42);
    onSelect(id);
  };

  // Drag anywhere on canvas to pan smoothly; clean click on empty canvas un-morphs back to full Obsidian graph.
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
      chatCamInterruptedRef.current = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        /* scripted pointer */
      }
      setHover(null);
      setPanning(true);
    }
    if (!draggedRef.current) return;
    commitCam({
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

  const toScreen = (id: string) => {
    const p = posOf(id);
    return {
      x: p.x * cam.k + cam.tx,
      y: p.y * cam.k + cam.ty,
    };
  };

  const hotNode = hot ? obsidian.byId.get(hot) : undefined;
  const hotScreen = hotNode ? toScreen(hotNode.id) : null;
  const hotRing = hotNode && displayRing && m > 0.2 ? (displayRing.ringOf.get(hotNode.id) ?? -1) : -1;
  const hotParentMeta = hotNode && displayRing ? displayRing.parentOf.get(hotNode.id) : undefined;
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

  // Receding background opacity: 1.0 at rest -> ~0.13 when morphed to Orbital Rings.
  const bgRecede = 1 - m * 0.87;
  const orbitOpacity = m;
  const restLabelOpacity = clamp(1 - m * 3.4, 0, 1);

  const focusedTitle = activeFocusId ? obsidian.byId.get(activeFocusId)?.title : null;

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
        fitCurrent(true);
      }}
    >
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={
          focusedTitle
            ? `Orbital rings around ${focusedTitle} (${obsidian.nodes.length} notes)`
            : `Memory graph (${obsidian.nodes.length} notes, ${obsidian.edges.length} links)`
        }
      >
        <defs>
          <filter id={`${uid}-glow-emerald`} x="-120%" y="-120%" width="340%" height="340%">
            <feGaussianBlur stdDeviation="3.4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <radialGradient id={`${uid}-halo-emerald`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#10b981" stopOpacity="0.34" />
            <stop offset="46%" stopColor="#10b981" stopOpacity="0.10" />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-halo-amber`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#e3a15f" stopOpacity="0.28" />
            <stop offset="55%" stopColor="#e3a15f" stopOpacity="0.07" />
            <stop offset="100%" stopColor="#e3a15f" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-bead-grad`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ecfdf5" stopOpacity="1" />
            <stop offset="42%" stopColor="#34d399" stopOpacity="0.92" />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
          </radialGradient>
        </defs>

        <g transform={`translate(${cam.tx.toFixed(2)}, ${cam.ty.toFixed(2)}) scale(${cam.k.toFixed(4)})`}>
          {/* Layer 1: Background Obsidian Edges (all edges at rest; non-ring edges softly receding when focused) */}
          <g className="rings-bg-links">
            {obsidian.edges.map((edge) => {
              const isFgRingEdge =
                displayRing !== null && m > 0.04 && displayRing.activeEdgeKeys.has(edge.key);
              if (isFgRingEdge) return null;

              const pa = posOf(edge.from);
              const pb = posOf(edge.to);
              const nodeA = obsidian.byId.get(edge.from)!;
              const nodeB = obsidian.byId.get(edge.to)!;

              const chatLit =
                highlights !== null && highlights.has(edge.from) && highlights.has(edge.to);
              const chatActive = Boolean(
                chatLit &&
                  chatFocusId &&
                  (edge.from === chatFocusId || edge.to === chatFocusId),
              );
              const chatCold = highlights !== null && !chatLit && !chatActive;

              const hoverLit =
                hot !== null && m < 0.25 && (edge.from === hot || edge.to === hot);
              const hoverDim = hot !== null && m < 0.25 && !hoverLit;
              const typeCold =
                focusType !== null && nodeA.type !== focusType && nodeB.type !== focusType;

              let op = chatLit || chatActive ? 1 : hoverLit ? 1 : bgRecede;
              if (chatCold) op *= 0.16;
              else if (hoverDim) op *= 0.34;
              if (typeCold && !chatLit && !hoverLit) op *= 0.22;

              return (
                <line
                  key={edge.key}
                  x1={pa.x.toFixed(1)}
                  y1={pa.y.toFixed(1)}
                  x2={pb.x.toFixed(1)}
                  y2={pb.y.toFixed(1)}
                  className="rings-link"
                  vectorEffect="non-scaling-stroke"
                  data-bridge={edge.bridge || undefined}
                  data-status={edge.health}
                  data-lit={hoverLit || undefined}
                  data-chat-lit={chatLit || undefined}
                  data-chat-active={chatActive || undefined}
                  style={{ opacity: op.toFixed(3) }}
                />
              );
            })}
          </g>

          {/* Layer 2: Subtle 1-HOP and 2-HOP Orbital Ring Guides (fade in smoothly on click) */}
          {displayRing && orbitOpacity > 0.01 ? (
            <g
              className="rings-guides"
              aria-hidden
              style={{ opacity: (highlights !== null ? orbitOpacity * 0.48 : orbitOpacity).toFixed(3) }}
            >
              <circle
                className="rings-guide-r1"
                cx={0}
                cy={0}
                r={displayRing.r1 * (0.88 + 0.12 * orbitOpacity)}
                vectorEffect="non-scaling-stroke"
              />
              {displayRing.hasRing2 ? (
                <circle
                  className="rings-guide-r2"
                  cx={0}
                  cy={0}
                  r={displayRing.r2 * (0.9 + 0.1 * orbitOpacity)}
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              <text
                className="rings-guide-tag"
                x={Math.cos(displayRing.guideGapAngle) * (displayRing.r1 + 12 * Math.min(1.5, invScale))}
                y={Math.sin(displayRing.guideGapAngle) * (displayRing.r1 + 12 * Math.min(1.5, invScale))}
                textAnchor={Math.cos(displayRing.guideGapAngle) >= 0 ? "start" : "end"}
                style={{ fontSize: `${(9.5 * Math.min(1.6, invScale)).toFixed(1)}px` }}
              >
                1-HOP
              </text>
              {displayRing.hasRing2 ? (
                <text
                  className="rings-guide-tag rings-guide-tag-outer"
                  x={Math.cos(displayRing.guideGapAngle) * (displayRing.r2 + 12 * Math.min(1.5, invScale))}
                  y={Math.sin(displayRing.guideGapAngle) * (displayRing.r2 + 12 * Math.min(1.5, invScale))}
                  textAnchor={Math.cos(displayRing.guideGapAngle) >= 0 ? "start" : "end"}
                  style={{ fontSize: `${(9.5 * Math.min(1.6, invScale)).toFixed(1)}px` }}
                >
                  2-HOP
                </text>
              ) : null}
            </g>
          ) : null}

          {/* Layer 3: Focused Curved Bezier Spokes & Luminous Emerald / Amber Paths */}
          {displayRing && orbitOpacity > 0.02 ? (
            <g className="rings-fg-links" style={{ opacity: orbitOpacity.toFixed(3) }}>
              {displayRing.activeEdges.map((ae) => {
                const pa = posOf(ae.from);
                const pb = posOf(ae.to);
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
                  ((hotNeighbors.has(ae.from) && hotNeighbors.has(ae.to)) &&
                    (ae.from === hot || ae.to === hot || ae.hop === 1));
                const isLiveHighlight =
                  ae.health === "active" && (ae.pulse || hoverLit || chatLit || chatActive);
                const nodeA = obsidian.byId.get(ae.from)!;
                const nodeB = obsidian.byId.get(ae.to)!;
                const typeCold =
                  focusType !== null && nodeA.type !== focusType && nodeB.type !== focusType;

                const cold =
                  chatCold ||
                  (hot !== null && !hoverLit && highlights === null) ||
                  (typeCold && !chatLit && !hoverLit);

                return (
                  <g key={ae.key}>
                    {isLiveHighlight && !cold ? (
                      <path
                        d={d}
                        className="rings-fg-glow"
                        vectorEffect="non-scaling-stroke"
                        filter={dark ? `url(#${uid}-glow-emerald)` : undefined}
                      />
                    ) : null}
                    <path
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

          {/* Layer 4A: Animated Gliding Emerald Pulse Beads on Live Ring Paths */}
          {displayRing && morphSettled && !still && highlights === null ? (
            <g className="rings-signals" aria-hidden>
              {displayRing.activeEdges
                .filter((ae) => ae.pulse && ae.health === "active")
                .map((ae, idx) => {
                  const pa = posOf(ae.from);
                  const pb = posOf(ae.to);
                  const { d } = quadCurvePath(pa.x, pa.y, pb.x, pb.y, ae.bend);
                  const dur = ae.hop === 1 ? "2.4s" : "2.9s";
                  const begin = `${((idx * 0.43) % 2.1).toFixed(2)}s`;
                  const rScale = Math.min(1.5, invScale);
                  return (
                    <g key={`ring-pulse-${ae.key}`}>
                      <circle r={7.2 * rScale} fill={`url(#${uid}-bead-grad)`}>
                        <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={d} />
                      </circle>
                      <circle className="rings-bead-core" r={2.3 * rScale}>
                        <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={d} />
                      </circle>
                    </g>
                  );
                })}
            </g>
          ) : null}

          {/* Layer 4B: Animated Glowing Emerald Signal Dots for Live GraphChat Traversal */}
          {chatSignalPulses.length > 0 ? (
            <g className="rings-signals" aria-hidden>
              {chatSignalPulses.map((sig, idx) => (
                <g key={`chat-sig-${sig.key}`}>
                  <circle
                    className={sig.strong ? "rings-signal-dot rings-signal-strong" : "rings-signal-dot"}
                    r={(sig.strong ? 4.4 : 2.9) * Math.min(1.55, invScale)}
                    filter={sig.strong ? `url(#${uid}-glow-emerald)` : undefined}
                  >
                    <animateMotion
                      dur={sig.strong ? "0.72s" : "1.35s"}
                      begin={`${((idx % 5) * 0.14).toFixed(2)}s`}
                      repeatCount="indefinite"
                      path={sig.path}
                    />
                  </circle>
                  {sig.strong ? (
                    <circle
                      className="rings-signal-dot rings-signal-strong"
                      r={3.2 * Math.min(1.55, invScale)}
                      opacity={0.78}
                    >
                      <animateMotion
                        dur="0.72s"
                        begin="0.36s"
                        repeatCount="indefinite"
                        path={sig.path}
                      />
                    </circle>
                  ) : null}
                </g>
              ))}
            </g>
          ) : null}

          {/* Layer 5: All Memory Nodes (100% of snapshot — background & focused smoothly interpolated) */}
          <g className="rings-nodes">
            {obsidian.nodes.map((node) => {
              const pos = posOf(node.id);
              const ring = displayRing && m > 0.02 ? (displayRing.ringOf.get(node.id) ?? -1) : -1;
              const isFocusedCenter = ring === 0;
              const isRingMember = ring >= 0;

              const chat = highlights?.get(node.id);
              const isChatFocus = chatFocusId === node.id;
              const chatRecent = Boolean(chat && chat.at > 0 && nowMs - chat.at < CHAT_HOP_PULSE_MS);
              const pulseAt = livePulses?.get(node.id);
              const pulsing = pulseAt !== undefined && nowMs - pulseAt < LIVE_PULSE_DURATION_MS;
              const isTeam = Boolean(teamIds?.has(node.id));
              const isHot = hot === node.id;
              const isNeighborHot = hot !== null && hotNeighbors.has(node.id);
              const isTypeMatch = focusType !== null && node.type === focusType;
              const typeDim = focusType !== null && !isTypeMatch && !isHot && !isChatFocus;

              // Determine visual opacity cleanly across rest, morph, hover, type filter, and chat states.
              let nodeOpacity = isRingMember ? 1 : bgRecede;
              if (highlights !== null) {
                nodeOpacity = chat || isChatFocus ? 1 : 0.14;
              } else if (typeDim) {
                nodeOpacity *= 0.18;
              } else if (hot !== null && !isNeighborHot && !isFocusedCenter) {
                nodeOpacity *= m > 0.2 ? 0.42 : 0.36;
              }
              if (isHot || isChatFocus || (chat && highlights !== null)) {
                nodeOpacity = 1;
              }

              // Interpolate node visual size smoothly between Obsidian dot and Orbital star.
              const targetR =
                ring === 0
                  ? 7.2
                  : ring === 1
                    ? node.health === "review"
                      ? 5.0
                      : 4.8
                    : ring === 2
                      ? 3.5
                      : node.restR;
              const r = node.restR + (targetR - node.restR) * (isRingMember ? m : 0);
              const hitR = Math.max(r + 8, 12 * Math.min(1.5, invScale));

              const isLiveHighlightNode =
                isRingMember &&
                node.health === "active" &&
                (ring === 0 ||
                  node.vitality === "thriving" ||
                  isHot ||
                  (ring > 0 &&
                    displayRing?.activeEdges.some(
                      (ae) => ae.pulse && (ae.to === node.id || ae.from === node.id),
                    )));

              const chatStroke = chat ? highlightInk(chat.state, dark) : undefined;
              const showLabel = visibleNodeLabelIds.has(node.id) && !isChatFocus;

              // Quadrant-aware label placement for Ring nodes; crisp side offset at rest.
              let anchor: "start" | "end" | "middle" = "start";
              let lx = r + 9;
              let ly = 3.5;
              let subAbove = false;
              const labelScale =
                isFocusedCenter || isHot || Boolean(chat)
                  ? Math.min(1.55, invScale)
                  : Math.min(1.22, invScale);

              if (isFocusedCenter && m > 0.25) {
                anchor = "middle";
                lx = 0;
                ly = 31 * labelScale;
              } else if (ring > 0 && displayRing && m > 0.25) {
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

              const baseFont = isFocusedCenter ? 14.5 : ring === 1 ? 12.2 : ring === 2 ? 11.2 : 11.5;
              const fontSize = baseFont * labelScale;

              return (
                <g
                  key={node.id}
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
                  data-orphan={node.isOrphan || undefined}
                  data-hot={isHot || undefined}
                  data-type-match={isTypeMatch || undefined}
                  data-chat-focus={isChatFocus || undefined}
                  tabIndex={0}
                  role="button"
                  aria-label={
                    isFocusedCenter
                      ? `${node.title}, ${node.type}, focused`
                      : ring > 0
                        ? `${node.title}, ${node.type}, ${ring} ${ring === 1 ? "hop" : "hops"} away`
                        : `${node.title}, ${node.type}`
                  }
                  onPointerEnter={() => enter(node.id)}
                  onPointerLeave={leave}
                  onFocus={() => enter(node.id)}
                  onBlur={leave}
                  onClick={(event) => pressNode(node.id, event)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      pressNode(node.id, event);
                    }
                  }}
                >
                  <g className="rings-mark">
                    <circle className="rings-hit" r={hitR} />

                    {/* Focal center star: precision double emerald (or amber review) ring + radial glow */}
                    {isFocusedCenter && m > 0.15 ? (
                      <>
                        <circle
                          r={26}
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
                          filter={
                            node.health === "active" && dark
                              ? `url(#${uid}-glow-emerald)`
                              : undefined
                          }
                        />
                        {node.health === "active" ? (
                          <circle className="rings-dot-core" r={3.0} />
                        ) : null}
                      </>
                    ) : isRingMember && m > 0.15 ? (
                      /* Ring 1 & Ring 2 orbital stars */
                      <>
                        {node.health === "review" ? (
                          <>
                            <circle r={r + 10} fill={`url(#${uid}-halo-amber)`} />
                            <circle className="rings-status-review" r={r + 4.8} />
                            <circle className="rings-dot rings-dot-review" r={r} />
                          </>
                        ) : isLiveHighlightNode ? (
                          <>
                            <circle r={r + 11} fill={`url(#${uid}-halo-emerald)`} />
                            <circle className="rings-ring-halo rings-ring-halo-emerald" r={r + 4.2} />
                            <circle
                              className="rings-dot rings-dot-emerald"
                              r={r}
                              filter={dark ? `url(#${uid}-glow-emerald)` : undefined}
                            />
                            <circle className="rings-dot-core" r={1.9} />
                          </>
                        ) : (
                          <>
                            <circle
                              className="rings-ring-halo"
                              data-ring={ring}
                              r={r + 3.2}
                            />
                            <circle
                              className="rings-dot"
                              data-ring={ring}
                              r={r}
                            />
                          </>
                        )}
                      </>
                    ) : (
                      /* Resting Obsidian galaxy star dots */
                      <>
                        {node.isFeaturedHub && node.health === "active" ? (
                          <>
                            <circle r={13} fill={`url(#${uid}-halo-emerald)`} />
                            <circle className="rings-hub-ring" r={r + 3.6} />
                          </>
                        ) : null}
                        {node.health === "review" ? (
                          <circle className="rings-status-review" r={r + 3.6} />
                        ) : null}
                        {isTypeMatch ? (
                          <circle className="rings-type-ring" r={r + 4.2} />
                        ) : null}
                        <circle
                          className={
                            node.health === "review"
                              ? "rings-dot rings-dot-review"
                              : node.isFeaturedHub
                                ? "rings-dot rings-dot-emerald"
                                : node.isOrphan
                                  ? "rings-dot rings-dot-orphan"
                                  : node.degree >= 3
                                    ? "rings-dot rings-dot-bright"
                                    : "rings-dot rings-dot-muted"
                          }
                          r={isHot ? r * 1.28 : r}
                        />
                      </>
                    )}

                    {/* Team ownership subtle emerald ring in `All` scope */}
                    {isTeam && !chat ? (
                      <circle className="rings-team-ring" r={r + 6.5} />
                    ) : null}

                    {/* Live SSE pulse ripple */}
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

                    {/* Live GraphChat traversal highlight ring + pulsing active hop */}
                    {chat ? (
                      <circle
                        className="rings-chat"
                        r={r + 6.8}
                        stroke={chatStroke}
                      />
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

                  {/* Crisp node label (for focused rings, hovered nodes, and chat highlights) */}
                  {showLabel ? (
                    <g
                      className="rings-label-group"
                      style={{
                        opacity: (isRingMember && m > 0.15 ? orbitOpacity : 1).toFixed(3),
                      }}
                    >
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
                      {ring === 1 &&
                      node.vitality &&
                      REVIEW_VITALITY[node.vitality] &&
                      m > 0.5 ? (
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
        </g>
      </svg>

      {/* Quiet floating topic cluster labels at rest (zero boxes, soft muted typography) */}
      {visibleClusterLabels.length > 0 && restLabelOpacity > 0.02 ? (
        <div
          className="rings-cluster-labels"
          aria-hidden
          style={{ opacity: restLabelOpacity.toFixed(3) }}
        >
          {visibleClusterLabels.map((cl) => (
            <div
              key={`cl-${cl.clusterId}`}
              className="rings-cluster-label"
              data-dim={(hot !== null || focusType !== null) || undefined}
              style={{
                left: `${cl.sx.toFixed(1)}px`,
                top: `${cl.sy.toFixed(1)}px`,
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

      {/* Clean hover preview card */}
      {hotNode && hotScreen && hotNode.id !== activeFocusId && !panning ? (
        <div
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
                : hotNode.isOrphan
                  ? "Unlinked"
                  : `${hotNode.degree} ${hotNode.degree === 1 ? "link" : "links"}`}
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
          <div className="rings-card-hint">
            {activeFocusId ? "Click to re-center rings" : "Click to inspect rings"}
          </div>
        </div>
      ) : null}

      {/* Minimal Compact Bottom Bar: zoom (− / Fit / +), total memories readout, and `Full graph Esc` when focused */}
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
                  <span className="rings-sep" aria-hidden>·</span>
                  <span className="rings-stat">
                    <RollingFig value={ringMorph.ring2Count} reducedMotion={still} />
                    <span>2-hop</span>
                  </span>
                </>
              ) : null}
              <span className="rings-sep" aria-hidden>·</span>
              <span className="rings-stat">
                <RollingFig value={obsidian.nodes.length} reducedMotion={still} />
                <span>total</span>
              </span>
            </>
          ) : (
            <>
              <span className="rings-stat">
                <RollingFig value={obsidian.nodes.length} reducedMotion={still} />
                <span>{obsidian.nodes.length === 1 ? "memory" : "memories"}</span>
              </span>
              <span className="rings-sep" aria-hidden>·</span>
              <span className="rings-stat">
                <RollingFig value={obsidian.edges.length} reducedMotion={still} />
                <span>{obsidian.edges.length === 1 ? "link" : "links"}</span>
              </span>
              {obsidian.reviewCount > 0 ? (
                <>
                  <span className="rings-sep" aria-hidden>·</span>
                  <span className="rings-stat" data-review>
                    <span className="rings-stat-dot rings-stat-dot-amber" aria-hidden />
                    <RollingFig value={obsidian.reviewCount} reducedMotion={still} />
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
