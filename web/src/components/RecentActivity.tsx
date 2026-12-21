import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ChevronRight,
  FileText,
  Link2,
  Plus,
  RefreshCw,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { plainText, renderDocument } from "@/lib/markdown";
import { formatWhen } from "@/lib/viz";
import { fetchNode, fetchSource, HttpError, type Stats } from "@/lib/api";

export type ActivityEvent = Stats["recentEvents"][number];

type ActionCategory = "all" | "saved" | "updated" | "linked" | "sources";
type ActionTone = "emerald" | "amber" | "neutral";

interface ActionMeta {
  verb: string;
  label: string;
  category: Exclude<ActionCategory, "all">;
  tone: ActionTone;
  icon: LucideIcon;
}

const ACTION_META: Record<string, ActionMeta> = {
  capture: { verb: "SAVED", label: "Saved", category: "saved", tone: "emerald", icon: Plus },
  create_node: { verb: "SAVED", label: "Saved", category: "saved", tone: "emerald", icon: Plus },
  restore: { verb: "RESTORED", label: "Restored", category: "saved", tone: "emerald", icon: Plus },
  update: { verb: "UPDATED", label: "Updated", category: "updated", tone: "neutral", icon: RefreshCw },
  update_node: { verb: "UPDATED", label: "Updated", category: "updated", tone: "neutral", icon: RefreshCw },
  share: { verb: "SHARED", label: "Shared", category: "updated", tone: "emerald", icon: RefreshCw },
  unshare: { verb: "PRIVATE", label: "Made private", category: "updated", tone: "neutral", icon: RefreshCw },
  link: { verb: "LINKED", label: "Linked", category: "linked", tone: "neutral", icon: Link2 },
  ingest: { verb: "INGESTED", label: "Added source", category: "sources", tone: "emerald", icon: FileText },
  annotate: { verb: "CITED", label: "Cited", category: "sources", tone: "emerald", icon: FileText },
  invalidate_edge: { verb: "REPLACED", label: "Replaced", category: "updated", tone: "amber", icon: Archive },
  tombstone: { verb: "REMOVED", label: "Removed", category: "updated", tone: "amber", icon: Archive },
};

const FILTER_OPTIONS: ReadonlyArray<{ id: ActionCategory; label: string }> = [
  { id: "all", label: "All" },
  { id: "saved", label: "Saved" },
  { id: "updated", label: "Updated" },
  { id: "linked", label: "Linked" },
  { id: "sources", label: "Sources" },
];

const TARGET_LABEL: Record<string, string> = {
  node: "Memory",
  source: "Source",
  edge: "Link",
  annotation: "Citation",
  graph_view: "View",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLERK_ID_RE = /^user_[a-zA-Z0-9]+$/;

function formatActorLabel(actorHandle: string | null, interfaceId: string | null): string {
  const cleanHandle = actorHandle?.trim() ?? "";
  const cleanIface = interfaceId?.trim() ?? "";
  const candidate =
    cleanHandle && !UUID_RE.test(cleanHandle) && !CLERK_ID_RE.test(cleanHandle) && cleanHandle !== "local-dev"
      ? cleanHandle
      : cleanIface || cleanHandle;
  if (!candidate || UUID_RE.test(candidate) || CLERK_ID_RE.test(candidate)) return "Agent";
  const key = candidate.toLowerCase();
  if (key === "claude-code" || key === "mcp-claude-code" || key === "claude_code") return "Claude Code";
  if (key === "claude-desktop" || key === "mcp-claude-desktop") return "Claude Desktop";
  if (key === "cursor" || key === "mcp-cursor") return "Cursor";
  if (key === "codex" || key === "mcp-codex") return "Codex";
  if (key === "mcp-http" || key === "mcp-stdio" || key === "mcp" || key === "local-stdio-agent") return "MCP Agent";
  if (key === "http" || key === "web" || key === "dashboard") return "Dashboard";
  if (key === "local-dev" || key === "memory-seed") return "Local agent";
  return candidate.replace(/^mcp[-_]/i, "").replace(/[-_]+/g, " ");
}

function actionInfo(action: string): ActionMeta {
  return (
    ACTION_META[action] ?? {
      verb: action.replaceAll("_", " ").toUpperCase(),
      label: action.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase()),
      category: "updated",
      tone: "neutral",
      icon: RefreshCw,
    }
  );
}

function targetLabel(entityTable: string): string {
  return TARGET_LABEL[entityTable] ?? entityTable.replaceAll("_", " ");
}

function toneClasses(tone: ActionTone): { badge: string; icon: string } {
  if (tone === "amber") {
    return {
      badge: "border-[var(--signal)]/30 bg-[var(--signal)]/10 text-[var(--signal)]",
      icon: "text-[var(--signal)]",
    };
  }
  if (tone === "emerald") {
    return {
      badge: "border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 text-[var(--cta-bg)]",
      icon: "text-[var(--cta-bg)]",
    };
  }
  return {
    badge: "border-border bg-secondary/70 text-muted-foreground",
    icon: "text-muted-foreground",
  };
}

type EventDetail =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "failed" }
  | { kind: "plain" }
  | { kind: "source"; title: string; uri: string | null; html: string; truncated: boolean }
  | { kind: "node"; title: string; type: string; summary: string | null };

const PREVIEW_CHARS = 6000;

function EventDialog({ event, onClose, restoreFocus, onUnavailable }: {
  event: ActivityEvent | null;
  onClose: () => void;
  restoreFocus: () => void;
  onUnavailable: (event: ActivityEvent) => void;
}) {
  const [preview, setPreview] = useState<{ event: ActivityEvent; detail: EventDetail } | null>(null);
  // Never paint a previous selection while an effect is waiting to start.
  const detail: EventDetail = event?.title === null
    ? { kind: "missing" }
    : preview?.event === event ? preview.detail : { kind: "loading" };

  useEffect(() => {
    // A null title means no visible target in this snapshot. Older responses
    // omit the field and still support on-demand reads.
    if (!event || event.title === null) return;
    let cancelled = false;

    const load = async (): Promise<EventDetail> => {
      if (event.entityTable === "source") {
        const source = await fetchSource(event.entityId);
        if (source.id !== event.entityId) return { kind: "failed" };
        const text = source.contentText;
        const truncated = text.length > PREVIEW_CHARS;
        return {
          kind: "source",
          title: source.title,
          uri: source.uri,
          html: renderDocument(truncated ? `${text.slice(0, PREVIEW_CHARS)}\n\n…` : text),
          truncated,
        };
      }
      if (event.entityTable === "node") {
        const { node } = await fetchNode(event.entityId);
        if (node.id !== event.entityId) return { kind: "failed" };
        return { kind: "node", title: node.title, type: node.type, summary: node.summary };
      }
      return { kind: "plain" };
    };

    void load()
      .then((detail) => {
        if (!cancelled) setPreview({ event, detail });
      })
      .catch((error) => {
        if (cancelled) return;
        if (error instanceof HttpError && [403, 404].includes(error.status)) {
          onUnavailable(event);
        } else {
          setPreview({ event, detail: { kind: "failed" } });
        }
      });
    return () => { cancelled = true; };
  }, [event, onUnavailable]);

  const info = event ? actionInfo(event.action) : null;
  const styles = info ? toneClasses(info.tone) : null;
  const Icon = info?.icon ?? RefreshCw;

  return (
    <Dialog open={event !== null} onOpenChange={(open) => {
      if (!open) {
        setPreview(null);
        onClose();
      }
    }}>
      <DialogContent
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          restoreFocus();
        }}
        className="max-h-[80vh] gap-0 overflow-hidden rounded-lg border bg-card p-0 shadow-none sm:max-w-xl">
        {event && info && styles ? (
          <div className="flex max-h-[80vh] flex-col">
            <DialogHeader className="border-b px-5 pb-4 pt-5 text-left">
              <DialogTitle className="flex items-center gap-2 text-sm font-medium">
                <Icon className={`size-3.5 shrink-0 ${styles.icon}`} aria-hidden />
                <span
                  className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.06em] ${styles.badge}`}
                >
                  {info.verb}
                </span>
                <span className="text-foreground">{targetLabel(event.entityTable)}</span>
              </DialogTitle>
              <DialogDescription className="pt-1 font-mono text-[11px]">
                {formatActorLabel(event.actorHandle, event.interfaceId)} · {formatWhen(event.createdAt)} ·{" "}
                {new Date(event.createdAt).toLocaleString()}
                <code className="mt-1 block break-all">{event.entityId}</code>
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              {detail.kind === "loading" ? (
                <div className="flex flex-col gap-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-5/6" />
                </div>
              ) : null}
              {detail.kind === "missing" ? (
                <p className="text-sm text-muted-foreground">
                  No preview is available for this record in the current graph.
                </p>
              ) : null}
              {detail.kind === "failed" ? (
                <p role="alert" className="text-sm text-muted-foreground">Could not load this preview. Reopen the event to retry.</p>
              ) : null}
              {detail.kind === "plain" ? (
                <p className="wrap-anywhere text-sm">
                  {event.title || `${info.label} ${targetLabel(event.entityTable).toLowerCase()}.`}
                </p>
              ) : null}
              {detail.kind === "node" ? (
                <div>
                  <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                    {detail.type}
                  </p>
                  <h3 className="mt-1 wrap-anywhere font-serif text-lg leading-snug">{detail.title}</h3>
                  {detail.summary ? (
                    <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
                      {plainText(detail.summary)}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {detail.kind === "source" ? (
                <div>
                  <h3 className="font-serif text-lg leading-snug">{detail.title}</h3>
                  {detail.uri ? (
                    <p className="mt-1 wrap-anywhere font-mono text-[10px] text-muted-foreground">{detail.uri}</p>
                  ) : null}
                  <div
                    className="doc-prose mt-3 border-t pt-3"
                    dangerouslySetInnerHTML={{ __html: detail.html }}
                  />
                  {detail.truncated ? (
                    <p className="mt-2 font-mono text-[10px] text-muted-foreground">
                      Preview truncated. Open the node in the Graph view for the full document.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function RecentActivity({
  events,
  limit,
  expanded = false,
}: {
  events: ActivityEvent[];
  limit?: number;
  expanded?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ActionCategory>("all");

  // Access may have changed since the list loaded. Hide that target on every
  // row until a new scoped snapshot supplies fresh event objects.
  const [unavailable, setUnavailable] = useState<ActivityEvent[]>([]);
  const hideTarget = useCallback((target: ActivityEvent) => {
    setUnavailable((previous) => events.filter((event) =>
      previous.includes(event) ||
      (event.entityTable === target.entityTable && event.entityId === target.entityId),
    ));
  }, [events]);
  const rows = useMemo(() => events.map((event) =>
    unavailable.includes(event) ? { ...event, title: null } : event,
  ), [events, unavailable]);
  const selected = rows.find((event) => event.id === selectedId) ?? null;

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return rows
      .filter((event) => {
        const info = actionInfo(event.action);
        if (expanded && category !== "all" && info.category !== category) return false;
        if (!expanded || !normalized) return true;
        const actor = formatActorLabel(event.actorHandle, event.interfaceId).toLowerCase();
        const target = targetLabel(event.entityTable).toLowerCase();
        return (
          info.verb.toLowerCase().includes(normalized) ||
          info.label.toLowerCase().includes(normalized) ||
          target.includes(normalized) ||
          event.title?.toLowerCase().includes(normalized) ||
          actor.includes(normalized) ||
          event.entityId.toLowerCase().includes(normalized)
        );
      })
      .slice(0, limit);
  }, [rows, expanded, category, query, limit]);

  if (events.length === 0) {
    return (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        No recent activity to show. Save a memory to see it here.
      </p>
    );
  }

  return (
    <>
      {expanded ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5">
          <div className="relative min-w-0 basis-full sm:max-w-xs sm:flex-auto">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Title, ID, action or agent"
              aria-label="Filter activity events"
              className="h-8 w-full rounded-md border bg-background pl-8 pr-7 text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            ) : null}
          </div>
          <div role="group" aria-label="Filter activity category" className="flex flex-wrap items-center gap-1">
            {FILTER_OPTIONS.map((option) => {
              const active = category === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setCategory(option.id)}
                  className={`rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    active
                      ? "border-foreground/30 bg-secondary text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed px-4 py-6 text-[13px] text-muted-foreground">
          <span>No matching activity events.</span>
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setCategory("all");
            }}
            className="font-mono text-[11px] uppercase tracking-[0.06em] text-foreground underline-offset-4 hover:underline"
          >
            Reset filters
          </button>
        </div>
      ) : (
        <ul className="divide-y divide-border/70">
          {filtered.map((event) => {
            const info = actionInfo(event.action);
            const styles = toneClasses(info.tone);
            const Icon = info.icon;
            const actor = formatActorLabel(event.actorHandle, event.interfaceId);
            return (
              <li key={event.id}>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={(e) => {
                    trigger.current = e.currentTarget;
                    setSelectedId(event.id);
                  }}
                  className="group flex w-full min-w-0 items-center gap-2 rounded-sm py-3 text-left transition-colors hover:bg-secondary/35 focus-visible:ring-1 focus-visible:ring-ring sm:gap-3"
                >
                  <Icon className={`hidden size-4 shrink-0 sm:block ${styles.icon}`} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 wrap-anywhere text-sm font-medium">
                      {event.title?.trim() || `${targetLabel(event.entityTable)} ${event.entityId}`}
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span className={`rounded border px-1.5 py-0.5 text-xs ${styles.badge}`}>{info.label}</span>
                      <span className="min-w-0 max-w-full truncate">{actor}</span>
                      {expanded && event.title && (
                        <code className="text-xs" title={event.entityId}>
                          {event.entityId.length > 12 ? `${event.entityId.slice(0, 8)}…` : event.entityId}
                        </code>
                      )}
                      <time className="tabular-nums" dateTime={event.createdAt}>{formatWhen(event.createdAt)}</time>
                    </span>
                  </span>
                  <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground group-hover:text-primary" />
                  <span className="sr-only">View event details</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <EventDialog
        event={selected}
        onUnavailable={hideTarget}
        onClose={() => setSelectedId(null)}
        restoreFocus={() => trigger.current?.focus()}
      />
    </>
  );
}
