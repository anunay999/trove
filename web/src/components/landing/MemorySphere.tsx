import { type RefObject, useEffect, useRef } from "react";

/**
 * Interactive 2D canvas light-sphere backdrop adapted from Bencho's LineSphere,
 * restated in Trove's obsidian + bone/emerald palette.
 *
 * - Listens passively to pointer events on the enclosing hero section so CTAs
 *   and text remain 100% clickable and crisp.
 * - Pauses automatically when scrolled offscreen (IntersectionObserver), when
 *   document.hidden is true, and renders a static frame under reduced motion.
 */
export type SphereShape = "globe" | "sphere" | "ring";

const TAN = Math.tan((45 / 2) * (Math.PI / 180));
const CAM_Z = 5;
const SHIMMER = 1.65;
const SEGS = 8;
const BANDS = 14;

const GRAD = new Float32Array(512 * 2);
{
  let s = 1234567;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 512; i += 1) {
    const a = rnd() * Math.PI * 2;
    GRAD[i * 2] = Math.cos(a);
    GRAD[i * 2 + 1] = Math.sin(a);
  }
}

const hash = (x: number, y: number) => (((x * 374761393) ^ (y * 668265263)) >>> 0) % 512;

function simplex(px: number, py: number): number {
  const K1 = 0.366025404;
  const K2 = 0.211324865;
  const i = Math.floor(px + (px + py) * K1);
  const j = Math.floor(py + (px + py) * K1);
  const ax = px - i + (i + j) * K2;
  const ay = py - j + (i + j) * K2;
  const o = ax > ay ? 1 : 0;
  const bx = ax - o + K2;
  const by = ay - (1 - o) + K2;
  const cx = ax - 1 + 2 * K2;
  const cy = ay - 1 + 2 * K2;
  const corner = (dx: number, dy: number, gx: number, gy: number) => {
    const h = 0.5 - dx * dx - dy * dy;
    if (h <= 0) return 0;
    const g = hash(gx, gy) * 2;
    return h * h * h * (dx * GRAD[g] + dy * GRAD[g + 1]);
  };
  return (corner(ax, ay, i, j) + corner(bx, by, i + o, j + 1 - o) + corner(cx, cy, i + 1, j + 1)) * 65.98;
}

type P3 = [number, number, number];
type Seed = { dir: P3; len: number; r1: number; r2: number; r3: number; emerald: boolean };
type Stroke = {
  a: P3;
  b: P3;
  ink: number;
  dot: number;
  arc?: (u: number) => P3;
};

function makeSeeds(n: number): Seed[] {
  const out: Seed[] = [];
  const phi = (1 + Math.sqrt(5)) / 2;
  let s = 99;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i += 1) {
    const a = (2 * Math.PI * i) / phi;
    const t = Math.acos(1 - (2 * (i + 0.5)) / n);
    const r1 = rnd();
    out.push({
      dir: [Math.sin(t) * Math.cos(a), Math.sin(t) * Math.sin(a), Math.cos(t)],
      len: 1.48 + rnd() * 0.14,
      r1,
      r2: rnd(),
      r3: rnd(),
      // ~34% emerald signal strokes, rest subtle warm bone
      emerald: r1 < 0.34,
    });
  }
  return out;
}

const norm = (p: P3): P3 => {
  const l = Math.hypot(p[0], p[1], p[2]) || 1;
  return [p[0] / l, p[1] / l, p[2] / l];
};
const cross = (p: P3, q: P3): P3 => [
  p[1] * q[2] - p[2] * q[1],
  p[2] * q[0] - p[0] * q[2],
  p[0] * q[1] - p[1] * q[0],
];
const lerp3 = (p: P3, q: P3, k: number): P3 => [
  p[0] + (q[0] - p[0]) * k,
  p[1] + (q[1] - p[1]) * k,
  p[2] + (q[2] - p[2]) * k,
];
const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);
const along = (t: number) => 0.06 + 0.94 * t ** 2.3;
const pathOf = (s: Stroke, u: number): P3 => (s.arc ? s.arc(u) : lerp3(s.a, s.b, u));

function turn(p: P3, spin: number, tilt: number): P3 {
  const cs = Math.cos(spin);
  const ss = Math.sin(spin);
  const x = p[0] * cs + p[2] * ss;
  const z0 = -p[0] * ss + p[2] * cs;
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  return [x, p[1] * ct - z0 * st, p[1] * st + z0 * ct];
}

function place(shape: SphereShape, sd: Seed, t: number): Stroke {
  const [dx, dy, dz] = sd.dir;
  const nv = simplex(dx * 2 + 2 + t * 0.08, dy * 2 + 2 + t * 0.08) * 0.5 + 0.5;
  const breathe = 1 + (nv - 0.5) * 0.035;

  if (shape === "sphere") {
    const l = sd.len * breathe;
    const p = turn([dx * l, dy * l, dz * l], t * 0.08, 0.12);
    return { a: [0, 0, 0], b: p, ink: 0.92, dot: 1 };
  }

  if (shape === "globe") {
    const R = 1.68;
    const P = norm([-0.46, 0.42, 0.78]);
    const U = norm(cross(P, [0, 0, 1]));
    const V = cross(P, U);
    const ph = sd.r3 * Math.PI * 2 + t * 0.025;
    const W: P3 = [
      U[0] * Math.cos(ph) + V[0] * Math.sin(ph),
      U[1] * Math.cos(ph) + V[1] * Math.sin(ph),
      U[2] * Math.cos(ph) + V[2] * Math.sin(ph),
    ];
    const on = (th: number): P3 => {
      const c = Math.cos(th);
      const sn = Math.sin(th);
      return [P[0] * c + W[0] * sn, P[1] * c + W[1] * sn, P[2] * c + W[2] * sn];
    };
    let th = (0.38 + sd.r2 * 1.95) * (1 + (breathe - 1) * 0.3);
    for (let q = 0.06; q < th; q += 0.06) {
      const nrm = on(q);
      const pt: P3 = [nrm[0] * R, nrm[1] * R, nrm[2] * R];
      const toCam: P3 = [-pt[0], -pt[1], CAM_Z - pt[2]];
      if (nrm[0] * toCam[0] + nrm[1] * toCam[1] + nrm[2] * toCam[2] < 0.14) {
        th = q;
        break;
      }
    }
    const arc = (u: number): P3 => {
      const nrm = on(th * u);
      return [nrm[0] * R, nrm[1] * R, nrm[2] * R];
    };
    return { a: arc(0), b: arc(1), ink: 0.68, dot: sd.r1 < 0.72 ? 1 : 0, arc };
  }

  // ring
  const th = Math.atan2(dy, dx) + t * 0.2;
  const ph = sd.r1 * Math.PI * 2;
  const band = 0.12 + sd.r2 * 0.09;
  const R = 1.62 * (1 + (breathe - 1) * 0.4) + Math.cos(ph) * band;
  const q = turn([Math.cos(th) * R, Math.sin(ph) * band, Math.sin(th) * R], 0, 0.44);
  return { a: [0, 0, 0], b: q, ink: 0.94, dot: 1 };
}

export function MemorySphere({
  shape,
  listenRef,
}: {
  shape: SphereShape;
  listenRef: RefObject<HTMLElement | null>;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const shapeCtrlRef = useRef<{
    from: SphereShape;
    to: SphereShape;
    morphAt: number;
    wake: () => void;
  }>({
    from: shape,
    to: shape,
    morphAt: -1,
    wake: () => undefined,
  });

  useEffect(() => {
    const ctrl = shapeCtrlRef.current;
    if (ctrl.to === shape) return;
    ctrl.from = ctrl.to;
    ctrl.to = shape;
    ctrl.morphAt = performance.now();
    ctrl.wake();
  }, [shape]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const narrow = window.innerWidth < 768;
    const count = narrow ? 320 : 540;
    const sd = makeSeeds(count);

    const off = new Float32Array(count * 3);
    const vel = new Float32Array(count * 3);

    let width = 880;
    let height = 560;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      width = Math.max(320, Math.round(rect.width));
      height = Math.max(320, Math.round(rect.height));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    };
    resize();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    ro?.observe(wrap);

    let mx = 999;
    let my = 999;

    const targetEl = listenRef.current ?? wrap;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      mx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      my = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
      wake();
    };
    const onLeave = () => {
      mx = 999;
      my = 999;
    };
    targetEl.addEventListener("pointermove", onMove, { passive: true });
    targetEl.addEventListener("pointerleave", onLeave);

    let raf = 0;
    let visible = true;
    let start = -1;
    let last = -1;
    let clock = 0;

    const draw = (now: number) => {
      raf = 0;
      if (start < 0) {
        start = now;
        last = now;
      }
      const dms = Math.min(80, Math.max(0, now - last));
      last = now;
      if (!reduced) clock += dms / 1000;

      const aspect = width / height;
      const ndc = (p: P3): [number, number] => {
        const d = CAM_Z - p[2];
        return [p[0] / d / (TAN * aspect), p[1] / d / TAN];
      };
      const toPx = (p: P3): [number, number] => {
        const [x, y] = ndc(p);
        return [(x + 1) * 0.5 * width, (1 - y) * 0.5 * height];
      };

      const intro = reduced ? 1 : Math.min(1, (now - start) / 1100);
      const scale = 0.78 + 0.22 * (1 - (1 - intro) ** 3);
      const ctrl = shapeCtrlRef.current;
      const mt = ctrl.morphAt < 0 ? 9 : reduced ? 1 : (now - ctrl.morphAt) / 1050;
      const dtScale = (dms / 1000) * 60;
      const radius = 0.62;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const boneBands = Array.from({ length: BANDS }, () => new Path2D());
      const boneDots = Array.from({ length: BANDS }, () => new Path2D());
      const emBands = Array.from({ length: BANDS }, () => new Path2D());
      const emDots = Array.from({ length: BANDS }, () => new Path2D());

      for (let i = 0; i < count; i += 1) {
        const s = sd[i];
        let st = place(ctrl.to, s, clock);
        const to0 = st;

        if (mt < 1 && ctrl.from !== ctrl.to) {
          const k = ease(Math.max(0, Math.min(1, (mt - (i / count) * 0.35) / 0.65)));
          const p = place(ctrl.from, s, clock);
          const lift = Math.sin(Math.PI * k) * 0.32;
          const b = lerp3(p.b, st.b, k);
          const bl = Math.hypot(b[0], b[1], b[2]) || 1;
          st = {
            a: lerp3(p.a, st.a, k),
            b: [b[0] + (b[0] / bl) * lift, b[1] + (b[1] / bl) * lift, b[2] + (b[2] / bl) * lift],
            ink: p.ink + (st.ink - p.ink) * k,
            dot: p.dot + (st.dot - p.dot) * k,
          };
          if (p.arc || to0.arc) {
            const pa = p;
            const pb = to0;
            const kk = k;
            const lf = lift;
            st.arc = (u: number) => {
              const q = lerp3(pathOf(pa, u), pathOf(pb, u), kk);
              const ql = Math.hypot(q[0], q[1], q[2]) || 1;
              return [
                q[0] + (q[0] / ql) * lf * u,
                q[1] + (q[1] / ql) * lf * u,
                q[2] + (q[2] / ql) * lf * u,
              ];
            };
          }
        }

        const o = i * 3;
        const tip: P3 = [
          (st.b[0] + off[o]) * scale,
          (st.b[1] + off[o + 1]) * scale,
          (st.b[2] + off[o + 2]) * scale,
        ];
        const root: P3 = [st.a[0] * scale, st.a[1] * scale, st.a[2] * scale];

        if (!reduced) {
          const [qx, qy] = ndc(tip);
          const hx = qx - mx;
          const hy = qy - my;
          const m = Math.sqrt(hx * hx + hy * hy);
          if (m < radius && m > 0.001) {
            const f =
              (1 - m / radius) ** 2 *
              0.048 *
              (0.8 + 0.4 * Math.sin(0.1 * i + 0.001 * now)) *
              dtScale;
            const rl =
              Math.hypot(st.b[0] - st.a[0], st.b[1] - st.a[1], st.b[2] - st.a[2]) || 1;
            const dx = (hx / m) * 0.85 + ((st.b[0] - st.a[0]) / rl) * 0.15;
            const dy = (hy / m) * 0.85 + ((st.b[1] - st.a[1]) / rl) * 0.15;
            const dz = ((st.b[2] - st.a[2]) / rl) * 0.15;
            const l = Math.hypot(dx, dy, dz) || 1;
            vel[o] += (dx / l) * f;
            vel[o + 1] += (dy / l) * f;
            vel[o + 2] += (dz / l) * f;
          }
          const gone = Math.hypot(off[o], off[o + 1], off[o + 2]);
          const kSpring = 0.05 * (1 + (gone / 2) ** 1.5) * dtScale;
          const damp = (m < 1.5 * radius ? 0.78 : 0.9) ** dtScale;
          for (let j = 0; j < 3; j += 1) {
            vel[o + j] = (vel[o + j] - off[o + j] * kSpring) * damp;
            off[o + j] += vel[o + j] * dtScale;
          }
        }

        const [sx, sy] = toPx(root);
        const [ex, ey] = toPx(tip);
        const shimmer = reduced ? 0.82 : Math.sin(clock * SHIMMER + i * 0.11) * 0.36 + 0.64;

        const bands = s.emerald ? emBands : boneBands;
        const dots = s.emerald ? emDots : boneDots;

        let lx = sx;
        let ly = sy;
        const arc = st.arc;
        const segs = arc ? SEGS * 2 : SEGS;
        for (let g = 1; g <= segs; g += 1) {
          const u = g / segs;
          let x: number;
          let y: number;
          if (arc) {
            const q = arc(u);
            [x, y] = toPx([
              (q[0] + off[o] * u) * scale,
              (q[1] + off[o + 1] * u) * scale,
              (q[2] + off[o + 2] * u) * scale,
            ]);
          } else {
            x = sx + (ex - sx) * u;
            y = sy + (ey - sy) * u;
          }
          const b = Math.min(
            BANDS - 1,
            Math.floor(along((g - 0.5) / segs) * shimmer * st.ink * BANDS),
          );
          if (b > 0) {
            bands[b].moveTo(lx, ly);
            bands[b].lineTo(x, y);
          }
          lx = x;
          ly = y;
        }

        const r = 1.15 * shimmer * st.dot;
        const db = Math.min(BANDS - 1, Math.floor(0.85 * shimmer * Math.min(1, st.dot) * BANDS));
        if (db > 0 && r > 0.18) {
          dots[db].moveTo(ex + r, ey);
          dots[db].arc(ex, ey, r, 0, Math.PI * 2);
        }
      }

      ctx.globalCompositeOperation = "lighter";
      ctx.lineWidth = 1 / dpr;

      for (let b = 1; b < BANDS; b += 1) {
        const al = ((b + 0.5) / BANDS) * 0.72;
        ctx.strokeStyle = `rgba(236, 235, 229, ${(al * 0.68).toFixed(3)})`;
        ctx.stroke(boneBands[b]);
        ctx.fillStyle = `rgba(236, 235, 229, ${(al * 0.82).toFixed(3)})`;
        ctx.fill(boneDots[b]);

        ctx.strokeStyle = `rgba(16, 185, 129, ${(al * 0.92).toFixed(3)})`;
        ctx.stroke(emBands[b]);
        ctx.fillStyle = `rgba(52, 211, 153, ${Math.min(1, al * 1.05).toFixed(3)})`;
        ctx.fill(emDots[b]);
      }

      ctx.globalCompositeOperation = "source-over";

      if (!reduced && visible && !document.hidden) {
        raf = requestAnimationFrame(draw);
      }
    };

    const wake = () => {
      if (raf || !visible || document.hidden) return;
      last = performance.now();
      raf = requestAnimationFrame(draw);
    };
    shapeCtrlRef.current.wake = wake;

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(([entry]) => {
            visible = entry.isIntersecting;
            if (visible) wake();
          })
        : null;
    io?.observe(wrap);

    const onVis = () => {
      if (!document.hidden && visible) wake();
    };
    document.addEventListener("visibilitychange", onVis);

    wake();

    return () => {
      cancelAnimationFrame(raf);
      io?.disconnect();
      ro?.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      targetEl.removeEventListener("pointermove", onMove);
      targetEl.removeEventListener("pointerleave", onLeave);
    };
  }, [listenRef]);

  return (
    <div
      ref={wrapRef}
      aria-hidden="true"
      className="memory-sphere pointer-events-none absolute inset-x-0 top-0 h-[560px] overflow-hidden md:h-[640px]"
    >
      <canvas ref={canvasRef} className="block size-full" />
    </div>
  );
}
