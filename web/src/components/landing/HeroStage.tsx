import {
  type FocusEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { playTick } from "@/components/bencho/sounds";
import "./landing.css";

type MomentId = "deploys" | "retries" | "latency";

type RingNodeRole = "center" | "live" | "superseded" | "context";

type RingNodeDef = {
  id: string;
  label: string;
  ring: 0 | 1 | 2;
  angle: number;
  role: RingNodeRole;
  parentId?: string;
};

type MomentSpec = {
  id: MomentId;
  tabLabel: string;
  centerLabel: string;
  liveRule: string;
  liveSource: string;
  supersededLabel: string;
  supersededSource: string;
  contextRing1: readonly [string, string, string, string];
  contextRing2: readonly [
    string, // child of live1
    string, // child 1 of r1-2
    string, // child 2 of r1-2
    string, // child 1 of r1-3
    string, // child 2 of r1-3
    string, // child 1 of r1-4
    string, // child 2 of r1-4
    string, // child of r1-5
  ];
};

type QuadCurve = {
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  x2: number;
  y2: number;
};

type AmbientNode = {
  id: string;
  x: number;
  y: number;
  r: number;
  kind: "hub" | "superseded" | "bone" | "orphan";
};

type AmbientEdge = {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  superseded?: boolean;
};

const EASE = [0.22, 1, 0.36, 1] as const;
const MOMENT_DURATION_MS = 6800;

const VIEW_W = 680;
const VIEW_H = 540;
const CX = 320;
const CY = 274;
const R1 = 104;
const R2 = 192;

// Curated sector angles from Variation B so the live emerald arc sits cleanly
// in the upper-right (~2 o'clock) with the superseded amber branch directly
// below (~4:30) for immediate visual contrast.
const R1_ANGLES = {
  live1: -0.34,
  sup1: 0.44,
  c1: 1.48,
  c2: 2.48,
  c3: 3.46,
  c4: -1.36,
} as const;

const R2_ANGLES = {
  live2: -0.52,
  liveSibling: -0.1,
  sup2: 0.56,
  c1a: 1.24,
  c1b: 1.72,
  c2a: 2.26,
  c2b: 2.74,
  c3a: 3.26,
  c3b: 3.74,
  c4a: -1.36,
} as const;

const MOMENTS: readonly MomentSpec[] = [
  {
    id: "deploys",
    tabLabel: "Deploys",
    centerLabel: "Deploy policy",
    liveRule: "Freeze Thu 6pm",
    liveSource: "eng sync",
    supersededLabel: "Fri 5pm",
    supersededSource: "Q3 retro",
    contextRing1: [
      "Rollback playbook",
      "Staging canary",
      "CI deploy gate",
      "Release checklist",
    ],
    contextRing2: [
      "PagerDuty",
      "Migration locks",
      "DB snapshots",
      "Error budget",
      "Canary metrics",
      "Build cache",
      "Flaky tests",
      "Changelog bot",
    ],
  },
  {
    id: "retries",
    tabLabel: "Retries",
    centerLabel: "Webhook retries",
    liveRule: "Backoff 3x",
    liveSource: "incident #412",
    supersededLabel: "Retry 10x",
    supersededSource: "old config",
    contextRing1: [
      "Idempotency key",
      "Dead letter queue",
      "Stripe webhook",
      "Timeout 8s",
    ],
    contextRing2: [
      "Signature check",
      "Queue cap",
      "Replay tool",
      "Alert rule",
      "Ledger sync",
      "Worker pool",
      "Rate limit",
      "Billing hook",
    ],
  },
  {
    id: "latency",
    tabLabel: "Latency",
    centerLabel: "API latency",
    liveRule: "Cache reads",
    liveSource: "perf review",
    supersededLabel: "Uncached DB",
    supersededSource: "v1 query",
    contextRing1: [
      "Pool limit 40",
      "Read replica",
      "Edge TTL 30s",
      "p99 target",
    ],
    contextRing2: [
      "Warm keys",
      "Conn timeout",
      "Index scan",
      "Replica lag",
      "SLO budget",
      "CDN purge",
      "Trace span",
      "Load test",
    ],
  },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quadCurvePoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bend = 0.13,
): QuadCurve {
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const dx = x2 - x1;
  const dy = y2 - y1;
  return {
    x1,
    y1,
    cx: mx - dy * bend,
    cy: my + dx * bend,
    x2,
    y2,
  };
}

function pointOnQuad(q: QuadCurve, t: number): { x: number; y: number } {
  const mt = 1 - t;
  return {
    x: mt * mt * q.x1 + 2 * mt * t * q.cx + t * t * q.x2,
    y: mt * mt * q.y1 + 2 * mt * t * q.cy + t * t * q.y2,
  };
}

function quadPathD(q: QuadCurve): string {
  return `M ${q.x1.toFixed(1)} ${q.y1.toFixed(1)} Q ${q.cx.toFixed(1)} ${q.cy.toFixed(1)} ${q.x2.toFixed(1)} ${q.y2.toFixed(1)}`;
}

function buildAmbientGalaxy(): { nodes: AmbientNode[]; edges: AmbientEdge[] } {
  const rand = mulberry32(42071);
  const nodes: AmbientNode[] = [];
  const edges: AmbientEdge[] = [];

  const clusters: ReadonlyArray<{
    id: string;
    cx: number;
    cy: number;
    count: number;
    hasHub: boolean;
    hasSuperseded: boolean;
  }> = [
    { id: "ul", cx: 112, cy: 96, count: 9, hasHub: false, hasSuperseded: false },
    { id: "ur", cx: 562, cy: 94, count: 10, hasHub: true, hasSuperseded: true },
    { id: "ll", cx: 114, cy: 454, count: 10, hasHub: true, hasSuperseded: false },
    { id: "lr", cx: 572, cy: 448, count: 10, hasHub: true, hasSuperseded: false },
  ];

  const minClearRadius = R2 + 34;

  for (const cluster of clusters) {
    const local: AmbientNode[] = [];
    for (let i = 0; i < cluster.count; i += 1) {
      const isHub = i === 0 && cluster.hasHub;
      const isSup = i === 1 && cluster.hasSuperseded;
      const ang = (i / Math.max(1, cluster.count - 1)) * Math.PI * 2 + rand() * 0.55;
      const dist = isHub ? 4 : 26 + rand() * 68;
      let x = cluster.cx + Math.cos(ang) * dist;
      let y = cluster.cy + Math.sin(ang) * dist;

      // Push any node that drifts inside the central orbital clearing cleanly outward
      const dx = x - CX;
      const dy = y - CY;
      const d = Math.hypot(dx, dy) || 1;
      if (d < minClearRadius) {
        const push = minClearRadius + 10 + rand() * 24;
        x = CX + (dx / d) * push;
        y = CY + (dy / d) * push;
      }

      const node: AmbientNode = {
        id: `${cluster.id}-${i}`,
        x,
        y,
        r: isHub ? 3.8 : isSup ? 2.6 : 1.7 + rand() * 1.1,
        kind: isHub ? "hub" : isSup ? "superseded" : "bone",
      };
      local.push(node);
      nodes.push(node);
    }

    // Organic Obsidian star-and-mesh connections inside each peripheral cluster
    const center = local[0];
    for (let i = 1; i < local.length; i += 1) {
      const target = local[i];
      if (i <= 5 || rand() < 0.55) {
        edges.push({
          id: `${center.id}-${target.id}`,
          x1: center.x,
          y1: center.y,
          x2: target.x,
          y2: target.y,
          superseded: target.kind === "superseded",
        });
      }
      const next = local[(i % (local.length - 1)) + 1];
      if (next && next.id !== target.id && rand() < 0.58) {
        edges.push({
          id: `${target.id}-${next.id}`,
          x1: target.x,
          y1: target.y,
          x2: next.x,
          y2: next.y,
        });
      }
    }
  }

  // Outer perimeter orphan motes
  const orphanCoords: ReadonlyArray<readonly [number, number]> = [
    [54, 212],
    [62, 336],
    [226, 46],
    [438, 44],
    [632, 232],
    [626, 338],
    [244, 502],
    [432, 504],
  ];
  orphanCoords.forEach(([x, y], idx) => {
    nodes.push({
      id: `orphan-${idx}`,
      x,
      y,
      r: 1.65,
      kind: "orphan",
    });
  });

  return { nodes, edges };
}

function buildMomentGraph(moment: MomentSpec) {
  const defs: RingNodeDef[] = [
    { id: "center", label: moment.centerLabel, ring: 0, angle: 0, role: "center" },
    { id: "live1", label: moment.liveRule, ring: 1, angle: R1_ANGLES.live1, role: "live", parentId: "center" },
    { id: "sup1", label: moment.supersededLabel, ring: 1, angle: R1_ANGLES.sup1, role: "superseded", parentId: "center" },
    { id: "c1", label: moment.contextRing1[0], ring: 1, angle: R1_ANGLES.c1, role: "context", parentId: "center" },
    { id: "c2", label: moment.contextRing1[1], ring: 1, angle: R1_ANGLES.c2, role: "context", parentId: "center" },
    { id: "c3", label: moment.contextRing1[2], ring: 1, angle: R1_ANGLES.c3, role: "context", parentId: "center" },
    { id: "c4", label: moment.contextRing1[3], ring: 1, angle: R1_ANGLES.c4, role: "context", parentId: "center" },
    { id: "live2", label: moment.liveSource, ring: 2, angle: R2_ANGLES.live2, role: "live", parentId: "live1" },
    { id: "liveSibling", label: moment.contextRing2[0], ring: 2, angle: R2_ANGLES.liveSibling, role: "context", parentId: "live1" },
    { id: "sup2", label: moment.supersededSource, ring: 2, angle: R2_ANGLES.sup2, role: "superseded", parentId: "sup1" },
    { id: "c1a", label: moment.contextRing2[1], ring: 2, angle: R2_ANGLES.c1a, role: "context", parentId: "c1" },
    { id: "c1b", label: moment.contextRing2[2], ring: 2, angle: R2_ANGLES.c1b, role: "context", parentId: "c1" },
    { id: "c2a", label: moment.contextRing2[3], ring: 2, angle: R2_ANGLES.c2a, role: "context", parentId: "c2" },
    { id: "c2b", label: moment.contextRing2[4], ring: 2, angle: R2_ANGLES.c2b, role: "context", parentId: "c2" },
    { id: "c3a", label: moment.contextRing2[5], ring: 2, angle: R2_ANGLES.c3a, role: "context", parentId: "c3" },
    { id: "c3b", label: moment.contextRing2[6], ring: 2, angle: R2_ANGLES.c3b, role: "context", parentId: "c3" },
    { id: "c4a", label: moment.contextRing2[7], ring: 2, angle: R2_ANGLES.c4a, role: "context", parentId: "c4" },
  ];

  const nodes = defs.map((d) => {
    const r = d.ring === 0 ? 0 : d.ring === 1 ? R1 : R2;
    return {
      ...d,
      x: CX + Math.cos(d.angle) * r,
      y: CY + Math.sin(d.angle) * r,
    };
  });

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  const edges = nodes
    .filter((n) => n.parentId)
    .map((n, idx) => {
      const parent = nodeMap.get(n.parentId!)!;
      const hop: 1 | 2 = n.ring === 1 ? 1 : 2;
      const bend = hop === 1 ? (idx % 2 === 0 ? 0.13 : -0.11) : 0.11;
      const curve = quadCurvePoints(parent.x, parent.y, n.x, n.y, bend);
      return {
        id: `${parent.id}-${n.id}`,
        from: parent.id,
        to: n.id,
        hop,
        role: n.role,
        curve,
        d: quadPathD(curve),
      };
    });

  return { nodes, nodeMap, edges };
}

function getHoverLabelPos(node: {
  x: number;
  y: number;
  ring: 0 | 1 | 2;
  angle: number;
}): { x: number; y: number; anchor: "start" | "middle" | "end" } {
  const cosA = Math.cos(node.angle);
  const sinA = Math.sin(node.angle);
  const pad = node.ring === 1 ? 14 : 13;
  if (sinA < -0.82) {
    return { x: node.x, y: node.y - 15, anchor: "middle" };
  }
  if (sinA > 0.82) {
    return { x: node.x, y: node.y + 21, anchor: "middle" };
  }
  if (cosA >= 0) {
    return { x: node.x + pad, y: node.y + 4, anchor: "start" };
  }
  return { x: node.x - pad, y: node.y + 4, anchor: "end" };
}

type BeadHandles = {
  trail: SVGLineElement | null;
  halo: SVGCircleElement | null;
  core: SVGCircleElement | null;
};

function updateBeadDom(handles: BeadHandles, curve: QuadCurve, phase: number) {
  const p = pointOnQuad(curve, phase);
  const pTrail = pointOnQuad(curve, Math.max(0, phase - 0.085));
  if (handles.trail) {
    handles.trail.setAttribute("x1", pTrail.x.toFixed(1));
    handles.trail.setAttribute("y1", pTrail.y.toFixed(1));
    handles.trail.setAttribute("x2", p.x.toFixed(1));
    handles.trail.setAttribute("y2", p.y.toFixed(1));
  }
  if (handles.halo) {
    handles.halo.setAttribute("cx", p.x.toFixed(1));
    handles.halo.setAttribute("cy", p.y.toFixed(1));
  }
  if (handles.core) {
    handles.core.setAttribute("cx", p.x.toFixed(1));
    handles.core.setAttribute("cy", p.y.toFixed(1));
  }
}

function StruckAmberLabel({ x, y, text }: { x: number; y: number; text: string }) {
  const textRef = useRef<SVGTextElement | null>(null);
  const lineRef = useRef<SVGLineElement | null>(null);
  const fallbackW = text.length * 6.4;

  useLayoutEffect(() => {
    const txt = textRef.current;
    const line = lineRef.current;
    if (!txt || !line) return;
    const w =
      typeof txt.getComputedTextLength === "function"
        ? txt.getComputedTextLength()
        : fallbackW;
    if (w > 4) {
      line.setAttribute("x2", (x + w).toFixed(1));
    }
  }, [x, text, fallbackW]);

  return (
    <>
      <text
        ref={textRef}
        x={x}
        y={y}
        textAnchor="start"
        fill="rgba(227, 161, 95, 0.86)"
        fontSize={11.5}
        fontWeight={440}
        className="hero-orbit-label"
      >
        {text}
      </text>
      <line
        ref={lineRef}
        x1={x}
        y1={y - 3.6}
        x2={x + fallbackW}
        y2={y - 3.6}
        stroke="rgba(227, 161, 95, 0.74)"
        strokeWidth={1.05}
      />
    </>
  );
}

export function HeroStage() {
  const reduceMotion = Boolean(useReducedMotion());
  const stageRef = useRef<HTMLDivElement>(null);
  const [momentIndex, setMomentIndex] = useState(0);
  const [hasTransitioned, setHasTransitioned] = useState(false);
  const [hoveredStage, setHoveredStage] = useState(false);
  const [focusedStage, setFocusedStage] = useState(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  const bead1Ref = useRef<BeadHandles>({ trail: null, halo: null, core: null });
  const bead2Ref = useRef<BeadHandles>({ trail: null, halo: null, core: null });

  const ambient = useMemo(() => buildAmbientGalaxy(), []);
  const moment = MOMENTS[momentIndex];
  const graph = useMemo(() => buildMomentGraph(moment), [moment]);

  const liveEdge1 = useMemo(
    () => graph.edges.find((e) => e.from === "center" && e.to === "live1")!,
    [graph],
  );
  const liveEdge2 = useMemo(
    () => graph.edges.find((e) => e.from === "live1" && e.to === "live2")!,
    [graph],
  );

  const isPaused = hoveredStage || focusedStage;

  // Quietly cycle between the 3 crisp plain-English moments when not paused or reduced-motion.
  useEffect(() => {
    if (reduceMotion || isPaused) return;
    const id = window.setInterval(() => {
      setHasTransitioned(true);
      setMomentIndex((prev) => (prev + 1) % MOMENTS.length);
    }, MOMENT_DURATION_MS);
    return () => window.clearInterval(id);
  }, [reduceMotion, isPaused]);

  // Smooth 60fps gliding emerald comet beads along the live Bezier path (0 React re-renders per frame).
  useEffect(() => {
    const el = stageRef.current;
    // Always position beads cleanly mid-flight on mount & under reduced motion.
    const initialPhase1 = (0.42 * 0.42 + 0.16) % 1;
    const initialPhase2 = (0.42 * 0.42 + 0.58) % 1;
    updateBeadDom(bead1Ref.current, liveEdge1.curve, initialPhase1);
    updateBeadDom(bead2Ref.current, liveEdge2.curve, initialPhase2);

    if (reduceMotion || !el) return;

    let raf = 0;
    let visible = true;
    let simTime = 0.42;
    let lastTs = performance.now();

    const step = (now: number) => {
      raf = 0;
      const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      simTime += dt;

      const phase1 = (simTime * 0.42 + 0.16) % 1;
      const phase2 = (simTime * 0.42 + 0.58) % 1;
      updateBeadDom(bead1Ref.current, liveEdge1.curve, phase1);
      updateBeadDom(bead2Ref.current, liveEdge2.curve, phase2);

      if (visible && !document.hidden) {
        raf = requestAnimationFrame(step);
      }
    };

    const wake = () => {
      if (raf || !visible || document.hidden) return;
      lastTs = performance.now();
      raf = requestAnimationFrame(step);
    };

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(([entry]) => {
            visible = entry.isIntersecting;
            if (visible) wake();
          })
        : null;
    io?.observe(el);

    const onVis = () => {
      if (!document.hidden && visible) wake();
    };
    document.addEventListener("visibilitychange", onVis);

    wake();

    return () => {
      cancelAnimationFrame(raf);
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [liveEdge1, liveEdge2, reduceMotion]);

  // Compute highlighted path edges when hovering any ring node.
  const hoveredEdgeIds = useMemo(() => {
    if (!hoveredNodeId) return new Set<string>();
    const set = new Set<string>();
    const target = graph.nodeMap.get(hoveredNodeId);
    if (!target) return set;

    for (const edge of graph.edges) {
      if (edge.from === hoveredNodeId || edge.to === hoveredNodeId) {
        set.add(edge.id);
      }
    }
    // If hovering a 2-hop node, also illuminate its parent's 1-hop spoke back to center.
    if (target.ring === 2 && target.parentId) {
      set.add(`center-${target.parentId}`);
    }
    return set;
  }, [hoveredNodeId, graph]);

  const hoveredNode = hoveredNodeId ? graph.nodeMap.get(hoveredNodeId) ?? null : null;
  const centerNode = graph.nodeMap.get("center")!;
  const live2Node = graph.nodeMap.get("live2")!;
  const sup1Node = graph.nodeMap.get("sup1")!;

  const selectMoment = (idx: number) => {
    if (idx === momentIndex) return;
    playTick(0.35);
    setHasTransitioned(true);
    setHoveredNodeId(null);
    setMomentIndex(idx);
  };

  const onFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLElement && event.target.matches(":focus-visible")) {
      setFocusedStage(true);
    }
  };

  const onBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocusedStage(false);
    }
  };

  const shouldAnimateEntrance = hasTransitioned && !reduceMotion;

  // Floating micro-label coordinates above-right of live2 (zero box, zero border).
  const liveTagX = live2Node.x - 18;
  const liveTagY = live2Node.y - 29;
  const supLabelX = sup1Node.x + 16;
  const supLabelY = sup1Node.y + 4;

  // Initial static mid-flight bead positions for SSR/first paint.
  const initP1 = pointOnQuad(liveEdge1.curve, (0.42 * 0.42 + 0.16) % 1);
  const initP1Trail = pointOnQuad(liveEdge1.curve, Math.max(0, ((0.42 * 0.42 + 0.16) % 1) - 0.085));
  const initP2 = pointOnQuad(liveEdge2.curve, (0.42 * 0.42 + 0.58) % 1);
  const initP2Trail = pointOnQuad(liveEdge2.curve, Math.max(0, ((0.42 * 0.42 + 0.58) % 1) - 0.085));

  return (
    <div
      ref={stageRef}
      onMouseEnter={() => setHoveredStage(true)}
      onMouseLeave={() => {
        setHoveredStage(false);
        setHoveredNodeId(null);
      }}
      onFocusCapture={onFocusCapture}
      onBlurCapture={onBlurCapture}
      className="hero-orbit-stage relative mx-auto w-full max-w-[640px] select-none"
    >
      {/* Containerless floating orbital canvas — zero box, zero border, zero card fill */}
      <div className="relative aspect-[680/540] w-full">
        {/* Layer 0: Dimmed peripheral Obsidian clusters, softly faded via CSS radial mask */}
        <svg
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          aria-hidden="true"
          className="hero-orbit-ambient-mask pointer-events-none absolute inset-0 size-full"
        >
          <g className="hero-orbit-ambient-drift" opacity={0.18}>
            {ambient.edges.map((edge) => (
              <line
                key={edge.id}
                x1={edge.x1.toFixed(1)}
                y1={edge.y1.toFixed(1)}
                x2={edge.x2.toFixed(1)}
                y2={edge.y2.toFixed(1)}
                stroke={
                  edge.superseded
                    ? "rgba(227, 161, 95, 0.42)"
                    : "rgba(236, 235, 229, 0.24)"
                }
                strokeWidth={0.85}
                strokeDasharray={edge.superseded ? "3 3.5" : undefined}
              />
            ))}
            {ambient.nodes.map((node) => (
              <g key={node.id}>
                {node.kind === "hub" ? (
                  <>
                    <circle
                      cx={node.x.toFixed(1)}
                      cy={node.y.toFixed(1)}
                      r={node.r + 3.8}
                      fill="none"
                      stroke="rgba(16, 185, 129, 0.46)"
                      strokeWidth={0.9}
                    />
                    <circle
                      cx={node.x.toFixed(1)}
                      cy={node.y.toFixed(1)}
                      r={node.r}
                      fill="#34d399"
                    />
                  </>
                ) : node.kind === "superseded" ? (
                  <>
                    <circle
                      cx={node.x.toFixed(1)}
                      cy={node.y.toFixed(1)}
                      r={node.r + 3.4}
                      fill="none"
                      stroke="rgba(227, 161, 95, 0.62)"
                      strokeWidth={0.9}
                      strokeDasharray="2 2.4"
                    />
                    <circle
                      cx={node.x.toFixed(1)}
                      cy={node.y.toFixed(1)}
                      r={node.r}
                      fill="#e3a15f"
                    />
                  </>
                ) : (
                  <circle
                    cx={node.x.toFixed(1)}
                    cy={node.y.toFixed(1)}
                    r={node.r}
                    fill={
                      node.kind === "orphan"
                        ? "rgba(180, 186, 198, 0.68)"
                        : "#d6d8df"
                    }
                  />
                )}
              </g>
            ))}
          </g>
        </svg>

        {/* Layer 1: Crisp floating focused orbital rings, Bezier paths, beads, and unboxed micro-labels */}
        <svg
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          role="img"
          aria-label={`Interactive memory orbital graph for ${moment.centerLabel}: live rule ${moment.liveRule} from ${moment.liveSource}, replacing superseded rule ${moment.supersededLabel}`}
          className="relative size-full overflow-visible"
        >
          <defs>
            <filter id="hero-glow-emerald" x="-120%" y="-120%" width="340%" height="340%">
              <feGaussianBlur stdDeviation="4.2" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
            <radialGradient id="hero-hub-halo-emerald" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#10b981" stopOpacity="0.34" />
              <stop offset="46%" stopColor="#10b981" stopOpacity="0.1" />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="hero-hub-halo-amber" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#e3a15f" stopOpacity="0.28" />
              <stop offset="55%" stopColor="#e3a15f" stopOpacity="0.07" />
              <stop offset="100%" stopColor="#e3a15f" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="hero-bead-grad" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#ecfdf5" stopOpacity="1" />
              <stop offset="40%" stopColor="#34d399" stopOpacity="0.92" />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Ultra-thin concentric 1-hop & 2-hop orbital tracks */}
          <g aria-hidden="true">
            <circle
              cx={CX}
              cy={CY}
              r={R1}
              fill="none"
              stroke="rgba(236, 235, 229, 0.135)"
              strokeWidth={1}
            />
            <circle
              cx={CX}
              cy={CY}
              r={R2}
              fill="none"
              stroke="rgba(236, 235, 229, 0.088)"
              strokeWidth={0.9}
              strokeDasharray="3 5"
              className="hero-orbit-ring-spin"
            />
          </g>

          {/* Curved Bezier spokes */}
          <g key={`edges-${moment.id}`}>
            {graph.edges.map((edge) => {
              const isHoverEdge = hoveredEdgeIds.has(edge.id);

              if (edge.role === "live") {
                return (
                  <g key={edge.id}>
                    <motion.path
                      d={edge.d}
                      fill="none"
                      stroke="#10b981"
                      strokeWidth={isHoverEdge ? 5.2 : 4.4}
                      filter="url(#hero-glow-emerald)"
                      initial={shouldAnimateEntrance ? { pathLength: 0, opacity: 0 } : false}
                      animate={{ pathLength: 1, opacity: isHoverEdge ? 0.3 : 0.21 }}
                      transition={{
                        duration: 0.55,
                        delay: edge.hop === 1 ? 0.16 : 0.34,
                        ease: EASE,
                      }}
                    />
                    <motion.path
                      d={edge.d}
                      fill="none"
                      stroke="#34d399"
                      strokeWidth={isHoverEdge ? 2.1 : 1.85}
                      initial={shouldAnimateEntrance ? { pathLength: 0, opacity: 0 } : false}
                      animate={{ pathLength: 1, opacity: 0.95 }}
                      transition={{
                        duration: 0.55,
                        delay: edge.hop === 1 ? 0.16 : 0.34,
                        ease: EASE,
                      }}
                    />
                  </g>
                );
              }

              if (edge.role === "superseded") {
                const baseOp = edge.hop === 1 ? 0.68 : 0.44;
                return (
                  <motion.path
                    key={edge.id}
                    d={edge.d}
                    fill="none"
                    stroke="#e3a15f"
                    strokeWidth={edge.hop === 1 ? 1.35 : 1.05}
                    strokeDasharray="4 4.5"
                    initial={shouldAnimateEntrance ? { opacity: 0 } : false}
                    animate={{ opacity: isHoverEdge ? Math.min(1, baseOp + 0.24) : baseOp }}
                    transition={{
                      duration: 0.45,
                      delay: edge.hop === 1 ? 0.2 : 0.3,
                      ease: EASE,
                    }}
                  />
                );
              }

              const baseOp = edge.hop === 1 ? 0.18 : 0.11;
              return (
                <motion.path
                  key={edge.id}
                  d={edge.d}
                  fill="none"
                  stroke={isHoverEdge ? "#34d399" : "#ecebe5"}
                  strokeWidth={isHoverEdge ? 1.35 : edge.hop === 1 ? 1.05 : 0.85}
                  initial={shouldAnimateEntrance ? { opacity: 0 } : false}
                  animate={{ opacity: isHoverEdge ? 0.68 : baseOp }}
                  transition={{ duration: 0.35, ease: EASE }}
                />
              );
            })}
          </g>

          {/* Gliding luminous emerald light beads along both live Bezier hops */}
          <g aria-hidden="true">
            <line
              ref={(node) => {
                bead1Ref.current.trail = node;
              }}
              x1={initP1Trail.x.toFixed(1)}
              y1={initP1Trail.y.toFixed(1)}
              x2={initP1.x.toFixed(1)}
              y2={initP1.y.toFixed(1)}
              stroke="#6ee7b7"
              strokeWidth={2.5}
              strokeLinecap="round"
              opacity={0.72}
              filter="url(#hero-glow-emerald)"
            />
            <circle
              ref={(node) => {
                bead1Ref.current.halo = node;
              }}
              cx={initP1.x.toFixed(1)}
              cy={initP1.y.toFixed(1)}
              r={9}
              fill="url(#hero-bead-grad)"
            />
            <circle
              ref={(node) => {
                bead1Ref.current.core = node;
              }}
              cx={initP1.x.toFixed(1)}
              cy={initP1.y.toFixed(1)}
              r={2.8}
              fill="#ecfdf5"
            />

            <line
              ref={(node) => {
                bead2Ref.current.trail = node;
              }}
              x1={initP2Trail.x.toFixed(1)}
              y1={initP2Trail.y.toFixed(1)}
              x2={initP2.x.toFixed(1)}
              y2={initP2.y.toFixed(1)}
              stroke="#6ee7b7"
              strokeWidth={2.5}
              strokeLinecap="round"
              opacity={0.72}
              filter="url(#hero-glow-emerald)"
            />
            <circle
              ref={(node) => {
                bead2Ref.current.halo = node;
              }}
              cx={initP2.x.toFixed(1)}
              cy={initP2.y.toFixed(1)}
              r={9}
              fill="url(#hero-bead-grad)"
            />
            <circle
              ref={(node) => {
                bead2Ref.current.core = node;
              }}
              cx={initP2.x.toFixed(1)}
              cy={initP2.y.toFixed(1)}
              r={2.8}
              fill="#ecfdf5"
            />
          </g>

          {/* Focused Orbital Nodes */}
          <g key={`nodes-${moment.id}`}>
            {graph.nodes.map((node, idx) => {
              const isHovered = hoveredNodeId === node.id;
              const bloomDelay =
                node.ring === 0 ? 0 : node.ring === 1 ? 0.05 + idx * 0.022 : 0.14 + (idx % 6) * 0.024;

              return (
                <motion.g
                  key={node.id}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                  className="cursor-pointer"
                  initial={
                    shouldAnimateEntrance
                      ? { opacity: 0, scale: 0.72 }
                      : false
                  }
                  animate={{ opacity: 1, scale: isHovered ? 1.12 : 1 }}
                  transition={{
                    duration: shouldAnimateEntrance ? 0.42 : 0.18,
                    delay: shouldAnimateEntrance ? bloomDelay : 0,
                    ease: EASE,
                  }}
                  style={{ transformOrigin: `${node.x}px ${node.y}px` }}
                >
                  {node.role === "center" ? (
                    <>
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={26}
                        fill="url(#hero-hub-halo-emerald)"
                        className="hero-orbit-hub-breathe"
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={14.5}
                        fill="rgba(6, 7, 10, 0.72)"
                        stroke="rgba(16, 185, 129, 0.48)"
                        strokeWidth={1.1}
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={7.1}
                        fill="#10b981"
                        filter="url(#hero-glow-emerald)"
                      />
                      <circle cx={node.x} cy={node.y} r={3} fill="#ecfdf5" />
                    </>
                  ) : node.role === "superseded" ? (
                    <>
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={(node.ring === 1 ? 5.1 : 3.7) + 11}
                        fill="url(#hero-hub-halo-amber)"
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={(node.ring === 1 ? 5.1 : 3.7) + 5.1}
                        fill="rgba(6, 7, 10, 0.68)"
                        stroke="#e3a15f"
                        strokeWidth={1.25}
                        strokeDasharray="2.4 3.0"
                        opacity={node.ring === 1 ? 0.92 : 0.66}
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.ring === 1 ? 5.1 : 3.7}
                        fill="#e3a15f"
                        opacity={node.ring === 1 ? 0.95 : 0.74}
                      />
                    </>
                  ) : node.role === "live" ? (
                    <>
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={(node.ring === 1 ? 5.5 : 4.8) + 13}
                        fill="url(#hero-hub-halo-emerald)"
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={(node.ring === 1 ? 5.5 : 4.8) + 4.4}
                        fill="rgba(6, 7, 10, 0.66)"
                        stroke="rgba(52, 211, 153, 0.72)"
                        strokeWidth={1.15}
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.ring === 1 ? 5.5 : 4.8}
                        fill="#34d399"
                        filter="url(#hero-glow-emerald)"
                      />
                      <circle cx={node.x} cy={node.y} r={2.1} fill="#ecfdf5" />
                    </>
                  ) : (
                    <>
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={(node.ring === 1 ? 4.3 : 3.1) + 3.2}
                        fill="rgba(6, 7, 10, 0.68)"
                        stroke={
                          isHovered
                            ? "rgba(52, 211, 153, 0.72)"
                            : node.ring === 1
                              ? "rgba(236, 235, 229, 0.28)"
                              : "rgba(236, 235, 229, 0.16)"
                        }
                        strokeWidth={isHovered ? 1.15 : 0.9}
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.ring === 1 ? 4.3 : 3.1}
                        fill={
                          isHovered
                            ? "#ecfdf5"
                            : node.ring === 1
                              ? "#e8e6df"
                              : "rgba(216, 218, 224, 0.84)"
                        }
                      />
                    </>
                  )}
                  {/* Generous invisible hit area for serene pointer hover */}
                  <circle cx={node.x} cy={node.y} r={16} fill="transparent" />
                </motion.g>
              );
            })}
          </g>

          {/* Whisper-quiet Unboxed Floating Micro-Labels (ZERO boxes, ZERO borders!) */}
          <AnimatePresence mode="wait" initial={false}>
            <motion.g
              key={`labels-${moment.id}`}
              initial={reduceMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={reduceMotion ? undefined : { opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.28, ease: EASE }}
            >
              {/* 1. Center hub anchor label beneath focal star */}
              <text
                x={centerNode.x}
                y={centerNode.y + 30}
                textAnchor="middle"
                fill="rgba(232, 230, 223, 0.86)"
                fontSize={12.5}
                fontWeight={480}
                letterSpacing="-0.01em"
                className="hero-orbit-label"
              >
                {moment.centerLabel}
              </text>

              {/* 2. Unboxed floating emerald live-rule label above-right of live2 */}
              <line
                x1={live2Node.x + 1}
                y1={live2Node.y - 14}
                x2={live2Node.x + 1}
                y2={liveTagY + 7}
                stroke="rgba(52, 211, 153, 0.42)"
                strokeWidth={0.9}
              />
              <circle
                cx={liveTagX - 10}
                cy={liveTagY - 4}
                r={2.5}
                fill="#34d399"
                filter="url(#hero-glow-emerald)"
              />
              <text
                x={liveTagX}
                y={liveTagY}
                textAnchor="start"
                fontSize={12.5}
                letterSpacing="-0.01em"
                className="hero-orbit-label"
              >
                <tspan fill="#ecfdf5" fontWeight={500}>
                  {moment.liveRule}
                </tspan>
                <tspan fill="rgba(148, 158, 172, 0.8)" fontWeight={400}>
                  {` · ${moment.liveSource}`}
                </tspan>
              </text>

              {/* 3. Struck-through warm amber micro-label beside superseded star */}
              <StruckAmberLabel
                x={supLabelX}
                y={supLabelY}
                text={moment.supersededLabel}
              />

              {/* Subtle unboxed tag on hover over superseded node */}
              {hoveredNode && hoveredNode.id === "sup1" ? (
                <text
                  x={supLabelX}
                  y={supLabelY + 13}
                  textAnchor="start"
                  fill="rgba(227, 161, 95, 0.68)"
                  fontSize={10}
                  className="hero-orbit-label-mono"
                >
                  replaced
                </text>
              ) : null}

              {/* Interactive unboxed floating label for any hovered non-primary ring node */}
              {hoveredNode &&
              hoveredNode.id !== "center" &&
              hoveredNode.id !== "live2" &&
              hoveredNode.id !== "sup1" ? (() => {
                const pos = getHoverLabelPos(hoveredNode);
                const color =
                  hoveredNode.role === "superseded"
                    ? "rgba(227, 161, 95, 0.9)"
                    : hoveredNode.role === "live"
                      ? "#ecfdf5"
                      : "#ecebe5";
                return (
                  <text
                    x={pos.x}
                    y={pos.y}
                    textAnchor={pos.anchor}
                    fill={color}
                    fontSize={12}
                    fontWeight={480}
                    letterSpacing="-0.01em"
                    className="hero-orbit-label"
                  >
                    {hoveredNode.label}
                  </text>
                );
              })() : null}
            </motion.g>
          </AnimatePresence>
        </svg>
      </div>

      {/* Whisper-quiet unboxed moment switcher — pure hairline text, ZERO boxes or borders */}
      <div
        role="group"
        aria-label="Example memory graphs"
        className="mt-1 flex items-center justify-center gap-6 text-[11.5px] tracking-[-0.01em]"
      >
        {MOMENTS.map((item, idx) => {
          const active = idx === momentIndex;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              onClick={() => selectMoment(idx)}
              className={`inline-flex items-center gap-1.5 border-0 bg-transparent px-0.5 py-1 transition-colors focus-visible:outline-offset-4 ${
                active
                  ? "text-foreground/90"
                  : "text-muted-foreground/55 hover:text-foreground/80"
              }`}
            >
              <span
                aria-hidden="true"
                className={`size-1.5 rounded-full transition-all duration-300 ${
                  active
                    ? "bg-[var(--signal-strong)] shadow-[0_0_8px_rgba(52,211,153,0.75)]"
                    : "bg-foreground/20"
                }`}
              />
              <span>{item.tabLabel}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
