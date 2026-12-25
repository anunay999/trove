import { useEffect, useRef } from "react";
import { paint } from "@/components/landing/paint";

const DURATION = 950;
const ease = (t: number) => 1 - (1 - t) ** 3;

/** The correction mark. It lands once when first seen, or follows `on` when a control drives it. */
export function Stroke({ on = true, seed, wait = 250, className = "" }: { on?: boolean; seed: number; wait?: number; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const progress = useRef(0);

  useEffect(() => {
    const canvas = ref.current!;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const target = on ? 1 : 0;
    let frame = 0;
    let timer = 0;

    function draw(value: number) {
      progress.current = value;
      // Without WebGL the canvas shows a flat green bar from the stylesheet.
      if (!paint(canvas, value, seed)) canvas.dataset.flat = value > 0.5 ? "on" : "off";
    }
    function run() {
      const from = progress.current;
      if (still || from === target) return draw(target);
      const began = performance.now();
      const length = DURATION * Math.abs(target - from);
      function step(now: number) {
        const t = Math.min(1, Math.max(0, now - began) / length);
        draw(from + (target - from) * ease(t));
        if (t < 1) frame = requestAnimationFrame(step);
      }
      frame = requestAnimationFrame(step);
    }

    const seen = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      seen.disconnect();
      timer = window.setTimeout(run, progress.current || still ? 0 : wait);
    }, { threshold: 0.3 });
    seen.observe(canvas);
    const resized = new ResizeObserver(() => { if (progress.current) draw(progress.current); });
    resized.observe(canvas);
    return () => {
      seen.disconnect();
      resized.disconnect();
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [on, seed, wait]);

  return <canvas ref={ref} aria-hidden className={`stroke ${className}`} />;
}

/** An answer that was replaced. It stays readable under the paint, as old versions do in Trove. */
export function CrossedOut({ children, on = true, seed, wait }: { children: string; on?: boolean; seed: number; wait?: number }) {
  return <s className="crossed" data-on={on || undefined}>{children}<Stroke on={on} seed={seed} wait={wait} /></s>;
}
