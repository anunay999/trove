import {
  type CSSProperties,
  type PointerEvent as RPE,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/**
 * Pointer-tracking emerald edge light adapted from Bencho's EdgeLight,
 * restated in Trove's emerald signal (#10b981 / hsl(160deg 84% 39%)).
 * Disabled cleanly on coarse pointers and prefers-reduced-motion.
 */
const EMERALD_HSL = "160deg 84% 46%";
const GLOW_SPREAD = 36;

const SHADOW_LAYERS: ReadonlyArray<[number, number, number, boolean]> = [
  [0, 1, 90, true],
  [2, 0, 52, true],
  [5, 0, 40, true],
  [14, 0, 26, true],
  [26, 1, 16, true],
  [2, 0, 48, false],
  [6, 0, 34, false],
  [16, 0, 22, false],
  [32, 1, 12, false],
];

function buildShadow(k: number): string {
  return SHADOW_LAYERS.map(
    ([blur, spread, alpha, inset]) =>
      `${inset ? "inset " : ""}0 0 ${blur}px ${spread}px hsl(${EMERALD_HSL} / ${Math.min(100, alpha * k).toFixed(1)}%)`,
  ).join(", ");
}

export function EdgeGlowFrame({
  children,
  className = "",
  radius = 14,
  edge = 34,
  glow = 62,
}: {
  children: ReactNode;
  className?: string;
  radius?: number;
  edge?: number;
  glow?: number;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [enabled, setEnabled] = useState(false);
  const [active, setActive] = useState(false);
  const [near, setNear] = useState(0);
  const [angle, setAngle] = useState(45);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const coarse = window.matchMedia("(pointer: coarse)");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setEnabled(!coarse.matches && !reduced.matches);
    sync();
    coarse.addEventListener("change", sync);
    reduced.addEventListener("change", sync);
    return () => {
      coarse.removeEventListener("change", sync);
      reduced.removeEventListener("change", sync);
    };
  }, []);

  const boxShadow = useMemo(() => buildShadow(glow / 50), [glow]);

  const onPointerMove = (e: RPE<HTMLDivElement>) => {
    if (!enabled) return;
    const el = frameRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const dx = e.clientX - rect.left - cx;
    const dy = e.clientY - rect.top - cy;
    const kx = dx ? cx / Math.abs(dx) : Infinity;
    const ky = dy ? cy / Math.abs(dy) : Infinity;
    setNear(Math.min(1, Math.max(0, 1 / Math.min(kx, ky))));
    let deg = dx || dy ? Math.atan2(dy, dx) * (180 / Math.PI) + 90 : 0;
    if (deg < 0) deg += 360;
    setAngle(deg);
  };

  const ramp = (from: number) => Math.max(0, (near * 100 - from) / (100 - from));
  const glowOp = active ? ramp(edge) : 0;
  const rimOp = active ? ramp(Math.min(95, edge + 18)) : 0;
  const fade = active ? "opacity 220ms ease-out" : "opacity 650ms ease-in-out";
  const a = `${angle.toFixed(1)}deg`;
  const outerMask = `conic-gradient(from ${a} at center, #000 3%, transparent 12%, transparent 88%, #000 97%)`;
  const rimMask = `conic-gradient(from ${a} at center, #000 22%, transparent 40%, transparent 60%, #000 78%)`;

  return (
    <div
      ref={frameRef}
      className={`egl-frame ${className}`}
      style={{ ["--egl-r" as string]: `${radius}px` } as CSSProperties}
      onPointerEnter={() => enabled && setActive(true)}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setActive(false)}
    >
      {children}
      {enabled ? (
        <>
          <span
            aria-hidden
            className="egl-rim"
            style={{
              opacity: rimOp,
              transition: fade,
              WebkitMaskImage: rimMask,
              maskImage: rimMask,
              borderColor: `hsl(${EMERALD_HSL})`,
            }}
          />
          <span
            aria-hidden
            className="egl-glow"
            style={{
              inset: -GLOW_SPREAD,
              opacity: glowOp,
              transition: fade,
              WebkitMaskImage: outerMask,
              maskImage: outerMask,
            }}
          >
            <span style={{ inset: GLOW_SPREAD, boxShadow }} />
          </span>
        </>
      ) : null}
    </div>
  );
}
