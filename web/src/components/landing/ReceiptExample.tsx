import { useState } from "react";
import { ArrowLeft, ArrowRight, CircleCheck, CircleHelp, FileText, MessageSquareText, TriangleAlert } from "lucide-react";
import { POLICY } from "@/content/policy";

// These dates are example customer data supplied by the app, not fields on a Trove receipt.
const renewals = [
  { label: "Nov 29", icon: CircleCheck, result: "Correct. The 30-day rule still applied on November 29." },
  { label: "Dec 1", icon: TriangleAlert, result: "The agent quoted the old terms. This renewal gets 14 days." },
  { label: "Unknown", icon: CircleHelp, result: "Check the renewal date to see which policy applies." },
];

export function ReceiptExample({ sources, onToggle }: { sources: boolean; onToggle: () => void }) {
  const [renewal, setRenewal] = useState(0);
  return (
    <figure
      id="sample-lookup"
      tabIndex={-1}
      aria-label="Sample support agent lookup"
      className="receipt relative min-w-0 scroll-mt-4 rounded-lg border border-input bg-card focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
    >
      <figcaption className="flex items-center gap-2 border-b px-4 py-4 text-xs text-muted-foreground sm:px-7 sm:text-sm">
        <MessageSquareText aria-hidden className="size-4" /> Support agent
        <small className="ml-auto font-mono text-xs">Sample lookup</small>
      </figcaption>
      <section className="px-4 pt-5 pb-4 sm:px-7 sm:pt-6 sm:pb-5" aria-labelledby="lookup-question">
        <h2 id="lookup-question" className="max-w-md text-balance text-xl font-medium tracking-tight sm:text-2xl">
          The agent quoted a 30-day refund window. Was it right?
        </h2>
        {/* Sharing the cell reserves enough room for either view at every width. */}
        <section className="mt-4 grid items-center sm:mt-5">
          <ol className="relative col-start-1 row-start-1 flex justify-between gap-4 text-xs text-muted-foreground aria-hidden:invisible sm:text-sm" aria-hidden={sources}>
            {POLICY.map(({ title, days }, i) => (
              <li key={title}>
                <p>{i === 0 ? "Agent retrieved" : "New policy"}</p>
                <p className={`my-1 font-display text-3xl font-medium tracking-tighter transition-colors motion-reduce:transition-none sm:text-4xl xl:text-5xl ${i === renewal ? "text-primary" : "text-foreground"}`}>
                  {days} days
                </p>
                <p>{i === 0 ? "Before Dec 1" : "From Dec 1"}</p>
                {i === 0 && <ArrowRight aria-hidden className="absolute top-1/2 left-1/2 size-5 -translate-1/2" />}
              </li>
            ))}
          </ol>
          <section id="lookup-sources" className="col-start-1 row-start-1 space-y-3 text-sm leading-snug aria-hidden:invisible" aria-hidden={!sources}>
            {POLICY.map(({ title, quote }, i) => (
              <blockquote key={title}>
                <cite className={`mb-1 block text-xs font-medium not-italic ${i === renewal ? "text-primary" : "text-muted-foreground"}`}>{title}</cite>
                &ldquo;{quote}&rdquo;
              </blockquote>
            ))}
          </section>
        </section>
      </section>
      <section className="mx-4 border-t py-4 sm:mx-7 sm:py-5" aria-label="Check the sample renewal">
        <header className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm">
          <p id="renewal-label" className="text-muted-foreground">Renewal date</p>
          <fieldset aria-labelledby="renewal-label" className="flex rounded-md border border-input p-0.5">
            {renewals.map(({ label }, i) => (
              <button type="button" key={label} aria-pressed={i === renewal} onClick={() => setRenewal(i)}
                className="rounded-sm px-2.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-muted aria-pressed:text-primary sm:px-3">
                {label}
              </button>
            ))}
          </fieldset>
        </header>
        <ul className="mt-4 grid text-sm leading-5" aria-live="polite" aria-atomic="true">
          {renewals.map(({ label, result, icon: Icon }, i) => (
            <li key={label} className="col-start-1 row-start-1 flex items-start gap-2 aria-hidden:invisible" aria-hidden={i !== renewal}>
              <Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${i === 0 ? "text-primary" : "text-muted-foreground"}`} />
              {result}
            </li>
          ))}
        </ul>
      </section>
      <button
        className="flex w-full items-center gap-2 border-t px-4 py-4 text-xs text-muted-foreground hover:bg-muted focus-visible:-outline-offset-4 sm:px-7 sm:text-sm"
        type="button"
        aria-expanded={sources}
        aria-controls="lookup-sources"
        onClick={onToggle}
        onKeyDown={(event) => { if (sources && event.key === "Escape") onToggle(); }}
      >
        <FileText aria-hidden className="size-4" /> Refund policy
        <strong className="ml-auto font-medium text-foreground">{sources ? "Back to lookup" : "View sources"}</strong>
        {sources ? <ArrowLeft className="size-4" aria-hidden /> : <ArrowRight className="size-4" aria-hidden />}
      </button>
    </figure>
  );
}
