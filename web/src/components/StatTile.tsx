import { useEffect, useRef, useState } from "react";

const easeOutCubic = (u: number) => 1 - (1 - u) ** 3;

export function RollingNumber({
  value,
  format = (n: number) => Math.round(n).toLocaleString(),
  durationMs = 280,
}: {
  value: number;
  format?: (n: number) => string;
  durationMs?: number;
}) {
  const [shown, setShown] = useState(value);
  const currentRef = useRef(value);

  useEffect(() => {
    const from = currentRef.current;
    if (from === value) return;

    const immediate =
      durationMs <= 0 ||
      (typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) ||
      (typeof document !== "undefined" && document.hidden);

    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const u = immediate ? 1 : Math.min(1, Math.max(0, (now - t0) / durationMs));
      const next = u >= 1 ? value : from + (value - from) * easeOutCubic(u);
      currentRef.current = next;
      setShown(next);
      if (u < 1 && !document.hidden) {
        raf = requestAnimationFrame(tick);
      } else if (u < 1) {
        currentRef.current = value;
        setShown(value);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, durationMs]);

  return <>{format(shown)}</>;
}

type StatTileProps = {
  label: string;
  value: number;
  meta?: string;
  className?: string;
};

export function StatTile({ label, value, meta, className }: StatTileProps) {
  return (
    <div className={className}>
      <p className="text-[13px] text-muted-foreground">{label}</p>
      <p className="mt-1.5 font-display text-[28px] font-medium leading-none tracking-[-0.03em] text-foreground tabular-nums">
        <RollingNumber value={value} />
      </p>
      {meta ? <p className="mt-2 text-xs text-muted-foreground">{meta}</p> : null}
    </div>
  );
}
