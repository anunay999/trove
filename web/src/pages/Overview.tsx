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
  Upload,
  X,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { ConnectAgentsGrid } from "@/components/bencho/ConnectAgentsGrid";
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

const SKILLS_INSTALL = "npx skills add anunay999/trove -g";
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

function buildCuratePrompt(input: {
  scope: OverviewScope;
  activeSpace?: string | null;
  issueCount: number;
  topicTitle?: string;
  topicSlug?: string;
  focusTitle?: string;
  focusTag?: string;
}): string {
  const spaceNote = input.activeSpace
    ? `the "${input.activeSpace}" Trove graph`
    : input.scope === "team"
      ? "our team Trove memory"
      : "my Trove memory";
  const mcpTarget = input.activeSpace
    ? `${MCP_URL}?space=${encodeURIComponent(input.activeSpace)}`
    : MCP_URL;
  if (input.focusTitle) {
    return (
      `Fix the "${input.focusTitle}" note (${input.focusTag ?? "needs review"}) in ${spaceNote} (${mcpTarget}).\n\n` +
      `Run /mcp__trove__trove-curate (or follow ${CURATE_SKILL_URL}) to resolve conflicts, link missing sources, and retire outdated duplicates cleanly.`
    );
  }
  if (input.topicTitle && input.topicSlug) {
    return (
      `Review and tidy the "${input.topicTitle}" topic (${input.topicSlug}) in ${spaceNote} (${mcpTarget}).\n\n` +
      `Run /mcp__trove__trove-curate (or follow ${CURATE_SKILL_URL}) to resolve open issues, link supporting sources, and keep the digest current.`
    );
  }
  const summary =
    input.issueCount > 0
      ? `There ${input.issueCount === 1 ? "is 1 issue" : `are ${input.issueCount} issues`} that need attention in ${spaceNote} (${mcpTarget}).`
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
  onOpenUsage?: () => void;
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
        {uploadModal}
      </div>
    );
  }

  return (
    <>
      <OverviewBody
        stats={stats}
        scope={scope}
        activeSpace={activeSpace}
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
  activeSpace = null,
  onOpenUpload,
  onScopeChange,
  onOpenGraph,
  onExploreInGraph,
  onOpenAgents,
  onOpenUsage,
}: {
  stats: Stats | null;
  scope: OverviewScope;
  activeSpace?: string | null;
  onOpenUpload?: () => void;
  onScopeChange?: (scope: OverviewScope) => void;
  onOpenGraph?: () => void;
  onExploreInGraph?: (nodeId: string) => void;
  onOpenAgents?: () => void;
  onOpenUsage?: () => void;
}) {
  const [briefingState, setBriefingState] = useState<{
    key: string;
    data: MorningBriefing | null;
  } | null>(null);
  const spaceKey = activeSpace ?? "";
  const briefingKey = `${spaceKey}::${scope}`;
  const briefing = briefingState?.key === briefingKey ? briefingState.data : null;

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
  const [installCopied, setInstallCopied] = useState(false);

  const selectedSlug =
    slugState.scope === scope && slugState.space === spaceKey
      ? slugState.slug
      : briefSlugFromSearch(window.location.search);
  const briefRequestKey = selectedSlug
    ? `${spaceKey}:${scope}:${selectedSlug}:${slugState.nonce}`
    : null;

  const hasStats = stats !== null;
  const statsNodes = stats?.totals.nodes;
  const statsEvents = stats?.totals.events;

  // Sync ?brief= changes from browser back/forward navigation.
  useEffect(() => {
    const onPop = () => {
      const next = briefSlugFromSearch(window.location.search);
      setSlugState((prev) => ({ scope, space: spaceKey, slug: next, nonce: prev.nonce + 1 }));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [scope, spaceKey]);

  // Load Morning Briefing whenever scope, active space, or memory totals change.
  useEffect(() => {
    if (!hasStats) return;
    let cancelled = false;
    void fetchBriefing(scope)
      .then((result) => {
        if (!cancelled) setBriefingState({ key: briefingKey, data: result });
      })
      .catch(() => {
        if (!cancelled) setBriefingState({ key: briefingKey, data: null });
      });
    return () => {
      cancelled = true;
    };
  }, [scope, briefingKey, hasStats, statsNodes, statsEvents]);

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
      ? activeSpace
        ? `No memories in ${formatSpaceDisplay(activeSpace)} yet — upload a document or connect an agent.`
        : "Your memory is empty — save your first note from any connected agent."
      : issueCount > 0
        ? `${stats.totals.nodes} memories saved · ${issueCount} ${issueCount === 1 ? "needs" : "need"} a quick fix`
        : `Everything looks clean · ${activeCount} memories active`);

  const handleGlobalClaudeFix = () => {
    void triggerClaudePrompt(
      "global",
      buildCuratePrompt({ scope, activeSpace, issueCount }),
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
          <p className="mt-1.5 text-[13.5px] leading-snug text-muted-foreground">
            {headline}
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
              <ul className="mt-3 divide-y divide-border/50 overflow-hidden rounded-xl border border-border/70 bg-card/40">
                {attentionItems.map((item) => {
                  const tag = ATTENTION_TAG[item.kind];
                  const itemKey = `att-${item.nodeId}`;
                  return (
                    <li
                      key={`${item.nodeId}-${item.kind}`}
                      className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-card/70"
                    >
                      <button
                        type="button"
                        onClick={() => openTopicBrief(item.slug)}
                        className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-foreground transition-colors hover:text-[var(--cta-bg)]"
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
                              issueCount,
                              focusTitle: item.title,
                              focusTag: tag,
                            }),
                            `Copied fix prompt for "${item.title}" — paste in Claude Code`,
                          )
                        }
                        className="shrink-0 rounded-md px-2 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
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
              meta={
                topics.length > 0
                  ? `${allTopics.length} ${allTopics.length === 1 ? "topic" : "topics"}`
                  : undefined
              }
            />

            {topics.length > 0 ? (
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
