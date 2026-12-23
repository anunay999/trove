export interface StackedBarSegment {
  bottom: number;
  h: number;
}

export interface StackedBarColumnLayout {
  segs: StackedBarSegment[];
  top: number;
}

export interface StackedBarLayoutOptions {
  usableH: number;
  segGap: number;
  minSegH?: number;
}

/**
 * Computes stacked segment heights and vertical offsets for a bar chart so that:
 * - Every bar's total stack height stays within `usableH` (never overflows the plot).
 * - Every positive segment is at least `minSegH` pixels tall (capped if `usableH` is tiny).
 * - Segments within a bar and bars across the chart scale proportionally to their values.
 */
export function computeStackedBarLayout(
  rows: ReadonlyArray<ReadonlyArray<number>>,
  options: StackedBarLayoutOptions,
): StackedBarColumnLayout[] {
  const { usableH, segGap, minSegH = 3 } = options;
  if (usableH <= 0 || rows.length === 0) {
    return rows.map((vals) => ({
      segs: vals.map(() => ({ bottom: 0, h: 0 })),
      top: 0,
    }));
  }

  const cleaned = rows.map((vals) =>
    vals.map((v) => (Number.isFinite(v) && v > 0 ? v : 0)),
  );
  const totals = cleaned.map((vals) => vals.reduce((sum, v) => sum + v, 0));
  const maxT = Math.max(1, ...totals);

  return cleaned.map((vals, rowIdx) => {
    const total = totals[rowIdx];
    const positiveIndices: number[] = [];
    for (let i = 0; i < vals.length; i++) {
      if (vals[i] > 0) positiveIndices.push(i);
    }

    if (positiveIndices.length === 0 || total <= 0) {
      return {
        segs: vals.map(() => ({ bottom: 0, h: 0 })),
        top: 0,
      };
    }

    const k = positiveIndices.length;
    const gapTotal = Math.max(0, k - 1) * segGap;
    const effectiveMinSegH = Math.min(minSegH, Math.max(0, (usableH - gapTotal) / k));
    const minBarH = k * effectiveMinSegH + gapTotal;
    const targetTop = Math.min(usableH, Math.max(minBarH, (total / maxT) * usableH));
    const avail = Math.max(0, targetTop - gapTotal);

    // Water-filling allocation: lock any segment whose proportional share falls below
    // effectiveMinSegH, then redistribute the remaining budget across the remaining segments.
    const heights = new Array<number>(vals.length).fill(0);
    let remaining = positiveIndices.slice();
    let remBudget = avail;
    let remVal = total;

    while (remaining.length > 0) {
      const passBudget = remBudget;
      const passVal = remVal;
      let lockedAny = false;
      const nextRemaining: number[] = [];

      for (const idx of remaining) {
        const share = passVal > 0 ? (vals[idx] / passVal) * passBudget : 0;
        if (share < effectiveMinSegH) {
          heights[idx] = effectiveMinSegH;
          remBudget = Math.max(0, remBudget - effectiveMinSegH);
          remVal -= vals[idx];
          lockedAny = true;
        } else {
          nextRemaining.push(idx);
        }
      }

      if (!lockedAny) {
        for (const idx of nextRemaining) {
          heights[idx] = passVal > 0 ? (vals[idx] / passVal) * passBudget : 0;
        }
        break;
      }

      remaining = nextRemaining;
    }

    let y = 0;
    const segs: StackedBarSegment[] = vals.map((v, idx) => {
      if (v <= 0) return { bottom: y, h: 0 };
      const h = heights[idx];
      const seg = { bottom: y, h };
      y += h + segGap;
      return seg;
    });

    return { segs, top: Math.min(usableH, y - segGap) };
  });
}
