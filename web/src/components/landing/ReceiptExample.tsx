import { useState } from "react";
import { ArrowLeft, ArrowRight, History, MessageSquareText } from "lucide-react";
import { POLICY } from "@/content/policy";

export function ReceiptExample() {
  const [sources, setSources] = useState(false);
  const Arrow = sources ? ArrowLeft : ArrowRight;
  return (
    <figure className="receipt relative min-w-0 rounded-lg border border-input bg-card" aria-label="Example recall from a support agent">
      <figcaption className="flex items-center gap-2 border-b px-4 py-4 text-xs text-muted-foreground sm:px-7 sm:text-sm">
        <MessageSquareText aria-hidden className="size-4" /> Support agent
        <small className="ml-auto font-mono text-xs">Example receipt</small>
      </figcaption>
      <section className="px-4 py-5 sm:p-7" aria-labelledby="lookup-question">
        <h2 id="lookup-question" className="max-w-md text-pretty text-xl font-medium tracking-tight sm:text-2xl">
          Which refund policy did the agent retrieve?
        </h2>
        {/* Stack both views in one cell so the longer state sets the height at any width. */}
        <section className="mt-4 grid items-center sm:mt-6" aria-live="polite">
          <ol className="relative col-start-1 row-start-1 grid grid-cols-2 items-center gap-x-6 text-sm text-muted-foreground aria-hidden:invisible" aria-hidden={sources}>
            {POLICY.map(({ when, days, title }, i) => (
              <li key={title} className={i ? "col-start-2 row-start-1 justify-self-end sm:justify-self-center" : "col-start-1 row-start-1"}>
                <p>{when}</p>
                <p className={`my-1 font-display text-2xl font-medium tracking-tighter sm:text-4xl ${i ? "text-primary" : "text-foreground"}`}>
                  {days} days
                </p>
                <p className="text-xs sm:text-sm">{title}</p>
                {i === 0 && <ArrowRight aria-hidden className="absolute top-1/2 left-1/2 size-5 -translate-1/2" />}
              </li>
            ))}
          </ol>
          <section id="lookup-sources" className="col-start-1 row-start-1 space-y-2 text-sm text-muted-foreground aria-hidden:invisible sm:text-base" aria-hidden={!sources}>
            {POLICY.map(({ title, quote }) => (
              <blockquote key={title}>
                <cite className="block text-xs font-medium text-primary not-italic sm:text-sm">{title}</cite>
                &ldquo;{quote}&rdquo;
              </blockquote>
            ))}
          </section>
        </section>
      </section>
      <button
        className="flex w-full items-center gap-2 border-t px-4 py-4 text-xs text-muted-foreground hover:bg-muted focus-visible:-outline-offset-4 sm:px-7 sm:text-sm"
        type="button"
        aria-expanded={sources}
        aria-controls="lookup-sources"
        onClick={() => setSources(!sources)}
        onKeyDown={(event) => { if (event.key === "Escape") setSources(false); }}
      >
        <History aria-hidden className="size-4" /> 1 revision
        <strong className="ml-auto font-medium text-foreground">{sources ? "Back to receipt" : "View sources"}</strong>
        <Arrow className="size-4" aria-hidden />
      </button>
    </figure>
  );
}
