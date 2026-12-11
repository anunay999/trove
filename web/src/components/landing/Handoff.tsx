import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import "./handoff.css";

/**
 * The hero: one agent is told something; days later a different agent asks,
 * and Trove answers in milliseconds with the receipt.
 *
 * Three short scenes rotate so it reads as a pattern, not a demo. Everything
 * is fast and hard-edged: a fact is typed, a pulse carries it down the wire
 * into Trove, the old belief is struck (never deleted), and later a pulse
 * carries the answer out to the other agent.
 */

type Scene = {
  writer: string;
  wrote: string;
  fact: string;
  from: string;
  /** What Trove keeps: the fact, distilled. */
  stored: string;
  old?: { text: string; from: string };
  later: string;
  reader: string;
  read: string;
  ask: string;
  answer: string;
  receipt: string;
  ms: number;
};

const SCENES: Scene[] = [
  {
    writer: "Claude Code",
    wrote: "Mon 10:02",
    fact: "Refunds are 14 days now, not 30.",
    from: "the pricing call",
    stored: "Refund window: 14 days",
    old: { text: "Refund window: 30 days", from: "FAQ, Oct 2" },
    later: "3 days later",
    reader: "Cursor",
    read: "Thu 16:40",
    ask: "What's our refund window?",
    answer: "14 days.",
    receipt: "Pricing call, Dec 10 · replaced the 30-day rule",
    ms: 38,
  },
  {
    writer: "Codex",
    wrote: "Tue 09:15",
    fact: "No deploys after Friday noon.",
    from: "the incident review",
    stored: "Deploy freeze: Fridays from noon",
    later: "3 days later",
    reader: "Claude Code",
    read: "Fri 15:20",
    ask: "Can I ship this now?",
    answer: "Not today. Deploys freeze at noon on Fridays.",
    receipt: "Incident review, Dec 2",
    ms: 41,
  },
  {
    writer: "Cursor",
    wrote: "Wed 11:40",
    fact: "Support owns the help inbox, not success.",
    from: "the ops sync",
    stored: "Help inbox owner: Support",
    old: { text: "Help inbox owner: Success", from: "Onboarding doc, Sep 3" },
    later: "5 days later",
    reader: "Codex",
    read: "Mon 08:55",
    ask: "Who should answer help@ emails?",
    answer: "Support.",
    receipt: "Ops sync, Nov 21 · replaced an older note",
    ms: 36,
  },
];

/** Phases of one scene, in ms from its start. */
const T = { write: 200, down: 1300, land: 1600, ask: 2700, up: 3700, answer: 4000, exit: 6600, next: 6900 };
const CHAR_MS = 24;

type Phase = "idle" | "write" | "down" | "land" | "ask" | "up" | "answer" | "exit";

function useTyped(text: string, startAt: number | null) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (startAt === null) { setN(0); return; }
    setN(0);
    let i = 0;
    const id = window.setInterval(() => {
      i += 1;
      setN(i);
      if (i >= text.length) window.clearInterval(id);
    }, CHAR_MS);
    return () => window.clearInterval(id);
  }, [text, startAt]);
  return text.slice(0, n);
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function Handoff() {
  const reduced = useReducedMotion() ?? false;
  const [i, setI] = useState(0);
  const [phase, setPhase] = useState<Phase>(reduced ? "answer" : "idle");
  const [run, setRun] = useState(0);
  const timers = useRef<number[]>([]);
  const scene = SCENES[i];

  useEffect(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (reduced) { setPhase("answer"); return; }
    setPhase("idle");
    const at = (ms: number, fn: () => void) => timers.current.push(window.setTimeout(fn, ms));
    at(T.write, () => setPhase("write"));
    at(T.down, () => setPhase("down"));
    at(T.land, () => setPhase("land"));
    at(T.ask, () => setPhase("ask"));
    at(T.up, () => setPhase("up"));
    at(T.answer, () => setPhase("answer"));
    at(T.exit, () => setPhase("exit"));
    at(T.next, () => { setI((x) => (x + 1) % SCENES.length); setRun((r) => r + 1); });
    return () => timers.current.forEach(clearTimeout);
  }, [i, run, reduced]);

  const order: Phase[] = ["idle", "write", "down", "land", "ask", "up", "answer", "exit"];
  const past = (p: Phase) => reduced || order.indexOf(phase) >= order.indexOf(p);
  const fact = useTyped(scene.fact, !reduced && past("write") ? run * 10 + i : null);
  const ask = useTyped(scene.ask, !reduced && past("ask") ? run * 10 + i + 5 : null);
  const shownFact = reduced ? scene.fact : fact;
  const shownAsk = reduced ? scene.ask : ask;

  return (
    <figure className="hof" aria-label="Example: one agent is told a fact, and a different agent recalls it later with its source">
      <div className="hof-panel" data-exit={phase === "exit" || undefined}>
        <div className="hof-top">
          <span className="hof-live"><span className="hof-live-dot" aria-hidden />Sample</span>
          <span>{String(i + 1).padStart(2, "0")} / {String(SCENES.length).padStart(2, "0")}</span>
        </div>

        {/* the writer */}
        <section className="hof-agent" data-on={past("write") || undefined}>
          <header className="hof-meta">
            <span className="hof-who">{scene.writer}</span>
            <span>{scene.wrote}</span>
          </header>
          <p className="hof-said">
            <span className="hof-verb">remember</span>
            <span className="hof-body">
              <span className="hof-fact">
                {shownFact}
                {!reduced && phase === "write" ? <span className="hof-caret" aria-hidden /> : null}
              </span>
              <span className="hof-from" data-on={past("down") || undefined}>from {scene.from}</span>
            </span>
          </p>
        </section>

        <div className="hof-wire" data-pulse={phase === "down" || undefined} aria-hidden />

        {/* Trove */}
        <section className="hof-core" data-hit={phase === "land" || undefined}>
          <header className="hof-meta">
            <span className="hof-who hof-trove">Trove</span>
            <span>{past("land") ? (scene.old ? "1 updated · 1 kept" : "1 saved") : "listening"}</span>
          </header>
          <div className="hof-ledger">
            <div className="hof-row hof-new" data-on={past("land") || undefined}>
              <span>{scene.stored}</span>
              <span className="hof-src">{cap(scene.from.replace(/^the /, ""))}</span>
            </div>
            {scene.old ? (
              <div className="hof-row hof-old" data-struck={past("land") || undefined}>
                <span>{scene.old.text}</span>
                <span className="hof-src">{past("land") ? "replaced · kept" : scene.old.from}</span>
              </div>
            ) : null}
          </div>
        </section>

        <div className="hof-wire" data-pulse={phase === "up" || undefined} aria-hidden>
          <span className="hof-later" data-on={past("ask") || undefined}>{scene.later}</span>
        </div>

        {/* the reader */}
        <section className="hof-agent" data-on={past("ask") || undefined}>
          <header className="hof-meta">
            <span className="hof-who">{scene.reader}</span>
            <span>{scene.read}</span>
          </header>
          <p className="hof-said">
            <span className="hof-verb">ask</span>
            <span className="hof-q">
              {past("ask") ? shownAsk : ""}
              {!reduced && phase === "ask" ? <span className="hof-caret" aria-hidden /> : null}
            </span>
          </p>
          <div className="hof-answer" data-on={past("answer") || undefined}>
            <p className="hof-a">{scene.answer}</p>
            <p className="hof-receipt">
              <span>{scene.receipt}</span>
              <span className="hof-ms">{scene.ms} ms</span>
            </p>
          </div>
        </section>
      </div>

      <figcaption className="hof-foot">
        <span>Told once, to any agent. Known by every agent, with the source.</span>
        <span className="hof-dots" role="tablist" aria-label="Examples">
          {SCENES.map((s, k) => (
            <button
              key={s.ask}
              type="button"
              role="tab"
              aria-selected={k === i}
              aria-label={`Example ${k + 1}: ${s.ask}`}
              className="hof-dot"
              data-on={k === i || undefined}
              onClick={() => { setI(k); setRun((r) => r + 1); }}
            >
              <span key={`${run}-${k}`} className="hof-dot-fill" style={{ animationDuration: `${T.next}ms` }} />
            </button>
          ))}
        </span>
      </figcaption>
    </figure>
  );
}
