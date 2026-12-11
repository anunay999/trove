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
import { ChevronLeft, ChevronRight, Maximize2, Minus, Pause, Play, Plus } from "lucide-react";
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
 * Rings: concentric universe view of the entire memory graph.
 *
 * The focal memory sits at the centre (depth 0), its direct links form Ring 1,
 * and full BFS expands across every hop depth (2, 3, … N) with ZERO truncation.
 * All unreachable disconnected cluster islands (as cohesive mini-constellations
 * with real internal links) and every 0-degree orphan orbit the outer galaxy
 * belt so 100% of memories are always present, clickable, and traversable.
 *
 * Supports smooth cursor-centered wheel/pinch zoom, drag-to-pan, auto-fit,
 * Near | All depth switching, 1-hop ring touring, and live hop-by-hop GraphChat
 * traversal with animated glowing signal pulses along traversed edges.
 */

export type RingsHandle = {
  fit: () => void;
  fitNodes: (nodeIds: string[]) => void;
};

type ViewScope = "near" | "all";
type NodeHealth = "active" | "review";
type PlacedKind = "tree" | "island-hub" | "island-member" | "orphan";

type PlacedNode = {
  id: string;
  title: string;
  type: NodeType;
  vitality?: VitalityState;
  health: NodeHealth;
  kind: PlacedKind;
  /** Hop distance from `centre` for tree nodes; -1 for disjoint islands/orphans. */
  depth: number;
  parent: string | null;
  predicate: string | null;
  /** True when the tree edge points from parent to this node. */
  outbound: boolean;
  /** Anchor node id of the island cluster (for island-hub / island-member). */
  clusterId: string | null;
  /** Total notes in the island component (1 for orphan, >=2 for cluster). */
  clusterSize: number;
  /** World-space coordinates centered on (0, 0). */
  x: number;
  y: number;
  /** Polar angle around (0, 0) in radians. */
  angle: number;
  /** Polar radius from (0, 0). */
  rad: number;
  /** Node radius in world coordinates. */
  r: number;
  /** Total non-expired degree in snapshot. */
  degree: number;
};

type PlacedEdge = {
  key: string;
  from: string;
  to: string;
  predicate: string;
  kind: "tree" | "chord" | "island";
  health: NodeHealth;
  /** True when both endpoints belong to the depth <= 1 neighborhood. */
  near: boolean;
  /** SVG path in world coordinates from `from` -> `to`. */
  d: string;
  /** Reversed SVG path from `to` -> `from` (used to orient animated signal pulses). */
  dRev: string;
};

type ClusterHalo = {
  id: string;
  cx: number;
  cy: number;
  radius: number;
  size: number;
  health: NodeHealth;
};

type Camera = {
  tx: number;
  ty: number;
  k: number;
};

const TAU = Math.PI * 2;
const FRONT = -Math.PI / 2;
const LEG_MS = 1900;
const LIVE_PULSE_DURATION_MS = 2200;
const CHAT_HOP_PULSE_MS = 1400;
const CHAT_PAN_INTERVAL_MS = 420;
const DEFAULT_MIN_ZOOM = 0.25;
const MAX_ZOOM = 3.5;

const OUT = [0.22, 1, 0.36, 1] as const;
const SETTLE = { type: "spring", stiffness: 380, damping: 34 } as const;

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

function shortestAngleDiff(from: number, to: number): number {
  let d = (to - from) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}

/** Deterministic [0, 1) hash from a node id for stable orbital jitter. */
function hash01(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

function healthOf(vitality?: VitalityState): NodeHealth {
  if (vitality === "fading" || vitality === "contested" || vitality === "superseded") {
    return "review";
  }
  return "active";
}

function radiusForDepth(depth: number): number {
  if (depth === 0) return 20;
  if (depth === 1) return 10;
  if (depth === 2) return 6.5;
  if (depth === 3) return 5.2;
  return 4.5;
}

function nodeStepForDepth(depth: number): number {
  if (depth === 1) return 44;
  if (depth === 2) return 28;
  if (depth === 3) return 22;
  return 18;
}

function ringGapForDepth(depth: number, count: number): number {
  if (depth === 1) return 118;
  if (depth === 2) return 90;
  if (depth === 3) return 76;
  return Math.max(66, Math.min(92, 60 + Math.sqrt(count) * 3));
}

function pickCentre(snapshot: GraphSnapshot, preferred: string | null): string | null {
  if (preferred && snapshot.nodes.some((node) => node.id === preferred)) return preferred;
  const degree = new Map<string, number>();
  for (const edge of snapshot.edges) {
    if (edge.expiredAt || edge.fromNodeId === edge.toNodeId) continue;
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

/**
 * Circular minimum-separation relaxation so no two nodes on the same ring
 * overlap, while strictly preserving their radial tree order.
 */
function relaxRingAngles(angles: number[], minGap: number): number[] {
  const n = angles.length;
  if (n <= 1 || minGap <= 0) return angles;
  const maxFeasibleGap = (TAU / n) * 0.9;
  const gap = Math.min(minGap, maxFeasibleGap);
  const out = [...angles];

  // Unwrap into monotonic non-decreasing sequence starting from out[0].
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

function buildEdgePath(
  a: PlacedNode,
  b: PlacedNode,
  kind: "tree" | "chord" | "island",
): { d: string; dRev: string } {
  if (kind === "island" || (kind === "tree" && (a.depth === 0 || b.depth === 0))) {
    return {
      d: `M${a.x.toFixed(1)},${a.y.toFixed(1)} L${b.x.toFixed(1)},${b.y.toFixed(1)}`,
      dRev: `M${b.x.toFixed(1)},${b.y.toFixed(1)} L${a.x.toFixed(1)},${a.y.toFixed(1)}`,
    };
  }

  if (kind === "tree") {
    // Gentle outward radial Bezier from shallower parent to deeper child.
    const parent = a.depth <= b.depth ? a : b;
    const child = a.depth <= b.depth ? b : a;
    const da = shortestAngleDiff(parent.angle, child.angle);
    const ctrlAngle = parent.angle + da * 0.25;
    const ctrlRad = parent.rad + (child.rad - parent.rad) * 0.56;
    const qx = Math.cos(ctrlAngle) * ctrlRad;
    const qy = Math.sin(ctrlAngle) * ctrlRad;
    return {
      d: `M${a.x.toFixed(1)},${a.y.toFixed(1)} Q${qx.toFixed(1)},${qy.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`,
      dRev: `M${b.x.toFixed(1)},${b.y.toFixed(1)} Q${qx.toFixed(1)},${qy.toFixed(1)} ${a.x.toFixed(1)},${a.y.toFixed(1)}`,
    };
  }

  // Cross-chord inside the connected component: gently curved inward to avoid cutting across hubs.
  const mx = (a.x + b.x) * 0.5;
  const my = (a.y + b.y) * 0.5;
  const qx = mx * 0.84;
  const qy = my * 0.84;
  return {
    d: `M${a.x.toFixed(1)},${a.y.toFixed(1)} Q${qx.toFixed(1)},${qy.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`,
    dRev: `M${b.x.toFixed(1)},${b.y.toFixed(1)} Q${qx.toFixed(1)},${qy.toFixed(1)} ${a.x.toFixed(1)},${a.y.toFixed(1)}`,
  };
}

/**
 * Full-universe deterministic radial layout around `centre` in world coordinates
 * centered at (0, 0). Every single node in `snapshot.nodes` is placed with zero caps.
 */
function buildUniverseLayout(snapshot: GraphSnapshot, centre: string) {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const adjacent = new Map<string, Array<{ id: string; predicate: string; outbound: boolean }>>();
  const addAdj = (from: string, to: string, predicate: string, outbound: boolean) => {
    let list = adjacent.get(from);
    if (!list) {
      list = [];
      adjacent.set(from, list);
    }
    list.push({ id: to, predicate, outbound });
  };

  for (const edge of snapshot.edges) {
    if (edge.expiredAt || edge.fromNodeId === edge.toNodeId) continue;
    if (!byId.has(edge.fromNodeId) || !byId.has(edge.toNodeId)) continue;
    addAdj(edge.fromNodeId, edge.toNodeId, edge.predicate, true);
    addAdj(edge.toNodeId, edge.fromNodeId, edge.predicate, false);
  }

  const degreeOf = (id: string) => adjacent.get(id)?.length ?? 0;
  const byWeight = (a: string, b: string) =>
    degreeOf(b) - degreeOf(a) || (byId.get(a)?.title ?? "").localeCompare(byId.get(b)?.title ?? "");

  // 1. Full BFS across the entire connected component of `centre` (ZERO hop or node caps).
  const depthOf = new Map<string, number>([[centre, 0]]);
  const parentMeta = new Map<string, { parent: string; predicate: string; outbound: boolean }>();
  const childrenOf = new Map<string, string[]>();
  const levels: string[][] = [[centre]];
  const bfsQueue: string[] = [centre];

  for (let head = 0; head < bfsQueue.length; head++) {
    const cur = bfsQueue[head]!;
    const curDepth = depthOf.get(cur)!;
    const neighbors = [...(adjacent.get(cur) ?? [])].sort((a, b) => byWeight(a.id, b.id));
    const kids: string[] = [];
    for (const next of neighbors) {
      if (depthOf.has(next.id)) continue;
      depthOf.set(next.id, curDepth + 1);
      parentMeta.set(next.id, { parent: cur, predicate: next.predicate, outbound: next.outbound });
      kids.push(next.id);
      bfsQueue.push(next.id);
      if (!levels[curDepth + 1]) levels[curDepth + 1] = [];
      levels[curDepth + 1]!.push(next.id);
    }
    childrenOf.set(cur, kids);
  }

  const maxDepth = levels.length - 1;

  // 2. Dynamic concentric ring radii for depths 1..maxDepth.
  const ringRadii: number[] = [0];
  for (let d = 1; d <= maxDepth; d++) {
    const count = levels[d]!.length;
    const prevR = ringRadii[d - 1]!;
    const minByGap = prevR + ringGapForDepth(d, count);
    const minByCount = (count * nodeStepForDepth(d)) / TAU;
    ringRadii[d] = Math.max(minByGap, minByCount);
  }

  // 3. Bottom-up damped subtree weights so large branches get room without crushing leaves.
  const subWeight = new Map<string, number>();
  for (let d = maxDepth; d >= 0; d--) {
    for (const id of levels[d]!) {
      const kids = childrenOf.get(id) ?? [];
      if (kids.length === 0) {
        subWeight.set(id, 1);
      } else {
        let sum = 0;
        for (const kid of kids) sum += subWeight.get(kid) ?? 1;
        subWeight.set(id, Math.max(1, Math.pow(sum, 0.86)));
      }
    }
  }

  // 4. Top-down radial tree angular assignment.
  const rawAngle = new Map<string, number>([[centre, 0]]);
  const assignSector = (id: string, start: number, span: number) => {
    const kids = childrenOf.get(id) ?? [];
    if (kids.length === 0) return;
    let totalW = 0;
    for (const kid of kids) totalW += subWeight.get(kid) ?? 1;
    let cursor = start;
    for (const kid of kids) {
      const w = subWeight.get(kid) ?? 1;
      const kidSpan = (w / Math.max(1e-6, totalW)) * span;
      rawAngle.set(kid, cursor + kidSpan * 0.5);
      assignSector(kid, cursor, kidSpan);
      cursor += kidSpan;
    }
  };

  const ring1Ids = levels[1] ?? [];
  if (ring1Ids.length > 0) {
    let totalW = 0;
    for (const id of ring1Ids) totalW += subWeight.get(id) ?? 1;
    const firstW = subWeight.get(ring1Ids[0]!) ?? 1;
    const startAngle = FRONT - (firstW / Math.max(1e-6, totalW)) * Math.PI;
    assignSector(centre, startAngle, TAU);
  }

  // 5. Relax angles per ring to guarantee zero node overlap on every concentric ring.
  const finalAngle = new Map<string, number>([[centre, 0]]);
  for (let d = 1; d <= maxDepth; d++) {
    const ids = [...levels[d]!].sort((a, b) => (rawAngle.get(a) ?? 0) - (rawAngle.get(b) ?? 0));
    const r = ringRadii[d]!;
    const minAngGap = (nodeStepForDepth(d) * 0.88) / Math.max(1, r);
    const relaxed = relaxRingAngles(
      ids.map((id) => rawAngle.get(id) ?? 0),
      minAngGap,
    );
    ids.forEach((id, idx) => finalAngle.set(id, relaxed[idx]!));
  }

  const placed = new Map<string, PlacedNode>();
  for (let d = 0; d <= maxDepth; d++) {
    const r = ringRadii[d]!;
    const nodeR = radiusForDepth(d);
    for (const id of levels[d]!) {
      const node = byId.get(id)!;
      const angle = finalAngle.get(id) ?? 0;
      const meta = parentMeta.get(id);
      placed.set(id, {
        id,
        title: node.title,
        type: node.type,
        vitality: node.vitality,
        health: healthOf(node.vitality),
        kind: "tree",
        depth: d,
        parent: meta?.parent ?? null,
        predicate: meta?.predicate ?? null,
        outbound: meta?.outbound ?? true,
        clusterId: null,
        clusterSize: 0,
        x: d === 0 ? 0 : Math.cos(angle) * r,
        y: d === 0 ? 0 : Math.sin(angle) * r,
        angle,
        rad: r,
        r: nodeR,
        degree: degreeOf(id),
      });
    }
  }

  // Find a quiet angle gap between the first two Ring-1 spokes for ring hop labels.
  let guideGapAngle = -Math.PI / 4;
  if (ring1Ids.length >= 2) {
    const sorted1 = [...ring1Ids]
      .map((id) => finalAngle.get(id) ?? 0)
      .sort((a, b) => a - b);
    let bestGap = -1;
    for (let i = 0; i < sorted1.length; i++) {
      const a = sorted1[i]!;
      const b = i + 1 < sorted1.length ? sorted1[i + 1]! : sorted1[0]! + TAU;
      const g = b - a;
      if (g > bestGap) {
        bestGap = g;
        guideGapAngle = a + g * 0.5;
      }
    }
  } else if (ring1Ids.length === 1) {
    guideGapAngle = (finalAngle.get(ring1Ids[0]!) ?? FRONT) + Math.PI / 3;
  }

  // 6. Partition ALL unreachable nodes into disconnected cluster islands (>=2) and 0-degree orphans (1).
  const visitedDisjoint = new Set<string>();
  type RawCluster = {
    anchorId: string;
    members: string[];
    localCoords: Map<string, { lx: number; ly: number; depth: number; r: number }>;
    footprint: number;
    clusterRadius: number;
  };
  const rawIslands: RawCluster[] = [];

  for (const node of snapshot.nodes) {
    if (depthOf.has(node.id) || visitedDisjoint.has(node.id)) continue;
    const comp: string[] = [];
    const compQueue: string[] = [node.id];
    visitedDisjoint.add(node.id);
    for (let head = 0; head < compQueue.length; head++) {
      const cur = compQueue[head]!;
      comp.push(cur);
      for (const next of adjacent.get(cur) ?? []) {
        if (depthOf.has(next.id) || visitedDisjoint.has(next.id)) continue;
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

    const anchorId = comp[0]!;
    const localCoords = new Map<string, { lx: number; ly: number; depth: number; r: number }>();

    if (comp.length === 1) {
      localCoords.set(anchorId, { lx: 0, ly: 0, depth: 0, r: 4.5 });
      rawIslands.push({
        anchorId,
        members: comp,
        localCoords,
        footprint: 14,
        clusterRadius: 0,
      });
    } else {
      // Mini-BFS inside this disconnected cluster so EVERY cluster member is a real node.
      const miniDepth = new Map<string, number>([[anchorId, 0]]);
      const miniLevels: string[][] = [[anchorId]];
      const mq: string[] = [anchorId];
      for (let head = 0; head < mq.length; head++) {
        const cur = mq[head]!;
        const md = miniDepth.get(cur)!;
        const neigh = [...(adjacent.get(cur) ?? [])]
          .filter((n) => !depthOf.has(n.id))
          .sort((a, b) => byWeight(a.id, b.id));
        for (const n of neigh) {
          if (miniDepth.has(n.id)) continue;
          miniDepth.set(n.id, md + 1);
          if (!miniLevels[md + 1]) miniLevels[md + 1] = [];
          miniLevels[md + 1]!.push(n.id);
          mq.push(n.id);
        }
      }
      localCoords.set(anchorId, { lx: 0, ly: 0, depth: 0, r: 6.2 });
      const phase0 = hash01(anchorId) * TAU;
      let maxMiniR = 0;
      for (let md = 1; md < miniLevels.length; md++) {
        const ringIds = miniLevels[md]!;
        const mr = Math.max(maxMiniR + 20, (ringIds.length * 16) / TAU);
        maxMiniR = mr;
        ringIds.forEach((mId, idx) => {
          const ang = phase0 + (idx / ringIds.length) * TAU + md * 0.35;
          localCoords.set(mId, {
            lx: Math.cos(ang) * mr,
            ly: Math.sin(ang) * mr,
            depth: md,
            r: 4.4,
          });
        });
      }
      const clusterRadius = maxMiniR + 10;
      rawIslands.push({
        anchorId,
        members: comp,
        localCoords,
        footprint: clusterRadius + 8,
        clusterRadius,
      });
    }
  }

  // Sort cluster islands largest-first, then 0-degree orphans by recency & recall.
  rawIslands.sort((a, b) => {
    const aCl = a.members.length >= 2 ? 1 : 0;
    const bCl = b.members.length >= 2 ? 1 : 0;
    if (bCl !== aCl) return bCl - aCl;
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

  // 7. Pack 100% of cluster islands & orphans into outer concentric orbital shells.
  const islandShellRadii: number[] = [];
  const clusterHalos: ClusterHalo[] = [];
  let disjointNodeCount = 0;

  if (rawIslands.length > 0) {
    const innerMaxR = maxDepth > 0 ? ringRadii[maxDepth]! : 0;
    const firstFootprint = rawIslands[0]!.footprint;
    let shellR = Math.max(108, innerMaxR + 74 + firstFootprint);
    let idx = 0;

    while (idx < rawIslands.length) {
      // Greedily pack as many items as fit comfortably around circumference 2*PI*shellR.
      const shellItems: RawCluster[] = [];
      let arcUsed = 0;
      let shellMaxFootprint = 0;
      const circumference = TAU * shellR;

      while (idx < rawIslands.length) {
        const item = rawIslands[idx]!;
        const pad = item.members.length >= 2 ? 22 : 14;
        const need = item.footprint * 2 + pad;
        if (shellItems.length > 0 && arcUsed + need > circumference) {
          break;
        }
        shellItems.push(item);
        arcUsed += need;
        if (item.footprint > shellMaxFootprint) shellMaxFootprint = item.footprint;
        idx++;
      }

      // If a single giant cluster exceeds circumference, push shellR out so it fits cleanly.
      if (shellItems.length === 1 && arcUsed > circumference) {
        shellR = Math.max(shellR, arcUsed / TAU);
      }

      islandShellRadii.push(shellR);

      // Distribute items smoothly around 360° with proportional spacing.
      const totalNeed = shellItems.reduce(
        (sum, item) => sum + item.footprint * 2 + (item.members.length >= 2 ? 22 : 14),
        0,
      );
      const startPhase = -Math.PI / 4 + (islandShellRadii.length - 1) * 0.22;
      let cursor = startPhase;

      for (const item of shellItems) {
        const pad = item.members.length >= 2 ? 22 : 14;
        const need = item.footprint * 2 + pad;
        const span = (need / Math.max(1, totalNeed)) * TAU;
        const angle = cursor + span * 0.5;
        cursor += span;

        // Subtle deterministic radial jitter for orphans so the outer belt feels organic.
        const jitter =
          item.members.length === 1 ? (hash01(item.anchorId) - 0.5) * 18 : 0;
        const cr = shellR + jitter;
        const cx = Math.cos(angle) * cr;
        const cy = Math.sin(angle) * cr;

        const isCluster = item.members.length >= 2;
        if (isCluster) {
          const anyReview = item.members.some(
            (mId) => healthOf(byId.get(mId)?.vitality) === "review",
          );
          clusterHalos.push({
            id: item.anchorId,
            cx,
            cy,
            radius: item.clusterRadius,
            size: item.members.length,
            health: anyReview ? "review" : "active",
          });
        }

        for (const mId of item.members) {
          const mn = byId.get(mId)!;
          const local = item.localCoords.get(mId) ?? { lx: 0, ly: 0, depth: 0, r: 4.5 };
          const wx = cx + local.lx;
          const wy = cy + local.ly;
          placed.set(mId, {
            id: mId,
            title: mn.title,
            type: mn.type,
            vitality: mn.vitality,
            health: healthOf(mn.vitality),
            kind: isCluster
              ? mId === item.anchorId
                ? "island-hub"
                : "island-member"
              : "orphan",
            depth: -1,
            parent: isCluster && mId !== item.anchorId ? item.anchorId : null,
            predicate: null,
            outbound: true,
            clusterId: isCluster ? item.anchorId : null,
            clusterSize: item.members.length,
            x: wx,
            y: wy,
            angle: Math.atan2(wy, wx),
            rad: Math.hypot(wx, wy),
            r: local.r,
            degree: degreeOf(mId),
          });
          disjointNodeCount++;
        }
      }

      if (idx < rawIslands.length) {
        const nextFootprint = rawIslands[idx]!.footprint;
        shellR += shellMaxFootprint + nextFootprint + 36;
      }
    }
  }

  // 8. Build deduplicated real edges for ALL hops AND internal cluster island edges.
  const seenPairs = new Set<string>();
  const edges: PlacedEdge[] = [];
  for (const edge of snapshot.edges) {
    if (edge.expiredAt || edge.fromNodeId === edge.toNodeId) continue;
    const a = placed.get(edge.fromNodeId);
    const b = placed.get(edge.toNodeId);
    if (!a || !b) continue;
    const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);

    let kind: "tree" | "chord" | "island";
    if (a.kind !== "tree" || b.kind !== "tree") {
      kind = "island";
    } else if (a.parent === b.id || b.parent === a.id) {
      kind = "tree";
    } else {
      kind = "chord";
    }

    const near = a.kind === "tree" && b.kind === "tree" && a.depth <= 1 && b.depth <= 1;
    const health: NodeHealth =
      a.health === "review" || b.health === "review" ? "review" : "active";
    const { d, dRev } = buildEdgePath(a, b, kind);
    edges.push({
      key: pairKey,
      from: a.id,
      to: b.id,
      predicate: edge.predicate,
      kind,
      health,
      near,
      d,
      dRev,
    });
  }

  // Compute world bounds for auto-fit (both full universe and Near 1-hop view).
  const computeBounds = (list: Iterable<PlacedNode>, extraPad = 48) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of list) {
      const pad = n.r + extraPad;
      if (n.x - pad < minX) minX = n.x - pad;
      if (n.x + pad > maxX) maxX = n.x + pad;
      if (n.y - pad < minY) minY = n.y - pad;
      if (n.y + pad > maxY) maxY = n.y + pad;
    }
    if (!Number.isFinite(minX)) {
      return { minX: -120, maxX: 120, minY: -120, maxY: 120 };
    }
    return { minX, maxX, minY, maxY };
  };

  const allNodesList = [...placed.values()];
  const nearNodesList = allNodesList.filter((n) => n.kind === "tree" && n.depth <= 1);
  const allBounds = computeBounds(allNodesList, 56);
  const nearBounds = computeBounds(nearNodesList, 72);

  return {
    placed,
    allNodes: allNodesList,
    nearNodes: nearNodesList,
    edges,
    ringRadii,
    maxDepth,
    islandShellRadii,
    clusterHalos,
    guideGapAngle,
    ring1Count: ring1Ids.length,
    disjointNodeCount,
    islandComponentsCount: rawIslands.length,
    allBounds,
    nearBounds,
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
  centreId,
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
  centreId: string | null;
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
  onSelect: (id: string) => void;
}) {
  const uid = useId();
  const still = usePrefersReducedMotion();
  const compact = width < 1040;
  const inspectorOpen = centreId !== null && width >= 640;

  const centre = useMemo(() => pickCentre(snapshot, centreId), [snapshot, centreId]);
  const geo = useMemo(
    () => (centre ? buildUniverseLayout(snapshot, centre) : null),
    [snapshot, centre],
  );

  const [scope, setScope] = useState<ViewScope>("all");
  const [hover, setHover] = useState<string | null>(null);
  const [front, setFront] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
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
    (target: Camera, durationMs = 420) => {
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
        const ease = 1 - Math.pow(1 - p, 3);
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

  // Compute safe viewport box that keeps the centered graph clear of bottom controls
  // and optional right-side inspector / HUD.
  const safeRect = useMemo(() => {
    const top = 56;
    const bottom = height > 420 ? (compact ? 148 : 112) : 64;
    const left = width >= 900 ? 48 : 24;
    const right = inspectorOpen ? Math.min(344, width * 0.36) : hudOpen && width >= 900 ? 84 : 24;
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

  // Dynamic minimum zoom so even 1,000+ node graphs can fit 100% on screen,
  // while standard graphs stay cleanly bounded at [0.25, 3.5].
  const fitAllCamera = useMemo<Camera>(() => {
    if (!geo) return { tx: safeRect.cx, ty: safeRect.cy, k: 1 };
    const b = geo.allBounds;
    const bw = Math.max(140, b.maxX - b.minX);
    const bh = Math.max(140, b.maxY - b.minY);
    const k = clamp(Math.min(safeRect.w / bw, safeRect.h / bh), 0.12, 1.25);
    const midX = (b.minX + b.maxX) / 2;
    const midY = (b.minY + b.maxY) / 2;
    return {
      tx: safeRect.cx - midX * k,
      ty: safeRect.cy - midY * k,
      k,
    };
  }, [geo, safeRect]);

  const fitNearCamera = useMemo<Camera>(() => {
    if (!geo) return { tx: safeRect.cx, ty: safeRect.cy, k: 1 };
    const b = geo.nearBounds;
    const bw = Math.max(140, b.maxX - b.minX);
    const bh = Math.max(140, b.maxY - b.minY);
    const k = clamp(Math.min(safeRect.w / bw, safeRect.h / bh), DEFAULT_MIN_ZOOM, 1.35);
    const midX = (b.minX + b.maxX) / 2;
    const midY = (b.minY + b.maxY) / 2;
    return {
      tx: safeRect.cx - midX * k,
      ty: safeRect.cy - midY * k,
      k,
    };
  }, [geo, safeRect]);

  const minZoom = useMemo(
    () => Math.min(DEFAULT_MIN_ZOOM, fitAllCamera.k * 0.85),
    [fitAllCamera.k],
  );

  const fitCurrent = useCallback(
    (animate = true, targetScope?: ViewScope) => {
      const s = targetScope ?? scope;
      const target = s === "near" ? fitNearCamera : fitAllCamera;
      animateCamTo(target, animate ? 420 : 0);
    },
    [animateCamTo, fitAllCamera, fitNearCamera, scope],
  );

  const fitNodes = useCallback(
    (nodeIds: string[]) => {
      if (!geo || nodeIds.length === 0 || chatCamInterruptedRef.current) return;
      const pts: PlacedNode[] = [];
      for (const id of nodeIds) {
        const n = geo.placed.get(id);
        if (n) pts.push(n);
      }
      if (pts.length === 0) return;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const n of pts) {
        const pad = n.r + 64;
        if (n.x - pad < minX) minX = n.x - pad;
        if (n.x + pad > maxX) maxX = n.x + pad;
        if (n.y - pad < minY) minY = n.y - pad;
        if (n.y + pad > maxY) maxY = n.y + pad;
      }
      const bw = Math.max(180, maxX - minX);
      const bh = Math.max(180, maxY - minY);
      const k = clamp(Math.min(safeRect.w / bw, safeRect.h / bh), minZoom, 1.6);
      const midX = (minX + maxX) / 2;
      const midY = (minY + maxY) / 2;
      animateCamTo(
        {
          tx: safeRect.cx - midX * k,
          ty: safeRect.cy - midY * k,
          k,
        },
        480,
      );
    },
    [animateCamTo, geo, minZoom, safeRect],
  );

  useImperativeHandle(
    forwardedRef,
    () => ({
      fit: () => fitCurrent(true),
      fitNodes,
    }),
    [fitCurrent, fitNodes],
  );

  // Auto-fit on mount, centre change, snapshot change, or viewport resize (unless actively chatting).
  useEffect(() => {
    if (!geo) return;
    if (!didInitFitRef.current) {
      didInitFitRef.current = true;
      fitCurrent(false);
      return;
    }
    if (highlights === null) {
      fitCurrent(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geo, width, height]);

  // Reset tour when centre changes.
  useEffect(() => {
    setFront(null);
    setPlaying(false);
  }, [centre]);

  // Clean up animation frames on unmount.
  useEffect(() => stopAnim, [stopAnim]);

  // Automatically open All rings whenever GraphChat drives highlights so
  // traversal across the whole universe is visible.
  const prevHighlightsNullRef = useRef(true);
  useEffect(() => {
    const isNull = highlights === null;
    if (!isNull) {
      if (scope !== "all") {
        setScope("all");
      }
      if (highlights.size === 0) {
        // Fresh chat turn started: reset manual camera interrupt and show full universe.
        chatCamInterruptedRef.current = false;
        lastChatPanRef.current = 0;
        animateCamTo(fitAllCamera, 360);
      } else if (prevHighlightsNullRef.current) {
        // Inspecting an existing chat turn: frame its retrieved subgraph cleanly.
        chatCamInterruptedRef.current = false;
        fitNodes([...highlights.keys()]);
      }
    } else if (!prevHighlightsNullRef.current) {
      // Chat highlights cleared: re-fit cleanly.
      chatCamInterruptedRef.current = false;
      lastChatPanRef.current = 0;
      fitCurrent(true);
    }
    prevHighlightsNullRef.current = isNull;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlights]);

  // Smoothly pan toward active live GraphChat hops when the hopped node sits
  // outside the comfortable inner viewport (throttled for fluid motion).
  useEffect(() => {
    if (!chatFocusId || !highlights || !geo || chatCamInterruptedRef.current) return;
    const node = geo.placed.get(chatFocusId);
    if (!node) return;

    const panToHop = () => {
      if (chatCamInterruptedRef.current) return;
      const cur = camRef.current;
      const sx = node.x * cur.k + cur.tx;
      const sy = node.y * cur.k + cur.ty;
      const marginX = safeRect.w * 0.18;
      const marginY = safeRect.h * 0.18;
      const inComfortZone =
        sx >= safeRect.left + marginX &&
        sx <= safeRect.left + safeRect.w - marginX &&
        sy >= safeRect.top + marginY &&
        sy <= safeRect.top + safeRect.h - marginY;

      // Gently nudge zoom up if the graph is zoomed super far out, or pan when off-center.
      const targetK = Math.max(cur.k, Math.min(1.05, Math.max(fitAllCamera.k, 0.55)));
      if (inComfortZone && Math.abs(targetK - cur.k) < 0.05) return;

      lastChatPanRef.current = performance.now();
      // Blend 65% toward centering the hop node so surrounding graph context stays visible.
      const desiredTx = safeRect.cx - node.x * targetK;
      const desiredTy = safeRect.cy - node.y * targetK;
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
  }, [chatFocusId, highlights, geo, safeRect, fitAllCamera.k, animateCamTo]);

  // Cursor-centered smooth wheel / trackpad pinch zoom (non-passive so page never scrolls).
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

  // 1-hop ring tour legs, clockwise from 12 o'clock.
  const legs = useMemo(() => {
    if (!geo) return [];
    const ring1 = geo.allNodes.filter((n) => n.kind === "tree" && n.depth === 1);
    const at = (n: PlacedNode) => (((n.angle - FRONT) % TAU) + TAU) % TAU;
    return ring1.sort((a, b) => at(a) - at(b)).map((n) => n.id);
  }, [geo]);
  const leg = front ? legs.indexOf(front) : -1;

  const focusTourNode = useCallback(
    (id: string) => {
      if (!geo) return;
      const node = geo.placed.get(id);
      if (!node) return;
      setFront(id);
      // Smoothly ensure the toured 1-hop node is framed comfortably without jarring zoom.
      const cur = camRef.current;
      const sx = node.x * cur.k + cur.tx;
      const sy = node.y * cur.k + cur.ty;
      const outOfBox =
        sx < safeRect.left + 64 ||
        sx > safeRect.left + safeRect.w - 64 ||
        sy < safeRect.top + 64 ||
        sy > safeRect.top + safeRect.h - 64;
      if (outOfBox) {
        animateCamTo(
          {
            tx: safeRect.cx - node.x * cur.k,
            ty: safeRect.cy - node.y * cur.k,
            k: cur.k,
          },
          340,
        );
      }
    },
    [animateCamTo, geo, safeRect],
  );

  useEffect(() => {
    if (!playing) return;
    const id = window.setTimeout(
      () => {
        const next = leg + 1;
        if (next >= legs.length) setPlaying(false);
        else focusTourNode(legs[next]!);
      },
      leg < 0 ? 0 : LEG_MS,
    );
    return () => window.clearTimeout(id);
  }, [playing, leg, legs, focusTourNode]);

  // Keyboard shortcuts: + / - / 0 for zoom & fit when focus is not in an input.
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

  // Compute collision-free screen-space label visibility so labels stay crisp
  // across 0.25x–3.5x zoom and large 100–1,000+ node graphs.
  const visibleNodes = useMemo(
    () => (!geo ? [] : scope === "near" ? geo.nearNodes : geo.allNodes),
    [geo, scope],
  );

  const visibleEdges = useMemo(
    () => (!geo ? [] : scope === "near" ? geo.edges.filter((e) => e.near) : geo.edges),
    [geo, scope],
  );

  const isVisibleId = useCallback(
    (id: string | null): boolean => {
      if (!id || !geo) return false;
      const n = geo.placed.get(id);
      if (!n) return false;
      return scope === "all" || (n.kind === "tree" && n.depth <= 1);
    },
    [geo, scope],
  );

  const hot =
    (isVisibleId(hover) ? hover : null) ??
    (isVisibleId(externalHoverId) ? externalHoverId : null) ??
    (isVisibleId(front) ? front : null);

  const path = useMemo(() => {
    const s = new Set<string>();
    if (!geo || !hot) return s;
    for (let at: string | null = hot; at; at = geo.placed.get(at)?.parent ?? null) {
      s.add(at);
    }
    return s;
  }, [geo, hot]);

  const visibleLabelIds = useMemo(() => {
    const accepted = new Set<string>();
    if (!geo) return accepted;

    const k = cam.k;
    const totalCount = visibleNodes.length;
    type Cand = { node: PlacedNode; priority: number };
    const candidates: Cand[] = [];

    for (const node of visibleNodes) {
      const chat = highlights?.get(node.id);
      const isHot = hot === node.id || path.has(node.id);
      const isChatFocus = chatFocusId === node.id;
      const isTypeMatch = focusType !== null && node.type === focusType;

      let priority = -1;
      if (isChatFocus || hot === node.id) {
        priority = 5;
      } else if (node.depth === 0 || chat?.state === "cited") {
        priority = 4;
      } else if (chat?.state === "packed" || chat?.state === "seed" || isHot || isTypeMatch) {
        priority = 3;
      } else if (chat) {
        priority = 2;
      } else if (node.kind === "tree" && node.depth === 1) {
        if (k >= 0.36 || geo.ring1Count <= 18) priority = 2;
      } else if (node.kind === "tree" && node.depth === 2) {
        if (k >= 0.72 || totalCount <= 42) priority = 1;
      } else if (node.kind === "island-hub") {
        if (k >= 0.82 || totalCount <= 36) priority = 1;
      } else if (k >= 1.18 || totalCount <= 24) {
        priority = 0;
      }

      if (priority >= 0) {
        candidates.push({ node, priority });
      }
    }

    candidates.sort(
      (a, b) =>
        b.priority - a.priority ||
        b.node.degree - a.node.degree ||
        a.node.title.localeCompare(b.node.title),
    );

    const occupied: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const invLabelScale = clamp(1 / Math.max(0.25, k), 0.85, 2.2);

    for (const { node, priority } of candidates) {
      // Priority 5 (actively hovered / live chat focus) always renders.
      if (priority >= 5) {
        accepted.add(node.id);
        continue;
      }

      const sx = node.x * k + cam.tx;
      const sy = node.y * k + cam.ty;
      // Cull off-screen labels cheaply.
      if (sx < -160 || sx > width + 160 || sy < -60 || sy > height + 60) continue;

      const maxChars = node.depth === 0 ? 34 : node.depth === 1 ? 26 : 22;
      const textLen = Math.min(node.title.length, maxChars);
      const fontPx =
        node.depth === 0
          ? 14
          : node.depth === 1
            ? 11.5
            : 10.5;
      const visualFontPx = Math.min(16, fontPx * (priority >= 3 ? Math.min(1.3, invLabelScale * k) : 1));
      const boxW = textLen * (visualFontPx * 0.58) + 12;
      const boxH = visualFontPx + 6;

      let lx: number;
      let ly: number;
      if (node.depth === 0) {
        lx = sx - boxW / 2;
        ly = sy + (node.r + 12) * k;
      } else {
        const cos = Math.cos(node.angle);
        const offset = (node.r + 10) * k;
        const ax = sx + cos * offset;
        const ay = sy + Math.sin(node.angle) * offset;
        lx = cos > 0.25 ? ax : cos < -0.25 ? ax - boxW : ax - boxW / 2;
        ly = ay - boxH * 0.5;
      }

      const box = { x1: lx - 3, y1: ly - 2, x2: lx + boxW + 3, y2: ly + boxH + 2 };
      const collides =
        priority < 4 &&
        occupied.some(
          (o) => box.x1 < o.x2 && box.x2 > o.x1 && box.y1 < o.y2 && box.y2 > o.y1,
        );
      if (collides) continue;

      occupied.push(box);
      accepted.add(node.id);
    }

    return accepted;
  }, [geo, cam, visibleNodes, highlights, hot, path, chatFocusId, focusType, width, height]);

  // Compute active animated signal pulses for GraphChat traversal.
  const signalPulses = useMemo(() => {
    if (still || !highlights || highlights.size === 0 || !geo) return [];
    const active: Array<{ key: string; path: string; strong: boolean }> = [];
    const secondary: Array<{ key: string; path: string; strong: boolean }> = [];

    for (const edge of visibleEdges) {
      const hFrom = highlights.get(edge.from);
      const hTo = highlights.get(edge.to);
      if (!hFrom || !hTo) continue;

      const touchesFocus = Boolean(
        chatFocusId && (edge.from === chatFocusId || edge.to === chatFocusId),
      );
      // Orient signal into chatFocusId (or from earlier-visited / lower-hop node to later-visited).
      let forward = true;
      if (chatFocusId && edge.from === chatFocusId) {
        forward = false;
      } else if (chatFocusId && edge.to === chatFocusId) {
        forward = true;
      } else if (hFrom.hops !== hTo.hops) {
        forward = hFrom.hops < hTo.hops;
      } else {
        forward = hFrom.at <= hTo.at;
      }

      const d = forward ? edge.d : edge.dRev;
      if (touchesFocus) {
        active.push({ key: edge.key, path: d, strong: true });
      } else {
        secondary.push({ key: edge.key, path: d, strong: false });
      }
    }

    // Always include all edges feeding into chatFocusId + up to 48 other lit traversal edges.
    return [...active, ...secondary.slice(0, 48)];
  }, [still, highlights, geo, visibleEdges, chatFocusId]);

  if (!geo || !centre) return null;

  const nowMs = performance.now();
  const invScale = clamp(1 / Math.max(0.25, cam.k), 0.75, 2.35);

  const pickScope = (next: ViewScope) => {
    if (next === scope) return;
    playTick(0.35);
    setScope(next);
    if (next === "near") {
      if (hover && (geo.placed.get(hover)?.depth ?? 2) > 1) {
        setHover(null);
        onHover(null);
      }
      if (front && (geo.placed.get(front)?.depth ?? 2) > 1) {
        setFront(null);
      }
    }
    fitCurrent(true, next);
  };

  const enter = (id: string) => {
    if (dragRef.current) return;
    setHover(id);
    onHover(id);
  };
  const leave = () => {
    setHover(null);
    onHover(null);
  };
  const press = (id: string) => {
    if (draggedRef.current) return;
    setPlaying(false);
    playTick(0.45);
    onSelect(id);
  };

  // Drag anywhere on the canvas to pan smoothly.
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
      setPlaying(false);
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

  const step = (dir: number) => {
    if (!legs.length) return;
    setPlaying(false);
    playTick(0.35);
    const at = leg < 0 ? (dir > 0 ? -1 : 0) : leg;
    focusTourNode(legs[(at + dir + legs.length) % legs.length]!);
  };
  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (leg >= legs.length - 1) setFront(null);
    setPlaying(true);
  };

  const hotNode = hot ? geo.placed.get(hot) : undefined;
  const parentNode = hotNode?.parent ? geo.placed.get(hotNode.parent) : undefined;
  const frontNode = front && isVisibleId(front) ? geo.placed.get(front) : undefined;
  const chatFocusNode = chatFocusId ? geo.placed.get(chatFocusId) : undefined;
  const chatFocusHighlight = chatFocusId ? highlights?.get(chatFocusId) : undefined;

  const visibleCount = visibleNodes.length;
  const hop1Count = geo.ring1Count;
  const reviewCount = visibleNodes.filter((n) => n.health === "review").length;
  const islandsCount = scope === "all" ? geo.disjointNodeCount : 0;

  const isNodeDim = (node: PlacedNode) => {
    const chat = highlights?.get(node.id);
    const isHot = hot === node.id;
    const isChatFocus = chatFocusId === node.id;
    const focusDim =
      hot !== null &&
      !path.has(node.id) &&
      node.depth !== 0 &&
      !(hotNode?.clusterId && node.clusterId === hotNode.clusterId);
    const chatDim = highlights !== null && !chat && !isChatFocus;
    const typeDim = focusType !== null && node.type !== focusType && !isHot && !isChatFocus;
    return focusDim || chatDim || typeDim;
  };

  // Screen position helper for floating hover card & active chat hop pill.
  const toScreen = (node: PlacedNode) => ({
    x: node.x * cam.k + cam.tx,
    y: node.y * cam.k + cam.ty,
  });

  const hotScreen = hotNode ? toScreen(hotNode) : null;
  const chatFocusScreen =
    chatFocusNode && chatFocusHighlight && highlights !== null ? toScreen(chatFocusNode) : null;
  const chatFocusInView = Boolean(
    chatFocusScreen &&
      chatFocusScreen.x >= -24 &&
      chatFocusScreen.x <= width + 24 &&
      chatFocusScreen.y >= -24 &&
      chatFocusScreen.y <= height + 24,
  );

  return (
    <div
      ref={containerRef}
      className="rings"
      data-dark={dark || undefined}
      data-live={panning || undefined}
      data-compact={compact || undefined}
      style={{ width, height }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onDoubleClick={(event) => {
        if ((event.target as Element).closest?.(".rings-ctl,.rings-node")) return;
        fitCurrent(true);
      }}
    >
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={`Rings universe around ${geo.placed.get(centre)!.title} (${visibleCount} notes)`}
      >
        <defs>
          <filter id={`${uid}-signal-glow`} x="-100%" y="-100%" width="300%" height="300%">
            <feGaussianBlur stdDeviation="2.4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        <g transform={`translate(${cam.tx.toFixed(2)}, ${cam.ty.toFixed(2)}) scale(${cam.k.toFixed(4)})`}>
          {/* Concentric hop guide rings + outer orbital galaxy belt shells */}
          <g className="rings-guides" aria-hidden>
            {geo.ringRadii.map((r, depth) => {
              if (depth === 0) return null;
              if (scope === "near" && depth > 1) return null;
              const showHopLabel = depth <= 2 || cam.k >= 0.45 || depth === geo.maxDepth;
              return (
                <g key={`guide-${depth}`}>
                  <circle cx={0} cy={0} r={r} vectorEffect="non-scaling-stroke" />
                  {showHopLabel ? (
                    <text
                      x={Math.cos(geo.guideGapAngle) * (r + 8 * invScale)}
                      y={Math.sin(geo.guideGapAngle) * (r + 8 * invScale)}
                      style={{ fontSize: `${(10 * Math.min(1.8, invScale)).toFixed(1)}px` }}
                    >
                      {depth === 1 ? "1 hop" : `${depth} hops`}
                    </text>
                  ) : null}
                </g>
              );
            })}

            {scope === "all"
              ? geo.islandShellRadii.map((sr, idx) => (
                  <circle
                    key={`shell-${idx}`}
                    className="rings-guide-islands"
                    cx={0}
                    cy={0}
                    r={sr}
                    vectorEffect="non-scaling-stroke"
                  />
                ))
              : null}

            {/* Subtle enclosing orbits around multi-node disconnected cluster islands */}
            {scope === "all"
              ? geo.clusterHalos.map((halo) => {
                  const dim = highlights !== null && !highlights.has(halo.id);
                  return (
                    <circle
                      key={`cluster-halo-${halo.id}`}
                      className={
                        halo.health === "review"
                          ? "rings-cluster-halo rings-cluster-halo-review"
                          : "rings-cluster-halo"
                      }
                      data-dim={dim || undefined}
                      cx={halo.cx}
                      cy={halo.cy}
                      r={halo.radius}
                      vectorEffect="non-scaling-stroke"
                    />
                  );
                })
              : null}
          </g>

          {/* Real edges across ALL hops + cross-chords + internal cluster island edges */}
          <g className="rings-links">
            {visibleEdges.map((edge) => {
              const lit =
                hot !== null &&
                ((path.has(edge.from) && path.has(edge.to)) ||
                  edge.from === hot ||
                  edge.to === hot);
              const chatLit =
                highlights !== null && highlights.has(edge.from) && highlights.has(edge.to);
              const chatActive = Boolean(
                chatLit &&
                  chatFocusId &&
                  (edge.from === chatFocusId || edge.to === chatFocusId),
              );
              const chatCold = highlights !== null && !chatLit && !chatActive;
              const nodeA = geo.placed.get(edge.from)!;
              const nodeB = geo.placed.get(edge.to)!;
              const typeCold =
                focusType !== null && nodeA.type !== focusType && nodeB.type !== focusType;
              const cold = (hot !== null && !lit) || chatCold || typeCold;

              return (
                <path
                  key={edge.key}
                  d={edge.d}
                  className="rings-link"
                  vectorEffect="non-scaling-stroke"
                  data-kind={edge.kind}
                  data-status={edge.health}
                  data-lit={lit || undefined}
                  data-chat-lit={chatLit || undefined}
                  data-chat-active={chatActive || undefined}
                  data-cold={cold || undefined}
                />
              );
            })}
          </g>

          {/* Animated glowing emerald signal dots actively traveling along traversed chat edges */}
          {signalPulses.length > 0 ? (
            <g className="rings-signals" aria-hidden>
              {signalPulses.map((sig, idx) => (
                <g key={`sig-${sig.key}`}>
                  <circle
                    className={sig.strong ? "rings-signal-dot rings-signal-strong" : "rings-signal-dot"}
                    r={(sig.strong ? 4.2 : 2.8) * Math.min(1.6, invScale)}
                    filter={sig.strong ? `url(#${uid}-signal-glow)` : undefined}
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
                      r={3.2 * Math.min(1.6, invScale)}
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

          {/* All visible memory nodes (100% of snapshot in All mode) */}
          <g className="rings-nodes">
            {visibleNodes.map((node) => {
              const dim = isNodeDim(node);
              const isHot = hot === node.id;
              const isFront = front === node.id;
              const chat = highlights?.get(node.id);
              const isChatFocus = chatFocusId === node.id;
              const chatRecent = Boolean(chat && chat.at > 0 && nowMs - chat.at < CHAT_HOP_PULSE_MS);
              const pulseAt = livePulses?.get(node.id);
              const pulsing = pulseAt !== undefined && nowMs - pulseAt < LIVE_PULSE_DURATION_MS;
              const isTeam = Boolean(teamIds?.has(node.id));

              const r = node.r;
              const haloRadius =
                node.depth === 0 ? r + 9 : node.depth === 1 ? r + 3.5 : r + 2.6;
              const chatStroke = chat ? highlightInk(chat.state, dark) : undefined;
              const showLabel = visibleLabelIds.has(node.id) && !isChatFocus;

              const cos = Math.cos(node.angle);
              const anchor =
                node.depth === 0
                  ? "middle"
                  : cos > 0.25
                    ? "start"
                    : cos < -0.25
                      ? "end"
                      : "middle";
              const labelScale =
                node.depth === 0 || isHot || Boolean(chat)
                  ? Math.min(1.75, invScale)
                  : Math.min(1.25, invScale);
              const labelDist = r + 10 * labelScale;
              const lx = node.depth === 0 ? 0 : Math.cos(node.angle) * labelDist;
              const ly =
                node.depth === 0 ? r + 20 * labelScale : Math.sin(node.angle) * labelDist + 3.5 * labelScale;
              const baseFont =
                node.depth === 0 ? 15 : node.depth === 1 ? 11.5 : 10.5;
              const fontSize = baseFont * labelScale;

              return (
                <g
                  key={node.id}
                  className={node.kind === "tree" ? "rings-node" : "rings-node rings-island"}
                  transform={`translate(${node.x.toFixed(1)}, ${node.y.toFixed(1)})`}
                  data-depth={node.depth}
                  data-kind={node.kind}
                  data-status={node.health}
                  data-dim={dim || undefined}
                  data-hot={isHot || undefined}
                  data-front={isFront || undefined}
                  data-chat-focus={isChatFocus || undefined}
                  style={{ "--ring-node-color": typeColor(node.type, dark) } as CSSProperties}
                  tabIndex={0}
                  role="button"
                  aria-label={
                    node.depth === 0
                      ? `${node.title}, ${node.type}, centre`
                      : node.depth > 0
                        ? `${node.title}, ${node.type}, ${node.depth} ${node.depth === 1 ? "hop" : "hops"} away`
                        : node.clusterSize >= 2
                          ? `${node.title}, ${node.type}, island cluster of ${node.clusterSize}`
                          : `${node.title}, ${node.type}, unlinked memory`
                  }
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
                  <g className="rings-mark">
                    {/* Generous invisible hit target so outer nodes remain easy to click even zoomed out */}
                    <circle className="rings-hit" r={Math.max(r + 6, 11 * Math.min(1.5, invScale))} />
                    {node.depth === 0 ? (
                      <circle
                        className={
                          node.health === "review" ? "rings-halo rings-halo-review" : "rings-halo"
                        }
                        r={haloRadius}
                      />
                    ) : node.health === "review" ? (
                      <circle className="rings-status-review" r={haloRadius} />
                    ) : node.kind === "orphan" ? (
                      <circle className="rings-island-halo" r={haloRadius} />
                    ) : (
                      <circle
                        className="rings-status-ring"
                        data-thriving={node.vitality === "thriving" || undefined}
                        r={haloRadius}
                      />
                    )}
                    {isTeam && !chat ? (
                      <circle className="rings-team-ring" r={haloRadius + 2.2} />
                    ) : null}
                    {pulsing ? (
                      <>
                        <circle className="rings-live-ring" r={haloRadius + 2.2} />
                        <circle
                          key={`pulse-${pulseAt}`}
                          className="rings-live-ripple"
                          r={haloRadius + 2.2}
                        />
                      </>
                    ) : null}
                    {chat ? (
                      <circle
                        className="rings-chat"
                        r={haloRadius + 2.6}
                        stroke={chatStroke}
                      />
                    ) : null}
                    {isChatFocus ? (
                      <circle
                        className="rings-hop-ring"
                        r={haloRadius + 5 * Math.min(1.5, invScale)}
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
                        r={haloRadius + 3.5 * Math.min(1.5, invScale)}
                        style={
                          chat.state === "cited" && chatStroke
                            ? { stroke: chatStroke }
                            : undefined
                        }
                      />
                    ) : null}
                    <circle className="rings-dot" r={r} />
                  </g>
                  {showLabel ? (
                    <text
                      className={
                        node.kind === "tree" ? "rings-label" : "rings-label rings-label-island"
                      }
                      x={lx}
                      y={ly}
                      textAnchor={anchor}
                      data-depth={node.depth}
                      data-struck={node.vitality === "superseded" || undefined}
                      style={{
                        fontSize: `${fontSize.toFixed(1)}px`,
                        strokeWidth: `${(3.6 * labelScale).toFixed(1)}px`,
                      }}
                    >
                      {trunc(node.title, node.depth === 0 ? 38 : node.depth === 1 ? 28 : 22)}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </g>
        </g>
      </svg>

      {/* Crisp screen-space floating label on the currently visited live GraphChat hop node */}
      {chatFocusNode && chatFocusHighlight && chatFocusScreen && chatFocusInView ? (
        <div
          className="rings-hop-pill"
          style={{
            left: clamp(chatFocusScreen.x, 96, width - 96),
            top: clamp(chatFocusScreen.y - (chatFocusNode.r * cam.k + 28), 16, height - 120),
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

      {/* Hover / Tour preview card */}
      {hotNode && hotScreen && hotNode.depth !== 0 && !panning && !(width < 640 && hotNode.id === front) ? (
        <div
          className="rings-card"
          style={{
            left: clamp(
              hotScreen.x + (hotScreen.x > width / 2 ? -258 : 20),
              12,
              Math.max(12, width - 256),
            ),
            top: clamp(
              hotScreen.y < height / 2 ? hotScreen.y + 20 : hotScreen.y - 144,
              12,
              Math.max(12, height - 216),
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
              {hotNode.depth > 0
                ? `${hotNode.depth} hop${hotNode.depth > 1 ? "s" : ""}`
                : hotNode.clusterSize >= 2
                  ? `Island · ${hotNode.clusterSize}`
                  : "Orphan"}
            </span>
          </div>
          <div
            className="rings-card-title"
            data-struck={hotNode.vitality === "superseded" || undefined}
          >
            {hotNode.title}
          </div>
          {parentNode && hotNode.kind === "tree" && hotNode.predicate ? (
            <div className="rings-card-via">
              {hotNode.outbound ? (
                <>
                  {trunc(parentNode.title, 26)} <b>{hotNode.predicate.replace(/_/g, " ")}</b> this
                </>
              ) : (
                <>
                  this <b>{hotNode.predicate.replace(/_/g, " ")}</b> {trunc(parentNode.title, 26)}
                </>
              )}
            </div>
          ) : hotNode.kind !== "tree" ? (
            <div className="rings-card-via">
              {hotNode.clusterSize >= 2
                ? `Disconnected cluster · ${hotNode.clusterSize} notes`
                : "Unlinked memory"}
            </div>
          ) : null}
          <div className="rings-card-hint">Click to centre &amp; inspect</div>
        </div>
      ) : null}

      {/* Compact bottom bar: 1-hop tour + zoom (+ / − / Fit) + Near | All + rolling universe legend */}
      <div className="rings-ctl" role="group" aria-label="Rings controls">
        <div className="rings-ctl-top">
          {legs.length > 1 ? (
            <>
              <div className="rings-ctl-nav">
                <button
                  type="button"
                  className="rings-ctl-btn"
                  onClick={() => step(-1)}
                  aria-label="Previous 1-hop note"
                >
                  <ChevronLeft size={15} strokeWidth={2.2} />
                </button>
                <button
                  type="button"
                  className="rings-ctl-btn"
                  data-main
                  onClick={togglePlay}
                  aria-label={playing ? "Pause 1-hop tour" : "Play 1-hop tour"}
                >
                  {playing ? (
                    <Pause size={12} strokeWidth={2.4} fill="currentColor" />
                  ) : (
                    <Play size={12} strokeWidth={2.4} fill="currentColor" />
                  )}
                </button>
                <button
                  type="button"
                  className="rings-ctl-btn"
                  onClick={() => step(1)}
                  aria-label="Next 1-hop note"
                >
                  <ChevronRight size={15} strokeWidth={2.2} />
                </button>
              </div>
              <div className="rings-ctl-body">
                <div className="rings-ctl-title" aria-live="polite">
                  {chatFocusNode && chatFocusHighlight ? (
                    <>
                      <span className="rings-ctl-n">
                        {CHAT_STATE_SHORT[chatFocusHighlight.state]}
                      </span>
                      {trunc(chatFocusNode.title, 28)}
                    </>
                  ) : frontNode ? (
                    <>
                      <span className="rings-ctl-n">{String(leg + 1).padStart(2, "0")}</span>
                      {trunc(frontNode.title, 28)}
                    </>
                  ) : (
                    <span className="rings-ctl-hint">Drag to pan · scroll to zoom</span>
                  )}
                </div>
                <div className="rings-legs">
                  {legs.slice(0, 32).map((id, k) => (
                    <button
                      key={id}
                      type="button"
                      className="rings-leg"
                      data-done={(leg >= 0 && k < leg) || undefined}
                      data-on={k === leg || undefined}
                      data-run={(playing && k === leg) || undefined}
                      style={{ "--leg-ms": `${LEG_MS}ms` } as CSSProperties}
                      aria-label={geo.placed.get(id)!.title}
                      onClick={() => {
                        setPlaying(false);
                        focusTourNode(id);
                      }}
                    />
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="rings-ctl-body rings-ctl-body-solo">
              <div className="rings-ctl-title">
                {chatFocusNode && chatFocusHighlight ? (
                  <>
                    <span className="rings-ctl-n">
                      {CHAT_STATE_SHORT[chatFocusHighlight.state]}
                    </span>
                    {trunc(chatFocusNode.title, 30)}
                  </>
                ) : (
                  <span className="rings-ctl-hint">{trunc(geo.placed.get(centre)!.title, 32)}</span>
                )}
              </div>
            </div>
          )}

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
              title="Fit entire graph (0)"
              aria-label="Fit entire graph"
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

          <div className="rings-seg" role="radiogroup" aria-label="Ring depth">
            {(["near", "all"] as ViewScope[]).map((s) => {
              const on = scope === s;
              return (
                <button
                  key={s}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-on={on || undefined}
                  onClick={() => pickScope(s)}
                >
                  {on ? (
                    <motion.span
                      layoutId={`${uid}-hops-pill`}
                      className="rings-seg-pill"
                      transition={still ? { duration: 0 } : SETTLE}
                    />
                  ) : null}
                  <span className="rings-seg-label">{s === "near" ? "Near" : "All"}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="rings-legend" aria-label="Visible memory counts">
          <span className="rings-stat">
            <svg className="rings-key" width={11} height={11} viewBox="0 0 12 12" aria-hidden>
              <circle className="rings-key-solid" cx={6} cy={6} r={4.5} />
              <circle className="rings-key-dot" cx={6} cy={6} r={2} />
            </svg>
            <span>{scope === "all" ? "All" : "Near"}</span>
            <RollingFig value={visibleCount} reducedMotion={still} />
            <span>{visibleCount === 1 ? "note" : "notes"}</span>
          </span>
          <span className="rings-sep" aria-hidden>·</span>
          <span className="rings-stat">
            <span>1-hop</span>
            <RollingFig value={hop1Count} reducedMotion={still} />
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
        </div>
      </div>
    </div>
  );
}
