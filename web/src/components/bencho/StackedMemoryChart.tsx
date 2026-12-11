import { type CSSProperties, type PointerEvent, useEffect, useMemo, useRef, useState } from "react";
import { animate, motion, useMotionValue } from "motion/react";
import { playTick } from "./sounds";
import "./charts.css";

export interface DailySeriesPoint {
  date: string;
  count?: number;
  memories?: number;
  documents?: number;
}

export interface StackedMemoryChartProps {
  memoriesPerDay: DailySeriesPoint[];
  sourcesIngestedPerDay?: DailySeriesPoint[];
  sourcesPerDay?: DailySeriesPoint[];
  eventsPerDay?: Array<{ date: string; total: number; writes: number }>;
}

type Mode = "Day" | "Week";

interface BucketBar {
  vals: [number, number, number]; // [memories, sources, otherActivity]
  label: string;
  short: string;
}

const SERIES = [
  { key: "memories", label: "Memories", cssVar: "--stb-c1" },
  { key: "sources", label: "Sources", cssVar: "--stb-c2" },
  { key: "activity", label: "Other activity", cssVar: "--stb-c3" },
] as const;

const CH = 132;
const SEG_GAP = 2;
const LIFT = 2;
const TIP_W = 158;
const DAY_MS = 86_400_000;
const DAY_WINDOW = 28;
const WEEK_WINDOW = 14;
const SPRING = { type: "spring" as const, stiffness: 380, damping: 34 };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EMPTY_POINTS: DailySeriesPoint[] = [];
const EMPTY_EVENTS: Array<{ date: string; total: number; writes: number }> = [];

function pointCount(p: DailySeriesPoint): number {
  const raw = p.count ?? p.memories ?? p.documents ?? 0;
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function parseUtcDate(iso: string): number {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return Date.now();
  return Date.UTC(y, m - 1, d);
}

function isoFromUtc(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmtShort(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function fmtNum(v: number): string {
  return Math.round(v).toLocaleString("en-US");
}

function buildBuckets(
  mode: Mode,
  memoriesPerDay: DailySeriesPoint[],
  sourcesList: DailySeriesPoint[],
  eventsPerDay: Array<{ date: string; total: number; writes: number }>,
): BucketBar[] {
  const memMap = new Map<string, number>();
  const srcMap = new Map<string, number>();
  const evtMap = new Map<string, number>();

  let latestMs = 0;

  for (const row of memoriesPerDay) {
    const k = row.date.slice(0, 10);
    memMap.set(k, (memMap.get(k) ?? 0) + pointCount(row));
    latestMs = Math.max(latestMs, parseUtcDate(k));
  }
  for (const row of sourcesList) {
    const k = row.date.slice(0, 10);
    srcMap.set(k, (srcMap.get(k) ?? 0) + pointCount(row));
    latestMs = Math.max(latestMs, parseUtcDate(k));
  }
  for (const row of eventsPerDay) {
    const k = row.date.slice(0, 10);
    evtMap.set(k, (evtMap.get(k) ?? 0) + Math.max(0, row.total));
    latestMs = Math.max(latestMs, parseUtcDate(k));
  }

  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const endMs = Math.max(todayUtc, latestMs || todayUtc);

  if (mode === "Day") {
    const bars: BucketBar[] = [];
    for (let i = DAY_WINDOW - 1; i >= 0; i--) {
      const ms = endMs - i * DAY_MS;
      const key = isoFromUtc(ms);
      const mem = memMap.get(key) ?? 0;
      const src = srcMap.get(key) ?? 0;
      const evt = evtMap.get(key) ?? 0;
      const other = Math.max(0, evt - mem - src);
      const label = fmtShort(ms);
      bars.push({ vals: [mem, src, other], label, short: label });
    }
    return bars;
  }

  // Week mode: Monday-aligned ISO weeks ending in the week of endMs
  const endDay = new Date(endMs).getUTCDay(); // 0=Sun..6=Sat
  const offsetToMon = (endDay + 6) % 7;
  const lastWeekStart = endMs - offsetToMon * DAY_MS;
  const bars: BucketBar[] = [];

  for (let w = WEEK_WINDOW - 1; w >= 0; w--) {
    const startMs = lastWeekStart - w * 7 * DAY_MS;
    const stopMs = Math.min(endMs, startMs + 6 * DAY_MS);
    let mem = 0;
    let src = 0;
    let other = 0;
    for (let d = 0; d < 7; d++) {
      const dayMs = startMs + d * DAY_MS;
      if (dayMs > endMs) break;
      const key = isoFromUtc(dayMs);
      const m = memMap.get(key) ?? 0;
      const s = srcMap.get(key) ?? 0;
      const e = evtMap.get(key) ?? 0;
      mem += m;
      src += s;
      other += Math.max(0, e - m - s);
    }
    const sd = new Date(startMs);
    const ed = new Date(stopMs);
    const label = sd.getUTCMonth() === ed.getUTCMonth()
      ? `${fmtShort(startMs)} – ${ed.getUTCDate()}`
      : `${fmtShort(startMs)} – ${fmtShort(stopMs)}`;
    bars.push({ vals: [mem, src, other], label, short: fmtShort(startMs) });
  }
  return bars;
}

export function StackedMemoryChart({
  memoriesPerDay,
  sourcesIngestedPerDay,
  sourcesPerDay,
  eventsPerDay = EMPTY_EVENTS,
}: StackedMemoryChartProps) {
  const root = useRef<HTMLDivElement>(null);
  const plot = useRef<HTMLDivElement>(null);

  const [mode, setMode] = useState<Mode>("Day");
  const [at, setAt] = useState<number | null>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  const [plotW, setPlotW] = useState(440);

  useEffect(() => {
    const el = root.current;
    if (!el || seen || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setSeen(true);
          io.disconnect();
        }
      },
      { threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);

  useEffect(() => {
    const el = plot.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const next = Math.max(220, Math.round(el.clientWidth || 440));
      setPlotW((prev) => (prev === next ? prev : next));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const activeSources = sourcesIngestedPerDay ?? sourcesPerDay ?? EMPTY_POINTS;

  const data = useMemo(
    () => buildBuckets(mode, memoriesPerDay, activeSources, eventsPerDay),
    [mode, memoriesPerDay, activeSources, eventsPerDay],
  );

  const hasActivitySeries = useMemo(
    () => data.some((b) => b.vals[2] > 0),
    [data],
  );

  const n = data.length;
  const totals = useMemo(
    () => data.map((b) => b.vals[0] + b.vals[1] + b.vals[2]),
    [data],
  );
  const grandTotal = useMemo(() => totals.reduce((a, b) => a + b, 0), [totals]);
  const memoryTotal = useMemo(() => data.reduce((a, b) => a + b.vals[0], 0), [data]);
  const sourceTotal = useMemo(() => data.reduce((a, b) => a + b.vals[1], 0), [data]);

  const [gen, setGen] = useState(0);
  const lastTotal = useRef(grandTotal);
  useEffect(() => {
    if (lastTotal.current === grandTotal) return;
    lastTotal.current = grandTotal;
    setGen((g) => g + 1);
  }, [grandTotal]);

  const desiredGap = mode === "Day" ? 5 : 8;
  const g = Math.max(2, Math.min(desiredGap, (plotW - 4 * n) / Math.max(1, n - 1)));
  const bw = Math.max(4, (plotW - g * Math.max(0, n - 1)) / Math.max(1, n));
  const r = Math.min(3, bw / 2);

  const maxT = Math.max(1, ...totals);

  const layout = useMemo(() => {
    const activeCount = hasActivitySeries ? 3 : 2;
    const usableH = CH - LIFT - 6;
    return data.map((b) => {
      const nonZero = b.vals.slice(0, activeCount).filter((v) => v > 0).length;
      const gapTotal = Math.max(0, nonZero - 1) * SEG_GAP;
      const scale = Math.max(0.1, (usableH - gapTotal) / maxT);
      let y = 0;
      const segs = b.vals.slice(0, activeCount).map((v) => {
        if (v <= 0) return { bottom: y, h: 0 };
        const h = Math.max(3, v * scale);
        const seg = { bottom: y, h };
        y += h + SEG_GAP;
        return seg;
      });
      return { segs, top: nonZero > 0 ? y - SEG_GAP : 0 };
    });
  }, [data, hasActivitySeries, maxT]);

  const ringX = useMotionValue(0);
  const ringY = useMotionValue(0);
  const ringH = useMotionValue(0);
  const tipX = useMotionValue(0);
  const prevAt = useRef<number | null>(null);

  useEffect(() => {
    if (at === null || at >= n) {
      prevAt.current = null;
      return;
    }
    const col = layout[at];
    const left = at * (bw + g);
    const x = left - 3;
    const up = seen ? Math.max(6, col.top) : 0;
    const y = CH - LIFT - up - 3;
    const h = up + LIFT + 7;

    const right = left + bw + 10;
    const tx =
      right + TIP_W <= plotW || left - 10 - TIP_W < 0
        ? Math.max(0, Math.min(plotW - TIP_W, right))
        : left - 10 - TIP_W;

    const move = (mv: typeof ringX, val: number) => {
      if (prevAt.current === null) mv.set(val);
      else animate(mv, val, SPRING);
    };
    move(ringX, x);
    move(ringY, y);
    move(ringH, h);
    move(tipX, tx);
    prevAt.current = at;
  }, [at, n, bw, g, mode, seen, plotW, layout, ringX, ringY, ringH, tipX]);

  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const box = plot.current?.getBoundingClientRect();
    if (!box || box.width === 0 || n === 0) return;
    const idx = Math.floor(((e.clientX - box.left) / box.width) * n);
    setAt(Math.max(0, Math.min(n - 1, idx)));
  };

  const cur = at !== null && at < n ? data[at] : null;
  const visibleSeries = hasActivitySeries ? SERIES : SERIES.slice(0, 2);

  return (
    <section
      ref={root}
      className="stb"
      data-scrub={cur ? "" : undefined}
      style={
        {
          "--stb-r": `${r}px`,
          "--stb-rr": `${r + 3}px`,
        } as CSSProperties
      }
      aria-label="Memory cadence chart"
    >
      <div className="stb-head">
        <div className="stb-titles">
          <span className="stb-title">Memory cadence</span>
          <span className="stb-sub">
            {mode === "Day" ? `Last ${DAY_WINDOW} days` : `Last ${WEEK_WINDOW} weeks`}
          </span>
        </div>

        <div className="stb-seg-ctl" data-mode={mode} role="tablist" aria-label="Aggregation interval">
          <span className="stb-thumb" aria-hidden="true" />
          {(["Day", "Week"] as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              data-on={mode === m || undefined}
              className="stb-tab"
              onClick={() => {
                playTick(0.4);
                setMode(m);
                setAt(null);
              }}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      <div className="stb-meta-row">
        <div className="stb-figure">
          <span className="stb-num" aria-label={fmtNum(grandTotal)}>
            {fmtNum(grandTotal)
              .split("")
              .map((ch, i) => (
                <span
                  key={`${gen}-${i}`}
                  className="stb-digit"
                  data-pop={gen > 0 || undefined}
                  style={{ "--i": i } as CSSProperties}
                  aria-hidden="true"
                >
                  {ch}
                </span>
              ))}
          </span>
          <span className="stb-unit">
            {hasActivitySeries
              ? `${fmtNum(memoryTotal)} memories · ${fmtNum(sourceTotal)} sources`
              : "memories & sources"}
          </span>
        </div>

        <div className="stb-legend" aria-hidden="true">
          {visibleSeries.map((s) => (
            <span key={s.key} className="stb-legend-item">
              <span className="stb-legend-swatch" style={{ background: `var(${s.cssVar})` }} />
              {s.label}
            </span>
          ))}
        </div>
      </div>

      {grandTotal === 0 ? (
        <div className="stb-empty">
          No memory activity recorded in this window yet.
        </div>
      ) : (
        <>
          <div
            ref={plot}
            className="stb-plot"
            style={{ height: CH + 4 }}
            onPointerDown={(e) => {
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // scripted pointer
              }
              pick(e);
            }}
            onPointerMove={pick}
            onPointerUp={(e) => {
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                // scripted pointer
              }
              if (e.pointerType !== "mouse") setAt(null);
            }}
            onPointerCancel={() => setAt(null)}
            onPointerLeave={() => setAt(null)}
          >
            <span className="stb-base" style={{ top: CH }} />

            {data.map((_, i) => (
              <div
                key={`${mode}-${i}`}
                className="stb-col"
                data-on={at === i || undefined}
                style={{ left: i * (bw + g), width: bw, "--i": i } as CSSProperties}
              >
                {layout[i].segs.map((seg, k) => (
                  <span
                    key={k}
                    className="stb-bar"
                    style={
                      {
                        "--c": `var(${visibleSeries[k].cssVar})`,
                        bottom: 4 + LIFT + (seen ? seg.bottom : 0),
                        height: seen ? seg.h : 0,
                      } as CSSProperties
                    }
                  />
                ))}
              </div>
            ))}

            <motion.span
              className="stb-ring"
              aria-hidden="true"
              style={{ x: ringX, y: ringY, height: ringH, width: bw + 6 }}
            />

            <motion.div
              className="stb-tip"
              style={{ x: tipX, width: TIP_W }}
              aria-hidden={!cur}
            >
              {cur && at !== null && (
                <>
                  <div className="stb-tip-head">
                    <span>{cur.label}</span>
                    <b>{fmtNum(totals[at])}</b>
                  </div>
                  {visibleSeries.map((s, k) => (
                    <div className="stb-tip-row" key={s.key}>
                      <i style={{ "--c": `var(${s.cssVar})` } as CSSProperties} />
                      <span>{s.label}</span>
                      <b>{fmtNum(cur.vals[k])}</b>
                    </div>
                  ))}
                </>
              )}
            </motion.div>
          </div>

          <div className="stb-axis">
            <span>{data[0]?.short ?? ""}</span>
            <span>{data[Math.floor(n / 2)]?.short ?? ""}</span>
            <span>{data[n - 1]?.short ?? ""}</span>
          </div>
        </>
      )}
    </section>
  );
}
