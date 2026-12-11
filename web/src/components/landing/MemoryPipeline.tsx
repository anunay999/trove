import {
  type PointerEvent as RPE,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Check,
  FileSearch,
  GitBranch,
  Play,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import { RollingNumber } from "@/components/StatTile";
import { playTick } from "@/components/bencho/sounds";
import "./landing.css";

/**
 * Interactive multi-agent memory pipeline adapted from Bencho's FlowCanvas,
 * restated cleanly in Trove's obsidian hairline + emerald/amber tokens.
 *
 * - 5 real Trove pipeline nodes connected by live cubic Bezier wires.
 * - Press Run (or scroll into view once) to watch emerald beads race along the
 *   wires, steps spin into emerald checks, and counters tick up.
 * - Desktop nodes are draggable and wires follow seamlessly in real time.
 * - Pauses when document.hidden; snaps cleanly under prefers-reduced-motion.
 */
type NodeId = "claude" | "embed" | "reconcile" | "recall" | "briefing";
type Pt = { x: number; y: number };

const CANVAS_W = 920;
const CANVAS_H = 316;
const NODE_W = 192;
const PORT_Y = 24;

const INITIAL_POS: Record<NodeId, Pt> = {
  claude: { x: 8, y: 108 },
  embed: { x: 244, y: 24 },
  reconcile: { x: 480, y: 122 },
  recall: { x: 718, y: 24 },
  briefing: { x: 718, y: 186 },
};

const EDGES: ReadonlyArray<[NodeId, NodeId]> = [
  ["claude", "embed"],
  ["embed", "reconcile"],
  ["reconcile", "recall"],
  ["reconcile", "briefing"],
];

const ORDER: readonly NodeId[] = ["claude", "embed", "reconcile", "recall", "briefing"];

const NODE_TIMING: Record<NodeId, [number, number]> = {
  claude: [0, 380],
  embed: [800, 1460],
  reconcile: [1880, 2400],
  recall: [2820, 3360],
  briefing: [2820, 3480],
};

const EDGE_TIMING: ReadonlyArray<[number, number]> = [
  [380, 800],
  [1460, 1880],
  [2400, 2820],
  [2400, 2820],
];

const END = 3480;
const HOLD = 1900;
const FADE = 440;

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const inOut = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2);

function cubicWire(a: Pt, b: Pt): [Pt, Pt, Pt, Pt] {
  const p0 = { x: a.x + NODE_W, y: a.y + PORT_Y };
  const p3 = { x: b.x, y: b.y + PORT_Y };
  const dx = Math.max(24, Math.abs(p3.x - p0.x) * 0.58);
  return [p0, { x: p0.x + dx, y: p0.y }, { x: p3.x - dx, y: p3.y }, p3];
}

function pointOn(c: [Pt, Pt, Pt, Pt], u: number): Pt {
  const m = 1 - u;
  const a = m * m * m;
  const b = 3 * m * m * u;
  const d = 3 * m * u * u;
  const e = u * u * u;
  return {
    x: a * c[0].x + b * c[1].x + d * c[2].x + e * c[3].x,
    y: a * c[0].y + b * c[1].y + d * c[2].y + e * c[3].y,
  };
}

const wirePath = (c: [Pt, Pt, Pt, Pt]) =>
  `M${c[0].x} ${c[0].y}C${c[1].x} ${c[1].y} ${c[2].x} ${c[2].y} ${c[3].x} ${c[3].y}`;

function RollInt({ value, suffix = "" }: { value: number; suffix?: string }) {
  return (
    <RollingNumber
      value={value}
      durationMs={420}
      format={(n) => `${Math.round(n).toLocaleString()}${suffix}`}
    />
  );
}

type RunMetrics = {
  factId: number;
  dims: number;
  live: number;
  retired: number;
  latencyMs: number;
  tokens: number;
  vitalityPct: number;
  drift: number;
};

const PRESETS: readonly RunMetrics[] = [
  { factId: 412, dims: 1536, live: 14, retired: 1, latencyMs: 42, tokens: 340, vitalityPct: 94, drift: 1 },
  { factId: 413, dims: 1536, live: 15, retired: 2, latencyMs: 36, tokens: 295, vitalityPct: 96, drift: 0 },
  { factId: 414, dims: 1536, live: 16, retired: 2, latencyMs: 39, tokens: 318, vitalityPct: 95, drift: 1 },
];

export function MemoryPipeline() {
  const sectionRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<Record<NodeId, Pt>>(INITIAL_POS);
  const [held, setHeld] = useState<NodeId | null>(null);
  const [t, setT] = useState<number | null>(null);
  const [metrics, setMetrics] = useState<RunMetrics>(PRESETS[0]);
  const [scale, setScale] = useState(1);

  const runCountRef = useRef(0);
  const autoRanRef = useRef(false);
  const runRef = useRef<{ raf: number; t0: number; fired: Set<string> } | null>(null);

  // Proportional responsive scaling for the interactive desktop canvas
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const w = el.clientWidth;
      if (w > 0) setScale(Math.min(1, w / CANVAS_W));
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const stop = useCallback(() => {
    if (runRef.current) cancelAnimationFrame(runRef.current.raf);
    runRef.current = null;
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(
    (userInitiated: boolean) => {
      stop();
      if (userInitiated) playTick(0.6);

      runCountRef.current += 1;
      const target = PRESETS[runCountRef.current % PRESETS.length];
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

      if (reduced) {
        setMetrics(target);
        setT(END);
        window.setTimeout(() => setT(null), 900);
        return;
      }

      const r = { raf: 0, t0: performance.now(), fired: new Set<string>() };
      runRef.current = r;

      const tick = (now: number) => {
        if (runRef.current !== r) return;
        if (document.hidden) {
          setMetrics(target);
          setT(null);
          runRef.current = null;
          return;
        }
        const tl = now - r.t0;
        const once = (key: string, fn: () => void) => {
          if (!r.fired.has(key)) {
            r.fired.add(key);
            fn();
          }
        };

        for (const id of ORDER) {
          if (tl >= NODE_TIMING[id][1]) {
            once(id, () => {
              if (id === "claude") setMetrics((m) => ({ ...m, factId: target.factId }));
              if (id === "embed") setMetrics((m) => ({ ...m, dims: target.dims }));
              if (id === "reconcile")
                setMetrics((m) => ({ ...m, live: target.live, retired: target.retired }));
              if (id === "recall")
                setMetrics((m) => ({
                  ...m,
                  latencyMs: target.latencyMs,
                  tokens: target.tokens,
                }));
              if (id === "briefing")
                setMetrics((m) => ({
                  ...m,
                  vitalityPct: target.vitalityPct,
                  drift: target.drift,
                }));
            });
          }
        }

        if (tl >= END + HOLD + FADE) {
          setT(null);
          runRef.current = null;
          return;
        }
        setT(tl);
        r.raf = requestAnimationFrame(tick);
      };

      setT(0);
      r.raf = requestAnimationFrame(tick);
    },
    [stop],
  );

  // Auto-run once when scrolled into view (skipped under prefers-reduced-motion)
  useEffect(() => {
    const el = sectionRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reduced) return;

    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !autoRanRef.current) {
          autoRanRef.current = true;
          start(false);
          io.disconnect();
        }
      },
      { threshold: 0.32 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [start]);

  // Node dragging on desktop
  const dragRef = useRef<{
    id: NodeId;
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    s: number;
  } | null>(null);

  const onNodeDown = (id: NodeId) => (e: RPE<HTMLDivElement>) => {
    if (e.button !== 0 || e.pointerType === "touch") return;
    dragRef.current = {
      id,
      sx: e.clientX,
      sy: e.clientY,
      ox: pos[id].x,
      oy: pos[id].y,
      s: scale || 1,
    };
    setHeld(id);
    e.preventDefault();
  };

  useEffect(() => {
    if (!held) return;
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const x = clamp(d.ox + (e.clientX - d.sx) / d.s, 4, CANVAS_W - NODE_W - 4);
      const y = clamp(d.oy + (e.clientY - d.sy) / d.s, 4, CANVAS_H - 112);
      setPos((prev) => ({ ...prev, [d.id]: { x, y } }));
    };
    const onUp = () => {
      dragRef.current = null;
      setHeld(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [held]);

  const fade = t === null ? 0 : 1 - clamp((t - END - HOLD) / FADE);
  const nodeState = (id: NodeId): "idle" | "run" | "done" => {
    if (t === null) return "idle";
    const [a, b] = NODE_TIMING[id];
    return t < a ? "idle" : t < b ? "run" : "done";
  };
  const edgeProgress = (i: number) =>
    t === null
      ? 0
      : inOut(clamp((t - EDGE_TIMING[i][0]) / (EDGE_TIMING[i][1] - EDGE_TIMING[i][0])));

  const running = t !== null && t < END;
  const finished = t !== null && t >= END;
  const btnLabel = running ? "Running" : finished && fade > 0.45 ? "Synced" : "Run";

  const wordRef = useRef<HTMLSpanElement>(null);
  const [btnW, setBtnW] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (wordRef.current) setBtnW(wordRef.current.offsetWidth + 46);
  }, [btnLabel]);

  const nodes: Record<
    NodeId,
    {
      icon: ReactNode;
      title: string;
      sub: string;
      rows: ReadonlyArray<{ k: string; v: ReactNode; tone?: "emerald" | "amber" }>;
    }
  > = {
    claude: {
      icon: <Terminal className="size-3.5" aria-hidden />,
      title: "Claude Code",
      sub: "remember",
      rows: [
        { k: "Verb", v: "remember", tone: "emerald" },
        { k: "Fact", v: <>#n_{metrics.factId}</> },
      ],
    },
    embed: {
      icon: <FileSearch className="size-3.5" aria-hidden />,
      title: "Cite & Embed",
      sub: "span + halfvec",
      rows: [
        { k: "Source", v: "arch.md:11" },
        { k: "Vector", v: <RollInt value={metrics.dims} suffix="d" /> },
      ],
    },
    reconcile: {
      icon: <GitBranch className="size-3.5" aria-hidden />,
      title: "Reconcile",
      sub: "supersedes check",
      rows: [
        { k: "Live", v: <RollInt value={metrics.live} />, tone: "emerald" },
        { k: "Retired", v: <RollInt value={metrics.retired} />, tone: "amber" },
      ],
    },
    recall: {
      icon: <Zap className="size-3.5" aria-hidden />,
      title: "Cursor / Codex",
      sub: `recall · ${metrics.latencyMs}ms`,
      rows: [
        { k: "Latency", v: <RollInt value={metrics.latencyMs} suffix="ms" />, tone: "emerald" },
        { k: "Pack", v: <RollInt value={metrics.tokens} suffix=" tok" /> },
      ],
    },
    briefing: {
      icon: <Sparkles className="size-3.5" aria-hidden />,
      title: "Morning Briefing",
      sub: "vitality + drift",
      rows: [
        { k: "Vitality", v: <RollInt value={metrics.vitalityPct} suffix="%" />, tone: "emerald" },
        { k: "Drift", v: <RollInt value={metrics.drift} />, tone: metrics.drift > 0 ? "amber" : undefined },
      ],
    },
  };

  return (
    <section
      ref={sectionRef}
      id="architecture"
      aria-labelledby="pipeline-heading"
      className="border-t border-[var(--border)] bg-[#080a0f]"
    >
      <div className="mx-auto w-full max-w-7xl px-6 py-20 md:py-24 2xl:max-w-[88rem]">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <header className="max-w-2xl">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--signal)]">
              How one memory reaches every agent
            </p>
            <h2
              id="pipeline-heading"
              className="mt-2 text-balance text-[clamp(1.65rem,3.2vw,2.4rem)] font-medium leading-[1.08] tracking-[-0.03em] text-foreground"
            >
              Write once. Cited, reconciled, and recalled everywhere.
            </h2>
          </header>

          <div className="flex shrink-0 items-center gap-3">
            <span className="hidden font-mono text-[11px] text-muted-foreground md:inline">
              Drag any node · wires follow
            </span>
            <button
              type="button"
              className="fcv-run"
              data-busy={running || undefined}
              style={{ width: btnW }}
              onClick={() => {
                if (!running) start(true);
              }}
              aria-label={running ? "Pipeline running" : "Run memory pipeline animation"}
            >
              <span className="fcv-run-mark" key={btnLabel}>
                {running ? (
                  <span className="fcv-spin" />
                ) : btnLabel === "Synced" ? (
                  <Check className="size-3.5" strokeWidth={3} aria-hidden />
                ) : (
                  <Play className="size-3" fill="currentColor" aria-hidden />
                )}
              </span>
              <span ref={wordRef} className="fcv-run-word" key={`w-${btnLabel}`}>
                {btnLabel}
              </span>
            </button>
          </div>
        </div>

        {/* Desktop interactive Bezier pipeline canvas */}
        <div
          ref={stageRef}
          className="constellation-field mt-8 hidden overflow-hidden rounded-[14px] border border-[var(--border)] p-5 md:block"
        >
          <div
            className="relative mx-auto"
            style={{
              width: CANVAS_W * scale,
              height: CANVAS_H * scale,
            }}
          >
            <div
              className="fcv"
              data-held={held || undefined}
              style={{
                width: CANVAS_W,
                height: CANVAS_H,
                transform: `scale(${scale})`,
                transformOrigin: "top left",
              }}
            >
              <svg
                className="fcv-wires"
                width={CANVAS_W}
                height={CANVAS_H}
                viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
                aria-hidden
              >
                {EDGES.map(([a, b], i) => {
                  const curve = cubicWire(pos[a], pos[b]);
                  const p = edgeProgress(i);
                  const d = wirePath(curve);
                  const bead = pointOn(curve, p);
                  return (
                    <g key={`${a}-${b}`}>
                      <path className="fcv-wire" d={d} />
                      <path
                        className="fcv-ink"
                        d={d}
                        pathLength={1}
                        style={{ strokeDashoffset: 1 - p, opacity: fade }}
                      />
                      {p > 0 && p < 1 ? (
                        <>
                          <circle className="fcv-bead-halo" cx={bead.x} cy={bead.y} r={9} />
                          <circle className="fcv-bead" cx={bead.x} cy={bead.y} r={4} />
                        </>
                      ) : null}
                    </g>
                  );
                })}
              </svg>

              {ORDER.map((id) => {
                const n = nodes[id];
                const st = nodeState(id);
                const lit = st !== "idle" && fade > 0;
                const hasIn = id !== "claude";
                const hasOut = id !== "recall" && id !== "briefing";
                return (
                  <div
                    key={id}
                    className="fcv-node"
                    data-state={st}
                    data-held={held === id || undefined}
                    style={{
                      width: NODE_W,
                      transform: `translate(${pos[id].x}px, ${pos[id].y}px)`,
                      zIndex: held === id ? 10 : 2,
                    }}
                    onPointerDown={onNodeDown(id)}
                  >
                    <div className="fcv-node-in" data-lit={lit || undefined}>
                      {hasIn ? (
                        <span className="fcv-port" data-side="in" data-lit={lit || undefined} />
                      ) : null}
                      {hasOut ? (
                        <span
                          className="fcv-port"
                          data-side="out"
                          data-lit={st === "done" && fade > 0 ? "" : undefined}
                        />
                      ) : null}

                      <div className="fcv-top">
                        <span className="fcv-icon" data-lit={lit || undefined}>
                          {n.icon}
                        </span>
                        <div className="min-w-0 flex-1">
                          <b className="block truncate">{n.title}</b>
                          <span className="block truncate font-mono text-[10px] text-muted-foreground">
                            {n.sub}
                          </span>
                        </div>
                        <span
                          className="fcv-status"
                          style={{ opacity: st === "idle" ? 1 : Math.max(0.25, fade) }}
                        >
                          {st === "run" ? (
                            <span className="fcv-spin" />
                          ) : st === "done" ? (
                            <span className="fcv-tick">
                              <Check className="size-2.5" strokeWidth={3} aria-hidden />
                            </span>
                          ) : (
                            <span className="fcv-dot" />
                          )}
                        </span>
                      </div>

                      <div className="fcv-well">
                        {n.rows.map((row) => (
                          <div className="fcv-row" key={row.k}>
                            <span>{row.k}</span>
                            <em
                              className={
                                row.tone === "emerald"
                                  ? "text-[var(--signal-strong)]"
                                  : row.tone === "amber"
                                    ? "text-[var(--ash)]"
                                    : "text-foreground/90"
                              }
                            >
                              {row.v}
                            </em>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Clean mobile vertical pipeline (zero horizontal overflow) */}
        <ol className="mt-7 flex flex-col gap-3 md:hidden">
          {ORDER.map((id, idx) => {
            const n = nodes[id];
            const st = nodeState(id);
            return (
              <li
                key={id}
                className={`rounded-xl border p-3.5 transition-colors ${
                  st === "done"
                    ? "border-[var(--signal)]/50 bg-[#0b1512]"
                    : "border-[var(--border)] bg-[#0b0e14]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="inline-flex size-6 items-center justify-center rounded-md border border-[var(--border)] bg-[#0f141c] font-mono text-[10.5px] text-[var(--signal)]">
                      {idx + 1}
                    </span>
                    <div>
                      <p className="text-[13.5px] font-medium text-foreground">{n.title}</p>
                      <p className="font-mono text-[10.5px] text-muted-foreground">{n.sub}</p>
                    </div>
                  </div>
                  <span className="fcv-status">
                    {st === "run" ? (
                      <span className="fcv-spin" />
                    ) : st === "done" ? (
                      <span className="fcv-tick">
                        <Check className="size-2.5" strokeWidth={3} aria-hidden />
                      </span>
                    ) : (
                      <span className="fcv-dot" />
                    )}
                  </span>
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2 rounded-lg bg-[#080a0f] px-2.5 py-2 font-mono text-[11px]">
                  {n.rows.map((row) => (
                    <div key={row.k} className="flex items-center justify-between gap-1.5">
                      <span className="text-muted-foreground">{row.k}</span>
                      <span
                        className={
                          row.tone === "emerald"
                            ? "text-[var(--signal-strong)]"
                            : row.tone === "amber"
                              ? "text-[var(--ash)]"
                              : "text-foreground/90"
                        }
                      >
                        {row.v}
                      </span>
                    </div>
                  ))}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
