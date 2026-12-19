import {
  type CSSProperties,
  type PointerEvent as RPE,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { animate, motion, useMotionValue } from "motion/react";
import { RollingNumber } from "@/components/StatTile";
import { playTick } from "@/components/bencho/sounds";
import type { Stats } from "@/lib/api";
import "./writes-chart.css";

type RangeId = "14d" | "30d" | "all";
type ViewMode = "trend" | "daily";

const RANGES: ReadonlyArray<{ id: RangeId; label: string; days: number | null; window: string }> = [
  { id: "14d", label: "14D", days: 14, window: "Last 14 days" },
  { id: "30d", label: "30D", days: 30, window: "Last 30 days" },
  { id: "all", label: "All", days: null, window: "All time" },
];

const VIEWS: ReadonlyArray<{ id: ViewMode; label: string }> = [
  { id: "trend", label: "Trend" },
  { id: "daily", label: "Daily" },
];

const SAMPLES = 120;
const CH = 176;
const PAD_TOP = 14;
const PAD_BOT = 8;
const PLOT_H = CH - PAD_TOP - PAD_BOT;
const SEG_GAP = 2;
const TIP_W = 148;
const MAX_SPAN_DAYS = 3650;
const DAY_MS = 86_400_000;
const SPRING = { type: "spring" as const, stiffness: 380, damping: 34 };

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const easeOutQuart = (u: number) => 1 - (1 - u) ** 4;

function dayKey(offsetFromToday: number): string {
  const day = new Date();
  day.setDate(day.getDate() - offsetFromToday);
  return day.toISOString().slice(0, 10);
}

function formatShort(date: string, withYear = false): string {
  const parsed = new Date(`${date}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString(
    undefined,
    withYear ? { month: "short", year: "numeric" } : { month: "short", day: "numeric" },
  );
}

function formatFull(date: string): string {
  const parsed = new Date(`${date}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/**
 * Catmull-Rom spline resampled to exactly `SAMPLES` normalized heights in [0, 1].
 * Always returns `SAMPLES` finite numbers even for 0- or 1-point series.
 */
function resample(values: readonly number[]): number[] {
  const n = values.length;
  if (n === 0) return Array.from({ length: SAMPLES }, () => 0);
  if (n === 1) return Array.from({ length: SAMPLES }, () => clamp(values[0]));

  const out: number[] = [];
  for (let k = 0; k < SAMPLES; k += 1) {
    const x = (k / (SAMPLES - 1)) * (n - 1);
    const i = Math.min(n - 2, Math.floor(x));
    const t = x - i;
    const p0 = values[Math.max(0, i - 1)];
    const p1 = values[i];
    const p2 = values[i + 1];
    const p3 = values[Math.min(n - 1, i + 2)];
    const t2 = t * t;
    const t3 = t2 * t;
    const raw =
      0.5 *
      (2 * p1 +
        (-p0 + p2) * t +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
        (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
    out.push(clamp(Number.isFinite(raw) ? raw : 0, 0, 1));
  }
  return out;
}

type DayPoint = {
  date: string;
  memories: number;
  documents: number;
};

type BarBucket = {
  key: string;
  label: string;
  short: string;
  memories: number;
  documents: number;
};

function bucketPoints(points: readonly DayPoint[], maxBars: number, withYear: boolean): BarBucket[] {
  if (points.length === 0) return [];
  if (points.length <= maxBars) {
    return points.map((pt) => ({
      key: pt.date,
      label: formatShort(pt.date, withYear),
      short: formatShort(pt.date, withYear),
      memories: pt.memories,
      documents: pt.documents,
    }));
  }
  const size = Math.ceil(points.length / maxBars);
  const buckets: BarBucket[] = [];
  for (let i = 0; i < points.length; i += size) {
    const slice = points.slice(i, i + size);
    const first = slice[0].date;
    const last = slice[slice.length - 1].date;
    let mem = 0;
    let doc = 0;
    for (const item of slice) {
      mem += item.memories;
      doc += item.documents;
    }
    const label =
      first === last
        ? formatShort(first, withYear)
        : `${formatShort(first)} – ${formatShort(last)}`;
    buckets.push({
      key: `${first}-${last}`,
      label,
      short: formatShort(first, withYear),
      memories: mem,
      documents: doc,
    });
  }
  return buckets;
}

export function WritesChart({ stats }: { stats: Stats }) {
  const [rangeId, setRangeId] = useState<RangeId>("30d");
  const [view, setView] = useState<ViewMode>("trend");
  const [plotWidth, setPlotWidth] = useState(520);
  const [seen, setSeen] = useState(false);
  const [mountedAt] = useState(() => Date.now());

  const rootRef = useRef<HTMLDivElement>(null);
  const plotWrapRef = useRef<HTMLDivElement>(null);
  const gradId = useId();

  // Measure plot container width cleanly for responsive SVG + bar geometry
  useEffect(() => {
    const el = plotWrapRef.current;
    if (!el) return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 40) setPlotWidth(Math.round(w));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Track visibility so bars grow in once on screen and morph loop pauses offscreen
  const visibleRef = useRef(true);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        visibleRef.current = entry.isIntersecting;
        if (entry.isIntersecting) setSeen(true);
      },
      { threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const range = RANGES.find((r) => r.id === rangeId) ?? RANGES[1];

  const { points, memoriesTotal, documentsTotal, spanDays, oldest } = useMemo(() => {
    const memoryRows = stats.memoriesPerDay ?? [];
    const documentRows = stats.sourcesIngestedPerDay ?? stats.sourcesPerDay ?? [];
    const first = [memoryRows[0]?.date, documentRows[0]?.date]
      .filter((d): d is string => Boolean(d))
      .sort()[0];
    const sinceFirst = first
      ? Math.ceil((mountedAt - Date.parse(`${first}T00:00:00`)) / DAY_MS) + 1
      : 30;
    const span = range.days ?? Math.min(MAX_SPAN_DAYS, Math.max(14, sinceFirst));

    const memByDate = new Map(memoryRows.map((row) => [row.date, row.memories]));
    const docByDate = new Map(documentRows.map((row) => [row.date, row.documents]));

    const built: DayPoint[] = [];
    let memSum = 0;
    let docSum = 0;
    for (let i = span - 1; i >= 0; i -= 1) {
      const key = dayKey(i);
      const mem = memByDate.get(key) ?? 0;
      const doc = docByDate.get(key) ?? 0;
      memSum += mem;
      docSum += doc;
      built.push({ date: key, memories: mem, documents: doc });
    }
    return {
      points: built,
      memoriesTotal: memSum,
      documentsTotal: docSum,
      spanDays: span,
      oldest: first,
    };
  }, [stats, range, mountedAt]);

  const withYear = spanDays > 200;
  const empty = memoriesTotal === 0 && documentsTotal === 0;

  // ── Trend view: 120-sample Catmull-Rom morphing + interactive scrub ──
  const target = useMemo(() => {
    const peak = Math.max(
      1,
      ...points.map((p) => Math.max(p.memories, p.documents)),
    );
    const norm = (v: number) => clamp(v / (peak * 1.12), 0, 1);
    return {
      mem: resample(points.map((p) => norm(p.memories))),
      doc: resample(points.map((p) => norm(p.documents))),
    };
  }, [points]);

  const [shape, setShape] = useState(target);
  const shapeRef = useRef(target);

  useEffect(() => {
    const from = shapeRef.current;
    if (from === target) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced || !visibleRef.current || document.hidden) {
      shapeRef.current = target;
      setShape(target);
      return;
    }

    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      if (document.hidden || !visibleRef.current) {
        shapeRef.current = target;
        setShape(target);
        return;
      }
      const u = easeOutQuart(clamp((now - t0) / 480));
      const mix = (a: number[], b: number[]) => a.map((v, i) => v + (b[i] - v) * u);
      const next = { mem: mix(from.mem, target.mem), doc: mix(from.doc, target.doc) };
      shapeRef.current = u >= 1 ? target : next;
      setShape(shapeRef.current);
      if (u < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target]);

  const [scrub, setScrub] = useState<number | null>(null);
  const trendPlotRef = useRef<HTMLDivElement>(null);

  const onTrendMove = (e: RPE<HTMLDivElement>) => {
    const el = trendPlotRef.current;
    if (!el || points.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    setScrub(clamp((e.clientX - rect.left) / rect.width, 0, 1));
  };
  const onTrendLeave = () => setScrub(null);

  const xOf = (k: number) => (k / (SAMPLES - 1)) * plotWidth;
  const yOf = (v: number) => PAD_TOP + (1 - clamp(v, 0, 1)) * PLOT_H;
  const linePath = (series: number[]) =>
    series
      .map((v, k) => `${k === 0 ? "M" : "L"}${xOf(k).toFixed(1)} ${yOf(v).toFixed(1)}`)
      .join("");
  const areaPath = (series: number[]) =>
    `${linePath(series)}L${plotWidth.toFixed(1)} ${(CH - PAD_BOT).toFixed(1)}L0 ${(CH - PAD_BOT).toFixed(1)}Z`;

  const scrubbedPoint =
    scrub !== null && points.length > 0
      ? points[Math.min(points.length - 1, Math.round(scrub * (points.length - 1)))]
      : null;

  const dotY = useMemo(() => {
    if (scrub === null) return 0;
    const kf = scrub * (SAMPLES - 1);
    const k0 = Math.min(SAMPLES - 2, Math.floor(kf));
    const kt = kf - k0;
    const val = shape.mem[k0] * (1 - kt) + shape.mem[k0 + 1] * kt;
    return yOf(val);
  }, [scrub, shape.mem]);

  // ── Daily view: Bencho StackedBars ringed hover + spring-gliding tooltip ──
  const bars = useMemo(
    () => bucketPoints(points, rangeId === "14d" ? 14 : 30, withYear),
    [points, rangeId, withYear],
  );
  const [hoveredBar, setHoveredBar] = useState<number | null>(null);
  const barsPlotRef = useRef<HTMLDivElement>(null);

  const barMetrics = useMemo(() => {
    const n = Math.max(1, bars.length);
    const desiredGap = n <= 16 ? 6 : 4;
    const g = n > 1 ? Math.max(1.5, Math.min(desiredGap, (plotWidth - 3 * n) / (n - 1))) : 0;
    const bw = n > 0 ? Math.max(3, (plotWidth - g * Math.max(0, n - 1)) / n) : plotWidth;
    const r = Math.min(2.5, bw / 2);
    const maxTotal = Math.max(1, ...bars.map((b) => b.memories + b.documents));
    const availH = PLOT_H - 4;

    const layout = bars.map((b) => {
      const total = b.memories + b.documents;
      if (total === 0) {
        return { memH: 0, docH: 0, docBottom: 0, top: 2 };
      }
      const scale = (availH - (b.memories > 0 && b.documents > 0 ? SEG_GAP : 0)) / maxTotal;
      const memH = b.memories > 0 ? Math.max(3, b.memories * scale) : 0;
      const docH = b.documents > 0 ? Math.max(3, b.documents * scale) : 0;
      const docBottom = memH > 0 ? memH + SEG_GAP : 0;
      const top = docH > 0 ? docBottom + docH : memH;
      return { memH, docH, docBottom, top };
    });

    return { n, g, bw, r, layout };
  }, [bars, plotWidth]);

  const ringX = useMotionValue(0);
  const ringY = useMotionValue(0);
  const ringH = useMotionValue(0);
  const tipX = useMotionValue(0);
  const wasHoveredRef = useRef<number | null>(null);

  useEffect(() => {
    if (view !== "daily" || hoveredBar === null || hoveredBar >= bars.length) {
      wasHoveredRef.current = null;
      return;
    }
    const { g, bw, layout } = barMetrics;
    const item = layout[hoveredBar];
    if (!item) return;

    const left = hoveredBar * (bw + g);
    const barTopH = seen ? Math.max(8, item.top) : 8;
    const rx = left - 3;
    const ry = CH - 2 - barTopH - 3;
    const rh = barTopH + 7;

    const rightSpace = left + bw + 10;
    const tx =
      rightSpace + TIP_W <= plotWidth || left - 10 - TIP_W < 0
        ? Math.min(Math.max(0, plotWidth - TIP_W), rightSpace)
        : Math.max(0, left - 10 - TIP_W);

    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const moveVal = (mv: typeof ringX, v: number) => {
      if (wasHoveredRef.current === null || reduced) mv.set(v);
      else animate(mv, v, SPRING);
    };

    moveVal(ringX, rx);
    moveVal(ringY, ry);
    moveVal(ringH, rh);
    moveVal(tipX, tx);
    wasHoveredRef.current = hoveredBar;
  }, [hoveredBar, view, bars.length, barMetrics, plotWidth, seen, ringX, ringY, ringH, tipX]);

  const pickBar = (e: RPE<HTMLDivElement>) => {
    const el = barsPlotRef.current;
    if (!el || bars.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const i = Math.floor(((e.clientX - rect.left) / rect.width) * bars.length);
    setHoveredBar(Math.max(0, Math.min(bars.length - 1, i)));
  };

  const activeBar = hoveredBar !== null && hoveredBar < bars.length ? bars[hoveredBar] : null;

  // Top readout dynamically reflects hovered point/bar or period totals
  const displayMemories =
    view === "trend" && scrubbedPoint
      ? scrubbedPoint.memories
      : view === "daily" && activeBar
        ? activeBar.memories
        : memoriesTotal;
  const displaySources =
    view === "trend" && scrubbedPoint
      ? scrubbedPoint.documents
      : view === "daily" && activeBar
        ? activeBar.documents
        : documentsTotal;

  const isScrubbing =
    (view === "trend" && scrubbedPoint !== null) || (view === "daily" && activeBar !== null);

  const windowCaption =
    view === "trend" && scrubbedPoint
      ? formatShort(scrubbedPoint.date, withYear)
      : view === "daily" && activeBar
        ? activeBar.label
        : range.days
          ? range.window
          : oldest
            ? `Since ${formatFull(points[0]?.date ?? oldest)}`
            : range.window;

  const rangeIdx = RANGES.findIndex((r) => r.id === rangeId);
  const viewIdx = VIEWS.findIndex((v) => v.id === view);

  const selectRange = (next: RangeId) => {
    if (next === rangeId) return;
    setRangeId(next);
    setScrub(null);
    setHoveredBar(null);
    playTick(0.5);
  };

  const selectView = (next: ViewMode) => {
    if (next === view) return;
    setView(next);
    setScrub(null);
    setHoveredBar(null);
    playTick(0.5);
  };

  const firstAxisLabel = points.length > 0 ? formatShort(points[0].date, withYear) : "";
  const midAxisLabel =
    points.length > 4 ? formatShort(points[Math.floor(points.length / 2)].date, withYear) : "";
  const lastAxisLabel =
    points.length > 1 ? formatShort(points[points.length - 1].date, withYear) : "";

  return (
    <div ref={rootRef} className="wch">
      {/* Header row: live readout on left, View + Range segmented switches on right */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-[12.5px] tabular-nums">
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <span
              aria-hidden
              className="size-2 rounded-[2px] bg-[var(--cta-bg)]"
            />
            {isScrubbing ? (
              <span>{displayMemories.toLocaleString()}</span>
            ) : (
              <RollingNumber value={displayMemories} />
            )}{" "}
            <span className="font-normal text-muted-foreground">
              {displayMemories === 1 ? "memory" : "memories"}
            </span>
          </span>
          <span className="text-border" aria-hidden>·</span>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span
              aria-hidden
              className="size-2 rounded-[2px]"
              style={{ background: "var(--wch-src)" }}
            />
            {isScrubbing ? (
              <span className="text-foreground/85">{displaySources.toLocaleString()}</span>
            ) : (
              <span className="text-foreground/85">
                <RollingNumber value={displaySources} />
              </span>
            )}{" "}
            {displaySources === 1 ? "source" : "sources"}
          </span>
          <span className="text-border" aria-hidden>·</span>
          <span
            className={`font-mono text-[11.5px] transition-colors ${
              isScrubbing ? "text-[var(--cta-bg)]" : "text-muted-foreground"
            }`}
          >
            {windowCaption}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="wch-seg wch-seg-2" role="tablist" aria-label="Chart view">
            <span
              aria-hidden
              className="wch-seg-thumb"
              style={{
                width: "calc(50% - 2px)",
                transform: `translateX(${viewIdx * 100}%)`,
              }}
            />
            {VIEWS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={view === opt.id}
                data-on={view === opt.id || undefined}
                onClick={() => selectView(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="wch-seg wch-seg-3" role="tablist" aria-label="Time range">
            <span
              aria-hidden
              className="wch-seg-thumb"
              style={{
                width: "calc((100% - 4px) / 3)",
                transform: `translateX(${rangeIdx * 100}%)`,
              }}
            />
            {RANGES.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={rangeId === opt.id}
                data-on={rangeId === opt.id || undefined}
                onClick={() => selectRange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Plot region */}
      <div ref={plotWrapRef} className="mt-4 w-full">
        {empty ? (
          <div className="flex h-[176px] items-center rounded-lg border border-dashed bg-card/30 px-4">
            <p className="max-w-[46ch] text-[13px] leading-relaxed text-muted-foreground">
              Nothing to plot yet. Write a memory from any connected agent and it lands here the same day.
            </p>
          </div>
        ) : view === "trend" ? (
          <div
            ref={trendPlotRef}
            className="wch-trend"
            onPointerMove={onTrendMove}
            onPointerDown={onTrendMove}
            onPointerLeave={onTrendLeave}
            onPointerCancel={onTrendLeave}
            onPointerUp={(e) => {
              if (e.pointerType !== "mouse") onTrendLeave();
            }}
          >
            <svg
              viewBox={`0 0 ${plotWidth} ${CH}`}
              preserveAspectRatio="none"
              role="img"
              aria-label={`Memory activity trend over ${windowCaption}`}
            >
              <defs>
                <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--wch-em)" stopOpacity="0.24" />
                  <stop offset="100%" stopColor="var(--wch-em)" stopOpacity="0.01" />
                </linearGradient>
              </defs>
              <line
                className="wch-grid"
                x1={0}
                x2={plotWidth}
                y1={PAD_TOP + PLOT_H * 0.5}
                y2={PAD_TOP + PLOT_H * 0.5}
                strokeDasharray="2 5"
              />
              <line
                className="wch-base"
                x1={0}
                x2={plotWidth}
                y1={CH - PAD_BOT}
                y2={CH - PAD_BOT}
              />
              <path d={areaPath(shape.mem)} fill={`url(#${gradId})`} />
              <path className="wch-line-src" d={linePath(shape.doc)} />
              <path className="wch-line-mem" d={linePath(shape.mem)} />
            </svg>
            {scrub !== null ? (
              <>
                <span className="wch-guide" style={{ left: scrub * plotWidth }} />
                <span
                  className="wch-dot"
                  style={{ left: scrub * plotWidth, top: dotY }}
                />
              </>
            ) : null}
          </div>
        ) : (
          <div
            ref={barsPlotRef}
            className="wch-bars"
            data-scrub={activeBar ? "" : undefined}
            style={
              {
                "--wch-r": `${barMetrics.r}px`,
                "--wch-rr": `${barMetrics.r + 3}px`,
              } as CSSProperties
            }
            onPointerDown={(e) => {
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* synthetic pointer */
              }
              pickBar(e);
            }}
            onPointerMove={pickBar}
            onPointerUp={(e) => {
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                /* synthetic pointer */
              }
              if (e.pointerType !== "mouse") setHoveredBar(null);
            }}
            onPointerCancel={() => setHoveredBar(null)}
            onPointerLeave={() => setHoveredBar(null)}
          >
            <span className="wch-bars-base" aria-hidden />
            {bars.map((bar, i) => {
              const geom = barMetrics.layout[i];
              return (
                <div
                  key={bar.key}
                  className="wch-col"
                  data-on={hoveredBar === i || undefined}
                  style={
                    {
                      left: i * (barMetrics.bw + barMetrics.g),
                      width: barMetrics.bw,
                      "--i": i,
                    } as CSSProperties
                  }
                >
                  {geom.memH > 0 ? (
                    <span
                      className="wch-bar"
                      style={
                        {
                          "--wch-c": "var(--wch-em)",
                          bottom: 2,
                          height: seen ? geom.memH : 0,
                        } as CSSProperties
                      }
                    />
                  ) : null}
                  {geom.docH > 0 ? (
                    <span
                      className="wch-bar"
                      style={
                        {
                          "--wch-c": "var(--wch-src)",
                          bottom: 2 + (seen ? geom.docBottom : 0),
                          height: seen ? geom.docH : 0,
                        } as CSSProperties
                      }
                    />
                  ) : null}
                  {geom.memH === 0 && geom.docH === 0 ? (
                    <span
                      className="wch-bar"
                      style={
                        {
                          "--wch-c": "color-mix(in srgb, var(--border) 85%, transparent)",
                          bottom: 2,
                          height: 2,
                        } as CSSProperties
                      }
                    />
                  ) : null}
                </div>
              );
            })}

            <motion.span
              aria-hidden
              className="wch-ring"
              style={{
                x: ringX,
                y: ringY,
                height: ringH,
                width: barMetrics.bw + 6,
              }}
            />

            <motion.div
              className="wch-tip"
              style={{ x: tipX, width: TIP_W }}
              aria-hidden={!activeBar}
            >
              {activeBar ? (
                <>
                  <div className="wch-tip-head">
                    <span>{activeBar.label}</span>
                    <b>{(activeBar.memories + activeBar.documents).toLocaleString()}</b>
                  </div>
                  <div className="wch-tip-row">
                    <i style={{ background: "var(--wch-em)" }} />
                    <span>Memories</span>
                    <b>{activeBar.memories.toLocaleString()}</b>
                  </div>
                  <div className="wch-tip-row">
                    <i style={{ background: "var(--wch-src)" }} />
                    <span>Sources</span>
                    <b>{activeBar.documents.toLocaleString()}</b>
                  </div>
                </>
              ) : null}
            </motion.div>
          </div>
        )}

        {!empty ? (
          <div className="mt-2 flex items-center justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
            <span>{firstAxisLabel}</span>
            {midAxisLabel ? <span className="hidden sm:inline">{midAxisLabel}</span> : null}
            <span>{lastAxisLabel}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
