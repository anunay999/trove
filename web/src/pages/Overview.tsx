import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, Copy, GitFork, Plug, Sparkles, X } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { WritesChart } from "@/components/WritesChart";
import { RecentActivity } from "@/components/RecentActivity";
import { RollingNumber } from "@/components/StatTile";
import { formatWhen } from "@/lib/viz";
import {
  fetchBriefing,
  fetchTopicBrief,
  type LeaderboardEntry,
  type MorningBriefing,
  type Scope,
  type Stats,
  type TopicBrief,
  type TopicBriefDigest,
  type VitalityAttentionKind,
  type VitalityCounts,
  type VitalityState,
} from "@/lib/api";

type OverviewScope = Exclude<Scope, "all">;

const SKILLS_INSTALL = "npx skills add anunay999/trove -g";
const MCP_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/mcp`;
const CURATE_SKILL_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/skills/trove-curate.md`;

const STATUS_META: Record<VitalityState, { label: string; dotClass: string; badgeClass: string }> = {
  thriving: {
    label: "Active",
    dotClass: "bg-[var(--cta-bg)]",
    badgeClass: "border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 text-[var(--cta-bg)]",
  },
  steady: {
    label: "Active",
    dotClass: "bg-[var(--cta-bg)]/70",
    badgeClass: "border-border bg-secondary/60 text-foreground",
  },
  fading: {
    label: "Going stale",
    dotClass: "bg-[var(--signal)]",
    badgeClass: "border-[var(--signal)]/35 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
  contested: {
    label: "Needs review",
    dotClass: "bg-[var(--signal)]",
    badgeClass: "border-[var(--signal)]/35 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
  superseded: {
    label: "Replaced",
    dotClass: "bg-[var(--signal)]/70",
    badgeClass: "border-[var(--signal)]/30 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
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

function fallbackDigest(brief: TopicBrief): TopicBriefDigest {
  return {
    tldr: brief.activeBeliefs.length > 0
      ? `Covers ${brief.activeBeliefs.slice(0, 2).map((b) => b.title).join(" and ")}.`
      : "No active notes connected to this topic yet.",
    current: brief.activeBeliefs.slice(0, 5).map((item) => ({
      nodeId: item.nodeId,
      slug: item.slug,
      title: item.title,
      takeaway: item.summary ?? item.title,
      cited: false,
      updatedAt: item.updatedAt,
    })),
    changed: brief.supersededBeliefs.slice(0, 3).map((item) => ({
      title: item.title,
      ...(item.supersededBy ? { replacedBy: item.supersededBy.title } : {}),
    })),
    issues: brief.openQuestions.slice(0, 3).map((q) => ({
      title: q.title,
      label: "Needs review",
    })),
    sources: brief.citations.slice(0, 4).map((c) => ({
      sourceId: c.sourceId,
      title: c.title,
    })),
  };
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
  onOpenAgents,
  onOpenUsage,
}: {
  stats: Stats | null;
  dark: boolean;
  scope?: OverviewScope;
  /** Set only for team members; without it the scope control is hidden. */
  onScopeChange?: (scope: OverviewScope) => void;
  onOpenGraph?: () => void;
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
  accent,
  onClick,
  className = "",
}: {
  label: string;
  value: number | string;
  meta: string;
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
      <p className="text-[12.5px] text-muted-foreground">{label}</p>
      <p
        className={`mt-1.5 font-display text-[26px] font-medium leading-none tracking-[-0.03em] tabular-nums ${valueClass}`}
      >
        {typeof value === "number" ? <RollingNumber value={value} /> : value}
      </p>
      <p className="mt-2 flex items-center gap-1.5 text-[12px] text-muted-foreground">
        {accent ? (
          <span
            className={`size-1.5 shrink-0 rounded-full ${
              accent === "emerald" ? "bg-[var(--cta-bg)]" : "bg-[var(--signal)]"
            }`}
            aria-hidden
          />
        ) : null}
        <span>{meta}</span>
      </p>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`text-left transition-colors hover:bg-card/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${className}`}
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

function TopicDigestCard({
  brief,
  loading,
  error,
  selectedSlug,
  onClose,
  onFixTopic,
  topicCopied,
  onOpenGraph,
}: {
  brief: TopicBrief | null;
  loading: boolean;
  error: string | null;
  selectedSlug: string;
  onClose: () => void;
  onFixTopic: (brief: TopicBrief) => void;
  topicCopied: boolean;
  onOpenGraph?: () => void;
}) {
  const status = brief ? STATUS_META[brief.vitality] : STATUS_META.steady;
  const digest = brief ? brief.digest ?? fallbackDigest(brief) : null;

  return (
    <div
      aria-label="Topic digest"
      className="mt-4 rounded-lg border bg-card p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <span className={`size-2 shrink-0 rounded-full ${status.dotClass}`} aria-hidden />
          <h3 className="truncate font-display text-[17px] font-medium tracking-[-0.02em] text-foreground">
            {brief ? brief.title : selectedSlug}
          </h3>
          {brief ? (
            <span
              className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${status.badgeClass}`}
            >
              {status.label}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close digest"
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>

      {loading ? (
        <div className="mt-4 flex flex-col gap-2.5">
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : error ? (
        <p className="mt-3 text-[13px] text-muted-foreground">{error}</p>
      ) : brief && digest ? (
        <>
          <p className="mt-3 text-[13.5px] leading-relaxed text-foreground/90">
            {digest.tldr}
          </p>

          {digest.current.length > 0 ? (
            <div className="mt-4">
              <p className="text-[11.5px] font-medium text-muted-foreground">Current</p>
              <ul className="mt-2 flex flex-col gap-2">
                {digest.current.map((item) => {
                  const showTakeaway =
                    item.takeaway &&
                    item.takeaway.trim().toLowerCase() !== item.title.trim().toLowerCase();
                  return (
                    <li key={item.nodeId} className="flex items-start gap-2.5 text-[13px] leading-snug">
                      <span
                        className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--cta-bg)]"
                        aria-hidden
                      />
                      <div className="min-w-0 flex-1">
                        <span className="font-medium text-foreground">{item.title}</span>
                        {showTakeaway ? (
                          <span className="text-muted-foreground"> — {item.takeaway}</span>
                        ) : null}
                      </div>
                      {item.cited ? (
                        <span
                          title="Backed by a source"
                          className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cta-bg)]"
                        >
                          <Check className="size-3" aria-hidden />
                          <span className="hidden sm:inline">Cited</span>
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {digest.changed.length > 0 ? (
            <div className="mt-4 border-t border-border/70 pt-3.5">
              <p className="text-[11.5px] font-medium text-muted-foreground">Replaced</p>
              <ul className="mt-2 flex flex-col gap-1.5">
                {digest.changed.map((item, idx) => (
                  <li
                    key={`${item.title}-${idx}`}
                    className="flex items-start gap-2.5 text-[12.5px] leading-snug text-muted-foreground"
                  >
                    <span
                      className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--signal)]"
                      aria-hidden
                    />
                    <span className="min-w-0">
                      <span className="line-through">{item.title}</span>
                      {item.replacedBy ? (
                        <span className="text-foreground/85"> → {item.replacedBy}</span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {digest.issues.length > 0 ? (
            <div className="mt-4 border-t border-border/70 pt-3.5">
              <p className="text-[11.5px] font-medium text-[var(--signal)]">Needs review</p>
              <ul className="mt-2 flex flex-col gap-1.5">
                {digest.issues.map((issue, idx) => (
                  <li
                    key={`${issue.title}-${idx}`}
                    className="flex items-center justify-between gap-2 text-[12.5px]"
                  >
                    <span className="flex min-w-0 items-center gap-2 text-foreground">
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-[var(--signal)]"
                        aria-hidden
                      />
                      <span className="truncate">{issue.title}</span>
                    </span>
                    <span className="shrink-0 text-[11.5px] text-[var(--signal)]">
                      {issue.label}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {digest.sources.length > 0 ? (
            <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-border/70 pt-3.5">
              <span className="mr-1 text-[11.5px] text-muted-foreground">Sources</span>
              {digest.sources.map((src) => (
                <span
                  key={src.sourceId}
                  className="max-w-52 truncate rounded-md border border-border/80 bg-background/70 px-2 py-0.5 text-[11.5px] text-muted-foreground"
                >
                  {src.title}
                </span>
              ))}
            </div>
          ) : null}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3.5">
            <button
              type="button"
              onClick={() => onFixTopic(brief)}
              className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--cta-bg)] transition-opacity hover:opacity-85"
            >
              {topicCopied ? (
                <>
                  <Check className="size-3.5" aria-hidden />
                  Copied prompt for Claude
                </>
              ) : (
                <>
                  <Sparkles className="size-3.5" aria-hidden />
                  Fix this topic in Claude
                </>
              )}
            </button>
            {onOpenGraph ? (
              <button
                type="button"
                onClick={onOpenGraph}
                className="inline-flex items-center gap-1 text-[12.5px] text-muted-foreground transition-colors hover:text-foreground"
              >
                Explore in Graph
                <ArrowRight className="size-3.5" aria-hidden />
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

function LeaderboardPanel({
  scope,
  entries,
  onOpenAgents,
}: {
  scope: OverviewScope;
  entries: LeaderboardEntry[];
  onOpenAgents?: () => void;
}) {
  const [skillCopied, setSkillCopied] = useState(false);

  const maxScore = useMemo(() => {
    let peak = 1;
    for (const row of entries) {
      const score = row.memoriesSaved * 3 + row.recalls + row.sourcesAdded * 2;
      if (score > peak) peak = score;
    }
    return peak;
  }, [entries]);

  const copyInstall = useCallback(async () => {
    if (await copyText(SKILLS_INSTALL)) {
      setSkillCopied(true);
      window.setTimeout(() => setSkillCopied(false), 1800);
    }
  }, []);

  const isTeam = scope === "team";

  return (
    <div className="flex flex-col gap-5">
      <div>
        <SectionHeader
          title={isTeam ? "Team leaderboard" : "Connected agents"}
          meta={entries.length > 0 ? "last 30 days" : undefined}
        />

        {entries.length > 0 ? (
          <ol className="mt-4 flex flex-col gap-3.5">
            {entries.slice(0, 6).map((entry, index) => {
              const score = entry.memoriesSaved * 3 + entry.recalls + entry.sourcesAdded * 2;
              const pct = Math.max(8, Math.round((score / maxScore) * 100));
              const isLeader = index === 0;
              return (
                <li key={entry.id} className="flex flex-col gap-1.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="flex min-w-0 items-baseline gap-2.5">
                      <span
                        className={`w-5 shrink-0 font-mono text-[11px] tabular-nums ${
                          isLeader ? "font-semibold text-[var(--cta-bg)]" : "text-muted-foreground"
                        }`}
                      >
                        #{index + 1}
                      </span>
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {entry.name}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {entry.memoriesSaved} saved
                      {entry.recalls > 0 ? ` · ${entry.recalls} recalls` : ""}
                      {entry.activeDays > 0 ? ` · ${entry.activeDays}d` : ""}
                    </span>
                  </div>
                  <div className="ml-7 h-1.5 overflow-hidden rounded-full bg-secondary">
                    <div
                      className={`h-full rounded-full transition-[width] duration-300 ${
                        isLeader ? "bg-[var(--cta-bg)]" : "bg-[var(--cta-bg)]/55"
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="mt-4 rounded-lg border border-dashed bg-card/40 p-4">
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              {isTeam
                ? "No team activity recorded yet. Share memories from any connected agent to start the leaderboard."
                : "No agent activity yet. Connect Claude Code, Cursor, or Codex to see saves and recalls here."}
            </p>
            {!isTeam && onOpenAgents ? (
              <button
                type="button"
                onClick={onOpenAgents}
                className="mt-3 inline-flex items-center gap-1 text-[12.5px] font-medium text-[var(--cta-bg)] transition-opacity hover:opacity-85"
              >
                Connect an agent
                <ArrowRight className="size-3.5" aria-hidden />
              </button>
            ) : null}
          </div>
        )}

        {isTeam && entries.length === 1 ? (
          <p className="mt-4 rounded-lg border bg-card/50 px-3.5 py-2.5 text-[12px] leading-relaxed text-muted-foreground">
            Invite teammates or share notes from your agent to see everyone’s saves and recalls side by side.
          </p>
        ) : null}
      </div>

      {!isTeam ? (
        <div className="rounded-lg border bg-card p-4">
          <div className="flex items-center gap-2">
            <span className="size-1.5 shrink-0 rounded-full bg-[var(--cta-bg)]" aria-hidden />
            <h3 className="text-[13px] font-medium text-foreground">
              Auto-fix memories with Claude Code
            </h3>
          </div>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
            Install the Trove skill so Claude resolves conflicts, merges duplicates, and keeps your digests clean.
          </p>
          <div className="mt-3 flex items-center gap-2 rounded-md border bg-background px-3 py-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-foreground">
              {SKILLS_INSTALL}
            </code>
            <button
              type="button"
              onClick={() => void copyInstall()}
              className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              {skillCopied ? (
                <>
                  <Check className="size-3 text-[var(--cta-bg)]" aria-hidden />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="size-3" aria-hidden />
                  Copy
                </>
              )}
            </button>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
            <span>
              Then run{" "}
              <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] text-foreground">
                /mcp__trove__trove-curate
              </code>
            </span>
            {onOpenAgents ? (
              <button
                type="button"
                onClick={onOpenAgents}
                className="inline-flex items-center gap-1 text-foreground/85 transition-colors hover:text-foreground"
              >
                Setup
                <ArrowRight className="size-3" aria-hidden />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function OverviewBody({
  stats,
  scope,
  onScopeChange,
  onOpenGraph,
  onOpenAgents,
  onOpenUsage,
}: {
  stats: Stats | null;
  scope: OverviewScope;
  onScopeChange?: (scope: OverviewScope) => void;
  onOpenGraph?: () => void;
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

  const toggleTopicBrief = useCallback((slug: string) => {
    setSelectedSlug((current) => {
      const next = current === slug ? null : slug;
      syncBriefUrl(next);
      return next;
    });
  }, []);

  const closeTopicBrief = useCallback(() => {
    setSelectedSlug(null);
    syncBriefUrl(null);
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
  const topics = (briefing?.topics ?? []).slice(0, 6);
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

          {onOpenAgents ? (
            <button
              type="button"
              onClick={onOpenAgents}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:border-foreground/30"
            >
              <Plug className="size-3.5 text-muted-foreground" aria-hidden />
              Connect agent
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

      {/* 4-stat hairline metric strip */}
      <div className="grid border-y sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile
          label="Memories"
          value={stats.totals.nodes}
          meta={activeCount > 0 ? `${activeCount.toLocaleString()} active` : "saved notes"}
          accent={activeCount > 0 ? "emerald" : undefined}
          className="py-5 pr-6 sm:border-r"
        />
        <MetricTile
          label="Recalls"
          value={stats.totals.totalRecalls}
          meta="used by agents"
          className="border-t py-5 sm:border-t-0 sm:pl-6 xl:border-r xl:pr-6"
        />
        <MetricTile
          label="Sources"
          value={stats.totals.ingests}
          meta="backing documents"
          className="border-t py-5 pr-6 sm:border-r xl:border-t-0 xl:pl-6"
        />
        <MetricTile
          label="Health"
          value={issueCount === 0 ? "All clean" : `${issueCount} to fix`}
          meta={issueCount === 0 ? "no conflicts or gaps" : "fix with Claude"}
          accent={issueCount === 0 ? "emerald" : "amber"}
          onClick={issueCount > 0 ? handleGlobalClaudeFix : undefined}
          className="border-t py-5 sm:pl-6 xl:border-t-0"
        />
      </div>

      {/* Interactive segmented vitality bar */}
      {vitalityCounts ? <VitalityStrip counts={vitalityCounts} /> : null}

      {/* Above-the-fold 2-column command grid */}
      <div className="grid border-b xl:grid-cols-5">
        {/* Left column (3/5): Needs attention + Living topic digests */}
        <div className="flex min-w-0 flex-col gap-6 py-6 xl:col-span-3 xl:pr-8">
          {attentionItems.length > 0 ? (
            <section aria-label="Needs attention">
              <SectionHeader
                title="Needs attention"
                meta={`${issueCount} total`}
              />
              <ul className="mt-3 divide-y divide-border/70 rounded-lg border bg-card/50">
                {attentionItems.map((item) => {
                  const tag = ATTENTION_TAG[item.kind];
                  const itemKey = `att-${item.nodeId}`;
                  return (
                    <li
                      key={`${item.nodeId}-${item.kind}`}
                      className="flex items-center gap-3 px-3.5 py-2.5"
                    >
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-[var(--signal)]"
                        aria-hidden
                      />
                      <button
                        type="button"
                        onClick={() => toggleTopicBrief(item.slug)}
                        className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-foreground transition-colors hover:text-[var(--cta-bg)]"
                      >
                        {item.title}
                      </button>
                      <span className="shrink-0 rounded border border-[var(--signal)]/30 bg-[var(--signal)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--signal)]">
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
              meta={topics.length > 0 ? "pick a topic for a quick summary" : undefined}
            />

            {topics.length > 0 ? (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {topics.map((topic) => {
                  const active = selectedSlug === topic.slug;
                  const meta = STATUS_META[topic.vitality];
                  return (
                    <button
                      key={topic.nodeId}
                      type="button"
                      onClick={() => toggleTopicBrief(topic.slug)}
                      aria-expanded={active}
                      className={`flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-left transition-colors ${
                        active
                          ? "border-[var(--cta-bg)]/60 bg-card text-foreground"
                          : "border-border/80 bg-card/35 text-foreground/90 hover:border-foreground/25 hover:bg-card"
                      }`}
                    >
                      <span className={`size-1.5 shrink-0 rounded-full ${meta.dotClass}`} aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                        {topic.title}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {topic.nodeCount} {topic.nodeCount === 1 ? "note" : "notes"}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="mt-3 rounded-lg border border-dashed bg-card/40 px-4 py-5 text-[13px] leading-relaxed text-muted-foreground">
                Save a few connected memories and clean, one-glance topic digests appear here automatically.
              </p>
            )}

            {selectedSlug ? (
              <TopicDigestCard
                brief={brief}
                loading={briefLoading}
                error={briefError}
                selectedSlug={selectedSlug}
                onClose={closeTopicBrief}
                topicCopied={copiedKey === `topic-${selectedSlug}`}
                onFixTopic={(currentBrief) =>
                  void triggerClaudePrompt(
                    `topic-${currentBrief.slug}`,
                    buildCuratePrompt({
                      scope,
                      issueCount,
                      topicTitle: currentBrief.title,
                      topicSlug: currentBrief.slug,
                    }),
                    `Copied prompt for "${currentBrief.title}" — paste in Claude Code`,
                  )
                }
                onOpenGraph={onOpenGraph}
              />
            ) : null}
          </section>
        </div>

        {/* Right column (2/5): Team leaderboard OR Connected agents + Claude Power-Up */}
        <div className="border-t py-6 xl:col-span-2 xl:border-l xl:border-t-0 xl:pl-8">
          <LeaderboardPanel
            scope={scope}
            entries={leaderboard}
            onOpenAgents={onOpenAgents}
          />
        </div>
      </div>

      {/* Lower fold (2 columns, zero clutter): Activity + Most used on left, Recent activity on right */}
      <div className="grid xl:grid-cols-5">
        <div className="flex min-w-0 flex-col gap-6 py-6 xl:col-span-3 xl:pr-8">
          <section aria-label="Memory activity">
            <SectionHeader title="Memory activity" meta="saved over time" />
            <div className="mt-4">
              <WritesChart stats={stats} />
            </div>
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
                        onClick={() => toggleTopicBrief(row.slug)}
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

        <div className="flex min-w-0 flex-col justify-between border-t py-6 xl:col-span-2 xl:border-l xl:border-t-0 xl:pl-8">
          <section aria-label="Recent activity">
            <SectionHeader title="Recent activity" meta="latest updates" />
            <div className="mt-3">
              <RecentActivity stats={stats} limit={6} />
            </div>
          </section>

          {onOpenUsage ? (
            <div className="mt-6 border-t pt-4">
              <button
                type="button"
                onClick={onOpenUsage}
                className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground transition-colors hover:text-foreground"
              >
                View usage & plan
                <ArrowRight className="size-3.5" aria-hidden />
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
