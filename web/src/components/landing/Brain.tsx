import { useEffect, useRef, useState } from "react";
import { MOMENTS } from "@/content/useCases";
import { brainPoints, STRIDE } from "./brainShape";

const INKS = ["#003826", "#00694a", "#00a870", "#00f5a0", "#6affc8", "#d9fff0"];
const FLIGHT = 1050;
const ease = (t: number) => 1 - (1 - t) ** 4;

/** One set of dots. It rests as a brain and flies apart to spell an answer. */
function start(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d")!;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const count = innerWidth < 640 ? 8000 : 20000;
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const brain = brainPoints(count, random);
  const now = { x: new Float32Array(count), y: new Float32Array(count) };
  const from = { x: new Float32Array(count), y: new Float32Array(count) };
  const word = { x: new Float32Array(count), y: new Float32Array(count) };
  const chance = Float32Array.from({ length: count }, random);
  const ink = new Uint8Array(count);
  const size = new Float32Array(count);
  let width = 0, height = 0, scale = 1, frame = 0, began = 0, visible = true;
  let text: string | null = null;
  let yaw = -0.5, pitch = 0.1, aimYaw = -0.5, aimPitch = 0.1;
  const pointer = { x: -1e4, y: -1e4 };

  function measure() {
    scale = Math.min(devicePixelRatio || 1, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = width * scale;
    canvas.height = height * scale;
  }

  function spell(value: string) {
    const page = document.createElement("canvas");
    page.width = width;
    page.height = height;
    const pen = page.getContext("2d", { willReadFrequently: true })!;
    const font = (px: number) => `800 ${px}px "Geologica Variable", sans-serif`;
    pen.font = font(100);
    const fit = Math.min((width * 0.84) / pen.measureText(value).width, (height * 0.56) / 74) * 100;
    pen.font = font(fit);
    pen.textAlign = "center";
    pen.fillText(value, width / 2, height * 0.45 + fit * 0.36);
    const pixels = pen.getImageData(0, 0, width, height).data;
    const inside: number[] = [];
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]! > 120) inside.push((i - 3) / 4);
    for (let i = 0; i < count; i++) {
      // Even steps through the letter, so no patch is left thin.
      const at = inside[Math.floor(((i + chance[i]!) / count) * inside.length)] ?? 0;
      const swap = (i * 7919) % count;
      word.x[swap] = (at % width) + random();
      word.y[swap] = Math.floor(at / width) + random();
    }
  }

  function draw(time: number) {
    frame = 0;
    yaw += (aimYaw - yaw) * 0.06;
    pitch += (aimPitch - pitch) * 0.06;
    const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
    const zoom = Math.min(width * 0.43, height * 0.5);
    const age = still ? 1e6 : time - began;
    for (let i = 0; i < count; i++) {
      const p = i * STRIDE;
      let x: number, y: number, level: number, dot: number;
      if (text) {
        x = word.x[i]!;
        y = word.y[i]!;
        level = chance[i]! > 0.8 ? 4 : 3;
        dot = 1.5 + chance[i]! * 1.1;
      } else {
        const [bx, by, bz] = [brain[p]!, brain[p + 1]!, brain[p + 2]!];
        const [nx, ny, nz] = [brain[p + 3]!, brain[p + 4]!, brain[p + 5]!];
        const depth = bz * cy - bx * sy;
        const facing = (nz * cy - nx * sy) * cp + ny * sp;
        const side = nx * cy + nz * sy;
        const rise = ny * cp - (nz * cy - nx * sy) * sp;
        x = width / 2 + (bx * cy + bz * sy) * zoom;
        y = height * 0.45 - (by * cp - depth * sp) * zoom;
        const light = Math.max(0, side * -0.42 + rise * 0.62 + facing * 0.62) * brain[p + 6]!;
        level = facing < 0 ? -1 : Math.min(5, Math.floor(light * 6 + chance[i]! * 0.6));
        dot = 1.4 + Math.max(0, facing) * 1.1;
      }
      const t = Math.min(1, Math.max(0, (age - chance[i]! * 420) / FLIGHT));
      if (t < 1) {
        const e = ease(t);
        const arc = Math.sin(t * Math.PI) * (chance[(i * 31) % count]! - 0.5) * zoom * 0.55;
        x = from.x[i]! + (x - from.x[i]!) * e + arc;
        y = from.y[i]! + (y - from.y[i]!) * e - arc * 0.6;
        level = Math.max(1, level);
      }
      // Dots make way for the pointer.
      const [dx, dy] = [x - pointer.x, y - pointer.y];
      const near = dx * dx + dy * dy;
      if (near < 4900) {
        const push = (1 - Math.sqrt(near) / 70) ** 2 * 26;
        const away = Math.sqrt(near) || 1;
        x += (dx / away) * push;
        y += (dy / away) * push;
      }
      now.x[i] = x;
      now.y[i] = y;
      size[i] = dot;
      ink[i] = level < 0 ? 9 : level;
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    INKS.forEach((color, level) => {
      context.fillStyle = color;
      for (let i = 0; i < count; i++) if (ink[i] === level) context.fillRect(now.x[i]!, now.y[i]!, size[i]!, size[i]!);
    });
    const settling = Math.abs(aimYaw - yaw) + Math.abs(aimPitch - pitch) > 0.002;
    if (visible && !still && (age < FLIGHT + 440 || (settling && !text))) wake();
  }
  function wake() { if (!frame) frame = requestAnimationFrame(draw); }

  function show(value: string | null) {
    from.x.set(now.x);
    from.y.set(now.y);
    text = value;
    if (value) spell(value);
    began = performance.now();
    wake();
  }
  function move(event: PointerEvent) {
    if (still || event.pointerType === "touch") return;
    const box = canvas.getBoundingClientRect();
    pointer.x = event.clientX - box.left;
    pointer.y = event.clientY - box.top;
    aimYaw = -0.5 + (pointer.x / box.width - 0.5) * 0.9;
    aimPitch = 0.1 + (pointer.y / box.height - 0.5) * 0.35;
    wake();
  }

  measure();
  for (let i = 0; i < count; i++) {
    // A soft cloud, thinner toward the edge.
    const [turn, reach] = [random() * Math.PI * 2, (random() + random()) * 0.25];
    now.x[i] = width * (0.5 + Math.cos(turn) * reach);
    now.y[i] = height * (0.45 + Math.sin(turn) * reach * 0.88);
  }
  // Turns a little as it assembles.
  yaw = -1.1;
  show(null);
  const resized = new ResizeObserver(() => {
    if (canvas.clientWidth === width && canvas.clientHeight === height) return;
    measure();
    if (text) spell(text);
    began = -1e6;
    wake();
  });
  resized.observe(canvas);
  const seen = new IntersectionObserver(([entry]) => { visible = entry!.isIntersecting; if (visible) wake(); });
  seen.observe(canvas);
  addEventListener("pointermove", move, { passive: true });
  return {
    show, still,
    stop() {
      cancelAnimationFrame(frame);
      resized.disconnect();
      seen.disconnect();
      removeEventListener("pointermove", move);
    },
  };
}

export function Brain() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const dots = useRef<ReturnType<typeof start>>(null);
  const timer = useRef(0);
  const [at, setAt] = useState<number | null>(null);

  function ask(next: number | null) {
    window.clearTimeout(timer.current);
    setAt(next);
    dots.current?.show(next === null ? null : MOMENTS[next]!.word);
  }

  useEffect(() => {
    const engine = dots.current = start(canvas.current!);
    // Ask the first question once, so nobody has to click to get the idea.
    void document.fonts.load('800 100px "Geologica Variable"').then(() => {
      if (!engine.still && dots.current === engine) timer.current = window.setTimeout(() => ask(0), 2300);
    });
    return () => {
      window.clearTimeout(timer.current);
      engine.stop();
      dots.current = null;
    };
  }, []);

  const moment = at === null ? null : MOMENTS[at]!;
  return (
    <>
      <figure className="brain" aria-label="Sample: agents asking the company brain">
        <canvas ref={canvas} aria-hidden />
        <figcaption aria-live="polite">
          {moment && <><strong className="sr-only">{moment.word}. </strong><span key={at}>{moment.from}</span> <small>Sample</small></>}
        </figcaption>
      </figure>
      <nav className="asks" aria-label="Ask the company brain">
        {MOMENTS.map(({ who, ask: question }, i) => (
          <button type="button" key={who} aria-pressed={i === at} onClick={() => ask(i === at ? null : i)}>
            <small>{who} asks</small>
            {question}
          </button>
        ))}
      </nav>
    </>
  );
}
