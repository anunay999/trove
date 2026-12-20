import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowRight, Check, CreditCard, FileText, Headset, RotateCcw, Store, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AGENTS, RULE } from "@/content/policy";

const ICONS = [Headset, CreditCard, Store];
// Sample answers. Under the corrected rule, only renewals from December 1 change.
const RENEWALS = [
  { label: "Nov 29", days: 30 },
  { label: "Dec 1", days: 14 },
] as const;

export function CorrectionDemo() {
  const [corrected, setCorrected] = useState(false);
  const [renewal, setRenewal] = useState<(typeof RENEWALS)[number]>(RENEWALS[1]);
  const days = corrected ? renewal.days : 30;
  const right = days === renewal.days;
  const Mark = right ? Check : X;

  const card = useRef<HTMLElement>(null);

  // Each button removes itself, so hand keyboard focus to the control that replaces it.
  function show(next: boolean) {
    flushSync(() => {
      setCorrected(next);
      setRenewal(RENEWALS[1]);
    });
    card.current?.querySelector<HTMLElement>(next ? "[aria-pressed=true]" : "[data-correct]")?.focus({ preventScroll: true });
  }

  return (
    <figure ref={card} id="correction-demo" aria-label="Sample: correct a refund rule" className="demo relative min-w-0 rounded-lg border border-input bg-card">
      <figcaption className="flex min-h-12 items-center gap-2 border-b px-4 text-xs text-muted-foreground sm:px-7 sm:text-sm">
        Sample customer question
        <button type="button" onClick={() => show(false)} disabled={!corrected}
          className="ml-auto flex min-h-11 items-center gap-1.5 font-medium hover:text-primary disabled:invisible">
          <RotateCcw className="size-3.5" aria-hidden /> Reset
        </button>
      </figcaption>
      <section className="px-4 pt-5 pb-2 sm:px-7 sm:pt-6" aria-labelledby="demo-question">
        <h2 id="demo-question" className="grid text-balance text-xl font-medium tracking-tight sm:text-2xl">
          {RENEWALS.map((choice) => (
            <span key={choice.label} aria-hidden={choice !== renewal} className="col-start-1 row-start-1 aria-hidden:invisible">
              &ldquo;I renewed on {choice.label}. What&rsquo;s my refund window?&rdquo;
            </span>
          ))}
        </h2>
        <ul className="mt-3 divide-y sm:mt-4">
          {AGENTS.map((name, i) => {
            const Icon = ICONS[i]!;
            return (
              <li key={name} className="flex items-center justify-between gap-4 py-2 text-sm sm:py-2.5">
                <p className="flex items-center gap-2 text-muted-foreground"><Icon aria-hidden className="size-4" />{name}</p>
                {/* Remounting replays the settle animation as the correction reaches each agent. */}
                <p key={`${corrected}-${renewal.label}`} data-settle={corrected ? i : undefined}
                  className={`flex items-center gap-2.5 font-display text-2xl font-medium tracking-tight tabular-nums ${right ? "text-primary" : "text-foreground"}`}>
                  {days} days
                  <Mark className={`size-4 ${right ? "" : "text-muted-foreground"}`} role="img" aria-label={right ? "Right" : "Wrong"} />
                </p>
              </li>
            );
          })}
        </ul>
      </section>
      <section className="border-t px-4 pt-4 pb-4 text-sm sm:px-7 sm:pt-5 sm:pb-6" aria-label="Refund rule">
        <p className="flex items-center gap-2 text-xs text-muted-foreground sm:text-sm">
          <FileText aria-hidden className="size-4" /> Refund rule
          <small className="ml-auto text-xs whitespace-nowrap">{corrected ? "Version 2. Version 1 kept." : "Version 1, out of date"}</small>
        </p>
        {/* Both states share a grid cell so the card keeps its height. */}
        <section className="mt-2 grid leading-relaxed" aria-live="polite">
          {[RULE.before, RULE.after].map((text, version) => {
            const shown = corrected === Boolean(version);
            return (
              <p key={text} aria-hidden={!shown} data-settle={shown && corrected ? 0 : undefined}
                className="col-start-1 row-start-1 text-pretty aria-hidden:invisible">
                {text}
                {!version && <span className="block text-muted-foreground">You changed it to 14 days from December 1.</span>}
              </p>
            );
          })}
        </section>
        {corrected ? (
          <fieldset className="mt-4 flex min-h-11 items-center justify-between gap-3">
            <legend className="sr-only">Customer renewed on</legend>
            <small aria-hidden className="text-xs text-muted-foreground sm:text-sm">Customer renewed</small>
            <section className="flex rounded-md border border-input bg-muted p-0.5">
              {RENEWALS.map((choice) => (
                <button type="button" key={choice.label} aria-pressed={choice === renewal} onClick={() => setRenewal(choice)}
                  className="min-h-9 rounded-sm px-3 text-xs font-medium hover:bg-card aria-pressed:bg-background aria-pressed:text-primary sm:px-4 sm:text-sm">
                  {choice.label}
                </button>
              ))}
            </section>
          </fieldset>
        ) : (
          <Button data-correct variant="outline" onClick={() => show(true)} className="mt-4 h-11 w-full gap-2 font-semibold">
            Correct the rule <ArrowRight aria-hidden />
          </Button>
        )}
      </section>
    </figure>
  );
}
