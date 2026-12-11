import { useEffect, useMemo, useState } from "react";
import { ArrowDownRight } from "lucide-react";
import { StackedMemoryChart } from "@/components/bencho/StackedMemoryChart";
import { StandingActivityCalendar } from "@/components/bencho/StandingActivityCalendar";
import {
  DotSwarmCard,
  type DotSwarmData,
  type DotSwarmSeries,
} from "@/components/bencho/DotSwarmCard";
import { RecentActivity } from "@/components/RecentActivity";
import { PlanCard } from "@/components/PlanCard";
import { Skeleton } from "@/components/ui/skeleton";
import {
  BILLING_UPDATED_EVENT,
  fetchBilling,
  type BillingState,
  type Scope,
  type Stats,
} from "@/lib/api";

type UsageScope = Exclude<Scope, "all">;

export interface UsageActivityProps {
  stats: Stats | null;
  statsLoading?: boolean;
  scope?: UsageScope;
  onScopeChange?: (scope: UsageScope) => void;
  hasAccountSettings?: boolean;
}

const NODE_TYPE_LABELS: Record<string, string> = {
  entity: "Entity",
  project: "Project",
  pattern: "Pattern",
  domain: "Domain",
  person: "Person",
  infrastructure: "Infra",
  claim: "Claim",
  decision: "Decision",
  task: "Task",
  question: "Question",
  community: "Topic",
  view: "View",
};

const VITALITY_HINTS: Record<string, string> = {
  thriving: "Recalled or updated recently",
  steady: "Healthy & grounded",
  fading: "Untouched & decaying",
  attention: "Replaced, weak, or conflicted",
};

const DAY_MS = 86_400_000;
const SWARM_BUCKETS = 24;
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatNodeTypeLabel(key: string): string {
  return (
    NODE_TYPE_LABELS[key] ??
    key
      .replaceAll("_", " ")
      .replace(/^\w/, (c) => c.toUpperCase())
  );
}

function isoDateFromUtcMs(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function shortDateFromUtcMs(ms: number): string {
  const d = new Date(ms);
  return `${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function parseUtcDayMs(iso: string): number | null {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return null;
  return Date.UTC(y, m - 1, d);
}

function distributeInteger(total: number, weights: number[]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const safeTotal = Math.max(0, Math.round(total));
  if (safeTotal === 0) return Array.from({ length: n }, () => 0);

  const positive = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const weightSum = positive.reduce((a, b) => a + b, 0);
  const effective = weightSum > 0 ? positive : Array.from({ length: n }, () => 1);
  const effectiveSum = weightSum > 0 ? weightSum : n;

  const raw = effective.map((w) => (w / effectiveSum) * safeTotal);
  const floors = raw.map((v) => Math.floor(v));
  let remainder = safeTotal - floors.reduce((a, b) => a + b, 0);

  if (remainder > 0) {
    const order = raw
      .map((v, idx) => ({ idx, frac: v - floors[idx] }))
      .sort((a, b) => b.frac - a.frac || b.idx - a.idx);
    for (let i = 0; i < order.length && remainder > 0; i++) {
      floors[order[i].idx] += 1;
      remainder -= 1;
    }
  }
  return floors;
}

function buildRecentDayWindow(stats: Stats): Array<{ iso: string; label: string }> {
  let latestMs = 0;
  for (const row of stats.memoriesPerDay ?? []) {
    const ms = parseUtcDayMs(row.date);
    if (ms && ms > latestMs) latestMs = ms;
  }
  for (const row of stats.eventsPerDay ?? []) {
    const ms = parseUtcDayMs(row.date);
    if (ms && ms > latestMs) latestMs = ms;
  }
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const endMs = Math.max(todayUtc, latestMs || todayUtc);

  return Array.from({ length: SWARM_BUCKETS }, (_, i) => {
    const ms = endMs - (SWARM_BUCKETS - 1 - i) * DAY_MS;
    return { iso: isoDateFromUtcMs(ms), label: shortDateFromUtcMs(ms) };
  });
}

function buildFallbackCompositionSwarm(stats: Stats): DotSwarmData {
  const days = buildRecentDayWindow(stats);
  const labels = days.map((d) => d.label);

  const memByDay = new Map<string, number>();
  for (const row of stats.memoriesPerDay ?? []) {
    const k = row.date.slice(0, 10);
    memByDay.set(k, (memByDay.get(k) ?? 0) + Math.max(0, row.memories));
  }
  const writesByDay = new Map<string, number>();
  const eventsByDay = new Map<string, number>();
  for (const row of stats.eventsPerDay ?? []) {
    const k = row.date.slice(0, 10);
    writesByDay.set(k, (writesByDay.get(k) ?? 0) + Math.max(0, row.writes));
    eventsByDay.set(k, (eventsByDay.get(k) ?? 0) + Math.max(0, row.total));
  }

  let baseWeights = days.map((d) => memByDay.get(d.iso) ?? 0);
  if (baseWeights.every((v) => v === 0)) {
    baseWeights = days.map((d) => writesByDay.get(d.iso) ?? 0);
  }
  if (baseWeights.every((v) => v === 0)) {
    baseWeights = days.map((d) => eventsByDay.get(d.iso) ?? 0);
  }
  if (baseWeights.every((v) => v === 0)) {
    baseWeights = days.map((_, i) => 0.3 + (i / (SWARM_BUCKETS - 1)) * 0.7);
  }

  const sorted = [...(stats.nodeTypes ?? [])]
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);

  const tracks: Array<{ key: string; label: string; total: number }> = [];
  if (sorted.length <= 4) {
    for (const row of sorted) {
      tracks.push({ key: row.key, label: formatNodeTypeLabel(row.key), total: row.count });
    }
  } else {
    for (const row of sorted.slice(0, 3)) {
      tracks.push({ key: row.key, label: formatNodeTypeLabel(row.key), total: row.count });
    }
    const otherCount = sorted.slice(3).reduce((sum, row) => sum + row.count, 0);
    tracks.push({ key: "other", label: "Other", total: otherCount });
  }

  if (tracks.length === 0 && stats.totals.nodes > 0) {
    tracks.push({ key: "memories", label: "Memories", total: stats.totals.nodes });
  }

  const series: DotSwarmSeries[] = tracks.map((track, idx) => {
    const shapedWeights = baseWeights.map((w, b) => {
      if (w <= 0) return 0;
      const phase = 0.85 + 0.3 * Math.sin((b + 1) * 0.65 + idx * 1.4);
      return w * phase;
    });
    return {
      key: track.key,
      label: track.label,
      total: track.total,
      buckets: distributeInteger(track.total, shapedWeights),
    };
  });

  return { axisLabel: "Last 24 days", labels, series };
}

function buildFallbackVitalitySwarm(stats: Stats): DotSwarmData {
  const labels = Array.from({ length: SWARM_BUCKETS }, (_, i) => {
    const lo = Math.round((i / SWARM_BUCKETS) * 100);
    const hi = Math.round(((i + 1) / SWARM_BUCKETS) * 100);
    return `${lo}–${hi}%`;
  });
  const counts = stats.vitality?.counts;

  const thrivingTotal = counts ? counts.thriving : stats.totals.nodes;
  const steadyTotal = counts ? counts.steady : 0;
  const fadingTotal = counts ? counts.fading : 0;
  const attentionTotal = counts ? counts.contested + counts.superseded : 0;

  const gaussian = (center: number, width: number) =>
    Array.from({ length: SWARM_BUCKETS }, (_, i) =>
      Math.exp(-(((i - center) / width) ** 2) / 2),
    );

  const series: DotSwarmSeries[] = [
    {
      key: "thriving",
      label: "Thriving",
      hint: VITALITY_HINTS.thriving,
      total: thrivingTotal,
      buckets: distributeInteger(thrivingTotal, gaussian(20.5, 3.2)),
    },
    {
      key: "steady",
      label: "Steady",
      hint: VITALITY_HINTS.steady,
      total: steadyTotal,
      buckets: distributeInteger(steadyTotal, gaussian(12.5, 4.2)),
    },
    {
      key: "fading",
      label: "Going stale",
      hint: VITALITY_HINTS.fading,
      total: fadingTotal,
      buckets: distributeInteger(fadingTotal, gaussian(4.5, 3.2)),
    },
    {
      key: "attention",
      label: "Needs review",
      hint: VITALITY_HINTS.attention,
      total: attentionTotal,
      buckets: distributeInteger(attentionTotal, gaussian(8.5, 5.2)),
    },
  ];

  return { axisLabel: "Vitality score (0% → 100%)", labels, series };
}

function ScopeSwitch({
  scope,
  onChange,
}: {
  scope: UsageScope;
  onChange: (scope: UsageScope) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Whose activity"
      className="inline-flex items-center rounded-md border bg-card p-0.5"
    >
      {(["mine", "team"] as const).map((option) => {
        const active = scope === option;
        return (
          <button
            key={option}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(option)}
            className={`rounded-[5px] px-2.5 py-1 text-[12px] font-medium transition-colors ${
              active
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {option === "mine" ? "Mine" : "Team"}
          </button>
        );
      })}
    </div>
  );
}

function TelemetryStat({
  label,
  value,
  meta,
  accent,
  className = "",
}: {
  label: string;
  value: string;
  meta: string;
  accent?: "emerald";
  className?: string;
}) {
  return (
    <div className={className}>
      <p className="text-[12px] text-muted-foreground">{label}</p>
      <p
        className={`mt-1.5 font-mono text-[24px] font-medium leading-none tracking-[-0.03em] tabular-nums ${
          accent === "emerald" ? "text-[var(--cta-bg)]" : "text-foreground"
        }`}
      >
        {value}
      </p>
      <p className="mt-2 font-mono text-[11px] text-muted-foreground">{meta}</p>
    </div>
  );
}

function CardShell({
  title,
  meta,
  action,
  children,
}: {
  title: string;
  meta?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-[14px] border bg-card p-5">
      <div className="mb-4 flex items-baseline justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h2 className="text-[13.5px] font-medium text-foreground">{title}</h2>
          {meta ? <span className="truncate font-mono text-[11px] text-muted-foreground">{meta}</span> : null}
        </div>
        {action ?? null}
      </div>
      {children}
    </section>
  );
}

function formatUtcDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function CompactQuotaCard({ billing }: { billing: Extract<BillingState, { enabled: true }> }) {
  const { notes, limit, recalls, recallLimit, chats, chatLimit, recallsResetAt } = billing.usage;
  const rows = [
    limit !== null ? { label: "Notes", used: notes, max: limit } : null,
    recallLimit !== null ? { label: "Recalls / mo", used: recalls, max: recallLimit } : null,
    chatLimit !== null ? { label: "Graph chat / mo", used: chats, max: chatLimit } : null,
  ].filter((row): row is { label: string; used: number; max: number } => row !== null);

  return (
    <section className="rounded-[14px] border bg-card p-5">
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-[13.5px] font-medium text-foreground">Plan &amp; quotas</h2>
          <span className="rounded border border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-[var(--cta-bg)]">
            {billing.plan}
          </span>
        </div>
        <span className="font-mono text-[10.5px] text-muted-foreground">
          Resets {formatUtcDate(recallsResetAt)}
        </span>
      </div>

      {rows.length > 0 ? (
        <div className="mt-4 flex flex-col gap-3">
          {rows.map((row) => {
            const ratio = row.max > 0 ? Math.min(1, row.used / row.max) : 0;
            const near = ratio >= 0.8;
            return (
              <div key={row.label}>
                <div className="flex items-baseline justify-between gap-2 text-[12px]">
                  <span className="text-muted-foreground">{row.label}</span>
                  <span className="font-mono text-[11.5px] tabular-nums text-foreground">
                    {row.used.toLocaleString()}
                    <span className="text-muted-foreground"> / {row.max.toLocaleString()}</span>
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-secondary">
                  <div
                    className={`h-full rounded-full transition-[width] duration-300 ${
                      near ? "bg-[var(--signal)]" : "bg-[var(--cta-bg)]"
                    }`}
                    style={{ width: `${Math.round(ratio * 100)}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="mt-4 border-t border-border/70 pt-3">
        <button
          type="button"
          onClick={() => document.getElementById("billing-section")?.scrollIntoView({ behavior: "smooth", block: "start" })}
          className="inline-flex items-center gap-1 font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground transition-colors hover:text-foreground"
        >
          Manage plan &amp; cleanup
          <ArrowDownRight className="size-3.5" aria-hidden />
        </button>
      </div>
    </section>
  );
}

export function UsageActivity({
  stats,
  statsLoading = false,
  scope = "mine",
  onScopeChange,
  hasAccountSettings = false,
}: UsageActivityProps) {
  const [billing, setBilling] = useState<BillingState | null>(null);

  useEffect(() => {
    if (!hasAccountSettings) return;
    let live = true;
    const loadBilling = () => {
      void fetchBilling()
        .then((result) => {
          if (live) setBilling(result);
        })
        .catch(() => {
          if (live) setBilling(null);
        });
    };
    loadBilling();
    window.addEventListener(BILLING_UPDATED_EVENT, loadBilling);
    return () => {
      live = false;
      window.removeEventListener(BILLING_UPDATED_EVENT, loadBilling);
    };
  }, [hasAccountSettings]);

  const effectiveBilling = hasAccountSettings ? billing : null;

  const memoriesSeries = useMemo(
    () => (stats?.memoriesPerDay ?? []).map((row) => ({ date: row.date, count: row.memories })),
    [stats?.memoriesPerDay],
  );

  const sourcesIngestedSeries = useMemo(
    () => (stats?.sourcesIngestedPerDay ?? []).map((row) => ({ date: row.date, count: row.documents })),
    [stats?.sourcesIngestedPerDay],
  );

  const sourcesDatedSeries = useMemo(
    () => (stats?.sourcesPerDay ?? []).map((row) => ({ date: row.date, count: row.documents })),
    [stats?.sourcesPerDay],
  );

  const compositionSwarm = useMemo<DotSwarmData | null>(() => {
    if (!stats) return null;
    const remote = stats.compositionSwarm;
    if (remote && remote.series.length > 0 && remote.labels.length > 0) {
      return {
        ...remote,
        series: remote.series.map((s) => ({
          ...s,
          label: s.label || formatNodeTypeLabel(s.key),
        })),
      };
    }
    return buildFallbackCompositionSwarm(stats);
  }, [stats]);

  const vitalitySwarm = useMemo<DotSwarmData | null>(() => {
    if (!stats) return null;
    const remote = stats.vitalitySwarm;
    if (remote && remote.series.length > 0 && remote.labels.length > 0) {
      return {
        ...remote,
        series: remote.series.map((s) => ({
          ...s,
          hint: s.hint ?? VITALITY_HINTS[s.key],
        })),
      };
    }
    return buildFallbackVitalitySwarm(stats);
  }, [stats]);

  const vitalitySummary = useMemo<{ pill: string; tone: "neutral" | "emerald" | "amber" }>(() => {
    const counts = stats?.vitality?.counts;
    if (!counts) {
      const total = stats?.totals.nodes ?? 0;
      return { pill: `${total.toLocaleString()} notes`, tone: "neutral" };
    }
    const healthy = counts.thriving + counts.steady;
    const total = healthy + counts.fading + counts.contested + counts.superseded;
    if (total <= 0) {
      return { pill: "0 notes", tone: "neutral" };
    }
    const healthyPct = Math.round((healthy / total) * 100);
    const tone = healthyPct >= 70 ? "emerald" : healthyPct >= 45 ? "neutral" : "amber";
    return { pill: `Healthy ${healthyPct}%`, tone };
  }, [stats]);

  const activeDays = useMemo(
    () => (stats?.eventsPerDay ?? []).filter((day) => day.total > 0).length,
    [stats?.eventsPerDay],
  );

  const topActions = useMemo(
    () =>
      [...(stats?.actions ?? [])]
        .filter((row) => row.count > 0)
        .sort((a, b) => b.count - a.count)
        .slice(0, 6),
    [stats?.actions],
  );

  const billingEnabled = effectiveBilling?.enabled === true;

  if (!stats && statsLoading) {
    return (
      <div className="flex flex-col gap-6">
        <div className="flex items-center justify-between gap-4">
          <Skeleton className="h-8 w-52" />
          <Skeleton className="h-8 w-32" />
        </div>
        <div className="grid gap-6 border-y py-6 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-16" />
          ))}
        </div>
        <div className="grid gap-6 lg:grid-cols-12">
          <div className="flex flex-col gap-6 lg:col-span-7">
            <Skeleton className="h-72 rounded-lg" />
            <Skeleton className="h-64 rounded-lg" />
          </div>
          <div className="flex flex-col gap-6 lg:col-span-5">
            <Skeleton className="h-72 rounded-lg" />
            <Skeleton className="h-72 rounded-lg" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-display text-[22px] font-medium leading-tight tracking-[-0.03em] text-foreground">
              Usage &amp; activity
            </h1>
            {onScopeChange ? <ScopeSwitch scope={scope} onChange={onScopeChange} /> : null}
          </div>
          <p className="mt-1.5 text-[13.5px] leading-snug text-muted-foreground">
            {scope === "team"
              ? "Shared team memory cadence, graph composition, and live activity log."
              : "Memory cadence, daily activity pulse, graph composition, and workspace quotas."}
          </p>
        </div>
      </div>

      {/* 4 headline mono telemetry stats (zero dots) */}
      <div className="grid border-y sm:grid-cols-2 xl:grid-cols-4">
        <TelemetryStat
          label="Total memories"
          value={stats ? stats.totals.nodes.toLocaleString() : "—"}
          meta={stats ? `${stats.totals.edges.toLocaleString()} links` : "loading"}
          accent={stats && stats.totals.nodes > 0 ? "emerald" : undefined}
          className="py-5 pr-6 sm:border-r"
        />
        <TelemetryStat
          label="Total recalls"
          value={stats ? stats.totals.totalRecalls.toLocaleString() : "—"}
          meta="retrieved by agents"
          className="border-t py-5 sm:border-t-0 sm:pl-6 xl:border-r xl:pr-6"
        />
        <TelemetryStat
          label="Sources ingested"
          value={stats ? stats.totals.ingests.toLocaleString() : "—"}
          meta="backing documents"
          className="border-t py-5 pr-6 sm:border-r xl:border-t-0 xl:pl-6"
        />
        <TelemetryStat
          label="Events logged"
          value={
            stats
              ? `${stats.totals.events.toLocaleString()}${stats.totals.eventsTruncated ? "+" : ""}`
              : "—"
          }
          meta={`${activeDays} active ${activeDays === 1 ? "day" : "days"}`}
          className="border-t py-5 sm:pl-6 xl:border-t-0"
        />
      </div>

      {/* Main 2-column responsive layout (7/5 on lg so both DotSwarm cards breathe comfortably) */}
      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        {/* Left column (7 cols): Stacked cadence + Standing calendar + Expanded activity log */}
        <div className="flex min-w-0 flex-col gap-6 lg:col-span-7">
          {stats ? (
            <StackedMemoryChart
              memoriesPerDay={memoriesSeries}
              sourcesIngestedPerDay={sourcesIngestedSeries}
              sourcesPerDay={sourcesDatedSeries}
              eventsPerDay={stats.eventsPerDay}
            />
          ) : (
            <Skeleton className="h-72 w-full rounded-[14px]" />
          )}

          {stats ? (
            <StandingActivityCalendar eventsPerDay={stats.eventsPerDay} />
          ) : (
            <Skeleton className="h-64 w-full rounded-[14px]" />
          )}

          <CardShell
            title="Activity log"
            meta={stats ? `${stats.recentEvents.length} recent events` : undefined}
          >
            {stats ? (
              <RecentActivity events={stats.recentEvents} expanded />
            ) : (
              <div className="flex flex-col gap-2.5">
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-9 w-full" />
              </div>
            )}
          </CardShell>
        </div>

        {/* Right column (5 cols): Memory composition + Vitality dot-swarms + Quotas/Breakdown */}
        <div className="flex min-w-0 flex-col gap-6 lg:col-span-5">
          {stats && compositionSwarm ? (
            <DotSwarmCard
              title="Memory composition"
              subtitle={`By node type · ${compositionSwarm.axisLabel}`}
              pill={`${stats.totals.nodes.toLocaleString()} memories`}
              data={compositionSwarm}
              palette="composition"
              unitLabel="memories"
              showHints
            />
          ) : (
            <Skeleton className="h-72 w-full rounded-[14px]" />
          )}

          {stats && vitalitySwarm ? (
            <DotSwarmCard
              title="Vitality"
              subtitle={`Graph freshness · ${vitalitySwarm.axisLabel}`}
              pill={vitalitySummary.pill}
              pillTone={vitalitySummary.tone}
              data={vitalitySwarm}
              palette="vitality"
              unitLabel="notes"
              showHints
            />
          ) : (
            <Skeleton className="h-72 w-full rounded-[14px]" />
          )}

          {billingEnabled && effectiveBilling ? (
            <CompactQuotaCard billing={effectiveBilling} />
          ) : topActions.length > 0 ? (
            <CardShell title="Event breakdown" meta="all recorded actions">
              <ul className="divide-y divide-border/70">
                {topActions.map((row) => (
                  <li key={row.key} className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                    <span className="truncate font-mono text-[11.5px] uppercase tracking-[0.04em] text-muted-foreground">
                      {row.key.replaceAll("_", " ")}
                    </span>
                    <span className="font-mono text-[12px] tabular-nums text-foreground">
                      {row.count.toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            </CardShell>
          ) : null}
        </div>
      </div>

      {/* Full PlanCard (storage/monthly quotas, cleanup panel, plan comparison) when billing is enabled */}
      {billingEnabled ? (
        <section id="billing-section" className="mt-8 rounded-lg border bg-card/45 p-6">
          <PlanCard />
        </section>
      ) : null}
    </div>
  );
}
