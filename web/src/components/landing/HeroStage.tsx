import { type KeyboardEvent, useEffect, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Clock, FileText, Pause, Play } from "lucide-react";
import { playTick } from "@/components/bencho/sounds";
import { EdgeGlowFrame } from "@/components/landing/EdgeGlowFrame";
import "./landing.css";

type FocusPart = "active" | "source" | "superseded" | null;

type Scenario = {
  id: string;
  query: string;
  caller: string;
  tool: string;
  latency: string;
  telemetry: string;
  activeTitle: string;
  activeBody: string;
  citation: string;
  writtenBy: string;
  supersededDate: string;
  supersededBody: string;
  graph: {
    queryLabel: string;
    hubLabel: string;
    hubSub: string;
    sourceLabel: string;
    sourceSub: string;
    relatedLabel: string;
    relatedSub: string;
    supersededLabel: string;
    supersededSub: string;
    relatedEdge: string;
    supersededEdge: string;
  };
};

const EASE = [0.22, 1, 0.36, 1] as const;

const SCENARIOS: readonly Scenario[] = [
  {
    id: "webhooks",
    query: "How do we handle Stripe retries?",
    caller: "cursor",
    tool: "trove.recall",
    latency: "38ms",
    telemetry: "hybrid + 1-hop · 38ms · 340 tokens",
    activeTitle: "Verify signature first, deduplicate on event.id in Postgres",
    activeBody:
      "Every Stripe webhook checks Stripe-Signature, inserts event.id into webhook_events with a 24h unique key, and returns 200 on duplicates before touching billing state.",
    citation: "payments-architecture.md · span 11",
    writtenBy: "Claude Code · Mar 14",
    supersededDate: "superseded Mar 14",
    supersededBody: "Process webhook events inline and rely on Stripe's automatic retry backoff.",
    graph: {
      queryLabel: "Stripe retries",
      hubLabel: "Dedupe on event.id",
      hubSub: "decision · live",
      sourceLabel: "payments-arch.md",
      sourceSub: "span 11 · cited",
      relatedLabel: "webhook_events",
      relatedSub: "1-hop · schema",
      supersededLabel: "Inline no-dedup",
      supersededSub: "retired Mar 14",
      relatedEdge: "1-hop",
      supersededEdge: "supersedes",
    },
  },
  {
    id: "latency",
    query: "Why did API latency spike last week?",
    caller: "claude-code",
    tool: "trove.recall",
    latency: "41ms",
    telemetry: "hybrid + 1-hop · 41ms · 390 tokens",
    activeTitle: "Missing index on audit_events.org_id caused seq scans",
    activeBody:
      "Once audit_events crossed 10M rows, p99 jumped to 1.4s on org dashboards. Fixed in PR #412 with a concurrent B-tree index on (org_id, created_at desc).",
    citation: "postmortem-042.md · span 6",
    writtenBy: "Cursor · Mar 18",
    supersededDate: "superseded Mar 18",
    supersededBody: "Initial triage blamed Redis connection pool saturation during US-East traffic.",
    graph: {
      queryLabel: "API latency",
      hubLabel: "Missing org_id index",
      hubSub: "incident · verified",
      sourceLabel: "postmortem-042.md",
      sourceSub: "span 6 · cited",
      relatedLabel: "PR #412 index",
      relatedSub: "1-hop · shipped",
      supersededLabel: "Redis pool exhaustion",
      supersededSub: "retired Mar 18",
      relatedEdge: "fixed_by",
      supersededEdge: "supersedes",
    },
  },
  {
    id: "deploys",
    query: "Can we ship migrations on Fridays?",
    caller: "codex",
    tool: "trove.recall",
    latency: "29ms",
    telemetry: "hybrid + 1-hop · 29ms · 285 tokens",
    activeTitle: "Schema migrations freeze Thursday 18:00 UTC",
    activeBody:
      "Destructive or locking migrations pause after Thursday 18:00 UTC unless on-call signs off. Additive, backwards-compatible app deploys remain open all week.",
    citation: "eng-sync-mar-21.md · span 4",
    writtenBy: "Codex · Mar 21",
    supersededDate: "superseded Mar 21",
    supersededBody: "Any PR with green CI can deploy on weekdays before Friday 17:00 UTC.",
    graph: {
      queryLabel: "Friday deploys",
      hubLabel: "Thu 18:00 freeze",
      hubSub: "policy · live",
      sourceLabel: "eng-sync-mar-21.md",
      sourceSub: "span 4 · cited",
      relatedLabel: "on-call runbook",
      relatedSub: "1-hop · linked",
      supersededLabel: "Fri 17:00 cutoff",
      supersededSub: "retired Mar 21",
      relatedEdge: "1-hop",
      supersededEdge: "supersedes",
    },
  },
];

/** Pill-backed SVG node label so typography never collides with edges or dots. */
function NodePill({
  x,
  y,
  title,
  sub,
  tone,
  strike = false,
  highlighted = false,
}: {
  x: number;
  y: number;
  title: string;
  sub?: string;
  tone: "emerald" | "amber" | "neutral";
  strike?: boolean;
  highlighted?: boolean;
}) {
  const width = Math.max(116, Math.max(title.length * 6.5, (sub?.length ?? 0) * 5.8) + 22);
  const height = sub ? 34 : 22;
  const stroke =
    tone === "emerald"
      ? highlighted
        ? "#34d399"
        : "rgb(16 185 129 / 0.42)"
      : tone === "amber"
        ? highlighted
          ? "#f0c08e"
          : "rgb(227 161 95 / 0.42)"
        : "rgb(242 241 236 / 0.16)";
  const subFill = tone === "emerald" ? "#34d399" : tone === "amber" ? "#e3a15f" : "#8e939b";

  return (
    <g transform={`translate(${x}, ${y})`}>
      <rect
        x={-width / 2}
        y={-height / 2}
        width={width}
        height={height}
        rx="6"
        fill="#090c11"
        fillOpacity="0.94"
        stroke={stroke}
        strokeWidth={highlighted ? 1.4 : 1}
      />
      <text
        textAnchor="middle"
        y={sub ? -3 : 3.5}
        fill={strike ? "#8e939b" : "#f2f1ec"}
        fontSize="10.5"
        fontFamily="var(--font-mono)"
        fontWeight="500"
        textDecoration={strike ? "line-through" : undefined}
      >
        {title}
      </text>
      {sub ? (
        <text
          textAnchor="middle"
          y="11"
          fill={subFill}
          fontSize="9"
          fontFamily="var(--font-mono)"
        >
          {sub}
        </text>
      ) : null}
    </g>
  );
}

export function HeroStage() {
  const reduceMotion = useReducedMotion();
  const [activeIndex, setActiveIndex] = useState(0);
  const [autoCycle, setAutoCycle] = useState(true);
  const [focusPart, setFocusPart] = useState<FocusPart>(null);
  const scenario = SCENARIOS[activeIndex];
  const g = scenario.graph;

  useEffect(() => {
    if (reduceMotion || !autoCycle) return;
    const timer = window.setInterval(() => {
      setActiveIndex((prev) => (prev + 1) % SCENARIOS.length);
    }, 7000);
    return () => window.clearInterval(timer);
  }, [reduceMotion, autoCycle]);

  const selectScenario = (index: number) => {
    if (index === activeIndex) return;
    setActiveIndex(index);
    setAutoCycle(false);
    setFocusPart(null);
    playTick(0.65);
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      selectScenario((index + 1) % SCENARIOS.length);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      selectScenario((index - 1 + SCENARIOS.length) % SCENARIOS.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectScenario(0);
    } else if (event.key === "End") {
      event.preventDefault();
      selectScenario(SCENARIOS.length - 1);
    }
  };

  return (
    <EdgeGlowFrame radius={14} edge={32} glow={60}>
      <div className="specular-edge overflow-hidden rounded-[14px] border border-[var(--border)] bg-[#0b0e14] shadow-[0_32px_90px_-42px_rgba(0,0,0,0.95)]">
      {/* Query bar + preview control */}
      <div className="flex flex-col gap-3 border-b border-[var(--border)] bg-[#0b0e14] px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <div
          role="tablist"
          aria-label="Sample agent memory queries"
          className="flex min-w-0 flex-wrap items-center gap-2"
        >
          {SCENARIOS.map((item, index) => {
            const selected = index === activeIndex;
            return (
              <button
                key={item.id}
                id={`hero-tab-${item.id}`}
                role="tab"
                type="button"
                aria-selected={selected}
                aria-controls={`hero-panel-${item.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => selectScenario(index)}
                onKeyDown={(e) => onTabKeyDown(e, index)}
                className={`max-w-full rounded-md border px-3 py-1.5 text-left text-[12.5px] leading-snug transition-colors ${
                  selected
                    ? "border-[var(--signal)]/55 bg-[var(--signal)]/12 text-foreground"
                    : "border-[var(--border)] bg-[#0d1016] text-muted-foreground hover:border-foreground/25 hover:text-foreground"
                }`}
              >
                “{item.query}”
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2.5 sm:justify-end">
          <span className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-muted-foreground">
            Interactive preview
          </span>
          <button
            type="button"
            onClick={() => setAutoCycle((prev) => !prev)}
            aria-label={autoCycle && !reduceMotion ? "Pause auto-cycle" : "Play auto-cycle"}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded border border-[var(--border)] bg-[#080a0f] text-muted-foreground transition-colors hover:border-[var(--signal)]/50 hover:text-foreground"
          >
            {autoCycle && !reduceMotion ? <Pause className="size-2.5" aria-hidden /> : <Play className="size-2.5" aria-hidden />}
          </button>
        </div>
      </div>

      {/* Main split: Rings-inspired Constellation SVG + Live MCP Recall Receipt */}
      <div
        id={`hero-panel-${scenario.id}`}
        role="tabpanel"
        aria-labelledby={`hero-tab-${scenario.id}`}
        className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]"
      >
        {/* Left: Rings-inspired SVG Constellation Graph (strictly bounded, zero clipping) */}
        <div className="constellation-field relative flex flex-col justify-between overflow-hidden border-b border-[var(--border)] p-4 sm:p-5 lg:border-b-0 lg:border-r">
          <div className="flex items-center justify-between gap-3 font-mono text-[10.5px] text-muted-foreground">
            <span>Click or hover a node to inspect</span>
            <div className="flex shrink-0 items-center gap-3.5">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-[var(--signal)]" aria-hidden />
                live
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-[var(--ash)]" aria-hidden />
                superseded
              </span>
            </div>
          </div>

          <div className="my-2 w-full overflow-hidden">
            <svg
              viewBox="0 0 600 320"
              role="img"
              aria-label={`Memory graph traversal for query: ${scenario.query}`}
              className="block h-auto w-full select-none"
            >
              <defs>
                <radialGradient id="trove-em-glow" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#10b981" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
                </radialGradient>
                <radialGradient id="trove-am-glow" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#e3a15f" stopOpacity="0.22" />
                  <stop offset="100%" stopColor="#e3a15f" stopOpacity="0" />
                </radialGradient>
              </defs>

              {/* Concentric Rings orbits centered on the focal memory node (292, 134) */}
              <g stroke="#1d222b" fill="none" strokeWidth="1">
                <circle cx="292" cy="134" r="64" opacity="0.55" strokeDasharray="2 5" />
                <circle cx="292" cy="134" r="126" opacity="0.4" strokeDasharray="2 7" />
                <circle cx="292" cy="134" r="188" opacity="0.24" strokeDasharray="1 9" />
              </g>

              {/* Subtle ambient graph backdrop nodes */}
              <g opacity="0.42">
                <line x1="168" y1="54" x2="292" y2="134" stroke="#1d222b" strokeWidth="1" />
                <line x1="142" y1="246" x2="292" y2="252" stroke="#1d222b" strokeWidth="1" />
                <line x1="482" y1="76" x2="544" y2="134" stroke="#1d222b" strokeWidth="1" />
                <circle cx="168" cy="54" r="3" fill="#18202c" stroke="#36404f" strokeWidth="1.2" />
                <circle cx="142" cy="246" r="3" fill="#18202c" stroke="#36404f" strokeWidth="1.2" />
                <circle cx="544" cy="134" r="3" fill="#18202c" stroke="#36404f" strokeWidth="1.2" />
              </g>

              {/* Smooth curved traversal paths */}
              {/* Query (92, 134) -> Focal Hub (292, 134) */}
              <path d="M 92 134 C 156 134, 212 134, 292 134" fill="none" stroke="#10b981" strokeOpacity="0.26" strokeWidth="2.2" />
              <path d="M 92 134 C 156 134, 212 134, 292 134" fill="none" stroke="#34d399" strokeWidth="1.75" className="svg-flow-edge" />

              {/* Focal Hub (292, 134) -> Cited Source (482, 76) */}
              <path d="M 292 134 C 362 114, 412 88, 482 76" fill="none" stroke="#10b981" strokeOpacity="0.26" strokeWidth="2.2" />
              <path d="M 292 134 C 362 114, 412 88, 482 76" fill="none" stroke="#34d399" strokeWidth="1.75" className="svg-flow-edge" />
              <g transform="translate(388, 92)">
                <rect x="-22" y="-8.5" width="44" height="16" rx="3" fill="#06070a" stroke="#10b981" strokeOpacity="0.38" />
                <text textAnchor="middle" y="2.5" fill="#a7f3d0" fontSize="9" fontFamily="var(--font-mono)">
                  cites
                </text>
              </g>

              {/* Focal Hub (292, 134) -> 1-hop Related (482, 206) */}
              <path d="M 292 134 C 362 154, 412 190, 482 206" fill="none" stroke="#10b981" strokeOpacity="0.22" strokeWidth="2" />
              <path d="M 292 134 C 362 154, 412 190, 482 206" fill="none" stroke="#34d399" strokeWidth="1.5" className="svg-flow-edge" />
              <g transform="translate(388, 177)">
                <rect x="-26" y="-8.5" width="52" height="16" rx="3" fill="#06070a" stroke="#10b981" strokeOpacity="0.34" />
                <text textAnchor="middle" y="2.5" fill="#a7f3d0" fontSize="9" fontFamily="var(--font-mono)">
                  {g.relatedEdge}
                </text>
              </g>

              {/* Focal Hub (292, 134) -> Superseded Node (292, 252) */}
              <line
                x1="292"
                y1="146"
                x2="292"
                y2="241"
                stroke="#e3a15f"
                strokeOpacity="0.55"
                strokeWidth="1.4"
                strokeDasharray="4 4"
              />
              <g transform="translate(292, 196)">
                <rect x="-36" y="-8.5" width="72" height="16" rx="3" fill="#0b0e14" stroke="#e3a15f" strokeOpacity="0.38" />
                <text textAnchor="middle" y="2.5" fill="#e3a15f" fontSize="9" fontFamily="var(--font-mono)">
                  {g.supersededEdge}
                </text>
              </g>

              {/* Node 1: Query anchor (92, 134) */}
              <g>
                <polygon
                  points="92,123 103,134 92,145 81,134"
                  fill="#0d1016"
                  stroke="#f2f1ec"
                  strokeOpacity="0.85"
                  strokeWidth="1.5"
                />
                <circle cx="92" cy="134" r="3" fill="#10b981" />
                <NodePill x={92} y={172} title={g.queryLabel} sub="query" tone="neutral" />
              </g>

              {/* Node 2: Focal Active Decision (292, 134) */}
              <g
                className="cursor-pointer"
                onMouseEnter={() => setFocusPart("active")}
                onMouseLeave={() => setFocusPart(null)}
                onClick={() => setFocusPart((p) => (p === "active" ? null : "active"))}
              >
                <circle cx="292" cy="134" r="38" fill="url(#trove-em-glow)" />
                <circle
                  cx="292"
                  cy="134"
                  r="12"
                  fill="none"
                  stroke="#10b981"
                  strokeOpacity="0.65"
                  strokeWidth="1.2"
                  className="svg-pulse-ring"
                />
                <circle cx="292" cy="134" r="10.5" fill="#071912" stroke="#10b981" strokeWidth="1.8" />
                <circle cx="292" cy="134" r="4" fill="#34d399" />
                <NodePill x={292} y={82} title={g.hubLabel} sub={g.hubSub} tone="emerald" highlighted={focusPart === "active"} />
              </g>

              {/* Node 3: Cited Source Receipt (482, 76) */}
              <g
                className="cursor-pointer"
                onMouseEnter={() => setFocusPart("source")}
                onMouseLeave={() => setFocusPart(null)}
                onClick={() => setFocusPart((p) => (p === "source" ? null : "source"))}
              >
                <circle cx="482" cy="76" r="28" fill="url(#trove-em-glow)" />
                <rect x="474" y="68" width="16" height="16" rx="3" fill="#0b1512" stroke="#10b981" strokeWidth="1.5" />
                <rect x="479" y="73" width="6" height="6" rx="1" fill="#34d399" />
                <NodePill x={482} y={36} title={g.sourceLabel} sub={g.sourceSub} tone="emerald" highlighted={focusPart === "source"} />
              </g>

              {/* Node 4: 1-hop Related Memory (482, 206) */}
              <g>
                <circle cx="482" cy="206" r="7.5" fill="#071912" stroke="#10b981" strokeOpacity="0.85" strokeWidth="1.5" />
                <circle cx="482" cy="206" r="2.8" fill="#34d399" />
                <NodePill x={482} y={244} title={g.relatedLabel} sub={g.relatedSub} tone="neutral" />
              </g>

              {/* Node 5: Superseded Prior Belief (292, 252) */}
              <g
                className="cursor-pointer"
                onMouseEnter={() => setFocusPart("superseded")}
                onMouseLeave={() => setFocusPart(null)}
                onClick={() => setFocusPart((p) => (p === "superseded" ? null : "superseded"))}
              >
                <circle cx="292" cy="252" r="26" fill="url(#trove-am-glow)" />
                <circle
                  cx="292"
                  cy="252"
                  r="8.5"
                  fill="#0b0e14"
                  stroke="#e3a15f"
                  strokeWidth="1.5"
                  strokeDasharray="3 2"
                />
                <circle cx="292" cy="252" r="2.8" fill="#e3a15f" />
                <NodePill
                  x={292}
                  y={290}
                  title={g.supersededLabel}
                  sub={g.supersededSub}
                  tone="amber"
                  strike
                  highlighted={focusPart === "superseded"}
                />
              </g>
            </svg>
          </div>
        </div>

        {/* Right: Live MCP Recall Receipt */}
        <div className="flex min-w-0 flex-col justify-between bg-[#0d1016] p-4 sm:p-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3 font-mono text-[11.5px]">
              <div className="flex min-w-0 items-center gap-2">
                <span className="live-beacon size-1.5 shrink-0 rounded-full bg-[var(--signal)]" aria-hidden />
                <span className="truncate text-foreground/90">{scenario.caller}</span>
                <span className="text-muted-foreground">→</span>
                <span className="shrink-0 text-[var(--signal)]">{scenario.tool}</span>
              </div>
              <span className="shrink-0 tnum text-[11px] text-[var(--signal-strong)]">{scenario.latency}</span>
            </div>

            <AnimatePresence mode="wait">
              <motion.div
                key={scenario.id}
                initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -4 }}
                transition={{ duration: 0.22, ease: EASE }}
                className="mt-4 flex flex-col gap-3"
              >
                {/* Active cited belief */}
                <div
                  className={`rounded-lg border p-3.5 transition-colors ${
                    focusPart === "active" || focusPart === "source"
                      ? "border-[var(--signal)]/75 bg-[#0b1814]"
                      : "border-[var(--signal)]/30 bg-[#091210]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--signal)]">
                      <span className="size-1.5 rounded-full bg-[var(--signal)]" aria-hidden />
                      Active cited belief
                    </span>
                    <span
                      className={`inline-flex max-w-full items-center gap-1 rounded border px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                        focusPart === "source"
                          ? "border-[var(--signal)] bg-[var(--signal)]/20 text-foreground"
                          : "border-[var(--signal)]/30 bg-[var(--signal)]/10 text-[var(--signal-strong)]"
                      }`}
                    >
                      <FileText className="size-3 shrink-0" aria-hidden />
                      <span className="truncate">{scenario.citation}</span>
                    </span>
                  </div>
                  <p className="mt-2 font-display text-[15px] font-medium leading-snug text-foreground">
                    {scenario.activeTitle}
                  </p>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
                    {scenario.activeBody}
                  </p>
                  <p className="mt-2.5 font-mono text-[10.5px] text-muted-foreground/85">
                    Saved by {scenario.writtenBy}
                  </p>
                </div>

                {/* Superseded prior belief */}
                <div
                  className={`rounded-lg border p-3.5 transition-colors ${
                    focusPart === "superseded"
                      ? "border-[var(--ash)]/75 bg-[#17120c]"
                      : "border-[var(--ash)]/28 bg-[#120f0b]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--ash)]">
                      <span className="size-1.5 rounded-full bg-[var(--ash)]" aria-hidden />
                      Superseded belief
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--ash)]/90">
                      <Clock className="size-3 shrink-0" aria-hidden />
                      {scenario.supersededDate}
                    </span>
                  </div>
                  <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground line-through decoration-[var(--ash)]/70">
                    {scenario.supersededBody}
                  </p>
                  <p className="mt-2 font-mono text-[10.5px] text-[var(--ash)]/80">
                    Kept in history · queryable via asOf
                  </p>
                </div>
              </motion.div>
            </AnimatePresence>
          </div>

          <div className="mt-4 border-t border-[var(--border)] pt-3 font-mono text-[11px] text-muted-foreground tnum">
            {scenario.telemetry}
          </div>
        </div>
      </div>
      </div>
    </EdgeGlowFrame>
  );
}
