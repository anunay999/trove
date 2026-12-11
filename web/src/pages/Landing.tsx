import { useEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { ArrowRight, ArrowUpRight, Check, Copy, KeyRound, Terminal } from "lucide-react";
import { AgentLogos } from "@/components/AgentLogos";
import { Faq } from "@/components/bencho/Faq";
import { playGlint } from "@/components/bencho/sounds";
import { HeroStage } from "@/components/landing/HeroStage";
import { FeatureShowcase } from "@/components/landing/FeatureShowcase";
import { ArchitectureSection } from "@/components/landing/ArchitectureSection";
import { Pricing } from "@/components/landing/Pricing";
import { FAQ, SITE } from "@/content/landing";
import "@/components/landing/landing.css";

type LandingProps = {
  onJoin: (email?: string) => void;
  onLogin: () => void;
  onConnectKey: () => void;
};

const EASE = [0.22, 1, 0.36, 1] as const;

function McpCommandStrip() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const copyCommand = () => {
    navigator.clipboard?.writeText(SITE.connect).catch(() => undefined);
    playGlint(0.75);
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="mx-auto flex w-full max-w-2xl items-center gap-2 rounded-[10px] border border-[var(--border)] bg-[#0b0e14]/95 px-3.5 py-2 shadow-[0_14px_40px_-24px_rgba(0,0,0,0.9)]">
      <Terminal className="size-3.5 shrink-0 text-[var(--signal)]" aria-hidden />
      <div className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <code className="block whitespace-nowrap font-mono text-[12px] sm:text-[12.5px]">
          <span className="text-[var(--signal)]">claude</span>{" "}
          <span className="text-foreground/90">mcp add</span>{" "}
          <span className="text-muted-foreground">--transport</span>{" "}
          <span className="text-foreground/90">http trove</span>{" "}
          <span className="text-[var(--signal-strong)]">https://mytrove.in/mcp</span>
        </code>
      </div>
      <button
        type="button"
        onClick={copyCommand}
        aria-label={copied ? "MCP command copied" : "Copy MCP connect command"}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[#11161f] px-2.5 font-mono text-[11px] text-muted-foreground transition-colors hover:border-[var(--signal)]/50 hover:text-foreground"
      >
        {copied ? (
          <>
            <Check className="size-3 text-[var(--signal)]" aria-hidden />
            <span className="text-[var(--signal-strong)]">Copied</span>
          </>
        ) : (
          <>
            <Copy className="size-3" aria-hidden />
            <span>Copy</span>
          </>
        )}
      </button>
    </div>
  );
}

export function Landing({ onJoin, onLogin, onConnectKey }: LandingProps) {
  const reduceMotion = useReducedMotion();
  const enter = (i: number) => ({
    initial: reduceMotion ? false : { opacity: 0, y: 12 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.55, delay: 0.06 * i, ease: EASE },
  });

  return (
    <main className="landing-shell relative flex-1 overflow-x-clip">
      {/* ── Cinematic Interactive Hero ── */}
      <section aria-labelledby="hero-title" className="relative overflow-hidden">
        {/* Atmospheric obsidian-emerald glow + architectural grid */}
        <div aria-hidden className="hero-atmosphere pointer-events-none absolute inset-0" />
        <div aria-hidden className="hero-grid pointer-events-none absolute inset-0" />

        <div className="relative mx-auto w-full max-w-7xl px-6 pb-20 pt-14 md:pb-24 md:pt-20 2xl:max-w-[88rem]">
          <div className="mx-auto flex max-w-3xl flex-col items-center text-center">
            <motion.div
              {...enter(0)}
              className="inline-flex items-center gap-2 rounded-full border border-[var(--signal)]/30 bg-[#0a1310]/90 px-3.5 py-1 font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--signal-strong)]"
            >
              <span className="live-beacon size-1.5 rounded-full bg-[var(--signal)]" aria-hidden />
              Open-source MCP memory graph · AGPL-3.0
            </motion.div>

            <motion.h1
              {...enter(1)}
              id="hero-title"
              className="mt-6 text-balance text-[clamp(2.45rem,5.4vw,4.5rem)] font-medium leading-[0.98] tracking-[-0.04em] text-foreground"
            >
              Living memory for{" "}
              <span className="text-[var(--signal)]">every agent you run.</span>
            </motion.h1>

            <motion.p
              {...enter(2)}
              className="mt-6 max-w-2xl text-pretty text-[17px] leading-relaxed text-muted-foreground sm:text-[18.5px]"
            >
              One shared, cited, bitemporal memory graph for Claude Code, Codex, Cursor, and any MCP client. Every fact carries a source receipt, superseded beliefs stay queryable, and memory surfaces drift overnight.
            </motion.p>

            {/* Primary & Secondary CTAs */}
            <motion.div
              {...enter(3)}
              className="mt-8 flex flex-wrap items-center justify-center gap-3"
            >
              <button
                type="button"
                onClick={() => onJoin()}
                className="group inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-[var(--cta-bg)] px-6 text-[14.5px] font-semibold text-[var(--cta-fg)] shadow-[0_0_32px_-8px_rgba(16,185,129,0.55)] transition-[opacity,transform] hover:opacity-92 active:scale-[0.98]"
              >
                Start free
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </button>

              <button
                type="button"
                onClick={onLogin}
                className="inline-flex h-11 items-center justify-center rounded-lg border border-[var(--border)] bg-[#0d1016] px-5 text-[14px] font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-[#141922]"
              >
                Log in
              </button>

              <button
                type="button"
                onClick={onConnectKey}
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg px-3.5 text-[13.5px] text-muted-foreground transition-colors hover:text-foreground"
              >
                <KeyRound className="size-3.5" aria-hidden />
                Connect with API key
              </button>
            </motion.div>

            {/* Compact 1-line copyable MCP command */}
            <motion.div {...enter(4)} className="mt-7 w-full">
              <McpCommandStrip />
            </motion.div>

            {/* Compatibility row */}
            <motion.div
              {...enter(5)}
              className="mt-5 flex flex-wrap items-center justify-center gap-3 text-[12.5px] text-muted-foreground"
            >
              <AgentLogos />
              <span>Claude Code · Codex · Cursor · claude.ai · any MCP client</span>
            </motion.div>
          </div>

          {/* Interactive Live Memory Core */}
          <motion.div {...enter(5)} className="mt-12 md:mt-14">
            <HeroStage />
          </motion.div>
        </div>
      </section>

      {/* ── Interactive Capability Showcase (#features) ── */}
      <FeatureShowcase />

      {/* ── Architecture & Comparison (#architecture) ── */}
      <ArchitectureSection />

      {/* ── Surgical Joined-Column Pricing (#pricing) ── */}
      <section id="pricing" aria-labelledby="pricing-heading" className="border-t border-[var(--border)] bg-[#06070a]">
        <div className="mx-auto w-full max-w-6xl px-6 py-24 md:py-28">
          <Pricing onJoin={() => onJoin()} />
        </div>
      </section>

      {/* ── Compact FAQ (#faq) ── */}
      <section id="faq" aria-labelledby="faq-heading" className="border-t border-[var(--border)] bg-[#090c11]">
        <div className="mx-auto grid w-full max-w-7xl gap-12 px-6 py-24 md:py-28 lg:grid-cols-[minmax(0,0.72fr)_minmax(0,1.28fr)] 2xl:max-w-[88rem]">
          <header className="max-w-md">
            <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--signal)]">
              FAQ
            </p>
            <h2
              id="faq-heading"
              className="mt-3 text-balance text-[clamp(1.75rem,3.4vw,2.5rem)] font-medium leading-[1.08] tracking-[-0.03em]"
            >
              Questions, answered.
            </h2>
            <p className="mt-4 text-pretty text-[15.5px] leading-relaxed text-muted-foreground">
              The practical details on connecting clients, billing limits, time travel, and self-hosting.
            </p>
          </header>
          <Faq items={FAQ} />
        </div>
      </section>

      {/* ── Final CTA Band ── */}
      <section aria-labelledby="close-heading" className="close-atmosphere border-t border-[var(--border)]">
        <div className="mx-auto flex w-full max-w-3xl flex-col items-center px-6 py-24 text-center md:py-32">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--signal)]">
            Get Started
          </p>
          <h2
            id="close-heading"
            className="mt-4 text-balance text-[clamp(2.1rem,4.8vw,3.6rem)] font-medium leading-[1.02] tracking-[-0.04em]"
          >
            Give your agents one memory that lasts.
          </h2>
          <p className="mt-5 max-w-xl text-pretty text-[16.5px] leading-relaxed text-muted-foreground">
            Stop re-explaining decisions every session. Connect Claude Code, Codex, and Cursor to one cited, bitemporal memory graph in under two minutes.
          </p>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => onJoin()}
              className="group inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-[var(--cta-bg)] px-6 text-[14.5px] font-semibold text-[var(--cta-fg)] shadow-[0_0_32px_-8px_rgba(16,185,129,0.5)] transition-[opacity,transform] hover:opacity-92 active:scale-[0.98]"
            >
              Start free
              <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
            </button>
            <button
              type="button"
              onClick={onLogin}
              className="inline-flex h-11 items-center justify-center rounded-lg border border-[var(--border)] bg-[#0d1016] px-5 text-[14px] font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-[#141922]"
            >
              Log in
            </button>
            <button
              type="button"
              onClick={onConnectKey}
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg px-3.5 text-[13.5px] text-muted-foreground transition-colors hover:text-foreground"
            >
              <KeyRound className="size-3.5" aria-hidden />
              Connect with API key
            </button>
          </div>
        </div>
      </section>

      {/* ── Minimal Footer ── */}
      <footer className="border-t border-[var(--border)] bg-[#06070a]">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-6 py-8 text-[13px] text-muted-foreground sm:flex-row sm:items-center sm:justify-between 2xl:max-w-[88rem]">
          <div className="flex items-center gap-2.5">
            <img src="/favicon.svg?v=3" alt="" className="size-4 opacity-90" />
            <span>Trove · open source under AGPL-3.0</span>
          </div>
          <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <a
              href={SITE.github}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
            >
              GitHub <ArrowUpRight aria-hidden className="size-3" />
            </a>
            <a href="/skills.md" className="font-mono text-[12px] transition-colors hover:text-foreground">
              skills.md
            </a>
            <a href="/llms.txt" className="font-mono text-[12px] transition-colors hover:text-foreground">
              llms.txt
            </a>
            <a
              href={SITE.docs}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
            >
              Quickstart <ArrowUpRight aria-hidden className="size-3" />
            </a>
            <a
              href={`${SITE.github}/blob/main/LICENSE`}
              target="_blank"
              rel="noreferrer noopener"
              className="transition-colors hover:text-foreground"
            >
              AGPL-3.0
            </a>
          </nav>
        </div>
      </footer>
    </main>
  );
}
