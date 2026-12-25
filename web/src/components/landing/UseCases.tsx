import { useState } from "react";
import { ArrowLeft, ArrowRight, FileText } from "lucide-react";
import { RULE } from "@/content/policy";
import { SOURCES, USE_CASES, USE_CASES_HEADING } from "@/content/useCases";
import { Agent, Masthead } from "./CorrectionDemo";

const otherCases = Object.values(USE_CASES).slice(1);

export function UseCases({ corrected }: { corrected: boolean }) {
  // The policy just edited in the printer is also a company brain lookup.
  const [position, setPosition] = useState(corrected ? SOURCES.length : 0);
  const topics = [...SOURCES, {
    source: "Refunds",
    note: "Annual refunds, version " + (corrected ? 2 : 1),
    ask: RULE.question,
    answer: corrected ? RULE.after : RULE.before,
  }];
  const roll = [...topics, ...otherCases];
  const sample = roll[position]!;
  const which = Math.max(0, position - topics.length + 1);
  return (
    <section id="use-cases" className="examples" aria-labelledby="case-heading">
      <article className="site-width">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <h2 id="case-heading" className="site-heading">{USE_CASES_HEADING}</h2>
          <p className="text-lg tracking-tight">Trove supplies the notes. Your model writes the answer.</p>
        </header>
        <section className="case-grid">
          <nav aria-label="Use cases">
            {Object.values(USE_CASES).map(({ name }, index) => (
              <button type="button" key={name} aria-pressed={index === which}
                onClick={() => setPosition(index === 0 ? 0 : topics.length + index - 1)}>
                <small className="font-mono">0{index + 1}</small>
                {name}
                <ArrowRight aria-hidden />
              </button>
            ))}
          </nav>
          <article className="paper example" aria-live="polite" aria-atomic="true">
            <Masthead label="Sample lookup" />
            <section key={sample.note}>
              <h3>{sample.ask}</h3>
              <p className="flex items-center gap-2 font-mono text-xs uppercase tracking-wide">
                <Agent index={which} /> Trove returned
              </p>
              <blockquote>{sample.answer}</blockquote>
              <p className="flex items-center gap-2 text-sm font-medium">
                <FileText size={16} aria-hidden /> {sample.note}
              </p>
            </section>
            <footer className="flex items-center justify-between gap-2">
              <button type="button" aria-label="Previous sample" className="reset"
                onClick={() => setPosition((position + roll.length - 1) % roll.length)}>
                <ArrowLeft aria-hidden size={18} />
              </button>
              <small className="font-mono text-sm">{position + 1} / {roll.length}</small>
              <button type="button" aria-label="Next sample" className="ink-button"
                onClick={() => setPosition((position + 1) % roll.length)}>
                <ArrowRight aria-hidden size={18} />
              </button>
            </footer>
          </article>
        </section>
      </article>
    </section>
  );
}
