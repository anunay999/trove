import {
  type CSSProperties,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AnimatePresence,
  motion,
  type MotionValue,
  useReducedMotion,
  useSpring,
  useTransform,
} from "motion/react";
import type { LucideIcon } from "lucide-react";
import { playTick } from "./sounds";
import "./charts.css";

export interface BreakdownPieSlice {
  id: string;
  label: string;
  count: number;
  color: string;
  Icon: LucideIcon;
}

export interface BreakdownPieCardProps {
  title: string;
  subtitle?: string;
  pill?: string;
  pillTone?: "neutral" | "emerald" | "amber";
  slices: BreakdownPieSlice[];
  unitSingular?: string;
  unitPlural?: string;
  emptyLabel?: string;
  thick?: number;
}

const SIZE = 264;
const R = 100;
const START = -150; // degrees, 0 at top, clockwise
const GAP_PX = 6;
const GROW = 10;
const SWELL = 4;

const deg = (px: number) => (px / R) * (180 / Math.PI);

interface ArcSpan {
  a: number;
  b: number;
  mid: number;
}

/**
 * Adapted from Bencho's `expenses` (Footprint) arc-ring layout:
 * - Each slice owns a share of the 360deg ring minus uniform round-cap gaps.
 * - Slices smaller than two round caps become circular icon dots first, and the
 *   remaining sweep is shared proportionally among larger slices.
 * - Highlighting a slice grows it along the ring and swells its stroke while
 *   keeping its center anchored and letting neighbours yield smoothly.
 */
function layoutArcs(
  slices: BreakdownPieSlice[],
  thick: number,
  hotIdx: number | null,
): ArcSpan[] {
  const n = slices.length;
  if (n === 0) return [];

  const gap = deg(GAP_PX);
  const cap = deg(thick / 2);
  const capOf = (i: number) => deg((i === hotIdx ? thick + SWELL : thick) / 2);
  const sweep = 360 - n * gap;

  let dots = new Set<number>();
  for (let k = 0; k < 3; k++) {
    const left = Math.max(0, sweep - dots.size * 2 * cap);
    const activeSum = slices.reduce(
      (s, p, i) => (dots.has(i) ? s : s + p.count),
      0,
    );
    if (activeSum <= 0) break;
    const next = new Set<number>();
    slices.forEach((p, i) => {
      if (dots.has(i) || (p.count / activeSum) * left < 2 * cap) {
        next.add(i);
      }
    });
    dots = next;
  }

  const left = Math.max(0, sweep - dots.size * 2 * cap);
  const activeSum = slices.reduce(
    (s, p, i) => (dots.has(i) ? s : s + p.count),
    0,
  );
  const span = slices.map((p, i) =>
    dots.has(i) || activeSum <= 0 ? 2 * cap : (p.count / activeSum) * left,
  );

  const place = (sp: number[]): ArcSpan[] => {
    let at = START;
    return sp.map((w, i) => {
      const c = capOf(i);
      const a = at + c;
      const b = at + w - c;
      const mid = at + w / 2;
      at += w + gap;
      return { a, b: Math.max(a, b), mid };
    });
  };

  const base = place(span);
  if (hotIdx === null || n <= 1) return base;

  const give = span.map((w, i) =>
    i === hotIdx ? 0 : Math.max(0, w - 2 * cap),
  );
  const pool = give.reduce((s, g) => s + g, 0);
  if (pool <= 0.01) return base;

  const actualGrow = Math.min(GROW, pool);
  const grown = span.slice();
  grown[hotIdx] += actualGrow;
  give.forEach((g, i) => {
    if (i !== hotIdx) grown[i] -= actualGrow * (g / pool);
  });

  const out = place(grown);
  const turn = base[hotIdx].mid - out[hotIdx].mid;
  return out.map((o) => ({
    a: o.a + turn,
    b: o.b + turn,
    mid: o.mid + turn,
  }));
}

function ringPoint(r: number, d: number): readonly [number, number] {
  const t = ((d - 90) * Math.PI) / 180;
  return [Math.cos(t) * r, Math.sin(t) * r] as const;
}

function arcPath(a: number, b: number): string {
  // Keep a tiny non-zero delta so zero-length arcs still paint their round cap in all engines.
  const end = Math.max(a + 0.05, b);
  const [x1, y1] = ringPoint(R, a);
  const [x2, y2] = ringPoint(R, end);
  return `M${x1.toFixed(2)},${y1.toFixed(2)}A${R},${R} 0 ${end - a > 180 ? 1 : 0} 1 ${x2.toFixed(2)},${y2.toFixed(2)}`;
}

function fmtCompact(n: number): string {
  if (n >= 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(n));
}

function fmtPct(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.round((part / total) * 100);
}

function RollingFigure({
  value,
  up,
  reduced,
}: {
  value: string;
  up: boolean;
  reduced: boolean;
}) {
  if (reduced) {
    return (
      <span className="exp-roll" aria-hidden="true">
        {value}
      </span>
    );
  }
  return (
    <span className="exp-roll" aria-hidden="true">
      {value.split("").map((ch, idx) => (
        <span key={`${value.length - idx}`} className="exp-wheel">
          <AnimatePresence initial={false} mode="popLayout">
            <motion.span
              key={ch}
              className="exp-digit"
              initial={{
                y: up ? "0.25em" : "-0.25em",
                opacity: 0,
                filter: "blur(3px)",
              }}
              animate={{ y: "0em", opacity: 1, filter: "blur(0px)" }}
              exit={{
                opacity: 0,
                filter: "blur(3px)",
                transition: { duration: 0.14 },
              }}
              transition={{
                duration: 0.42,
                ease: [0.34, 1.45, 0.64, 1],
                delay: idx * 0.025,
              }}
            >
              {ch}
            </motion.span>
          </AnimatePresence>
        </span>
      ))}
    </span>
  );
}

function ArcSegment({
  slice,
  index,
  a,
  b,
  thick,
  hot,
  dim,
  reduced,
  onPick,
  onRelease,
  onToggle,
}: {
  slice: BreakdownPieSlice;
  index: number;
  a: number;
  b: number;
  thick: number;
  hot: boolean;
  dim: boolean;
  reduced: boolean;
  onPick: (id: string) => void;
  onRelease: () => void;
  onToggle: (id: string) => void;
}) {
  const springCfg = { stiffness: 340, damping: 17 };
  const sa = useSpring(a, springCfg);
  const sb = useSpring(b, springCfg);

  useEffect(() => {
    if (reduced) sa.jump(a);
    else sa.set(a);
  }, [a, reduced, sa]);

  useEffect(() => {
    if (reduced) sb.jump(b);
    else sb.set(b);
  }, [b, reduced, sb]);

  const d = useTransform(
    [sa, sb] as MotionValue<number>[],
    ([x, y]: number[]) => arcPath(x, Math.max(x, y)),
  );
  const ix = useTransform(sb, (v) => ringPoint(R, v)[0]);
  const iy = useTransform(sb, (v) => ringPoint(R, v)[1]);
  const lx = useTransform(sa, (v) => ringPoint(R, v)[0]);
  const ly = useTransform(sa, (v) => ringPoint(R, v)[1]);

  const showCountOnArc = b - a > deg(thick) * 1.05;
  const Icon = slice.Icon;

  return (
    <g
      className="exp-part"
      data-hot={hot || undefined}
      data-dim={dim || undefined}
      style={
        {
          "--c": slice.color,
          "--k": `${index}`,
          "--thick": `${thick}px`,
        } as CSSProperties
      }
      onPointerEnter={() => onPick(slice.id)}
      onPointerLeave={onRelease}
      onClick={(e) => {
        e.stopPropagation();
        onToggle(slice.id);
      }}
    >
      <motion.path className="exp-arc" d={d} pathLength={1} />
      <motion.g style={{ x: ix, y: iy }}>
        <Icon
          className="exp-icon"
          x={-7.5}
          y={-7.5}
          width={15}
          height={15}
          strokeWidth={2.1}
          aria-hidden="true"
        />
      </motion.g>
      {showCountOnArc ? (
        <motion.g style={{ x: lx, y: ly }}>
          <text className="exp-num" x={0} y={3.8} textAnchor="middle">
            {fmtCompact(slice.count)}
          </text>
        </motion.g>
      ) : null}
    </g>
  );
}

export function BreakdownPieCard({
  title,
  subtitle,
  pill,
  pillTone = "neutral",
  slices,
  unitSingular = "memory",
  unitPlural = "memories",
  emptyLabel = "No notes recorded yet",
  thick = 36,
}: BreakdownPieCardProps) {
  const reduced = useReducedMotion() ?? false;
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const releaseTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (releaseTimerRef.current !== null) {
        window.clearTimeout(releaseTimerRef.current);
      }
    },
    [],
  );

  const nonZeroSlices = useMemo(
    () => slices.filter((s) => s.count > 0),
    [slices],
  );
  const total = useMemo(
    () => slices.reduce((sum, s) => sum + Math.max(0, s.count), 0),
    [slices],
  );

  const validPinned =
    pinnedId !== null && slices.some((s) => s.id === pinnedId)
      ? pinnedId
      : null;
  const activeId = hoverId ?? validPinned;
  const activeSlice =
    activeId !== null
      ? slices.find((s) => s.id === activeId) ?? null
      : null;

  const hotArcIndex = useMemo(() => {
    if (activeId === null) return null;
    const idx = nonZeroSlices.findIndex((s) => s.id === activeId);
    return idx >= 0 ? idx : null;
  }, [activeId, nonZeroSlices]);

  const spans = useMemo(
    () => layoutArcs(nonZeroSlices, thick, hotArcIndex),
    [nonZeroSlices, thick, hotArcIndex],
  );

  const shownCount = activeSlice ? activeSlice.count : total;
  const [trend, setTrend] = useState<{ count: number; up: boolean }>({
    count: shownCount,
    up: true,
  });
  if (trend.count !== shownCount) {
    setTrend({ count: shownCount, up: shownCount >= trend.count });
  }

  const pick = (id: string) => {
    if (releaseTimerRef.current !== null) {
      window.clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
    setHoverId((prev) => {
      if (prev !== id) playTick(0.22);
      return id;
    });
  };

  const release = () => {
    if (releaseTimerRef.current !== null) {
      window.clearTimeout(releaseTimerRef.current);
    }
    releaseTimerRef.current = window.setTimeout(() => {
      setHoverId(null);
      releaseTimerRef.current = null;
    }, 90);
  };

  const togglePin = (id: string) => {
    playTick(0.3);
    setPinnedId((prev) => (prev === id ? null : id));
  };

  const shownPct = activeSlice ? fmtPct(activeSlice.count, total) : 100;
  const unitText = activeSlice
    ? `${shownPct}% of total`
    : total === 1
      ? unitSingular
      : unitPlural;

  return (
    <section
      className="exp"
      aria-label={title}
      onPointerLeave={() => {
        if (releaseTimerRef.current !== null) {
          window.clearTimeout(releaseTimerRef.current);
          releaseTimerRef.current = null;
        }
        setHoverId(null);
      }}
      onClick={() => {
        if (pinnedId !== null) setPinnedId(null);
      }}
    >
      <div className="exp-head">
        <div className="exp-titles">
          <h2 className="exp-title">{title}</h2>
          {subtitle ? <span className="exp-sub">{subtitle}</span> : null}
        </div>
        {pill ? (
          <span className="exp-badge" data-tone={pillTone}>
            {pill}
          </span>
        ) : null}
      </div>

      <div className="exp-ring">
        <svg
          className="exp-svg"
          viewBox={`${-SIZE / 2} ${-SIZE / 2} ${SIZE} ${SIZE}`}
          role="img"
          aria-label={
            total > 0
              ? `${title}: ${total.toLocaleString("en-US")} ${unitPlural}`
              : `${title}: ${emptyLabel}`
          }
        >
          {nonZeroSlices.length === 0 ? (
            <circle
              className="exp-empty-ring"
              cx={0}
              cy={0}
              r={R}
              strokeWidth={thick}
            />
          ) : (
            nonZeroSlices.map((slice, idx) => (
              <ArcSegment
                key={slice.id}
                slice={slice}
                index={idx}
                a={spans[idx].a}
                b={spans[idx].b}
                thick={thick}
                hot={hotArcIndex === idx}
                dim={activeId !== null && hotArcIndex !== idx}
                reduced={reduced}
                onPick={pick}
                onRelease={release}
                onToggle={togglePin}
              />
            ))
          )}
        </svg>

        <div className="exp-mid" aria-live="polite">
          {reduced ? (
            <span className="exp-mid-label">
              {activeSlice ? activeSlice.label : total > 0 ? "All notes" : "Empty"}
            </span>
          ) : (
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={activeSlice ? activeSlice.id : "all"}
                className="exp-mid-label"
                initial={{ opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3, transition: { duration: 0.12 } }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
              >
                {activeSlice
                  ? activeSlice.label
                  : total > 0
                    ? "All notes"
                    : "Empty"}
              </motion.span>
            </AnimatePresence>
          )}
          <span className="exp-mid-num">
            <span className="sr-only">{shownCount.toLocaleString("en-US")}</span>
            <RollingFigure
              value={shownCount.toLocaleString("en-US")}
              up={trend.up}
              reduced={reduced}
            />
          </span>
          <span className="exp-mid-unit">
            {total > 0 ? unitText : emptyLabel}
          </span>
        </div>
      </div>

      {slices.length > 0 ? (
        <div
          className="exp-pills"
          onPointerLeave={() => setHoverId(null)}
        >
          {slices.map((slice) => {
            const share = fmtPct(slice.count, total);
            const isHot = activeId === slice.id;
            const isDim = activeId !== null && activeId !== slice.id;
            const isPinned = validPinned === slice.id;
            const Icon = slice.Icon;

            return (
              <button
                key={slice.id}
                type="button"
                className="exp-pill"
                data-hot={isHot || undefined}
                data-dim={isDim || undefined}
                data-zero={slice.count === 0 || undefined}
                aria-pressed={isPinned}
                style={{ "--c": slice.color } as CSSProperties}
                onPointerEnter={() => pick(slice.id)}
                onPointerLeave={release}
                onFocus={() => pick(slice.id)}
                onBlur={() => setHoverId(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  togglePin(slice.id);
                }}
              >
                <span className="exp-pill-left">
                  <span className="exp-pill-dot" aria-hidden="true">
                    <Icon className="exp-pill-icon" strokeWidth={2.2} />
                  </span>
                  <span className="exp-pill-name">{slice.label}</span>
                </span>
                <span className="exp-pill-nums">
                  <b>{slice.count.toLocaleString("en-US")}</b>
                  <span className="exp-pill-pct">{share}%</span>
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
