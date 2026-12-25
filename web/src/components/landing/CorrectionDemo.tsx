import { useRef, useState } from "react";
import { ArrowRight, History, RotateCcw } from "lucide-react";
import { AGENTS, POLICY, RULE } from "@/content/policy";
import { CrossedOut } from "./Stroke";

// Each agent has a distinct pixel silhouette, like a tiny thermal print.
const shapes = [
  "M5 1h4v1H8v2h3v1h1v2h2v4h-2v1H2v-1H0V7h2V5h1V4h3V2H5zM4 7v3h2V7zm4 0v3h2V7z",
  "M2 1h2v2h6V1h2v4h1v1h1v5h-2V9h-1v3H9v-2H5v2H3V9H2v2H0V6h1V5h1zm2 4v2h2V5zm4 0v2h2V5z",
  "M5 1h4v1h2v2h1v2h1v4h1v2h-3v-2H9v2H5v-2H3v2H0v-2h1V6h1V4h1V2h2zM4 5v3h2V5zm4 0v3h2V5z",
];

export function Agent({ index }: { index: number }) {
  return (
    <svg viewBox="0 0 14 13" aria-hidden className="agent" fill="currentColor" fillRule="evenodd">
      <path d={shapes[index % shapes.length]} />
    </svg>
  );
}

export function Masthead({ label }: { label: string }) {
  return (
    <header className="flex items-center justify-between gap-2">
      <strong className="inline-flex items-center gap-1 font-display text-xl font-semibold tracking-tighter">
        <svg viewBox="0 0 48 48" className="size-5" fill="none" aria-hidden>
          <path stroke="currentColor" strokeWidth="16" d="M2 15h9a13 13 0 0 1 13 13v13M46 15h-9a13 13 0 0 0-13 13v13" />
        </svg>
        Trove
      </strong>
      <small className="font-mono text-xs uppercase tracking-wider">{label}</small>
    </header>
  );
}

const descriptions = {
  initial: "The note says 30 days. Annual renewals from Dec 1 now get 14.",
  pending: "Support and billing got version 2. Sales still has the old note until it checks again.",
  current: RULE.after,
  past: RULE.before + " This is what Trove returned before your edit.",
};

export function CorrectionDemo({ corrected, onChange }: { corrected: boolean; onChange: (value: boolean) => void }) {
  const [stage, setStage] = useState<"pending" | "current" | "past">("pending");
  const mainAction = useRef<HTMLButtonElement>(null);
  const pending = corrected && stage === "pending";
  const past = stage === "past";
  const latest = corrected && !past;
  const version = latest ? 2 : 1;

  function advance() {
    if (!corrected) onChange(true);
    else setStage(stage === "current" ? "past" : "current");
  }

  return (
    <figure id="correction-demo" className="printer" aria-label="Sample refund policy and lookup receipts">
      <figcaption className="housing" aria-hidden>
        <i />
        <i />
      </figcaption>
      <section className="feed" aria-label="Lookup results">
        <article className="paper printout" data-print={corrected ? stage : undefined}>
          <Masthead label="Sample receipts" />
          <h2>{RULE.question}</h2>
          <section aria-live="polite" aria-atomic="true">
            <p className="font-mono text-xs uppercase tracking-wide">Trove returned</p>
            <ul className="readers">
              {AGENTS.map((name, index) => {
                const updated = latest && !(pending && index === 2);
                return (
                  <li key={name} className="flex items-center gap-3">
                    <Agent index={index} />
                    {name}
                    <strong key={String(updated)} className="ml-auto flex items-center gap-4">
                      {updated && <CrossedOut seed={index + 1} wait={180 + index * 160}>{String(POLICY[0].days)}</CrossedOut>}
                      {POLICY[updated ? 1 : 0].days} days
                    </strong>
                  </li>
                );
              })}
            </ul>
            <p className="flex items-center justify-between gap-2 font-mono text-xs uppercase tracking-wide">
              {past ? "Earlier lookups" : pending ? "Sales chat open" : latest ? "All three checked again" : "Annual refunds"}
              <b>{pending ? "Still on v1" : `Version ${version}`}</b>
            </p>
            {/* Reserve the tallest message so the controls stay under the pointer. */}
            <section className="terms">
              {Object.entries(descriptions).map(([key, text]) => (
                <p key={key} aria-hidden={key !== (corrected ? stage : "initial")}>{text}</p>
              ))}
            </section>
          </section>
          <footer className="flex gap-2">
            <button type="button" ref={mainAction} className="ink-button grow" onClick={advance}>
              {pending ? "Run sales lookup" : latest ? "Earlier receipts" : past ? "Latest receipts" : "Cross out 30 days"}
              {latest && !pending ? <History size={18} aria-hidden /> : <ArrowRight aria-hidden size={19} />}
            </button>
            {corrected && (
              <button type="button" className="reset" aria-label="Reset sample" title="Reset sample"
                onClick={() => { setStage("pending"); onChange(false); mainAction.current?.focus({ preventScroll: true }); }}>
                <RotateCcw size={18} aria-hidden />
              </button>
            )}
          </footer>
        </article>
      </section>
    </figure>
  );
}
