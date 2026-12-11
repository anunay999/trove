import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import "./memory-pool.css";

/**
 * The hero: what your agents know, written on dark water.
 *
 * Three beats, each with a visible cause, and the water only moves when
 * something happens:
 *   1. Remember: a drop of light falls, and a new fact surfaces out of its ripple.
 *   2. Update: a correction lands on an old fact. The ripple pushes the old one
 *      under, amber and struck through but still there, and the new one rises.
 *   3. Recall: an agent types a question. One ring travels out from it; each
 *      fact it passes goes quiet, except the answer, which lights up with its source.
 *
 * Rendering: facts are drawn to a 2D canvas, a small height-field simulation
 * makes the ripples, and a WebGL pass refracts the text through the water and
 * adds a specular glint. Without WebGL the text is drawn flat.
 */

type RGB = [number, number, number];
const INK: RGB = [236, 235, 229];
const AMBER: RGB = [227, 161, 95];
const EMERALD: RGB = [16, 185, 129];
const MUTED: RGB = [142, 147, 155];

type Line = {
  id: string;
  title: string;
  sub: string;
  x: number;
  y: number;
  a: number; ta: number;
  dy: number; tdy: number;
  s: number; ts: number;
  col: RGB; tcol: RGB;
  strike: number; tstrike: number;
};

type Note = { text: string; lineId: string; born: number; life: number };
type Fall = { x: number; y: number; start: number; dur: number };

const STEPS = [
  { label: "Remember", line: "Your agent learns something. Trove keeps it, with where it came from." },
  { label: "Update", line: "When a fact changes, the new one takes over. The old one is kept underneath." },
  { label: "Recall", line: "Any agent can ask later. It gets today's answer, and the receipt." },
];
const STEP_AT = [0, 4300, 8300];
const LOOP_MS = 15200;
const QUESTION = "What's our refund window?";
const REPLACED = "Replaced Dec 10, kept in history";
const ANSWERED = "From the pricing call, Dec 10 · today's answer";

function makeLines(): Line[] {
  const L = (id: string, title: string, sub: string, y: number, visible: boolean): Line => ({
    id, title, sub, x: 0.1, y,
    a: visible ? 1 : 0, ta: visible ? 1 : 0,
    dy: visible ? 0 : 0.02, tdy: visible ? 0 : 0.02,
    s: 1, ts: 1,
    col: [...INK] as RGB, tcol: [...INK] as RGB,
    strike: 0, tstrike: 0,
  });
  return [
    L("billing", "We bill monthly, not yearly", "From the billing doc", 0.15, true),
    L("inbox", "Support owns the help inbox", "From the ops sync", 0.3, true),
    L("old", "Refunds within 30 days", "From the FAQ, Oct 2", 0.45, true),
    L("new", "Refunds within 14 days", "From the pricing call, Dec 10", 0.45, false),
    L("launch", "Launch moved to March", "From Tuesday's standup", 0.7, false),
  ];
}

/* ── WebGL refraction ─────────────────────────────────────────────────── */

const VERT = `attribute vec2 p; varying vec2 uv; void main(){ uv = vec2(p.x*0.5+0.5, 0.5-p.y*0.5); gl_Position = vec4(p,0.,1.); }`;
const FRAG = `precision highp float;
varying vec2 uv;
uniform sampler2D uText; uniform sampler2D uH; uniform vec2 uTx; uniform float uT; uniform vec2 uAspect;
float h(vec2 q){ return texture2D(uH, q).r - 0.5; }
void main(){
  vec2 g = vec2(h(uv+vec2(uTx.x,0.))-h(uv-vec2(uTx.x,0.)), h(uv+vec2(0.,uTx.y))-h(uv-vec2(0.,uTx.y)));
  g += 0.0035*vec2(sin(uv.y*9.0+uT*0.55)+0.6*sin(uv.x*13.0-uT*0.4), cos(uv.x*7.0+uT*0.45)+0.5*cos(uv.y*11.0+uT*0.3));
  vec2 r = uv + g*0.09;
  vec4 t = texture2D(uText, r);
  vec3 deep = mix(vec3(0.036,0.05,0.056), vec3(0.016,0.02,0.024), uv.y);
  float v = smoothstep(1.25, 0.2, length((uv-0.5)*uAspect));
  vec3 col = deep*mix(0.55,1.0,v);
  vec3 n = normalize(vec3(-g*26.0, 1.0));
  vec3 L = normalize(vec3(-0.35,-0.75,0.9));
  float spec = pow(max(dot(reflect(-L,n), vec3(0.,0.,1.)),0.), 34.0);
  float rim = clamp(length(g)*6.0, 0.0, 1.0);
  col += vec3(0.06,0.42,0.3)*rim*0.3;
  col = col*(1.0-t.a) + t.rgb;
  col += vec3(0.75,1.0,0.9)*spec*0.6;
  gl_FragColor = vec4(col,1.0);
}`;

function setupGL(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl", { antialias: false, premultipliedAlpha: false });
  if (!gl) return null;
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
  };
  const vs = sh(gl.VERTEX_SHADER, VERT);
  const fs = sh(gl.FRAGMENT_SHADER, FRAG);
  if (!vs || !fs) return null;
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, "p");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const tex = (unit: number) => {
    const t = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const textTex = tex(0);
  const hTex = tex(1);
  // Float heights keep the highlights smooth; bytes are the fallback.
  const float = !!gl.getExtension("OES_texture_float") && !!gl.getExtension("OES_texture_float_linear");
  gl.uniform1i(gl.getUniformLocation(prog, "uText"), 0);
  gl.uniform1i(gl.getUniformLocation(prog, "uH"), 1);
  return {
    gl,
    float,
    textTex,
    hTex,
    uTx: gl.getUniformLocation(prog, "uTx"),
    uT: gl.getUniformLocation(prog, "uT"),
    uAspect: gl.getUniformLocation(prog, "uAspect"),
  };
}

/* ── Component ────────────────────────────────────────────────────────── */

export function MemoryPool() {
  const reduced = useReducedMotion() ?? false;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [step, setStep] = useState(reduced ? 2 : 0);
  const jump = useRef<(at: number) => void>(() => {});

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const glx = setupGL(el);
    const text = document.createElement("canvas");
    const tctx = text.getContext("2d")!;
    const flat = glx ? null : el.getContext("2d");

    let W = 0, H = 0, dpr = 1, sw = 0, sh = 0;
    let cur = new Float32Array(0), prev = new Float32Array(0), bytes = new Uint8Array(0), floats = new Float32Array(0);
    const CELL = 3;
    const resize = () => {
      const r = el.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = Math.max(1, Math.round(r.width * dpr));
      H = Math.max(1, Math.round(r.height * dpr));
      el.width = text.width = W;
      el.height = text.height = H;
      sw = Math.max(32, Math.round(r.width / CELL));
      sh = Math.max(32, Math.round(r.height / CELL));
      cur = new Float32Array(sw * sh);
      prev = new Float32Array(sw * sh);
      bytes = new Uint8Array(sw * sh);
      floats = new Float32Array(sw * sh);
      glx?.gl.viewport(0, 0, W, H);
    };

    /* water */
    const drop = (fx: number, fy: number, strength: number, radius: number) => {
      const cx = fx * sw, cy = fy * sh;
      const R = Math.ceil(radius);
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const d = Math.hypot(dx, dy);
        if (d > radius) continue;
        const x = Math.round(cx + dx), y = Math.round(cy + dy);
        if (x < 1 || y < 1 || x >= sw - 1 || y >= sh - 1) continue;
        cur[y * sw + x] -= strength * Math.cos((d / radius) * (Math.PI / 2));
      }
    };
    const simStep = () => {
      for (let y = 1; y < sh - 1; y++) {
        const row = y * sw;
        for (let x = 1; x < sw - 1; x++) {
          const i = row + x;
          prev[i] = ((cur[i - 1] + cur[i + 1] + cur[i - sw] + cur[i + sw]) / 2 - prev[i]) * 0.976;
        }
      }
      // A soft sponge at the edges, so waves leave instead of piling up into noise.
      const B = 7;
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        const e = Math.min(x, y, sw - 1 - x, sh - 1 - y);
        if (e < B) prev[y * sw + x] *= 0.82 + (0.18 * e) / B;
      }
      const t = cur; cur = prev; prev = t;
    };

    /* scene */
    let lines = makeLines();
    let notes: Note[] = [];
    let falls: Fall[] = [];
    let q = { a: 0, ta: 0, start: 0 };
    const line = (id: string) => lines.find((l) => l.id === id)!;
    const DISPLAY = '"Geologica Variable", "Geist Variable", system-ui, sans-serif';
    const UI = '"Geist Variable", system-ui, sans-serif';
    const font = (px: number, weight = 500, family = DISPLAY) => `${weight} ${px}px ${family}`;
    const titlePx = () => Math.max(15, Math.min(30, (W / dpr) * 0.046)) * dpr;
    const smallPx = () => Math.max(11, Math.min(13.5, (W / dpr) * 0.022)) * dpr;
    const textEnd = (l: Line) => {
      tctx.font = font(titlePx());
      return l.x + tctx.measureText(l.title).width / W;
    };
    const rgb = (c: RGB) => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;

    const draw = (now: number) => {
      tctx.clearRect(0, 0, W, H);
      const tp = titlePx();
      const sp = smallPx();
      tctx.textBaseline = "alphabetic";
      for (const l of lines) {
        if (l.a < 0.01) continue;
        tctx.save();
        tctx.translate(l.x * W, (l.y + l.dy) * H);
        tctx.scale(l.s, l.s);
        tctx.globalAlpha = l.a;
        tctx.fillStyle = rgb(l.col);
        tctx.font = font(tp);
        tctx.fillText(l.title, 0, 0);
        if (l.strike > 0.01) {
          tctx.fillRect(0, -tp * 0.3, tctx.measureText(l.title).width * l.strike, Math.max(1, dpr * 1.4));
        }
        tctx.font = font(sp, 400, UI);
        tctx.fillStyle = l.sub === ANSWERED ? rgb(EMERALD) : l.sub === REPLACED ? rgb(AMBER) : rgb(MUTED);
        tctx.fillText(l.sub, 0, tp * 0.95);
        tctx.restore();
      }
      // a falling drop of light: a short streak, brightest at its head
      for (const f of falls) {
        const k = Math.min(1, (now - f.start) / f.dur);
        if (k >= 1) continue;
        const e = k * k;
        const hy = f.y * H * e;
        const len = 80 * dpr * (0.35 + e);
        const g = tctx.createLinearGradient(0, hy - len, 0, hy);
        g.addColorStop(0, "rgba(167,243,208,0)");
        g.addColorStop(1, "rgba(230,255,244,0.95)");
        tctx.fillStyle = g;
        tctx.fillRect(f.x * W - dpr, hy - len, 2 * dpr, len);
      }
      // who wrote it
      for (const n of notes) {
        const age = (now - n.born) / n.life;
        if (age >= 1 || age < 0) continue;
        tctx.globalAlpha = age < 0.12 ? age / 0.12 : age > 0.7 ? (1 - age) / 0.3 : 1;
        tctx.fillStyle = rgb(EMERALD);
        const l = line(n.lineId);
        tctx.font = font(tp);
        const end = l.x * W + tctx.measureText(l.title).width;
        tctx.font = font(sp, 500, UI);
        const w = tctx.measureText(n.text).width;
        // beside the fact when there is room, otherwise just above it
        if (end + 16 * dpr + w < W - 20 * dpr) tctx.fillText(n.text, end + 16 * dpr, l.y * H - tp * 0.08);
        else tctx.fillText(n.text, l.x * W, l.y * H - tp * 1.05);
        tctx.globalAlpha = 1;
      }
      // the question, typed
      if (q.a > 0.01) {
        const shown = QUESTION.slice(0, Math.max(0, Math.floor((now - q.start) / 42)));
        const x = 0.1 * W, y = 0.89 * H;
        tctx.globalAlpha = q.a;
        tctx.font = font(sp, 500, UI);
        tctx.fillStyle = rgb(MUTED);
        tctx.fillText("Codex asks", x, y - tp * 1.05);
        tctx.font = font(tp * 0.8, 400, UI);
        tctx.fillStyle = rgb(INK);
        tctx.fillText(shown, x, y);
        if (shown.length < QUESTION.length || Math.floor(now / 520) % 2 === 0) {
          tctx.fillStyle = rgb(EMERALD);
          tctx.fillRect(x + tctx.measureText(shown).width + 3 * dpr, y - tp * 0.66, 2 * dpr, tp * 0.82);
        }
        tctx.globalAlpha = 1;
      }
    };

    const render = (now: number) => {
      draw(now);
      if (glx) {
        const { gl } = glx;
        if (glx.float) for (let i = 0; i < cur.length; i++) floats[i] = 0.5 + cur[i] * 0.043;
        else for (let i = 0; i < cur.length; i++) bytes[i] = Math.max(0, Math.min(255, 128 + cur[i] * 11));
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glx.textTex);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, text);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, glx.hTex);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        if (glx.float) gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, sw, sh, 0, gl.LUMINANCE, gl.FLOAT, floats);
        else gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, sw, sh, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, bytes);
        gl.uniform2f(glx.uTx, 2.0 / sw, 2.0 / sh);
        gl.uniform1f(glx.uT, now / 1000);
        gl.uniform2f(glx.uAspect, W / Math.max(W, H), H / Math.max(W, H));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (flat) {
        flat.fillStyle = "#07090b";
        flat.fillRect(0, 0, W, H);
        flat.drawImage(text, 0, 0);
      }
    };

    /* timeline */
    const timers: number[] = [];
    const later = (ms: number, fn: () => void) => { timers.push(window.setTimeout(fn, Math.max(0, ms))); };
    const clearTimers = () => { timers.forEach((t) => window.clearTimeout(t)); timers.length = 0; };
    const fallTo = (fx: number, fy: number, ms: number, then: () => void) => {
      falls.push({ x: fx, y: fy, start: performance.now(), dur: ms });
      later(ms, then);
    };

    const beatRemember = () => {
      setStep(0);
      const l = line("launch");
      const fx = l.x + 0.14;
      fallTo(fx, l.y - 0.015, 560, () => {
        drop(fx, l.y - 0.012, 1.7, 5);
        l.ta = 1; l.tdy = 0;
        notes.push({ text: "Claude Code just learned this", lineId: "launch", born: performance.now() + 150, life: 3200 });
      });
    };
    const beatUpdate = () => {
      setStep(1);
      const o = line("old"), n = line("new");
      const mid = (o.x + textEnd(o)) / 2;
      fallTo(mid, o.y - 0.015, 560, () => {
        drop(mid, o.y - 0.012, 2.1, 6);
        Object.assign(o, { tcol: [...AMBER], tstrike: 1, tdy: 0.115, ts: 0.74, ta: 0.7, sub: REPLACED });
        later(240, () => { n.ta = 1; n.tdy = 0; });
        notes.push({ text: "Cursor corrected this", lineId: "new", born: performance.now() + 150, life: 3200 });
      });
    };
    const beatRecall = () => {
      setStep(2);
      q.ta = 1;
      q.start = performance.now() + 300;
      later(300 + QUESTION.length * 42 + 300, () => {
        const ox = 0.3, oy = 0.86;
        drop(ox, oy, 2.4, 6);
        const aspect = W / Math.max(1, H);
        for (const l of lines) {
          if (l.ta < 0.05) continue;
          const d = Math.hypot((l.x + 0.15 - ox) * aspect, l.y + l.tdy - oy);
          later(d * 1400, () => {
            if (l.id === "new") {
              l.tcol = [...EMERALD] as RGB;
              l.sub = ANSWERED;
              drop(l.x + 0.15, l.y - 0.012, 1.0, 4);
            } else {
              l.ta = l.id === "old" ? 0.32 : 0.2;
            }
          });
        }
      });
    };
    const settleBack = () => {
      const fresh = makeLines();
      for (const l of lines) {
        const f = fresh.find((x) => x.id === l.id)!;
        Object.assign(l, { ta: f.ta, tdy: f.tdy, ts: f.ts, tcol: f.tcol, tstrike: f.tstrike, sub: f.sub });
      }
      q.ta = 0;
      notes = [];
    };
    const runFrom = (at: number) => {
      clearTimers();
      lines = makeLines();
      notes = [];
      falls = [];
      q = { a: 0, ta: 0, start: 0 };
      // a jump lands where the earlier beats would have left things
      if (at >= STEP_AT[1]) Object.assign(line("launch"), { a: 1, ta: 1, dy: 0, tdy: 0 });
      if (at >= STEP_AT[2]) {
        Object.assign(line("old"), { col: [...AMBER], tcol: [...AMBER], strike: 1, tstrike: 1, dy: 0.115, tdy: 0.115, s: 0.74, ts: 0.74, a: 0.7, ta: 0.7, sub: REPLACED });
        Object.assign(line("new"), { a: 1, ta: 1, dy: 0, tdy: 0 });
      }
      const beats = [beatRemember, beatUpdate, beatRecall];
      STEP_AT.forEach((t, i) => { if (t >= at) later(t - at + 450, beats[i]); });
      later(LOOP_MS - 1500 - at, settleBack);
      later(LOOP_MS - at, () => runFrom(0));
    };
    jump.current = (at: number) => runFrom(at);

    /* frame loop */
    let raf = 0, last = performance.now(), visible = true, started = false;
    const ease = (c: number, t: number, dt: number, tau: number) => c + (t - c) * (1 - Math.exp(-dt / tau));
    const tick = (now: number) => {
      raf = 0;
      if (!visible || document.hidden) return;
      const dt = Math.min(50, now - last);
      last = now;
      for (const l of lines) {
        l.a = ease(l.a, l.ta, dt, 320);
        l.dy = ease(l.dy, l.tdy, dt, 420);
        l.s = ease(l.s, l.ts, dt, 420);
        l.strike = ease(l.strike, l.tstrike, dt, 260);
        for (let i = 0; i < 3; i++) l.col[i] = ease(l.col[i], l.tcol[i], dt, 360);
      }
      q.a = ease(q.a, q.ta, dt, 260);
      simStep();
      render(now);
      raf = requestAnimationFrame(tick);
    };
    const resume = () => {
      if (started && !reduced && visible && !document.hidden && !raf) {
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };

    /* input */
    let lastMove = 0;
    const onMove = (e: PointerEvent) => {
      const now = performance.now();
      if (reduced || now - lastMove < 30) return;
      lastMove = now;
      const r = el.getBoundingClientRect();
      drop((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, 0.22, 2.5);
    };
    // Typing in the early-access form stirs the water where questions are asked.
    const onRipple = (event: Event) => {
      const s = (event as CustomEvent<{ strength?: number }>).detail?.strength ?? 0.5;
      drop(0.15 + Math.random() * 0.3, 0.9, s * 1.3, s > 0.8 ? 5 : 3);
    };

    const start = () => {
      if (started) return;
      started = true;
      if (reduced) {
        // One still frame: the answer found, the history underneath.
        runFrom(STEP_AT[2]);
        clearTimers();
        Object.assign(line("new"), { col: [...EMERALD], tcol: [...EMERALD], sub: ANSWERED });
        for (const l of lines) if (l.id !== "new" && l.ta > 0) l.a = l.ta = l.id === "old" ? 0.45 : 0.5;
        q = { a: 1, ta: 1, start: -1e9 };
        render(performance.now());
        return;
      }
      runFrom(0);
      resume();
    };

    const ro = new ResizeObserver(() => {
      resize();
      if (reduced && started) render(performance.now());
    });
    resize();
    ro.observe(el);
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      resume();
    });
    io.observe(el);
    document.addEventListener("visibilitychange", resume);
    el.addEventListener("pointermove", onMove);
    window.addEventListener("trove:ripple", onRipple);
    // Canvas text needs the faces loaded before the first draw.
    Promise.all([document.fonts.load(font(24)), document.fonts.load(`400 14px ${UI}`)]).finally(start);

    return () => {
      cancelAnimationFrame(raf);
      clearTimers();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener("visibilitychange", resume);
      el.removeEventListener("pointermove", onMove);
      window.removeEventListener("trove:ripple", onRipple);
    };
  }, [reduced]);

  return (
    <figure className="pool-wrap" aria-label="How Trove works, shown as a short animation">
      <figcaption className="pool-head">
        <span>How it works</span>
        <span className="pool-sample">Sample memories</span>
      </figcaption>

      <div className="pool">
        <canvas ref={canvas} className="pool-water" aria-hidden />
        <ul className="sr-only">
          <li>We bill monthly, not yearly. From the billing doc.</li>
          <li>Support owns the help inbox. From the ops sync.</li>
          <li>Launch moved to March. From Tuesday's standup.</li>
          <li>Refunds within 14 days. From the pricing call, Dec 10. It replaced "refunds within 30 days", which is kept in history.</li>
        </ul>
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
              setStep(i);
              if (!reduced) jump.current(STEP_AT[i]);
            }}
          >
            <span className="pool-step-bar">
              <span
                key={step}
                className="pool-step-fill"
                style={{ animationDuration: `${(i < 2 ? STEP_AT[i + 1] : LOOP_MS) - STEP_AT[i]}ms` }}
              />
            </span>
            <span className="pool-step-label">{s.label}</span>
          </button>
        ))}
      </div>
      <p className="pool-line" aria-live="polite">
        {STEPS[step].line}
      </p>
    </figure>
  );
}
