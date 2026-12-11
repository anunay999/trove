import { useEffect, useMemo, useRef, useState } from "react";
import { ChartNoAxesColumn, Grip } from "lucide-react";
import { playTick } from "./sounds";
import "./charts.css";

export interface StandingActivityCalendarProps {
  eventsPerDay: Array<{ date: string; total: number; writes: number }>;
}

interface DayCell {
  w: number;
  d: number;
  iso: string;
  date: Date;
  total: number;
  writes: number;
}

type RGB = [number, number, number];

const WEEKS = 26;
const DAYS = 7;
const CELL = 10;
const GAP = 2;
const STEP = CELL + GAP;
const DAY_MS = 86_400_000;

const EMERALD_DARK: readonly RGB[] = [
  [0, 0, 0],
  [16, 74, 56],
  [14, 118, 84],
  [16, 165, 118],
  [52, 211, 153],
];

const EMERALD_LIGHT: readonly RGB[] = [
  [0, 0, 0],
  [167, 243, 208],
  [110, 231, 183],
  [16, 185, 129],
  [5, 122, 85],
];

function parseRgb(s: string, fallback: RGB): RGB {
  const nums = s.match(/[\d.]+/g)?.slice(0, 3).map(Number);
  if (!nums || nums.length < 3 || nums.some((n) => !Number.isFinite(n))) return fallback;
  return [nums[0], nums[1], nums[2]];
}

function mixRgb(a: RGB, b: RGB, k: number): RGB {
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function toCss(c: RGB): string {
  return `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;
}

function roundedPoly(ctx: CanvasRenderingContext2D, q: [number, number][], r: number) {
  const n = q.length;
  const mid = (a: [number, number], b: [number, number]): [number, number] => [
    (a[0] + b[0]) / 2,
    (a[1] + b[1]) / 2,
  ];
  const start = mid(q[n - 1], q[0]);
  ctx.moveTo(start[0], start[1]);
  for (let k = 0; k < n; k++) {
    const a = q[k];
    const b = q[(k + 1) % n];
    const prev = q[(k + n - 1) % n];
    const lim =
      Math.min(
        Math.hypot(a[0] - prev[0], a[1] - prev[1]),
        Math.hypot(b[0] - a[0], b[1] - a[1]),
      ) / 2;
    ctx.arcTo(a[0], a[1], b[0], b[1], Math.min(r, lim));
  }
}

function isoUtc(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function fmtNum(n: number): string {
  return n.toLocaleString("en-US");
}

function levelFor(total: number, cap: number): number {
  if (total <= 0) return 0;
  const ratio = total / Math.max(4, cap);
  if (ratio <= 0.22) return 1;
  if (ratio <= 0.48) return 2;
  if (ratio <= 0.78) return 3;
  return 4;
}

export function StandingActivityCalendar({ eventsPerDay }: StandingActivityCalendarProps) {
  const [standing, setStanding] = useState(true);
  const [tip, setTip] = useState<{ x: number; y: number; i: number } | null>(null);
  const [stageSize, setStageSize] = useState({ w: 520, h: 184 });
  const [todayUtc] = useState(() => {
    const now = new Date();
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  });

  const stageRef = useRef<HTMLDivElement>(null);
  const cvRef = useRef<HTMLCanvasElement>(null);
  const wakeRef = useRef<() => void>(() => {});
  const standingRef = useRef(standing);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const w = Math.max(260, Math.round(el.clientWidth || 520));
      const h = Math.max(168, Math.min(224, Math.round(w * 0.35)));
      setStageSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { days, months, stats, cap } = useMemo(() => {
    const byDate = new Map<string, { total: number; writes: number }>();
    let latestMs = 0;

    for (const row of eventsPerDay) {
      const key = row.date.slice(0, 10);
      const prev = byDate.get(key) ?? { total: 0, writes: 0 };
      byDate.set(key, {
        total: prev.total + Math.max(0, row.total),
        writes: prev.writes + Math.max(0, row.writes),
      });
      const [y, m, d] = key.split("-").map(Number);
      if (y && m && d) {
        const ms = Date.UTC(y, m - 1, d);
        if (ms > latestMs) latestMs = ms;
      }
    }

    const anchorMs = Math.max(todayUtc, latestMs || todayUtc);

    // Align the final column to Monday..Sunday containing anchorMs
    const anchorWd = (new Date(anchorMs).getUTCDay() + 6) % 7; // Mon=0..Sun=6
    const lastMonday = anchorMs - anchorWd * DAY_MS;
    const startMs = lastMonday - (WEEKS - 1) * 7 * DAY_MS;

    const cells: DayCell[] = [];
    for (let i = 0; i < WEEKS * DAYS; i++) {
      const w = Math.floor(i / DAYS);
      const d = i % DAYS;
      const ms = startMs + i * DAY_MS;
      const iso = isoUtc(ms);
      const rec = byDate.get(iso);
      cells.push({
        w,
        d,
        iso,
        date: new Date(ms),
        total: rec?.total ?? 0,
        writes: rec?.writes ?? 0,
      });
    }

    const monthLabels: Array<{ w: number; label: string }> = [];
    let prevMonth = -1;
    for (let w = 0; w < WEEKS; w++) {
      const d = new Date(startMs + w * 7 * DAY_MS);
      const m = d.getUTCMonth();
      if (m !== prevMonth) {
        prevMonth = m;
        monthLabels.push({
          w,
          label: d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }),
        });
      }
    }

    let totalEvents = 0;
    let activeDays = 0;
    let bestDay = 0;
    for (const c of cells) {
      totalEvents += c.total;
      if (c.total > 0) activeDays += 1;
      if (c.total > bestDay) bestDay = c.total;
    }

    // Current streak: consecutive active days ending today or yesterday
    const todayIso = isoUtc(anchorMs);
    let endIdx = cells.findIndex((c) => c.iso === todayIso);
    if (endIdx < 0) endIdx = cells.length - 1;
    if (cells[endIdx]?.total === 0 && endIdx > 0 && cells[endIdx - 1]?.total > 0) {
      endIdx -= 1;
    }
    let currentStreak = 0;
    for (let k = endIdx; k >= 0; k--) {
      if (cells[k].total > 0) currentStreak += 1;
      else break;
    }

    const nonZero = cells.map((c) => c.total).filter((v) => v > 0).sort((a, b) => a - b);
    const p90 = nonZero.length > 0 ? nonZero[Math.floor((nonZero.length - 1) * 0.92)] : 10;
    const computedCap = Math.max(8, Math.min(bestDay || 8, Math.max(p90, Math.round(bestDay * 0.75))));

    return {
      days: cells,
      months: monthLabels,
      cap: computedCap,
      stats: {
        total: totalEvents,
        active: activeDays,
        best: bestDay,
        streak: currentStreak,
      },
    };
  }, [eventsPerDay, todayUtc]);

  useEffect(() => {
    standingRef.current = standing;
    wakeRef.current();
  }, [standing, stageSize, days]);

  useEffect(() => {
    const el = cvRef.current;
    if (!el) return;
    const ctx = el.getContext("2d");
    if (!ctx) return;

    const W = stageSize.w;
    const H = stageSize.h;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    el.width = Math.round(W * dpr);
    el.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    let t = standingRef.current ? 1 : 0;
    let tv = 0;
    let turn = 0;
    let turnAim = 0;
    let hover = -1;
    let ink: RGB = [245, 245, 242];
    let ground: RGB = [26, 26, 25];
    let isDark = document.documentElement.classList.contains("dark");
    let themeReadAt = -1e9;
    let raf = 0;
    let lastTs = 0;
    let held: { x: number; turn: number } | null = null;
    const hitFaces: Array<{ i: number; q: [number, number][] }> = [];

    const draw = (now: number) => {
      const dt = lastTs ? Math.min(0.033, (now - lastTs) / 1000) : 1 / 60;
      lastTs = now;

      const up = standingRef.current;
      const goal = up ? 1 : 0;
      if (still) {
        t = goal;
        tv = 0;
      } else {
        const k = 150;
        const c = 2 * Math.sqrt(k) * 0.62;
        tv += (k * (goal - t) - c * tv) * dt;
        t += tv * dt;
      }

      if (!up) turnAim = 0;
      turn += (turnAim - turn) * (1 - Math.exp(-dt * (held ? 30 : 8)));

      if (now - themeReadAt > 400) {
        const cs = getComputedStyle(el);
        isDark = document.documentElement.classList.contains("dark");
        ink = parseRgb(cs.color, isDark ? [245, 245, 242] : [17, 17, 17]);
        ground = parseRgb(cs.backgroundColor, isDark ? [26, 26, 25] : [255, 255, 255]);
        themeReadAt = now;
      }

      const ramp = isDark ? EMERALD_DARK : EMERALD_LIGHT;
      const emptyCol = mixRgb(ground, ink, isDark ? 0.1 : 0.08);
      const topColors: RGB[] = [emptyCol, ramp[1], ramp[2], ramp[3], ramp[4]];
      const shadeBase: RGB = isDark ? [6, 12, 10] : [20, 40, 32];

      const ts = Math.max(0, Math.min(1.08, t));
      const pitch = (90 - 40 * ts) * (Math.PI / 180);
      const yaw = (-20 * Math.min(1, ts) + turn) * (Math.PI / 180);
      const sy = Math.sin(yaw);
      const cyw = Math.cos(yaw);
      const sp = Math.sin(pitch);
      const cp = Math.cos(pitch);

      const ox = (WEEKS * STEP) / 2;
      const oy = (DAYS * STEP) / 2;
      const proj = (x: number, y: number, z: number) => {
        const X = x - ox;
        const Y = y - oy;
        const rx = X * cyw - Y * sy;
        const ry = X * sy + Y * cyw;
        return { sx: rx, sy: ry * sp - z * cp, depth: ry * cp + z * sp };
      };

      const tall = 40;
      const spread = 0.34;

      type Face = { pts: [number, number][]; fill: string; depth: number; i: number; top?: true };
      const faces: Face[] = [];

      for (let i = 0; i < days.length; i++) {
        const cell = days[i];
        const lv = levelFor(cell.total, cap);
        const lag = (cell.w / (WEEKS - 1)) * spread;
        const rise = Math.max(0, Math.min(1.15, (t - lag) / (1 - spread)));
        const normH = Math.min(1, cell.total / Math.max(1, cap));
        const z = cell.total > 0 ? Math.max(2.2, normH * tall) * rise : 0.55 * rise;

        const x0 = cell.w * STEP;
        const y0 = cell.d * STEP;
        const x1 = x0 + CELL;
        const y1 = y0 + CELL;

        const top = [
          proj(x0, y0, z),
          proj(x1, y0, z),
          proj(x1, y1, z),
          proj(x0, y1, z),
        ];
        const col = topColors[lv];
        const depth = proj((x0 + x1) / 2, (y0 + y1) / 2, z / 2).depth;

        if (z > 0.35) {
          const sideA = [
            proj(x0, y1, z),
            proj(x1, y1, z),
            proj(x1, y1, 0),
            proj(x0, y1, 0),
          ];
          const sideB =
            sy < 0
              ? [proj(x0, y0, z), proj(x0, y1, z), proj(x0, y1, 0), proj(x0, y0, 0)]
              : [proj(x1, y0, z), proj(x1, y1, z), proj(x1, y1, 0), proj(x1, y0, 0)];

          faces.push({
            pts: sideA.map((p) => [p.sx, p.sy]),
            fill: toCss(mixRgb(col, shadeBase, i === hover ? 0.04 : 0.16)),
            depth: depth - 0.01,
            i,
          });
          if (Math.abs(sy) > 0.06) {
            faces.push({
              pts: sideB.map((p) => [p.sx, p.sy]),
              fill: toCss(mixRgb(col, shadeBase, i === hover ? 0.08 : 0.28)),
              depth: depth - 0.02,
              i,
            });
          }
        }

        const topCol = i === hover ? mixRgb(col, ink, 0.34) : col;
        faces.push({
          pts: top.map((p) => [p.sx, p.sy]),
          fill: toCss(topCol),
          depth,
          i,
          top: true,
        });
      }

      faces.sort((a, b) => a.depth - b.depth);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;

      const labelPts = months.map((m) => {
        const p = proj(m.w * STEP, DAYS * STEP + 20, 0);
        return [p.sx, p.sy] as [number, number];
      });

      for (const pts of [...faces.map((f) => f.pts), labelPts]) {
        for (const [x, y] of pts) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }

      const spanX = Math.max(1, maxX - minX);
      const spanY = Math.max(1, maxY - minY);
      const s = Math.min(1.65, (W - 16) / spanX, (H - 14) / spanY);
      const dx = W / 2 - ((minX + maxX) / 2) * s;
      const dy = H / 2 - ((minY + maxY) / 2) * s;

      ctx.clearRect(0, 0, W, H);
      hitFaces.length = 0;

      const round = CELL * 0.28 * s * Math.max(0, 1 - Math.min(1, ts) * 1.6);
      for (const f of faces) {
        ctx.fillStyle = f.fill;
        ctx.beginPath();
        const q = f.pts.map(([x, y]) => [dx + x * s, dy + y * s] as [number, number]);
        if (f.top && round > 0.25) {
          roundedPoly(ctx, q, round);
        } else {
          q.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        }
        ctx.closePath();
        ctx.fill();
        hitFaces.push({ i: f.i, q });
      }

      ctx.font = '500 11px "Geist Mono Variable", ui-monospace, monospace';
      ctx.fillStyle = toCss(mixRgb(ground, ink, 0.48));
      ctx.textBaseline = "alphabetic";
      for (const m of months) {
        const p = proj(m.w * STEP, DAYS * STEP + 20, 0);
        ctx.fillText(m.label, dx + p.sx * s, dy + p.sy * s);
      }

      const moving =
        Math.abs(goal - t) > 0.0006 ||
        Math.abs(tv) > 0.001 ||
        Math.abs(turnAim - turn) > 0.05;
      raf = moving || held ? requestAnimationFrame(draw) : 0;
      if (!raf) lastTs = 0;
    };

    const go = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };

    const recolour = new MutationObserver(() => {
      themeReadAt = -1e9;
      go();
    });
    recolour.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });

    wakeRef.current = go;
    go();

    const localPt = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      const k = W / (rect.width || W);
      return { x: (e.clientX - rect.left) * k, y: (e.clientY - rect.top) * k, k };
    };

    const inside = (q: [number, number][], x: number, y: number) => {
      let insideFlag = false;
      for (let a = 0, b = q.length - 1; a < q.length; b = a++) {
        if (
          (q[a][1] > y) !== (q[b][1] > y) &&
          x < ((q[b][0] - q[a][0]) * (y - q[a][1])) / (q[b][1] - q[a][1]) + q[a][0]
        ) {
          insideFlag = !insideFlag;
        }
      }
      return insideFlag;
    };

    const pick = (x: number, y: number) => {
      for (let k = hitFaces.length - 1; k >= 0; k--) {
        if (inside(hitFaces[k].q, x, y)) return hitFaces[k].i;
      }
      return -1;
    };

    const onMove = (e: PointerEvent) => {
      const p = localPt(e);
      if (held) {
        turnAim = Math.max(-42, Math.min(42, held.turn + (e.clientX - held.x) * p.k * 0.35));
        go();
        return;
      }
      const idx = pick(p.x, p.y);
      if (idx !== hover) {
        hover = idx;
        go();
      }
      setTip(idx >= 0 ? { x: Math.max(54, Math.min(W - 54, p.x)), y: p.y, i: idx } : null);
    };

    const onDown = (e: PointerEvent) => {
      if (!standingRef.current || e.button !== 0) return;
      held = { x: e.clientX, turn: turnAim };
      setTip(null);
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // synthetic event
      }
      go();
    };

    const onUp = (e: PointerEvent) => {
      if (!held) return;
      held = null;
      try {
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
      } catch {
        // already released
      }
    };

    const onLeave = () => {
      hover = -1;
      setTip(null);
      go();
    };

    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    el.addEventListener("pointerleave", onLeave);

    return () => {
      cancelAnimationFrame(raf);
      recolour.disconnect();
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
      el.removeEventListener("pointerleave", onLeave);
    };
  }, [days, months, cap, stageSize]);

  const tipDay = tip ? days[tip.i] : null;

  return (
    <section
      className="scl"
      data-standing={standing || undefined}
      aria-label="Activity calendar"
    >
      <div className="scl-head">
        <div className="scl-total">
          <span className="scl-num">{fmtNum(stats.total)}</span>
          <span className="scl-of">Events in the last 6 months</span>
        </div>

        <div className="scl-seg" role="radiogroup" aria-label="Calendar perspective">
          {(
            [
              ["Flat", Grip],
              ["Skyline", ChartNoAxesColumn],
            ] as const
          ).map(([label, Icon]) => {
            const checked = (label === "Skyline") === standing;
            return (
              <button
                key={label}
                type="button"
                role="radio"
                aria-checked={checked}
                className="scl-tab"
                onClick={() => {
                  playTick(0.45);
                  setStanding(label === "Skyline");
                }}
              >
                <Icon size={13} strokeWidth={2} aria-hidden="true" />
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div ref={stageRef} className="scl-stage">
        <canvas
          ref={cvRef}
          className="scl-cv"
          style={{ width: "100%", height: stageSize.h }}
          role="img"
          aria-label={`26 weeks of activity, ${standing ? "rendered as a 3D skyline" : "rendered as a flat heatmap"}`}
        />
        <span className="scl-hint" aria-hidden="true">
          Drag to orbit
        </span>
        {tipDay && tip && (
          <span className="scl-tip" style={{ left: tip.x, top: tip.y }}>
            <b>
              {tipDay.total > 0
                ? `${fmtNum(tipDay.total)} event${tipDay.total === 1 ? "" : "s"}${tipDay.writes > 0 ? ` · ${fmtNum(tipDay.writes)} writes` : ""}`
                : "No activity"}
            </b>
            {fmtDate(tipDay.date)}
          </span>
        )}
      </div>

      <div className="scl-stats">
        <div>
          <span>Active days</span>
          <b>{fmtNum(stats.active)}</b>
        </div>
        <div>
          <span>Best day</span>
          <b>{fmtNum(stats.best)}</b>
        </div>
        <div>
          <span>Current streak</span>
          <b>{stats.streak}d</b>
        </div>
      </div>
    </section>
  );
}
