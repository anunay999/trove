import { useEffect, useMemo, useState } from "react";
import { AlertCircle, ArrowDownRight, CircleCheck, Clock, Zap } from "lucide-react";
import { StackedMemoryChart } from "@/components/bencho/StackedMemoryChart";
import { StandingActivityCalendar } from "@/components/bencho/StandingActivityCalendar";
import {
  BreakdownPieCard,
  type BreakdownPieSlice,
} from "@/components/bencho/BreakdownPieCard";
import {
  CompositionBarCard,
  type CompositionItem,
} from "@/components/bencho/CompositionBarCard";
import { GraphMaintenance } from "@/components/GraphMaintenance";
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
import { getRuntimeConfig } from "@/lib/runtimeConfig";
import { formatSpaceDisplay } from "@/lib/spaceState";

type UsageScope = Exclude<Scope, "all">;

export interface UsageActivityProps {
  stats: Stats | null;
  statsLoading?: boolean;
  scope?: UsageScope;
  activeSpace?: string | null;
  pinnedSpaceSlug?: string | null;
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

function formatNodeTypeLabel(key: string): string {
  return (
    NODE_TYPE_LABELS[key] ??
    key
      .replaceAll("_", " ")
      .replace(/^\w/, (c) => c.toUpperCase())
  );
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
      role="group"
      aria-label="Whose activity"
      className="inline-flex items-center rounded-md border bg-card p-0.5"
    >
      {(["mine", "team"] as const).map((option) => {
        const active = scope === option;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option)}
            className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ${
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
    <section className="rounded-lg border bg-card p-5">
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

function CompactQuotaCard({ billing, space }: { billing: Extract<BillingState, { enabled: true }>; space: string | null }) {
  const { notes, limit, recalls, recallLimit, chats, chatLimit, recallsResetAt } = billing.usage;
  const rows = [
    limit !== null ? { label: "Notes", used: notes, max: limit } : null,
    recallLimit !== null ? { label: "Recalls / mo", used: recalls, max: recallLimit } : null,
    chatLimit !== null ? { label: "Graph chat / mo", used: chats, max: chatLimit } : null,
  ].filter((row): row is { label: string; used: number; max: number } => row !== null);

  return (
    <section className="rounded-lg border bg-card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-[13.5px] font-medium text-foreground">Plan &amp; quotas</h2>
          <span className="rounded border border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-[var(--cta-bg)]">
            {billing.plan}
          </span>
        </div>
        <span className="wrap-anywhere font-mono text-[10.5px] text-muted-foreground">
          {space ? formatSpaceDisplay(space) : "Personal space"}
        </span>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">Monthly limits reset {formatUtcDate(recallsResetAt)}.</p>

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
  activeSpace = null,
  pinnedSpaceSlug = null,
  onScopeChange,
  hasAccountSettings = false,
}: UsageActivityProps) {
  const { billingEnabled: runtimeBillingEnabled } = getRuntimeConfig();
  const [billing, setBilling] = useState<BillingState | "failed" | null>(null);
  const [billingAttempt, setBillingAttempt] = useState(0);
  const isolatedSpace = pinnedSpaceSlug ?? activeSpace ?? null;

  useEffect(() => {
    if (!hasAccountSettings || !runtimeBillingEnabled) return;
    let live = true;
    const loadBilling = () => {
      void fetchBilling()
        .then((result) => {
          if (live) setBilling(result);
        })
        .catch(() => {
          if (live) setBilling("failed");
        });
    };
    loadBilling();
    window.addEventListener(BILLING_UPDATED_EVENT, loadBilling);
    return () => {
      live = false;
      window.removeEventListener(BILLING_UPDATED_EVENT, loadBilling);
    };
  }, [hasAccountSettings, runtimeBillingEnabled, billingAttempt]);

  const effectiveBilling = hasAccountSettings && runtimeBillingEnabled && billing !== "failed" ? billing : null;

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

  const compositionItems = useMemo<CompositionItem[]>(() => {
    if (!stats) return [];
    const items = (stats.nodeTypes ?? [])
      .filter((row) => row.count > 0)
      .sort((a, b) => b.count - a.count)
      .map((row) => ({
        key: row.key,
        label: formatNodeTypeLabel(row.key),
        count: row.count,
      }));
    if (items.length === 0 && stats.totals.nodes > 0) {
      return [{ key: "memories", label: "Memories", count: stats.totals.nodes }];
    }
    return items;
  }, [stats]);

  const healthSlices = useMemo<BreakdownPieSlice[]>(() => {
    const counts = stats?.vitality?.counts;
    if (!counts) return [];
    const reviewCount = counts.contested + counts.superseded;

    return [
      { id: "thriving", label: "Thriving", count: counts.thriving, color: "var(--cta-bg)", Icon: Zap },
      { id: "steady", label: "Steady", count: counts.steady, color: "#38bdf8", Icon: CircleCheck },
      { id: "fading", label: "Fading", count: counts.fading, color: "#e3a15f", Icon: Clock },
      { id: "needs_review", label: "Needs review", count: reviewCount, color: "#fb7185", Icon: AlertCircle },
    ];
  }, [stats]);

  const healthSummary = useMemo<{ pill: string; tone: "neutral" | "emerald" | "amber" }>(() => {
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

  const billingEnabled = runtimeBillingEnabled && effectiveBilling?.enabled === true;

  const hasStats = stats !== null;
  const showPlan = hasAccountSettings && runtimeBillingEnabled && effectiveBilling?.enabled !== false;
  useEffect(() => {
    if (!hasStats) return;
    const focusSection = () => {
      const id = window.location.hash.slice(1);
      if (!["health", "activity", "billing-section"].includes(id)) return;
      const section = document.getElementById(id);
      section?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "start", behavior: "instant" });
    };
    focusSection();
    window.addEventListener("hashchange", focusSection);
    return () => window.removeEventListener("hashchange", focusSection);
  }, [hasStats]);

  if (!stats) {
    return (
      <div role="status" aria-label="Loading usage" className="flex flex-col gap-6">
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
            {isolatedSpace ? (
              <span className="wrap-anywhere rounded-md border border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 px-2 py-0.5 font-mono text-[11px] text-foreground">
                {formatSpaceDisplay(isolatedSpace)}
              </span>
            ) : onScopeChange ? (
              <ScopeSwitch scope={scope} onChange={onScopeChange} />
            ) : null}
          </div>
          <p className="mt-1.5 wrap-anywhere text-[13.5px] leading-snug text-muted-foreground">
            {isolatedSpace
              ? `Memory trends, graph health and recent activity for ${formatSpaceDisplay(isolatedSpace)}.`
              : scope === "team"
                ? "Shared team memory, graph health and recent activity."
                : runtimeBillingEnabled
                  ? "Memory trends, graph health, recent activity and plan limits."
                  : "Memory trends, graph health and recent activity."}
          </p>
        </div>
      </div>

      {statsLoading && <p role="status" className="mb-3 text-sm text-muted-foreground">Refreshing usage...</p>}
      {/* 4 headline mono telemetry stats (zero dots) */}
      <div className="grid grid-cols-2 border-y xl:grid-cols-4">
        <TelemetryStat
          label="Total memories"
          value={stats ? stats.totals.nodes.toLocaleString() : "—"}
          meta={stats ? `${stats.totals.edges.toLocaleString()} links` : "loading"}
          accent={stats && stats.totals.nodes > 0 ? "emerald" : undefined}
          className="border-r py-4 pr-3 sm:py-5 sm:pr-6"
        />
        <TelemetryStat
          label="Total recalls"
          value={stats ? stats.totals.totalRecalls.toLocaleString() : "—"}
          meta="retrieved by agents"
          className="py-4 pl-3 sm:py-5 sm:pl-6 xl:border-r xl:pr-6"
        />
        <TelemetryStat
          label="Sources ingested"
          value={stats ? stats.totals.ingests.toLocaleString() : "—"}
          meta="backing documents"
          className="border-t border-r py-4 pr-3 sm:py-5 sm:pr-6 xl:border-t-0 xl:pl-6"
        />
        <TelemetryStat
          label="Events logged"
          value={
            stats
              ? `${stats.totals.events.toLocaleString()}${stats.totals.eventsTruncated ? "+" : ""}`
              : "—"
          }
          meta={`${activeDays} active ${activeDays === 1 ? "day" : "days"}`}
          className="border-t py-4 pl-3 sm:py-5 sm:pl-6 xl:border-t-0"
        />
      </div>

      {/* Main 2-column responsive layout (7/5 on lg for balanced charts and donut ring) */}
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
            <Skeleton className="h-72 w-full rounded-lg" />
          )}

          {stats ? (
            <StandingActivityCalendar eventsPerDay={stats.eventsPerDay} />
          ) : (
            <Skeleton className="h-64 w-full rounded-lg" />
          )}

          <section id="activity" aria-label="Activity log" tabIndex={-1} className="scroll-mt-44 rounded-lg lg:scroll-mt-20">
            <CardShell title="Activity log" meta={`${stats.recentEvents.length} recent events`}>
              <RecentActivity events={stats.recentEvents} expanded />
            </CardShell>
          </section>
        </div>

        {/* Right column (5 cols): Memory composition bar + Memory health pie + Event breakdown / Quotas */}
        <div className="flex min-w-0 flex-col gap-6 lg:col-span-5">
          {stats ? (
            <CompositionBarCard
              title="Memory composition"
              subtitle="By note type"
              items={compositionItems}
            />
          ) : (
            <Skeleton className="h-40 w-full rounded-lg" />
          )}

          <section id="health" aria-label="Graph health" tabIndex={-1} className="flex scroll-mt-44 flex-col gap-4 rounded-lg lg:scroll-mt-20">
            {stats.vitality ? (
              <>
                <BreakdownPieCard
                  title="Memory health"
                  subtitle="Notes in the selected graph, excluding views"
                  pill={healthSummary.pill}
                  pillTone={healthSummary.tone}
                  slices={healthSlices}
                />
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Healthy includes thriving and steady notes. Thriving notes were recently recalled or are well-connected
                  and recently updated. Needs review counts each contested or superseded note once.
                </p>
              </>
            ) : <p className="text-sm text-muted-foreground">Memory health is unavailable for this graph.</p>}
            <GraphMaintenance lint={stats.lint} scope={scope} activeSpace={activeSpace} pinnedSpaceSlug={pinnedSpaceSlug} />
          </section>

          {topActions.length > 0 ? (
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

          {billingEnabled && effectiveBilling ? (
            <CompactQuotaCard billing={effectiveBilling} space={isolatedSpace} />
          ) : null}
        </div>
      </div>

      {/* Full PlanCard (storage/monthly quotas, cleanup panel, plan comparison) when billing is enabled */}
      {showPlan ? (
        <section id="billing-section" aria-label="Plan and limits" tabIndex={-1} className="mt-8 scroll-mt-44 rounded-lg border bg-card/45 p-4 sm:p-6 lg:scroll-mt-20">
          {billing === "failed" ? (
            <p role="alert" className="text-sm text-muted-foreground">
              Could not load your plan limits.{" "}
              <button type="button" className="underline" onClick={() => {
                setBilling(null);
                setBillingAttempt((value) => value + 1);
              }}>Retry</button>
            </p>
          ) : billingEnabled ? (
            <PlanCard space={isolatedSpace} />
          ) : <p role="status" className="text-sm text-muted-foreground">Loading plan limits...</p>}
        </section>
      ) : null}
    </div>
  );
}
