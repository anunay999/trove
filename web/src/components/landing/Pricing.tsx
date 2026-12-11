import { useState } from "react";
import { ArrowUpRight, Check } from "lucide-react";
import { playTick } from "@/components/bencho/sounds";
import { EdgeGlowFrame } from "@/components/landing/EdgeGlowFrame";
import "./landing.css";

/**
 * The plans as the landing page shows them. Limits and prices match
 * PLANS in src/billing.ts, which is what the server enforces.
 */
const SELF_HOST_POINTS = [
  "Unlimited notes, imports, recalls & graph chat",
  "Your Postgres, your keys",
  "Full 3D graph, MCP & skills",
] as const;

const FREE_POINTS = [
  "250 notes",
  "5 MB imported text",
  "1,000 recalls / month",
  "30 AI graph-chat answers / month",
  "All MCP clients, citations, time travel & vitality",
] as const;

const PRO_POINTS = [
  "5,000 notes",
  "250 MB imported text",
  "25,000 recalls / month",
  "1,000 AI graph-chat answers / month",
  "Living topic briefs & Morning briefings",
  "Priority support & supports open source",
] as const;

export function Pricing({ onJoin }: { onJoin: () => void }) {
  const [annual, setAnnual] = useState(true);

  const toggleBilling = (nextAnnual: boolean) => {
    if (nextAnnual === annual) return;
    setAnnual(nextAnnual);
    playTick(0.6);
  };

  return (
    <div>
      <header className="mx-auto max-w-2xl text-center">
        <h2
          id="pricing-heading"
          className="text-balance text-[clamp(1.85rem,3.6vw,2.75rem)] font-medium leading-[1.06] tracking-[-0.035em]"
        >
          Self-host free forever, or let us run it.
        </h2>
        <p className="mt-4 text-pretty text-[16px] leading-relaxed text-muted-foreground">
          Start free on hosted Trove with no card required, upgrade when your graph grows, or deploy the exact same server on your own Postgres.
        </p>
      </header>

      {/* Joined 3-column hairline grid at lg+ so buttons and toggles never cramp */}
      <div className="mt-14 grid grid-cols-1 items-stretch lg:grid-cols-3">
        {/* Self-host */}
        <div className="flex min-w-0 flex-col rounded-t-[14px] border border-[var(--border)] bg-[#0b0e14] p-7 lg:rounded-l-[14px] lg:rounded-tr-none lg:border-r-0 lg:p-8">
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
            Self-host
          </p>

          <div className="mt-5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-display text-[36px] font-medium leading-none tracking-[-0.03em] text-foreground">
              Free
            </span>
            <span className="font-mono text-[12px] text-muted-foreground">forever · AGPL-3.0</span>
          </div>

          <p className="mt-3 text-[14px] leading-relaxed text-muted-foreground">
            Run the full server on Docker and Postgres under your own control.
          </p>

          <div className="my-6 h-px bg-[var(--border)]" />

          <ul className="flex flex-col gap-3 text-[14px] text-foreground/90">
            {SELF_HOST_POINTS.map((point) => (
              <li key={point} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-4 shrink-0 text-[var(--signal)]" aria-hidden />
                <span>{point}</span>
              </li>
            ))}
          </ul>

          <div className="mt-8 flex-1" />

          <a
            href="https://github.com/anunay999/trove"
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-[var(--border)] bg-[#0f131a] px-4 py-2.5 text-center text-[14px] font-medium leading-snug text-foreground transition-colors hover:border-foreground/30 hover:bg-[#151b24]"
          >
            Get the code
            <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </a>
        </div>

        {/* Free */}
        <div className="flex min-w-0 flex-col border-x border-b border-[var(--border)] bg-[#0d1016] p-7 lg:border-y lg:border-l lg:border-r-0 lg:p-8">
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
            Free
          </p>

          <div className="mt-5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-display text-[36px] font-medium leading-none tracking-[-0.03em] text-foreground tnum">
              $0
            </span>
            <span className="font-mono text-[12px] text-muted-foreground">hosted · No card</span>
          </div>

          <p className="mt-3 text-[14px] leading-relaxed text-muted-foreground">
            Connect every agent in two minutes and build your first shared graph.
          </p>

          <div className="my-6 h-px bg-[var(--border)]" />

          <ul className="flex flex-col gap-3 text-[14px] text-foreground/90">
            {FREE_POINTS.map((point) => (
              <li key={point} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-4 shrink-0 text-[var(--signal)]" aria-hidden />
                <span>{point}</span>
              </li>
            ))}
          </ul>

          <div className="mt-8 flex-1" />

          <button
            type="button"
            onClick={onJoin}
            className="inline-flex min-h-11 items-center justify-center rounded-lg border border-[var(--border)] bg-[#141922] px-4 py-2.5 text-center text-[14px] font-medium leading-snug text-foreground transition-colors hover:border-[var(--signal)]/50 hover:bg-[#19212c]"
          >
            Start free
          </button>
        </div>

        {/* Pro (subtly elevated with pointer-tracking emerald edge light) */}
        <EdgeGlowFrame
          radius={14}
          edge={32}
          glow={68}
          className="flex min-w-0 lg:-my-3 lg:z-10"
        >
          <div className="specular-edge relative flex min-w-0 flex-1 flex-col rounded-b-[14px] border border-[var(--signal)]/45 bg-[#10161e] p-7 shadow-[0_24px_70px_-34px_rgba(16,185,129,0.22)] lg:rounded-[14px] lg:p-8">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--signal-strong)]">
              Pro
            </p>

            <div
              role="group"
              aria-label="Pro billing interval"
              className="inline-flex shrink-0 items-center rounded-md border border-[var(--border)] bg-[#070a0f] p-0.5"
            >
              <button
                type="button"
                aria-pressed={!annual}
                onClick={() => toggleBilling(false)}
                className={`rounded px-2.5 py-1 font-mono text-[10.5px] transition-colors ${
                  !annual
                    ? "bg-[#1a222d] font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Monthly
              </button>
              <button
                type="button"
                aria-pressed={annual}
                onClick={() => toggleBilling(true)}
                className={`rounded px-2.5 py-1 font-mono text-[10.5px] transition-colors ${
                  annual
                    ? "bg-[var(--signal)] font-medium text-[#06070a]"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Annual
              </button>
            </div>
          </div>

          <div className="mt-5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-display text-[40px] font-medium leading-none tracking-[-0.035em] text-foreground tnum">
              {annual ? "$12" : "$15"}
            </span>
            <span className="font-mono text-[12.5px] text-muted-foreground">/ month</span>
          </div>

          <p className="mt-2 font-mono text-[11.5px] text-[var(--signal-strong)] tnum">
            {annual ? "billed $144/year — save 20%" : "or $12/month billed $144/year — save 20%"}
          </p>

          <p className="mt-3 text-[14px] leading-relaxed text-muted-foreground">
            For a living working graph across every agent, repo, and briefing.
          </p>

          <div className="my-6 h-px bg-[var(--signal)]/20" />

          <ul className="flex flex-col gap-3 text-[14px] text-foreground">
            {PRO_POINTS.map((point) => (
              <li key={point} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-4 shrink-0 text-[var(--signal)]" aria-hidden />
                <span>{point}</span>
              </li>
            ))}
          </ul>

          <div className="mt-8 flex-1" />

          <button
            type="button"
            onClick={onJoin}
            className="inline-flex min-h-11 items-center justify-center rounded-lg bg-[var(--cta-bg)] px-4 py-2.5 text-center text-[14px] font-semibold leading-snug text-[var(--cta-fg)] transition-[opacity,transform] hover:opacity-92 active:scale-[0.99]"
          >
            Start free, upgrade anytime
          </button>
          </div>
        </EdgeGlowFrame>
      </div>

      <p className="mx-auto mt-8 max-w-2xl text-center text-[12.5px] leading-relaxed text-muted-foreground">
        Founding members who joined before paid plans keep Pro free until Mar 31, 2027, then $10/month. Prices in USD; local tax calculated at checkout.
      </p>
    </div>
  );
}
