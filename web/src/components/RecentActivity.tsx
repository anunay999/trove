import { useEffect, useState } from "react";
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
import { fetchNode, fetchSource, type Stats } from "@/lib/api";

type ActivityEvent = Stats["recentEvents"][number];

const ACTION_META: Record<string, { label: string; dotClass: string }> = {
  capture: { label: "Saved", dotClass: "bg-[var(--cta-bg)]" },
  create_node: { label: "Saved", dotClass: "bg-[var(--cta-bg)]" },
  update: { label: "Updated", dotClass: "bg-foreground/60" },
  update_node: { label: "Updated", dotClass: "bg-foreground/60" },
  ingest: { label: "Added source", dotClass: "bg-[var(--cta-bg)]/80" },
  link: { label: "Linked", dotClass: "bg-muted-foreground/70" },
  annotate: { label: "Cited", dotClass: "bg-[var(--cta-bg)]/80" },
  share: { label: "Shared", dotClass: "bg-[var(--cta-bg)]" },
  unshare: { label: "Made private", dotClass: "bg-muted-foreground/70" },
  invalidate_edge: { label: "Replaced", dotClass: "bg-[var(--signal)]" },
  tombstone: { label: "Removed", dotClass: "bg-[var(--signal)]" },
  restore: { label: "Restored", dotClass: "bg-[var(--cta-bg)]" },
};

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

function actionInfo(action: string): { label: string; dotClass: string } {
  return (
    ACTION_META[action] ?? {
      label: action.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase()),
      dotClass: "bg-muted-foreground/60",
    }
  );
}

function targetLabel(entityTable: string): string {
  return TARGET_LABEL[entityTable] ?? entityTable.replaceAll("_", " ");
}

type EventDetail =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "plain" }
  | { kind: "source"; title: string; uri: string | null; html: string; truncated: boolean }
  | { kind: "node"; title: string; type: string; summary: string | null };

const PREVIEW_CHARS = 6000;

function EventDialog({ event, onClose }: { event: ActivityEvent | null; onClose: () => void }) {
  const [detail, setDetail] = useState<EventDetail>({ kind: "loading" });

  useEffect(() => {
    if (!event) return;
    let cancelled = false;
    setDetail({ kind: "loading" });

    const load = async () => {
      try {
        if (event.entityTable === "source") {
          const source = await fetchSource(event.entityId);
          // An episode is one entry of a logical file; show the entry itself,
          // it is exactly what this ingest event wrote.
          const text = source.contentText;
          const truncated = text.length > PREVIEW_CHARS;
          if (!cancelled) {
            setDetail({
              kind: "source",
              title: source.title,
              uri: source.uri,
              html: renderDocument(truncated ? `${text.slice(0, PREVIEW_CHARS)}\n\n…` : text),
              truncated,
            });
          }
          return;
        }
        if (event.entityTable === "node") {
          const node = await fetchNode(event.entityId);
          if (!cancelled) {
            setDetail({
              kind: "node",
              title: node.node.title,
              type: node.node.type,
              summary: node.node.summary,
            });
          }
          return;
        }
        if (!cancelled) setDetail({ kind: "plain" });
      } catch {
        if (!cancelled) setDetail({ kind: "missing" });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [event]);

  return (
    <Dialog open={event !== null} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-h-[80vh] gap-0 overflow-hidden rounded-lg border bg-card p-0 shadow-none sm:max-w-xl">
        {event ? (
          <div className="flex max-h-[80vh] flex-col">
            <DialogHeader className="border-b px-5 pb-4 pt-5 text-left">
              <DialogTitle className="flex items-center gap-2.5 text-sm font-medium">
                <span className={`size-1.5 shrink-0 rounded-full ${actionInfo(event.action).dotClass}`} aria-hidden />
                <span>{actionInfo(event.action).label}</span>
                <span className="text-muted-foreground">{targetLabel(event.entityTable)}</span>
              </DialogTitle>
              <DialogDescription className="pt-1 font-mono text-[11px]">
                {formatActorLabel(event.actorHandle, event.interfaceId)} · {formatWhen(event.createdAt)} ·{" "}
                {new Date(event.createdAt).toLocaleString()}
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
                  This record no longer exists. It was likely test data that has since been cleaned
                  up, or a soft-deleted entry; the audit event remains as history.
                </p>
              ) : null}
              {detail.kind === "plain" ? (
                <p className="text-sm text-muted-foreground">
                  {actionInfo(event.action).label} {targetLabel(event.entityTable).toLowerCase()}.
                </p>
              ) : null}
              {detail.kind === "node" ? (
                <div>
                  <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                    {detail.type}
                  </p>
                  <h3 className="mt-1 font-serif text-lg leading-snug">{detail.title}</h3>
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
                    <p className="mt-1 font-mono text-[10px] text-muted-foreground">{detail.uri}</p>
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

export function RecentActivity({ stats, limit = 6 }: { stats: Stats; limit?: number }) {
  const [selected, setSelected] = useState<ActivityEvent | null>(null);
  const rows = stats.recentEvents.slice(0, limit);

  if (rows.length === 0) {
    return (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        No activity yet. Connect an agent and save your first memory to see live updates here.
      </p>
    );
  }

  return (
    <>
      <ul className="divide-y divide-border/70">
        {rows.map((event) => {
          const info = actionInfo(event.action);
          return (
            <li key={event.id}>
              <button
                type="button"
                onClick={() => setSelected(event)}
                className="flex w-full items-center gap-3 py-2.5 text-left transition-colors hover:text-foreground"
              >
                <span className={`size-1.5 shrink-0 rounded-full ${info.dotClass}`} aria-hidden />
                <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
                  <span className="font-medium">{info.label}</span>{" "}
                  <span className="text-muted-foreground">{targetLabel(event.entityTable).toLowerCase()}</span>
                </span>
                <span className="hidden max-w-28 shrink-0 truncate text-[12px] text-muted-foreground sm:inline">
                  {formatActorLabel(event.actorHandle, event.interfaceId)}
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  {formatWhen(event.createdAt)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <EventDialog event={selected} onClose={() => setSelected(null)} />
    </>
  );
}

