import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useReducedMotion } from "motion/react";
import "./memory-pool.css";

/**
 * The hero: a pool of memory.
 *
 * A dark water surface holds what your agents know. The scene tells Trove's
 * story in three beats, on a loop, in plain words:
 *   1. Remember: an agent learns something; it drops in, with where it came from.
 *   2. Update: a fact changes; the new one lands, the old one stays, marked replaced.
 *   3. Recall: another agent asks; the right memory lights and answers, with its source.
 *
 * The water is a small height-field ripple simulation on a canvas. Pointing at
 * the pool, or typing in the early-access form, disturbs it (a `trove:ripple`
 * window event), so the call to action and the picture feel like one thing.
 */

type Memory = {
  id: string;
  title: string;
  from: string;
  x: number;
  y: number;
  side: "left" | "right";
};

const MEMORIES: Record<string, Memory> = {
  billing: { id: "billing", title: "We bill monthly, not yearly", from: "From the billing doc", x: 9, y: 12, side: "right" },
  inbox: { id: "inbox", title: "Support owns the help inbox", from: "From the ops sync", x: 91, y: 25, side: "left" },
  old: { id: "old", title: "Refunds within 30 days", from: "From the FAQ, Oct 2", x: 9, y: 39, side: "right" },
  launch: { id: "launch", title: "Launch moved to March", from: "From Tuesday's standup", x: 91, y: 50, side: "left" },
  refund: { id: "refund", title: "Refunds within 14 days", from: "From the pricing call, Dec 10", x: 38, y: 58, side: "right" },
};

/** Cue times in ms. One loop is the whole story, then a short breath. */
const CUES = [0, 700, 1600, 4700, 5600, 6300, 9000, 9600, 10300, 15200] as const;
const LOOP_MS = 15900;
const STEP_STARTS = [1, 3, 6] as const;

const STEPS = [
  { label: "Remember", line: "Your agent learns something. Trove keeps it, along with where it came from." },
  { label: "Update", line: "When a fact changes, the new one takes over. The old one stays, marked replaced." },
  { label: "Recall", line: "Later, any agent asks. It gets today's answer, and the receipt." },
];

const stepOf = (cue: number) => (cue >= 6 ? 2 : cue >= 3 ? 1 : 0);

/* ── Water ─────────────────────────────────────────────────────────────── */

type Pool = {
  drop: (xPct: number, yPct: number, strength?: number, radius?: number) => void;
};

function useWater(canvas: React.RefObject<HTMLCanvasElement | null>, still: boolean): React.RefObject<Pool | null> {
  const api = useRef<Pool | null>(null);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ctx = el.getContext("2d", { alpha: false });
    if (!ctx) return;

    let w = 0;
    let h = 0;
    let cur = new Float32Array(0);
    let prev = new Float32Array(0);
    let img: ImageData | null = null;
    const CELL = 3;

    const size = () => {
      const r = el.getBoundingClientRect();
      w = Math.max(40, Math.round(r.width / CELL));
      h = Math.max(40, Math.round(r.height / CELL));
      el.width = w;
      el.height = h;
      cur = new Float32Array(w * h);
      prev = new Float32Array(w * h);
      img = ctx.createImageData(w, h);
    };
    size();

    const drop = (xPct: number, yPct: number, strength = 1, radius = 3) => {
      const cx = Math.round((xPct / 100) * w);
      const cy = Math.round((yPct / 100) * h);
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const d = Math.hypot(dx, dy);
          if (d > radius) continue;
          const x = cx + dx;
          const y = cy + dy;
          if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
          cur[y * w + x] += strength * 220 * Math.cos((d / radius) * (Math.PI / 2));
        }
      }
    };
    api.current = { drop };

    const step = () => {
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const i = row + x;
          const v = (cur[i - 1] + cur[i + 1] + cur[i - w] + cur[i + w]) / 2 - prev[i];
          prev[i] = v * 0.982;
        }
      }
      const t = cur;
      cur = prev;
      prev = t;
    };

    // Deep ink at rest; slopes facing the light catch emerald, the steepest go white.
    const render = () => {
      if (!img) return;
      const data = img.data;
      for (let y = 0; y < h; y++) {
        const depth = y / h;
        const br = 9 - depth * 3;
        const bg = 14 - depth * 4;
        const bb = 15 - depth * 4;
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          const l = x > 0 ? cur[i - 1] : cur[i];
          const r = x < w - 1 ? cur[i + 1] : cur[i];
          const u = y > 0 ? cur[i - w] : cur[i];
          const d = y < h - 1 ? cur[i + w] : cur[i];
          const slope = (l - r) * 0.6 + (u - d);
          const lit = Math.max(0, Math.min(1, slope / 90));
          const shade = Math.max(0, Math.min(1, -slope / 140));
          const spec = lit * lit * lit;
          const o = i * 4;
          data[o] = br + lit * 16 + spec * 170 - shade * 6;
          data[o + 1] = bg + lit * 150 + spec * 105 - shade * 8;
          data[o + 2] = bb + lit * 105 + spec * 120 - shade * 8;
          data[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    };

    const ro = new ResizeObserver(() => {
      size();
      render();
    });
    ro.observe(el);

    if (still) {
      // One frozen moment: a few rings, settled part way.
      drop(50, 53, 1.2, 4);
      drop(82, 33, 0.8, 3);
      drop(16, 40, 0.6, 3);
      for (let i = 0; i < 46; i++) step();
      render();
      return () => ro.disconnect();
    }

    let raf = 0;
    let visible = true;
    let last = 0;
    let idle = 0;
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible && !raf) raf = requestAnimationFrame(frame);
    });
    io.observe(el);

    function frame(now: number) {
      raf = 0;
      if (!visible || document.hidden) return;
      // Fixed 60 Hz steps, so a 120 Hz screen does not run the water fast.
      if (now - last > 15) {
        last = now;
        step();
        if (now > idle) {
          idle = now + 700 + Math.random() * 1100;
          drop(8 + Math.random() * 84, 8 + Math.random() * 84, 0.3, 2);
        }
        render();
      }
      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);
    const wake = () => {
      if (!document.hidden && !raf) raf = requestAnimationFrame(frame);
    };
    document.addEventListener("visibilitychange", wake);

    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
      document.removeEventListener("visibilitychange", wake);
      api.current = null;
    };
  }, [canvas, still]);
  return api;
}

/* ── Scene ─────────────────────────────────────────────────────────────── */

function Bead({ m, state, lit }: { m: Memory; state: "in" | "replaced"; lit?: boolean }) {
  return (
    <div
      className="pool-bead"
      data-side={m.side}
      data-state={state}
      data-lit={lit || undefined}
      style={{ left: `${m.x}%`, top: `${m.y}%` } as CSSProperties}
    >
      <span className="pool-dot" aria-hidden />
      <span className="pool-tag">
        <span className="pool-title">{m.title}</span>
        <span className="pool-from">{state === "replaced" ? "Replaced Dec 10 · kept in history" : m.from}</span>
      </span>
    </div>
  );
}

function Falling({ m, agent }: { m: Memory; agent: string }) {
  return (
    <div className="pool-fall" style={{ left: `${m.x}%`, top: `${m.y}%` }} aria-hidden>
      <span className="pool-fall-agent">{agent} learned</span>
      <span className="pool-fall-title">{m.title}</span>
    </div>
  );
}

export function MemoryPool() {
  const reduced = useReducedMotion() ?? false;
  const canvas = useRef<HTMLCanvasElement>(null);
  const water = useWater(canvas, reduced);
  const [cue, setCue] = useState(reduced ? 8 : 0);
  const [cycle, setCycle] = useState(0);
  const timers = useRef<number[]>([]);

  const clear = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };

  // Splashes that belong to a cue.
  const splash = useCallback(
    (c: number) => {
      const pool = water.current;
      if (!pool) return;
      if (c === 2) pool.drop(MEMORIES.launch.x, MEMORIES.launch.y, 1.1, 4);
      if (c === 4) pool.drop(MEMORIES.refund.x, MEMORIES.refund.y, 1.2, 4);
      if (c === 5) pool.drop(MEMORIES.old.x, MEMORIES.old.y, 0.45, 3);
      if (c === 7) pool.drop(50, 92, 1.3, 5);
      if (c === 8) pool.drop(MEMORIES.refund.x, MEMORIES.refund.y, 0.7, 3);
    },
    [water],
  );

  /** Run the story from cue `from`. */
  const play = useCallback(
    (from: number) => {
      clear();
      setCue(from);
      splash(from);
      const base = CUES[from];
      CUES.forEach((at, c) => {
        if (c <= from) return;
        timers.current.push(
          window.setTimeout(() => {
            setCue(c);
            splash(c);
          }, at - base),
        );
      });
      timers.current.push(
        window.setTimeout(() => {
          setCycle((n) => n + 1);
        }, LOOP_MS - base),
      );
    },
    [splash],
  );

  useEffect(() => {
    if (reduced) return;
    play(0);
    return clear;
  }, [reduced, cycle, play]);

  // The early-access form, and the pointer, stir the water.
  useEffect(() => {
    const onRipple = (event: Event) => {
      const strength = (event as CustomEvent<{ strength?: number }>).detail?.strength ?? 0.5;
      water.current?.drop(20 + Math.random() * 60, 70 + Math.random() * 24, strength, strength > 0.8 ? 5 : 3);
    };
    window.addEventListener("trove:ripple", onRipple);
    return () => window.removeEventListener("trove:ripple", onRipple);
  }, [water]);
  const lastMove = useRef(0);
  const onMove = (event: React.PointerEvent) => {
    const now = performance.now();
    if (now - lastMove.current < 40) return;
    lastMove.current = now;
    const r = event.currentTarget.getBoundingClientRect();
    water.current?.drop(((event.clientX - r.left) / r.width) * 100, ((event.clientY - r.top) / r.height) * 100, 0.22, 2);
  };

  const step = stepOf(cue);
  const has = (c: number) => cue >= c && cue < 9;

  return (
    <figure className="pool-wrap" aria-label="How Trove works, shown as a short animation">
      <figcaption className="pool-head">
        <span>How it works</span>
        <span className="pool-sample">Sample memories</span>
      </figcaption>

      <div className="pool" onPointerMove={reduced ? undefined : onMove} data-fading={cue === 9 || undefined}>
        <canvas ref={canvas} className="pool-water" aria-hidden />
        <div className="pool-light" aria-hidden />

        <div className="pool-scene" aria-hidden>
          <Bead m={MEMORIES.billing} state="in" />
          <Bead m={MEMORIES.inbox} state="in" />
          <Bead m={MEMORIES.old} state={has(5) ? "replaced" : "in"} />
          {cue === 1 ? <Falling m={MEMORIES.launch} agent="Claude Code" /> : null}
          {has(2) ? <Bead m={MEMORIES.launch} state="in" /> : null}
          {cue === 3 ? <Falling m={MEMORIES.refund} agent="Cursor" /> : null}
          {has(4) ? <Bead m={MEMORIES.refund} state="in" lit={has(8)} /> : null}
          {has(5) ? (
            <svg className="pool-link" viewBox="0 0 100 100" preserveAspectRatio="none">
              <line x1={MEMORIES.refund.x} y1={MEMORIES.refund.y} x2={MEMORIES.old.x} y2={MEMORIES.old.y} />
            </svg>
          ) : null}

          {has(6) ? (
            <div className="pool-ask">
              <span className="pool-ask-who">Codex asks</span>
              What's our refund window?
            </div>
          ) : null}
          {has(8) ? (
            <div className="pool-answer">
              <p className="pool-answer-text">
                Annual plans are refundable within <b>14 days</b>.
              </p>
              <p className="pool-answer-src">
                <span className="pool-answer-dot" />
                Pricing call, Dec 10 · replaced the 30-day rule
              </p>
            </div>
          ) : null}
        </div>
      </div>

      <div className="pool-steps" role="tablist" aria-label="Story steps">
        {STEPS.map((s, i) => (
          <button
            key={s.label}
            type="button"
            role="tab"
            aria-selected={step === i}
            className="pool-step"
            data-on={step === i || undefined}
            data-done={step > i || undefined}
            onClick={() => {
              if (reduced) {
                setCue([2, 5, 8][i]);
                return;
              }
              play(STEP_STARTS[i]);
            }}
          >
            <span className="pool-step-bar">
              <span
                key={`${cycle}-${step}`}
                className="pool-step-fill"
                style={{ animationDuration: `${i === 0 ? CUES[3] - CUES[0] : i === 1 ? CUES[6] - CUES[3] : LOOP_MS - CUES[6]}ms` }}
              />
            </span>
            <span className="pool-step-label">
              <span className="pool-step-n">{i + 1}</span>
              {s.label}
            </span>
          </button>
        ))}
      </div>
      <p className="pool-line" aria-live="polite">
        {STEPS[step].line}
      </p>
    </figure>
  );
}
