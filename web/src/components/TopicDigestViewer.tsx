import { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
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
import { playTick } from "@/components/bencho/sounds";
import { plainText, renderDocument } from "@/lib/markdown";
import { formatWhen } from "@/lib/viz";
import type {
  TopicBrief,
  TopicBriefChange,
  TopicBriefKeyPoint,
  TopicBriefVisualNode,
  VitalityState,
} from "@/lib/api";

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

type ViewMode = "simple" | "full";
type MarkdownSubView = "formatted" | "raw";

const HEALTH_LABELS: Record<VitalityState, string> = {
  thriving: "Active",
  steady: "Steady",
  fading: "Going stale",
  contested: "Needs review",
  superseded: "Replaced",
};

const RELATION_VERBS: Record<string, string> = {
  governed_by: "governed by",
  backed_by: "powered by",
  powered_by: "powered by",
  dispatches_to: "sends to",
  emits_metrics_to: "reports to",
  depends_on: "depends on",
  uses: "uses",
  part_of: "part of",
  belongs_to: "part of",
  contains: "includes",
  enforces: "enforces",
  replaces: "replaced",
  supersedes: "replaced",
  contradicts: "conflicts with",
  references: "links to",
  related_to: "relates to",
};

const ISSUE_LABELS: Record<string, string> = {
  contradiction: "Conflict",
  revived_supersession: "Replaced",
  duplicate: "Duplicate",
  weak_evidence: "Weak source",
  fading_hub: "Going stale",
  missing_evidence: "No source",
  open_question: "Open question",
};

const healthLabel = (v: string | undefined) =>
  v && v in HEALTH_LABELS ? HEALTH_LABELS[v as VitalityState] : "Steady";

const humanizeRelation = (predicate: string) => {
  const key = predicate.toLowerCase().trim().replace(/[\s-]+/g, "_");
  return RELATION_VERBS[key] ?? (predicate.replace(/[_-]+/g, " ").trim().toLowerCase() || "connects to");
};

const formatIssueLabel = (kind: string) => {
  if (kind in ISSUE_LABELS) return ISSUE_LABELS[kind];
  const cleaned = kind.replace(/[_-]+/g, " ").trim();
  return cleaned ? cleaned[0].toUpperCase() + cleaned.slice(1) : "Needs review";
};

const truncateText = (text: string, max: number) => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
};

const isSafeHttpUrl = (uri: string | null | undefined): uri is string =>
  Boolean(uri && /^https?:\/\//i.test(uri.trim()));

function cleanPlainSummary(brief: TopicBrief): string {
  const raw = brief.digest?.simpleSummary?.trim() || brief.digest?.tldr?.trim();
  if (raw) return plainText(raw).replace(/\s+/g, " ").trim();
  const top = brief.activeBeliefs
    .slice(0, 2)
    .map((b) => plainText(b.summary || b.title).trim())
    .filter(Boolean);
  return top.length > 0
    ? top.join(" ")
    : `${brief.title} brings together ${brief.activeBeliefs.length} connected notes in your memory.`;
}

function splitSentences(text: string): string[] {
  const parts = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 ? parts : [text];
}

function deriveVisualNodes(brief: TopicBrief): TopicBriefVisualNode[] {
  if (brief.digest?.visualNodes && brief.digest.visualNodes.length > 0) {
    return brief.digest.visualNodes.slice(0, 5);
  }
  const seen = new Set<string>();
  const out: TopicBriefVisualNode[] = [];
  for (const b of brief.activeBeliefs) {
    if (out.length >= 4 || seen.has(b.nodeId)) continue;
    seen.add(b.nodeId);
    out.push({
      nodeId: b.nodeId,
      label: b.title,
      relation: humanizeRelation(b.predicate),
      summary: plainText(b.summary || "").trim() || `${b.title} connects to ${brief.title}.`,
      kind: b.vitality === "contested" ? "review" : "core",
    });
  }
  for (const old of brief.supersededBeliefs) {
    if (out.length >= 5 || seen.has(old.nodeId)) continue;
    seen.add(old.nodeId);
    out.push({
      nodeId: old.nodeId,
      label: old.title,
      relation: "replaced",
      summary: old.supersededBy ? `Replaced by ${old.supersededBy.title}.` : "Previously held note that was retired.",
      kind: "changed",
    });
  }
  for (const q of brief.openQuestions) {
    if (out.length >= 5 || seen.has(q.nodeId)) continue;
    seen.add(q.nodeId);
    out.push({
      nodeId: q.nodeId,
      label: q.title,
      relation: "needs review",
      summary: plainText(q.message).trim(),
      kind: "review",
    });
  }
  return out;
}

function deriveKeyPoints(brief: TopicBrief): TopicBriefKeyPoint[] {
  if (brief.digest?.keyPoints && brief.digest.keyPoints.length > 0) return brief.digest.keyPoints.slice(0, 5);
  if (brief.digest?.current && brief.digest.current.length > 0) {
    return brief.digest.current.slice(0, 5).map((item) => ({
      title: item.title,
      detail: plainText(item.takeaway).trim(),
      nodeId: item.nodeId,
    }));
  }
  return brief.activeBeliefs.slice(0, 5).map((b) => ({
    title: b.title,
    detail: plainText(b.summary || "").trim() || `Connected via ${humanizeRelation(b.predicate)}.`,
    nodeId: b.nodeId,
  }));
}

function deriveBeforeAfter(brief: TopicBrief): TopicBriefChange[] {
  if (brief.digest?.beforeAfter && brief.digest.beforeAfter.length > 0) return brief.digest.beforeAfter.slice(0, 4);
  if (brief.supersededBeliefs.length > 0) {
    return brief.supersededBeliefs.slice(0, 4).map((b) => ({
      before: b.title,
      after: b.supersededBy?.title ?? "Retired",
    }));
  }
  return (brief.digest?.changed ?? []).slice(0, 4).map((c) => ({
    before: c.title,
    after: c.replacedBy ?? "Retired",
  }));
}

function buildCuratePrompt(
  brief: TopicBrief,
  question?: { title: string; kind: string; message: string },
): string {
  const origin =
    typeof window !== "undefined"
      ? `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}`
      : "https://trove.sh";
  const mcpUrl = `${origin}/mcp`;
  const skillUrl = `${origin}/skills/trove-curate.md`;
  if (question) {
    return (
      `Fix the "${question.title}" note (${formatIssueLabel(question.kind)}) under topic "${brief.title}" in my Trove memory (${mcpUrl}).\n` +
      `Details: ${question.message}\n\n` +
      `Run /mcp__trove__trove-curate (or follow ${skillUrl}) to resolve conflicts, link missing sources, and retire outdated duplicates cleanly.`
    );
  }
  return (
    `Review and tidy the "${brief.title}" topic (${brief.slug}) in my Trove memory (${mcpUrl}).\n\n` +
    `Run /mcp__trove__trove-curate (or follow ${skillUrl}) to resolve open issues, link supporting sources, and keep the digest current.`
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

function SourcesList({
  citations,
  highlightedId,
}: {
  citations: TopicBrief["citations"];
  highlightedId?: string | null;
}) {
  return (
    <ul className="divide-y divide-border/40">
      {citations.map((src, idx) => (
        <li
          key={src.sourceId}
          className={`py-2.5 transition-colors ${
            highlightedId === src.sourceId ? "-mx-2 rounded-lg bg-[var(--cta-bg)]/8 px-2" : ""
          }`}
        >
          <div className="flex items-baseline gap-2 text-[13px]">
            <span className="font-mono text-[11px] text-muted-foreground/70">[{idx + 1}]</span>
            {isSafeHttpUrl(src.uri) ? (
              <a
                href={src.uri}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
              >
                {src.title}
                <ExternalLink className="size-3 text-muted-foreground" />
              </a>
            ) : (
              <span className="font-medium text-foreground">{src.title}</span>
            )}
            <span className="font-mono text-[11px] text-muted-foreground/60">{src.kind}</span>
          </div>
          {src.excerpt ? (
            <p className="mt-1 pl-6 text-[12.5px] leading-relaxed text-muted-foreground">
              {plainText(src.excerpt)}
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function ConceptMap({
  topicTitle,
  nodes,
  onExploreNode,
}: {
  topicTitle: string;
  nodes: TopicBriefVisualNode[];
  onExploreNode: (nodeId: string) => void;
}) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);

  const count = nodes.length;
  const rowH = 54;
  const padY = 22;
  const pillH = 34;
  const height = Math.max(120, padY * 2 + (count - 1) * rowH + pillH);
  const centerY = height / 2;

  const focusedId = hoveredId ?? pinnedId;
  const activeNode = nodes.find((n) => n.nodeId === focusedId) ?? null;

  const anchorEndX = 172;
  const targetStartX = 368;
  const ctrl1X = 244;
  const ctrl2X = 298;
  const t = 0.68;
  const mt = 1 - t;
  const labelX =
    mt * mt * mt * anchorEndX +
    3 * mt * mt * t * ctrl1X +
    3 * mt * t * t * ctrl2X +
    t * t * t * targetStartX;
  const cyW = mt * mt * mt + 3 * mt * mt * t;
  const nyW = 3 * mt * t * t + t * t * t;

  return (
    <div className="rounded-2xl border border-border/50 bg-card/35 px-4 py-4 sm:px-5 sm:py-5">
      <svg
        viewBox={`0 0 600 ${height}`}
        className="block w-full select-none overflow-visible"
        role="img"
        aria-label={`Concept map showing how ${topicTitle} connects to ${count} key ideas`}
      >
        <rect x={4} y={centerY - 25} width={172} height={50} rx={25} fill="var(--cta-bg)" fillOpacity={0.08} />

        {nodes.map((node, idx) => {
          const nodeY = count === 1 ? centerY : padY + pillH / 2 + idx * rowH;
          const isFocused = focusedId === node.nodeId;
          const isDimmed = focusedId !== null && !isFocused;
          const accent = node.kind === "core" ? "var(--cta-bg)" : "var(--signal)";
          const labelY = cyW * centerY + nyW * nodeY;
          const relText = truncateText(node.relation, 14);
          const relW = Math.min(100, Math.max(46, relText.length * 6.0 + 16));

          return (
            <g key={node.nodeId} style={{ transition: "opacity 180ms ease", opacity: isDimmed ? 0.28 : 1 }}>
              <path
                d={`M ${anchorEndX} ${centerY} C ${ctrl1X} ${centerY}, ${ctrl2X} ${nodeY}, ${targetStartX} ${nodeY}`}
                fill="none"
                stroke={isFocused ? accent : "var(--foreground)"}
                strokeOpacity={isFocused ? 0.85 : 0.16}
                strokeWidth={isFocused ? 2 : 1.3}
                style={{ transition: "stroke 180ms ease, stroke-opacity 180ms ease, stroke-width 180ms ease" }}
              />
              <rect
                x={labelX - relW / 2}
                y={labelY - 9}
                width={relW}
                height={18}
                rx={9}
                fill="var(--background)"
                stroke={isFocused ? accent : "var(--border)"}
                strokeOpacity={isFocused ? 0.6 : 0.7}
                strokeWidth={1}
              />
              <text
                x={labelX}
                y={labelY + 0.5}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={10}
                fontWeight={500}
                fill={isFocused ? accent : "var(--muted-foreground)"}
              >
                {relText}
              </text>
            </g>
          );
        })}

        <g>
          <rect
            x={8}
            y={centerY - 21}
            width={164}
            height={42}
            rx={21}
            fill="var(--background)"
            stroke="var(--cta-bg)"
            strokeOpacity={0.5}
            strokeWidth={1.25}
          />
          <text
            x={90}
            y={centerY + 0.5}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={12.5}
            fontWeight={600}
            fill="var(--foreground)"
          >
            {truncateText(topicTitle, 19)}
          </text>
          <circle cx={anchorEndX} cy={centerY} r={3} fill="var(--cta-bg)" />
        </g>

        {nodes.map((node, idx) => {
          const nodeY = count === 1 ? centerY : padY + pillH / 2 + idx * rowH;
          const isFocused = focusedId === node.nodeId;
          const isDimmed = focusedId !== null && !isFocused;
          const accent = node.kind === "core" ? "var(--cta-bg)" : "var(--signal)";
          const togglePin = () => {
            playTick(0.28);
            setPinnedId((prev) => (prev === node.nodeId ? null : node.nodeId));
          };

          return (
            <g
              key={node.nodeId}
              role="button"
              tabIndex={0}
              aria-label={`${node.label}: ${node.relation}`}
              aria-pressed={pinnedId === node.nodeId}
              onMouseEnter={() => setHoveredId(node.nodeId)}
              onMouseLeave={() => setHoveredId((prev) => (prev === node.nodeId ? null : prev))}
              onFocus={() => setHoveredId(node.nodeId)}
              onBlur={() => setHoveredId((prev) => (prev === node.nodeId ? null : prev))}
              onClick={togglePin}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  togglePin();
                }
              }}
              className="cursor-pointer outline-none"
              style={{ transition: "opacity 180ms ease", opacity: isDimmed ? 0.35 : 1 }}
            >
              <title>{node.label}</title>
              <rect
                x={targetStartX}
                y={nodeY - pillH / 2}
                width={224}
                height={pillH}
                rx={17}
                fill="var(--background)"
                stroke={isFocused ? accent : "var(--border)"}
                strokeOpacity={isFocused ? 0.85 : 0.9}
                strokeWidth={isFocused ? 1.5 : 1}
              />
              <circle cx={targetStartX + 16} cy={nodeY} r={3} fill={accent} fillOpacity={isFocused ? 1 : 0.72} />
              <text
                x={targetStartX + 28}
                y={nodeY + 0.5}
                dominantBaseline="central"
                fontSize={12}
                fontWeight={500}
                fill="var(--foreground)"
              >
                {truncateText(node.label, 25)}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="mt-3 flex min-h-[28px] items-center justify-between gap-3 border-t border-border/40 pt-3">
        {activeNode ? (
          <>
            <p className="min-w-0 flex-1 text-[13px] leading-snug text-muted-foreground">
              <span className="font-medium text-foreground">{activeNode.label}</span> — {activeNode.summary}
            </p>
            <button
              type="button"
              onClick={() => onExploreNode(activeNode.nodeId)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
            >
              Inspect in Graph
              <ArrowUpRight className="size-3.5" aria-hidden />
            </button>
          </>
        ) : (
          <p className="text-[12px] text-muted-foreground/65">
            Hover or click any connection to see how it fits.
          </p>
        )}
      </div>
    </div>
  );
}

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
  const [viewState, setViewState] = useState<{ slug: string | null; mode: ViewMode }>({
    slug: selectedSlug,
    mode: "simple",
  });
  const [markdownView, setMarkdownView] = useState<MarkdownSubView>("formatted");
  const [sourcesState, setSourcesState] = useState<{
    slug: string | null;
    open: boolean;
    highlightedId: string | null;
  }>({ slug: selectedSlug, open: false, highlightedId: null });
  const [citationPreview, setCitationPreview] = useState<{
    slug: string | null;
    hovered: number | null;
    pinned: number | null;
  }>({ slug: selectedSlug, hovered: null, pinned: null });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const viewMode: ViewMode = viewState.slug === selectedSlug ? viewState.mode : "simple";
  const sourcesOpen = sourcesState.slug === selectedSlug ? sourcesState.open : false;
  const highlightedSourceId = sourcesState.slug === selectedSlug ? sourcesState.highlightedId : null;
  const hoveredCitationIdx = citationPreview.slug === selectedSlug ? citationPreview.hovered : null;
  const pinnedCitationIdx = citationPreview.slug === selectedSlug ? citationPreview.pinned : null;
  const activeCitationIdx = hoveredCitationIdx ?? pinnedCitationIdx;

  const currentIdx = useMemo(() => topics.findIndex((t) => t.slug === selectedSlug), [topics, selectedSlug]);
  const currentTopic = currentIdx >= 0 ? topics[currentIdx] : null;

  const navigateTopic = useCallback(
    (delta: number) => {
      if (topics.length <= 1) return;
      const next = ((currentIdx >= 0 ? currentIdx : 0) + delta + topics.length) % topics.length;
      playTick(0.3);
      onSelectSlug(topics[next].slug);
    },
    [topics, currentIdx, onSelectSlug],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        navigateTopic(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        navigateTopic(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, navigateTopic]);

  const handleCopy = useCallback(async (key: string, text: string) => {
    if (!(await copyText(text))) return;
    playTick(0.3);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
  }, []);

  const summarySentences = useMemo(() => (brief ? splitSentences(cleanPlainSummary(brief)) : []), [brief]);
  const visualNodes = useMemo(() => (brief ? deriveVisualNodes(brief) : []), [brief]);
  const keyPoints = useMemo(() => (brief ? deriveKeyPoints(brief) : []), [brief]);
  const beforeAfter = useMemo(() => (brief ? deriveBeforeAfter(brief) : []), [brief]);
  const renderedHtml = useMemo(() => (brief?.markdown ? renderDocument(brief.markdown) : ""), [brief]);

  const noteCount = currentTopic?.nodeCount ?? (brief ? brief.activeBeliefs.length + 1 : 0);
  const previewCitation =
    brief && activeCitationIdx !== null ? (brief.citations[activeCitationIdx] ?? null) : null;

  const handleCitationClick = (idx: number, sourceId: string) => {
    playTick(0.28);
    const nextPinned = pinnedCitationIdx === idx ? null : idx;
    setCitationPreview({ slug: selectedSlug, hovered: null, pinned: nextPinned });
    setSourcesState({ slug: selectedSlug, open: true, highlightedId: sourceId });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="bg-black/55 backdrop-blur-sm" />
        <DialogPrimitive.Content
          data-slot="dialog-content"
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[86vh] w-[min(94vw,680px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-border/80 bg-background text-foreground shadow-[0_24px_80px_-16px_rgba(0,0,0,0.65)] outline-none duration-150 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
        >
          {/* Whisper-quiet top bar */}
          <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/50 px-5 sm:px-7">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => navigateTopic(-1)}
                disabled={topics.length <= 1}
                aria-label="Previous topic"
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
              >
                <ChevronLeft className="size-4" />
              </button>
              <span className="min-w-[3.25rem] text-center font-mono text-[11.5px] tabular-nums text-muted-foreground">
                {topics.length > 0 && currentIdx >= 0 ? `${currentIdx + 1} / ${topics.length}` : "—"}
              </span>
              <button
                type="button"
                onClick={() => navigateTopic(1)}
                disabled={topics.length <= 1}
                aria-label="Next topic"
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
              >
                <ChevronRight className="size-4" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              <div
                role="tablist"
                aria-label="Digest reading mode"
                className="inline-flex items-center rounded-full bg-secondary/75 p-0.5 text-[12px]"
              >
                {(["simple", "full"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={viewMode === mode}
                    onClick={() => {
                      playTick(0.28);
                      setViewState({ slug: selectedSlug, mode });
                    }}
                    className={`rounded-full px-3 py-1 transition-colors ${
                      viewMode === mode
                        ? "bg-background font-medium text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {mode === "simple" ? "Simple" : "Full"}
                  </button>
                ))}
              </div>

              {brief ? (
                <button
                  type="button"
                  onClick={() => onExploreInGraph(brief.nodeId)}
                  title="Explore in Graph"
                  aria-label="Explore in Graph"
                  className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
                >
                  Graph
                  <ArrowUpRight className="size-3.5" aria-hidden />
                </button>
              ) : null}

              <span className="h-3.5 w-px bg-border/60" aria-hidden />

              <DialogClose asChild>
                <button
                  type="button"
                  aria-label="Close digest"
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
                >
                  <X className="size-4" />
                </button>
              </DialogClose>
            </div>
          </header>

          {/* Single serene reading column */}
          <div className="flex-1 overflow-y-auto px-7 py-7 sm:px-9 sm:py-8">
            {loading ? (
              <div className="space-y-6 py-2">
                <DialogTitle className="sr-only">{currentTopic?.title ?? "Loading topic digest"}</DialogTitle>
                <DialogDescription className="sr-only">Loading topic summary and connections.</DialogDescription>
                <div className="space-y-2.5">
                  <Skeleton className="h-7 w-2/3 rounded-md" />
                  <Skeleton className="h-3.5 w-44 rounded-md" />
                </div>
                <div className="space-y-2.5">
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-5/6" />
                </div>
                <Skeleton className="h-44 w-full rounded-2xl" />
              </div>
            ) : error ? (
              <div className="flex flex-col items-start gap-2 py-8">
                <DialogTitle className="flex items-center gap-2 text-lg font-semibold">
                  <AlertCircle className="size-4 text-muted-foreground" />
                  Couldn’t load this digest
                </DialogTitle>
                <DialogDescription className="text-[14px] text-muted-foreground">{error}</DialogDescription>
              </div>
            ) : brief ? (
              <div>
                <DialogTitle className="font-display text-2xl leading-[1.2] font-semibold tracking-tight text-foreground sm:text-[26px]">
                  {brief.title}
                </DialogTitle>
                <DialogDescription className="mt-2 font-mono text-[12px] text-muted-foreground">
                  {noteCount} {noteCount === 1 ? "note" : "notes"} · Updated {formatWhen(brief.updatedAt)} ·{" "}
                  {healthLabel(brief.vitality)}
                </DialogDescription>

                {viewMode === "simple" ? (
                  <div className="mt-6 space-y-8">
                    {/* In Plain English */}
                    <div>
                      <p className="text-[16px] leading-[1.68] text-foreground/90">
                        {summarySentences.map((sentence, idx) => {
                          const isLast = idx === summarySentences.length - 1;
                          const chips =
                            idx < brief.citations.length
                              ? [
                                  { c: brief.citations[idx], n: idx },
                                  ...(isLast
                                    ? brief.citations
                                        .slice(summarySentences.length, 4)
                                        .map((c, off) => ({ c, n: summarySentences.length + off }))
                                    : []),
                                ]
                              : [];
                          return (
                            <span key={idx}>
                              {sentence}
                              {chips.map(({ c, n }) => (
                                <sup key={c.sourceId} className="ml-0.5">
                                  <button
                                    type="button"
                                    onMouseEnter={() =>
                                      setCitationPreview({ slug: selectedSlug, hovered: n, pinned: pinnedCitationIdx })
                                    }
                                    onMouseLeave={() =>
                                      setCitationPreview({ slug: selectedSlug, hovered: null, pinned: pinnedCitationIdx })
                                    }
                                    onClick={() => handleCitationClick(n, c.sourceId)}
                                    aria-label={`Source ${n + 1}: ${c.title}`}
                                    className={`inline-flex items-center justify-center rounded px-1 font-mono text-[10.5px] leading-none transition-colors ${
                                      activeCitationIdx === n
                                        ? "bg-[var(--cta-bg)]/20 text-[var(--cta-bg)]"
                                        : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                                    }`}
                                  >
                                    [{n + 1}]
                                  </button>
                                </sup>
                              ))}
                              {!isLast ? " " : ""}
                            </span>
                          );
                        })}
                      </p>

                      {previewCitation && activeCitationIdx !== null ? (
                        <div className="mt-3 flex items-start justify-between gap-3 rounded-xl border border-border/70 bg-card/70 px-3.5 py-2.5 text-[12.5px]">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 font-medium text-foreground">
                              <span className="font-mono text-[11px] text-[var(--cta-bg)]">
                                [{activeCitationIdx + 1}]
                              </span>
                              {isSafeHttpUrl(previewCitation.uri) ? (
                                <a
                                  href={previewCitation.uri}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 truncate hover:underline"
                                >
                                  {previewCitation.title}
                                  <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                                </a>
                              ) : (
                                <span className="truncate">{previewCitation.title}</span>
                              )}
                            </div>
                            {previewCitation.excerpt ? (
                              <p className="mt-1 line-clamp-2 text-muted-foreground">
                                {plainText(previewCitation.excerpt)}
                              </p>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            onClick={() => setCitationPreview({ slug: selectedSlug, hovered: null, pinned: null })}
                            aria-label="Dismiss source preview"
                            className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
                          >
                            <X className="size-3.5" />
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {/* Visual Concept Map */}
                    {visualNodes.length > 0 ? (
                      <section aria-label="How it fits together">
                        <h3 className="mb-3 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                          How it fits together
                        </h3>
                        <ConceptMap
                          key={brief.nodeId}
                          topicTitle={brief.title}
                          nodes={visualNodes}
                          onExploreNode={onExploreInGraph}
                        />
                      </section>
                    ) : null}

                    {/* Key Points */}
                    {keyPoints.length > 0 ? (
                      <section aria-label="At a glance">
                        <h3 className="mb-1 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                          At a glance
                        </h3>
                        <ol className="divide-y divide-border/40">
                          {keyPoints.map((pt, idx) => (
                            <li key={`${pt.nodeId ?? pt.title}-${idx}`} className="group flex items-start gap-4 py-3.5">
                              <span className="w-5 shrink-0 pt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground/55">
                                {String(idx + 1).padStart(2, "0")}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="text-[14px] leading-snug font-medium text-foreground">{pt.title}</div>
                                {pt.detail ? (
                                  <p className="mt-0.5 text-[13.5px] leading-relaxed text-muted-foreground">
                                    {pt.detail}
                                  </p>
                                ) : null}
                              </div>
                              {pt.nodeId ? (
                                <button
                                  type="button"
                                  onClick={() => onExploreInGraph(pt.nodeId!)}
                                  aria-label={`Inspect ${pt.title} in Graph`}
                                  className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-secondary/70 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                                >
                                  <ArrowUpRight className="size-3.5" />
                                </button>
                              ) : null}
                            </li>
                          ))}
                        </ol>
                      </section>
                    ) : null}

                    {/* What Changed */}
                    {beforeAfter.length > 0 ? (
                      <section aria-label="What changed">
                        <h3 className="mb-1 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                          What changed
                        </h3>
                        <ul className="divide-y divide-border/40">
                          {beforeAfter.map((item, idx) => (
                            <li
                              key={`${item.before}-${idx}`}
                              className="flex flex-wrap items-center gap-x-2.5 gap-y-1 py-3 text-[13.5px]"
                            >
                              <span className="text-muted-foreground/70 line-through">{item.before}</span>
                              <ArrowRight className="size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />
                              <span className="font-medium text-foreground">{item.after}</span>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    {/* Quiet Bottom Strip */}
                    {brief.openQuestions.length > 0 || brief.citations.length > 0 ? (
                      <footer className="space-y-3 border-t border-border/40 pt-5">
                        {brief.openQuestions.length > 0 ? (
                          <div className="flex items-center justify-between gap-3">
                            <p className="min-w-0 truncate text-[13px] text-muted-foreground">
                              <span className="font-medium text-foreground/85">
                                {brief.openQuestions.length}{" "}
                                {brief.openQuestions.length === 1 ? "thing" : "things"} to review
                              </span>
                              {" — "}
                              {brief.openQuestions[0].title}
                            </p>
                            <button
                              type="button"
                              onClick={() =>
                                handleCopy(
                                  "fix-topic",
                                  buildCuratePrompt(
                                    brief,
                                    brief.openQuestions.length === 1 ? brief.openQuestions[0] : undefined,
                                  ),
                                )
                              }
                              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/70 px-2.5 py-1 text-[12px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
                            >
                              {copiedKey === "fix-topic" ? (
                                <>
                                  <Check className="size-3.5 text-[var(--cta-bg)]" />
                                  Copied
                                </>
                              ) : (
                                "Fix in Claude"
                              )}
                            </button>
                          </div>
                        ) : null}

                        {brief.citations.length > 0 ? (
                          <div>
                            <button
                              type="button"
                              aria-expanded={sourcesOpen}
                              onClick={() =>
                                setSourcesState({
                                  slug: selectedSlug,
                                  open: !sourcesOpen,
                                  highlightedId: highlightedSourceId,
                                })
                              }
                              className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                            >
                              <ChevronDown
                                className={`size-3.5 transition-transform duration-150 ${sourcesOpen ? "rotate-180" : ""}`}
                                aria-hidden
                              />
                              Sources ({brief.citations.length})
                            </button>
                            {sourcesOpen ? (
                              <div className="mt-3">
                                <SourcesList citations={brief.citations} highlightedId={highlightedSourceId} />
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </footer>
                    ) : null}
                  </div>
                ) : (
                  /* Full View — Clean Progressive Disclosure */
                  <div className="mt-7 space-y-8">
                    {brief.activeBeliefs.length > 0 ? (
                      <section aria-label="Active notes">
                        <h3 className="mb-1 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                          Active notes ({brief.activeBeliefs.length})
                        </h3>
                        <ul className="divide-y divide-border/40">
                          {brief.activeBeliefs.map((b) => (
                            <li key={b.nodeId} className="group flex items-start justify-between gap-3 py-3">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                  <span className="text-[14px] font-medium text-foreground">{b.title}</span>
                                  <span className="font-mono text-[11px] text-muted-foreground/70">
                                    {humanizeRelation(b.predicate)} · {formatWhen(b.updatedAt)}
                                  </span>
                                </div>
                                {b.summary ? (
                                  <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
                                    {plainText(b.summary)}
                                  </p>
                                ) : null}
                              </div>
                              <button
                                type="button"
                                onClick={() => onExploreInGraph(b.nodeId)}
                                aria-label={`Inspect ${b.title} in Graph`}
                                className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-secondary/70 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                              >
                                <ArrowUpRight className="size-3.5" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    {brief.supersededBeliefs.length > 0 ? (
                      <section aria-label="Change history">
                        <h3 className="mb-1 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                          Change history ({brief.supersededBeliefs.length})
                        </h3>
                        <ul className="divide-y divide-border/40">
                          {brief.supersededBeliefs.map((old) => (
                            <li
                              key={old.nodeId}
                              className="flex flex-wrap items-center justify-between gap-2 py-3 text-[13px]"
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-muted-foreground/75 line-through">{old.title}</span>
                                <ArrowRight className="size-3.5 text-muted-foreground/50" aria-hidden />
                                <span className="font-medium text-foreground">
                                  {old.supersededBy?.title ?? "Retired"}
                                </span>
                              </div>
                              <span className="font-mono text-[11px] text-muted-foreground/65">
                                {formatWhen(old.updatedAt)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ) : null}

                    {brief.openQuestions.length > 0 ? (
                      <section aria-label="Open questions">
                        <h3 className="mb-1 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                          To review ({brief.openQuestions.length})
                        </h3>
                        <ul className="divide-y divide-border/40">
                          {brief.openQuestions.map((q) => {
                            const copyId = `q-${q.nodeId}`;
                            return (
                              <li
                                key={`${q.nodeId}-${q.kind}`}
                                className="flex items-start justify-between gap-3 py-3"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-baseline gap-2">
                                    <span className="text-[13.5px] font-medium text-foreground">{q.title}</span>
                                    <span className="font-mono text-[11px] text-muted-foreground/70">
                                      {formatIssueLabel(q.kind)}
                                    </span>
                                  </div>
                                  <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                                    {q.message}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleCopy(copyId, buildCuratePrompt(brief, q))}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/70 px-2.5 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
                                >
                                  {copiedKey === copyId ? (
                                    <>
                                      <Check className="size-3 text-[var(--cta-bg)]" />
                                      Copied
                                    </>
                                  ) : (
                                    "Fix in Claude"
                                  )}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </section>
                    ) : null}

                    {brief.citations.length > 0 ? (
                      <section aria-label="Sources">
                        <h3 className="mb-1 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                          Sources ({brief.citations.length})
                        </h3>
                        <SourcesList citations={brief.citations} />
                      </section>
                    ) : null}

                    {brief.markdown ? (
                      <section aria-label="Markdown document">
                        <div className="mb-3 flex items-center justify-between gap-2">
                          <h3 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/75">
                            Markdown
                          </h3>
                          <div className="flex items-center gap-2">
                            <div className="inline-flex items-center rounded-full bg-secondary/75 p-0.5 text-[11.5px]">
                              {(["formatted", "raw"] as const).map((sub) => (
                                <button
                                  key={sub}
                                  type="button"
                                  onClick={() => setMarkdownView(sub)}
                                  className={`rounded-full px-2.5 py-0.5 capitalize transition-colors ${
                                    markdownView === sub
                                      ? "bg-background font-medium text-foreground shadow-xs"
                                      : "text-muted-foreground hover:text-foreground"
                                  }`}
                                >
                                  {sub}
                                </button>
                              ))}
                            </div>
                            <button
                              type="button"
                              onClick={() => handleCopy("markdown", brief.markdown)}
                              className="inline-flex items-center gap-1 rounded-md border border-border/70 px-2.5 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
                            >
                              {copiedKey === "markdown" ? (
                                <>
                                  <Check className="size-3 text-[var(--cta-bg)]" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="size-3" />
                                  Copy markdown
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                        {markdownView === "formatted" ? (
                          <div
                            className="doc-prose rounded-xl border border-border/50 bg-card/30 px-5 py-4 text-[13.5px]"
                            dangerouslySetInnerHTML={{ __html: renderedHtml }}
                          />
                        ) : (
                          <pre className="overflow-x-auto rounded-xl border border-border/50 bg-card/30 px-5 py-4 font-mono text-[12px] leading-relaxed text-muted-foreground">
                            {brief.markdown}
                          </pre>
                        )}
                      </section>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}
