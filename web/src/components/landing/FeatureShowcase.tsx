import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Check,
  Clock,
  FileText,
  Radio,
  RotateCcw,
  Sparkles,
  Zap,
} from "lucide-react";
import { playTick } from "@/components/bencho/sounds";
import "./landing.css";

type CapabilityId = "shared" | "citations" | "timetravel" | "vitality" | "briefs" | "pulse";

type Capability = {
  id: CapabilityId;
  title: string;
  summary: string;
  tag: string;
};

const CAPABILITIES: readonly Capability[] = [
  {
    id: "shared",
    title: "Shared MCP Memory",
    summary: "Claude Code writes a decision; Cursor and Codex recall it immediately over Streamable HTTP MCP.",
    tag: "Streamable HTTP · OAuth 2.1",
  },
  {
    id: "citations",
    title: "Source Citations & Receipts",
    summary: "Every fact carries exact span provenance — or is visibly tagged as inference. Zero black-box claims.",
    tag: "Span-level provenance",
  },
  {
    id: "timetravel",
    title: "Bitemporal Time Travel (asOf)",
    summary: "Beliefs are superseded with timestamps, never erased. Ask what your agents believed on any date.",
    tag: "Validity intervals",
  },
  {
    id: "vitality",
    title: "Living Vitality & Morning Briefings",
    summary: "Automatic thriving, steady, fading, and contested states plus overnight briefings at $0 idle cost.",
    tag: "Self-healing graph",
  },
  {
    id: "briefs",
    title: "Living Topic Briefs",
    summary: "Event-invalidated, 100%-cited Markdown briefs compiled per hub and served in under 20ms.",
    tag: "trove://brief/<topic>",
  },
  {
    id: "pulse",
    title: "Live 3D Agent Pulse",
    summary: "Real-time SSE stream lights up the 3D graph as connected agents recall, traverse, and bloom new memories.",
    tag: "Server-Sent Events",
  },
];

const EASE = [0.22, 1, 0.36, 1] as const;

type TraceLine = {
  mark?: "+" | "-" | "ok";
  dim?: string;
  text: string;
};

type TraceStep = {
  tool: string;
  agent: string;
  arg: string;
  at: number;
  dur: number;
  displayMs: number;
  badgeDone: string;
  lines: readonly TraceLine[];
};

const TRACE_STEPS: readonly TraceStep[] = [
  {
    tool: "trove.recall",
    agent: "cursor",
    arg: '"stripe webhook dedupe"',
    at: 180,
    dur: 1250,
    displayMs: 38,
    badgeDone: "3 matches",
    lines: [
      { mark: "ok", dim: "#n_412", text: "Verify Stripe-Signature & dedupe on event.id" },
      { mark: "ok", dim: "1-hop", text: "webhook_events (24h unique key on event_id)" },
      { mark: "-", dim: "retired", text: "Process inline without dedup (superseded Mar 14)" },
    ],
  },
  {
    tool: "trove.read",
    agent: "claude-code",
    arg: "payments-architecture.md#s11",
    at: 1620,
    dur: 1080,
    displayMs: 14,
    badgeDone: "span verified",
    lines: [
      { dim: "L42", text: "Insert event.id into webhook_events (24h TTL)." },
      { dim: "L43", text: "On conflict, return 200 OK before touching billing." },
      { mark: "ok", dim: "sha256", text: "Exact quote verified against source document" },
    ],
  },
  {
    tool: "trove.remember",
    agent: "codex",
    arg: "stripe-retry-idempotency",
    at: 2900,
    dur: 1380,
    displayMs: 29,
    badgeDone: "+1 cited",
    lines: [
      { mark: "+", dim: "#n_418", text: "Return 200 on duplicate event.id; log idempotent_skip" },
      { mark: "-", dim: "#n_389", text: "supersedes prior inline retry note (kept via asOf)" },
      { mark: "ok", dim: "sync", text: "Live across Claude Code, Cursor & Codex" },
    ],
  },
];

const TRACE_END = 4450;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const outQuad = (p: number) => 1 - (1 - p) * (1 - p);

function SharedMemoryPreview() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [pick, setPick] = useState<number | null | undefined>(undefined);
  const [gen, setGen] = useState(0);
  const tRef = useRef(0);
  const startedRef = useRef(false);

  const startTrace = (withSound: boolean) => {
    startedRef.current = true;
    if (withSound) playTick(0.6);
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reduced) {
      tRef.current = TRACE_END;
      setT(TRACE_END);
      setPick(0);
      setPlaying(false);
      setGen((g) => g + 1);
      return;
    }
    tRef.current = 0;
    setT(0);
    setPick(undefined);
    setGen((g) => g + 1);
    setPlaying(true);
  };

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      if (!startedRef.current) startTrace(false);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !startedRef.current) {
          startTrace(false);
          io.disconnect();
        }
      },
      { threshold: 0.25 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      if (document.hidden) {
        last = now;
        raf = requestAnimationFrame(step);
        return;
      }
      const dt = Math.min(64, now - last);
      last = now;
      const next = Math.min(TRACE_END, tRef.current + dt);
      tRef.current = next;
      setT(next);
      if (next >= TRACE_END) {
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  const done = t >= TRACE_END;
  const runningIdx = TRACE_STEPS.findIndex((s) => t >= s.at && t < s.at + s.dur);
  const openIdx =
    pick !== undefined ? pick : runningIdx >= 0 ? runningIdx : done ? TRACE_STEPS.length - 1 : null;

  const totalShownMs = TRACE_STEPS.reduce((acc, s) => {
    if (t < s.at) return acc;
    const p = clamp01((t - s.at) / s.dur);
    return acc + Math.round(s.displayMs * p);
  }, 0);

  return (
    <div ref={rootRef} className="tlr">
      <div className="tlr-head">
        <div className="min-w-0 flex-1">
          <span className="tlr-title">Live MCP trace · mytrove.in/mcp</span>
        </div>
        <span key={done ? `done-${gen}` : "live"} className="tlr-clock" data-done={done || undefined}>
          {totalShownMs}ms
        </span>
        <button
          type="button"
          className="tlr-replay"
          onClick={() => startTrace(true)}
          aria-label="Replay MCP agent trace"
        >
          <RotateCcw className="size-3" aria-hidden />
          <span>Replay</span>
        </button>
      </div>

      <div className="tlr-log">
        {TRACE_STEPS.map((s, i) => {
          if (t < s.at) return null;
          const p = clamp01((t - s.at) / s.dur);
          const phase = p >= 1 ? "done" : "run";
          const shownLines =
            phase === "done" ? s.lines.length : Math.ceil(outQuad(p) * s.lines.length);
          const isOpen = openIdx === i;
          const liveMs = Math.max(1, Math.round(s.displayMs * p));

          return (
            <div key={`${gen}-${s.tool}`} className="tlr-item" data-open={isOpen || undefined}>
              <button
                type="button"
                className="tlr-row"
                data-phase={phase}
                aria-expanded={isOpen}
                onClick={() => {
                  setPick(isOpen ? null : i);
                  playTick(0.45);
                }}
              >
                <svg className="tlr-glyph" width="18" height="18" viewBox="0 0 18 18" aria-hidden>
                  <circle className="tlr-track" cx="9" cy="9" r="7.2" />
                  <g className="tlr-spin">
                    <circle className="tlr-arc" cx="9" cy="9" r="7.2" pathLength={1} />
                  </g>
                  <circle className="tlr-disc" cx="9" cy="9" r="9" />
                  <path className="tlr-tick" d="M5.4 9.3l2.4 2.3 4.8-5" pathLength={1} />
                </svg>

                <span className="tlr-name">{s.tool}</span>
                <span className="tlr-agent">{s.agent}</span>
                <span className="tlr-arg">{s.arg}</span>
                <span className="tlr-badge">
                  {phase === "done" ? (
                    <span className="tlr-pass">{s.badgeDone}</span>
                  ) : (
                    <span>running</span>
                  )}
                </span>
                <span
                  key={phase}
                  className="tlr-dur"
                  data-done={phase === "done" || undefined}
                >
                  {liveMs}ms
                </span>
                <svg className="tlr-chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
                  <path d="M3 2l3.5 3L3 8" />
                </svg>
              </button>

              <div className="tlr-fold">
                <div className="tlr-fold-in">
                  <div className="tlr-out">
                    {s.lines.map((line, k) => (
                      <div
                        key={k}
                        className="tlr-line"
                        data-mark={line.mark}
                        data-in={k < shownLines || undefined}
                      >
                        {line.mark === "ok" ? (
                          <svg className="tlr-ok" width="12" height="12" viewBox="0 0 12 12" aria-hidden>
                            <path d="M2.6 6.3l2.2 2.1 4.6-4.8" />
                          </svg>
                        ) : line.mark ? (
                          <span className="tlr-mark">{line.mark === "-" ? "−" : "+"}</span>
                        ) : null}
                        {line.dim ? <span className="tlr-dim">{line.dim}</span> : null}
                        <span className="tlr-code">{line.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          );
        })}

        {done ? (
          <div key={`end-${gen}`} className="tlr-end">
            Synced · 3 MCP calls · 100% cited · click any row to inspect receipt
          </div>
        ) : null}
      </div>
    </div>
  );
}

function CitationsPreview() {
  return (
    <div className="flex flex-col gap-3.5">
      <div className="rounded-lg border border-[var(--signal)]/35 bg-[#08120e] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--signal)]">
            <Check className="size-3.5 shrink-0" aria-hidden />
            Cited fact
          </span>
          <span className="inline-flex items-center gap-1 rounded border border-[var(--signal)]/30 bg-[var(--signal)]/10 px-2 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
            <FileText className="size-3 shrink-0" aria-hidden />
            payments-architecture.md · L42–L44
          </span>
        </div>
        <p className="mt-2 text-[14px] font-medium text-foreground">
          Webhook handlers must return HTTP 200 on duplicate event IDs so Stripe stops retrying.
        </p>
        <div className="mt-3 overflow-x-auto rounded border border-[var(--border)] bg-[#06070a] p-3 font-mono text-[11.5px] leading-relaxed text-muted-foreground">
          <div className="flex gap-3">
            <span className="select-none text-muted-foreground/45 tnum">42</span>
            <span className="text-foreground/90">
              <mark className="rounded-sm bg-[var(--signal)]/20 px-1 text-[var(--signal-strong)]">
                Insert event.id into webhook_events (24h TTL). On conflict,
              </mark>
            </span>
          </div>
          <div className="flex gap-3">
            <span className="select-none text-muted-foreground/45 tnum">43</span>
            <span className="text-foreground/90">
              <mark className="rounded-sm bg-[var(--signal)]/20 px-1 text-[var(--signal-strong)]">
                acknowledge with 200 OK immediately without re-running side effects.
              </mark>
            </span>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-[var(--ash)]/35 bg-[#120f0a] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.11em] text-[var(--ash)]">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            Agent inference · no source span
          </span>
          <span className="rounded border border-[var(--ash)]/35 bg-[var(--ash)]/10 px-2 py-0.5 font-mono text-[10.5px] text-[var(--ash)]">
            flagged by linter
          </span>
        </div>
        <p className="mt-2 text-[13.5px] text-foreground/85">
          “EU customers probably require SEPA direct debit before Q4.”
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
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[var(--border)] bg-[#090c11] p-2.5">
        <div className="flex min-w-0 items-center gap-2 pl-1 font-mono text-[11.5px] text-muted-foreground">
          <Clock className="size-3.5 shrink-0 text-[var(--signal)]" aria-hidden />
          <span className="truncate text-foreground tnum">
            asOf = {era === "now" ? "2026-03-21 (Now)" : "2026-03-02 (Before Mar 3)"}
          </span>
        </div>
        <div role="group" aria-label="Time travel snapshot" className="inline-flex shrink-0 rounded-md border border-[var(--border)] bg-[#06070a] p-0.5">
          <button
            type="button"
            aria-pressed={era === "now"}
            onClick={() => {
              setEra("now");
              playTick(0.6);
            }}
            className={`rounded px-2.5 py-1 font-mono text-[11px] transition-colors ${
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
            className={`rounded px-2.5 py-1 font-mono text-[11px] transition-colors ${
              era === "past"
                ? "bg-[var(--ash)] font-medium text-[#06070a]"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Before Mar 3
          </button>
        </div>
      </div>

      {era === "now" ? (
        <div className="rounded-lg border border-[var(--signal)]/35 bg-[#08120e] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px]">
            <span className="uppercase tracking-[0.11em] text-[var(--signal)]">Active belief · valid_to: ∞</span>
            <span className="tnum text-muted-foreground">valid_from: 2026-03-03</span>
          </div>
          <p className="mt-2 font-display text-[15.5px] font-medium text-foreground">
            Session auth uses short-lived JWTs (15m) with rotating refresh tokens in HttpOnly cookies.
          </p>
          <p className="mt-1.5 text-[13px] text-muted-foreground">
            Replaced long-lived bearer tokens after the March security review.
          </p>
          <div className="mt-3.5 rounded border border-[var(--ash)]/25 bg-[#120f0b] px-3 py-2 font-mono text-[11px] text-muted-foreground">
            <span className="text-[var(--ash)]">superseded:</span>{" "}
            <span className="line-through">30-day static bearer tokens stored in localStorage</span> (retired Mar 3)
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-[var(--ash)]/40 bg-[#120f0b] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px]">
            <span className="uppercase tracking-[0.11em] text-[var(--ash)]">Historical belief · asOf 2026-03-02</span>
            <span className="tnum text-muted-foreground">valid: Jan 12 → Mar 3</span>
          </div>
          <p className="mt-2 font-display text-[15.5px] font-medium text-foreground">
            Session auth uses 30-day static bearer tokens stored in localStorage.
          </p>
          <p className="mt-1.5 text-[13px] text-muted-foreground">
            Original MVP auth design before refresh-token rotation. Exact historical state preserved for audits and debugging.
          </p>
          <div className="mt-3.5 rounded border border-[var(--border)] bg-[#090c11] px-3 py-2 font-mono text-[11px] text-muted-foreground">
            <span className="text-[var(--signal)]">later superseded on Mar 3</span> → 15m JWT + rotating HttpOnly cookies
          </div>
        </div>
      )}

      <p className="break-words font-mono text-[11px] text-muted-foreground">
        trove.read(&quot;session-auth-policy&quot;, {"{"} asOf {"}"}) · 0 rows overwritten
      </p>
    </div>
  );
}

function VitalityBriefingPreview() {
  const states = [
    { name: "Stripe webhook idempotency", state: "thriving", score: 94, tone: "emerald" },
    { name: "Session auth & refresh flow", state: "steady", score: 78, tone: "emerald" },
    { name: "Staging seed script", state: "fading", score: 34, tone: "muted" },
    { name: "Friday deploy cutoff", state: "contested", score: 52, tone: "amber" },
  ] as const;

  return (
    <div className="flex flex-col gap-3.5">
      <div className="grid gap-2 sm:grid-cols-2">
        {states.map((item) => (
          <div key={item.name} className="min-w-0 rounded-lg border border-[var(--border)] bg-[#090c11] p-3">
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

      <div className="rounded-lg border border-[var(--border)] bg-[#080a0f] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5 font-mono text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <Sparkles className="size-3.5 shrink-0 text-[var(--signal)]" aria-hidden />
            Morning Briefing · 04:00 UTC
          </span>
          <span className="tnum text-[var(--signal)]">idle cost: $0.00</span>
        </div>
        <ul className="mt-3 flex flex-col gap-2 text-[12.5px] text-muted-foreground">
          <li className="flex items-start gap-2">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--ash)]" aria-hidden />
            <span>
              <strong className="font-medium text-foreground">1 contradiction</strong> between{" "}
              <code className="font-mono text-[11.5px] text-[var(--ash)]">eng-sync-mar-21</code> and{" "}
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
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--signal-strong)]">
          <BookOpen className="size-3.5 shrink-0 text-[var(--signal)]" aria-hidden />
          <span className="truncate">trove://brief/payments-webhooks</span>
        </span>
        <span className="shrink-0 tnum text-muted-foreground">
          <span className="text-[var(--signal)]">14ms</span> · 100% cited
        </span>
      </div>

      <div className="rounded-lg border border-[var(--border)] bg-[#090c11] p-4 font-sans text-[13px] leading-relaxed text-foreground/90">
        <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-muted-foreground">
          # Payments webhooks · compiled hub brief
        </p>
        <p className="mt-2.5 text-foreground/90">
          Stripe webhooks validate <code className="font-mono text-[11.5px] text-foreground">Stripe-Signature</code> before parsing JSON and deduplicate via <code className="font-mono text-[11.5px] text-foreground">webhook_events(event_id)</code>{" "}
          <span className="inline-flex rounded bg-[var(--signal)]/15 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
            [1]
          </span>
          . Failed renewals enter a 7-day grace state rather than revoking access mid-session{" "}
          <span className="inline-flex rounded bg-[var(--signal)]/15 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--signal-strong)]">
            [2]
          </span>
          .
        </p>
        <div className="mt-3.5 flex flex-wrap gap-x-2 gap-y-1 border-t border-[var(--border)] pt-3 font-mono text-[10.5px] text-muted-foreground">
          <span>[1] payments-architecture.md#s11</span>
          <span>·</span>
          <span>[2] billing-grace-policy.md#s4</span>
        </div>
      </div>

      <p className="inline-flex items-start gap-1.5 font-mono text-[11px] text-muted-foreground">
        <Zap className="mt-0.5 size-3 shrink-0 text-[var(--signal)]" aria-hidden />
        <span>Event-invalidated on remember #412 — rebuilt once, read in under 20ms</span>
      </p>
    </div>
  );
}

function LivePulsePreview() {
  const [pulseCount, setPulseCount] = useState(1);

  const events = [
    { id: 1, type: "recall", agent: "claude-code", target: "payments-webhooks", ms: "38ms" },
    { id: 2, type: "traverse", agent: "cursor", target: "audit_events → PR #412", ms: "19ms" },
    { id: 3, type: "bloom", agent: "codex", target: "friday-migration-freeze", ms: "44ms" },
  ];

  return (
    <div className="flex flex-col gap-3.5">
      <div className="constellation-field relative overflow-hidden rounded-lg border border-[var(--border)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 text-[var(--signal)]">
            <Radio className="size-3.5 shrink-0" aria-hidden />
            SSE /v1/events · live 3D projection
          </span>
          <button
            type="button"
            onClick={() => {
              setPulseCount((c) => c + 1);
              playTick(0.7);
            }}
            className="rounded border border-[var(--signal)]/40 bg-[var(--signal)]/12 px-2.5 py-1 font-mono text-[10.5px] text-[var(--signal-strong)] transition-colors hover:bg-[var(--signal)]/20"
          >
            Replay pulse
          </button>
        </div>

        <svg viewBox="0 0 460 156" className="mt-2 block h-auto w-full select-none" role="img" aria-label="3D graph live pulse preview">
          <g stroke="#1d222b" strokeWidth="1" fill="none" opacity="0.75">
            <polygon points="230,18 390,64 230,118 70,64" />
            <polygon points="230,44 352,79 230,122 108,79" strokeDasharray="3 4" />
            <line x1="230" y1="18" x2="230" y2="140" strokeDasharray="2 4" />
            <line x1="70" y1="64" x2="390" y2="64" strokeDasharray="2 5" />
          </g>

          <g>
            <line x1="142" y1="68" x2="230" y2="74" stroke="#10b981" strokeWidth="1.6" className="svg-flow-edge" />
            <line x1="230" y1="74" x2="328" y2="54" stroke="#10b981" strokeWidth="1.6" className="svg-flow-edge" />
            <line x1="230" y1="74" x2="296" y2="108" stroke="#e3a15f" strokeOpacity="0.65" strokeWidth="1.2" strokeDasharray="3 3" />
          </g>

          <g key={pulseCount}>
            <circle cx="230" cy="74" r="14" fill="none" stroke="#10b981" strokeOpacity="0.65" strokeWidth="1.2" className="svg-pulse-ring" />
            <circle cx="230" cy="74" r="7" fill="#071912" stroke="#10b981" strokeWidth="1.8" />
            <circle cx="230" cy="74" r="2.8" fill="#34d399" />
          </g>

          <circle cx="142" cy="68" r="5" fill="#0d1016" stroke="#34d399" strokeWidth="1.5" />
          <circle cx="328" cy="54" r="5" fill="#0d1016" stroke="#34d399" strokeWidth="1.5" />
          <circle cx="296" cy="108" r="4.5" fill="#0d1016" stroke="#e3a15f" strokeWidth="1.5" />
          <circle cx="174" cy="104" r="3" fill="#2c3543" />
          <circle cx="268" cy="38" r="3" fill="#2c3543" />
        </svg>
      </div>

      <div className="flex flex-col divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[#090c11] font-mono text-[11px]">
        {events.map((ev) => (
          <div key={ev.id} className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <Activity className="size-3 shrink-0 text-[var(--signal)]" aria-hidden />
              <span className="shrink-0 text-[var(--signal-strong)]">{ev.type}</span>
              <span className="hidden shrink-0 text-muted-foreground sm:inline">{ev.agent}</span>
              <span className="truncate text-foreground/85">{ev.target}</span>
            </div>
            <span className="shrink-0 tnum text-muted-foreground">{ev.ms}</span>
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
          <h2
            id="features-heading"
            className="text-balance text-[clamp(1.85rem,3.6vw,2.75rem)] font-medium leading-[1.06] tracking-[-0.035em]"
          >
            Memory engineered to stay true as your codebase moves.
          </h2>
          <p className="mt-4 text-pretty text-[16.5px] leading-relaxed text-muted-foreground">
            Every primitive exists to solve one real failure mode of agent memory: silos, hallucinations, silent drift, and token bloat.
          </p>
        </header>

        <div className="mt-12 overflow-hidden rounded-[14px] border border-[var(--border)] bg-[#0b0e14] lg:grid lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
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
                  className={`group flex flex-col gap-1.5 px-5 py-4 text-left transition-colors sm:px-6 sm:py-5 ${
                    isSelected ? "bg-[#0f151d]" : "bg-transparent hover:bg-[#0d1118]"
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <span
                      aria-hidden
                      className={`size-1.5 shrink-0 rounded-full transition-colors ${
                        isSelected ? "bg-[var(--signal)]" : "bg-[var(--border)] group-hover:bg-muted-foreground"
                      }`}
                    />
                    <span className="font-display text-[16px] font-medium tracking-[-0.015em] text-foreground">
                      {cap.title}
                    </span>
                  </div>
                  <p className="pl-4 text-[13.5px] leading-relaxed text-muted-foreground">
                    {cap.summary}
                  </p>
                </button>
              );
            })}
          </div>

          {/* Right column: live UI preview panel */}
          <div
            id={`cap-panel-${active.id}`}
            role="tabpanel"
            aria-labelledby={`cap-tab-${active.id}`}
            className="flex min-w-0 flex-col bg-[#0d1016] p-5 sm:p-7"
          >
            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--border)] pb-4">
              <div className="min-w-0">
                <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--signal)]">
                  {active.tag}
                </p>
                <h3 className="mt-1 font-display text-[20px] font-medium tracking-[-0.02em] text-foreground">
                  {active.title}
                </h3>
              </div>
              <span className="shrink-0 font-mono text-[10.5px] uppercase tracking-[0.1em] text-muted-foreground">
                Interactive preview
              </span>
            </div>

            <div className="mt-5 min-w-0">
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
        </div>
      </div>
    </section>
  );
}
