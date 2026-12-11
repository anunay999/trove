import {
  type CSSProperties,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { playTick } from "./sounds";
import type { DotSwarmData, DotSwarmSeries } from "@/lib/api";
import "./charts.css";

export type { DotSwarmData, DotSwarmSeries };

export type DotSwarmPalette = "composition" | "vitality";

export interface DotSwarmCardProps {
  title: string;
  subtitle?: string;
  pill?: string;
  pillTone?: "neutral" | "emerald" | "amber";
  data: DotSwarmData;
  palette?: DotSwarmPalette;
  unitLabel?: string;
  showHints?: boolean;
}

/** Deterministic hash in [0, 1) so the swarm's organic ragged edge stays stable across renders. */
function hash(a: number, b: number, c: number): number {
  const x = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return x - Math.floor(x);
}

function fmtNum(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function pct(part: number, whole: number): number {
  if (whole <= 0 || part <= 0) return 0;
  return Math.round((part / whole) * 100);
}

const DOT_ROWS = 7; // odd: one centre rail + 3 rows above and below
const HALF_ROWS = (DOT_ROWS - 1) / 2;
const TRACK_GAP = 10;

export function DotSwarmCard({
  title,
  subtitle,
  pill,
  pillTone = "neutral",
  data,
  palette = "composition",
  unitLabel = "memories",
  showHints = false,
}: DotSwarmCardProps) {
  const rootRef = useRef<HTMLElement | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const lastBucketRef = useRef<number | null>(null);

  const [plotW, setPlotW] = useState(384);
  const [tipW, setTipW] = useState(176);
  const [inView, setInView] = useState(false);
  const [activeBucket, setActiveBucket] = useState<number | null>(null);
  const [hoverRow, setHoverRow] = useState<number | null>(null);
  const [pinnedRow, setPinnedRow] = useState<number | null>(null);

  // Measure plot container fluidly
  useEffect(() => {
    const el = plotRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const next = Math.max(220, Math.round(el.clientWidth));
      setPlotW((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Arrival wave once visible
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setInView(true);
          io.disconnect();
        }
      },
      { threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const series = useMemo(() => data.series.slice(0, 6), [data.series]);
  const bucketCount = Math.max(1, data.labels.length);

  // Clamp pinnedRow if series shrinks
  const safePinned = pinnedRow !== null && pinnedRow < series.length ? pinnedRow : null;
  const focusRow = hoverRow !== null && hoverRow < series.length ? hoverRow : safePinned;

  // Derived totals, peaks, and scaling
  const stats = useMemo(() => {
    const grandTotal = series.reduce((sum, s) => sum + Math.max(0, s.total), 0);
    const colTotals = Array.from({ length: bucketCount }, (_, b) =>
      series.reduce((sum, s) => sum + Math.max(0, s.buckets[b] ?? 0), 0),
    );

    let peakBucket = bucketCount - 1;
    let peakColTotal = -1;
    for (let b = 0; b < bucketCount; b++) {
      if (colTotals[b] > peakColTotal) {
        peakColTotal = colTotals[b];
        peakBucket = b;
      }
    }
    if (peakColTotal <= 0) {
      peakColTotal = 0;
      peakBucket = bucketCount - 1;
    }

    let globalMax = 0;
    const trackMaxes: number[] = [];
    const trackPeaks: number[] = [];
    for (const s of series) {
      let tMax = 0;
      let tPeak = peakBucket;
      for (let b = 0; b < bucketCount; b++) {
        const v = Math.max(0, s.buckets[b] ?? 0);
        if (v > tMax) {
          tMax = v;
          tPeak = b;
        }
        if (v > globalMax) globalMax = v;
      }
      trackMaxes.push(tMax);
      trackPeaks.push(tPeak);
    }

    return {
      grandTotal,
      colTotals,
      peakBucket,
      peakColTotal,
      globalMax,
      trackMaxes,
      trackPeaks,
    };
  }, [series, bucketCount]);

  // Grid geometry tailored to container width
  const geom = useMemo(() => {
    const colsPerBucket = Math.max(1, Math.min(3, Math.round(plotW / (bucketCount * 6.4))));
    const cols = bucketCount * colsPerBucket;
    const stepX = plotW / cols;
    const pitchY = Math.max(5.4, Math.min(6.4, stepX * 0.94));
    const r = Math.max(1.5, Math.min(2.0, Math.min(stepX, pitchY) * 0.31));
    const rowH = DOT_ROWS * pitchY;
    const trackCount = Math.max(1, series.length);
    const height = trackCount * rowH + Math.max(0, trackCount - 1) * TRACK_GAP;
    return { colsPerBucket, cols, stepX, pitchY, r, rowH, height };
  }, [plotW, bucketCount, series.length]);

  // Memoized SVG dot swarm — never re-renders during pointer scrub
  const grid = useMemo(() => {
    const { colsPerBucket, cols, stepX, pitchY, r, rowH } = geom;
    return series.map((s, ri) => {
      const y0 = ri * (rowH + TRACK_GAP);
      const centerY = y0 + HALF_ROWS * pitchY + pitchY / 2;
      const trackMax = stats.trackMaxes[ri] ?? 0;
      const isEmptyTrack = s.total <= 0 && trackMax <= 0;

      return (
        <g
          key={s.key}
          className="dsw-row"
          data-r={ri}
          data-empty={isEmptyTrack || undefined}
          style={{ ["--c" as string]: `var(--dsw-c${ri + 1})` } as CSSProperties}
        >
          <line
            className="dsw-rail"
            x1={0}
            x2={plotW}
            y1={centerY}
            y2={centerY}
          />
          {Array.from({ length: cols }, (_, c) => {
            const b = Math.min(bucketCount - 1, Math.floor(c / colsPerBucket));
            const raw = Math.max(0, s.buckets[b] ?? 0);
            let effective = raw;
            if (raw > 0 && colsPerBucket >= 2) {
              const sub = c % colsPerBucket;
              const prev = b > 0 ? Math.max(0, s.buckets[b - 1] ?? 0) : raw;
              const next = b < bucketCount - 1 ? Math.max(0, s.buckets[b + 1] ?? 0) : raw;
              if (sub === 0) effective = raw * 0.8 + prev * 0.2;
              else if (sub === colsPerBucket - 1) effective = raw * 0.8 + next * 0.2;
            }

            let reach = 0;
            if (effective > 0) {
              const globalNorm = stats.globalMax > 0 ? Math.sqrt(effective / stats.globalMax) : 0;
              const localNorm = trackMax > 0 ? Math.sqrt(effective / trackMax) : 0;
              const amp = Math.min(1, 0.22 + 0.78 * (0.68 * globalNorm + 0.32 * localNorm));
              reach = amp * HALF_ROWS;
            }

            const cx = c * stepX + stepX / 2;
            const delayMs = Math.round((c / Math.max(1, cols)) * 480);

            return (
              <g
                key={c}
                className="dsw-col"
                data-c={c}
                data-b={b}
                style={{ ["--d" as string]: `${delayMs}ms` } as CSSProperties}
              >
                {Array.from({ length: DOT_ROWS }, (_, k) => {
                  const dist = Math.abs(k - HALF_ROWS);
                  const on =
                    dist === 0 ||
                    (effective > 0 && dist <= reach + (hash(c, k, ri) - 0.5) * 0.85);
                  return (
                    <circle
                      key={k}
                      className={on ? "dsw-dot" : "dsw-wash"}
                      cx={cx}
                      cy={y0 + k * pitchY + pitchY / 2}
                      r={r}
                    />
                  );
                })}
              </g>
            );
          })}
        </g>
      );
    });
  }, [series, geom, plotW, bucketCount, stats.globalMax, stats.trackMaxes]);

  // Swell active bucket's columns via DOM attribute (zero circle re-renders)
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || activeBucket === null) return;
    const matched = svg.querySelectorAll(`.dsw-col[data-b="${activeBucket}"]`);
    matched.forEach((node) => node.setAttribute("data-on", ""));
    return () => {
      matched.forEach((node) => node.removeAttribute("data-on"));
    };
  }, [activeBucket, grid]);

  // Highlight focused row via DOM attribute (zero circle re-renders)
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || focusRow === null) return;
    const row = svg.querySelector(`.dsw-row[data-r="${focusRow}"]`);
    row?.setAttribute("data-hot", "");
    return () => {
      row?.removeAttribute("data-hot");
    };
  }, [focusRow, grid]);

  // Measure floating tip width whenever its content changes so it stays clamped inside plotW
  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!el) return;
    const next = Math.round(el.offsetWidth);
    if (next > 0) {
      setTipW((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
    }
  }, [activeBucket, focusRow, data]);

  // Pointer scrubbing handler
  const handleScrub = (e: PointerEvent<HTMLDivElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    const rawBucket = Math.floor(((e.clientX - rect.left) / rect.width) * bucketCount);
    const nextBucket = Math.max(0, Math.min(bucketCount - 1, rawBucket));
    if (nextBucket !== lastBucketRef.current) {
      if (lastBucketRef.current !== null) {
        playTick(0.22);
      }
      lastBucketRef.current = nextBucket;
      setActiveBucket(nextBucket);
    }

    const svgY = ((e.clientY - rect.top) / rect.height) * geom.height;
    const stride = geom.rowH + TRACK_GAP;
    const ri = Math.floor(svgY / stride);
    const inBand = ri >= 0 && ri < series.length && svgY - ri * stride <= geom.rowH;
    const nextRow = inBand ? ri : null;
    setHoverRow((prev) => (prev === nextRow ? prev : nextRow));
  };

  const handleLeavePlot = () => {
    lastBucketRef.current = null;
    setActiveBucket(null);
    setHoverRow(null);
  };

  // Active column / peak calculations for readout & hairline
  const restBucket =
    focusRow !== null && (stats.trackMaxes[focusRow] ?? 0) > 0
      ? (stats.trackPeaks[focusRow] ?? stats.peakBucket)
      : stats.peakBucket;
  const shownBucket = activeBucket ?? restBucket;
  const shownLabel = data.labels[shownBucket] ?? "";
  const shownColTotal = stats.colTotals[shownBucket] ?? 0;

  // Leader of the active column
  const leadIdx = useMemo(() => {
    if (series.length === 0) return -1;
    let bestIdx = -1;
    let bestVal = 0;
    for (let i = 0; i < series.length; i++) {
      const v = Math.max(0, series[i].buckets[shownBucket] ?? 0);
      if (v > bestVal) {
        bestVal = v;
        bestIdx = i;
      }
    }
    return bestIdx;
  }, [series, shownBucket]);

  const focusedSeries = focusRow !== null ? series[focusRow] ?? null : null;
  const focusedPeakIdx = focusRow !== null ? (stats.trackPeaks[focusRow] ?? stats.peakBucket) : stats.peakBucket;
  const focusedPeakVal = focusRow !== null ? (stats.trackMaxes[focusRow] ?? 0) : 0;

  // Hairline & floating tip X positions
  const x = ((shownBucket + 0.5) / bucketCount) * plotW;
  const tipHalf = tipW / 2;
  const tipX =
    tipW >= plotW ? plotW / 2 : Math.max(tipHalf, Math.min(plotW - tipHalf, x));

  // 5 evenly spaced axis labels
  const axisLabels = useMemo(() => {
    if (data.labels.length === 0) return [];
    if (data.labels.length <= 5) return data.labels;
    const idxs = [
      0,
      Math.round((data.labels.length - 1) * 0.25),
      Math.round((data.labels.length - 1) * 0.5),
      Math.round((data.labels.length - 1) * 0.75),
      data.labels.length - 1,
    ];
    return idxs.map((idx) => data.labels[idx] ?? "");
  }, [data.labels]);

  const subtitleText = subtitle ?? data.axisLabel;

  return (
    <section
      ref={rootRef}
      className="dsw"
      data-palette={palette}
      data-in={inView || undefined}
      data-scrub={activeBucket !== null || undefined}
      data-focus={focusRow !== null || undefined}
      aria-label={title}
    >
      <div className="dsw-head">
        <div className="dsw-titles">
          <h2 className="dsw-title">{title}</h2>
          {subtitleText ? <span className="dsw-sub">{subtitleText}</span> : null}
        </div>
        {pill ? (
          <span className="dsw-pill" data-tone={pillTone}>
            {pill}
          </span>
        ) : null}
      </div>

      <div className="dsw-chart">
        <div
          ref={tipRef}
          className="dsw-tip"
          style={{ transform: `translateX(${tipX}px) translateX(-50%)` }}
          aria-live="polite"
        >
          {focusedSeries ? (
            <>
              <span
                className="dsw-key"
                style={{ ["--c" as string]: `var(--dsw-c${(focusRow ?? 0) + 1})` } as CSSProperties}
                aria-hidden="true"
              />
              <span className="dsw-tip-h">{focusedSeries.label}</span>
              <span className="dsw-tip-sep" aria-hidden="true">
                ·
              </span>
              {activeBucket !== null ? (
                <>
                  <span>
                    {fmtNum(focusedSeries.buckets[activeBucket] ?? 0)} {unitLabel}
                  </span>
                  <span className="dsw-tip-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="dsw-tip-soft">{shownLabel}</span>
                </>
              ) : (
                <>
                  <span>
                    {fmtNum(focusedSeries.total)} {unitLabel}
                  </span>
                  <span className="dsw-tip-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="dsw-tip-soft">
                    {pct(focusedSeries.total, stats.grandTotal)}%
                    {focusedPeakVal > 0 && data.labels[focusedPeakIdx]
                      ? ` · peaks ${data.labels[focusedPeakIdx]}`
                      : ""}
                  </span>
                </>
              )}
            </>
          ) : activeBucket !== null ? (
            <>
              <span className="dsw-tip-h">{shownLabel}</span>
              <span className="dsw-tip-sep" aria-hidden="true">
                ·
              </span>
              <span>
                {fmtNum(shownColTotal)} {unitLabel}
              </span>
              {leadIdx >= 0 && shownColTotal > 0 ? (
                <>
                  <span className="dsw-tip-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="dsw-tip-soft">{series[leadIdx].label} leads</span>
                </>
              ) : null}
            </>
          ) : stats.grandTotal > 0 ? (
            <>
              <span className="dsw-tip-h">
                {stats.peakColTotal > 0 ? `Peak ${shownLabel}` : shownLabel}
              </span>
              <span className="dsw-tip-sep" aria-hidden="true">
                ·
              </span>
              <span>
                {fmtNum(stats.peakColTotal > 0 ? stats.peakColTotal : stats.grandTotal)}{" "}
                {unitLabel}
              </span>
              {leadIdx >= 0 && stats.peakColTotal > 0 ? (
                <>
                  <span className="dsw-tip-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="dsw-tip-soft">{series[leadIdx].label} leads</span>
                </>
              ) : null}
            </>
          ) : (
            <span className="dsw-tip-soft">No {unitLabel} yet</span>
          )}
        </div>

        <div className="dsw-body">
          <div
            ref={plotRef}
            className="dsw-plot"
            onPointerMove={handleScrub}
            onPointerDown={(e) => {
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // synthetic event
              }
              handleScrub(e);
            }}
            onPointerUp={(e) => {
              try {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              } catch {
                // already released
              }
              if (e.pointerType !== "mouse") handleLeavePlot();
            }}
            onPointerLeave={handleLeavePlot}
            onPointerCancel={handleLeavePlot}
          >
            <svg
              ref={svgRef}
              className="dsw-svg"
              width={plotW}
              height={geom.height}
              viewBox={`0 0 ${plotW} ${geom.height}`}
              role="img"
              aria-label={`${title}: ${fmtNum(stats.grandTotal)} ${unitLabel} across ${series.length} tracks`}
            >
              {grid}
            </svg>
          </div>
        </div>

        <div
          className="dsw-line"
          style={{ transform: `translateX(${x}px)`, height: geom.height + 10 }}
          aria-hidden="true"
        />

        {axisLabels.length > 0 ? (
          <div className="dsw-axis" aria-hidden="true">
            {axisLabels.map((lbl, idx) => (
              <span key={`${idx}-${lbl}`}>{lbl}</span>
            ))}
          </div>
        ) : null}
      </div>

      {series.length > 0 ? (
        <div
          className="dsw-foot"
          data-hints={showHints || undefined}
          onPointerLeave={() => setHoverRow(null)}
        >
          {series.map((s, idx) => {
            const isScrubbing = activeBucket !== null;
            const value = isScrubbing ? Math.max(0, s.buckets[activeBucket] ?? 0) : Math.max(0, s.total);
            const denom = isScrubbing ? shownColTotal : stats.grandTotal;
            const share = pct(value, denom);
            const isLead = isScrubbing && focusRow === null && idx === leadIdx && value > 0;
            const isDim = focusRow !== null && focusRow !== idx;
            const isHot = focusRow === idx;

            return (
              <button
                key={s.key}
                type="button"
                className="dsw-stat"
                data-lead={isLead || undefined}
                data-dim={isDim || undefined}
                data-hot={isHot || undefined}
                aria-pressed={safePinned === idx}
                style={{ ["--c" as string]: `var(--dsw-c${idx + 1})` } as CSSProperties}
                onPointerEnter={() => setHoverRow(idx)}
                onFocus={() => setHoverRow(idx)}
                onBlur={() => setHoverRow(null)}
                onClick={() => {
                  playTick(0.3);
                  setPinnedRow((prev) => (prev === idx ? null : idx));
                }}
              >
                <span className="dsw-stat-top">
                  <span className="dsw-stat-left">
                    <span className="dsw-key" aria-hidden="true" />
                    <span className="dsw-stat-name">{s.label}</span>
                  </span>
                  <span className="dsw-stat-nums">
                    <b>{fmtNum(value)}</b>
                    <span className="dsw-stat-pct">{share}%</span>
                  </span>
                </span>
                {showHints && s.hint ? (
                  <span className="dsw-stat-hint">{s.hint}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
