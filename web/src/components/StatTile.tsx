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
      <p className="mt-1.5 font-display text-[28px] font-medium leading-none tracking-[-0.03em] text-foreground tabular-nums">{value.toLocaleString()}</p>
      {meta ? <p className="mt-2 text-xs text-muted-foreground">{meta}</p> : null}
    </div>
  );
}
