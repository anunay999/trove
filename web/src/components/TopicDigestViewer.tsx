import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  GitFork,
  History,
  Layers,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { CitedSummary } from "@/components/bencho/CitedSummary";
import { MiniBlastRadius } from "@/components/bencho/MiniBlastRadius";
import { playGlint, playTick } from "@/components/bencho/sounds";
import { plainText, renderDocument } from "@/lib/markdown";
import { formatWhen } from "@/lib/viz";
import type { TopicBrief, VitalityState } from "@/lib/api";

export interface TopicDigestViewerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  topics: Array<{
    nodeId: string;
    slug: string;
    title: string;
    type: string;
    nodeCount: number;
    vitality: string;
    updatedAt: string;
  }>;
  selectedSlug: string | null;
  onSelectSlug: (slug: string) => void;
  brief: TopicBrief | null;
  loading: boolean;
  error: string | null;
  onExploreInGraph: (nodeId: string) => void;
}

type LensMode = "brief" | "markdown";
type MarkdownSubView = "rendered" | "raw";

const VITALITY_META: Record<
  VitalityState,
  {
    label: string;
    tone: "emerald" | "neutral" | "amber";
    badgeClass: string;
  }
> = {
  thriving: {
    label: "Active",
    tone: "emerald",
    badgeClass:
      "border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 text-[var(--cta-bg)]",
  },
  steady: {
    label: "Steady",
    tone: "neutral",
    badgeClass: "border-border bg-secondary/70 text-foreground/90",
  },
  fading: {
    label: "Going stale",
    tone: "amber",
    badgeClass:
      "border-[var(--signal)]/35 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
  contested: {
    label: "Needs review",
    tone: "amber",
    badgeClass:
      "border-[var(--signal)]/35 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
  superseded: {
    label: "Replaced",
    tone: "amber",
    badgeClass:
      "border-[var(--signal)]/35 bg-[var(--signal)]/10 text-[var(--signal)]",
  },
};

const ISSUE_KIND_LABELS: Record<string, string> = {
  contradiction: "Conflict",
  revived_supersession: "Replaced",
  duplicate: "Duplicate",
  weak_evidence: "Weak source",
  fading_hub: "Going stale",
  missing_evidence: "No source",
  open_question: "Open question",
};

function getVitalityMeta(vitality: string | undefined) {
  if (vitality && vitality in VITALITY_META) {
    return VITALITY_META[vitality as VitalityState];
  }
  return VITALITY_META.steady;
}

function isAmberVitality(vitality: string | undefined): boolean {
  return (
    vitality === "fading" ||
    vitality === "contested" ||
    vitality === "superseded"
  );
}

function normalizeVitalityPct(score: number): number {
  if (!Number.isFinite(score)) return 0;
  const pct = score <= 1 ? score * 100 : score;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function formatPredicate(predicate: string): string {
  return predicate.replace(/[_-]+/g, " ").trim();
}

function formatIssueKind(kind: string): string {
  if (kind in ISSUE_KIND_LABELS) return ISSUE_KIND_LABELS[kind];
  const cleaned = kind.replace(/[_-]+/g, " ").trim();
  return cleaned ? cleaned[0].toUpperCase() + cleaned.slice(1) : "Needs review";
}

function isSafeHttpUrl(uri: string | null | undefined): uri is string {
  if (!uri) return false;
  return /^https?:\/\//i.test(uri.trim());
}

function getMcpUrls(): { mcpUrl: string; skillUrl: string } {
  if (typeof window === "undefined") {
    return {
      mcpUrl: "https://trove.sh/mcp",
      skillUrl: "https://trove.sh/skills/trove-curate.md",
    };
  }
  const baseHost = window.location.host.replace(/^app\./, "");
  const origin = `${window.location.protocol}//${baseHost}`;
  return {
    mcpUrl: `${origin}/mcp`,
    skillUrl: `${origin}/skills/trove-curate.md`,
  };
}

function buildTopicCuratePrompt(brief: TopicBrief): string {
  const { mcpUrl, skillUrl } = getMcpUrls();
  return (
    `Review and tidy the "${brief.title}" topic (${brief.slug}) in my Trove memory (${mcpUrl}).\n\n` +
    `Run /mcp__trove__trove-curate (or follow ${skillUrl}) to resolve open issues, link supporting sources, and keep the digest current.`
  );
}

function buildQuestionCuratePrompt(
  topicTitle: string,
  question: { title: string; kind: string; message: string },
): string {
  const { mcpUrl, skillUrl } = getMcpUrls();
  const tag = formatIssueKind(question.kind);
  return (
    `Fix the "${question.title}" note (${tag}) under topic "${topicTitle}" in my Trove memory (${mcpUrl}).\n` +
    `Details: ${question.message}\n\n` +
    `Run /mcp__trove__trove-curate (or follow ${skillUrl}) to resolve conflicts, link missing sources, and retire outdated duplicates cleanly.`
  );
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function VitalityRadialGauge({
  score,
  vitality,
  reason,
}: {
  score: number;
  vitality: VitalityState;
  reason: string;
}) {
  const pct = normalizeVitalityPct(score);
  const meta = getVitalityMeta(vitality);
  const size = 46;
  const strokeWidth = 3.2;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (pct / 100) * circumference;

  const strokeColor =
    meta.tone === "amber" ? "var(--signal)" : "var(--cta-bg)";

  return (
    <div
      className="group relative flex shrink-0 items-center"
      title={
        reason
          ? `Health: ${meta.label} (${pct}%) — ${reason}`
          : `Health: ${meta.label} (${pct}%)`
      }
    >
      <div className="relative flex size-[46px] items-center justify-center">
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="-rotate-90"
          aria-hidden
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--border)"
            strokeWidth={strokeWidth}
          />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={strokeColor}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            className="transition-[stroke-dashoffset] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]"
          />
        </svg>
        <span
          className={`absolute font-mono text-[11.5px] font-semibold tracking-tight tabular-nums ${
            meta.tone === "amber"
              ? "text-[var(--signal)]"
              : "text-foreground"
          }`}
        >
          {pct}
        </span>
      </div>
    </div>
  );
}

function DigestSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      {/* Left main stage skeleton (~65%) */}
      <div className="flex-1 space-y-6 overflow-y-auto p-5 lg:w-[65%] lg:p-6">
        <div className="rounded-lg border border-border border-t-2 border-t-[var(--cta-bg)]/30 bg-card/70 p-5">
          <div className="flex items-center justify-between gap-3">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-3.5 w-44" />
          </div>
          <div className="mt-4 space-y-2.5">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-11/12" />
            <Skeleton className="h-4 w-3/4" />
          </div>
        </div>

        <div className="space-y-3">
          <Skeleton className="h-4 w-28" />
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <div
                key={i}
                className="rounded-lg border border-border bg-card/60 p-4 space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-4 w-16" />
                </div>
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-3.5 w-full" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Right inspector rail skeleton (~35%) */}
      <div className="w-full space-y-5 border-t border-border bg-card/25 p-5 lg:w-[35%] lg:border-t-0 lg:border-l">
        <div className="space-y-2.5">
          <Skeleton className="h-3.5 w-32" />
          <Skeleton className="h-56 w-full rounded-lg" />
        </div>
        <div className="grid grid-cols-2 gap-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-16 rounded-lg" />
          ))}
        </div>
        <div className="space-y-2">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-20 w-full rounded-lg" />
          <Skeleton className="h-20 w-full rounded-lg" />
        </div>
      </div>
    </div>
  );
}

const EMPTY_EXPANDED: Record<string, boolean> = {};

export function TopicDigestViewer({
  open,
  onOpenChange,
  topics,
  selectedSlug,
  onSelectSlug,
  brief,
  loading,
  error,
  onExploreInGraph,
}: TopicDigestViewerProps) {
  const [lensState, setLensState] = useState<{
    slug: string | null;
    mode: LensMode;
  }>({ slug: selectedSlug, mode: "brief" });
  const [markdownSubView, setMarkdownSubView] =
    useState<MarkdownSubView>("rendered");
  const [nodeSelection, setNodeSelection] = useState<{
    slug: string | null;
    nodeId: string | null;
  }>({ slug: selectedSlug, nodeId: null });
  const [hoverNode, setHoverNode] = useState<{
    slug: string | null;
    nodeId: string | null;
  }>({ slug: selectedSlug, nodeId: null });
  const [citationSelection, setCitationSelection] = useState<{
    slug: string | null;
    sourceId: string | null;
  }>({ slug: selectedSlug, sourceId: null });
  const [expandedState, setExpandedState] = useState<{
    slug: string | null;
    map: Record<string, boolean>;
  }>({ slug: selectedSlug, map: {} });
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const lens: LensMode =
    lensState.slug === selectedSlug ? lensState.mode : "brief";
  const selectedNodeId =
    nodeSelection.slug === selectedSlug ? nodeSelection.nodeId : null;
  const hoveredNodeId =
    hoverNode.slug === selectedSlug ? hoverNode.nodeId : null;
  const activeCitationId =
    citationSelection.slug === selectedSlug ? citationSelection.sourceId : null;
  const expandedSources =
    expandedState.slug === selectedSlug ? expandedState.map : EMPTY_EXPANDED;

  const setLens = useCallback(
    (mode: LensMode) => {
      setLensState({ slug: selectedSlug, mode });
    },
    [selectedSlug],
  );

  const setSelectedNodeId = useCallback(
    (updater: string | null | ((cur: string | null) => string | null)) => {
      setNodeSelection((prev) => {
        const current = prev.slug === selectedSlug ? prev.nodeId : null;
        const next =
          typeof updater === "function" ? updater(current) : updater;
        return { slug: selectedSlug, nodeId: next };
      });
    },
    [selectedSlug],
  );

  const setHoveredNodeId = useCallback(
    (updater: string | null | ((cur: string | null) => string | null)) => {
      setHoverNode((prev) => {
        const current = prev.slug === selectedSlug ? prev.nodeId : null;
        const next =
          typeof updater === "function" ? updater(current) : updater;
        return { slug: selectedSlug, nodeId: next };
      });
    },
    [selectedSlug],
  );

  const setActiveCitationId = useCallback(
    (updater: string | null | ((cur: string | null) => string | null)) => {
      setCitationSelection((prev) => {
        const current = prev.slug === selectedSlug ? prev.sourceId : null;
        const next =
          typeof updater === "function" ? updater(current) : updater;
        return { slug: selectedSlug, sourceId: next };
      });
    },
    [selectedSlug],
  );

  const toggleSourceExpanded = useCallback(
    (sourceId: string, forceValue?: boolean) => {
      setExpandedState((prev) => {
        const base = prev.slug === selectedSlug ? prev.map : {};
        const nextVal =
          forceValue !== undefined ? forceValue : !base[sourceId];
        return {
          slug: selectedSlug,
          map: { ...base, [sourceId]: nextVal },
        };
      });
    },
    [selectedSlug],
  );

  const beliefCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const sourceCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const copyTimerRef = useRef<number | null>(null);

  const currentTopicIndex = useMemo(() => {
    if (!selectedSlug) return -1;
    return topics.findIndex((t) => t.slug === selectedSlug);
  }, [topics, selectedSlug]);

  const activeTopicMeta = useMemo(() => {
    if (currentTopicIndex >= 0) return topics[currentTopicIndex];
    return null;
  }, [topics, currentTopicIndex]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const stepTopic = useCallback(
    (delta: -1 | 1) => {
      if (topics.length <= 1) return;
      const baseIndex = currentTopicIndex >= 0 ? currentTopicIndex : 0;
      const nextIndex = (baseIndex + delta + topics.length) % topics.length;
      const nextTopic = topics[nextIndex];
      if (nextTopic && nextTopic.slug !== selectedSlug) {
        playTick(0.4);
        onSelectSlug(nextTopic.slug);
      }
    },
    [topics, currentTopicIndex, selectedSlug, onSelectSlug],
  );

  // Keyboard navigation: Left / Right arrows switch topics while open.
  useEffect(() => {
    if (!open || topics.length <= 1) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        stepTopic(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        stepTopic(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, topics.length, stepTopic]);

  const markCopied = useCallback((id: string) => {
    setCopiedId(id);
    playGlint(0.45);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 2000);
  }, []);

  const handleCopyPrompt = useCallback(
    async (id: string, prompt: string) => {
      if (await copyToClipboard(prompt)) {
        markCopied(id);
      }
    },
    [markCopied],
  );

  const handleExploreNode = useCallback(
    (nodeId: string) => {
      onOpenChange(false);
      onExploreInGraph(nodeId);
    },
    [onOpenChange, onExploreInGraph],
  );

  // Sync citation selection between CitedSummary and Evidence & Provenance Dock.
  const handleSelectCitation = useCallback(
    (sourceId: string | null) => {
      setActiveCitationId(sourceId);
      if (sourceId) {
        toggleSourceExpanded(sourceId, true);
        const el = sourceCardRefs.current.get(sourceId);
        el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    },
    [setActiveCitationId, toggleSourceExpanded],
  );

  // Sync node selection from MiniBlastRadius to Belief Cards / Sources Dock.
  const handleBlastSelectNode = useCallback(
    (nodeId: string | null) => {
      setSelectedNodeId(nodeId);
      if (!nodeId || !brief) return;

      const matchingSource = brief.citations.find(
        (c) => c.sourceId === nodeId,
      );
      if (matchingSource) {
        handleSelectCitation(matchingSource.sourceId);
        return;
      }

      const beliefEl = beliefCardRefs.current.get(nodeId);
      if (beliefEl) {
        if (lens !== "brief") setLens("brief");
        beliefEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    },
    [brief, handleSelectCitation, lens, setLens, setSelectedNodeId],
  );

  const digestCurrentMap = useMemo(() => {
    const map = new Map<string, { takeaway: string; cited: boolean }>();
    if (!brief?.digest?.current) return map;
    for (const item of brief.digest.current) {
      map.set(item.nodeId, { takeaway: item.takeaway, cited: item.cited });
    }
    return map;
  }, [brief]);

  const summaryText = useMemo(() => {
    if (!brief) return "";
    if (brief.digest?.tldr?.trim()) return plainText(brief.digest.tldr);
    if (brief.activeBeliefs.length > 0) {
      return `Covers ${brief.activeBeliefs
        .slice(0, 3)
        .map((b) => b.title)
        .join(", ")}.`;
    }
    return "No active notes connected to this topic yet.";
  }, [brief]);

  const citedSummaryCitations = useMemo(() => {
    if (!brief) return [];
    return brief.citations.map((c) => ({
      sourceId: c.sourceId,
      title: c.title,
      kind: c.kind,
      uri: c.uri,
      excerpt: c.excerpt,
    }));
  }, [brief]);

  const evolutionItems = useMemo(() => {
    if (!brief) return [];
    if (brief.supersededBeliefs.length > 0) {
      return brief.supersededBeliefs.map((item) => ({
        key: item.nodeId,
        nodeId: item.nodeId,
        title: item.title,
        summary: item.summary ? plainText(item.summary) : null,
        predicate: item.predicate,
        updatedAt: item.updatedAt,
        replacedByTitle: item.supersededBy?.title ?? null,
        replacedByNodeId: item.supersededBy?.nodeId ?? null,
      }));
    }
    if (brief.digest?.changed?.length) {
      return brief.digest.changed.map((item, idx) => ({
        key: `changed-${idx}-${item.title}`,
        nodeId: null as string | null,
        title: item.title,
        summary: null as string | null,
        predicate: null as string | null,
        updatedAt: null as string | null,
        replacedByTitle: item.replacedBy ?? null,
        replacedByNodeId: null as string | null,
      }));
    }
    return [];
  }, [brief]);

  const reviewItems = useMemo(() => {
    if (!brief) return [];
    if (brief.openQuestions.length > 0) {
      return brief.openQuestions.map((q) => ({
        key: `${q.nodeId}-${q.kind}`,
        nodeId: q.nodeId,
        title: q.title,
        kind: q.kind,
        message: q.message,
      }));
    }
    if (brief.digest?.issues?.length) {
      return brief.digest.issues.map((issue, idx) => ({
        key: `issue-${idx}-${issue.title}`,
        nodeId: null as string | null,
        title: issue.title,
        kind: issue.label,
        message: `${issue.label} flagged for this topic.`,
      }));
    }
    return [];
  }, [brief]);

  const verifiedBeliefCount = useMemo(() => {
    if (!brief) return 0;
    let count = 0;
    for (const item of brief.activeBeliefs) {
      if (digestCurrentMap.get(item.nodeId)?.cited) count += 1;
    }
    return count;
  }, [brief, digestCurrentMap]);

  const briefMarkdown = brief?.markdown ?? "";
  const renderedMarkdownHtml = useMemo(() => {
    if (!briefMarkdown) return "";
    return renderDocument(briefMarkdown);
  }, [briefMarkdown]);

  const effectiveNodeId = hoveredNodeId ?? selectedNodeId;
  const headerTitle =
    brief?.title ?? activeTopicMeta?.title ?? selectedSlug ?? "Topic digest";
  const headerType = brief?.type ?? activeTopicMeta?.type ?? "topic";
  const headerVitality = (brief?.vitality ??
    activeTopicMeta?.vitality ??
    "steady") as VitalityState;
  const headerStatus = getVitalityMeta(headerVitality);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="bg-black/65 supports-backdrop-filter:backdrop-blur-sm" />
        <DialogPrimitive.Content
          data-slot="topic-digest-viewer"
          aria-describedby="topic-digest-description"
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[88vh] h-[88vh] w-[94vw] max-w-5xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border bg-background/95 text-foreground shadow-2xl shadow-black/60 backdrop-blur-xl outline-none duration-150 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-[0.98] data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-[0.98]"
        >
          <DialogDescription id="topic-digest-description" className="sr-only">
            Topic memory digest showing live beliefs, belief evolution history,
            needs-review alerts, neighborhood map, and linked source provenance.
          </DialogDescription>

          {/* Top Command Header */}
          <header className="shrink-0 border-b border-border bg-card/70">
            {/* Row 1: Topic-switcher pill strip + keyboard nav + close */}
            <div className="flex items-center justify-between gap-3 border-b border-border/70 px-4 py-2 lg:px-5">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {topics.length > 1 ? (
                  <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-background/80 p-0.5">
                    <button
                      type="button"
                      onClick={() => stepTopic(-1)}
                      aria-label="Previous topic"
                      title="Previous topic (←)"
                      className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                    >
                      <ChevronLeft className="size-3.5" aria-hidden />
                    </button>
                    <button
                      type="button"
                      onClick={() => stepTopic(1)}
                      aria-label="Next topic"
                      title="Next topic (→)"
                      className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                    >
                      <ChevronRight className="size-3.5" aria-hidden />
                    </button>
                  </div>
                ) : null}

                <div
                  role="tablist"
                  aria-label="Topics"
                  className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {topics.map((topic) => {
                    const isActive = topic.slug === selectedSlug;
                    const amber = isAmberVitality(topic.vitality);
                    return (
                      <button
                        key={topic.slug}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        onClick={() => {
                          if (topic.slug !== selectedSlug) {
                            playTick(0.4);
                            onSelectSlug(topic.slug);
                          }
                        }}
                        className={`relative inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] transition-colors ${
                          isActive
                            ? "border-[var(--cta-bg)]/45 bg-[var(--cta-bg)]/10 font-medium text-foreground"
                            : amber
                              ? "border-[var(--signal)]/25 bg-background/60 text-muted-foreground hover:border-[var(--signal)]/50 hover:text-foreground"
                              : "border-border/80 bg-background/50 text-muted-foreground hover:border-border hover:bg-secondary/60 hover:text-foreground"
                        }`}
                      >
                        <span className="max-w-40 truncate">{topic.title}</span>
                        <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                          {topic.nodeCount}
                        </span>
                        {isActive ? (
                          <span
                            aria-hidden
                            className="pointer-events-none absolute right-2 bottom-0 left-2 h-[1.5px] bg-[var(--cta-bg)]"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {topics.length > 1 ? (
                  <span className="hidden items-center gap-1 font-mono text-[10.5px] text-muted-foreground sm:inline-flex">
                    <kbd className="rounded border border-border bg-background px-1 py-0.5 text-[10px]">
                      ←
                    </kbd>
                    <kbd className="rounded border border-border bg-background px-1 py-0.5 text-[10px]">
                      →
                    </kbd>
                  </span>
                ) : null}
                <DialogClose asChild>
                  <button
                    type="button"
                    aria-label="Close topic digest"
                    className="inline-flex size-7 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors hover:border-border hover:bg-secondary hover:text-foreground"
                  >
                    <X className="size-4" aria-hidden />
                  </button>
                </DialogClose>
              </div>
            </div>

            {/* Row 2: Title, Health Gauge, Lens Switcher, Actions */}
            <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 lg:px-6">
              <div className="flex min-w-0 items-center gap-3.5">
                {brief ? (
                  <VitalityRadialGauge
                    score={brief.vitalityScore}
                    vitality={brief.vitality}
                    reason={brief.vitalityReason}
                  />
                ) : (
                  <Skeleton className="size-[46px] shrink-0 rounded-full" />
                )}

                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <DialogTitle className="truncate font-display text-[19px] font-medium tracking-[-0.025em] text-foreground">
                      {headerTitle}
                    </DialogTitle>
                    <span className="inline-flex shrink-0 items-center rounded border border-border bg-secondary/75 px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-wider text-muted-foreground">
                      {headerType}
                    </span>
                    <span
                      className={`inline-flex shrink-0 items-center rounded border px-2 py-0.5 text-[11px] font-medium ${headerStatus.badgeClass}`}
                    >
                      {headerStatus.label}
                    </span>
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground">
                    {brief?.vitalityReason ? (
                      <span className="truncate max-w-xs sm:max-w-md">
                        {brief.vitalityReason}
                      </span>
                    ) : null}
                    {brief ? (
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground/85">
                        Updated {formatWhen(brief.updatedAt)} · Compiled{" "}
                        {formatWhen(brief.compiledAt)}
                      </span>
                    ) : activeTopicMeta ? (
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground/85">
                        Updated {formatWhen(activeTopicMeta.updatedAt)}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              {/* Right command bar: Lens switcher + Graph + Fix in Claude */}
              <div className="flex flex-wrap items-center gap-2">
                <div
                  role="tablist"
                  aria-label="Digest view mode"
                  className="inline-flex items-center rounded-md border border-border bg-background/85 p-0.5"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={lens === "brief"}
                    onClick={() => {
                      playTick(0.35);
                      setLens("brief");
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12px] font-medium transition-colors ${
                      lens === "brief"
                        ? "bg-secondary text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Layers className="size-3.5" aria-hidden />
                    Brief
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={lens === "markdown"}
                    disabled={!brief}
                    onClick={() => {
                      playTick(0.35);
                      setLens("markdown");
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-45 ${
                      lens === "markdown"
                        ? "bg-secondary text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <FileText className="size-3.5" aria-hidden />
                    Markdown
                  </button>
                </div>

                {brief ? (
                  <>
                    <button
                      type="button"
                      onClick={() => handleExploreNode(brief.nodeId)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background/80 px-3 text-[12px] font-medium text-foreground transition-colors hover:bg-secondary"
                    >
                      <GitFork className="size-3.5 text-muted-foreground" aria-hidden />
                      Explore in Graph
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyPrompt(
                          "topic-curate",
                          buildTopicCuratePrompt(brief),
                        )
                      }
                      className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--cta-bg)] px-3 text-[12px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90"
                    >
                      {copiedId === "topic-curate" ? (
                        <>
                          <Check className="size-3.5" aria-hidden />
                          Copied prompt
                        </>
                      ) : (
                        <>
                          <Sparkles className="size-3.5" aria-hidden />
                          Fix in Claude
                        </>
                      )}
                    </button>
                  </>
                ) : null}
              </div>
            </div>
          </header>

          {/* Main 2-Pane Split Body */}
          {loading ? (
            <DigestSkeleton />
          ) : error ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <div className="flex size-10 items-center justify-center rounded-lg border border-[var(--signal)]/30 bg-[var(--signal)]/10 text-[var(--signal)]">
                <AlertTriangle className="size-5" aria-hidden />
              </div>
              <div className="max-w-md space-y-1">
                <h3 className="font-display text-[16px] font-medium text-foreground">
                  Could not load topic digest
                </h3>
                <p className="text-[13px] leading-relaxed text-muted-foreground">
                  {error}
                </p>
              </div>
              <div className="mt-1 flex items-center gap-2">
                {selectedSlug ? (
                  <button
                    type="button"
                    onClick={() => onSelectSlug(selectedSlug)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:bg-secondary"
                  >
                    <RefreshCw className="size-3.5" aria-hidden />
                    Retry
                  </button>
                ) : null}
                <DialogClose asChild>
                  <button
                    type="button"
                    className="inline-flex h-8 items-center rounded-md px-3 text-[12.5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                  >
                    Close
                  </button>
                </DialogClose>
              </div>
            </div>
          ) : brief ? (
            <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
              {/* Left Main Stage (~65%, independently scrollable) */}
              <div className="min-h-0 flex-1 overflow-y-auto p-5 lg:w-[65%] lg:p-6">
                {lens === "markdown" ? (
                  <section
                    aria-label="Compiled topic markdown"
                    className="space-y-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/70 px-3.5 py-2.5">
                      <div className="flex items-center gap-2">
                        <BookOpen
                          className="size-3.5 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="font-mono text-[11.5px] text-muted-foreground">
                          Compiled markdown · {brief.slug}.md
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <div className="inline-flex items-center rounded border border-border bg-background p-0.5">
                          <button
                            type="button"
                            onClick={() => setMarkdownSubView("rendered")}
                            className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              markdownSubView === "rendered"
                                ? "bg-secondary text-foreground"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            Formatted
                          </button>
                          <button
                            type="button"
                            onClick={() => setMarkdownSubView("raw")}
                            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              markdownSubView === "raw"
                                ? "bg-secondary text-foreground"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            <Code2 className="size-3" aria-hidden />
                            Raw
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            void handleCopyPrompt(
                              "copy-markdown",
                              brief.markdown,
                            )
                          }
                          className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                        >
                          {copiedId === "copy-markdown" ? (
                            <>
                              <Check
                                className="size-3 text-[var(--cta-bg)]"
                                aria-hidden
                              />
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
                    </div>

                    {markdownSubView === "rendered" ? (
                      <div
                        className="doc-prose rounded-lg border border-border bg-card/50 p-5"
                        dangerouslySetInnerHTML={{
                          __html: renderedMarkdownHtml,
                        }}
                      />
                    ) : (
                      <pre className="overflow-x-auto rounded-lg border border-border bg-card/60 p-4 font-mono text-[12px] leading-relaxed text-foreground/90 whitespace-pre-wrap">
                        {brief.markdown}
                      </pre>
                    )}
                  </section>
                ) : (
                  <div className="space-y-6">
                    {/* 1. Executive Signal Hero */}
                    <section
                      aria-label="Executive summary"
                      className="rounded-lg border border-border border-t-2 border-t-[var(--cta-bg)]/45 bg-card/75 p-5"
                    >
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                          Executive signal
                        </span>
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          <span className="text-foreground">
                            {brief.activeBeliefs.length}
                          </span>{" "}
                          live{" "}
                          {brief.activeBeliefs.length === 1
                            ? "belief"
                            : "beliefs"}{" "}
                          ·{" "}
                          <span className="text-foreground">
                            {brief.citations.length}
                          </span>{" "}
                          {brief.citations.length === 1 ? "source" : "sources"}{" "}
                          ·{" "}
                          <span
                            className={
                              evolutionItems.length > 0
                                ? "text-[var(--signal)]"
                                : "text-foreground"
                            }
                          >
                            {evolutionItems.length}
                          </span>{" "}
                          history
                        </span>
                      </div>

                      <CitedSummary
                        summary={summaryText}
                        citations={citedSummaryCitations}
                        activeCitationId={activeCitationId}
                        onSelectCitation={handleSelectCitation}
                      />
                    </section>

                    {/* 2. Live Beliefs Matrix */}
                    <section aria-label="Live beliefs" className="space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-baseline gap-2">
                          <h3 className="text-[13.5px] font-medium text-foreground">
                            Live beliefs
                          </h3>
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {brief.activeBeliefs.length}
                          </span>
                        </div>
                        {selectedNodeId ? (
                          <button
                            type="button"
                            onClick={() => setSelectedNodeId(null)}
                            className="font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                          >
                            Clear focus
                          </button>
                        ) : null}
                      </div>

                      {brief.activeBeliefs.length > 0 ? (
                        <div
                          className={`grid gap-2.5 ${
                            brief.activeBeliefs.length === 1
                              ? "grid-cols-1"
                              : "grid-cols-1 sm:grid-cols-2"
                          }`}
                        >
                          {brief.activeBeliefs.map((item) => {
                            const digestInfo = digestCurrentMap.get(
                              item.nodeId,
                            );
                            const isVerified = digestInfo?.cited ?? false;
                            const rawTakeaway =
                              digestInfo?.takeaway ?? item.summary ?? "";
                            const cleanTakeaway = rawTakeaway
                              ? plainText(rawTakeaway).trim()
                              : "";
                            const showTakeaway =
                              cleanTakeaway.length > 0 &&
                              cleanTakeaway.toLowerCase() !==
                                item.title.trim().toLowerCase();
                            const isFocused = effectiveNodeId === item.nodeId;
                            const isPinned = selectedNodeId === item.nodeId;
                            const itemAmber = isAmberVitality(item.vitality);

                            return (
                              <article
                                key={item.nodeId}
                                ref={(el) => {
                                  if (el) {
                                    beliefCardRefs.current.set(item.nodeId, el);
                                  } else {
                                    beliefCardRefs.current.delete(item.nodeId);
                                  }
                                }}
                                onMouseEnter={() =>
                                  setHoveredNodeId(item.nodeId)
                                }
                                onMouseLeave={() =>
                                  setHoveredNodeId((cur) =>
                                    cur === item.nodeId ? null : cur,
                                  )
                                }
                                onClick={() => {
                                  playTick(0.3);
                                  setSelectedNodeId((cur) =>
                                    cur === item.nodeId ? null : item.nodeId,
                                  );
                                }}
                                className={`group flex cursor-pointer flex-col justify-between rounded-lg border p-3.5 transition-colors duration-150 ${
                                  isPinned
                                    ? "border-[var(--cta-bg)]/60 bg-[var(--cta-bg)]/[0.06]"
                                    : isFocused
                                      ? "border-[var(--cta-bg)]/40 bg-card"
                                      : itemAmber
                                        ? "border-[var(--signal)]/30 bg-card/65 hover:border-[var(--signal)]/50"
                                        : "border-border bg-card/65 hover:border-foreground/20 hover:bg-card"
                                }`}
                              >
                                <div>
                                  {/* Top pills: Predicate + Direction | Verified vs Inferred */}
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="inline-flex min-w-0 items-center gap-1 rounded border border-border/90 bg-background/80 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                                      {item.direction === "outbound" ? (
                                        <ArrowUpRight
                                          className="size-3 shrink-0 text-muted-foreground/80"
                                          aria-hidden
                                        />
                                      ) : (
                                        <ArrowDownLeft
                                          className="size-3 shrink-0 text-muted-foreground/80"
                                          aria-hidden
                                        />
                                      )}
                                      <span className="truncate">
                                        {formatPredicate(item.predicate)}
                                      </span>
                                    </span>

                                    {isVerified ? (
                                      <span
                                        title="Backed by a linked source"
                                        className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cta-bg)]"
                                      >
                                        <ShieldCheck
                                          className="size-3"
                                          aria-hidden
                                        />
                                        Verified
                                      </span>
                                    ) : (
                                      <span
                                        title="Inferred from agent memory"
                                        className="inline-flex shrink-0 items-center rounded border border-border bg-secondary/70 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground"
                                      >
                                        Inferred
                                      </span>
                                    )}
                                  </div>

                                  <h4 className="mt-2.5 text-[13.5px] font-medium leading-snug text-foreground">
                                    {item.title}
                                  </h4>

                                  {showTakeaway ? (
                                    <p className="mt-1.5 line-clamp-3 text-[12.5px] leading-relaxed text-muted-foreground">
                                      {cleanTakeaway}
                                    </p>
                                  ) : null}
                                </div>

                                <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                                  <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                                    {formatWhen(item.updatedAt)}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleExploreNode(item.nodeId);
                                    }}
                                    className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-[var(--cta-bg)]"
                                  >
                                    Inspect in Graph
                                    <ArrowRight
                                      className="size-3"
                                      aria-hidden
                                    />
                                  </button>
                                </div>
                              </article>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="rounded-lg border border-dashed border-border bg-card/35 p-5 text-[13px] text-muted-foreground">
                          No active beliefs are linked to this topic yet.
                        </div>
                      )}
                    </section>

                    {/* 3. Belief Evolution Strip (Before -> After diff cards) */}
                    {evolutionItems.length > 0 ? (
                      <section
                        aria-label="Belief evolution"
                        className="space-y-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <History
                              className="size-3.5 text-[var(--signal)]"
                              aria-hidden
                            />
                            <h3 className="text-[13.5px] font-medium text-foreground">
                              Belief evolution
                            </h3>
                            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                              {evolutionItems.length}
                            </span>
                          </div>
                          <span className="font-mono text-[10.5px] text-muted-foreground">
                            History kept, never overwritten
                          </span>
                        </div>

                        <div className="space-y-2.5">
                          {evolutionItems.map((evo) => {
                            const isFocused =
                              evo.nodeId !== null &&
                              effectiveNodeId === evo.nodeId;
                            return (
                              <div
                                key={evo.key}
                                onMouseEnter={() => {
                                  if (evo.nodeId) setHoveredNodeId(evo.nodeId);
                                }}
                                onMouseLeave={() => {
                                  if (evo.nodeId) {
                                    setHoveredNodeId((cur) =>
                                      cur === evo.nodeId ? null : cur,
                                    );
                                  }
                                }}
                                onClick={() => {
                                  if (evo.nodeId) {
                                    setSelectedNodeId((cur) =>
                                      cur === evo.nodeId ? null : evo.nodeId,
                                    );
                                  }
                                }}
                                className={`rounded-lg border p-3.5 transition-colors ${
                                  isFocused
                                    ? "border-[var(--signal)]/55 bg-[var(--signal)]/[0.06]"
                                    : "border-border bg-card/55 hover:border-[var(--signal)]/35"
                                } ${evo.nodeId ? "cursor-pointer" : ""}`}
                              >
                                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2">
                                    <span className="inline-flex items-center rounded border border-[var(--signal)]/35 bg-[var(--signal)]/10 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--signal)]">
                                      Replaced
                                    </span>
                                    {evo.predicate ? (
                                      <span className="font-mono text-[10.5px] text-muted-foreground">
                                        {formatPredicate(evo.predicate)}
                                      </span>
                                    ) : null}
                                  </div>
                                  {evo.updatedAt ? (
                                    <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                                      {formatWhen(evo.updatedAt)}
                                    </span>
                                  ) : null}
                                </div>

                                <div className="grid grid-cols-1 items-center gap-2.5 sm:grid-cols-[1fr_auto_1fr]">
                                  <div className="min-w-0 rounded-md border border-border/70 bg-background/60 px-3 py-2">
                                    <p className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground/75">
                                      Previously
                                    </p>
                                    <p className="mt-0.5 text-[12.5px] leading-snug text-muted-foreground line-through">
                                      {evo.title}
                                    </p>
                                  </div>

                                  <div className="flex justify-center">
                                    <ArrowRight
                                      className="size-4 rotate-90 text-[var(--signal)] sm:rotate-0"
                                      aria-hidden
                                    />
                                  </div>

                                  <div className="min-w-0 rounded-md border border-[var(--cta-bg)]/25 bg-[var(--cta-bg)]/[0.04] px-3 py-2">
                                    <div className="flex items-center justify-between gap-2">
                                      <p className="font-mono text-[10px] uppercase tracking-wider text-[var(--cta-bg)]">
                                        Now
                                      </p>
                                      {evo.replacedByNodeId ? (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (evo.replacedByNodeId) {
                                              handleExploreNode(
                                                evo.replacedByNodeId,
                                              );
                                            }
                                          }}
                                          className="font-mono text-[10px] text-muted-foreground transition-colors hover:text-foreground"
                                        >
                                          Graph →
                                        </button>
                                      ) : null}
                                    </div>
                                    <p className="mt-0.5 text-[12.5px] font-medium leading-snug text-foreground">
                                      {evo.replacedByTitle ??
                                        "Retired from active beliefs"}
                                    </p>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>
                    ) : null}

                    {/* 4. Drift / Needs Review Block */}
                    {reviewItems.length > 0 ? (
                      <section aria-label="Needs review" className="space-y-3">
                        <div className="flex items-center gap-2">
                          <AlertTriangle
                            className="size-3.5 text-[var(--signal)]"
                            aria-hidden
                          />
                          <h3 className="text-[13.5px] font-medium text-[var(--signal)]">
                            Needs review
                          </h3>
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {reviewItems.length}
                          </span>
                        </div>

                        <div className="space-y-2.5">
                          {reviewItems.map((item) => {
                            const copyKey = `review-${item.key}`;
                            const isCopied = copiedId === copyKey;
                            return (
                              <div
                                key={item.key}
                                className="rounded-lg border border-amber-500/25 border-l-2 border-l-[var(--signal)] bg-[var(--signal)]/[0.045] p-3.5"
                              >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="inline-flex items-center rounded border border-[var(--signal)]/35 bg-[var(--signal)]/12 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--signal)]">
                                        {formatIssueKind(item.kind)}
                                      </span>
                                      <h4 className="text-[13px] font-medium text-foreground">
                                        {item.title}
                                      </h4>
                                    </div>
                                    <p className="text-[12.5px] leading-relaxed text-muted-foreground">
                                      {item.message}
                                    </p>
                                  </div>

                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {item.nodeId ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (item.nodeId) {
                                            handleExploreNode(item.nodeId);
                                          }
                                        }}
                                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background/80 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                                      >
                                        Graph
                                      </button>
                                    ) : null}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleCopyPrompt(
                                          copyKey,
                                          buildQuestionCuratePrompt(
                                            brief.title,
                                            item,
                                          ),
                                        )
                                      }
                                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--signal)]/35 bg-background/80 px-2.5 text-[11.5px] font-medium text-foreground transition-colors hover:bg-[var(--signal)]/15"
                                    >
                                      {isCopied ? (
                                        <>
                                          <Check
                                            className="size-3 text-[var(--cta-bg)]"
                                            aria-hidden
                                          />
                                          Copied
                                        </>
                                      ) : (
                                        <>
                                          <Copy
                                            className="size-3 text-[var(--signal)]"
                                            aria-hidden
                                          />
                                          Copy fix prompt
                                        </>
                                      )}
                                    </button>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Right Inspector Rail (~35%, independently scrollable) */}
              <aside
                aria-label="Topic inspector"
                className="min-h-0 w-full shrink-0 space-y-5 overflow-y-auto border-t border-border bg-card/30 p-5 lg:w-[35%] lg:border-t-0 lg:border-l"
              >
                {/* 1. Topic Blast Radius */}
                <section aria-label="Topic neighborhood map" className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                      Blast radius
                    </h3>
                    <span className="font-mono text-[10.5px] text-muted-foreground/80">
                      Topic neighborhood
                    </span>
                  </div>
                  <MiniBlastRadius
                    brief={brief}
                    selectedNodeId={effectiveNodeId}
                    onSelectNode={handleBlastSelectNode}
                    onExploreFullGraph={handleExploreNode}
                  />
                </section>

                {/* 2. Topic Telemetry Tile (2x2 bento mini-metrics) */}
                <section aria-label="Topic telemetry" className="space-y-2.5">
                  <h3 className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                    Topic telemetry
                  </h3>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-lg border border-border bg-card/80 p-3">
                      <p className="text-[11px] text-muted-foreground">
                        Health
                      </p>
                      <p
                        className={`mt-1 font-mono text-[19px] font-medium leading-none tracking-tight tabular-nums ${
                          headerStatus.tone === "amber"
                            ? "text-[var(--signal)]"
                            : "text-[var(--cta-bg)]"
                        }`}
                      >
                        {normalizeVitalityPct(brief.vitalityScore)}%
                      </p>
                      <p className="mt-1.5 truncate text-[11px] text-muted-foreground">
                        {headerStatus.label}
                      </p>
                    </div>

                    <div className="rounded-lg border border-border bg-card/80 p-3">
                      <p className="text-[11px] text-muted-foreground">
                        Active beliefs
                      </p>
                      <p className="mt-1 font-mono text-[19px] font-medium leading-none tracking-tight tabular-nums text-foreground">
                        {brief.activeBeliefs.length}
                      </p>
                      <p className="mt-1.5 truncate font-mono text-[10.5px] tabular-nums text-muted-foreground">
                        {verifiedBeliefCount} verified
                      </p>
                    </div>

                    <div className="rounded-lg border border-border bg-card/80 p-3">
                      <p className="text-[11px] text-muted-foreground">
                        Superseded history
                      </p>
                      <p
                        className={`mt-1 font-mono text-[19px] font-medium leading-none tracking-tight tabular-nums ${
                          evolutionItems.length > 0
                            ? "text-[var(--signal)]"
                            : "text-foreground"
                        }`}
                      >
                        {evolutionItems.length}
                      </p>
                      <p className="mt-1.5 truncate text-[11px] text-muted-foreground">
                        {evolutionItems.length > 0
                          ? "Preserved revisions"
                          : "No replacements"}
                      </p>
                    </div>

                    <div className="rounded-lg border border-border bg-card/80 p-3">
                      <p className="text-[11px] text-muted-foreground">
                        Linked sources
                      </p>
                      <p className="mt-1 font-mono text-[19px] font-medium leading-none tracking-tight tabular-nums text-foreground">
                        {brief.citations.length}
                      </p>
                      <p className="mt-1.5 truncate text-[11px] text-muted-foreground">
                        {reviewItems.length > 0
                          ? `${reviewItems.length} need review`
                          : "Source provenance"}
                      </p>
                    </div>
                  </div>
                </section>

                {/* 3. Evidence & Provenance Dock */}
                <section
                  aria-label="Evidence and sources"
                  className="space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                      Evidence &amp; provenance
                    </h3>
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {brief.citations.length}
                    </span>
                  </div>

                  {brief.citations.length > 0 ? (
                    <div className="space-y-2">
                      {brief.citations.map((citation, idx) => {
                        const isActive =
                          activeCitationId === citation.sourceId;
                        const isExpanded =
                          isActive || Boolean(expandedSources[citation.sourceId]);
                        const hasExcerpt = Boolean(citation.excerpt?.trim());
                        const safeUrl = isSafeHttpUrl(citation.uri)
                          ? citation.uri
                          : null;

                        return (
                          <article
                            key={citation.sourceId}
                            ref={(el) => {
                              if (el) {
                                sourceCardRefs.current.set(
                                  citation.sourceId,
                                  el,
                                );
                              } else {
                                sourceCardRefs.current.delete(
                                  citation.sourceId,
                                );
                              }
                            }}
                            className={`rounded-lg border transition-colors ${
                              isActive
                                ? "border-[var(--cta-bg)]/55 bg-[var(--cta-bg)]/[0.06]"
                                : "border-border bg-card/80 hover:border-foreground/20"
                            }`}
                          >
                            <div className="flex items-start gap-2.5 p-3">
                              <button
                                type="button"
                                onClick={() => {
                                  playTick(0.3);
                                  setActiveCitationId((cur) =>
                                    cur === citation.sourceId
                                      ? null
                                      : citation.sourceId,
                                  );
                                  toggleSourceExpanded(
                                    citation.sourceId,
                                    !isExpanded,
                                  );
                                }}
                                aria-expanded={isExpanded}
                                className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                              >
                                <span
                                  className={`mt-0.5 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded border px-1 font-mono text-[10.5px] tabular-nums ${
                                    isActive
                                      ? "border-[var(--cta-bg)]/50 bg-[var(--cta-bg)]/15 font-semibold text-[var(--cta-bg)]"
                                      : "border-border bg-background/80 text-muted-foreground"
                                  }`}
                                >
                                  {idx + 1}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <p className="text-[12.5px] font-medium leading-snug text-foreground">
                                    {citation.title}
                                  </p>
                                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                    <span className="inline-flex items-center rounded border border-border/80 bg-secondary/70 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                                      {citation.kind}
                                    </span>
                                    {hasExcerpt ? (
                                      <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-muted-foreground">
                                        {isExpanded ? (
                                          <>
                                            Hide quote
                                            <ChevronUp
                                              className="size-3"
                                              aria-hidden
                                            />
                                          </>
                                        ) : (
                                          <>
                                            Quote
                                            <ChevronDown
                                              className="size-3"
                                              aria-hidden
                                            />
                                          </>
                                        )}
                                      </span>
                                    ) : null}
                                  </div>
                                </div>
                              </button>

                              {safeUrl ? (
                                <a
                                  href={safeUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label={`Open ${citation.title} in new tab`}
                                  title={safeUrl}
                                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/80 bg-background/70 text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground"
                                >
                                  <ExternalLink
                                    className="size-3.5"
                                    aria-hidden
                                  />
                                </a>
                              ) : null}
                            </div>

                            {hasExcerpt && isExpanded ? (
                              <div className="border-t border-border/60 px-3 py-2.5">
                                <blockquote className="border-l-2 border-[var(--cta-bg)]/40 pl-2.5 text-[12px] leading-relaxed text-muted-foreground">
                                  {plainText(citation.excerpt)}
                                </blockquote>
                              </div>
                            ) : hasExcerpt ? (
                              <div className="px-3 pb-2.5">
                                <p className="line-clamp-2 border-l-2 border-border pl-2.5 text-[11.5px] leading-relaxed text-muted-foreground/85">
                                  {plainText(citation.excerpt)}
                                </p>
                              </div>
                            ) : null}
                          </article>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-dashed border-border bg-card/40 p-4 text-[12px] leading-relaxed text-muted-foreground">
                      No linked source documents recorded for this topic yet.
                    </div>
                  )}
                </section>
              </aside>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              <p className="text-[13px] text-muted-foreground">
                Select a topic above to inspect its memory digest.
              </p>
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}
