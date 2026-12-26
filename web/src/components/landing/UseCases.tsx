import { USE_CASES, USE_CASES_HEADING } from "@/content/useCases";
import { Halftone, type Drawing } from "./Halftone";

const gray = (light: number) => `rgb(${light * 255} ${light * 255} ${light * 255})`;

/** A left-to-right or top-to-bottom fade, so flat shapes print with depth. */
function fade(pen: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, a: number, b: number) {
  const ink = pen.createLinearGradient(x0, y0, x1, y1);
  ink.addColorStop(0, gray(a));
  ink.addColorStop(1, gray(b));
  return ink;
}

const moon: Drawing = (pen, w, h) => {
  const r = Math.min(w * 0.4, h * 0.4);
  const [x, y] = [w * 0.55, h * 0.45];
  const page = pen.createImageData(w, h);
  const craters = [[-0.3, -0.42, 0.2], [0.2, -0.12, 0.13], [-0.42, 0.18, 0.15], [0.02, 0.46, 0.22], [-0.62, -0.14, 0.09], [0.32, 0.3, 0.09], [-0.08, -0.72, 0.09]] as const;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const [dx, dy] = [(i - x) / r, (j - y) / r];
    const d = dx * dx + dy * dy;
    if (d > 1) continue;
    const z = Math.sqrt(1 - d);
    let light = 0.075 + 0.95 * Math.max(0, dx * -0.88 + dy * -0.2 + z * 0.3);
    for (const [cx, cy, size] of craters) {
      const away = Math.hypot(dx - cx, dy - cy) / size;
      if (away < 1) light *= 0.45 + away * 0.35;
      else if (away < 1.25) light *= 1.22;
    }
    const at = (j * Math.floor(w) + i) * 4;
    page.data.fill(Math.max(20, Math.min(255, light * 255)), at, at + 3);
    page.data[at + 3] = 255;
  }
  pen.putImageData(page, 0, 0);
};

const prompt: Drawing = (pen, w, h) => {
  const s = Math.min(w, h);
  pen.lineWidth = s * 0.15;
  pen.strokeStyle = fade(pen, w / 2 - s * 0.4, 0, w / 2 + s * 0.4, 0, 0.2, 1);
  pen.beginPath();
  pen.moveTo(w / 2 - s * 0.32, h / 2 - s * 0.27);
  pen.lineTo(w / 2 - s * 0.04, h / 2);
  pen.lineTo(w / 2 - s * 0.32, h / 2 + s * 0.27);
  pen.moveTo(w / 2 + s * 0.04, h / 2 + s * 0.27);
  pen.lineTo(w / 2 + s * 0.38, h / 2 + s * 0.27);
  pen.stroke();
};

const bubble: Drawing = (pen, w, h) => {
  const s = Math.min(w, h);
  pen.fillStyle = fade(pen, 0, h / 2 - s * 0.35, 0, h / 2 + s * 0.4, 1, 0.22);
  pen.beginPath();
  pen.roundRect(w / 2 - s * 0.4, h / 2 - s * 0.35, s * 0.8, s * 0.54, s * 0.13);
  pen.moveTo(w / 2 - s * 0.22, h / 2 + s * 0.15);
  pen.lineTo(w / 2 - s * 0.22, h / 2 + s * 0.4);
  pen.lineTo(w / 2 + s * 0.06, h / 2 + s * 0.15);
  pen.fill();
  pen.globalCompositeOperation = "destination-out";
  for (const x of [-0.19, 0, 0.19]) {
    pen.beginPath();
    pen.arc(w / 2 + s * x, h / 2 - s * 0.08, s * 0.052, 0, 7);
    pen.fill();
  }
};

const quote: Drawing = (pen, w, h) => {
  const s = Math.min(w, h);
  pen.font = `800 ${s * 1.75}px "Geologica Variable", sans-serif`;
  pen.textAlign = "center";
  pen.fillStyle = fade(pen, 0, h * 0.2, 0, h * 0.85, 1, 0.25);
  pen.fillText("\u201c", w / 2, h / 2 + s * 0.98);
};

const bars: Drawing = (pen, w, h) => {
  const s = Math.min(w, h);
  [-0.38, -0.1, 0.18].forEach((x, i) => {
    pen.fillStyle = fade(pen, 0, h / 2 - s * 0.36, 0, h / 2 + s * 0.38, 1, 0.12 + i * 0.12);
    pen.fillRect(w / 2 + s * x, h / 2 - s * 0.36, s * 0.2, s * 0.74);
  });
};

const clock: Drawing = (pen, w, h) => {
  const s = Math.min(w, h);
  pen.lineWidth = s * 0.1;
  const sweep = pen.createConicGradient(-Math.PI / 2, w / 2, h / 2);
  sweep.addColorStop(0, gray(0.08));
  sweep.addColorStop(1, gray(1));
  pen.strokeStyle = sweep;
  pen.beginPath();
  pen.arc(w / 2, h / 2, s * 0.35, 0, 7);
  pen.stroke();
  pen.strokeStyle = "white";
  pen.beginPath();
  pen.moveTo(w / 2, h / 2 - s * 0.22);
  pen.lineTo(w / 2, h / 2);
  pen.lineTo(w / 2 - s * 0.15, h / 2 + s * 0.09);
  pen.stroke();
};

const tick: Drawing = (pen, w, h) => {
  const s = Math.min(w, h);
  pen.lineWidth = s * 0.17;
  pen.strokeStyle = fade(pen, w / 2 - s * 0.36, 0, w / 2 + s * 0.36, 0, 0.18, 1);
  pen.beginPath();
  pen.moveTo(w / 2 - s * 0.36, h / 2 + s * 0.02);
  pen.lineTo(w / 2 - s * 0.1, h / 2 + s * 0.27);
  pen.lineTo(w / 2 + s * 0.36, h / 2 - s * 0.27);
  pen.stroke();
};

const person: Drawing = (pen, w, h) => {
  const s = Math.min(w, h);
  const ball = (x: number, y: number, r: number) => {
    const ink = pen.createRadialGradient(x - r * 0.45, y - r * 0.5, r * 0.05, x, y, r * 1.15);
    ink.addColorStop(0, gray(1));
    ink.addColorStop(1, gray(0.1));
    pen.fillStyle = ink;
    pen.beginPath();
    pen.arc(x, y, r, 0, 7);
    pen.fill();
  };
  ball(w * 0.72, h + s * 0.12, s * 0.5);
  pen.globalCompositeOperation = "destination-out";
  pen.beginPath();
  pen.arc(w * 0.72, h * 0.4, s * 0.28, 0, 7);
  pen.fill();
  pen.globalCompositeOperation = "source-over";
  ball(w * 0.72, h * 0.4, s * 0.235);
};

const ART = { onCall: moon, coding: prompt, support: bubble, sales: quote, analytics: bars, product: person, audits: clock, fix: tick };

export function UseCases() {
  return (
    <section id="use-cases" className="uses" aria-labelledby="case-heading">
      <h2 id="case-heading" className="site-width">{USE_CASES_HEADING[0]}<br />{USE_CASES_HEADING[1]}</h2>
      <ul className="tiles">
        {Object.entries(USE_CASES).map(([key, { name, pitch }]) => (
          <li key={key} className={key}>
            <Halftone draw={ART[key as keyof typeof ART]} />
            <h3>{name}</h3>
            <p>{pitch}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
