import { type PointerEvent as RPE, useEffect, useLayoutEffect, useRef, useState } from "react";
import { playTick } from "./sounds";
import "./bencho.css";

/**
 * Bencho's Chapter scrubber, stood on end as a depth gauge.
 *
 * A column of thin ticks, one every few days, longer where a month begins.
 * Point along it and the ticks under the pointer reach out in a swell that
 * follows you, with a pill naming the date. Press to drop the "as of" marker
 * there, or hold and drag down through time. Arrow keys step it too.
 *
 * Motion lives outside React: one rAF writes tick lengths and the pill's
 * position, springs stepped in slices of at most 1/60 s, and stops at rest.
 */
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

export function DepthGauge({
  days,
  value,
  onChange,
  labelFor,
  isMajor,
  height,
  reach = 26,
  lift = 22,
}: {
  /** Total span in days; the top of the gauge is day `days`, the bottom day 0. */
  days: number;
  value: number;
  onChange: (day: number, fromUser: boolean) => void;
  labelFor: (day: number) => string;
  /** Whether the tick at this day is a month start (drawn longer). */
  isMajor: (day: number) => boolean;
  height: number;
  reach?: number;
  lift?: number;
}) {
  const STEP = 3;
  const N = Math.floor(days / STEP) + 1;
  const PAD = 10;
  const RULE = height - PAD * 2;
  const GAP = RULE / (N - 1);
  /** y (px from the top of the rule) for a day; newest at the top. */
  const yOf = (day: number) => ((days - day) / days) * RULE;
  const dayOf = (y: number) => clamp(Math.round(days - (y / RULE) * days), 0, days);
  const tickDay = (i: number) => days - i * STEP;

  const ticks = useRef<(HTMLSpanElement | null)[]>([]);
  const tip = useRef<HTMLDivElement>(null);
  const rule = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [held, setHeld] = useState(false);

  const s = useRef({ cy: 0, cv: 0, ty: 0, a: 0, av: 0, at: 0, raf: 0, last: 0, lastTick: -1, lastSound: 0 });
  const live = useRef({ value, reach, lift });
  useLayoutEffect(() => {
    live.current = { value, reach, lift };
  });

  const paint = () => {
    const st = s.current;
    const sig = Math.max(6, live.current.reach);
    const head = st.a > 0.02 ? Math.round(st.cy / GAP) : -1;
    for (let i = 0; i < N; i++) {
      const el = ticks.current[i];
      if (!el) continue;
      const d = i * GAP - st.cy;
      const w = Math.exp(-(d * d) / (2 * sig * sig));
      const base = isMajor(tickDay(i)) ? 18 : 9;
      el.style.width = (base + live.current.lift * st.a * w + (i === head ? 4 * st.a : 0)).toFixed(2) + "px";
      const on = tickDay(i) <= live.current.value ? "1" : "";
      if ((el.dataset.on ?? "") !== on) el.dataset.on = on;
      const hd = i === head ? "1" : "";
      if ((el.dataset.head ?? "") !== hd) el.dataset.head = hd;
    }
    const t = tip.current;
    if (t) {
      const th = t.offsetHeight;
      const y = clamp(PAD + st.cy - th / 2, 0, height - th);
      t.style.transform = `translate(${(-6 * (1 - st.a)).toFixed(2)}px, ${y.toFixed(2)}px) scale(${(0.96 + 0.04 * st.a).toFixed(4)})`;
      t.style.opacity = clamp(st.a * 1.4 - 0.2, 0, 1).toFixed(3);
    }
  };

  const kick = () => {
    const st = s.current;
    if (st.raf) return;
    st.last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.032, (now - st.last) / 1000);
      st.last = now;
      const n = Math.max(1, Math.ceil(dt * 60 - 1e-6));
      const h = dt / n;
      for (let k = 0; k < n; k++) {
        const ca = 900 * (st.ty - st.cy) - 60 * st.cv;
        st.cv += ca * h;
        st.cy += st.cv * h;
        const aa = 320 * (st.at - st.a) - (st.at ? 24 : 36) * st.av;
        st.av += aa * h;
        st.a = Math.max(0, st.a + st.av * h);
      }
      paint();
      const still = Math.abs(st.ty - st.cy) < 0.05 && Math.abs(st.cv) < 0.5 && Math.abs(st.at - st.a) < 0.002 && Math.abs(st.av) < 0.01;
      if (still) {
        st.cy = st.ty; st.cv = 0; st.a = st.at; st.av = 0;
        paint();
        st.raf = 0;
        return;
      }
      st.raf = requestAnimationFrame(step);
    };
    st.raf = requestAnimationFrame(step);
  };
  useEffect(() => () => { cancelAnimationFrame(s.current.raf); s.current.raf = 0; }, []);
  // The value can move without a pointer (the intro sweep, keys): repaint the fill.
  useEffect(() => { paint(); }); // eslint-disable-line react-hooks/exhaustive-deps

  const along = (e: { clientY: number }) => {
    const el = rule.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    return clamp(e.clientY - r.top - PAD, 0, RULE);
  };

  const point = (y: number) => {
    const st = s.current;
    if (st.at === 0) { st.cy = y; st.cv = 0; }
    st.ty = y;
    st.at = 1;
    setHover(dayOf(y));
    const i = Math.round(y / GAP);
    if (i !== st.lastTick) {
      const crossed = st.lastTick >= 0;
      st.lastTick = i;
      const now = performance.now();
      if (crossed && held && now - st.lastSound > 40) {
        st.lastSound = now;
        playTick(isMajor(tickDay(i)) ? 0.9 : 0.45);
      }
    }
    kick();
  };
  const leave = () => {
    s.current.at = 0;
    s.current.lastTick = -1;
    kick();
  };

  const onDown = (e: RPE<HTMLDivElement>) => {
    if (e.button !== 0) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    const y = along(e);
    point(y);
    onChange(dayOf(y), true);
    playTick(0.8);
    setHeld(true);
  };
  const onMove = (e: RPE<HTMLDivElement>) => {
    const y = along(e);
    point(y);
    if (held) onChange(dayOf(y), true);
  };
  const onUp = (e: RPE<HTMLDivElement>) => {
    if (!held) return;
    setHeld(false);
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* never captured */ }
  };

  return (
    <div className="dg" style={{ height }} data-held={held || undefined}>
      <div className="dg-tip" ref={tip} aria-hidden>
        {hover != null ? labelFor(hover) : ""}
      </div>
      <div
        className="dg-rule"
        ref={rule}
        role="slider"
        tabIndex={0}
        aria-label="Show memory as of date"
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={days}
        aria-valuenow={value}
        aria-valuetext={labelFor(value)}
        onPointerMove={(e) => { if (e.pointerType !== "touch" || held) onMove(e); }}
        onPointerDown={onDown}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onPointerLeave={() => { if (!held) leave(); }}
        onKeyDown={(e) => {
          const d = e.key === "ArrowDown" ? -STEP : e.key === "ArrowUp" ? STEP : e.key === "Home" ? days : e.key === "End" ? -days : 0;
          if (!d) return;
          e.preventDefault();
          const next = clamp(value + d, 0, days);
          if (next === value) return;
          playTick(0.6);
          onChange(next, true);
        }}
      >
        {Array.from({ length: N }, (_, i) => (
          <span
            key={i}
            ref={(el) => { ticks.current[i] = el; }}
            className="dg-tick"
            style={{ top: PAD + i * GAP, width: isMajor(tickDay(i)) ? 18 : 9 }}
          />
        ))}
        <span className="dg-marker" style={{ top: PAD + yOf(value) }} aria-hidden />
      </div>
    </div>
  );
}
