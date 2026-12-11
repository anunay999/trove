import {
  type FocusEvent,
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check } from "lucide-react";
import { playTick } from "@/components/bencho/sounds";
import { EdgeGlowFrame } from "@/components/landing/EdgeGlowFrame";
import { CLAUDE_PATH } from "@/lib/brandIcons";
import "./landing.css";

type AgentId = "claude" | "cursor" | "codex";

type BeatSpec = {
  id: "save" | "connect" | "update" | "recall";
  label: string;
  agentId: AgentId;
  agentName: string;
  caption: string;
  durationMs: number;
};

type RingNode = {
  id: string;
  label: string;
  x: number;
  y: number;
  ring: 0 | 1 | 2;
  appearAt: 0 | 1 | 2;
  popDelay: number;
  labelDx: number;
  labelDy: number;
  labelAnchor: "start" | "middle" | "end";
  isKey?: boolean;
};

type RingEdge = {
  id: string;
  from: string;
  to: string;
  appearAt: 0 | 1 | 2;
  drawDelay: number;
  curveOut?: number;
  kind?: "normal" | "old-rule" | "new-rule" | "supersede";
  recallHop?: 1 | 2 | 3;
};

const EASE = [0.22, 1, 0.36, 1] as const;
const SPRING_POP = { type: "spring" as const, stiffness: 360, damping: 24, mass: 0.75 };

const CX = 322;
const CY = 113;
const R1 = 56;
const R2 = 98;

// OpenAI 2025 symbol (viewBox 0 0 20 20), matching AgentLogos.tsx.
const OPENAI_PATH =
  "M11.248 18.25q-.825 0-1.568-.314a4.3 4.3 0 0 1-1.32-.874 4 4 0 0 1-1.304.214 4 4 0 0 1-2.046-.544 4.27 4.27 0 0 1-1.518-1.485 4 4 0 0 1-.56-2.095q0-.48.131-1.04A4.4 4.4 0 0 1 2.04 10.71a4.07 4.07 0 0 1 .017-3.4 4.2 4.2 0 0 1 1.056-1.418 3.8 3.8 0 0 1 1.6-.842 3.9 3.9 0 0 1 .76-1.683q.593-.759 1.451-1.188a4.04 4.04 0 0 1 1.832-.429q.825 0 1.567.313.742.314 1.32.875a4 4 0 0 1 1.304-.215q1.106 0 2.046.545a4.14 4.14 0 0 1 1.501 1.485q.578.941.578 2.095 0 .48-.132 1.04.66.61 1.023 1.419.363.792.363 1.666 0 .892-.38 1.717a4.3 4.3 0 0 1-1.072 1.435 3.8 3.8 0 0 1-1.584.825 3.8 3.8 0 0 1-.775 1.683 4.06 4.06 0 0 1-1.436 1.188 4.04 4.04 0 0 1-1.832.429m-4.076-2.062q.825 0 1.435-.347l3.103-1.782a.36.36 0 0 0 .164-.313v-1.42L7.881 14.62a.67.67 0 0 1-.726 0l-3.118-1.798a.5.5 0 0 1-.017.115v.198q0 .841.396 1.551.413.693 1.139 1.089a3.2 3.2 0 0 0 1.617.412m.165-2.69a.4.4 0 0 0 .181.05q.083 0 .165-.05l1.238-.71-3.977-2.31a.7.7 0 0 1-.363-.643v-3.58q-.825.362-1.32 1.122a2.9 2.9 0 0 0-.495 1.65q0 .809.413 1.55.412.743 1.072 1.123zm3.91 3.663q.875 0 1.585-.396a2.96 2.96 0 0 0 1.534-2.64v-3.564a.32.32 0 0 0-.165-.297l-1.254-.726v4.604a.7.7 0 0 1-.363.643l-3.119 1.799a3 3 0 0 0 1.783.577m.627-6.039V8.878L10.01 7.822 8.129 8.878v2.244l1.881 1.056zM7.057 5.859a.7.7 0 0 1 .363-.644l3.119-1.798a3 3 0 0 0-1.782-.578q-.874 0-1.584.396A2.96 2.96 0 0 0 6.05 4.324a3.07 3.07 0 0 0-.396 1.551v3.547q0 .199.165.314l1.237.726zm8.383 7.887q.825-.364 1.303-1.123.495-.758.495-1.65a3.15 3.15 0 0 0-.412-1.55q-.413-.743-1.073-1.123l-3.086-1.782q-.099-.065-.181-.049a.3.3 0 0 0-.165.05l-1.238.692 3.993 2.327a.6.6 0 0 1 .264.264.64.64 0 0 1 .1.363zm-3.317-8.382a.63.63 0 0 1 .726 0l3.135 1.831v-.297q0-.792-.396-1.501a2.86 2.86 0 0 0-1.105-1.155q-.71-.43-1.65-.43-.825 0-1.436.347L8.294 5.941a.36.36 0 0 0-.165.314v1.418z";

const BEATS: readonly BeatSpec[] = [
  {
    id: "save",
    label: "Save",
    agentId: "claude",
    agentName: "Claude",
    caption: "saves a new decision",
    durationMs: 3300,
  },
  {
    id: "connect",
    label: "Connect",
    agentId: "codex",
    agentName: "Codex",
    caption: "links related context",
    durationMs: 3300,
  },
  {
    id: "update",
    label: "Update",
    agentId: "claude",
    agentName: "Claude",
    caption: "replaces an outdated rule",
    durationMs: 3500,
  },
  {
    id: "recall",
    label: "Recall",
    agentId: "cursor",
    agentName: "Cursor",
    caption: "hops the graph for the answer",
    durationMs: 3800,
  },
];

function polar(radius: number, deg: number): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  return {
    x: Math.round((CX + radius * Math.cos(rad)) * 10) / 10,
    y: Math.round((CY + radius * Math.sin(rad)) * 10) / 10,
  };
}

const NODES: readonly RingNode[] = [
  // Center Trove core hub
  {
    id: "hub",
    label: "Trove",
    x: CX,
    y: CY,
    ring: 0,
    appearAt: 0,
    popDelay: 0,
    labelDx: 0,
    labelDy: -16,
    labelAnchor: "middle",
    isKey: true,
  },

  // Inner ring (6 domain nodes)
  {
    id: "deploys",
    label: "Deploys",
    ...polar(R1, -24),
    ring: 1,
    appearAt: 0,
    popDelay: 0.14,
    labelDx: 0,
    labelDy: 17,
    labelAnchor: "middle",
    isKey: true,
  },
  {
    id: "policies",
    label: "Policies",
    ...polar(R1, 36),
    ring: 1,
    appearAt: 0,
    popDelay: 0.24,
    labelDx: 10,
    labelDy: 12,
    labelAnchor: "start",
  },
  {
    id: "latency",
    label: "Latency",
    ...polar(R1, 98),
    ring: 1,
    appearAt: 1,
    popDelay: 0.08,
    labelDx: 0,
    labelDy: 15,
    labelAnchor: "middle",
  },
  {
    id: "runbooks",
    label: "Runbooks",
    ...polar(R1, 156),
    ring: 1,
    appearAt: 1,
    popDelay: 0.14,
    labelDx: -10,
    labelDy: 4,
    labelAnchor: "end",
  },
  {
    id: "auth",
    label: "Auth",
    ...polar(R1, 214),
    ring: 1,
    appearAt: 0,
    popDelay: 0.2,
    labelDx: -10,
    labelDy: -4,
    labelAnchor: "end",
  },
  {
    id: "payments",
    label: "Payments",
    ...polar(R1, 274),
    ring: 1,
    appearAt: 0,
    popDelay: 0.16,
    labelDx: 0,
    labelDy: -11,
    labelAnchor: "middle",
  },

  // Outer ring (9 linked context & rule nodes)
  {
    id: "fri-5pm",
    label: "Fri 5pm",
    ...polar(R2, -56),
    ring: 2,
    appearAt: 0,
    popDelay: 0.34,
    labelDx: 12,
    labelDy: 4,
    labelAnchor: "start",
    isKey: true,
  },
  {
    id: "thu-6pm",
    label: "Thu 6pm",
    ...polar(R2, -14),
    ring: 2,
    appearAt: 2,
    popDelay: 0.18,
    labelDx: 12,
    labelDy: 4,
    labelAnchor: "start",
    isKey: true,
  },
  {
    id: "eng-sync",
    label: "eng sync",
    ...polar(R2, 28),
    ring: 2,
    appearAt: 1,
    popDelay: 0.22,
    labelDx: 12,
    labelDy: 4,
    labelAnchor: "start",
    isKey: true,
  },
  {
    id: "sla-cap",
    label: "SLA cap",
    ...polar(R2, 64),
    ring: 2,
    appearAt: 1,
    popDelay: 0.28,
    labelDx: 10,
    labelDy: 4,
    labelAnchor: "start",
  },
  {
    id: "p99-fix",
    label: "p99 fix",
    ...polar(R2, 120),
    ring: 2,
    appearAt: 1,
    popDelay: 0.34,
    labelDx: -10,
    labelDy: 4,
    labelAnchor: "end",
  },
  {
    id: "rollback",
    label: "Rollback",
    ...polar(R2, 156),
    ring: 2,
    appearAt: 1,
    popDelay: 0.18,
    labelDx: -10,
    labelDy: 4,
    labelAnchor: "end",
  },
  {
    id: "jwt-ttl",
    label: "JWT TTL",
    ...polar(R2, 192),
    ring: 2,
    appearAt: 1,
    popDelay: 0.26,
    labelDx: -10,
    labelDy: 4,
    labelAnchor: "end",
  },
  {
    id: "stripe-wh",
    label: "Stripe WH",
    ...polar(R2, 226),
    ring: 2,
    appearAt: 1,
    popDelay: 0.32,
    labelDx: -10,
    labelDy: 2,
    labelAnchor: "end",
  },
  {
    id: "oncall",
    label: "On-call",
    ...polar(R2, 248),
    ring: 2,
    appearAt: 1,
    popDelay: 0.38,
    labelDx: -10,
    labelDy: 3,
    labelAnchor: "end",
  },
];

const NODE_BY_ID: Readonly<Record<string, RingNode>> = Object.fromEntries(
  NODES.map((n) => [n.id, n]),
);

const EDGES: readonly RingEdge[] = [
  // Hub -> Inner Ring spokes
  { id: "hub-deploys", from: "hub", to: "deploys", appearAt: 0, drawDelay: 0.08, recallHop: 1 },
  { id: "hub-policies", from: "hub", to: "policies", appearAt: 0, drawDelay: 0.18 },
  { id: "hub-auth", from: "hub", to: "auth", appearAt: 0, drawDelay: 0.14 },
  { id: "hub-payments", from: "hub", to: "payments", appearAt: 0, drawDelay: 0.12 },
  { id: "hub-latency", from: "hub", to: "latency", appearAt: 1, drawDelay: 0.04 },
  { id: "hub-runbooks", from: "hub", to: "runbooks", appearAt: 1, drawDelay: 0.08 },

  // Inner -> Outer spokes
  {
    id: "deploys-fri",
    from: "deploys",
    to: "fri-5pm",
    appearAt: 0,
    drawDelay: 0.26,
    kind: "old-rule",
  },
  {
    id: "deploys-thu",
    from: "deploys",
    to: "thu-6pm",
    appearAt: 2,
    drawDelay: 0.12,
    kind: "new-rule",
    recallHop: 2,
  },
  { id: "policies-eng", from: "policies", to: "eng-sync", appearAt: 1, drawDelay: 0.18 },
  { id: "policies-sla", from: "policies", to: "sla-cap", appearAt: 1, drawDelay: 0.24 },
  { id: "latency-p99", from: "latency", to: "p99-fix", appearAt: 1, drawDelay: 0.28 },
  { id: "runbooks-rollback", from: "runbooks", to: "rollback", appearAt: 1, drawDelay: 0.14 },
  { id: "auth-jwt", from: "auth", to: "jwt-ttl", appearAt: 1, drawDelay: 0.22 },
  { id: "payments-stripe", from: "payments", to: "stripe-wh", appearAt: 1, drawDelay: 0.28 },
  { id: "payments-oncall", from: "payments", to: "oncall", appearAt: 1, drawDelay: 0.32 },

  // Cross-links & ring arcs
  {
    id: "thu-eng",
    from: "thu-6pm",
    to: "eng-sync",
    appearAt: 2,
    drawDelay: 0.28,
    curveOut: 15,
    kind: "new-rule",
    recallHop: 3,
  },
  {
    id: "fri-thu",
    from: "fri-5pm",
    to: "thu-6pm",
    appearAt: 2,
    drawDelay: 0.1,
    curveOut: 14,
    kind: "supersede",
  },
  { id: "deploys-policies", from: "deploys", to: "policies", appearAt: 1, drawDelay: 0.14, curveOut: 8 },
  { id: "auth-payments", from: "auth", to: "payments", appearAt: 1, drawDelay: 0.2, curveOut: 8 },
  { id: "latency-runbooks", from: "latency", to: "runbooks", appearAt: 1, drawDelay: 0.22, curveOut: 8 },
  { id: "eng-sla", from: "eng-sync", to: "sla-cap", appearAt: 1, drawDelay: 0.3, curveOut: 10 },
  { id: "rollback-jwt", from: "rollback", to: "jwt-ttl", appearAt: 1, drawDelay: 0.26, curveOut: 11 },
  { id: "stripe-oncall", from: "stripe-wh", to: "oncall", appearAt: 1, drawDelay: 0.34, curveOut: 8 },
];

const RECALL_NODE_HOP: Readonly<Record<string, number>> = {
  hub: 0,
  deploys: 1,
  "thu-6pm": 2,
  "eng-sync": 3,
};

function computeEdgeGeometry(edge: RingEdge): {
  d: string;
  xs: number[];
  ys: number[];
} {
  const a = NODE_BY_ID[edge.from];
  const b = NODE_BY_ID[edge.to];
  if (!edge.curveOut) {
    return {
      d: `M ${a.x} ${a.y} L ${b.x} ${b.y}`,
      xs: [a.x, b.x],
      ys: [a.y, b.y],
    };
  }
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const vx = mx - CX;
  const vy = my - CY;
  const len = Math.hypot(vx, vy) || 1;
  const cx = Math.round((mx + (vx / len) * edge.curveOut) * 10) / 10;
  const cy = Math.round((my + (vy / len) * edge.curveOut) * 10) / 10;

  const steps = 8;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    xs.push(Math.round((mt * mt * a.x + 2 * mt * t * cx + t * t * b.x) * 10) / 10);
    ys.push(Math.round((mt * mt * a.y + 2 * mt * t * cy + t * t * b.y) * 10) / 10);
  }
  return {
    d: `M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}`,
    xs,
    ys,
  };
}

const EDGE_GEOM: Readonly<Record<string, { d: string; xs: number[]; ys: number[] }>> =
  Object.fromEntries(EDGES.map((e) => [e.id, computeEdgeGeometry(e)]));

const RECALL_HOP_EDGES: readonly RingEdge[] = EDGES.filter(
  (e): e is RingEdge & { recallHop: 1 | 2 | 3 } => e.recallHop !== undefined,
).sort((a, b) => a.recallHop - b.recallHop);

function AgentIcon({ id }: { id: AgentId }) {
  if (id === "claude") {
    return (
      <svg viewBox="0 0 24 24" className="size-3.5 shrink-0 fill-current" aria-hidden="true">
        <path d={CLAUDE_PATH} />
      </svg>
    );
  }
  if (id === "codex") {
    return (
      <svg viewBox="0 0 20 20" className="size-3.5 shrink-0 fill-current" aria-hidden="true">
        <path d={OPENAI_PATH} />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-hidden="true">
      <path
        d="M12 2L20.66 7V17L12 22L3.34 17V7L12 2Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M12 2L20.66 7L12 12L3.34 7L12 2Z" fill="currentColor" fillOpacity="0.4" />
      <path d="M12 12L20.66 7V17L12 22V12Z" fill="currentColor" fillOpacity="0.88" />
    </svg>
  );
}

function shouldShowBeatLabel(nodeId: string, beatIndex: number): boolean {
  if (beatIndex === 0) return nodeId === "deploys" || nodeId === "fri-5pm";
  if (beatIndex === 1) return nodeId === "deploys" || nodeId === "fri-5pm" || nodeId === "eng-sync";
  return (
    nodeId === "deploys" ||
    nodeId === "fri-5pm" ||
    nodeId === "thu-6pm" ||
    nodeId === "eng-sync"
  );
}

export function HeroStage() {
  const reduceMotion = Boolean(useReducedMotion());
  const [selectedBeat, setSelectedBeat] = useState<number | null>(null);
  const [cycleKey, setCycleKey] = useState(0);
  const [replayNonce, setReplayNonce] = useState(0);
  const [recallProgress, setRecallProgress] = useState<{ runKey: string; hop: number }>({
    runKey: "",
    hop: 0,
  });
  const [hoveredStage, setHoveredStage] = useState(false);
  const [focusedStage, setFocusedStage] = useState(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const beatIndex = selectedBeat ?? (reduceMotion ? 3 : 0);
  const beat = BEATS[beatIndex];
  const isPaused = hoveredStage || focusedStage;
  const recallRunKey = `${cycleKey}-${replayNonce}`;

  // Step through the 4 Recall hops sequentially (~380ms per hop) whenever Beat 4 is active.
  useEffect(() => {
    if (beatIndex !== 3 || reduceMotion) return;
    const timers: number[] = [
      window.setTimeout(() => setRecallProgress({ runKey: recallRunKey, hop: 1 }), 360),
      window.setTimeout(() => setRecallProgress({ runKey: recallRunKey, hop: 2 }), 740),
      window.setTimeout(() => setRecallProgress({ runKey: recallRunKey, hop: 3 }), 1120),
    ];
    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [beatIndex, recallRunKey, reduceMotion]);

  const effectiveHop =
    beatIndex !== 3
      ? -1
      : reduceMotion
        ? 3
        : recallProgress.runKey === recallRunKey
          ? recallProgress.hop
          : 0;

  // Edges connected to currently hovered node for subtle hover inspection highlight.
  const hoveredEdgeIds = useMemo(() => {
    if (!hoveredNodeId) return new Set<string>();
    const set = new Set<string>();
    for (const edge of EDGES) {
      if (edge.from === hoveredNodeId || edge.to === hoveredNodeId) {
        set.add(edge.id);
      }
    }
    return set;
  }, [hoveredNodeId]);

  const selectBeat = (index: number, focusTab = false) => {
    playTick(0.4);
    if (index === 0) {
      setCycleKey((k) => k + 1);
    }
    if (index === 3 || index === beatIndex) {
      setReplayNonce((n) => n + 1);
    }
    setSelectedBeat(index);
    if (focusTab) {
      tabRefs.current[index]?.focus();
    }
  };

  const advanceBeat = () => {
    if (reduceMotion) return;
    const next = (beatIndex + 1) % BEATS.length;
    if (next === 0) {
      setCycleKey((k) => k + 1);
    } else if (next === 3) {
      setReplayNonce((n) => n + 1);
    }
    setSelectedBeat(next);
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      selectBeat((index + 1) % BEATS.length, true);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      selectBeat((index - 1 + BEATS.length) % BEATS.length, true);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectBeat(0, true);
    } else if (event.key === "End") {
      event.preventDefault();
      selectBeat(BEATS.length - 1, true);
    }
  };

  const onFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof HTMLElement && target.matches(":focus-visible")) {
      setFocusedStage(true);
    }
  };

  const onBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocusedStage(false);
    }
  };

  const isUpdateOrLater = beatIndex >= 2;
  const isRecall = beatIndex === 3;
  const showAnswerCallout = isRecall && effectiveHop >= 3;

  return (
    <div className="mx-auto w-full max-w-[780px]">
      <EdgeGlowFrame radius={14} edge={32} glow={60}>
        <div
          onMouseEnter={() => setHoveredStage(true)}
          onMouseLeave={() => {
            setHoveredStage(false);
            setHoveredNodeId(null);
          }}
          onFocusCapture={onFocusCapture}
          onBlurCapture={onBlurCapture}
          className="specular-edge overflow-hidden rounded-[14px] border border-[var(--border)] bg-[#0b0e14]/92 backdrop-blur-md shadow-[0_32px_90px_-42px_rgba(0,0,0,0.95)]"
        >
          {/* Whisper-quiet Top Story Bar (h-10) */}
          <div className="flex h-10 items-center justify-between gap-3 border-b border-[var(--border)]/70 px-4 sm:px-5">
            <div className="min-w-0 flex-1 overflow-hidden">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={beat.id}
                  initial={reduceMotion ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduceMotion ? undefined : { opacity: 0, y: -4 }}
                  transition={{ duration: reduceMotion ? 0 : 0.2, ease: EASE }}
                  className="flex min-w-0 items-center gap-2 text-[12px] sm:text-[12.5px]"
                >
                  <span className="text-foreground/90">
                    <AgentIcon id={beat.agentId} />
                  </span>
                  <span className="truncate">
                    <span className="font-medium text-foreground">{beat.agentName}</span>
                    <span aria-hidden="true" className="mx-1.5 text-muted-foreground/50">
                      ·
                    </span>
                    <span className="text-muted-foreground">{beat.caption}</span>
                  </span>
                </motion.div>
              </AnimatePresence>
            </div>

            <div
              role="tablist"
              aria-label="Memory lifecycle beats"
              className="flex shrink-0 items-center gap-3.5 sm:gap-5"
            >
              {BEATS.map((item, index) => {
                const selected = index === beatIndex;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      tabRefs.current[index] = el;
                    }}
                    id={`hero-ring-tab-${item.id}`}
                    role="tab"
                    type="button"
                    aria-selected={selected}
                    aria-controls="hero-ring-stage-panel"
                    tabIndex={selected ? 0 : -1}
                    onClick={() => selectBeat(index)}
                    onKeyDown={(e) => onTabKeyDown(e, index)}
                    className={`relative py-1 text-[12px] font-medium transition-colors focus-visible:outline-offset-4 ${
                      selected
                        ? "text-foreground"
                        : "text-muted-foreground/70 hover:text-foreground/90"
                    }`}
                  >
                    {item.label}
                    {selected ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] overflow-hidden rounded-full bg-[var(--signal)]/30"
                      >
                        {reduceMotion ? (
                          <span className="block h-full w-full bg-[var(--signal)]" />
                        ) : (
                          <span
                            key={`progress-${item.id}-${cycleKey}-${replayNonce}`}
                            onAnimationEnd={advanceBeat}
                            style={{
                              animationDuration: `${item.durationMs}ms`,
                              animationPlayState: isPaused ? "paused" : "running",
                            }}
                            className="hero-ring-progress block h-full w-full bg-[var(--signal)]"
                          />
                        )}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Living Mini-Rings Visual Canvas (~225px tall) */}
          <div
            id="hero-ring-stage-panel"
            role="tabpanel"
            aria-labelledby={`hero-ring-tab-${beat.id}`}
            className="relative h-[225px] w-full overflow-hidden bg-[#070a0f]/55 select-none"
          >
            {/* Whisper-quiet Cursor query pill on left edge during Recall */}
            <AnimatePresence>
              {isRecall ? (
                <motion.div
                  key="recall-query"
                  initial={reduceMotion ? false : { opacity: 0, x: -6 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={reduceMotion ? undefined : { opacity: 0, x: -4 }}
                  transition={{ duration: reduceMotion ? 0 : 0.24, ease: EASE }}
                  className="pointer-events-none absolute left-4 top-1/2 z-10 hidden -translate-y-1/2 items-center gap-2 rounded-full border border-[var(--border)]/85 bg-[#080b11]/90 px-3 py-1.5 backdrop-blur-sm md:flex"
                >
                  <span className="text-[var(--signal-strong)]">
                    <AgentIcon id="cursor" />
                  </span>
                  <span className="whitespace-nowrap text-[11.5px] font-medium text-foreground/90">
                    &ldquo;Can we deploy Friday?&rdquo;
                  </span>
                </motion.div>
              ) : null}
            </AnimatePresence>

            {/* Floating Answer Callout in dedicated right-side breathing room */}
            <AnimatePresence>
              {showAnswerCallout ? (
                <motion.div
                  key="recall-answer"
                  initial={reduceMotion ? false : { opacity: 0, x: 8, scale: 0.98 }}
                  animate={{ opacity: 1, x: 0, scale: 1 }}
                  exit={reduceMotion ? undefined : { opacity: 0, x: 4 }}
                  transition={{
                    duration: reduceMotion ? 0 : 0.28,
                    delay: reduceMotion ? 0 : 0.26,
                    ease: EASE,
                  }}
                  className="pointer-events-none absolute right-5 top-1/2 z-10 hidden w-[232px] -translate-y-1/2 md:block"
                >
                  <div className="rounded-[10px] border border-[var(--signal)]/30 bg-[#08120f]/92 px-3.5 py-2.5 text-left backdrop-blur-md shadow-[0_14px_34px_-16px_rgba(16,185,129,0.28)]">
                    <div className="flex items-center gap-1.5">
                      <Check
                        className="size-3.5 shrink-0 text-[var(--signal-strong)]"
                        strokeWidth={2.4}
                        aria-hidden="true"
                      />
                      <span className="text-[13px] font-medium tracking-[-0.01em] text-foreground">
                        Freeze Thu 6pm
                      </span>
                    </div>
                    <p className="mt-1 pl-5 text-[11px] leading-snug text-muted-foreground">
                      From eng sync · skipped old Fri 5pm rule
                    </p>
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>

            {/* Compact mobile/small-tablet recall readout so narrow screens stay overlap-free */}
            <AnimatePresence>
              {showAnswerCallout ? (
                <motion.div
                  key="recall-answer-mobile"
                  initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduceMotion ? undefined : { opacity: 0, y: 4 }}
                  transition={{ duration: reduceMotion ? 0 : 0.24, delay: reduceMotion ? 0 : 0.26, ease: EASE }}
                  className="pointer-events-none absolute inset-x-3 bottom-2.5 z-10 flex items-center justify-center md:hidden"
                >
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--signal)]/35 bg-[#08120f]/92 px-3 py-1 text-[11.5px] backdrop-blur-sm">
                    <Check
                      className="size-3 shrink-0 text-[var(--signal-strong)]"
                      strokeWidth={2.4}
                      aria-hidden="true"
                    />
                    <span className="font-medium text-foreground">Freeze Thu 6pm</span>
                    <span className="text-muted-foreground">· skipped Fri 5pm</span>
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>

            {/* Concentric Rings SVG */}
            <svg
              key={`rings-svg-${cycleKey}`}
              viewBox="0 0 760 225"
              preserveAspectRatio="xMidYMid meet"
              role="img"
              aria-label="Interactive concentric memory ring showing agents saving, connecting, superseding, and hopping across linked decisions"
              className="block h-full w-full"
            >
              <defs>
                <radialGradient id="hero-ring-ambient" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#10b981" stopOpacity="0.14" />
                  <stop offset="52%" stopColor="#10b981" stopOpacity="0.035" />
                  <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
                </radialGradient>
                <radialGradient id="hero-ring-hub-core" cx="45%" cy="40%" r="60%">
                  <stop offset="0%" stopColor="#34d399" stopOpacity="0.34" />
                  <stop offset="100%" stopColor="#091310" stopOpacity="0.96" />
                </radialGradient>
                <linearGradient
                  id="hero-ring-supersede-grad"
                  x1="377"
                  y1="32"
                  x2="417"
                  y2="89"
                  gradientUnits="userSpaceOnUse"
                >
                  <stop offset="0%" stopColor="#e3a15f" stopOpacity="0.72" />
                  <stop offset="100%" stopColor="#34d399" stopOpacity="0.88" />
                </linearGradient>
                <filter id="hero-ring-glow" x="-60%" y="-60%" width="220%" height="220%">
                  <feGaussianBlur stdDeviation="2.4" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              {/* Soft ambient emerald nebula centered on the rings */}
              <circle cx={CX} cy={CY} r={146} fill="url(#hero-ring-ambient)" />

              {/* Subtle dashed concentric guide rings */}
              <g className="hero-ring-orbit-slow" aria-hidden="true">
                <circle
                  cx={CX}
                  cy={CY}
                  r={R1}
                  fill="none"
                  stroke="rgba(242,241,236,0.085)"
                  strokeWidth={1}
                  strokeDasharray="2.5 5.5"
                />
                <circle
                  cx={CX}
                  cy={CY}
                  r={R2}
                  fill="none"
                  stroke="rgba(242,241,236,0.065)"
                  strokeWidth={1}
                  strokeDasharray="3 6.5"
                />
              </g>

              {/* Faint left entry tether from Cursor query pill into Hub during Recall */}
              {isRecall ? (
                <motion.line
                  x1={198}
                  y1={CY}
                  x2={CX - 12}
                  y2={CY}
                  stroke="#34d399"
                  strokeWidth={1.15}
                  strokeDasharray="3 4.5"
                  className="hidden md:block"
                  initial={reduceMotion ? false : { opacity: 0, pathLength: 0 }}
                  animate={{ opacity: 0.42, pathLength: 1 }}
                  transition={{ duration: reduceMotion ? 0 : 0.3, ease: EASE }}
                />
              ) : null}

              {/* Base Constellation Edges */}
              <g>
                {EDGES.map((edge) => {
                  if (edge.appearAt > beatIndex) return null;
                  const geom = EDGE_GEOM[edge.id];
                  const isOldRuleEdge = edge.kind === "old-rule";
                  const isNewRuleEdge = edge.kind === "new-rule";
                  const isSupersedeArc = edge.kind === "supersede";
                  const isHoverLinked = hoveredEdgeIds.has(edge.id);

                  let stroke = "rgba(242,241,236,0.16)";
                  let strokeWidth = 1.1;
                  let opacity = 0.72;
                  let dashArray: string | undefined;

                  if (beatIndex === 0 && (edge.id === "hub-deploys" || isOldRuleEdge)) {
                    stroke = "#34d399";
                    strokeWidth = 1.45;
                    opacity = 0.72;
                  } else if (beatIndex === 1 && edge.id === "policies-eng") {
                    stroke = "#34d399";
                    strokeWidth = 1.35;
                    opacity = 0.6;
                  } else if (isOldRuleEdge && isUpdateOrLater) {
                    stroke = "#e3a15f";
                    strokeWidth = 1.25;
                    dashArray = "3 3.5";
                    opacity = isRecall ? 0.38 : 0.62;
                  } else if (isSupersedeArc) {
                    stroke = "url(#hero-ring-supersede-grad)";
                    strokeWidth = 1.25;
                    dashArray = "2.5 3.5";
                    opacity = isRecall ? 0.25 : 0.85;
                  } else if (isNewRuleEdge && beatIndex === 2) {
                    stroke = "#34d399";
                    strokeWidth = 1.55;
                    opacity = 0.85;
                  }

                  if (isRecall && !isOldRuleEdge && !isSupersedeArc) {
                    opacity = edge.recallHop !== undefined ? 0.26 : 0.16;
                  }

                  if (isHoverLinked) {
                    stroke = isOldRuleEdge && isUpdateOrLater ? "#e3a15f" : "#34d399";
                    strokeWidth = 1.5;
                    opacity = 0.88;
                  }

                  return (
                    <motion.path
                      key={edge.id}
                      d={geom.d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      strokeLinecap="round"
                      strokeDasharray={dashArray}
                      initial={
                        reduceMotion
                          ? false
                          : { pathLength: 0, opacity: 0 }
                      }
                      animate={{ pathLength: 1, opacity }}
                      transition={{
                        pathLength: {
                          duration: reduceMotion ? 0 : 0.44,
                          delay: reduceMotion ? 0 : edge.drawDelay,
                          ease: EASE,
                        },
                        opacity: {
                          duration: reduceMotion ? 0 : 0.28,
                          delay: reduceMotion ? 0 : edge.drawDelay * 0.5,
                        },
                        stroke: { duration: reduceMotion ? 0 : 0.28 },
                      }}
                    />
                  );
                })}
              </g>

              {/* Luminous Recall Hop Beams + Travelling Pulse Beads */}
              {isRecall ? (
                <g aria-hidden="true">
                  {RECALL_HOP_EDGES.map((edge) => {
                    const hopNum = edge.recallHop!;
                    if (effectiveHop < hopNum) return null;
                    const geom = EDGE_GEOM[edge.id];
                    const isCurrentHop = !reduceMotion && effectiveHop === hopNum;

                    return (
                      <g key={`recall-hop-${edge.id}-${replayNonce}`}>
                        <motion.path
                          d={geom.d}
                          fill="none"
                          stroke="#34d399"
                          strokeWidth={2.2}
                          strokeLinecap="round"
                          filter="url(#hero-ring-glow)"
                          initial={reduceMotion ? false : { pathLength: 0, opacity: 0.4 }}
                          animate={{ pathLength: 1, opacity: 0.95 }}
                          transition={{
                            duration: reduceMotion ? 0 : 0.34,
                            ease: EASE,
                          }}
                        />

                        {isCurrentHop ? (
                          <motion.g
                            initial={{ opacity: 0 }}
                            animate={{ opacity: [0, 1, 1, 0] }}
                            transition={{ duration: 0.36, times: [0, 0.12, 0.85, 1] }}
                          >
                            <motion.circle
                              r={6.5}
                              fill="#10b981"
                              fillOpacity={0.34}
                              initial={{ cx: geom.xs[0], cy: geom.ys[0] }}
                              animate={{ cx: geom.xs, cy: geom.ys }}
                              transition={{ duration: 0.34, ease: EASE }}
                            />
                            <motion.circle
                              r={3}
                              fill="#a7f3d0"
                              filter="url(#hero-ring-glow)"
                              initial={{ cx: geom.xs[0], cy: geom.ys[0] }}
                              animate={{ cx: geom.xs, cy: geom.ys }}
                              transition={{ duration: 0.34, ease: EASE }}
                            />
                          </motion.g>
                        ) : null}
                      </g>
                    );
                  })}
                </g>
              ) : null}

              {/* Constellation Nodes */}
              <g>
                {NODES.map((node) => {
                  if (node.appearAt > beatIndex) return null;
                  const isHub = node.id === "hub";
                  const isFri = node.id === "fri-5pm";
                  const isThu = node.id === "thu-6pm";
                  const isDeploys = node.id === "deploys";
                  const isEngSync = node.id === "eng-sync";
                  const isHovered = hoveredNodeId === node.id;

                  const hopStep = RECALL_NODE_HOP[node.id];
                  const isOnRecallPath = hopStep !== undefined;
                  const isHopLit = isRecall && isOnRecallPath && effectiveHop >= hopStep;
                  const isSupersededFri = isFri && isUpdateOrLater;

                  // Node opacity dimming during Recall so traversal path pops unmistakably
                  let nodeOpacity = 1;
                  if (isRecall) {
                    if (isHopLit) {
                      nodeOpacity = 1;
                    } else if (isSupersededFri) {
                      nodeOpacity = 0.5;
                    } else if (isOnRecallPath) {
                      nodeOpacity = 0.42;
                    } else {
                      nodeOpacity = 0.22;
                    }
                  }
                  if (isHovered) nodeOpacity = 1;

                  // Radius & colors
                  const baseRadius = isHub
                    ? 8.5
                    : node.isKey
                      ? 5.2
                      : node.ring === 1
                        ? 3.8
                        : 3.1;
                  const r = isHovered ? baseRadius + 1.1 : baseRadius;

                  let fill = node.ring === 1 ? "#111b22" : "#0e141c";
                  let stroke =
                    node.ring === 1 ? "rgba(242,241,236,0.34)" : "rgba(242,241,236,0.22)";
                  let coreDotFill: string | null = null;
                  let showEmeraldAccent = false;

                  if (isHub) {
                    fill = "url(#hero-ring-hub-core)";
                    stroke = isHopLit ? "#6ee7b7" : "#34d399";
                    coreDotFill = "#34d399";
                  } else if (isSupersededFri) {
                    fill = "#19130d";
                    stroke = "#e3a15f";
                    coreDotFill = "#e3a15f";
                  } else if (
                    isHopLit ||
                    (beatIndex === 0 && (isDeploys || isFri)) ||
                    (beatIndex === 1 && isEngSync) ||
                    (beatIndex === 2 && isThu)
                  ) {
                    fill = "#0a1f18";
                    stroke = "#34d399";
                    coreDotFill = "#6ee7b7";
                    showEmeraldAccent = true;
                  } else if (node.isKey) {
                    fill = "#0c1714";
                    stroke = "rgba(52,211,153,0.58)";
                    coreDotFill = "#34d399";
                  }

                  if (isHovered && !isSupersededFri) {
                    stroke = "#6ee7b7";
                    if (!isHub) fill = "#0c221b";
                  }

                  // Arrival ripple ring triggers
                  const showArrivalRipple =
                    !reduceMotion &&
                    ((beatIndex === 0 && (isHub || isDeploys || isFri)) ||
                      (beatIndex === 1 && isEngSync) ||
                      (beatIndex === 2 && isThu) ||
                      (isRecall && isHopLit));

                  const rippleDelay = isRecall
                    ? hopStep === 0
                      ? "0ms"
                      : "220ms"
                    : `${Math.round(node.popDelay * 1000)}ms`;

                  const rippleKey = isRecall
                    ? `ripple-${node.id}-recall-${hopStep}-${replayNonce}`
                    : `ripple-${node.id}-beat-${beatIndex}-${cycleKey}`;

                  return (
                    <g
                      key={node.id}
                      transform={`translate(${node.x}, ${node.y})`}
                      onMouseEnter={() => setHoveredNodeId(node.id)}
                      onMouseLeave={() =>
                        setHoveredNodeId((curr) => (curr === node.id ? null : curr))
                      }
                      className="cursor-pointer"
                    >
                      {/* Generous invisible hit area for effortless hover inspection */}
                      <circle r={14} fill="transparent" />

                      <motion.g
                        style={{ originX: "0px", originY: "0px" }}
                        initial={reduceMotion ? false : { scale: 0, opacity: 0 }}
                        animate={{ scale: 1, opacity: nodeOpacity }}
                        transition={{
                          scale: reduceMotion
                            ? { duration: 0 }
                            : { ...SPRING_POP, delay: node.popDelay },
                          opacity: { duration: reduceMotion ? 0 : 0.25 },
                        }}
                      >
                        {/* Hub ambient breathing aura */}
                        {isHub ? (
                          <circle
                            cx={0}
                            cy={0}
                            r={16.5}
                            fill="none"
                            stroke="rgba(16,185,129,0.28)"
                            strokeWidth={1}
                            className="hero-ring-hub-breathe"
                          />
                        ) : null}

                        {/* Expanding emerald arrival ripple ring */}
                        {showArrivalRipple ? (
                          <circle
                            key={rippleKey}
                            cx={0}
                            cy={0}
                            r={isHub ? 10 : 7}
                            fill="none"
                            stroke="#34d399"
                            strokeWidth={1.3}
                            style={{ animationDelay: rippleDelay }}
                            className={
                              isThu && beatIndex === 2
                                ? "hero-ring-ripple-loop"
                                : "hero-ring-ripple"
                            }
                          />
                        ) : null}

                        {/* Dotted amber halo wrapping superseded Fri 5pm */}
                        {isSupersededFri ? (
                          <motion.circle
                            cx={0}
                            cy={0}
                            r={9.5}
                            fill="none"
                            stroke="#e3a15f"
                            strokeWidth={1.15}
                            strokeDasharray="2.2 2.4"
                            style={{ originX: "0px", originY: "0px" }}
                            initial={reduceMotion ? false : { scale: 0.7, opacity: 0 }}
                            animate={{ scale: 1, opacity: isRecall ? 0.55 : 0.85 }}
                            transition={{ duration: reduceMotion ? 0 : 0.3, ease: EASE }}
                          />
                        ) : null}

                        {/* Active node circle */}
                        <circle
                          r={r}
                          fill={fill}
                          stroke={stroke}
                          strokeWidth={isHub || showEmeraldAccent || isHovered ? 1.55 : 1.2}
                          filter={
                            isHopLit || (isThu && beatIndex === 2) || isHub
                              ? "url(#hero-ring-glow)"
                              : undefined
                          }
                        />

                        {/* Inner nucleus pinpoint */}
                        {coreDotFill ? (
                          <circle
                            r={isHub ? 3 : 2}
                            fill={coreDotFill}
                            fillOpacity={isSupersededFri ? 0.75 : 0.95}
                          />
                        ) : null}
                      </motion.g>
                    </g>
                  );
                })}
              </g>

              {/* Strict Anti-Clutter Labels: only 2-4 beat-relevant labels + hovered node label */}
              <g className="pointer-events-none">
                {NODES.map((node) => {
                  if (node.appearAt > beatIndex) return null;
                  const isHovered = hoveredNodeId === node.id;
                  const showForBeat = shouldShowBeatLabel(node.id, beatIndex);
                  if (!showForBeat && !isHovered) return null;

                  const isFri = node.id === "fri-5pm";
                  const isThu = node.id === "thu-6pm";
                  const isSupersededFri = isFri && isUpdateOrLater;
                  const hopStep = RECALL_NODE_HOP[node.id];
                  const isHopLit = isRecall && hopStep !== undefined && effectiveHop >= hopStep;

                  let textFill = "rgba(242,241,236,0.88)";
                  let labelOpacity = 1;

                  if (isSupersededFri) {
                    textFill = "#e3a15f";
                    labelOpacity = isRecall && !isHovered ? 0.55 : 0.9;
                  } else if (isHopLit || (isThu && beatIndex === 2) || (beatIndex === 0 && isFri)) {
                    textFill = "#6ee7b7";
                  } else if (isRecall && !isHovered) {
                    labelOpacity = 0.45;
                  }

                  const lx = node.x + node.labelDx;
                  const ly = node.y + node.labelDy;
                  const pillW = Math.round(node.label.length * 6.5 + 14);
                  const pillX =
                    node.labelAnchor === "end"
                      ? lx - pillW + 6
                      : node.labelAnchor === "middle"
                        ? lx - pillW / 2
                        : lx - 6;

                  return (
                    <motion.g
                      key={`label-${node.id}`}
                      initial={reduceMotion ? false : { opacity: 0 }}
                      animate={{ opacity: labelOpacity }}
                      transition={{
                        duration: reduceMotion ? 0 : 0.24,
                        delay: reduceMotion || isHovered ? 0 : node.popDelay * 0.6,
                      }}
                    >
                      {/* Clean obsidian backdrop pill when inspecting an ambient node on hover */}
                      {isHovered && !showForBeat ? (
                        <rect
                          x={pillX}
                          y={ly - 11.5}
                          width={pillW}
                          height={16}
                          rx={4}
                          fill="#080c12"
                          fillOpacity={0.92}
                          stroke="rgba(52,211,153,0.35)"
                          strokeWidth={0.8}
                        />
                      ) : null}

                      <text
                        x={lx}
                        y={ly}
                        textAnchor={node.labelAnchor}
                        fill={textFill}
                        fontSize={11.5}
                        fontWeight={isHopLit || isThu || isHovered ? 500 : 400}
                        className="font-sans tracking-[-0.01em]"
                      >
                        {node.label}
                      </text>

                      {/* Crisp strikethrough over superseded Fri 5pm */}
                      {isSupersededFri ? (
                        <motion.line
                          x1={lx - 1}
                          y1={ly - 3.6}
                          x2={lx + 42}
                          y2={ly - 3.6}
                          stroke="#e3a15f"
                          strokeWidth={1.1}
                          strokeOpacity={0.8}
                          initial={reduceMotion ? false : { pathLength: 0 }}
                          animate={{ pathLength: 1 }}
                          transition={{ duration: reduceMotion ? 0 : 0.28, ease: EASE }}
                        />
                      ) : null}

                      {/* Subtle "Replaced" micro-tag in Update beat */}
                      {isFri && beatIndex === 2 ? (
                        <motion.g
                          initial={reduceMotion ? false : { opacity: 0, x: -3 }}
                          animate={{ opacity: 1, x: 0 }}
                          transition={{
                            duration: reduceMotion ? 0 : 0.24,
                            delay: reduceMotion ? 0 : 0.22,
                            ease: EASE,
                          }}
                        >
                          <rect
                            x={lx + 47}
                            y={ly - 11.5}
                            width={52}
                            height={15}
                            rx={7.5}
                            fill="rgba(227,161,95,0.12)"
                            stroke="rgba(227,161,95,0.34)"
                            strokeWidth={0.8}
                          />
                          <text
                            x={lx + 73}
                            y={ly - 1}
                            textAnchor="middle"
                            fill="#e3a15f"
                            fontSize={9.5}
                            fontWeight={500}
                            className="font-sans"
                          >
                            Replaced
                          </text>
                        </motion.g>
                      ) : null}
                    </motion.g>
                  );
                })}
              </g>
            </svg>
          </div>
        </div>
      </EdgeGlowFrame>
    </div>
  );
}
