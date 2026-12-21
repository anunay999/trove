import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  GitFork,
  Plug,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { ConnectAgentsGrid } from "@/components/bencho/ConnectAgentsGrid";
import { RecentActivity } from "@/components/RecentActivity";
import { TopicDigestViewer } from "@/components/TopicDigestViewer";
import { UploadDocumentModal } from "@/components/UploadDocumentModal";
import { RollingNumber } from "@/components/StatTile";
import { formatWhen } from "@/lib/viz";
import { formatSpaceDisplay } from "@/lib/spaceState";
import {
  fetchBriefing,
  fetchTopicBrief,
  type MorningBriefing,
  type Scope,
  type Stats,
  type TopicBrief,
  type VitalityAttentionKind,
} from "@/lib/api";

type OverviewScope = Exclude<Scope, "all">;

const MCP_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/mcp`;
const CURATE_SKILL_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/skills/trove-curate.md`;

const ATTENTION_TAG: Record<VitalityAttentionKind, string> = {
  contradiction: "Conflict",
  revived_supersession: "Replaced",
  duplicate: "Duplicate",
  weak_evidence: "Weak source",
  fading_hub: "Stale",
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

function activitySummary({ activity, windowHours }: MorningBriefing): string {
  const { newMemories, updatedMemories, newSources, recalls } = activity;
  const days = windowHours / 24;
  const span = Number.isInteger(days) && days > 1 ? `${days} days` : `${windowHours} hours`;
  const notes = (count: number) => `${count.toLocaleString()} ${count === 1 ? "memory" : "memories"}`;
  if (!newMemories && !updatedMemories) {
    if (newSources) return `${newSources.toLocaleString()} ${newSources === 1 ? "source" : "sources"} added in the last ${span}.`;
    if (recalls) return `${notes(recalls)} recalled in the last ${span}.`;
    return `No saves or updates in the last ${span}.`;
  }
  const saved = newMemories ? `${notes(newMemories)} saved` : "";
  const updated = updatedMemories ? `${notes(updatedMemories)} updated` : "";
  return `${[saved, updated].filter(Boolean).join(" and ")} in the last ${span}.`;
}

function buildCuratePrompt(input: {
  scope: OverviewScope;
  activeSpace?: string | null;
  issueCount: number;
  targetSpace?: string | null;
  focusTitle?: string;
  focusTag?: string;
}): string {
  const spaceNote = input.activeSpace
    ? `the "${input.activeSpace}" Trove graph`
    : input.scope === "team"
      ? "our team Trove memory"
      : "my Trove memory";
  const mcpTarget = input.targetSpace ? `${MCP_URL}?space=${input.targetSpace}` : MCP_URL;
  if (input.focusTitle) {
    return (
      `Fix the "${input.focusTitle}" note (${input.focusTag ?? "needs review"}) in ${spaceNote} (${mcpTarget}).\n\n` +
      `Run /mcp__trove__trove-curate (or follow ${CURATE_SKILL_URL}) to resolve conflicts, link missing sources, and retire outdated duplicates cleanly.`
    );
  }
  const summary =
    input.issueCount > 0
      ? `Review the ${input.issueCount} priority ${input.issueCount === 1 ? "item" : "items"} highlighted in the latest briefing for ${spaceNote} (${mcpTarget}).`
      : `Run a quick memory health check across ${spaceNote} (${mcpTarget}).`;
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
  statsLoading = false,
  scope = "mine",
  activeSpace = null,
  canUpload = false,
  uploadTargetSpace,
  onUploaded,
  onScopeChange,
  onOpenGraph,
  onExploreInGraph,
  onOpenAgents,
  onOpenUsage,
}: {
  stats: Stats | null;
  statsLoading?: boolean;
  dark: boolean;
  scope?: OverviewScope;
  activeSpace?: string | null;
  /** True when caller has write/ingest permission (graph:write, graph:admin, or disabled local auth). */
  canUpload?: boolean;
  /** Explicit X-Trove-Space header override for uploads (null for pinned keys or default space). */
  uploadTargetSpace?: string | null;
  /** Refresh stats/counts after a document upload succeeds. */
  onUploaded?: () => void;
  /** Set only for team members; without it the scope control is hidden. */
  onScopeChange?: (scope: OverviewScope) => void;
  onOpenGraph?: () => void;
  onExploreInGraph?: (nodeId: string) => void;
  onOpenAgents?: () => void;
  onOpenUsage?: (hash?: string) => void;
}) {
  const [uploadOpen, setUploadOpen] = useState(false);

  const uploadModal = canUpload ? (
    <UploadDocumentModal
      open={uploadOpen}
      onClose={() => setUploadOpen(false)}
      targetSpace={uploadTargetSpace}
      targetLabel={activeSpace}
      onUploaded={() => onUploaded?.()}
    />
  ) : null;

  if (stats && stats.totals.nodes === 0 && scope === "team" && !activeSpace) {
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
            {canUpload ? (
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:border-foreground/30"
              >
                <Upload className="size-3.5 text-muted-foreground" aria-hidden />
                Upload
              </button>
            ) : null}
            {onOpenAgents ? (
              <button
                type="button"
                onClick={onOpenAgents}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--cta-bg)] px-3 text-[12.5px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90"
              >
                <Plug className="size-3.5" aria-hidden />
                Connect an agent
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
        {uploadModal}
      </div>
    );
  }

  return (
    <>
      <OverviewBody
        stats={stats}
        statsLoading={statsLoading}
        scope={scope}
        activeSpace={activeSpace}
        targetSpace={uploadTargetSpace}
        onOpenUpload={canUpload ? () => setUploadOpen(true) : undefined}
        onScopeChange={onScopeChange}
        onOpenGraph={onOpenGraph}
        onExploreInGraph={onExploreInGraph}
        onOpenAgents={onOpenAgents}
        onOpenUsage={onOpenUsage}
      />
      {uploadModal}
    </>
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
      role="group"
      aria-label="Whose memories"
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
    <div className="flex flex-wrap items-center justify-between gap-2">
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
  statsLoading = false,
  scope,
  activeSpace = null,
  targetSpace,
  onOpenUpload,
  onScopeChange,
  onOpenGraph,
  onExploreInGraph,
  onOpenAgents,
  onOpenUsage,
}: {
  stats: Stats | null;
  statsLoading?: boolean;
  scope: OverviewScope;
  activeSpace?: string | null;
  targetSpace?: string | null;
  onOpenUpload?: () => void;
  onScopeChange?: (scope: OverviewScope) => void;
  onOpenGraph?: () => void;
  onExploreInGraph?: (nodeId: string) => void;
  onOpenAgents?: () => void;
  onOpenUsage?: (hash?: string) => void;
}) {
  const [briefingState, setBriefingState] = useState<{
    stats: Stats;
    data: MorningBriefing | null;
  } | null>(null);
  const spaceKey = activeSpace ?? "";
  const [attempt, setAttempt] = useState(0);
  const [showAllFixes, setShowAllFixes] = useState(false);
  const current = !statsLoading && briefingState?.stats === stats ? briefingState : null;
  const briefing = current?.data;
  const loadingBriefing = current === null;

  const [slugState, setSlugState] = useState<{
    scope: OverviewScope;
    space: string;
    slug: string | null;
    nonce: number;
  }>(() => ({
    scope,
    space: spaceKey,
    slug: briefSlugFromSearch(window.location.search),
    nonce: 0,
  }));
  const [briefResult, setBriefResult] = useState<{
    key: string;
    brief: TopicBrief | null;
    error: string | null;
  } | null>(null);
  const [copiedBanner, setCopiedBanner] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const selectedSlug =
    slugState.scope === scope && slugState.space === spaceKey
      ? slugState.slug
      : briefSlugFromSearch(window.location.search);
  const briefRequestKey = selectedSlug
    ? `${spaceKey}:${scope}:${selectedSlug}:${slugState.nonce}`
    : null;

  // Sync ?brief= changes from browser back/forward navigation.
  useEffect(() => {
    const onPop = () => {
      const next = briefSlugFromSearch(window.location.search);
      setSlugState((prev) => ({ scope, space: spaceKey, slug: next, nonce: prev.nonce + 1 }));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [scope, spaceKey]);

  // A refresh can change digests without changing any totals. Associate
  // each response with the exact stats snapshot that requested it.
  useEffect(() => {
    if (!stats || statsLoading) return;
    let cancelled = false;
    void fetchBriefing(scope)
      .then((data) => {
        if (!cancelled) setBriefingState({ stats, data });
      })
      .catch(() => {
        if (!cancelled) setBriefingState({ stats, data: null });
      });
    return () => {
      cancelled = true;
    };
  }, [scope, stats, statsLoading, attempt]);

  // Fetch the selected topic digest whenever selectedSlug, scope, or space changes.
  useEffect(() => {
    if (!selectedSlug || !briefRequestKey) return;
    let cancelled = false;
    void fetchTopicBrief(selectedSlug, scope)
      .then((result) => {
        if (!cancelled) {
          setBriefResult({ key: briefRequestKey, brief: result, error: null });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBriefResult({
            key: briefRequestKey,
            brief: null,
            error: "Could not load this topic digest.",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSlug, scope, briefRequestKey]);

  const brief =
    briefRequestKey && briefResult?.key === briefRequestKey
      ? briefResult.brief
      : null;
  const briefError =
    briefRequestKey && briefResult?.key === briefRequestKey
      ? briefResult.error
      : null;
  const briefLoading =
    briefRequestKey !== null && briefResult?.key !== briefRequestKey;

  const openTopicBrief = useCallback(
    (slug: string) => {
      setSlugState((prev) => ({ scope, space: spaceKey, slug, nonce: prev.nonce + 1 }));
      syncBriefUrl(slug);
    },
    [scope, spaceKey],
  );

  const closeTopicBrief = useCallback(() => {
    setSlugState((prev) => ({ scope, space: spaceKey, slug: null, nonce: prev.nonce + 1 }));
    syncBriefUrl(null);
  }, [scope, spaceKey]);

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

  const triggerClaudePrompt = useCallback(
    async (
      key: string,
      prompt: string,
      bannerMessage: string,
    ) => {
      const ok = await copyText(prompt);
      if (!ok) {
        setCopiedBanner("Copy failed. Allow clipboard access and try again.");
      } else {
        setCopiedKey(key);
        setCopiedBanner(bannerMessage);
        window.setTimeout(() => {
          setCopiedKey((current) => (current === key ? null : current));
        }, 2000);
      }
    },
    [],
  );

  if (!stats) {
    return (
      <div role="status" aria-label="Loading overview" className="flex flex-col gap-6">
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

  const counts = stats.vitality?.counts;
  const healthy = counts ? counts.thriving + counts.steady : null;
  const attentionItems = briefing?.attention ?? [];
  const issueCount = attentionItems.length;
  const allTopics = briefing?.topics ?? [];
  const topics = allTopics.slice(0, 6);
  const leaderboard = stats.leaderboard ?? [];
  const topUsed = stats.topAccessed.slice(0, 5);
  const maxUsedCount = topUsed[0]?.accessCount ?? 1;
  const headline = statsLoading
    ? "Refreshing your overview..."
    : loadingBriefing
      ? "Loading priority fixes and topic digests..."
      : !briefing
        ? "Priority fixes and topic digests are unavailable."
        : stats.totals.nodes === 0
          ? "No memories yet. Connect an agent and ask it to save your first note."
          : activitySummary(briefing);

  const handleGlobalClaudeFix = () => {
    void triggerClaudePrompt(
      "global",
      buildCuratePrompt({ scope, activeSpace, targetSpace, issueCount }),
      "Copied — paste in Claude Code (or run /mcp__trove__trove-curate)",
    );
  };

  return (
    <div className="flex flex-col">
      {/* Top command bar: title + scope on left, focused primary actions on right */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="wrap-anywhere font-display text-[22px] font-medium leading-tight tracking-[-0.03em] text-foreground">
              {activeSpace
                ? formatSpaceDisplay(activeSpace)
                : scope === "team"
                  ? "Team memory"
                  : "Your memory"}
            </h1>
            {activeSpace ? (
              <span className="rounded-md border border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 px-2 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.06em] text-[var(--cta-bg)]">
                isolated graph
              </span>
            ) : onScopeChange ? (
              <ScopeSwitch scope={scope} onChange={onScopeChange} />
            ) : null}
          </div>
          <p role="status" className="mt-1.5 text-[13.5px] leading-snug text-muted-foreground">
            {headline}
            {current && !briefing && (
              <button
                type="button"
                className="ml-2 rounded-sm text-primary hover:underline"
                onClick={() => {
                  setBriefingState(null);
                  setAttempt((value) => value + 1);
                }}
              >
                Retry briefing
              </button>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenUpload ? (
            <button
              type="button"
              onClick={onOpenUpload}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:border-foreground/30"
            >
              <Upload className="size-3.5 text-muted-foreground" aria-hidden />
              Upload
            </button>
          ) : null}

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

          {onOpenAgents && (
            <button
              type="button"
              onClick={onOpenAgents}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground hover:opacity-90"
            >
              <Plug className="size-4" aria-hidden />
              Connect an agent
            </button>
          )}
        </div>
      </div>

      {copiedBanner ? (
        <div
          role="status"
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 px-4 py-2.5 text-[12.5px]"
        >
          <div className="flex flex-wrap items-center gap-2 text-foreground">
            {copiedBanner}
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
      <div className="grid grid-cols-2 border-y xl:grid-cols-4">
        <MetricTile
          label="Memories"
          value={stats.totals.nodes}
          meta={healthy === null ? "saved notes" : `${healthy.toLocaleString()} thriving + steady`}
          accent={healthy ? "emerald" : undefined}
          onClick={onOpenGraph}
          className="border-r py-4 pr-3 sm:py-5 sm:pr-6"
        />
        <MetricTile
          label="Recalls"
          value={stats.totals.totalRecalls}
          meta="used by agents"
          onClick={onOpenUsage ? () => onOpenUsage() : undefined}
          className="py-4 pl-3 sm:py-5 sm:pl-6 xl:border-r xl:pr-6"
        />
        <MetricTile
          label="Sources"
          value={stats.totals.ingests}
          meta="backing documents"
          onClick={onOpenUsage ? () => onOpenUsage() : undefined}
          className="border-t border-r py-4 pr-3 sm:py-5 sm:pr-6 xl:border-t-0 xl:pl-6"
        />
        <MetricTile
          label="Priority fixes"
          value={briefing ? issueCount : "\u2014"}
          meta={briefing ? "Review graph health" : loadingBriefing ? "Loading..." : "Briefing unavailable"}
          metaIcon={issueCount > 0 ? <AlertTriangle className="size-3.5 shrink-0 text-[var(--signal)]" aria-hidden /> : null}
          accent={issueCount ? "amber" : undefined}
          onClick={onOpenUsage ? () => onOpenUsage("#health") : undefined}
          className="border-t py-4 pl-3 sm:py-5 sm:pl-6 xl:border-t-0"
        />
      </div>

      {/* Main 2-column command grid */}
      <div className="grid gap-y-6 py-6 lg:grid-cols-5">
        {/* Left column (3/5): Needs attention + Topic digests + Most used memories */}
        <div className="contents lg:col-span-3 lg:flex lg:min-w-0 lg:flex-col lg:gap-6 lg:pr-8">
          {loadingBriefing ? (
            <Skeleton className="h-36" />
          ) : issueCount > 0 ? (
            <section aria-label="Priority fixes" className="min-w-0">
              <SectionHeader
                title="Priority fixes"
                meta="Up to 6"
                action={
                  <button
                    type="button"
                    onClick={handleGlobalClaudeFix}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-md border bg-card px-2 text-xs font-medium hover:bg-secondary"
                  >
                    {copiedKey === "global" ? <Check className="size-3.5" aria-hidden /> : <Sparkles className="size-3.5" aria-hidden />}
                    {copiedKey === "global" ? "Copied" : "Copy review prompt"}
                  </button>
                }
              />
              <ul className="mt-3 divide-y divide-border/50 overflow-hidden rounded-xl border border-border/70 bg-card/40">
                {attentionItems.slice(0, showAllFixes ? issueCount : 3).map((item) => {
                  const tag = ATTENTION_TAG[item.kind];
                  const itemKey = `att-${item.nodeId}`;
                  return (
                    <li
                      key={`${item.nodeId}-${item.kind}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 transition-colors hover:bg-card/70"
                    >
                      <button
                        type="button"
                        onClick={() => openTopicBrief(item.slug)}
                        className="min-w-0 basis-full truncate text-left text-[13px] font-medium text-foreground transition-colors hover:text-primary sm:flex-1"
                      >
                        {item.title}
                      </button>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {tag}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void triggerClaudePrompt(
                            itemKey,
                            buildCuratePrompt({
                              scope,
                              activeSpace,
                              targetSpace,
                              issueCount,
                              focusTitle: item.title,
                              focusTag: tag,
                            }),
                            `Copied fix prompt for "${item.title}" — paste in Claude Code`,
                          )
                        }
                        aria-label={`Copy fix prompt for ${item.title}`}
                        className="ml-auto shrink-0 rounded-md px-2 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
                      >
                        {copiedKey === itemKey ? "Copied" : "Copy fix prompt"}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {issueCount > 3 && (
                <button type="button" aria-expanded={showAllFixes} onClick={() => setShowAllFixes(!showAllFixes)} className="mt-2 py-1 text-xs text-primary hover:underline">
                  {showAllFixes ? "Show fewer" : `Show all ${issueCount} priority fixes`}
                </button>
              )}
            </section>
          ) : null}

          <section aria-label="Topic digests" aria-busy={loadingBriefing} className="order-2 min-w-0">
            <SectionHeader
              title="Topic digests"
              meta={
                topics.length > 0
                  ? `${allTopics.length} ${allTopics.length === 1 ? "topic" : "topics"}`
                  : undefined
              }
            />

            {loadingBriefing ? (
              <Skeleton className="mt-3 h-40" />
            ) : !briefing ? (
              <p className="mt-3 text-sm text-muted-foreground">Could not load digests. Retry the briefing above.</p>
            ) : topics.length > 0 ? (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {topics.map((topic) => {
                  const active = selectedSlug === topic.slug;
                  const flag =
                    topic.vitality === "contested"
                      ? "Needs review"
                      : topic.vitality === "superseded"
                        ? "Replaced"
                        : null;
                  return (
                    <button
                      key={topic.nodeId}
                      type="button"
                      onClick={() => openTopicBrief(topic.slug)}
                      aria-expanded={active}
                      className={`group flex flex-col justify-between gap-2 rounded-xl border px-3.5 py-3 text-left transition-colors ${
                        active
                          ? "border-foreground/25 bg-card text-foreground"
                          : "border-border/70 bg-card/35 text-foreground hover:border-border hover:bg-card/80"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="line-clamp-2 text-[13px] font-medium leading-snug text-foreground">
                          {topic.title}
                        </span>
                        <ArrowUpRight
                          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/35 transition-all group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-foreground"
                          aria-hidden
                        />
                      </div>
                      <div className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                        <span>
                          {topic.nodeCount} {topic.nodeCount === 1 ? "note" : "notes"}
                        </span>
                        <span aria-hidden className="text-muted-foreground/45">
                          ·
                        </span>
                        <span>{formatWhen(topic.updatedAt)}</span>
                        {flag ? (
                          <>
                            <span aria-hidden className="text-muted-foreground/45">
                              ·
                            </span>
                            <span className="text-muted-foreground/85">{flag}</span>
                          </>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="mt-3 rounded-xl border border-dashed border-border/70 bg-card/40 px-4 py-5 text-[13px] leading-relaxed text-muted-foreground">
                No topic digests yet. Save and link related memories to build a digest.
              </p>
            )}
          </section>

          <section aria-label="Most used memories" className="order-3 min-w-0 border-t pt-6">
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

        <aside className="order-1 flex min-w-0 flex-col gap-6 lg:col-span-2 lg:border-l lg:pl-8">
          <ConnectAgentsGrid entries={leaderboard} scope={scope} onOpenAgents={onOpenAgents} />
          <section aria-label="Recent activity" className="min-w-0">
            <SectionHeader
              title="Recent activity"
              action={onOpenUsage && (
                <button type="button" onClick={() => onOpenUsage("#activity")} className="inline-flex min-h-8 items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground">
                  View activity in Usage <ArrowRight className="size-3" aria-hidden />
                </button>
              )}
            />
            <RecentActivity events={stats.recentEvents} limit={3} />
          </section>
        </aside>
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
