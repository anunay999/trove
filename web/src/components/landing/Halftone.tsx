import { useEffect, useRef } from "react";

export type Drawing = (pen: CanvasRenderingContext2D, width: number, height: number) => void;

/** Prints a drawing as dots. Brighter areas get bigger dots, and they swell in from one corner. */
export function Halftone({ draw }: { draw: Drawing }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const context = canvas.getContext("2d")!;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let dots: [x: number, y: number, light: number][] = [];
    let width = 0, height = 0, step = 7, frame = 0, began = -1;

    function sample() {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      if (!width || !height) return;
      const scale = Math.min(devicePixelRatio || 1, 2);
      canvas.width = width * scale;
      canvas.height = height * scale;
      context.setTransform(scale, 0, 0, scale, 0, 0);
      step = Math.max(5, Math.min(9, width / 46));
      const page = document.createElement("canvas");
      page.width = width;
      page.height = height;
      const pen = page.getContext("2d", { willReadFrequently: true })!;
      draw(pen, width, height);
      const pixels = pen.getImageData(0, 0, width, height).data;
      dots = [];
      for (let row = 0, y = step / 2; y < height; y += step * 0.87, row++) {
        for (let x = step / 2 + (row % 2) * step / 2; x < width; x += step) {
          const at = (Math.floor(y) * width + Math.floor(x)) * 4;
          const light = (pixels[at]! / 255) * (pixels[at + 3]! / 255);
          if (light > 0.06) dots.push([x, y, light]);
        }
      }
    }
    function print(time: number) {
      const age = still ? 1e6 : (time - began) / 900;
      context.clearRect(0, 0, width, height);
      context.fillStyle = getComputedStyle(canvas).color;
      context.beginPath();
      for (const [x, y, light] of dots) {
        const wait = (x / width + 1 - y / height) * 0.45;
        const t = Math.min(1, Math.max(0, (age - wait) * 1.8));
        const swell = 1 - (1 - t) ** 3 + Math.sin(t * Math.PI) * 0.28;
        const r = Math.sqrt(light) * step * 0.54 * swell;
        if (r < 0.2) continue;
        context.moveTo(x + r, y);
        context.arc(x, y, r, 0, 7);
      }
      context.fill();
      frame = !still && age < 1.6 ? requestAnimationFrame(print) : 0;
    }
    function play() {
      began = performance.now();
      if (!frame) frame = requestAnimationFrame(print);
    }

    sample();
    const seen = new IntersectionObserver(([entry]) => {
      if (!entry!.isIntersecting) return;
      seen.disconnect();
      play();
    }, { threshold: 0.25 });
    seen.observe(canvas);
    const resized = new ResizeObserver(() => {
      if (canvas.clientWidth === width && canvas.clientHeight === height) return;
      sample();
      if (began >= 0) print(began + 1e6);
    });
    resized.observe(canvas);
    const tile = canvas.parentElement!;
    const hover = (event: PointerEvent) => { if (event.pointerType === "mouse") play(); };
    tile.addEventListener("pointerenter", hover);
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      resized.disconnect();
      tile.removeEventListener("pointerenter", hover);
    };
  }, [draw]);

  return <canvas ref={ref} aria-hidden />;
}
