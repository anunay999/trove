import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  GitFork,
  Plug,
  Sparkles,
  X,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { ConnectAgentsGrid } from "@/components/bencho/ConnectAgentsGrid";
import { TopicDigestViewer } from "@/components/TopicDigestViewer";
import { RollingNumber } from "@/components/StatTile";
import "@/components/writes-chart.css";
import { formatWhen } from "@/lib/viz";
import {
  fetchBriefing,
  fetchTopicBrief,
  type MorningBriefing,
  type Scope,
  type Stats,
  type TopicBrief,
  type VitalityAttentionKind,
  type VitalityCounts,
  type VitalityState,
} from "@/lib/api";

type OverviewScope = Exclude<Scope, "all">;

const SKILLS_INSTALL = "npx skills add anunay999/trove -g";
const MCP_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/mcp`;
const CURATE_SKILL_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/skills/trove-curate.md`;

const VITALITY_BAR: Record<VitalityState, { barClass: string; warningLabel?: string }> = {
  thriving: { barClass: "bg-[var(--cta-bg)]/85" },
  steady: { barClass: "bg-[var(--cta-bg)]/45" },
  fading: { barClass: "bg-[var(--signal)]", warningLabel: "Going stale" },
  contested: { barClass: "bg-[var(--signal)]", warningLabel: "Needs review" },
  superseded: { barClass: "bg-[var(--signal)]/80", warningLabel: "Replaced" },
};

const ATTENTION_TAG: Record<VitalityAttentionKind, string> = {
  contradiction: "Conflict",
  revived_supersession: "Replaced",
  duplicate: "Duplicate",
  weak_evidence: "Weak source",
  fading_hub: "Going stale",
  missing_evidence: "No source",
};

function briefSlugFromSearch(search: string): string | null {
  const raw = new URLSearchParams(search).get("brief")?.trim();
  return raw ? raw : null;
}

function syncBriefUrl(slug: string | null): void {
  const params = new URLSearchParams(window.location.search);
  if (slug) params.set("brief", slug);
  else params.delete("brief");
  const qs = params.toString();
  const next = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
    window.history.replaceState(null, "", next);
  }
}

function buildCuratePrompt(input: {
  scope: OverviewScope;
  issueCount: number;
  topicTitle?: string;
  topicSlug?: string;
  focusTitle?: string;
  focusTag?: string;
}): string {
  const spaceNote = input.scope === "team" ? "our team Trove memory" : "my Trove memory";
  if (input.focusTitle) {
    return (
      `Fix the "${input.focusTitle}" note (${input.focusTag ?? "needs review"}) in ${spaceNote} (${MCP_URL}).\n\n` +
      `Run /mcp__trove__trove-curate (or follow ${CURATE_SKILL_URL}) to resolve conflicts, link missing sources, and retire outdated duplicates cleanly.`
    );
  }
  if (input.topicTitle && input.topicSlug) {
    return (
      `Review and tidy the "${input.topicTitle}" topic (${input.topicSlug}) in ${spaceNote} (${MCP_URL}).\n\n` +
      `Run /mcp__trove__trove-curate (or follow ${CURATE_SKILL_URL}) to resolve open issues, link supporting sources, and keep the digest current.`
    );
  }
  const summary =
    input.issueCount > 0
      ? `There ${input.issueCount === 1 ? "is 1 issue" : `are ${input.issueCount} issues`} that need attention in ${spaceNote} (${MCP_URL}).`
      : `Run a quick memory health check across ${spaceNote} (${MCP_URL}).`;
  return (
    `${summary}\n\n` +
    `Run /mcp__trove__trove-curate (or follow ${CURATE_SKILL_URL}) to resolve conflicts, merge duplicates, and add missing sources.`
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function Overview({
  stats,
  scope = "mine",
  onScopeChange,
  onOpenGraph,
  onExploreInGraph,
  onOpenAgents,
  onOpenUsage,
}: {
  stats: Stats | null;
  dark: boolean;
  scope?: OverviewScope;
  /** Set only for team members; without it the scope control is hidden. */
  onScopeChange?: (scope: OverviewScope) => void;
  onOpenGraph?: () => void;
  onExploreInGraph?: (nodeId: string) => void;
  onOpenAgents?: () => void;
  onOpenUsage?: () => void;
}) {
  if (stats && stats.totals.nodes === 0 && scope === "team") {
    return (
      <div className="flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-6">
          <div className="flex items-center gap-3">
            <h1 className="font-display text-[22px] font-medium tracking-[-0.03em] text-foreground">
              Team memory
            </h1>
            {onScopeChange ? <ScopeSwitch scope={scope} onChange={onScopeChange} /> : null}
          </div>
          <div className="flex items-center gap-2">
            {onOpenAgents ? (
              <button
                type="button"
                onClick={onOpenAgents}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--cta-bg)] px-3 text-[12.5px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90"
              >
                <Plug className="size-3.5" aria-hidden />
                Connect agent
              </button>
            ) : null}
          </div>
        </div>
        <div role="status" className="flex flex-col items-center gap-2.5 border-y px-6 py-24 text-center">
          <h2 className="font-display text-[18px] font-medium tracking-[-0.02em]">No team memories yet</h2>
          <p className="max-w-sm text-[13.5px] leading-relaxed text-muted-foreground">
            Tell your agent to save a note to the team, or ask it which of your memories to share.
          </p>
        </div>
      </div>
    );
  }

  return (
    <OverviewBody
      stats={stats}
      scope={scope}
      onScopeChange={onScopeChange}
      onOpenGraph={onOpenGraph}
      onExploreInGraph={onExploreInGraph}
      onOpenAgents={onOpenAgents}
      onOpenUsage={onOpenUsage}
    />
  );
}

function ScopeSwitch({
  scope,
  onChange,
}: {
  scope: OverviewScope;
  onChange: (scope: OverviewScope) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Whose memories"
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

function MetricTile({
  label,
  value,
  meta,
  metaIcon,
  accent,
  onClick,
  className = "",
}: {
  label: string;
  value: number | string;
  meta: string;
  metaIcon?: React.ReactNode;
  accent?: "emerald" | "amber";
  onClick?: () => void;
  className?: string;
}) {
  const valueClass =
    accent === "emerald"
      ? "text-[var(--cta-bg)]"
      : accent === "amber"
        ? "text-[var(--signal)]"
        : "text-foreground";

  const content = (
    <>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12.5px] text-muted-foreground">{label}</p>
        {onClick ? (
          <ArrowUpRight
            className="size-3.5 text-muted-foreground/60 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-foreground"
            aria-hidden
          />
        ) : null}
      </div>
      <p
        className={`mt-1.5 font-display text-[26px] font-medium leading-none tracking-[-0.03em] tabular-nums ${valueClass}`}
      >
        {typeof value === "number" ? <RollingNumber value={value} /> : value}
      </p>
      <p className="mt-2 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
        {metaIcon ?? null}
        <span>{meta}</span>
      </p>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`group text-left transition-colors hover:bg-card/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${className}`}
      >
        {content}
      </button>
    );
  }

  return <div className={className}>{content}</div>;
}

const VITALITY_SEGMENTS: ReadonlyArray<{
  key: VitalityState;
  label: string;
  color: string;
}> = [
  { key: "thriving", label: "Active", color: "var(--cta-bg)" },
  { key: "steady", label: "Steady", color: "color-mix(in srgb, var(--foreground) 52%, var(--card))" },
  { key: "fading", label: "Going stale", color: "color-mix(in srgb, var(--signal) 56%, var(--card))" },
  { key: "contested", label: "Needs review", color: "var(--signal)" },
  { key: "superseded", label: "Replaced", color: "color-mix(in srgb, var(--muted-foreground) 34%, var(--card))" },
];

function VitalityStrip({ counts }: { counts: VitalityCounts }) {
  const [hot, setHot] = useState<VitalityState | null>(null);

  const items = VITALITY_SEGMENTS.map((seg) => ({
    ...seg,
    count: counts[seg.key] ?? 0,
  }));
  const total = items.reduce((sum, item) => sum + item.count, 0);
  if (total === 0) return null;

  const nonZero = items.filter((item) => item.count > 0);
  const focused = hot ? items.find((item) => item.key === hot) ?? null : null;

  return (
    <section
      aria-label="Memory vitality breakdown"
      className="vit-wrap border-b py-4"
      data-lit={hot !== null || undefined}
      onPointerLeave={() => setHot(null)}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium text-muted-foreground">Memory vitality</span>
        <span className="font-mono text-[11.5px] tabular-nums text-muted-foreground">
          {focused ? (
            <>
              <span className="font-medium text-foreground">{focused.label}</span>
              {" · "}
              <span className="text-foreground">{focused.count.toLocaleString()}</span>
              {" "}
              ({Math.round((focused.count / total) * 100)}%)
            </>
          ) : (
            <>
              <span className="text-foreground">
                {Math.round(((counts.thriving + counts.steady) / total) * 100)}%
              </span>
              {" healthy · "}
              {total.toLocaleString()} {total === 1 ? "memory" : "memories"}
            </>
          )}
        </span>
      </div>

      <div className="vit-bar mt-2.5" role="group" aria-label="Vitality distribution">
        {nonZero.map((seg) => {
          const share = (seg.count / total) * 100;
          const isHot = hot === seg.key;
          return (
            <button
              key={seg.key}
              type="button"
              className="vit-seg"
              data-hot={isHot || undefined}
              style={{
                flexGrow: seg.count,
                flexBasis: 0,
                background: seg.color,
              }}
              aria-label={`${seg.label}: ${seg.count} (${Math.round(share)}%)`}
              onPointerEnter={() => setHot(seg.key)}
              onFocus={() => setHot(seg.key)}
              onBlur={() => setHot((cur) => (cur === seg.key ? null : cur))}
            />
          );
        })}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {nonZero.map((seg) => {
          const isHot = hot === seg.key;
          const pct = Math.round((seg.count / total) * 100);
          return (
            <button
              key={seg.key}
              type="button"
              data-hot={isHot || undefined}
              onPointerEnter={() => setHot(seg.key)}
              onPointerLeave={() => setHot((cur) => (cur === seg.key ? null : cur))}
              onFocus={() => setHot(seg.key)}
              onBlur={() => setHot((cur) => (cur === seg.key ? null : cur))}
              className="vit-pill inline-flex items-center gap-1.5 rounded text-[11.5px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-[2px]"
                style={{ background: seg.color }}
              />
              <span className={isHot ? "font-medium text-foreground" : ""}>{seg.label}</span>
              <span className="font-mono text-[11px] tabular-nums text-foreground/85">
                {seg.count.toLocaleString()}
              </span>
              <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground/80">
                {pct}%
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function SectionHeader({
  title,
  meta,
  action,
}: {
  title: string;
  meta?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-baseline gap-2.5">
        <h2 className="text-[13.5px] font-medium text-foreground">{title}</h2>
        {meta ? <span className="font-mono text-[11px] text-muted-foreground">{meta}</span> : null}
      </div>
      {action ?? null}
    </div>
  );
}

function OverviewBody({
  stats,
  scope,
  onScopeChange,
  onOpenGraph,
  onExploreInGraph,
  onOpenAgents,
  onOpenUsage,
}: {
  stats: Stats | null;
  scope: OverviewScope;
  onScopeChange?: (scope: OverviewScope) => void;
  onOpenGraph?: () => void;
  onExploreInGraph?: (nodeId: string) => void;
  onOpenAgents?: () => void;
  onOpenUsage?: () => void;
}) {
  const [briefing, setBriefing] = useState<MorningBriefing | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(() =>
    briefSlugFromSearch(window.location.search),
  );
  const [brief, setBrief] = useState<TopicBrief | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [copiedBanner, setCopiedBanner] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [installCopied, setInstallCopied] = useState(false);

  // Sync ?brief= changes from browser back/forward navigation.
  useEffect(() => {
    const onPop = () => setSelectedSlug(briefSlugFromSearch(window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Load Morning Briefing whenever scope or memory totals change.
  useEffect(() => {
    if (!stats) return;
    let cancelled = false;
    void fetchBriefing(scope)
      .then((result) => {
        if (!cancelled) setBriefing(result);
      })
      .catch(() => {
        if (!cancelled) setBriefing(null);
      });
    return () => {
      cancelled = true;
    };
  }, [scope, stats?.totals.nodes, stats?.totals.events]);

  // Clear open digest when switching Mine <-> Team unless URL already carries a slug.
  useEffect(() => {
    const urlSlug = briefSlugFromSearch(window.location.search);
    setSelectedSlug(urlSlug);
    if (!urlSlug) {
      setBrief(null);
      setBriefError(null);
    }
  }, [scope]);

  // Fetch the selected topic digest whenever selectedSlug or scope changes.
  useEffect(() => {
    if (!selectedSlug) {
      setBrief(null);
      setBriefError(null);
      setBriefLoading(false);
      return;
    }
    let cancelled = false;
    setBriefLoading(true);
    setBriefError(null);
    void fetchTopicBrief(selectedSlug, scope)
      .then((result) => {
        if (!cancelled) setBrief(result);
      })
      .catch(() => {
        if (!cancelled) {
          setBrief(null);
          setBriefError("Could not load this topic digest.");
        }
      })
      .finally(() => {
        if (!cancelled) setBriefLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSlug, scope]);

  const openTopicBrief = useCallback((slug: string) => {
    setSelectedSlug(slug);
    syncBriefUrl(slug);
  }, []);

  const closeTopicBrief = useCallback(() => {
    setSelectedSlug(null);
    syncBriefUrl(null);
  }, []);

  const handleExploreInGraph = useCallback(
    (nodeId: string) => {
      closeTopicBrief();
      if (onExploreInGraph) {
        onExploreInGraph(nodeId);
      } else {
        onOpenGraph?.();
      }
    },
    [closeTopicBrief, onExploreInGraph, onOpenGraph],
  );

  const handleCopyInstall = useCallback(() => {
    void copyText(SKILLS_INSTALL).then((ok) => {
      if (ok) {
        setInstallCopied(true);
        window.setTimeout(() => setInstallCopied(false), 1800);
      }
    });
  }, []);

  const triggerClaudePrompt = useCallback(
    async (
      key: string,
      prompt: string,
      bannerMessage: string,
    ) => {
      const ok = await copyText(prompt);
      if (ok) {
        setCopiedKey(key);
        setCopiedBanner(bannerMessage);
        window.setTimeout(() => {
          setCopiedKey((current) => (current === key ? null : current));
        }, 2000);
      }
    },
    [],
  );

  const activeDays30 = useMemo(() => {
    if (!stats) return 0;
    return stats.eventsPerDay.slice(-30).filter((d) => d.total > 0).length;
  }, [stats]);

  if (!stats) {
    return (
      <div className="flex flex-col gap-6">
        <div className="flex items-center justify-between gap-4">
          <Skeleton className="h-8 w-56" />
          <Skeleton className="h-8 w-64" />
        </div>
        <div className="grid gap-6 border-y py-6 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-16" />
          ))}
        </div>
        <div className="grid gap-8 xl:grid-cols-5">
          <Skeleton className="h-64 xl:col-span-3" />
          <Skeleton className="h-64 xl:col-span-2" />
        </div>
      </div>
    );
  }

  const vitalityCounts = briefing?.vitality ?? stats.vitality?.counts;
  const activeCount = vitalityCounts ? vitalityCounts.thriving + vitalityCounts.steady : stats.totals.nodes;
  const attentionItems = (briefing?.attention ?? stats.vitality?.attention ?? []).slice(0, 3);
  const issueCount = briefing?.attention.length ?? stats.vitality?.attention.length ?? stats.lint.summary.findings;
  const allTopics = briefing?.topics ?? [];
  const topics = allTopics.slice(0, 6);
  const leaderboard = stats.leaderboard ?? [];
  const topUsed = stats.topAccessed.slice(0, 5);
  const maxUsedCount = topUsed[0]?.accessCount ?? 1;

  const headline =
    briefing?.headline ??
    (stats.totals.nodes === 0
      ? "Your memory is empty — save your first note from any connected agent."
      : issueCount > 0
        ? `${stats.totals.nodes} memories saved · ${issueCount} ${issueCount === 1 ? "needs" : "need"} a quick fix`
        : `Everything looks clean · ${activeCount} memories active`);

  const handleGlobalClaudeFix = () => {
    void triggerClaudePrompt(
      "global",
      buildCuratePrompt({ scope, issueCount }),
      "Copied — paste in Claude Code (or run /mcp__trove__trove-curate)",
    );
  };

  return (
    <div className="flex flex-col">
      {/* Top command bar: title + scope on left, focused primary actions on right */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-display text-[22px] font-medium leading-tight tracking-[-0.03em] text-foreground">
              {scope === "team" ? "Team memory" : "Your memory"}
            </h1>
            {onScopeChange ? <ScopeSwitch scope={scope} onChange={onScopeChange} /> : null}
          </div>
          <p className="mt-1.5 text-[13.5px] leading-snug text-muted-foreground">
            {headline}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleGlobalClaudeFix}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-semibold transition-opacity hover:opacity-90 active:scale-[0.98] ${
              issueCount > 0
                ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                : "border bg-card font-medium text-foreground hover:border-foreground/30"
            }`}
          >
            {copiedKey === "global" ? (
              <>
                <Check className="size-3.5" aria-hidden />
                Copied for Claude
              </>
            ) : (
              <>
                <Sparkles className="size-3.5" aria-hidden />
                {issueCount > 0
                  ? `Fix ${issueCount} ${issueCount === 1 ? "issue" : "issues"} with Claude`
                  : "Curate with Claude"}
              </>
            )}
          </button>

          {onOpenGraph ? (
            <button
              type="button"
              onClick={onOpenGraph}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:border-foreground/30"
            >
              <GitFork className="size-3.5 text-muted-foreground" aria-hidden />
              Open Graph
            </button>
          ) : null}

          {onOpenUsage ? (
            <button
              type="button"
              onClick={onOpenUsage}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:border-foreground/30"
            >
              <Activity className="size-3.5 text-muted-foreground" aria-hidden />
              Usage &amp; activity
              <ArrowRight className="size-3 text-muted-foreground" aria-hidden />
            </button>
          ) : null}
        </div>
      </div>

      {/* Inline one-click copy confirmation with Claude skill install tip */}
      {copiedBanner ? (
        <div
          role="status"
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 px-4 py-2.5 text-[12.5px]"
        >
          <div className="flex flex-wrap items-center gap-2 text-foreground">
            <Check className="size-4 shrink-0 text-[var(--cta-bg)]" aria-hidden />
            <span>{copiedBanner}</span>
            <span className="hidden text-muted-foreground md:inline">·</span>
            <button
              type="button"
              onClick={() => void copyText(SKILLS_INSTALL)}
              className="font-mono text-[11.5px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Install skill: {SKILLS_INSTALL}
            </button>
          </div>
          <button
            type="button"
            onClick={() => setCopiedBanner(null)}
            aria-label="Dismiss message"
            className="text-muted-foreground transition-colors hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : null}

      {/* 4-stat hairline metric strip (zero dots) */}
      <div className="grid border-y sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile
          label="Memories"
          value={stats.totals.nodes}
          meta={activeCount > 0 ? `${activeCount.toLocaleString()} active` : "saved notes"}
          accent={activeCount > 0 ? "emerald" : undefined}
          onClick={onOpenGraph}
          className="py-5 pr-6 sm:border-r"
        />
        <MetricTile
          label="Recalls"
          value={stats.totals.totalRecalls}
          meta="used by agents"
          onClick={onOpenUsage}
          className="border-t py-5 sm:border-t-0 sm:pl-6 xl:border-r xl:pr-6"
        />
        <MetricTile
          label="Sources"
          value={stats.totals.ingests}
          meta="backing documents"
          onClick={onOpenUsage}
          className="border-t py-5 pr-6 sm:border-r xl:border-t-0 xl:pl-6"
        />
        <MetricTile
          label="Health"
          value={issueCount === 0 ? "All clean" : `${issueCount} to fix`}
          meta={issueCount === 0 ? "no conflicts or gaps" : "fix with Claude"}
          metaIcon={
            issueCount === 0 ? (
              <CheckCircle2 className="size-3.5 shrink-0 text-[var(--cta-bg)]" aria-hidden />
            ) : (
              <AlertTriangle className="size-3.5 shrink-0 text-[var(--signal)]" aria-hidden />
            )
          }
          accent={issueCount === 0 ? "emerald" : "amber"}
          onClick={issueCount > 0 ? handleGlobalClaudeFix : undefined}
          className="border-t py-5 sm:pl-6 xl:border-t-0"
        />
      </div>

      {/* Interactive segmented vitality bar */}
      {vitalityCounts ? <VitalityStrip counts={vitalityCounts} /> : null}

      {/* Main 2-column command grid */}
      <div className="grid xl:grid-cols-5">
        {/* Left column (3/5): Needs attention + Topic digests + Most used memories */}
        <div className="flex min-w-0 flex-col gap-6 py-6 xl:col-span-3 xl:pr-8">
          {attentionItems.length > 0 ? (
            <section aria-label="Needs attention">
              <SectionHeader
                title="Needs attention"
                meta={`${issueCount} total`}
              />
              <ul className="mt-3 divide-y divide-border/70 overflow-hidden rounded-lg border border-l-2 border-l-amber-500/60 bg-card/50">
                {attentionItems.map((item) => {
                  const tag = ATTENTION_TAG[item.kind];
                  const itemKey = `att-${item.nodeId}`;
                  return (
                    <li
                      key={`${item.nodeId}-${item.kind}`}
                      className="flex items-center gap-3 px-3.5 py-2.5"
                    >
                      <button
                        type="button"
                        onClick={() => openTopicBrief(item.slug)}
                        className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-foreground transition-colors hover:text-[var(--cta-bg)]"
                      >
                        {item.title}
                      </button>
                      <span className="shrink-0 rounded border border-[var(--signal)]/30 bg-[var(--signal)]/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--signal)]">
                        {tag}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void triggerClaudePrompt(
                            itemKey,
                            buildCuratePrompt({
                              scope,
                              issueCount,
                              focusTitle: item.title,
                              focusTag: tag,
                            }),
                            `Copied fix prompt for "${item.title}" — paste in Claude Code`,
                          )
                        }
                        className="shrink-0 rounded-md border px-2 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:border-[var(--cta-bg)]/50 hover:text-foreground"
                      >
                        {copiedKey === itemKey ? "Copied" : "Fix in Claude"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          <section aria-label="Topic digests">
            <SectionHeader
              title="Topic digests"
              meta={topics.length > 0 ? "click to open brief" : undefined}
            />

            {topics.length > 0 ? (
              <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
                {topics.map((topic) => {
                  const active = selectedSlug === topic.slug;
                  const vitality = VITALITY_BAR[topic.vitality];
                  return (
                    <button
                      key={topic.nodeId}
                      type="button"
                      onClick={() => openTopicBrief(topic.slug)}
                      aria-expanded={active}
                      className={`group relative flex flex-col overflow-hidden rounded-lg border text-left transition-colors ${
                        active
                          ? "border-[var(--cta-bg)]/60 bg-card text-foreground"
                          : "border-border/80 bg-card/35 text-foreground/90 hover:border-foreground/25 hover:bg-card"
                      }`}
                    >
                      <span
                        className={`block h-[2px] w-full ${vitality.barClass}`}
                        aria-hidden
                      />
                      <div className="flex flex-col gap-1.5 px-3.5 py-2.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground group-hover:text-foreground">
                            {topic.title}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                            {topic.nodeCount} {topic.nodeCount === 1 ? "note" : "notes"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[10.5px] text-muted-foreground">
                            Updated {formatWhen(topic.updatedAt)}
                          </span>
                          {vitality.warningLabel ? (
                            <span className="rounded border border-[var(--signal)]/30 bg-[var(--signal)]/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--signal)]">
                              {vitality.warningLabel}
                            </span>
                          ) : (
                            <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground/80">
                              {topic.type}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="mt-3 rounded-lg border border-dashed bg-card/40 px-4 py-5 text-[13px] leading-relaxed text-muted-foreground">
                Save a few connected memories and clean, one-glance topic digests appear here automatically.
              </p>
            )}
          </section>

          <section aria-label="Most used memories" className="border-t pt-6">
            <SectionHeader
              title="Most used memories"
              meta={topUsed.length > 0 ? "by recalls" : undefined}
              action={
                onOpenGraph && topUsed.length > 0 ? (
                  <button
                    type="button"
                    onClick={onOpenGraph}
                    className="inline-flex items-center gap-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
                  >
                    View all
                    <ArrowRight className="size-3" aria-hidden />
                  </button>
                ) : null
              }
            />
            {topUsed.length > 0 ? (
              <ul className="mt-3 divide-y divide-border/70">
                {topUsed.map((row) => {
                  const pct = Math.max(10, Math.round((row.accessCount / maxUsedCount) * 100));
                  return (
                    <li key={row.id} className="flex items-center gap-3 py-2.5">
                      <button
                        type="button"
                        onClick={() => openTopicBrief(row.slug)}
                        className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-foreground transition-colors hover:text-[var(--cta-bg)]"
                      >
                        {row.title}
                      </button>
                      <div className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-secondary sm:block">
                        <div
                          className="h-full rounded-full bg-[var(--cta-bg)]/75"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-muted-foreground">
                        {row.accessCount} {row.accessCount === 1 ? "recall" : "recalls"}
                      </span>
                      {row.lastAccessedAt ? (
                        <span className="hidden w-14 shrink-0 text-right font-mono text-[11px] text-muted-foreground sm:inline">
                          {formatWhen(row.lastAccessedAt)}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mt-3 text-[13px] leading-relaxed text-muted-foreground">
                No recalls yet. Once your agents recall memories, the most relied-on notes appear here.
              </p>
            )}
          </section>
        </div>

        {/* Right column (2/5): Connected Agents Grid + Usage & Activity bridge */}
        <div className="flex min-w-0 flex-col gap-6 border-t py-6 xl:col-span-2 xl:border-l xl:border-t-0 xl:pl-8">
          <ConnectAgentsGrid
            entries={leaderboard}
            scope={scope}
            onOpenAgents={onOpenAgents}
            onCopyInstall={handleCopyInstall}
            installCopied={installCopied}
          />

          {onOpenUsage ? (
            <div className="rounded-lg border bg-card/45 p-4">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-foreground">Usage &amp; activity</p>
                  <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                    {stats.totals.events.toLocaleString()} events · {activeDays30} active{" "}
                    {activeDays30 === 1 ? "day" : "days"} (30d)
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onOpenUsage}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border bg-background px-3 text-[12px] font-medium text-foreground transition-colors hover:border-foreground/30"
                >
                  Open
                  <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden />
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Futuristic 2-pane Topic Digest Viewer modal/sheet */}
      <TopicDigestViewer
        open={selectedSlug !== null}
        onOpenChange={(open) => {
          if (!open) closeTopicBrief();
        }}
        topics={allTopics}
        selectedSlug={selectedSlug}
        onSelectSlug={openTopicBrief}
        brief={brief}
        loading={briefLoading}
        error={briefError}
        onExploreInGraph={handleExploreInGraph}
      />
    </div>
  );
}
