import { motion, useReducedMotion } from "motion/react";
import { ArrowUpRight } from "lucide-react";
import { AgentLogos } from "@/components/AgentLogos";
import { WaitlistForm } from "@/components/WaitlistForm";
import { Handoff } from "@/components/landing/Handoff";
import { Pricing } from "@/components/landing/Pricing";
import { CopyCommand } from "@/components/bencho/CopyCommand";
import { Faq } from "@/components/bencho/Faq";
import { COMPARISON, DEFINITION, FAQ, PILLARS, SITE, STEPS, VERBS } from "@/content/landing";

type LandingProps = {
  onJoin: (email?: string) => void;
  onLogin: () => void;
  onConnectKey: () => void;
};

const EASE = [0.22, 1, 0.36, 1] as const;

const CONNECT_TOKENS: [string, "" | "k" | "s" | "a" | "p"][][] = [
  [["claude", "k"], [" mcp add trove ", ""], ["--transport", "a"], [" http ", ""], ["\\", "p"]],
  [["  https://mytrove.in/mcp ", "s"], ["\\", "p"]],
  [["  --header", "a"], [' "Authorization: Bearer <your trove_ key>"', "s"]],
];

/** A section heading that is also the question it answers, for readers and answer engines alike. */
function SectionHead({ id, title, lede }: { id: string; title: string; lede?: string }) {
  return (
    <header className="max-w-2xl">
      <h2 id={id} className="text-balance text-[clamp(1.75rem,3.4vw,2.6rem)] font-medium leading-[1.08] tracking-[-0.03em]">
        {title}
      </h2>
      {lede ? <p className="mt-4 text-pretty text-[17px] leading-relaxed text-muted-foreground">{lede}</p> : null}
    </header>
  );
}

export function Landing({ onJoin, onLogin, onConnectKey }: LandingProps) {
  const reduceMotion = useReducedMotion();
  const enter = (i: number) => ({
    initial: reduceMotion ? false : { opacity: 0, y: 12, filter: "blur(6px)" },
    animate: { opacity: 1, y: 0, filter: "blur(0px)" },
    transition: { duration: 0.7, delay: 0.07 * i, ease: EASE },
  });

  return (
    <main className="landing-shell relative flex-1 overflow-hidden">
      {/* ── First viewport: the offer on the left, the core sample on the right ── */}
      <section
        aria-labelledby="hero-title"
        className="mx-auto grid w-full max-w-7xl grid-cols-[minmax(0,1fr)] items-start gap-x-16 gap-y-14 px-6 pb-20 pt-14 md:pt-20 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] 2xl:max-w-[88rem]"
      >
        <div className="flex min-w-0 flex-col lg:pt-6">
          <motion.h1
            {...enter(0)}
            id="hero-title"
            className="text-balance text-[clamp(2.5rem,5vw,4.4rem)] font-medium leading-[0.98] tracking-[-0.04em]"
          >
            Your agents forget. Trove remembers, <span className="text-[var(--glacier)]">with receipts.</span>
          </motion.h1>
          <motion.p {...enter(1)} className="mt-6 max-w-xl text-pretty text-lg leading-relaxed text-muted-foreground">
            Open-source long-term memory for Claude Code, Codex, Cursor and every MCP agent. One shared graph where
            each fact cites its source, and nothing true is ever overwritten.
          </motion.p>
          <motion.div {...enter(2)} className="mt-9 w-full max-w-md">
            <WaitlistForm onJoin={onJoin} idPrefix="hero" />
            <p className="mt-3 text-[13px] text-muted-foreground">
              Open source. Prefer your own servers? Self-host it{" "}
              <a href={SITE.github} className="text-foreground underline decoration-[var(--border)] underline-offset-4 hover:decoration-current">
                from GitHub
              </a>
              .
            </p>
          </motion.div>
          <motion.div {...enter(3)} className="mt-10 w-full max-w-xl">
            <CopyCommand label="Connect Claude Code" command={SITE.connect} tokens={CONNECT_TOKENS} />
          </motion.div>
          <motion.div {...enter(4)} className="mt-8 flex items-center gap-3 text-[13px] text-muted-foreground">
            <AgentLogos />
            <span>Works with any MCP client</span>
          </motion.div>
        </div>

        <motion.div {...enter(2)} className="min-w-0">
          <Handoff />
        </motion.div>
      </section>

      {/* ── What is Trove: the definition, answer-first ── */}
      <section aria-labelledby="what" className="border-t border-border bg-[var(--card)]">
        <div className="mx-auto grid w-full max-w-7xl gap-12 px-6 py-24 md:py-28 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] 2xl:max-w-[88rem]">
          <div>
            <SectionHead id="what" title="What is Trove?" />
            <p className="mt-6 max-w-xl text-pretty text-[17px] leading-relaxed text-foreground/85">{DEFINITION}</p>
          </div>
          <dl className="border-t border-border">
            {PILLARS.map((pillar) => (
              <div key={pillar.term} className="grid gap-x-8 gap-y-2 border-b border-border py-6 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
                <dt className="font-display text-lg font-medium leading-snug tracking-[-0.015em]">{pillar.term}</dt>
                <dd className="text-[15px] leading-relaxed text-muted-foreground">{pillar.body}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* ── How it works: three layers, deposited in order ── */}
      <section aria-labelledby="how" className="border-t border-border">
        <div className="mx-auto w-full max-w-7xl px-6 py-24 md:py-28 2xl:max-w-[88rem]">
          <SectionHead
            id="how"
            title="How does Trove work?"
            lede="Three verbs carry most of it. Raw material goes in once, distilled facts cite it, and any agent reads the result back in a later session."
          />
          {/* Laid down top to bottom like the core: raw source first, distilled belief last, darkest. */}
          <ol className="mt-14 overflow-hidden rounded-[18px] border border-border">
            {STEPS.map((step, i) => (
              <li
                key={step.verb}
                className="grid gap-x-10 gap-y-2 border-t border-[color-mix(in_srgb,var(--glacier)_22%,transparent)] px-6 py-7 first:border-t-0 sm:px-8 md:grid-cols-[9rem_minmax(0,18rem)_minmax(0,1fr)] md:items-baseline"
                style={{ background: `color-mix(in srgb, var(--strata, var(--glacier)) ${6 + i * 9}%, var(--background))` }}
              >
                <span className="font-mono text-[12px] tabular-nums text-muted-foreground">layer {i + 1}</span>
                <h3 className="text-xl font-medium tracking-[-0.02em]">
                  {step.title} <code className="ml-1 font-mono text-[14px] font-normal text-[var(--glacier)]">{step.verb}</code>
                </h3>
                <p className="text-[15px] leading-relaxed text-muted-foreground">{step.body}</p>
              </li>
            ))}
          </ol>

          <div className="mt-16 grid gap-10 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
            <div>
              <h3 className="text-2xl font-medium tracking-[-0.02em]">The whole toolset fits on one card</h3>
              <p className="mt-3 max-w-md text-[15px] leading-relaxed text-muted-foreground">
                Read-only keys see recall, grep and read. Write keys add the rest. Every call is scope-checked on the server.
              </p>
            </div>
            <table className="w-full text-left text-[14px]">
              <caption className="sr-only">Trove MCP tools</caption>
              <tbody>
                {VERBS.map((v) => (
                  <tr key={v.verb} className="border-t border-border last:border-b">
                    <th scope="row" className="w-32 py-3 pr-6 align-top font-mono text-[13px] font-normal text-foreground">
                      {v.verb}
                    </th>
                    <td className="py-3 text-muted-foreground">{v.body}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* ── Comparison: the question people actually type ── */}
      <section aria-labelledby="compare" className="border-t border-border bg-[var(--band)] text-[var(--band-fg)]">
        <div className="mx-auto w-full max-w-7xl px-6 py-24 md:py-28 2xl:max-w-[88rem]">
          <header className="max-w-2xl">
            <h2 id="compare" className="text-balance text-[clamp(1.75rem,3.4vw,2.6rem)] font-medium leading-[1.08] tracking-[-0.03em]">
              Why not just keep a notes file?
            </h2>
            <p className="mt-4 text-pretty text-[17px] leading-relaxed text-[var(--band-muted)]">
              A CLAUDE.md or rules file works until you have two agents, or a fact changes. Here is where the two part ways.
            </p>
          </header>
          <div className="mt-12 overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-[15px]">
              <thead>
                <tr className="text-[12px] uppercase tracking-[0.08em] text-[var(--band-muted)]">
                  <th scope="col" className="py-3 pr-6 font-mono font-normal"><span className="sr-only">Capability</span></th>
                  {COMPARISON.columns.map((c, i) => (
                    <th key={c} scope="col" className={`py-3 pr-6 font-mono font-normal ${i === 0 ? "text-[var(--band-accent)]" : ""}`}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {COMPARISON.rows.map((row) => (
                  <tr key={row.label} className="border-t border-[var(--band-line)]">
                    <th scope="row" className="py-4 pr-6 font-normal text-[var(--band-fg)]">{row.label}</th>
                    <td className="py-4 pr-6 font-medium text-[var(--band-fg)]">{row.trove}</td>
                    <td className="py-4 pr-6 text-[var(--band-muted)]">{row.other}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* ── Pricing ── */}
      <section id="pricing" className="border-t border-border">
        <div className="mx-auto w-full max-w-5xl px-6 py-24 md:py-28">
          <Pricing onJoin={() => onJoin()} />
        </div>
      </section>

      {/* ── FAQ ── */}
      <section aria-labelledby="faq" className="border-t border-border">
        <div className="mx-auto grid w-full max-w-7xl gap-12 px-6 py-24 md:py-28 lg:grid-cols-[minmax(0,0.7fr)_minmax(0,1.3fr)] 2xl:max-w-[88rem]">
          <SectionHead id="faq" title="Questions, answered" lede="The short version of what people ask before they connect an agent." />
          <Faq items={FAQ} />
        </div>
      </section>

      {/* ── Close ── */}
      <section aria-labelledby="close" className="border-t border-border bg-[var(--card)]">
        <div className="mx-auto flex w-full max-w-3xl flex-col items-center px-6 py-28 text-center md:py-36">
          <h2 id="close" className="text-balance text-[clamp(2.2rem,5vw,3.8rem)] font-medium leading-[1] tracking-[-0.04em]">
            One memory. Every agent.
          </h2>
          <p className="mt-5 max-w-md text-pretty text-[17px] text-muted-foreground">
            Stop re-explaining your project every session. Connect once, and let every agent start from what you already know.
          </p>
          <div className="mt-9 w-full max-w-md">
            <WaitlistForm onJoin={onJoin} idPrefix="footer" />
          </div>
        </div>
      </section>

      <footer className="border-t border-border">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-6 py-8 text-[13px] text-muted-foreground sm:flex-row sm:items-center sm:justify-between 2xl:max-w-[88rem]">
          <span>Trove · open source under AGPL-3.0</span>
          <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <a href={SITE.docs} className="inline-flex items-center gap-1 transition-colors hover:text-foreground">
              Quickstart <ArrowUpRight aria-hidden className="size-3" />
            </a>
            <a href="/llms.txt" className="transition-colors hover:text-foreground">llms.txt</a>
            <a href={SITE.github} target="_blank" rel="noreferrer noopener" className="transition-colors hover:text-foreground">
              GitHub
            </a>
            <button type="button" onClick={onConnectKey} className="transition-colors hover:text-foreground">
              Use an API key
            </button>
            <button type="button" onClick={onLogin} className="transition-colors hover:text-foreground">
              Log in
            </button>
          </nav>
        </div>
      </footer>
    </main>
  );
}
