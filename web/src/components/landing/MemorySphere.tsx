import { type RefObject, useEffect, useRef } from "react";

/**
 * Interactive 3D living memory sphere rendered on 2D canvas with depth-sorted
 * luminous nodes, subtle geodesic lattice chords, and live 3-hop emerald +
 * superseded amber memory paths animated directly on the sphere's own nodes.
 *
 * - Supports smooth 3D morphing across Constellation ("globe"), Sphere ("sphere"),
 *   and Ring ("ring") while keeping the active memory story readable face-on.
 * - Pauses automatically when scrolled offscreen (IntersectionObserver), when
 *   document.hidden is true, and renders a crisp static frame under reduced motion.
 */
export type SphereShape = "globe" | "sphere" | "ring";

export type LabelPlacement =
  | "above"
  | "below"
  | "left"
  | "right"
  | "above-left"
  | "above-right"
  | "below-left"
  | "below-right";

export type StoryAnchorNode = {
  /** Unit direction on the front hemisphere of the 3D sphere (+x right, +y up, +z viewer) */
  sphereDir: readonly [number, number, number];
  /** Angle (radians) along the 3D tilted ring for Ring morph */
  ringAngle: number;
  /** Vertical offset along ring band */
  ringLift?: number;
  label: string;
  placement: LabelPlacement;
};

export type MemoryStorySpec = {
  id: string;
  tabLabel: string;
  hub: StoryAnchorNode;
  live: StoryAnchorNode;
  source: StoryAnchorNode;
  superseded: StoryAnchorNode;
};

const TAN = Math.tan((45 / 2) * (Math.PI / 180));
const CAM_Z = 5.0;
const SHIMMER = 1.55;
const SEGS = 6;
const BANDS = 10;
const SPHERE_RADIUS = 1.54;
const CYCLE_SECONDS = 5.5;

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

type Seed = {
  dir: P3;
  len: number;
  r1: number;
  r2: number;
  r3: number;
  size: number;
  emerald: boolean;
};

type Stroke = {
  a: P3;
  b: P3;
  ink: number;
  dot: number;
  arc?: (u: number) => P3;
};

type ProjectedDot = {
  x: number;
  y: number;
  z: number;
  r: number;
  depth01: number;
  shimmer: number;
  emerald: boolean;
  bright: boolean;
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
    const r2 = rnd();
    const r3 = rnd();
    out.push({
      dir: [Math.sin(t) * Math.cos(a), Math.sin(t) * Math.sin(a), Math.cos(t)],
      len: SPHERE_RADIUS - 0.05 + r2 * 0.11,
      r1,
      r2,
      r3,
      // Give ~22% of nodes a slightly larger star-node tier for clear depth hierarchy
      size: r3 > 0.78 ? 0.72 + (r3 - 0.78) * 1.25 : 0.18 + r3 * 0.62,
      emerald: r1 < 0.3,
    });
  }
  return out;
}

function makeSurfaceChords(seeds: readonly Seed[]): Array<[number, number]> {
  const chords: Array<[number, number]> = [];
  const degree = new Uint8Array(seeds.length);
  const maxDist = seeds.length > 300 ? 0.245 : 0.285;
  const maxDistSq = maxDist * maxDist;

  for (let i = 0; i < seeds.length; i += 1) {
    if (degree[i] >= 2) continue;
    const a = seeds[i].dir;
    for (let j = i + 1; j < seeds.length; j += 1) {
      if (degree[j] >= 2) continue;
      const b = seeds[j].dir;
      const dx = a[0] - b[0];
      const dy = a[1] - b[1];
      const dz = a[2] - b[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < maxDistSq) {
        chords.push([i, j]);
        degree[i] += 1;
        degree[j] += 1;
        if (degree[i] >= 2) break;
      }
    }
  }
  return chords;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

const norm = (p: readonly [number, number, number]): P3 => {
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
const easeOutCubic = (x: number) => 1 - (1 - x) ** 3;
const along = (t: number) => 0.14 + 0.86 * t ** 1.75;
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

function makeGlowSprite(inner: string, mid: string, outer: string): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 48;
  c.height = 48;
  const gctx = c.getContext("2d");
  if (!gctx) return c;
  const g = gctx.createRadialGradient(24, 24, 0, 24, 24, 24);
  g.addColorStop(0, inner);
  g.addColorStop(0.32, mid);
  g.addColorStop(0.7, outer);
  g.addColorStop(1, "rgba(0,0,0,0)");
  gctx.fillStyle = g;
  gctx.fillRect(0, 0, 48, 48);
  return c;
}

function placeSeed(shape: SphereShape, sd: Seed, t: number, spinBias: number, tiltBias: number): Stroke {
  const [dx, dy, dz] = sd.dir;
  const nv = simplex(dx * 2 + 2 + t * 0.08, dy * 2 + 2 + t * 0.08) * 0.5 + 0.5;
  const breathe = 1 + (nv - 0.5) * 0.036;

  if (shape === "sphere") {
    const l = sd.len * breathe;
    const p = turn([dx * l, dy * l, dz * l], t * 0.095 + spinBias, 0.14 + tiltBias);
    // Start radial filaments slightly outside core so center stays luminous, not blown out
    const root: P3 = [p[0] * 0.16, p[1] * 0.16, p[2] * 0.16];
    return { a: root, b: p, ink: 0.96, dot: 1 };
  }

  if (shape === "globe") {
    const R = 1.66;
    const P = norm([-0.46, 0.42, 0.78]);
    const U = norm(cross(P, [0, 0, 1]));
    const V = cross(P, U);
    const ph = sd.r3 * Math.PI * 2 + t * 0.03 + spinBias * 0.4;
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
    let th = (0.42 + sd.r2 * 1.92) * (1 + (breathe - 1) * 0.3);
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
    return { a: arc(0), b: arc(1), ink: 0.78, dot: sd.r1 < 0.78 ? 1 : 0, arc };
  }

  // ring
  const th = Math.atan2(dy, dx) + t * 0.18 + spinBias * 0.5;
  const ph = sd.r1 * Math.PI * 2;
  const band = 0.13 + sd.r2 * 0.1;
  const R = 1.62 * (1 + (breathe - 1) * 0.35) + Math.cos(ph) * band;
  const q = turn([Math.cos(th) * R, Math.sin(ph) * band, Math.sin(th) * R], 0, 0.46 + tiltBias * 0.5);
  return { a: [q[0] * 0.24, q[1] * 0.24, q[2] * 0.24], b: q, ink: 0.94, dot: 1 };
}

function placeStoryAnchor(
  shape: SphereShape,
  anchor: StoryAnchorNode,
  t: number,
  yawLibration: number,
  pitchLibration: number,
): P3 {
  const dir = norm(anchor.sphereDir);
  const nv = simplex(dir[0] * 1.8 + 3 + t * 0.07, dir[1] * 1.8 + 3 + t * 0.07) * 0.5 + 0.5;
  const breathe = 1 + (nv - 0.5) * 0.028;

  if (shape === "sphere") {
    const r = (SPHERE_RADIUS + 0.05) * breathe;
    return turn([dir[0] * r, dir[1] * r, dir[2] * r], yawLibration, pitchLibration);
  }

  if (shape === "globe") {
    const r = 1.68 * breathe;
    return turn([dir[0] * r, dir[1] * r, dir[2] * r], yawLibration * 0.65, pitchLibration * 0.65);
  }

  // ring
  const th = anchor.ringAngle + Math.sin(t * 0.25) * 0.05;
  const R = 1.62 * breathe;
  const liftY = anchor.ringLift ?? 0;
  return turn([Math.cos(th) * R, liftY, Math.sin(th) * R], yawLibration * 0.35, 0.46 + pitchLibration * 0.4);
}

function sampleStoryCurve(a: P3, b: P3, u: number, shapeWeight: number): P3 {
  const q = lerp3(a, b, u);
  const arch = Math.sin(Math.PI * u);
  if (shapeWeight > 0.15) {
    // Hug the outer surface of the 3D sphere / globe with a gentle luminous lift
    const rA = Math.hypot(a[0], a[1], a[2]) || SPHERE_RADIUS;
    const rB = Math.hypot(b[0], b[1], b[2]) || SPHERE_RADIUS;
    const targetR = (rA + (rB - rA) * u) * (1 + 0.055 * arch);
    const ql = Math.hypot(q[0], q[1], q[2]) || 1;
    const onSphere: P3 = [(q[0] / ql) * targetR, (q[1] / ql) * targetR, (q[2] / ql) * targetR];
    return lerp3(q, onSphere, shapeWeight);
  }
  // Gentle forward lift in ring mode
  return [q[0], q[1] + 0.1 * arch, q[2] + 0.12 * arch];
}

function labelPlacementTransform(placement: LabelPlacement): string {
  switch (placement) {
    case "above":
      return "translate(-50%, calc(-100% - 14px))";
    case "below":
      return "translate(-50%, 14px)";
    case "left":
      return "translate(calc(-100% - 14px), -50%)";
    case "right":
      return "translate(14px, -50%)";
    case "above-left":
      return "translate(calc(-100% - 12px), calc(-100% - 10px))";
    case "above-right":
      return "translate(12px, calc(-100% - 10px))";
    case "below-left":
      return "translate(calc(-100% - 12px), 10px)";
    case "below-right":
      return "translate(12px, 10px)";
  }
}

export function MemorySphere({
  shape,
  story,
  listenRef,
  className = "",
}: {
  shape: SphereShape;
  story?: MemoryStorySpec;
  listenRef: RefObject<HTMLElement | null>;
  className?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const hubLabelRef = useRef<HTMLDivElement>(null);
  const liveLabelRef = useRef<HTMLDivElement>(null);
  const sourceLabelRef = useRef<HTMLDivElement>(null);
  const supLabelRef = useRef<HTMLDivElement>(null);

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

  const storyCtrlRef = useRef<{
    current: MemoryStorySpec | undefined;
    changedAt: number;
    spinTarget: number;
    spinCurrent: number;
  }>({
    current: story,
    changedAt: -1,
    spinTarget: 0,
    spinCurrent: 0,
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
    const sc = storyCtrlRef.current;
    const prevId = sc.current?.id;
    sc.current = story;
    if (story && prevId && prevId !== story.id) {
      sc.changedAt = performance.now();
      // Gently turn the 3D sphere toward the next memory cluster
      sc.spinTarget += 0.62;
    } else if (story && sc.changedAt < 0) {
      sc.changedAt = performance.now();
    }
    shapeCtrlRef.current.wake();
  }, [story]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const narrow = window.innerWidth < 768;
    const count = narrow ? 250 : 370;
    const sd = makeSeeds(count);
    const chords = makeSurfaceChords(sd);

    const off = new Float32Array(count * 3);
    const vel = new Float32Array(count * 3);
    const tipsX = new Float32Array(count);
    const tipsY = new Float32Array(count);
    const tipsZ = new Float32Array(count);

    const boneGlow = makeGlowSprite(
      "rgba(242, 241, 236, 0.42)",
      "rgba(236, 235, 229, 0.16)",
      "rgba(236, 235, 229, 0.03)",
    );
    const emeraldGlow = makeGlowSprite(
      "rgba(110, 231, 183, 0.56)",
      "rgba(16, 185, 129, 0.24)",
      "rgba(16, 185, 129, 0.04)",
    );
    const amberGlow = makeGlowSprite(
      "rgba(253, 230, 196, 0.52)",
      "rgba(227, 161, 95, 0.28)",
      "rgba(227, 161, 95, 0.04)",
    );

    let width = 620;
    let height = 520;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      width = Math.max(300, Math.round(rect.width));
      height = Math.max(300, Math.round(rect.height));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    };
    resize();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    ro?.observe(wrap);

    let mx = 999;
    let my = 999;
    let pxSmooth = 0;
    let pySmooth = 0;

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

      // Uniform aspect-safe perspective projection so the 3D sphere never clips on any viewport
      const minDim = Math.min(width, height);
      const focal = (minDim * 0.5) / TAN;
      const cx = width * 0.5;
      const cy = height * 0.5;

      const ndc = (p: P3): [number, number] => {
        const d = Math.max(1.2, CAM_Z - p[2]);
        const px = (p[0] / d) * focal;
        const py = (p[1] / d) * focal;
        return [px / (width * 0.5), py / (height * 0.5)];
      };

      const toPx = (p: P3): [number, number] => {
        const d = Math.max(1.2, CAM_Z - p[2]);
        return [cx + (p[0] / d) * focal, cy - (p[1] / d) * focal];
      };

      const intro = reduced ? 1 : Math.min(1, (now - start) / 950);
      const scale = 0.84 + 0.16 * easeOutCubic(intro);
      const ctrl = shapeCtrlRef.current;
      const sc = storyCtrlRef.current;
      const mt = ctrl.morphAt < 0 ? 9 : reduced ? 1 : (now - ctrl.morphAt) / 1050;
      const dtScale = (dms / 1000) * 60;
      const radius = 0.58;

      // Smoothly settle scenario turn impulse and subtle pointer parallax
      if (!reduced) {
        sc.spinCurrent += (sc.spinTarget - sc.spinCurrent) * Math.min(1, 0.065 * dtScale);
        const targetPx = Math.abs(mx) <= 1.2 ? clamp(mx, -1, 1) * 0.1 : 0;
        const targetPy = Math.abs(my) <= 1.2 ? clamp(my, -1, 1) * 0.08 : 0;
        pxSmooth += (targetPx - pxSmooth) * Math.min(1, 0.07 * dtScale);
        pySmooth += (targetPy - pySmooth) * Math.min(1, 0.07 * dtScale);
      }

      const sphereWeight = (() => {
        const wOf = (s: SphereShape) => (s === "sphere" ? 1 : s === "globe" ? 0.35 : 0);
        if (mt >= 1 || ctrl.from === ctrl.to) return wOf(ctrl.to);
        const k = ease(clamp(mt, 0, 1));
        return wOf(ctrl.from) + (wOf(ctrl.to) - wOf(ctrl.from)) * k;
      })();

      const curveSphereWeight = (() => {
        const wOf = (s: SphereShape) => (s === "ring" ? 0 : 1);
        if (mt >= 1 || ctrl.from === ctrl.to) return wOf(ctrl.to);
        const k = ease(clamp(mt, 0, 1));
        return wOf(ctrl.from) + (wOf(ctrl.to) - wOf(ctrl.from)) * k;
      })();

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // 1. Subtle obsidian-emerald inner luminescence behind the 3D sphere
      const orbRadiusPx = (SPHERE_RADIUS / Math.sqrt(CAM_Z * CAM_Z - SPHERE_RADIUS * SPHERE_RADIUS)) * focal * scale;
      const bgGrad = ctx.createRadialGradient(cx, cy, orbRadiusPx * 0.08, cx, cy, orbRadiusPx * 1.22);
      bgGrad.addColorStop(0, "rgba(16, 185, 129, 0.11)");
      bgGrad.addColorStop(0.55, "rgba(16, 185, 129, 0.045)");
      bgGrad.addColorStop(0.86, "rgba(236, 235, 229, 0.015)");
      bgGrad.addColorStop(1, "rgba(6, 7, 10, 0)");
      ctx.fillStyle = bgGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, orbRadiusPx * 1.22, 0, Math.PI * 2);
      ctx.fill();

      // Whisper-faint sculptural spherical rim outline in Sphere / Constellation modes
      if (sphereWeight > 0.05) {
        ctx.save();
        ctx.strokeStyle = `rgba(236, 235, 229, ${(0.075 * sphereWeight).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, orbRadiusPx * 1.005, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      const boneBands = Array.from({ length: BANDS }, () => new Path2D());
      const emBands = Array.from({ length: BANDS }, () => new Path2D());
      const dotsToDraw: ProjectedDot[] = [];

      const spinBias = sc.spinCurrent + pxSmooth;
      const tiltBias = -pySmooth;

      // 2. Compute 3D seed positions, pointer spring physics, and radial/geodesic filaments
      for (let i = 0; i < count; i += 1) {
        const s = sd[i];
        let st = placeSeed(ctrl.to, s, clock, spinBias, tiltBias);
        const to0 = st;

        if (mt < 1 && ctrl.from !== ctrl.to) {
          const k = ease(clamp((mt - (i / count) * 0.34) / 0.66, 0, 1));
          const p = placeSeed(ctrl.from, s, clock, spinBias, tiltBias);
          const lift = Math.sin(Math.PI * k) * 0.28;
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
              0.044 *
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
          const kSpring = 0.052 * (1 + (gone / 2) ** 1.5) * dtScale;
          const damp = (m < 1.5 * radius ? 0.78 : 0.9) ** dtScale;
          for (let j = 0; j < 3; j += 1) {
            vel[o + j] = (vel[o + j] - off[o + j] * kSpring) * damp;
            off[o + j] += vel[o + j] * dtScale;
          }
        }

        const [sx, sy] = toPx(root);
        const [ex, ey] = toPx(tip);
        tipsX[i] = ex;
        tipsY[i] = ey;
        tipsZ[i] = tip[2];

        const depth01 = clamp((tip[2] + SPHERE_RADIUS) / (SPHERE_RADIUS * 2), 0, 1);
        const depthAtten = 0.24 + 0.76 * depth01 ** 1.25;
        const shimmer = reduced ? 0.86 : Math.sin(clock * SHIMMER + i * 0.13) * 0.24 + 0.76;

        const bands = s.emerald ? emBands : boneBands;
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
          const energy = along((g - 0.5) / segs) * shimmer * st.ink * depthAtten;
          const b = Math.min(BANDS - 1, Math.floor(energy * BANDS));
          if (b > 0) {
            bands[b].moveTo(lx, ly);
            bands[b].lineTo(x, y);
          }
          lx = x;
          ly = y;
        }

        if (st.dot > 0.12) {
          const persp = CAM_Z / Math.max(1.8, CAM_Z - tip[2]);
          let r: number;
          if (depth01 >= 0.44) {
            const front = (depth01 - 0.44) / 0.56;
            // Prominent 2.6px–4.6px luminous cores on the front hemisphere
            r = (2.25 + front * 1.25 + s.size * 1.05) * (0.86 + 0.14 * persp) * st.dot;
          } else {
            r = (0.95 + depth01 * 1.45 + s.size * 0.55) * persp * st.dot;
          }
          dotsToDraw.push({
            x: ex,
            y: ey,
            z: tip[2],
            r,
            depth01,
            shimmer,
            emerald: s.emerald,
            bright: depth01 > 0.68 && s.size > 0.6,
          });
        }
      }

      // 3. Crisp depth-attenuated radial/geodesic filaments
      ctx.globalCompositeOperation = "lighter";
      ctx.lineCap = "round";
      ctx.lineWidth = 1.05;

      for (let b = 1; b < BANDS; b += 1) {
        const normB = (b + 0.5) / BANDS;
        // Front hemisphere filaments land cleanly in rgba(236, 235, 229, 0.24–0.36)
        const boneAlpha = 0.05 + normB * 0.31;
        ctx.strokeStyle = `rgba(236, 235, 229, ${boneAlpha.toFixed(3)})`;
        ctx.stroke(boneBands[b]);

        const emAlpha = 0.06 + normB * 0.34;
        ctx.strokeStyle = `rgba(16, 185, 129, ${emAlpha.toFixed(3)})`;
        ctx.stroke(emBands[b]);
      }

      // 4. Subtle 3D geodesic surface lattice chords (gives unmistakable 3D graph structure)
      if (sphereWeight > 0.06) {
        const backChordPath = new Path2D();
        const midChordPath = new Path2D();
        const frontChordPath = new Path2D();
        for (let c = 0; c < chords.length; c += 1) {
          const [i, j] = chords[c];
          const avgZ = (tipsZ[i] + tipsZ[j]) * 0.5;
          const d01 = clamp((avgZ + SPHERE_RADIUS) / (SPHERE_RADIUS * 2), 0, 1);
          const targetPath = d01 > 0.64 ? frontChordPath : d01 > 0.38 ? midChordPath : backChordPath;
          targetPath.moveTo(tipsX[i], tipsY[i]);
          targetPath.lineTo(tipsX[j], tipsY[j]);
        }
        ctx.lineWidth = 0.9;
        ctx.strokeStyle = `rgba(236, 235, 229, ${(0.045 * sphereWeight).toFixed(3)})`;
        ctx.stroke(backChordPath);
        ctx.strokeStyle = `rgba(236, 235, 229, ${(0.11 * sphereWeight).toFixed(3)})`;
        ctx.stroke(midChordPath);
        ctx.strokeStyle = `rgba(236, 235, 229, ${(0.2 * sphereWeight).toFixed(3)})`;
        ctx.stroke(frontChordPath);
      }

      ctx.globalCompositeOperation = "source-over";

      // 5. Depth-sorted prominent node dots (back to front)
      dotsToDraw.sort((a, b) => a.z - b.z);
      for (let i = 0; i < dotsToDraw.length; i += 1) {
        const d = dotsToDraw[i];
        const frontFactor = clamp((d.depth01 - 0.35) / 0.65, 0, 1);

        // Soft radial glow halo around front-hemisphere dots
        if (d.depth01 > 0.42) {
          const haloSize = d.r * (d.emerald ? 5.6 : 4.8);
          ctx.globalAlpha = (0.28 + frontFactor * 0.55) * d.shimmer;
          ctx.drawImage(
            d.emerald ? emeraldGlow : boneGlow,
            d.x - haloSize * 0.5,
            d.y - haloSize * 0.5,
            haloSize,
            haloSize,
          );
          ctx.globalAlpha = 1;
        }

        const coreAlpha = clamp(
          (0.18 + d.depth01 ** 1.15 * 0.78) * (0.82 + 0.18 * d.shimmer),
          0.14,
          0.98,
        );
        ctx.fillStyle = d.emerald
          ? `rgba(110, 231, 183, ${coreAlpha.toFixed(3)})`
          : `rgba(240, 239, 233, ${coreAlpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
        ctx.fill();

        // Crisp specular pin-center on prominent front nodes
        if (d.bright) {
          ctx.fillStyle = d.emerald ? "rgba(236, 253, 245, 0.92)" : "rgba(255, 255, 255, 0.9)";
          ctx.beginPath();
          ctx.arc(d.x, d.y, Math.max(1.0, d.r * 0.38), 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 6. Living 3D memory story path (3-hop emerald + superseded warm amber)
      const activeStory = sc.current;
      if (activeStory) {
        const yawLib = (reduced ? 0 : Math.sin(clock * 0.36) * 0.12) + pxSmooth * 0.7;
        const pitchLib = 0.08 + (reduced ? 0 : Math.cos(clock * 0.28) * 0.045) - pySmooth * 0.7;

        const computeAnchor = (anchor: StoryAnchorNode): P3 => {
          const toP = placeStoryAnchor(ctrl.to, anchor, clock, yawLib, pitchLib);
          if (mt < 1 && ctrl.from !== ctrl.to) {
            const k = ease(clamp(mt, 0, 1));
            const fromP = placeStoryAnchor(ctrl.from, anchor, clock, yawLib, pitchLib);
            const lift = Math.sin(Math.PI * k) * 0.24;
            const b = lerp3(fromP, toP, k);
            const bl = Math.hypot(b[0], b[1], b[2]) || 1;
            return [
              (b[0] + (b[0] / bl) * lift) * scale,
              (b[1] + (b[1] / bl) * lift) * scale,
              (b[2] + (b[2] / bl) * lift) * scale,
            ];
          }
          return [toP[0] * scale, toP[1] * scale, toP[2] * scale];
        };

        const hub3 = computeAnchor(activeStory.hub);
        const live3 = computeAnchor(activeStory.live);
        const source3 = computeAnchor(activeStory.source);
        const sup3 = computeAnchor(activeStory.superseded);

        const elapsedSec = reduced
          ? 2.8
          : ((now - (sc.changedAt > 0 ? sc.changedAt : start)) / 1000) % CYCLE_SECONDS;

        // Draw subtle local emerald tendrils connecting hub & live to nearest front sphere dots
        ctx.save();
        ctx.lineWidth = 0.85;
        ctx.strokeStyle = "rgba(52, 211, 153, 0.18)";
        const [hxPx, hyPx] = toPx(hub3);
        const [lxPx, lyPx] = toPx(live3);
        const [sxPx, syPx] = toPx(source3);
        const [supPx, supPy] = toPx(sup3);

        const attachTendrils = (px: number, py: number, maxLinks: number) => {
          let linked = 0;
          for (let i = dotsToDraw.length - 1; i >= 0 && linked < maxLinks; i -= 1) {
            const d = dotsToDraw[i];
            if (d.depth01 < 0.56) break;
            const dist = Math.hypot(d.x - px, d.y - py);
            if (dist > 22 && dist < 88) {
              ctx.beginPath();
              ctx.moveTo(px, py);
              ctx.lineTo(d.x, d.y);
              ctx.stroke();
              linked += 1;
            }
          }
        };
        attachTendrils(hxPx, hyPx, 3);
        attachTendrils(lxPx, lyPx, 3);
        ctx.restore();

        // Helper to trace a 3D geodesic curve between two points on the sphere
        const traceGeodesic = (a: P3, b: P3, uMax = 1) => {
          const steps = 28;
          ctx.beginPath();
          for (let step = 0; step <= steps; step += 1) {
            const u = (step / steps) * uMax;
            const p = sampleStoryCurve(a, b, u, curveSphereWeight);
            const [x, y] = toPx(p);
            if (step === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
        };

        // Helper to draw a 3D tangent-plane circle hugging the sphere's curvature
        const drawTangentRing = (
          center3: P3,
          rad3D: number,
          strokeStyle: string,
          lineWidth: number,
          dash?: number[],
          rotOffset = 0,
        ) => {
          const n = norm(center3);
          const refAxis: P3 = Math.abs(n[1]) < 0.88 ? [0, 1, 0] : [1, 0, 0];
          const uVec = norm(cross(n, refAxis));
          const vVec = cross(n, uVec);
          ctx.save();
          ctx.strokeStyle = strokeStyle;
          ctx.lineWidth = lineWidth;
          if (dash) ctx.setLineDash(dash);
          ctx.beginPath();
          const segCount = 32;
          for (let k = 0; k <= segCount; k += 1) {
            const ang = (k / segCount) * Math.PI * 2 + rotOffset;
            const ca = Math.cos(ang) * rad3D;
            const sa = Math.sin(ang) * rad3D;
            const pt: P3 = [
              center3[0] + uVec[0] * ca + vVec[0] * sa,
              center3[1] + uVec[1] * ca + vVec[1] * sa,
              center3[2] + uVec[2] * ca + vVec[2] * sa,
            ];
            const [x, y] = toPx(pt);
            if (k === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
          ctx.restore();
        };

        // 6a. Dashed warm-amber 3D filament from hub ⇢ superseded node
        const supFade = reduced ? 1 : clamp(elapsedSec / 0.55, 0.28, 1);
        ctx.save();
        traceGeodesic(hub3, sup3, 1);
        ctx.strokeStyle = `rgba(227, 161, 95, ${(0.18 * supFade).toFixed(3)})`;
        ctx.lineWidth = 4.5;
        ctx.stroke();
        traceGeodesic(hub3, sup3, 1);
        ctx.strokeStyle = `rgba(227, 161, 95, ${(0.72 * supFade).toFixed(3)})`;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4.5, 5]);
        ctx.lineDashOffset = reduced ? 0 : -clock * 12;
        ctx.stroke();
        ctx.restore();

        // 6b. Luminous 3-hop emerald 3D filaments: hub → live → source
        const hop1Draw = reduced ? 1 : easeOutCubic(clamp((elapsedSec - 0.12) / 0.72, 0, 1));
        const hop2Draw = reduced ? 1 : easeOutCubic(clamp((elapsedSec - 0.92) / 0.72, 0, 1));

        const drawEmeraldFilament = (a: P3, b: P3, progress: number) => {
          if (progress <= 0.01) return;
          ctx.save();
          ctx.lineCap = "round";
          // Wide soft under-glow
          traceGeodesic(a, b, progress);
          ctx.strokeStyle = "rgba(16, 185, 129, 0.24)";
          ctx.lineWidth = 8.5;
          ctx.stroke();
          // Mid glow
          traceGeodesic(a, b, progress);
          ctx.strokeStyle = "rgba(52, 211, 153, 0.45)";
          ctx.lineWidth = 3.4;
          ctx.stroke();
          // Bright crisp emerald-mint core
          traceGeodesic(a, b, progress);
          ctx.strokeStyle = "rgba(167, 243, 208, 0.95)";
          ctx.lineWidth = 1.65;
          ctx.stroke();
          ctx.restore();
        };

        // Faint persistent base track so the 3-hop geometry stays legible even at cycle start
        ctx.save();
        traceGeodesic(hub3, live3, 1);
        ctx.strokeStyle = "rgba(16, 185, 129, 0.16)";
        ctx.lineWidth = 1.25;
        ctx.stroke();
        traceGeodesic(live3, source3, 1);
        ctx.strokeStyle = "rgba(16, 185, 129, 0.16)";
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.restore();

        drawEmeraldFilament(hub3, live3, hop1Draw);
        drawEmeraldFilament(live3, source3, hop2Draw);

        // 6c. Animated comet beads gliding node → node along the 3D geodesics
        const drawComet = (a: P3, b: P3, uHead: number) => {
          if (uHead <= 0 || uHead >= 1) return;
          const tailSteps = 12;
          const tailLen = 0.22;
          ctx.save();
          ctx.globalCompositeOperation = "lighter";
          for (let s = 1; s <= tailSteps; s += 1) {
            const frac = s / tailSteps;
            const u0 = Math.max(0, uHead - tailLen * frac);
            const u1 = Math.max(0, uHead - tailLen * ((s - 1) / tailSteps));
            const [x0, y0] = toPx(sampleStoryCurve(a, b, u0, curveSphereWeight));
            const [x1, y1] = toPx(sampleStoryCurve(a, b, u1, curveSphereWeight));
            ctx.strokeStyle = `rgba(110, 231, 183, ${((1 - frac) * 0.85).toFixed(3)})`;
            ctx.lineWidth = 3.4 * (1 - frac * 0.65);
            ctx.lineCap = "round";
            ctx.beginPath();
            ctx.moveTo(x0, y0);
            ctx.lineTo(x1, y1);
            ctx.stroke();
          }
          const [cxHead, cyHead] = toPx(sampleStoryCurve(a, b, uHead, curveSphereWeight));
          ctx.drawImage(emeraldGlow, cxHead - 18, cyHead - 18, 36, 36);
          ctx.fillStyle = "#ecfdf5";
          ctx.beginPath();
          ctx.arc(cxHead, cyHead, 3.1, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        };

        if (!reduced) {
          // Initial arrival comets
          if (elapsedSec >= 0.12 && elapsedSec <= 0.92) {
            drawComet(hub3, live3, ease((elapsedSec - 0.12) / 0.8));
          }
          if (elapsedSec >= 0.92 && elapsedSec <= 1.72) {
            drawComet(live3, source3, ease((elapsedSec - 0.92) / 0.8));
          }
          // Subsequent rhythmic recall pulse along the full 2-hop emerald path
          if (elapsedSec >= 2.2) {
            const pulseT = ((elapsedSec - 2.2) % 2.1) / 2.1;
            if (pulseT < 0.5) {
              drawComet(hub3, live3, ease(pulseT * 2));
            } else {
              drawComet(live3, source3, ease((pulseT - 0.5) * 2));
            }
          }
        }

        // 6d. Expanding emerald 3D arrival ripples on active nodes
        const drawArrivalRipple = (center3: P3, triggerTime: number, loopPeriod?: number) => {
          if (reduced) {
            drawTangentRing(center3, 0.16, "rgba(52, 211, 153, 0.36)", 1.1);
            return;
          }
          const emit = (age: number, duration: number) => {
            if (age < 0 || age > duration) return;
            const p = age / duration;
            const rad = 0.07 + easeOutCubic(p) * 0.27;
            const alpha = (1 - p) ** 1.45 * 0.82;
            drawTangentRing(center3, rad, `rgba(52, 211, 153, ${alpha.toFixed(3)})`, 1.5);
          };
          emit(elapsedSec - triggerTime, 1.35);
          if (loopPeriod && elapsedSec > triggerTime + 1.1) {
            emit((elapsedSec - triggerTime) % loopPeriod, 1.55);
          }
        };

        drawArrivalRipple(hub3, 0.02, 2.5);
        drawArrivalRipple(live3, 0.84, 2.3);
        drawArrivalRipple(source3, 1.64, 2.6);

        // 6e. Superseded warm-amber dotted 3D halo & glowing core
        drawTangentRing(
          sup3,
          0.145,
          `rgba(227, 161, 95, ${(0.84 * supFade).toFixed(3)})`,
          1.45,
          [2.8, 4.2],
          reduced ? 0 : clock * 0.45,
        );
        drawTangentRing(
          sup3,
          0.22,
          `rgba(227, 161, 95, ${(0.28 * supFade).toFixed(3)})`,
          1,
          [2, 5.5],
          reduced ? 0 : -clock * 0.25,
        );

        const drawStoryNode = (
          p3: P3,
          px: number,
          py: number,
          baseRadius: number,
          kind: "hub" | "live" | "source" | "superseded",
        ) => {
          const persp = CAM_Z / Math.max(1.8, CAM_Z - p3[2]);
          const pulse = reduced ? 1 : 1 + Math.sin(clock * 2.4 + (kind === "live" ? 1.2 : 0)) * 0.06;
          const coreR = clamp(baseRadius * (0.84 + 0.16 * persp) * pulse, 5.4, 8.2);
          const haloSize = coreR * (kind === "live" ? 7.6 : 6.4);

          ctx.save();
          ctx.globalCompositeOperation = "lighter";
          ctx.drawImage(
            kind === "superseded" ? amberGlow : emeraldGlow,
            px - haloSize * 0.5,
            py - haloSize * 0.5,
            haloSize,
            haloSize,
          );
          ctx.restore();

          // Outer crisp ring
          ctx.beginPath();
          ctx.arc(px, py, coreR + 2.4, 0, Math.PI * 2);
          ctx.strokeStyle =
            kind === "superseded"
              ? "rgba(227, 161, 95, 0.55)"
              : kind === "hub"
                ? "rgba(236, 235, 229, 0.42)"
                : "rgba(52, 211, 153, 0.58)";
          ctx.lineWidth = 1.2;
          ctx.stroke();

          // Prominent luminous core (5.5px–8px)
          ctx.beginPath();
          ctx.arc(px, py, coreR, 0, Math.PI * 2);
          ctx.fillStyle =
            kind === "superseded"
              ? "#e3a15f"
              : kind === "hub"
                ? "#d1fae5"
                : kind === "live"
                  ? "#34d399"
                  : "#6ee7b7";
          ctx.fill();

          // Hot center highlight
          ctx.beginPath();
          ctx.arc(px, py, coreR * 0.46, 0, Math.PI * 2);
          ctx.fillStyle = kind === "superseded" ? "#fef3c7" : "#ffffff";
          ctx.fill();
        };

        drawStoryNode(sup3, supPx, supPy, 5.8, "superseded");
        drawStoryNode(hub3, hxPx, hyPx, 6.6, "hub");
        drawStoryNode(live3, lxPx, lyPx, 7.4, "live");
        drawStoryNode(source3, sxPx, syPx, 5.9, "source");

        // 6f. Synchronize crisp unboxed 3D-projected floating labels directly (0 React re-renders)
        const syncLabel = (
          el: HTMLDivElement | null,
          px: number,
          py: number,
          placement: LabelPlacement,
          opacityVal: number,
        ) => {
          if (!el) return;
          const safeX = clamp(px, 24, width - 24);
          const safeY = clamp(py, 44, height - 20);
          el.style.transform = `translate3d(${safeX.toFixed(1)}px, ${safeY.toFixed(1)}px, 0) ${labelPlacementTransform(placement)}`;
          el.style.opacity = opacityVal.toFixed(3);
        };

        const hubOpacity = reduced ? 1 : clamp(elapsedSec / 0.32, 0.45, 1);
        const liveOpacity = reduced ? 1 : clamp((elapsedSec - 0.35) / 0.45, 0.45, 1);
        const sourceOpacity = reduced ? 1 : clamp((elapsedSec - 0.85) / 0.45, 0.42, 1);

        syncLabel(hubLabelRef.current, hxPx, hyPx, activeStory.hub.placement, hubOpacity);
        syncLabel(liveLabelRef.current, lxPx, lyPx, activeStory.live.placement, liveOpacity);
        syncLabel(sourceLabelRef.current, sxPx, syPx, activeStory.source.placement, sourceOpacity);
        syncLabel(supLabelRef.current, supPx, supPy, activeStory.superseded.placement, supFade);
      }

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
    <div ref={wrapRef} className={`relative select-none ${className}`}>
      <div className="memory-sphere-stage pointer-events-none absolute inset-0 overflow-hidden">
        <canvas ref={canvasRef} aria-hidden="true" className="block size-full" />
      </div>

      {story ? (
        <div
          key={story.id}
          aria-live="polite"
          className="hero-sphere-labels pointer-events-none absolute inset-0 z-10 overflow-visible"
        >
          <div
            ref={hubLabelRef}
            className="hero-sphere-label absolute left-0 top-0 whitespace-nowrap text-[12.5px] font-medium tracking-[-0.01em] text-[#f2f1ec] will-change-transform"
          >
            {story.hub.label}
          </div>

          <div
            ref={liveLabelRef}
            className="hero-sphere-label absolute left-0 top-0 inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium tracking-[-0.012em] text-[#ecfdf5] will-change-transform"
          >
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-[#34d399] shadow-[0_0_8px_rgba(52,211,153,0.95)]"
            />
            <span>{story.live.label}</span>
          </div>

          <div
            ref={sourceLabelRef}
            className="hero-sphere-label absolute left-0 top-0 whitespace-nowrap font-mono text-[12px] font-medium tracking-[-0.01em] text-[#ccfbe4] will-change-transform"
          >
            {story.source.label}
          </div>

          <div
            ref={supLabelRef}
            className="hero-sphere-label absolute left-0 top-0 whitespace-nowrap text-[12.5px] font-medium tracking-[-0.01em] text-[#eba966] line-through decoration-[#e3a15f]/90 will-change-transform"
          >
            {story.superseded.label}
          </div>
        </div>
      ) : null}
    </div>
  );
}
