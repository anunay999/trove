import { type KeyboardEvent, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Check,
  Clock,
  FileText,
  Network,
  Radio,
  Sparkles,
  Zap,
} from "lucide-react";
import { playTick } from "@/components/bencho/sounds";
import "./landing.css";

type CapabilityId = "shared" | "citations" | "timetravel" | "vitality" | "briefs" | "pulse";

type Capability = {
  id: CapabilityId;
  index: string;
  title: string;
  summary: string;
  tag: string;
};

const CAPABILITIES: readonly Capability[] = [
  {
    id: "shared",
    index: "01",
    title: "Shared MCP Memory",
    summary: "Claude Code writes a decision; Cursor and Codex recall it immediately over Streamable HTTP MCP.",
    tag: "Streamable HTTP · OAuth 2.1",
  },
  {
    id: "citations",
    index: "02",
    title: "Source Citations & Receipts",
    summary: "Every fact carries exact span provenance — or is visibly tagged as inference. Zero black-box claims.",
    tag: "Span-level provenance",
  },
  {
    id: "timetravel",
    index: "03",
    title: "Bitemporal Time Travel (asOf)",
    summary: "Beliefs are superseded with timestamps, never erased. Ask what your agents believed on any date.",
    tag: "Validity intervals",
  },
  {
    id: "vitality",
    index: "04",
    title: "Living Vitality & Morning Briefings",
    summary: "Automatic thriving, steady, fading, and contested states plus overnight briefings at $0 idle cost.",
    tag: "Self-healing graph",
  },
  {
    id: "briefs",
    index: "05",
    title: "Living Topic Briefs",
    summary: "Event-invalidated, 100%-cited Markdown briefs compiled per hub and served in under 20ms.",
    tag: "trove://brief/<topic>",
  },
  {
    id: "pulse",
    index: "06",
    title: "Live 3D Agent Pulse",
    summary: "Real-time SSE stream lights up the 3D graph as connected agents recall, traverse, and bloom new memories.",
    tag: "Server-Sent Events",
  },
];

const EASE = [0.22, 1, 0.36, 1] as const;

function SharedMemoryPreview() {
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-lg border border-[var(--signal)]/35 bg-[#08120e] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
          <span className="inline-flex items-center gap-2 text-[var(--signal)]">
            <span className="size-2 rounded-full bg-[var(--signal)]" aria-hidden />
            Claude Code · trove.remember()
          </span>
          <span className="text-muted-foreground tnum">09:14:02 UTC · 28ms</span>
        </div>
        <p className="mt-2.5 text-[13.5px] leading-relaxed text-foreground">
          “All billing webhooks validate <code className="rounded bg-[#111920] px-1.5 py-0.5 font-mono text-[12px] text-[var(--signal-strong)]">X-Dodo-Signature</code> before mutating plan state.”
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-muted-foreground">
          <span className="rounded border border-[var(--border)] bg-[#0b0e14] px-2 py-0.5 text-foreground/80">
            node #n_8412
          </span>
          <span className="rounded border border-[var(--signal)]/30 bg-[var(--signal)]/10 px-2 py-0.5 text-[var(--signal-strong)]">
            cites: billing-spec.md · span 7
          </span>
        </div>
      </div>

      {/* Sync bridge indicator */}
      <div className="flex items-center gap-3 px-2 font-mono text-[10.5px] uppercase tracking-[0.12em] text-muted-foreground">
        <span className="h-px flex-1 bg-[var(--border)]" />
        <span className="inline-flex items-center gap-1.5 text-[var(--signal)]">
          <Network className="size-3.5" aria-hidden />
          committed to shared graph · https://mytrove.in/mcp
        </span>
        <span className="h-px flex-1 bg-[var(--border)]" />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {[
          {
            client: "Cursor",
            time: "09:14:19 UTC · 31ms",
            query: 'recall("webhook verification")',
            status: "Matched #n_8412 · cited",
          },
          {
            client: "Codex",
            time: "11:42:08 UTC · 26ms",
            query: 'recall("billing webhook rules")',
            status: "Matched #n_8412 · cited",
          },
        ].map((item) => (
          <div key={item.client} className="rounded-lg border border-[var(--border)] bg-[#090c11] p-3.5">
            <div className="flex items-center justify-between font-mono text-[11px]">
              <span className="font-medium text-foreground">{item.client}</span>
              <span className="tnum text-[var(--signal)]">{item.time.split("·")[1]?.trim()}</span>
            </div>
            <p className="mt-2 font-mono text-[11.5px] text-muted-foreground">{item.query}</p>
            <div className="mt-3 inline-flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
              <Check className="size-3 text-[var(--signal)]" aria-hidden />
              {item.status}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function CitationsPreview() {
  return (
    <div className="flex flex-col gap-3.5">
      {/* Grounded fact */}
      <div className="rounded-lg border border-[var(--signal)]/35 bg-[#08120e] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--signal)]">
            <Check className="size-3.5" aria-hidden />
            Cited fact · verified receipt
          </span>
          <span className="inline-flex items-center gap-1 rounded border border-[var(--signal)]/30 bg-[var(--signal)]/10 px-2 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
            <FileText className="size-3" aria-hidden />
            pricing-notes.md · L42–L45
          </span>
        </div>
        <p className="mt-2 text-[14px] font-medium text-foreground">
          Founding members keep Pro free until March 31, 2027, then $10/month.
        </p>
        <div className="mt-3 rounded border border-[var(--border)] bg-[#06070a] p-3 font-mono text-[11.5px] leading-relaxed text-muted-foreground">
          <div className="flex gap-3">
            <span className="select-none text-muted-foreground/45 tnum">42</span>
            <span className="text-foreground/90">
              <mark className="rounded-sm bg-[var(--signal)]/20 px-1 text-[var(--signal-strong)]">
                Founding users who signed up before paid launch receive a
              </mark>
            </span>
          </div>
          <div className="flex gap-3">
            <span className="select-none text-muted-foreground/45 tnum">43</span>
            <span className="text-foreground/90">
              <mark className="rounded-sm bg-[var(--signal)]/20 px-1 text-[var(--signal-strong)]">
                Pro grant through 2027-03-31, renewing at $10/mo thereafter.
              </mark>
            </span>
          </div>
        </div>
      </div>

      {/* Unsourced inference flagged */}
      <div className="rounded-lg border border-[var(--ash)]/35 bg-[#120f0a] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--ash)]">
            <AlertTriangle className="size-3.5" aria-hidden />
            Agent inference · no source span
          </span>
          <span className="rounded border border-[var(--ash)]/35 bg-[var(--ash)]/10 px-2 py-0.5 font-mono text-[10.5px] text-[var(--ash)]">
            flagged by linter
          </span>
        </div>
        <p className="mt-2 text-[13.5px] text-foreground/85">
          “Enterprise tier likely requires SOC 2 Type II before Q4.”
        </p>
        <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
          Never masquerades as a verified fact. Attach a source span or retire it in one click.
        </p>
      </div>
    </div>
  );
}

function TimeTravelPreview() {
  const [era, setEra] = useState<"now" | "past">("now");

  return (
    <div className="flex flex-col gap-4">
      {/* Interactive asOf toggle */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[#090c11] p-2.5">
        <div className="flex items-center gap-2 pl-1.5 font-mono text-[11.5px] text-muted-foreground">
          <Clock className="size-3.5 text-[var(--signal)]" aria-hidden />
          <span>asOf =</span>
          <span className="text-foreground tnum">
            {era === "now" ? "2026-12-11 (Now)" : "2026-03-02 (Before Mar 3)"}
          </span>
        </div>
        <div role="group" aria-label="Time travel snapshot" className="inline-flex rounded-md border border-[var(--border)] bg-[#06070a] p-0.5">
          <button
            type="button"
            aria-pressed={era === "now"}
            onClick={() => {
              setEra("now");
              playTick(0.6);
            }}
            className={`rounded px-3 py-1 font-mono text-[11px] transition-colors ${
              era === "now"
                ? "bg-[var(--signal)] font-medium text-[#06070a]"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Now
          </button>
          <button
            type="button"
            aria-pressed={era === "past"}
            onClick={() => {
              setEra("past");
              playTick(0.6);
            }}
            className={`rounded px-3 py-1 font-mono text-[11px] transition-colors ${
              era === "past"
                ? "bg-[var(--ash)] font-medium text-[#06070a]"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Before Mar 3
          </button>
        </div>
      </div>

      {/* Returned snapshot */}
      {era === "now" ? (
        <div className="rounded-lg border border-[var(--signal)]/35 bg-[#08120e] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px]">
            <span className="uppercase tracking-[0.11em] text-[var(--signal)]">Active belief · valid_to: ∞</span>
            <span className="tnum text-muted-foreground">valid_from: 2026-03-03</span>
          </div>
          <p className="mt-2 font-display text-[16px] font-medium text-foreground">
            Embeddings run on halfvec(1536) with partial HNSW indexes per scope.
          </p>
          <p className="mt-1.5 text-[13px] text-muted-foreground">
            Cut index memory by 52% and kept p95 hybrid recall under 45ms on single-node Postgres.
          </p>
          <div className="mt-3.5 rounded border border-[var(--ash)]/25 bg-[#120f0b] px-3 py-2 font-mono text-[11px] text-muted-foreground">
            <span className="text-[var(--ash)]">superseded:</span>{" "}
            <span className="line-through">Full float32 vector(1536) with IVFFlat index</span> (retired Mar 3)
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-[var(--ash)]/40 bg-[#120f0b] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px]">
            <span className="uppercase tracking-[0.11em] text-[var(--ash)]">Historical belief · asOf 2026-03-02</span>
            <span className="tnum text-muted-foreground">valid: Jan 14 → Mar 3</span>
          </div>
          <p className="mt-2 font-display text-[16px] font-medium text-foreground">
            Embeddings run on float32 vector(1536) with an IVFFlat index.
          </p>
          <p className="mt-1.5 text-[13px] text-muted-foreground">
            Initial pgvector layout before the halfvec migration. Exact historical state preserved for audits and debugging.
          </p>
          <div className="mt-3.5 rounded border border-[var(--border)] bg-[#090c11] px-3 py-2 font-mono text-[11px] text-muted-foreground">
            <span className="text-[var(--signal)]">later superseded on Mar 3</span> → halfvec(1536) partial HNSW
          </div>
        </div>
      )}

      <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground">
        <span>Query: trove.read(&quot;vector-index-policy&quot;, {"{"} asOf {"}"})</span>
        <span className="tnum text-foreground/80">0 rows overwritten</span>
      </div>
    </div>
  );
}

function VitalityBriefingPreview() {
  const states = [
    { name: "Billing & Stripe/Dodo rules", state: "thriving", score: 94, tone: "emerald" },
    { name: "MCP OAuth 2.1 flow", state: "steady", score: 78, tone: "emerald" },
    { name: "Staging deploy checklist", state: "fading", score: 34, tone: "muted" },
    { name: "Friday release freeze rule", state: "contested", score: 52, tone: "amber" },
  ] as const;

  return (
    <div className="flex flex-col gap-3.5">
      <div className="grid gap-2 sm:grid-cols-2">
        {states.map((item) => (
          <div key={item.name} className="rounded-lg border border-[var(--border)] bg-[#090c11] p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[12.5px] font-medium text-foreground">{item.name}</span>
              <span
                className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] ${
                  item.tone === "amber"
                    ? "bg-[var(--ash)]/15 text-[var(--ash)]"
                    : item.tone === "emerald"
                      ? "bg-[var(--signal)]/15 text-[var(--signal-strong)]"
                      : "bg-[#1a202c] text-muted-foreground"
                }`}
              >
                {item.state}
              </span>
            </div>
            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#141922]">
              <div
                className={`h-full rounded-full ${
                  item.tone === "amber"
                    ? "bg-[var(--ash)]"
                    : item.tone === "emerald"
                      ? "bg-[var(--signal)]"
                      : "bg-muted-foreground/50"
                }`}
                style={{ width: `${item.score}%` }}
              />
            </div>
          </div>
        ))}
      </div>

      {/* Morning Briefing card */}
      <div className="rounded-lg border border-[var(--border)] bg-[#080a0f] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5 font-mono text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <Sparkles className="size-3.5 text-[var(--signal)]" aria-hidden />
            Morning Briefing · 04:00 UTC
          </span>
          <span className="tnum text-[var(--signal)]">idle cost: $0.00</span>
        </div>
        <ul className="mt-3 flex flex-col gap-2 text-[12.5px] text-muted-foreground">
          <li className="flex items-start gap-2">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--ash)]" aria-hidden />
            <span>
              <strong className="font-medium text-foreground">1 contradiction</strong> between{" "}
              <code className="font-mono text-[11.5px] text-[var(--ash)]">ops-sync-dec-11</code> and{" "}
              <code className="font-mono text-[11.5px]">release-policy</code>.
            </span>
          </li>
          <li className="flex items-start gap-2">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--signal)]" aria-hidden />
            <span>
              <strong className="font-medium text-foreground">2 fading notes</strong> untouched for 45+ days queued for verify-or-retire.
            </span>
          </li>
        </ul>
      </div>
    </div>
  );
}

function TopicBriefsPreview() {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[#080a0f] px-3.5 py-2.5 font-mono text-[11px]">
        <span className="inline-flex items-center gap-1.5 text-[var(--signal-strong)]">
          <BookOpen className="size-3.5 text-[var(--signal)]" aria-hidden />
          trove://brief/billing-architecture
        </span>
        <span className="tnum text-muted-foreground">
          cache hit · <span className="text-[var(--signal)]">14ms</span> · 100% cited
        </span>
      </div>

      <div className="rounded-lg border border-[var(--border)] bg-[#090c11] p-4 font-sans text-[13px] leading-relaxed text-foreground/90">
        <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-muted-foreground">
          # Billing architecture · compiled hub brief
        </p>
        <p className="mt-2.5 text-foreground/90">
          Hosted Trove runs two plans (<strong className="font-medium text-foreground">Free $0</strong> and{" "}
          <strong className="font-medium text-foreground">Pro $15/mo or $144/yr</strong>) alongside unlimited AGPL-3.0 self-hosting{" "}
          <span className="inline-flex rounded bg-[var(--signal)]/15 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
            [1]
          </span>
          . Plan enforcement reads <code className="font-mono text-[11.5px] text-foreground">src/billing.ts</code> with DB overrides for live adjustments{" "}
          <span className="inline-flex rounded bg-[var(--signal)]/15 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
            [2]
          </span>
          . Grace periods keep agents connected through failed renewals until period end{" "}
          <span className="inline-flex rounded bg-[var(--signal)]/15 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
            [3]
          </span>
          .
        </p>
        <div className="mt-3.5 flex flex-wrap gap-2 border-t border-[var(--border)] pt-3 font-mono text-[10.5px] text-muted-foreground">
          <span>[1] pricing-notes.md#s14</span>
          <span>·</span>
          <span>[2] billing.ts#L64</span>
          <span>·</span>
          <span>[3] dodo-grace-spec.md#s4</span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Zap className="size-3 text-[var(--signal)]" aria-hidden />
          Event-invalidated on remember #842 (rebuilt once, read everywhere)
        </span>
      </div>
    </div>
  );
}

function LivePulsePreview() {
  const [pulseCount, setPulseCount] = useState(1);

  const events = [
    { id: 1, type: "recall", agent: "claude-code", target: "billing-architecture", ms: "38ms" },
    { id: 2, type: "traverse", agent: "cursor", target: "auth-jwks → PR #184", ms: "19ms" },
    { id: 3, type: "bloom", agent: "codex", target: "new note: release-freeze", ms: "44ms" },
  ];

  return (
    <div className="flex flex-col gap-3.5">
      <div className="constellation-field relative overflow-hidden rounded-lg border border-[var(--border)] p-3">
        <div className="flex items-center justify-between font-mono text-[10.5px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 text-[var(--signal)]">
            <Radio className="size-3.5" aria-hidden />
            SSE /v1/events · live 3D projection
          </span>
          <button
            type="button"
            onClick={() => {
              setPulseCount((c) => c + 1);
              playTick(0.7);
            }}
            className="rounded border border-[var(--signal)]/40 bg-[var(--signal)]/12 px-2 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)] transition-colors hover:bg-[var(--signal)]/20"
          >
            Trigger pulse #{pulseCount}
          </button>
        </div>

        <svg viewBox="0 0 460 156" className="mt-2 h-auto w-full select-none" role="img" aria-label="3D graph live pulse preview">
          {/* Orthographic 3D isometric lattice */}
          <g stroke="#1d222b" strokeWidth="1" fill="none" opacity="0.75">
            <polygon points="230,18 390,64 230,118 70,64" />
            <polygon points="230,44 352,79 230,122 108,79" strokeDasharray="3 4" />
            <line x1="230" y1="18" x2="230" y2="140" strokeDasharray="2 4" />
            <line x1="70" y1="64" x2="390" y2="64" strokeDasharray="2 5" />
          </g>

          {/* Active traversal rays */}
          <g>
            <line x1="142" y1="68" x2="230" y2="74" stroke="#10b981" strokeWidth="1.6" className="svg-flow-edge" />
            <line x1="230" y1="74" x2="328" y2="54" stroke="#10b981" strokeWidth="1.6" className="svg-flow-edge" />
            <line x1="230" y1="74" x2="296" y2="108" stroke="#e3a15f" strokeOpacity="0.65" strokeWidth="1.2" strokeDasharray="3 3" />
          </g>

          {/* Pulsing focal hub (re-keys on manual trigger) */}
          <g key={pulseCount}>
            <circle cx="230" cy="74" r="14" fill="none" stroke="#10b981" strokeOpacity="0.65" strokeWidth="1.2" className="svg-pulse-ring" />
            <circle cx="230" cy="74" r="7" fill="#071912" stroke="#10b981" strokeWidth="1.8" />
            <circle cx="230" cy="74" r="2.8" fill="#34d399" />
          </g>

          {/* Connected nodes */}
          <circle cx="142" cy="68" r="5" fill="#0d1016" stroke="#34d399" strokeWidth="1.5" />
          <circle cx="328" cy="54" r="5" fill="#0d1016" stroke="#34d399" strokeWidth="1.5" />
          <circle cx="296" cy="108" r="4.5" fill="#0d1016" stroke="#e3a15f" strokeWidth="1.5" />
          <circle cx="174" cy="104" r="3" fill="#2c3543" />
          <circle cx="268" cy="38" r="3" fill="#2c3543" />
        </svg>
      </div>

      {/* Live SSE event rows */}
      <div className="flex flex-col divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[#090c11] font-mono text-[11px]">
        {events.map((ev) => (
          <div key={ev.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="flex items-center gap-2">
              <Activity className="size-3 text-[var(--signal)]" aria-hidden />
              <span className="text-[var(--signal-strong)]">{ev.type}</span>
              <span className="text-muted-foreground">{ev.agent}</span>
              <span className="text-foreground/85">{ev.target}</span>
            </div>
            <span className="tnum text-muted-foreground">{ev.ms}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function FeatureShowcase() {
  const reduceMotion = useReducedMotion();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const active = CAPABILITIES[selectedIndex];

  const select = (index: number) => {
    setSelectedIndex(index);
    playTick(0.6);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      select((index + 1) % CAPABILITIES.length);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      select((index - 1 + CAPABILITIES.length) % CAPABILITIES.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      select(0);
    } else if (event.key === "End") {
      event.preventDefault();
      select(CAPABILITIES.length - 1);
    }
  };

  return (
    <section id="features" aria-labelledby="features-heading" className="border-t border-[var(--border)] bg-[#06070a]">
      <div className="mx-auto w-full max-w-7xl px-6 py-24 md:py-28 2xl:max-w-[88rem]">
        <header className="max-w-2xl">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--signal)]">
            Capabilities
          </p>
          <h2
            id="features-heading"
            className="mt-3 text-balance text-[clamp(1.85rem,3.6vw,2.75rem)] font-medium leading-[1.06] tracking-[-0.035em]"
          >
            Memory engineered to stay true as your codebase moves.
          </h2>
          <p className="mt-4 text-pretty text-[16.5px] leading-relaxed text-muted-foreground">
            Every primitive exists to solve one real failure mode of agent memory: silos, hallucinations, silent drift, and token bloat.
          </p>
        </header>

        {/* Profound / Greptile-inspired 2-column continuous hairline stage */}
        <div className="mt-12 overflow-hidden rounded-[14px] border border-[var(--border)] bg-[#0b0e14] lg:grid lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]">
          {/* Left column: selectable capability tabs */}
          <div
            role="tablist"
            aria-label="Trove capabilities"
            className="flex flex-col divide-y divide-[var(--border)] border-b border-[var(--border)] lg:border-b-0 lg:border-r"
          >
            {CAPABILITIES.map((cap, index) => {
              const isSelected = index === selectedIndex;
              return (
                <button
                  key={cap.id}
                  id={`cap-tab-${cap.id}`}
                  role="tab"
                  type="button"
                  aria-selected={isSelected}
                  aria-controls={`cap-panel-${cap.id}`}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => select(index)}
                  onKeyDown={(e) => handleKeyDown(e, index)}
                  className={`group relative flex flex-col gap-1.5 px-5 py-4 text-left transition-colors sm:px-6 sm:py-5 ${
                    isSelected ? "bg-[#0f141c]" : "bg-transparent hover:bg-[#0d1118]"
                  }`}
                >
                  {/* Emerald active left accent hairline */}
                  <span
                    aria-hidden
                    className={`absolute inset-y-0 left-0 w-[2px] transition-opacity ${
                      isSelected ? "bg-[var(--signal)] opacity-100" : "bg-[var(--signal)] opacity-0 group-hover:opacity-35"
                    }`}
                  />
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span
                        className={`font-mono text-[11px] tnum ${
                          isSelected ? "text-[var(--signal)]" : "text-muted-foreground"
                        }`}
                      >
                        {cap.index}
                      </span>
                      <span className="font-display text-[16px] font-medium tracking-[-0.015em] text-foreground">
                        {cap.title}
                      </span>
                    </div>
                    <span className="hidden font-mono text-[10.5px] text-muted-foreground sm:inline">
                      {cap.tag}
                    </span>
                  </div>
                  <p className="pl-7 text-[13.5px] leading-relaxed text-muted-foreground">
                    {cap.summary}
                  </p>
                </button>
              );
            })}
          </div>

          {/* Right column: rich live UI preview panel */}
          <div
            id={`cap-panel-${active.id}`}
            role="tabpanel"
            aria-labelledby={`cap-tab-${active.id}`}
            className="flex flex-col justify-between bg-[#0d1016] p-5 sm:p-7"
          >
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-4">
                <div>
                  <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--signal)]">
                    {active.index} · {active.tag}
                  </p>
                  <h3 className="mt-1 font-display text-[20px] font-medium tracking-[-0.02em] text-foreground">
                    {active.title}
                  </h3>
                </div>
                <span className="rounded border border-[var(--border)] bg-[#080a0f] px-2.5 py-1 font-mono text-[10.5px] uppercase tracking-[0.1em] text-muted-foreground">
                  Interactive preview
                </span>
              </div>

              <div className="mt-5">
                <AnimatePresence mode="wait">
                  <motion.div
                    key={active.id}
                    initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reduceMotion ? undefined : { opacity: 0, y: -4 }}
                    transition={{ duration: 0.2, ease: EASE }}
                  >
                    {active.id === "shared" && <SharedMemoryPreview />}
                    {active.id === "citations" && <CitationsPreview />}
                    {active.id === "timetravel" && <TimeTravelPreview />}
                    {active.id === "vitality" && <VitalityBriefingPreview />}
                    {active.id === "briefs" && <TopicBriefsPreview />}
                    {active.id === "pulse" && <LivePulsePreview />}
                  </motion.div>
                </AnimatePresence>
              </div>
            </div>

            <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-4 font-mono text-[11px] text-muted-foreground">
              <span>Sample preview · live behavior matches hosted &amp; self-hosted Trove</span>
              <span className="tnum text-foreground/80">{selectedIndex + 1} / {CAPABILITIES.length}</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
