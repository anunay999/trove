import { type KeyboardEvent, useEffect, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Clock, FileText, GitBranch, Pause, Play, Sparkles } from "lucide-react";
import { playTick } from "@/components/bencho/sounds";
import "./landing.css";

type NodeKind = "query" | "active" | "source" | "superseded" | "ambient";

type GraphNode = {
  id: string;
  x: number;
  y: number;
  label: string;
  sub?: string;
  kind: NodeKind;
  align?: "top" | "bottom" | "left" | "right";
};

type GraphEdge = {
  from: string;
  to: string;
  kind: "active" | "superseded" | "ambient";
  label?: string;
};

type Scenario = {
  id: string;
  query: string;
  shortLabel: string;
  caller: string;
  tool: string;
  vitality: "thriving" | "steady" | "contested";
  activeTitle: string;
  activeBody: string;
  citation: string;
  writtenBy: string;
  supersededLabel: string;
  supersededDate: string;
  supersededBody: string;
  supersededNote: string;
  telemetry: {
    mode: string;
    latency: string;
    tokens: number;
    budget: number;
    hops: string;
  };
  nodes: GraphNode[];
  edges: GraphEdge[];
};

const EASE = [0.22, 1, 0.36, 1] as const;

const SCENARIOS: readonly Scenario[] = [
  {
    id: "billing",
    query: "What did we decide about billing?",
    shortLabel: "Billing decision",
    caller: "cursor",
    tool: "trove.recall",
    vitality: "thriving",
    activeTitle: "Pro is $15/mo or $144/yr; 14-day refund window",
    activeBody:
      "Hosted Free stays at 250 notes with no card required. Pro unlocks 5,000 notes and 25,000 monthly recalls. Founding members keep Pro free until Mar 31, 2027.",
    citation: "pricing-notes.md · span 14",
    writtenBy: "Claude Code · Dec 11",
    supersededLabel: "Superseded belief",
    supersededDate: "superseded Dec 11",
    supersededBody: "Pro priced at $20/mo with a 30-day refund window and no annual discount.",
    supersededNote: "Kept in history · queryable via asOf",
    telemetry: {
      mode: "hybrid + 1-hop",
      latency: "42ms",
      tokens: 380,
      budget: 1200,
      hops: "2 active · 1 superseded",
    },
    nodes: [
      { id: "q", x: 96, y: 158, label: "query", sub: "billing", kind: "query", align: "bottom" },
      { id: "hub", x: 256, y: 118, label: "Pro $15/mo · $144/yr", sub: "decision · thriving", kind: "active", align: "top" },
      { id: "src", x: 438, y: 92, label: "pricing-notes.md", sub: "span 14 · cited", kind: "source", align: "top" },
      { id: "rel", x: 422, y: 192, label: "founding-grant", sub: "1-hop · linked", kind: "active", align: "bottom" },
      { id: "old", x: 252, y: 242, label: "Pro $20/mo · 30d", sub: "superseded Dec 11", kind: "superseded", align: "bottom" },
      { id: "a1", x: 132, y: 62, label: "dodo-webhook", kind: "ambient", align: "top" },
      { id: "a2", x: 92, y: 256, label: "tax-rules", kind: "ambient", align: "bottom" },
      { id: "a3", x: 498, y: 146, label: "billing.ts", kind: "ambient", align: "bottom" },
    ],
    edges: [
      { from: "q", to: "hub", kind: "active" },
      { from: "hub", to: "src", kind: "active", label: "cites" },
      { from: "hub", to: "rel", kind: "active", label: "1-hop" },
      { from: "hub", to: "old", kind: "superseded", label: "supersedes" },
      { from: "a1", to: "hub", kind: "ambient" },
      { from: "a2", to: "old", kind: "ambient" },
      { from: "src", to: "a3", kind: "ambient" },
    ],
  },
  {
    id: "auth",
    query: "Why did auth latency spike last week?",
    shortLabel: "Auth incident",
    caller: "claude-code",
    tool: "trove.recall",
    vitality: "steady",
    activeTitle: "JWKS cache missed on cold worker restarts",
    activeBody:
      "Missing in-process JWKS cache caused 410ms p99 spikes after container deploys. Patched in PR #184 with a 10m stale-while-revalidate cache.",
    citation: "postmortem-dec-04.md · span 9",
    writtenBy: "Codex · Dec 5",
    supersededLabel: "Superseded hypothesis",
    supersededDate: "superseded Dec 5",
    supersededBody: "Initial triage blamed Postgres connection pool saturation during peak traffic.",
    supersededNote: "Kept in history · queryable via asOf",
    telemetry: {
      mode: "hybrid + 1-hop",
      latency: "37ms",
      tokens: 412,
      budget: 1200,
      hops: "3 active · 1 superseded",
    },
    nodes: [
      { id: "q", x: 96, y: 162, label: "query", sub: "auth latency", kind: "query", align: "bottom" },
      { id: "hub", x: 248, y: 112, label: "JWKS cache miss", sub: "incident · steady", kind: "active", align: "top" },
      { id: "src", x: 432, y: 88, label: "postmortem-dec-04", sub: "span 9 · cited", kind: "source", align: "top" },
      { id: "rel", x: 436, y: 196, label: "PR #184 SWR fix", sub: "1-hop · verified", kind: "active", align: "bottom" },
      { id: "old", x: 248, y: 244, label: "PG pool saturation", sub: "superseded Dec 5", kind: "superseded", align: "bottom" },
      { id: "a1", x: 144, y: 58, label: "clerk-oauth", kind: "ambient", align: "top" },
      { id: "a2", x: 102, y: 264, label: "p99-alerts", kind: "ambient", align: "bottom" },
      { id: "a3", x: 504, y: 142, label: "auth.ts", kind: "ambient", align: "bottom" },
    ],
    edges: [
      { from: "q", to: "hub", kind: "active" },
      { from: "hub", to: "src", kind: "active", label: "cites" },
      { from: "hub", to: "rel", kind: "active", label: "resolved_by" },
      { from: "hub", to: "old", kind: "superseded", label: "supersedes" },
      { from: "a1", to: "hub", kind: "ambient" },
      { from: "a2", to: "hub", kind: "ambient" },
      { from: "rel", to: "a3", kind: "ambient" },
    ],
  },
  {
    id: "drift",
    query: "What drifted overnight?",
    shortLabel: "Overnight drift",
    caller: "codex",
    tool: "trove.briefing",
    vitality: "contested",
    activeTitle: "1 contradiction detected · 2 fading notes surfaced",
    activeBody:
      "Cursor saved 'deploy freeze starts Thu 18:00 UTC' in ops-sync, conflicting with the Nov 19 release rule. Briefing compiled automatically at 04:00 UTC.",
    citation: "ops-sync-dec-11.md · span 6",
    writtenBy: "Vitality worker · 04:00 UTC",
    supersededLabel: "Contested prior rule",
    supersededDate: "flagged Dec 11",
    supersededBody: "Production deploys allowed any weekday before Friday noon UTC.",
    supersededNote: "Awaiting confirmation · 1-click supersede",
    telemetry: {
      mode: "briefing + lint",
      latency: "18ms",
      tokens: 295,
      budget: 1200,
      hops: "1 contested · $0 idle",
    },
    nodes: [
      { id: "q", x: 96, y: 160, label: "briefing", sub: "04:00 UTC", kind: "query", align: "bottom" },
      { id: "hub", x: 256, y: 112, label: "Thu 18:00 freeze", sub: "new · ops-sync", kind: "active", align: "top" },
      { id: "src", x: 438, y: 92, label: "ops-sync-dec-11", sub: "span 6 · cited", kind: "source", align: "top" },
      { id: "rel", x: 428, y: 196, label: "brief://releases", sub: "rebuilt · 14ms", kind: "active", align: "bottom" },
      { id: "old", x: 256, y: 242, label: "Fri noon cutoff", sub: "contested · Nov 19", kind: "superseded", align: "bottom" },
      { id: "a1", x: 146, y: 60, label: "vitality-lint", kind: "ambient", align: "top" },
      { id: "a2", x: 96, y: 262, label: "fading (2)", kind: "ambient", align: "bottom" },
      { id: "a3", x: 500, y: 144, label: "runbook.md", kind: "ambient", align: "bottom" },
    ],
    edges: [
      { from: "q", to: "hub", kind: "active" },
      { from: "hub", to: "src", kind: "active", label: "cites" },
      { from: "hub", to: "rel", kind: "active", label: "updates" },
      { from: "hub", to: "old", kind: "superseded", label: "conflicts_with" },
      { from: "a1", to: "hub", kind: "ambient" },
      { from: "a2", to: "old", kind: "ambient" },
      { from: "rel", to: "a3", kind: "ambient" },
    ],
  },
];

function nodeById(nodes: GraphNode[], id: string): GraphNode {
  return nodes.find((n) => n.id === id) ?? nodes[0];
}

export function HeroStage() {
  const reduceMotion = useReducedMotion();
  const [activeIndex, setActiveIndex] = useState(0);
  const [autoCycle, setAutoCycle] = useState(true);
  const scenario = SCENARIOS[activeIndex];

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

  const budgetPct = Math.min(100, Math.round((scenario.telemetry.tokens / scenario.telemetry.budget) * 100));

  return (
    <div className="specular-edge overflow-hidden rounded-[14px] border border-[var(--border)] bg-[#0b0e14] shadow-[0_32px_90px_-42px_rgba(0,0,0,0.95)]">
      {/* Top telemetry bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[#0d1016] px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2.5">
          <span className="live-beacon size-2 rounded-full bg-[var(--signal)]" aria-hidden />
          <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-foreground/90">
            Live Memory Core
          </span>
          <span className="hidden text-[var(--border)] sm:inline" aria-hidden>
            /
          </span>
          <span className="hidden font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground sm:inline">
            Interactive preview · sample graph
          </span>
        </div>

        <div className="flex items-center gap-3">
          <span className="font-mono text-[11px] text-muted-foreground sm:hidden">Sample preview</span>
          <button
            type="button"
            onClick={() => setAutoCycle((prev) => !prev)}
            aria-label={autoCycle && !reduceMotion ? "Pause auto-cycle" : "Play auto-cycle"}
            className="inline-flex h-6 items-center gap-1.5 rounded border border-[var(--border)] bg-[#080a0f] px-2 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground transition-colors hover:border-[var(--signal)]/50 hover:text-foreground"
          >
            {autoCycle && !reduceMotion ? <Pause className="size-2.5" aria-hidden /> : <Play className="size-2.5" aria-hidden />}
            {autoCycle && !reduceMotion ? "Auto" : "Paused"}
          </button>
        </div>
      </div>

      {/* Query selector pills */}
      <div
        role="tablist"
        aria-label="Sample agent memory queries"
        className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[#090c11] px-4 py-3 sm:px-5"
      >
        <span className="mr-1 font-mono text-[10.5px] uppercase tracking-[0.12em] text-muted-foreground">
          Query
        </span>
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
              className={`group relative rounded-md border px-3 py-1.5 text-left text-[12.5px] transition-colors ${
                selected
                  ? "border-[var(--signal)]/55 bg-[var(--signal)]/12 text-foreground"
                  : "border-[var(--border)] bg-[#0d1016] text-muted-foreground hover:border-foreground/25 hover:text-foreground"
              }`}
            >
              <span className="font-mono text-[11px] text-[var(--signal)] opacity-80 mr-1.5">
                0{index + 1}
              </span>
              <span>“{item.query}”</span>
            </button>
          );
        })}
      </div>

      {/* Main split: Constellation SVG + Live MCP Recall Receipt */}
      <div
        id={`hero-panel-${scenario.id}`}
        role="tabpanel"
        aria-labelledby={`hero-tab-${scenario.id}`}
        className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.28fr)_minmax(0,1fr)]"
      >
        {/* Left: Geometric SVG Constellation Graph */}
        <div className="constellation-field relative flex flex-col justify-between border-b border-[var(--border)] p-4 sm:p-5 lg:border-b-0 lg:border-r">
          <div className="flex items-center justify-between text-[11px] font-mono text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <GitBranch className="size-3.5 text-[var(--signal)]" aria-hidden />
              <span>graph traversal · {scenario.telemetry.hops}</span>
            </span>
            <span className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-[var(--signal)]" aria-hidden />
                live
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-[var(--ash)]" aria-hidden />
                superseded
              </span>
            </span>
          </div>

          <div className="relative my-2 w-full">
            <svg
              viewBox="0 0 560 310"
              role="img"
              aria-label={`Memory graph traversal for query: ${scenario.query}`}
              className="h-auto w-full select-none overflow-visible"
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

              {/* Subtle geometric constellation rings centered near the active hub */}
              <g opacity="0.25" stroke="#1d222b" fill="none" strokeWidth="1">
                <circle cx="256" cy="140" r="68" strokeDasharray="2 5" />
                <circle cx="256" cy="140" r="132" strokeDasharray="2 7" />
                <circle cx="256" cy="140" r="196" strokeDasharray="1 9" />
              </g>

              {/* Edges */}
              {scenario.edges.map((edge) => {
                const a = nodeById(scenario.nodes, edge.from);
                const b = nodeById(scenario.nodes, edge.to);
                const mx = (a.x + b.x) / 2;
                const my = (a.y + b.y) / 2;

                if (edge.kind === "ambient") {
                  return (
                    <line
                      key={`${scenario.id}-${edge.from}-${edge.to}`}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke="#1d222b"
                      strokeWidth="1"
                    />
                  );
                }

                if (edge.kind === "superseded") {
                  return (
                    <g key={`${scenario.id}-${edge.from}-${edge.to}`}>
                      <line
                        x1={a.x}
                        y1={a.y}
                        x2={b.x}
                        y2={b.y}
                        stroke="#e3a15f"
                        strokeOpacity="0.5"
                        strokeWidth="1.25"
                        strokeDasharray="4 4"
                      />
                      {edge.label ? (
                        <g transform={`translate(${mx + 38}, ${my + 4})`}>
                          <rect x="-36" y="-9" width="72" height="17" rx="3" fill="#0b0e14" stroke="#e3a15f" strokeOpacity="0.35" />
                          <text
                            textAnchor="middle"
                            y="3"
                            fill="#e3a15f"
                            fontSize="9.5"
                            fontFamily="var(--font-mono)"
                          >
                            {edge.label}
                          </text>
                        </g>
                      ) : null}
                    </g>
                  );
                }

                return (
                  <g key={`${scenario.id}-${edge.from}-${edge.to}`}>
                    {/* Base subtle emerald line */}
                    <line
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke="#10b981"
                      strokeOpacity="0.28"
                      strokeWidth="2"
                    />
                    {/* Animated flowing traversal pulse */}
                    <line
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke="#34d399"
                      strokeWidth="1.75"
                      className="svg-flow-edge"
                    />
                    {edge.label ? (
                      <g transform={`translate(${mx}, ${my - 10})`}>
                        <rect x="-26" y="-9" width="52" height="16" rx="3" fill="#06070a" stroke="#10b981" strokeOpacity="0.35" />
                        <text
                          textAnchor="middle"
                          y="2.5"
                          fill="#a7f3d0"
                          fontSize="9"
                          fontFamily="var(--font-mono)"
                        >
                          {edge.label}
                        </text>
                      </g>
                    ) : null}
                  </g>
                );
              })}

              {/* Nodes */}
              {scenario.nodes.map((node) => {
                const labelY = node.align === "top" ? node.y - 22 : node.y + 24;
                const subY = node.align === "top" ? node.y - 10 : node.y + 36;

                if (node.kind === "ambient") {
                  return (
                    <g key={`${scenario.id}-${node.id}`} opacity="0.58">
                      <circle cx={node.x} cy={node.y} r="3.5" fill="#151b24" stroke="#36404f" strokeWidth="1.2" />
                      <text
                        x={node.x}
                        y={node.align === "top" ? node.y - 9 : node.y + 16}
                        textAnchor="middle"
                        fill="#6f7682"
                        fontSize="9.5"
                        fontFamily="var(--font-mono)"
                      >
                        {node.label}
                      </text>
                    </g>
                  );
                }

                if (node.kind === "superseded") {
                  return (
                    <g key={`${scenario.id}-${node.id}`}>
                      <circle cx={node.x} cy={node.y} r="28" fill="url(#trove-am-glow)" />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r="9"
                        fill="#0b0e14"
                        stroke="#e3a15f"
                        strokeWidth="1.5"
                        strokeDasharray="3 2"
                      />
                      <circle cx={node.x} cy={node.y} r="3" fill="#e3a15f" />
                      <text
                        x={node.x}
                        y={labelY}
                        textAnchor="middle"
                        fill="#8e939b"
                        fontSize="11"
                        fontFamily="var(--font-mono)"
                        textDecoration="line-through"
                      >
                        {node.label}
                      </text>
                      {node.sub ? (
                        <text
                          x={node.x}
                          y={subY}
                          textAnchor="middle"
                          fill="#e3a15f"
                          fontSize="9.5"
                          fontFamily="var(--font-mono)"
                        >
                          {node.sub}
                        </text>
                      ) : null}
                    </g>
                  );
                }

                if (node.kind === "source") {
                  return (
                    <g key={`${scenario.id}-${node.id}`}>
                      <circle cx={node.x} cy={node.y} r="28" fill="url(#trove-em-glow)" />
                      <rect
                        x={node.x - 8}
                        y={node.y - 8}
                        width="16"
                        height="16"
                        rx="3"
                        fill="#0b1512"
                        stroke="#10b981"
                        strokeWidth="1.5"
                      />
                      <rect x={node.x - 3} y={node.y - 3} width="6" height="6" rx="1" fill="#34d399" />
                      <text
                        x={node.x}
                        y={labelY}
                        textAnchor="middle"
                        fill="#f2f1ec"
                        fontSize="11"
                        fontFamily="var(--font-mono)"
                        fontWeight="500"
                      >
                        {node.label}
                      </text>
                      {node.sub ? (
                        <text
                          x={node.x}
                          y={subY}
                          textAnchor="middle"
                          fill="#34d399"
                          fontSize="9.5"
                          fontFamily="var(--font-mono)"
                        >
                          {node.sub}
                        </text>
                      ) : null}
                    </g>
                  );
                }

                if (node.kind === "query") {
                  return (
                    <g key={`${scenario.id}-${node.id}`}>
                      <polygon
                        points={`${node.x},${node.y - 11} ${node.x + 11},${node.y} ${node.x},${node.y + 11} ${node.x - 11},${node.y}`}
                        fill="#0d1016"
                        stroke="#f2f1ec"
                        strokeOpacity="0.85"
                        strokeWidth="1.5"
                      />
                      <circle cx={node.x} cy={node.y} r="3" fill="#10b981" />
                      <text
                        x={node.x}
                        y={labelY}
                        textAnchor="middle"
                        fill="#f2f1ec"
                        fontSize="11"
                        fontFamily="var(--font-mono)"
                      >
                        {node.label}
                      </text>
                      {node.sub ? (
                        <text
                          x={node.x}
                          y={subY}
                          textAnchor="middle"
                          fill="#8e939b"
                          fontSize="9.5"
                          fontFamily="var(--font-mono)"
                        >
                          {node.sub}
                        </text>
                      ) : null}
                    </g>
                  );
                }

                // Active belief / hub node
                return (
                  <g key={`${scenario.id}-${node.id}`}>
                    <circle cx={node.x} cy={node.y} r="36" fill="url(#trove-em-glow)" />
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r="11"
                      fill="none"
                      stroke="#10b981"
                      strokeOpacity="0.65"
                      strokeWidth="1.2"
                      className="svg-pulse-ring"
                    />
                    <circle cx={node.x} cy={node.y} r="10" fill="#071912" stroke="#10b981" strokeWidth="1.8" />
                    <circle cx={node.x} cy={node.y} r="4" fill="#34d399" />
                    <text
                      x={node.x}
                      y={labelY}
                      textAnchor="middle"
                      fill="#f2f1ec"
                      fontSize="11.5"
                      fontFamily="var(--font-mono)"
                      fontWeight="500"
                    >
                      {node.label}
                    </text>
                    {node.sub ? (
                      <text
                        x={node.x}
                        y={subY}
                        textAnchor="middle"
                        fill="#34d399"
                        fontSize="9.5"
                        fontFamily="var(--font-mono)"
                      >
                        {node.sub}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </svg>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/80 pt-3 font-mono text-[11px] text-muted-foreground">
            <span>ACT-R activation + pgvector HNSW</span>
            <span className="tnum text-foreground/80">asOf: now (live)</span>
          </div>
        </div>

        {/* Right: Live MCP Recall Receipt */}
        <div className="flex flex-col justify-between bg-[#0d1016] p-4 sm:p-5">
          <div>
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
              <div className="flex items-center gap-2 font-mono text-[11.5px]">
                <span className="rounded bg-[#141922] px-2 py-0.5 text-foreground/90">{scenario.caller}</span>
                <span className="text-muted-foreground">→</span>
                <span className="text-[var(--signal)]">{scenario.tool}</span>
              </div>
              <span
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.08em] ${
                  scenario.vitality === "contested"
                    ? "border-[var(--ash)]/40 bg-[var(--ash)]/10 text-[var(--ash)]"
                    : "border-[var(--signal)]/35 bg-[var(--signal)]/10 text-[var(--signal-strong)]"
                }`}
              >
                <Sparkles className="size-2.5" aria-hidden />
                {scenario.vitality}
              </span>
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
                <div className="rounded-lg border border-[var(--signal)]/30 bg-[#091210] p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--signal)]">
                      <span className="size-1.5 rounded-full bg-[var(--signal)]" aria-hidden />
                      Active cited belief
                    </span>
                    <span className="inline-flex items-center gap-1 rounded border border-[var(--signal)]/30 bg-[var(--signal)]/10 px-2 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
                      <FileText className="size-3" aria-hidden />
                      {scenario.citation}
                    </span>
                  </div>
                  <p className="mt-2 font-display text-[15px] font-medium leading-snug text-foreground">
                    {scenario.activeTitle}
                  </p>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
                    {scenario.activeBody}
                  </p>
                  <p className="mt-2.5 font-mono text-[10.5px] text-muted-foreground/85">
                    Written by {scenario.writtenBy}
                  </p>
                </div>

                {/* Superseded prior belief */}
                <div className="rounded-lg border border-[var(--ash)]/28 bg-[#120f0b] p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--ash)]">
                      <span className="size-1.5 rounded-full bg-[var(--ash)]" aria-hidden />
                      {scenario.supersededLabel}
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--ash)]/90">
                      <Clock className="size-3" aria-hidden />
                      {scenario.supersededDate}
                    </span>
                  </div>
                  <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground line-through decoration-[var(--ash)]/70">
                    {scenario.supersededBody}
                  </p>
                  <p className="mt-2 font-mono text-[10.5px] text-[var(--ash)]/80">
                    {scenario.supersededNote}
                  </p>
                </div>
              </motion.div>
            </AnimatePresence>
          </div>

          {/* Traversal Telemetry Bar */}
          <div className="mt-4 rounded-lg border border-[var(--border)] bg-[#080a0f] px-3.5 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] tnum">
              <span className="text-foreground/90">
                {scenario.telemetry.mode} · <span className="text-[var(--signal)]">{scenario.telemetry.latency}</span> ·{" "}
                {scenario.telemetry.tokens} tokens
              </span>
              <span className="text-muted-foreground">
                budget {budgetPct}%
              </span>
            </div>
            <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-[#151a23]">
              <div
                className="h-full rounded-full bg-[var(--signal)] transition-[width] duration-300"
                style={{ width: `${budgetPct}%` }}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
