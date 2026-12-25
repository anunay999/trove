import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, FileText, UserRound } from "lucide-react";
import { SOURCES, USE_CASES, USE_CASES_HEADING } from "@/content/useCases";

type Case = (typeof USE_CASES)[keyof typeof USE_CASES];

function Scene({ use, className = "", children }: { use: Case; className?: string; children: ReactNode }) {
  return (
    <article className={`scene flex flex-col gap-8 rounded-lg p-5 sm:p-7 ${className}`}>
      <h3 className="text-balance text-2xl leading-tight font-medium tracking-tight">
        {use.name} <span className="block opacity-65">{use.pitch}</span>
      </h3>
      <figure className="mt-auto" aria-label={`Sample: ${use.name}`}>{children}</figure>
    </article>
  );
}

function Source({ children }: { children: ReactNode }) {
  return <p className="flex items-center gap-2 text-sm opacity-70"><FileText aria-hidden className="size-4 shrink-0" />{children}</p>;
}

/** The logo's joining paths at full size: every kind of knowledge runs into one brain. */
function CompanyBrain() {
  const [at, setAt] = useState(0);
  const { ask, answer, note } = SOURCES[at]!;
  return (
    <article className="scene brain rounded-lg bg-primary p-5 text-primary-foreground sm:p-8 lg:p-10">
      <h3 className="text-balance font-medium tracking-tighter">
        {USE_CASES.brain.name} <span className="block opacity-60">{USE_CASES.brain.pitch}</span>
      </h3>
      <figure className="brain-flow" aria-label="Sample: ask the company brain">
        <ul>
          {SOURCES.map(({ source }, i) => (
            <li key={source}>
              <button type="button" aria-pressed={i === at} onClick={() => setAt(i)}>{source}</button>
            </li>
          ))}
        </ul>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" fill="none" stroke="currentColor" aria-hidden>
          {SOURCES.map(({ source }, i) => {
            const y = (100 * (i + 0.5)) / SOURCES.length;
            const path = `M0 ${y}C55 ${y} 45 50 100 50`;
            return (
              <g key={source} data-on={i === at || undefined}>
                <path d={path} /><path className="flow" d={path} />
              </g>
            );
          })}
        </svg>
        <svg viewBox="0 0 48 48" className="brain-mark" fill="none" aria-hidden>
          <path stroke="currentColor" strokeWidth="9" d="M4 15h7a13 13 0 0 1 13 13v13M44 15h-7a13 13 0 0 0-13 13v13" />
        </svg>
        <figcaption key={at} aria-live="polite" className="flex flex-col justify-center rounded-lg bg-background p-5 text-foreground sm:p-7">
          <p className="text-muted-foreground sm:text-lg">&ldquo;{ask}&rdquo;</p>
          <p className="mt-3 mb-5 text-pretty font-display text-xl leading-snug font-medium tracking-tight sm:text-2xl">{answer}</p>
          <Source>{note}</Source>
        </figcaption>
      </figure>
    </article>
  );
}

function Coding() {
  const { answer, note } = USE_CASES.coding;
  return (
    <Scene use={USE_CASES.coding} className="border bg-card md:col-span-2 lg:col-span-7">
      <section className="grid gap-3 text-sm sm:grid-cols-2">
        <section className="rounded-md border border-input bg-background p-4">
          <p className="font-mono text-muted-foreground">Claude Code</p>
          <p className="mt-6 leading-relaxed">{answer}</p>
          <p className="mt-4 text-primary">Saved to Trove</p>
        </section>
        <section className="rounded-md border border-primary bg-background p-4">
          <p className="font-mono text-muted-foreground">Codex, the next day</p>
          <p className="mt-6 text-muted-foreground">Speed up the revenue report</p>
          <p className="mt-2 leading-relaxed">I&rsquo;ll tune the SQL. Your team already ruled out the ORM.</p>
          <p className="mt-4 flex items-center gap-2 text-muted-foreground"><FileText aria-hidden className="size-4" />{note}</p>
        </section>
      </section>
    </Scene>
  );
}

function OnCall() {
  const { note } = USE_CASES.onCall;
  return (
    <Scene use={USE_CASES.onCall} className="bg-(--deep) lg:col-span-5">
      <p className="font-mono text-xs leading-loose text-foreground/60 sm:text-sm">
        02:14:07 checkout slow<br />
        02:14:09 <mark className="bg-primary px-1.5 py-0.5 text-primary-foreground">POOL_TIMEOUT</mark>
      </p>
      <p className="mt-5 text-pretty text-lg leading-snug">The nightly export held every connection. Move it to the replica.</p>
      <section className="mt-4"><Source>{note}</Source></section>
    </Scene>
  );
}

function Support() {
  return (
    <Scene use={USE_CASES.support} className="border bg-card lg:col-span-5">
      <p className="ml-auto flex w-fit items-center gap-3 rounded-lg bg-muted px-4 py-3">Can I pause my plan? <UserRound aria-hidden className="size-4 opacity-60" /></p>
      <p className="mt-3 flex w-fit items-center gap-3 rounded-lg bg-primary px-4 py-3 font-medium text-primary-foreground"><Bot aria-hidden className="size-4" /> Yes, for up to 60 days.</p>
      <p className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-1 border-t pt-4 text-sm">
        <span className="flex items-center gap-2 text-muted-foreground"><FileText aria-hidden className="size-4" />{USE_CASES.support.note}</span>
        <del className="text-muted-foreground">90 days</del> <ins className="text-primary no-underline">60 days</ins>
      </p>
    </Scene>
  );
}

const REPORTS = [["Weekly report", "5,140"], ["Board deck", "3,977"], ["Churn agent", "4,812"]] as const;

/** The three reports disagree until the card is on screen, then settle on one figure. */
function Analytics() {
  const card = useRef<HTMLUListElement>(null);
  const [agreed, setAgreed] = useState(false);
  useEffect(() => {
    let timer = 0;
    const seen = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      seen.disconnect();
      timer = window.setTimeout(() => setAgreed(true), 1100);
    }, { threshold: 1 });
    seen.observe(card.current!);
    return () => { seen.disconnect(); window.clearTimeout(timer); };
  }, []);
  return (
    <Scene use={USE_CASES.analytics} className="bg-(--signal-strong) text-primary-foreground md:col-span-2 lg:col-span-7">
      <ul ref={card} className="grid gap-x-6 sm:grid-cols-3" data-agreed={agreed || undefined}>
        {REPORTS.map(([name, count]) => (
          <li key={name} className="flex items-baseline justify-between gap-3 border-t border-current py-2 sm:block sm:py-3">
            <p className="text-sm">{name}</p>
            <p className="reports grid text-right font-display text-3xl font-medium tracking-tighter tabular-nums sm:mt-2 sm:text-left sm:text-5xl">
              <span aria-hidden={agreed}>{count}</span><span aria-hidden={!agreed}>4,812</span>
            </p>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-pretty text-sm">{USE_CASES.analytics.answer}</p>
    </Scene>
  );
}

function Sales() {
  return (
    <Scene use={USE_CASES.sales} className="border bg-card lg:col-span-4">
      <blockquote className="text-pretty text-lg leading-relaxed text-muted-foreground">
        &ldquo;Sure, we&rsquo;ll <mark className="bg-primary box-decoration-clone px-0.5 text-primary-foreground">keep your current pricing through June</mark> and check in every quarter.&rdquo;
      </blockquote>
      <section className="mt-5"><Source>{USE_CASES.sales.note}</Source></section>
    </Scene>
  );
}

function Audits() {
  const [day, setDay] = useState(3);
  const current = day >= 9;
  return (
    <Scene use={USE_CASES.audits} className="border bg-card lg:col-span-4">
      <output htmlFor="audit-day" className="block">
        <strong className="block font-display text-5xl font-medium tracking-tighter tabular-nums">{current ? 60 : 90} days</strong>
        <span className="mt-2 block text-sm text-muted-foreground">{USE_CASES.support.note}, version {current ? 2 : 1}</span>
      </output>
      <label className="mt-5 block text-sm">
        March {day}
        <input id="audit-day" type="range" min={1} max={14} value={day} onChange={(event) => setDay(Number(event.target.value))}
          aria-valuetext={`March ${day}`} className="mt-1 block h-8 w-full cursor-pointer accent-primary" />
      </label>
    </Scene>
  );
}

function Product() {
  return (
    <Scene use={USE_CASES.product} className="border bg-card md:col-span-2 lg:col-span-4">
      <section className="rounded-md bg-foreground p-4 text-background">
        <p className="flex justify-between text-sm"><span>Priya&rsquo;s report</span><span>Monday</span></p>
        <p className="mt-5 font-display text-4xl font-medium tracking-tighter tabular-nums">&euro;48,210</p>
        <p className="mt-1 text-sm opacity-70">Page 1 of 1</p>
      </section>
      <p className="mt-4 text-pretty text-sm text-muted-foreground">One page, in euros, every Monday. Priya only had to ask once.</p>
    </Scene>
  );
}

export function UseCases() {
  return (
    <section id="use-cases" className="site-width border-t py-12 sm:py-20" aria-labelledby="use-cases-heading">
      <header className="mb-8 sm:mb-12">
        <h2 id="use-cases-heading" className="text-balance font-medium tracking-tighter">
          {USE_CASES_HEADING[0]} <span className="text-primary lg:block">{USE_CASES_HEADING[1]}</span>
        </h2>
        <p className="mt-4 text-sm text-muted-foreground">Every example here uses sample data.</p>
      </header>
      <CompanyBrain />
      <section className="mt-4 grid gap-4 md:grid-cols-2 lg:grid-cols-12">
        <Coding /><OnCall /><Support /><Analytics /><Sales /><Audits /><Product />
      </section>
    </section>
  );
}
