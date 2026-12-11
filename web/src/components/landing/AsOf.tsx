import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileText, Pause, Play } from "lucide-react";
import "./asof.css";

/**
 * The hero: ask Trove a question, then drag through time.
 *
 * Built from three Bencho blocks, adapted:
 *  - Time scrubber: the ruler is days, not minutes. Drag it (or fling it; it
 *    coasts and settles on a whole day) and the answer changes to what your
 *    agents believed on that day. This is Trove's `asOf`, in your hand.
 *  - Reply versions: the arrows step between questions, the count rolls.
 *  - Cited answer: the answer carries a numbered source; point at it and a
 *    card lifts naming the source, the agent that wrote it, and when.
 * Play walks the ruler from the first day to today, so the facts change in
 * front of you, the old ones kept underneath.
 */

const START = Date.UTC(2026, 8, 1); // 1 Sep 2026
const DAY_MS = 86_400_000;
const TODAY = Math.round((Date.UTC(2026, 11, 11) - START) / DAY_MS); // 11 Dec
const d = (m: number, day: number) => Math.round((Date.UTC(2026, m - 1, day) - START) / DAY_MS);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dateOf = (day: number) => new Date(START + Math.round(day) * DAY_MS);
const fmt = (day: number) => {
  const t = dateOf(day);
  return `${MONTHS[t.getUTCMonth()]} ${t.getUTCDate()}`;
};

type Version = { from: number; answer: string; source: string; agent: string };
type Question = { asker: string; q: string; versions: Version[] };

const QUESTIONS: Question[] = [
  {
    asker: "Cursor",
    q: "What's our refund window?",
    versions: [
      { from: d(10, 2), answer: "30 days.", source: "Billing FAQ", agent: "Claude Code" },
      { from: d(12, 10), answer: "14 days.", source: "Pricing call", agent: "Cursor" },
    ],
  },
  {
    asker: "Codex",
    q: "Who answers the help inbox?",
    versions: [
      { from: d(9, 3), answer: "Customer success.", source: "Onboarding doc", agent: "Codex" },
      { from: d(11, 21), answer: "Support, not success.", source: "Ops sync", agent: "Cursor" },
    ],
  },
  {
    asker: "Claude Code",
    q: "Can we deploy on a Friday?",
    versions: [
      { from: d(9, 18), answer: "Yes, any weekday.", source: "Release checklist", agent: "Claude Code" },
      { from: d(12, 2), answer: "Not after noon.", source: "Incident review", agent: "Codex" },
    ],
  },
];

/** px per day along the ruler */
const PX = 7;
const PLAY_MS = 5200;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/* A digit that rolls through a fading window (from the scrubber). */
function Digit({ ch }: { ch: string }) {
  if (!/\d/.test(ch)) return <span className="aso-ch">{ch}</span>;
  return (
    <span className="aso-col">
      <span className="aso-strip" style={{ transform: `translateY(${-Number(ch) * 1.5}em)` }}>
        {"0123456789".split("").map((n) => <span key={n}>{n}</span>)}
      </span>
    </span>
  );
}

export function AsOf() {
  const still = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const [qi, setQi] = useState(0);
  const [pos, setPos] = useState(TODAY);
  const [playing, setPlaying] = useState(false);
  const [card, setCard] = useState(false);
  const [width, setWidth] = useState(480);
  const p = useRef({ x: TODAY, v: 0, to: TODAY });
  const raf = useRef(0);
  const ruler = useRef<HTMLDivElement>(null);
  const play = useRef<{ t0: number; from: number } | null>(null);

  const q = QUESTIONS[qi];
  const day = Math.round(pos);
  const vi = q.versions.reduce((acc, v, i) => (v.from <= day ? i : acc), -1);
  const now = vi >= 0 ? q.versions[vi] : null;
  const replaced = vi > 0 ? q.versions[vi - 1] : null;
  const isToday = day >= TODAY;

  useEffect(() => {
    const el = ruler.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const set = (x: number) => {
    p.current.x = clamp(x, 0, TODAY);
    setPos(p.current.x);
  };
  const stop = () => {
    cancelAnimationFrame(raf.current);
    raf.current = 0;
    play.current = null;
    setPlaying(false);
  };
  const spring = () => {
    if (raf.current) return;
    let prev = 0;
    const tick = (t: number) => {
      const dt = prev ? clamp((t - prev) / 16.67, 0, 2.5) : 1;
      prev = t;
      const c = p.current;
      if (play.current) {
        const k = clamp((t - play.current.t0) / PLAY_MS, 0, 1);
        const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
        set(play.current.from + (TODAY - play.current.from) * e);
        if (k >= 1) { play.current = null; setPlaying(false); raf.current = 0; return; }
        raf.current = requestAnimationFrame(tick);
        return;
      }
      c.v += ((c.to - c.x) * 0.022 - c.v * 0.26) * dt;
      const x = c.x + c.v * dt;
      if (Math.abs(c.to - x) < 0.01 && Math.abs(c.v) < 0.01) {
        c.v = 0;
        set(c.to);
        raf.current = 0;
        return;
      }
      set(x);
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const goTo = (to: number, v = 0) => {
    p.current.to = clamp(Math.round(to), 0, TODAY);
    p.current.v = v;
    if (still) { set(p.current.to); return; }
    spring();
  };

  const startPlay = () => {
    if (playing) { stop(); return; }
    cancelAnimationFrame(raf.current);
    raf.current = 0;
    const first = Math.max(0, q.versions[0].from - 12);
    if (still) { set(TODAY); return; }
    play.current = { t0: performance.now(), from: first };
    set(first);
    setPlaying(true);
    spring();
  };

  /* the drag, as the scrubber does it: one spring for the throw and the snap */
  const drag = useRef<null | { x: number; t: number; v: number }>(null);
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* scripted pointer */ }
    stop();
    drag.current = { x: e.clientX, t: performance.now(), v: 0 };
    p.current.v = 0;
  };
  const onMove = (e: React.PointerEvent) => {
    const g = drag.current;
    if (!g) return;
    const t = performance.now();
    const dm = -(e.clientX - g.x) / PX;
    const dt = Math.max(1, t - g.t) / 16.67;
    g.v = g.v * 0.5 + (dm / dt) * 0.5;
    g.x = e.clientX;
    g.t = t;
    set(p.current.x + dm);
  };
  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = drag.current;
    drag.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* never captured */ }
    if (!g) return;
    const v = performance.now() - g.t > 80 ? 0 : clamp(g.v, -3, 3);
    goTo(p.current.x + v * 14, v * 0.6);
  };

  const switchQ = (dir: number) => {
    stop();
    setCard(false);
    setQi((i) => (i + dir + QUESTIONS.length) % QUESTIONS.length);
    goTo(TODAY);
  };

  /* ticks in the window */
  const half = width / 2;
  const span = half / PX + 2;
  const ticks: { day: number; x: number; f: number; kind: "day" | "week" | "month" }[] = [];
  for (let k = Math.ceil(pos - span); k <= Math.min(TODAY, pos + span); k++) {
    if (k < 0) continue;
    const x = (k - pos) * PX;
    const f = clamp(1 - Math.pow(Math.abs(x) / half, 2), 0, 1);
    const t = dateOf(k);
    ticks.push({ day: k, x, f, kind: t.getUTCDate() === 1 ? "month" : t.getUTCDay() === 1 ? "week" : "day" });
  }
  const marks = q.versions.map((v, i) => ({ ...v, i, x: (v.from - pos) * PX }));

  const label = isToday ? "Today" : fmt(day);
  const dateText = fmt(day);

  return (
    <figure className="aso" aria-label="Ask Trove a question and drag through time to see what your agents believed on any day">
      <div className="aso-panel">
        <header className="aso-head">
          <span className="aso-title">Ask Trove</span>
          <span className="aso-count">
            <Digit ch={String(qi + 1)} />
            <span className="aso-of">/ {QUESTIONS.length}</span>
          </span>
          <span className="aso-nav">
            <button type="button" className="aso-btn" onClick={() => switchQ(-1)} aria-label="Previous question">
              <ChevronLeft size={16} strokeWidth={2.2} />
            </button>
            <button type="button" className="aso-btn" onClick={() => switchQ(1)} aria-label="Next question">
              <ChevronRight size={16} strokeWidth={2.2} />
            </button>
          </span>
        </header>

        <div className="aso-q" key={`q${qi}`}>
          <span className="aso-asker">{q.asker} asks</span>
          <p className="aso-qtext">{q.q}</p>
        </div>

        <div className="aso-answer" aria-live="polite">
          <div className="aso-asof">
            As of <b>{label}</b>
          </div>
          {now ? (
            <div className="aso-a" key={`${qi}-${vi}`}>
              <p className="aso-atext">
                {now.answer}
                <button
                  type="button"
                  className="aso-chip"
                  aria-label={`Source: ${now.source}`}
                  onPointerEnter={() => setCard(true)}
                  onPointerLeave={() => setCard(false)}
                  onFocus={() => setCard(true)}
                  onBlur={() => setCard(false)}
                >
                  1
                </button>
              </p>
              <div className="aso-card" data-show={card || undefined} aria-hidden>
                <span className="aso-card-head"><FileText size={12} aria-hidden /> Source 1</span>
                <b>{now.source}</b>
                <span>saved by {now.agent}, {fmt(now.from)}</span>
              </div>
              <p className="aso-src">
                From the {now.source.charAt(0).toLowerCase() + now.source.slice(1)}, {fmt(now.from)}
                {replaced ? <span className="aso-was"> · replaced “{replaced.answer.replace(/\.$/, "")}”, kept in history</span> : null}
              </p>
            </div>
          ) : (
            <div className="aso-a aso-none" key={`${qi}-none`}>
              <p className="aso-atext">Nothing yet.</p>
              <p className="aso-src">No agent had been told by {dateText}.</p>
            </div>
          )}
        </div>

        <div className="aso-time">
          <button type="button" className="aso-btn aso-play" onClick={startPlay} aria-label={playing ? "Pause" : "Play through time"}>
            {playing ? <Pause size={13} strokeWidth={2.4} fill="currentColor" /> : <Play size={13} strokeWidth={2.4} fill="currentColor" />}
          </button>
          <div
            ref={ruler}
            className="aso-ruler"
            role="slider"
            tabIndex={0}
            aria-label="As of date"
            aria-valuetext={label}
            aria-valuemin={0}
            aria-valuemax={TODAY}
            aria-valuenow={day}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onKeyDown={(e) => {
              const k = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
              if (!k) return;
              e.preventDefault();
              stop();
              goTo(Math.round(p.current.to) + k * (e.shiftKey ? 7 : 1));
            }}
          >
            <div className="aso-track">
              {ticks.map((t) => (
                <span
                  key={t.day}
                  className="aso-tick"
                  data-kind={t.kind}
                  style={{ transform: `translateX(${t.x.toFixed(1)}px) scaleY(${(0.55 + 0.45 * t.f).toFixed(3)})`, opacity: 0.15 + 0.85 * t.f }}
                />
              ))}
              {ticks.filter((t) => t.kind === "month").map((t) => (
                <span key={`m${t.day}`} className="aso-month" style={{ transform: `translateX(${t.x.toFixed(1)}px)`, opacity: 0.2 + 0.8 * t.f }}>
                  {MONTHS[dateOf(t.day).getUTCMonth()]}
                </span>
              ))}
              {marks.map((m) =>
                Math.abs(m.x) < half ? (
                  <span
                    key={`v${m.i}`}
                    className="aso-event"
                    data-old={m.i < q.versions.length - 1 || undefined}
                    data-past={m.from <= day || undefined}
                    style={{ transform: `translateX(${m.x.toFixed(1)}px)` }}
                    title={`${m.answer} (${m.source})`}
                  />
                ) : null,
              )}
            </div>
            <span className="aso-mark" aria-hidden />
            <span className="aso-future" aria-hidden style={{ transform: `translateX(${((TODAY - pos) * PX).toFixed(1)}px)` }}>
              <span>Today</span>
            </span>
          </div>
        </div>
      </div>
      <figcaption className="aso-foot">
        Drag the timeline. Your agents' answer is whatever was true that day, with the source it came from.
      </figcaption>
    </figure>
  );
}
