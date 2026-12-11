import { useEffect, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { StatTile } from "@/components/StatTile";
import { BarList } from "@/components/BarList";
import { WritesChart } from "@/components/WritesChart";
import { ActivityHeatmap } from "@/components/ActivityHeatmap";
import { RecentActivity } from "@/components/RecentActivity";
import { HealthCard } from "@/components/HealthCard";
import { renderDocument } from "@/lib/markdown";
import { typeColor, OTHER_LIGHT, OTHER_DARK, formatWhen } from "@/lib/viz";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { Theme } from "@astryxdesign/core/theme";
import { gothicTheme } from "@/themes/gothic";
import {
  fetchBriefing,
  fetchTopicBrief,
  type MorningBriefing,
  type NodeType,
  type Scope,
  type Stats,
  type TopicBrief,
  type VitalityAttentionKind,
  type VitalityState,
} from "@/lib/api";

type OverviewScope = Exclude<Scope, "all">;

export function Overview({ stats, dark, scope = "mine", onScopeChange }: {
  stats: Stats | null;
  dark: boolean;
  scope?: OverviewScope;
  /** Set only for team members; without it the scope control is hidden. */
  onScopeChange?: (scope: OverviewScope) => void;
}) {
  return (
    <div className="flex flex-col">
      {onScopeChange ? (
        <div className="pb-6">
          <Theme theme={gothicTheme} mode={dark ? "dark" : "light"}>
            <ToggleButtonGroup label="Whose memories" type="single" size="sm" value={scope}
              onChange={(value) => { if (value === "mine" || value === "team") onScopeChange(value); }}>
              <ToggleButton value="mine" label="Mine" />
              <ToggleButton value="team" label="Team" />
            </ToggleButtonGroup>
          </Theme>
        </div>
      ) : null}
      {stats && stats.totals.nodes === 0 && scope === "team" ? (
        <div role="status" className="flex flex-col items-center gap-2 border-y px-6 py-28 text-center">
          <h2 className="text-[17px] font-medium">No team memories yet</h2>
          <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
            Tell your agent to save a memory to the team, or ask it which of your memories to share.
          </p>
        </div>
      ) : (
        <OverviewBody stats={stats} dark={dark} scope={scope} />
      )}
    </div>
  );
}

// Editorial layout: open sections separated by hairlines, not boxed cards.
function Section({ title, meta, children, className = "" }: {
  title: string;
  meta?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={`flex min-w-0 flex-col py-6 ${className}`}>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {meta ? <span className="font-mono text-[11px] text-muted-foreground">{meta}</span> : null}
      </div>
      <div className="mt-5 min-h-0 flex-1">{children}</div>
    </section>
  );
}

const VITALITY_META: Record<
  VitalityState,
  { label: string; dotClass: string; textClass: string }
> = {
  thriving: {
    label: "Thriving",
    dotClass: "bg-[var(--cta-bg)]",
    textClass: "text-foreground",
  },
  steady: {
    label: "Steady",
    dotClass: "bg-muted-foreground/50",
    textClass: "text-muted-foreground",
  },
  fading: {
    label: "Fading",
    dotClass: "bg-[var(--signal)]",
    textClass: "text-muted-foreground",
  },
  contested: {
    label: "Contested",
    dotClass: "bg-[var(--signal)]",
    textClass: "text-foreground",
  },
  superseded: {
    label: "Superseded",
    dotClass: "bg-[var(--signal)]/70",
    textClass: "line-through text-muted-foreground",
  },
};

const ATTENTION_LABEL: Record<VitalityAttentionKind, string> = {
  contradiction: "Contradiction",
  revived_supersession: "Revised after superseded",
  duplicate: "Possible duplicate",
  weak_evidence: "Weak citation",
  fading_hub: "Fading hub",
  missing_evidence: "Missing evidence",
};

function MorningBriefingSection({
  stats,
  scope,
}: {
  stats: Stats;
  scope: OverviewScope;
}) {
  const [briefing, setBriefing] = useState<MorningBriefing | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [brief, setBrief] = useState<TopicBrief | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSelectedSlug(null);
    setBrief(null);
    setBriefError(null);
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
  }, [scope, stats.totals.nodes, stats.totals.events]);

  const openTopicBrief = (slug: string) => {
    if (selectedSlug === slug && brief) {
      setSelectedSlug(null);
      setBrief(null);
      setBriefError(null);
      return;
    }
    setSelectedSlug(slug);
    setBriefLoading(true);
    setBriefError(null);
    void fetchTopicBrief(slug, scope)
      .then((result) => {
        setBrief(result);
      })
      .catch((cause) => {
        setBrief(null);
        setBriefError(cause instanceof Error ? cause.message : "Could not load topic brief.");
      })
      .finally(() => {
        setBriefLoading(false);
      });
  };

  if (!briefing) return null;

  const activityChips: string[] = [];
  if (briefing.activity.newMemories > 0) activityChips.push(`${briefing.activity.newMemories} new`);
  if (briefing.activity.updatedMemories > 0) activityChips.push(`${briefing.activity.updatedMemories} updated`);
  if (briefing.activity.newSources > 0) activityChips.push(`${briefing.activity.newSources} sources`);
  if (briefing.activity.supersessions > 0) activityChips.push(`${briefing.activity.supersessions} superseded`);
  if (briefing.activity.recalls > 0) activityChips.push(`${briefing.activity.recalls} recalled`);

  const windowMeta =
    briefing.windowHours <= 24 ? "last 24h" : `last ${Math.round(briefing.windowHours / 24)}d`;

  const vitalityOrder: VitalityState[] = ["thriving", "steady", "fading", "contested", "superseded"];
  const hasDetails = briefing.attention.length > 0 || briefing.topics.length > 0;

  return (
    <section aria-label="Morning briefing" className="border-t py-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-foreground">Morning briefing</h2>
        <span className="font-mono tnum text-[11px] text-muted-foreground">
          {windowMeta}
          {activityChips.length > 0 ? ` · ${activityChips.join(" · ")}` : ""}
        </span>
      </div>

      <p className="mt-3 max-w-3xl font-display text-[20px] font-medium leading-snug tracking-[-0.025em] text-foreground">
        {briefing.headline}
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {vitalityOrder.map((state) => {
          const count = briefing.vitality[state];
          const meta = VITALITY_META[state];
          return (
            <span
              key={state}
              className="inline-flex items-center gap-2 rounded-md border border-border/80 px-2.5 py-1 text-xs"
            >
              <span className={`size-1.5 shrink-0 rounded-full ${meta.dotClass}`} aria-hidden />
              <span className={meta.textClass}>{meta.label}</span>
              <span className="font-mono tnum text-[11px] text-muted-foreground">{count}</span>
            </span>
          );
        })}
      </div>

      {hasDetails ? (
        <div className="mt-6 grid gap-6 border-t pt-5 xl:grid-cols-5">
          <div className="xl:col-span-2 xl:pr-6">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">Needs attention</h3>
              <span className="font-mono tnum text-[11px] text-muted-foreground">
                {briefing.attention.length}
              </span>
            </div>
            {briefing.attention.length > 0 ? (
              <ul className="mt-3 divide-y divide-border/70">
                {briefing.attention.map((item) => {
                  const active = selectedSlug === item.slug;
                  return (
                    <li key={`${item.nodeId}-${item.kind}`}>
                      <button
                        type="button"
                        onClick={() => openTopicBrief(item.slug)}
                        aria-expanded={active}
                        className={`flex w-full flex-col gap-1 py-2.5 text-left transition-colors hover:text-foreground ${
                          active ? "text-foreground" : ""
                        }`}
                      >
                        <span className="flex items-center gap-2 text-[13px] font-medium text-foreground">
                          <span className="size-1.5 shrink-0 rounded-full bg-[var(--signal)]" aria-hidden />
                          <span className="truncate">{item.title}</span>
                          <span className="ml-auto shrink-0 font-mono text-[10px] uppercase tracking-[0.06em] text-[var(--signal)]">
                            {ATTENTION_LABEL[item.kind]}
                          </span>
                        </span>
                        <span className="line-clamp-2 pl-3.5 text-xs leading-relaxed text-muted-foreground">
                          {item.message}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                No contradictions, weak citations, or fading hubs right now.
              </p>
            )}
          </div>

          <div className="border-t pt-5 xl:col-span-3 xl:border-l xl:border-t-0 xl:pl-6 xl:pt-0">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">Living topic briefs</h3>
              <span className="font-mono text-[11px] text-muted-foreground">
                click a hub to read
              </span>
            </div>
            {briefing.topics.length > 0 ? (
              <div className="mt-3 grid gap-x-6 gap-y-1 sm:grid-cols-2">
                {briefing.topics.map((topic) => {
                  const active = selectedSlug === topic.slug;
                  const meta = VITALITY_META[topic.vitality];
                  return (
                    <button
                      key={topic.nodeId}
                      type="button"
                      onClick={() => openTopicBrief(topic.slug)}
                      aria-expanded={active}
                      className={`flex items-center gap-2.5 border-b border-border/60 py-2.5 text-left transition-colors ${
                        active ? "text-foreground" : "text-foreground/90 hover:text-foreground"
                      }`}
                    >
                      <span className={`size-1.5 shrink-0 rounded-full ${meta.dotClass}`} aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                        {topic.title}
                      </span>
                      <span className="shrink-0 font-mono tnum text-[11px] text-muted-foreground">
                        {topic.nodeCount} {topic.nodeCount === 1 ? "note" : "notes"}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                Connect notes to topic hubs to compile living briefs automatically.
              </p>
            )}
          </div>
        </div>
      ) : null}

      {selectedSlug ? (
        <div className="mt-5 border-t border-border pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                className={`size-1.5 rounded-full ${
                  brief ? VITALITY_META[brief.vitality].dotClass : "bg-muted-foreground/50"
                }`}
                aria-hidden
              />
              <span className="text-xs font-medium text-foreground">
                {brief ? brief.title : selectedSlug}
              </span>
              {brief ? (
                <span className="font-mono text-[11px] text-muted-foreground">
                  · {brief.vitalityReason} · {brief.cached ? "cached" : "freshly compiled"}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => {
                setSelectedSlug(null);
                setBrief(null);
                setBriefError(null);
              }}
              className="font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground transition-colors hover:text-foreground"
            >
              Close
            </button>
          </div>
          {briefLoading ? (
            <div className="mt-3 flex flex-col gap-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-4/5" />
            </div>
          ) : briefError ? (
            <p className="mt-3 text-xs text-muted-foreground">{briefError}</p>
          ) : brief ? (
            <div
              className="doc-prose mt-4 max-w-3xl"
              dangerouslySetInnerHTML={{ __html: renderDocument(brief.markdown) }}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function OverviewBody({ stats, dark, scope }: { stats: Stats | null; dark: boolean; scope: OverviewScope }) {
  if (!stats) {
    return (
      <div className="flex flex-col gap-8 pt-4">
        <div className="grid gap-6 border-y py-6 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-20" />
          ))}
        </div>
        {Array.from({ length: 3 }, (_, index) => (
          <Skeleton key={index} className="h-56" />
        ))}
      </div>
    );
  }

  const neutral = dark ? OTHER_DARK : OTHER_LIGHT;
  const composition = stats.nodeTypes.map((row) => ({
    label: row.key,
    value: row.count,
    color: typeColor(row.key as NodeType, dark),
  }));
  const predicates = stats.predicates.slice(0, 8).map((row) => ({ label: row.key, value: row.count }));
  const recalled = stats.topAccessed.slice(0, 8).map((row) => ({
    label: row.title,
    value: row.accessCount,
    color: typeColor(row.type, dark),
    hint: `${row.title} — recalled ${row.accessCount}x${row.lastAccessedAt ? `, last ${formatWhen(row.lastAccessedAt)}` : ""}`,
  }));

  return (
    <div className="flex flex-col">
      <MorningBriefingSection stats={stats} scope={scope} />

      {/* KPI strip: numbers separated by hairlines, no boxes */}
      <div className="grid border-y sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          label="Memories"
          value={stats.totals.nodes}
          meta={`${stats.totals.views} saved view${stats.totals.views === 1 ? "" : "s"}`}
          className="py-6 pr-6 sm:border-r"
        />
        <StatTile
          label="Active beliefs"
          value={stats.totals.edges}
          meta="edges currently held true"
          className="border-t py-6 sm:border-t-0 sm:pl-6 xl:border-r xl:pr-6"
        />
        <StatTile
          label="Sources ingested"
          value={stats.totals.ingests}
          meta="evidence-backed documents"
          className="border-t py-6 pr-6 sm:border-r xl:border-t-0 xl:pl-6"
        />
        <StatTile
          label="Recalls"
          value={stats.totals.totalRecalls}
          meta="reads strengthen activation"
          className="border-t py-6 sm:pl-6 xl:border-t-0"
        />
      </div>

      <div className="grid xl:grid-cols-5">
        <Section title="Memory timeline" meta="memories per day" className="xl:col-span-3 xl:pr-8">
          <WritesChart stats={stats} />
        </Section>
        <Section title="Write cadence" meta="writes, last 16 weeks" className="border-t xl:col-span-2 xl:border-l xl:border-t-0 xl:pl-8">
          <ActivityHeatmap stats={stats} dark={dark} />
        </Section>
      </div>

      <div className="grid border-t xl:grid-cols-3">
        <Section title="Composition" meta={`${stats.totals.nodes} nodes`} className="xl:pr-8">
          <BarList rows={composition} neutralColor={neutral} />
        </Section>
        <Section title="Most recalled" meta="by access count" className="border-t xl:border-l xl:border-t-0 xl:px-8">
          {recalled.length > 0 ? (
            <BarList rows={recalled} neutralColor={neutral} />
          ) : (
            <p className="text-sm leading-relaxed text-muted-foreground">
              No recalls recorded yet. Once agents call recall or read, the most
              retrieved memories surface here.
            </p>
          )}
        </Section>
        <Section title="Relationship types" meta={`${stats.totals.edges} edges`} className="border-t xl:border-l xl:border-t-0 xl:pl-8">
          <BarList rows={predicates} neutralColor={neutral} />
        </Section>
      </div>

      <div className="grid border-t xl:grid-cols-5">
        <Section title="Recent activity" meta="event log" className="xl:col-span-3 xl:pr-8">
          <RecentActivity stats={stats} />
        </Section>
        <Section title="Graph health" meta="lint" className="border-t xl:col-span-2 xl:border-l xl:border-t-0 xl:pl-8">
          <HealthCard stats={stats} />
        </Section>
      </div>
    </div>
  );
}
