import { type CSSProperties, useMemo, useState } from "react";
import { playTick } from "./sounds";
import "./charts.css";

export interface CompositionItem {
  key: string;
  label: string;
  count: number;
}

export interface CompositionBarCardProps {
  title?: string;
  subtitle?: string;
  items: CompositionItem[];
  unitSingular?: string;
  unitPlural?: string;
  maxItems?: number;
}

function fmtPct(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.round((part / total) * 100);
}

export function CompositionBarCard({
  title = "Memory composition",
  subtitle = "By note type",
  items,
  unitSingular = "memory",
  unitPlural = "memories",
  maxItems = 7,
}: CompositionBarCardProps) {
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);

  const displayItems = useMemo(() => {
    const sorted = [...items]
      .filter((item) => item.count > 0)
      .sort((a, b) => b.count - a.count);

    if (sorted.length <= maxItems) return sorted;

    const head = sorted.slice(0, maxItems - 1);
    const otherCount = sorted
      .slice(maxItems - 1)
      .reduce((sum, item) => sum + item.count, 0);
    return [...head, { key: "other", label: "Other", count: otherCount }];
  }, [items, maxItems]);

  const total = useMemo(
    () => displayItems.reduce((sum, item) => sum + item.count, 0),
    [displayItems],
  );

  const validPinned =
    pinnedKey !== null && displayItems.some((item) => item.key === pinnedKey)
      ? pinnedKey
      : null;
  const activeKey = hoverKey ?? validPinned;
  const activeIdx =
    activeKey !== null
      ? displayItems.findIndex((item) => item.key === activeKey)
      : -1;
  const activeItem = activeIdx >= 0 ? displayItems[activeIdx] : null;

  const hoverItem = (key: string) => {
    setHoverKey((prev) => {
      if (prev !== key) playTick(0.2);
      return key;
    });
  };

  const togglePin = (key: string) => {
    playTick(0.28);
    setPinnedKey((prev) => (prev === key ? null : key));
  };

  return (
    <section
      className="cmp"
      aria-label={title}
      onPointerLeave={() => setHoverKey(null)}
      onClick={() => {
        if (pinnedKey !== null) setPinnedKey(null);
      }}
    >
      <div className="cmp-head">
        <div className="cmp-titles">
          <h2 className="cmp-title">{title}</h2>
          {subtitle ? <span className="cmp-sub">{subtitle}</span> : null}
        </div>
        <div className="cmp-readout" aria-live="polite">
          {activeItem ? (
            <>
              <span
                className="cmp-swatch"
                style={
                  {
                    "--c": `var(--cmp-c${(activeIdx % 8) + 1})`,
                  } as CSSProperties
                }
                aria-hidden="true"
              />
              <span className="cmp-readout-name">{activeItem.label}</span>
              <b className="cmp-readout-val">
                {activeItem.count.toLocaleString("en-US")}
              </b>
              <span className="cmp-readout-pct">
                {fmtPct(activeItem.count, total)}%
              </span>
            </>
          ) : (
            <span className="cmp-readout-total">
              <b>{total.toLocaleString("en-US")}</b>{" "}
              {total === 1 ? unitSingular : unitPlural}
            </span>
          )}
        </div>
      </div>

      {total > 0 ? (
        <>
          <div
            className="cmp-bar"
            role="img"
            aria-label={`${title}: ${displayItems
              .map((d) => `${d.label} ${d.count} (${fmtPct(d.count, total)}%)`)
              .join(", ")}`}
          >
            {displayItems.map((item, idx) => {
              const isHot = activeKey === item.key;
              const isDim = activeKey !== null && activeKey !== item.key;
              const share = fmtPct(item.count, total);

              return (
                <button
                  key={item.key}
                  type="button"
                  className="cmp-seg"
                  data-hot={isHot || undefined}
                  data-dim={isDim || undefined}
                  aria-label={`${item.label}: ${item.count.toLocaleString("en-US")} (${share}%)`}
                  aria-pressed={validPinned === item.key}
                  style={
                    {
                      flexGrow: item.count,
                      "--c": `var(--cmp-c${(idx % 8) + 1})`,
                    } as CSSProperties
                  }
                  onPointerEnter={() => hoverItem(item.key)}
                  onFocus={() => hoverItem(item.key)}
                  onBlur={() => setHoverKey(null)}
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePin(item.key);
                  }}
                />
              );
            })}
          </div>

          <div className="cmp-tags">
            {displayItems.map((item, idx) => {
              const share = fmtPct(item.count, total);
              const isHot = activeKey === item.key;
              const isDim = activeKey !== null && activeKey !== item.key;
              const isPinned = validPinned === item.key;

              return (
                <button
                  key={item.key}
                  type="button"
                  className="cmp-tag"
                  data-hot={isHot || undefined}
                  data-dim={isDim || undefined}
                  aria-pressed={isPinned}
                  style={
                    {
                      "--c": `var(--cmp-c${(idx % 8) + 1})`,
                    } as CSSProperties
                  }
                  onPointerEnter={() => hoverItem(item.key)}
                  onPointerLeave={() => setHoverKey(null)}
                  onFocus={() => hoverItem(item.key)}
                  onBlur={() => setHoverKey(null)}
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePin(item.key);
                  }}
                >
                  <span className="cmp-swatch" aria-hidden="true" />
                  <span className="cmp-tag-name">{item.label}</span>
                  <span className="cmp-tag-meta">
                    <b>{item.count.toLocaleString("en-US")}</b>
                    <span className="cmp-tag-sep" aria-hidden="true">
                      ·
                    </span>
                    <span>{share}%</span>
                  </span>
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <div className="cmp-empty">No memories saved yet</div>
      )}
    </section>
  );
}
