import { useState, type ReactNode } from "react";
import { FileText } from "lucide-react";
import { SOURCES, USE_CASES, USE_CASES_HEADING } from "@/content/useCases";
import { Agent, Masthead } from "./CorrectionDemo";
import { CrossedOut } from "./Stroke";

type Case = (typeof USE_CASES)[keyof typeof USE_CASES];

function Source({ children }: { children: ReactNode }) {
  return <p className="source"><FileText aria-hidden />{children}</p>;
}

function Receipt({ use, className, children }: { use: Case; className: string; children: ReactNode }) {
  return (
    <article className={`paper receipt ${className}`}>
      <small className="tag">Sample</small>
      <h3>{use.name}<span>{use.pitch}</span></h3>
      <figure aria-label={`Sample: ${use.name}`}>{children}</figure>
    </article>
  );
}

function CompanyBrain() {
  const [at, setAt] = useState(0);
  const { ask, answer, note } = SOURCES[at]!;
  return (
    <article className="paper receipt brain">
      <Masthead label="Sample lookup" />
      <section>
        <header>
          <h3>{USE_CASES.brain.name}<span>{USE_CASES.brain.pitch}</span></h3>
          <nav aria-label="What to ask about">
            {SOURCES.map(({ source }, i) => (
              <button type="button" key={source} aria-pressed={i === at} onClick={() => setAt(i)}>{source}</button>
            ))}
          </nav>
        </header>
        <figure key={at} aria-live="polite">
          <p className="ask">&ldquo;{ask}&rdquo;</p>
          <blockquote>{answer}</blockquote>
          <Source>{note}</Source>
        </figure>
      </section>
    </article>
  );
}

const RECEIPTS = [{ day: "March 3", limit: 90 }, { day: "March 10", limit: 60 }] as const;

function Audits() {
  const [at, setAt] = useState(0);
  const { day, limit } = RECEIPTS[at]!;
  return (
    <Receipt use={USE_CASES.audits} className="third carbon">
      <p className="ask">&ldquo;{USE_CASES.audits.ask}&rdquo;</p>
      <p className="versions" aria-live="polite">
        <CrossedOut on={at > 0} seed={5} wait={0}>90 days</CrossedOut>
        {at > 0 && <b>{limit} days</b>}
      </p>
      <nav aria-label="Sample receipts">
        {RECEIPTS.map((receipt, i) => (
          <button type="button" key={receipt.day} aria-pressed={i === at} onClick={() => setAt(i)}>{receipt.day}</button>
        ))}
      </nav>
      <Source>Receipt from {day}, version {at + 1}</Source>
    </Receipt>
  );
}

export function UseCases() {
  const { coding, onCall, analytics, sales, support, product } = USE_CASES;
  return (
    <section id="use-cases" className="examples" aria-labelledby="case-heading">
      <article className="site-width">
        <header>
          <h2 id="case-heading">{USE_CASES_HEADING}</h2>
          <p>Trove supplies the notes. Your model writes the answer. All examples are samples.</p>
        </header>
        <section className="wall">
          <CompanyBrain />
          <Receipt use={coding} className="wide">
            <ol className="days">
              <li>
                <p className="who"><Agent index={1} /> Claude Code, Monday</p>
                <p className="swap"><CrossedOut seed={2}>ORM</CrossedOut> SQL</p>
                <p>{coding.answer}</p>
                <Source>Saved as {coding.note}</Source>
              </li>
              <li>
                <p className="who"><Agent index={2} /> Codex, Tuesday</p>
                <p className="ask">Speed up the revenue report</p>
                <p className="big">I&rsquo;ll tune the SQL. Your team already ruled out the ORM.</p>
                <Source>{coding.note}</Source>
              </li>
            </ol>
          </Receipt>
          <Receipt use={onCall} className="narrow carbon">
            <p className="log">02:14:07 checkout slow<br />02:14:09 <mark>POOL_TIMEOUT</mark></p>
            <p className="big">The nightly export held every connection. Move it to the replica.</p>
            <Source>{onCall.note}</Source>
          </Receipt>
          <Receipt use={analytics} className="wide">
            <ul className="reports">
              <li>Weekly report <CrossedOut seed={7}>anyone who signed up</CrossedOut></li>
              <li>Board deck <CrossedOut seed={8} wait={650}>any paid account</CrossedOut></li>
              <li>Churn agent <CrossedOut seed={9} wait={1050}>anyone who logged in</CrossedOut></li>
            </ul>
            <p className="ask">Now all three look up one note:</p>
            <blockquote className="big">{analytics.answer}</blockquote>
            <Source>{analytics.note}</Source>
          </Receipt>
          <Receipt use={sales} className="narrow">
            <p className="ask">&ldquo;{sales.ask}&rdquo;</p>
            <blockquote className="big">&ldquo;Sure, we&rsquo;ll <mark>keep your current pricing through June</mark> and check in every quarter.&rdquo;</blockquote>
            <Source>Saved from {sales.note}</Source>
          </Receipt>
          <Receipt use={support} className="third">
            <p className="ask">&ldquo;Can I pause my plan?&rdquo;</p>
            <p className="big">Yes. Once a year, for up to 60 days.</p>
            <Source>{support.note}</Source>
          </Receipt>
          <Audits />
          <Receipt use={product} className="third">
            <p className="ask">Priya&rsquo;s report, every Monday</p>
            <p className="amount">&euro;48,210</p>
            <p>One page, in euros, as Priya asked.</p>
            <Source>{product.note}</Source>
          </Receipt>
        </section>
      </article>
    </section>
  );
}
