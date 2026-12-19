import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Sparkles } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { posthog } from "@/lib/posthog";
import { appLog } from "@/lib/logs";
import {
  deleteCleanupSources,
  fetchCleanupCandidates,
  notifyBillingUpdated,
  retireCleanupNotes,
  type CleanupCandidates,
  type CleanupNoteCategory,
} from "@/lib/api";

const KB = 1024;
const MB = 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 KB";
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / KB))} KB`;
  const mb = bytes / MB;
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

type CleanupTab = "notes" | "imports";
type NoteFilter = "all" | CleanupNoteCategory;

const FILTER_LABELS: Array<{ id: NoteFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "superseded", label: "Replaced" },
  { id: "duplicate", label: "Duplicates" },
  { id: "unused", label: "Never used" },
];

function buildAgentCleanupPrompt(usage: {
  notes: number;
  noteLimit: number | null;
  importedBytes: number;
  importBytesLimit: number | null;
}): string {
  const lines = [
    "Help me clean up space in my personal Trove memory graph without losing important context.",
  ];
  if (usage.noteLimit !== null) {
    lines.push(`Current notes: ${usage.notes.toLocaleString("en-US")} / ${usage.noteLimit.toLocaleString("en-US")}.`);
  }
  if (usage.importBytesLimit !== null) {
    lines.push(`Current imported text: ${formatBytes(usage.importedBytes)} / ${formatBytes(usage.importBytesLimit)}.`);
  }
  lines.push(
    "",
    "Please run /mcp__trove__trove-curate (or lint + review my personal space) and:",
    "1. Retire superseded notes whose replacement is already live using `forget` (history stays intact).",
    "2. Merge any duplicate notes into the strongest note and retire the redundant copy with `forget`.",
    "3. List stale, never-used notes for my confirmation before calling `forget` on them.",
  );
  return lines.join("\n");
}

export function CleanupPanel({
  noteCount,
  noteLimit,
  importedBytes,
  importBytesLimit,
  defaultTab = "notes",
  onUsageChanged,
}: {
  noteCount: number;
  noteLimit: number | null;
  importedBytes: number;
  importBytesLimit: number | null;
  defaultTab?: CleanupTab;
  onUsageChanged: () => void;
}) {
  const [tab, setTab] = useState<CleanupTab>(defaultTab);
  const [filter, setFilter] = useState<NoteFilter>("all");
  const [data, setData] = useState<CleanupCandidates | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(() => new Set());
  const [selectedSourceIds, setSelectedSourceIds] = useState<Set<string>>(() => new Set());
  const [confirmCitedDelete, setConfirmCitedDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const loadCandidates = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchCleanupCandidates();
      setData(result);
    } catch {
      setError("Could not load cleanup suggestions right now. Try refreshing in a moment.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCandidates();
  }, [loadCandidates]);

  const counts = useMemo(() => {
    const notes = data?.notes ?? [];
    return {
      all: notes.length,
      superseded: notes.filter((n) => n.category === "superseded").length,
      duplicate: notes.filter((n) => n.category === "duplicate").length,
      unused: notes.filter((n) => n.category === "unused").length,
    };
  }, [data]);

  const visibleNotes = useMemo(() => {
    const notes = data?.notes ?? [];
    return filter === "all" ? notes : notes.filter((n) => n.category === filter);
  }, [data, filter]);

  const sources = useMemo(() => data?.sources ?? [], [data]);

  const selectedBytes = useMemo(() => {
    let total = 0;
    for (const source of sources) {
      if (selectedSourceIds.has(source.sourceId)) total += source.bytes;
    }
    return total;
  }, [sources, selectedSourceIds]);

  const selectedCitedCount = useMemo(() => {
    let count = 0;
    for (const source of sources) {
      if (selectedSourceIds.has(source.sourceId) && source.citedByCount > 0) count += 1;
    }
    return count;
  }, [sources, selectedSourceIds]);

  const toggleNote = (id: string) => {
    setFeedback(null);
    setSelectedNoteIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSource = (id: string) => {
    setFeedback(null);
    setConfirmCitedDelete(false);
    setSelectedSourceIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllReplaced = () => {
    const replacedIds = (data?.notes ?? [])
      .filter((note) => note.category === "superseded")
      .map((note) => note.nodeId);
    setSelectedNoteIds(new Set(replacedIds));
    setFeedback(null);
  };

  const allVisibleSelected =
    visibleNotes.length > 0 && visibleNotes.every((note) => selectedNoteIds.has(note.nodeId));

  const toggleSelectVisibleNotes = () => {
    setFeedback(null);
    if (allVisibleSelected) {
      setSelectedNoteIds((current) => {
        const next = new Set(current);
        for (const note of visibleNotes) next.delete(note.nodeId);
        return next;
      });
    } else {
      setSelectedNoteIds((current) => {
        const next = new Set(current);
        for (const note of visibleNotes) next.add(note.nodeId);
        return next;
      });
    }
  };

  const handleRetireSelected = async () => {
    if (selectedNoteIds.size === 0 || busy) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const ids = [...selectedNoteIds];
      const result = await retireCleanupNotes(ids, "Cleaned up from Usage & billing");
      posthog.capture("cleanup_notes_retired", { requested_count: ids.length, retired_count: result.retired });
      setSelectedNoteIds(new Set());
      setFeedback(
        result.retired > 0
          ? `Retired ${result.retired.toLocaleString("en-US")} ${result.retired === 1 ? "note" : "notes"} — space freed`
          : "Selected notes were already retired.",
      );
      await loadCandidates();
      onUsageChanged();
      notifyBillingUpdated();
    } catch {
      appLog.error("cleanup retire notes failed", { requested_count: selectedNoteIds.size });
      setError("Could not retire selected notes. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const performDeleteSources = async () => {
    if (selectedSourceIds.size === 0 || busy) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const ids = [...selectedSourceIds];
      const result = await deleteCleanupSources(ids);
      posthog.capture("cleanup_imports_deleted", {
        requested_count: ids.length,
        deleted_count: result.deleted,
        freed_bytes: result.freedBytes,
      });
      setSelectedSourceIds(new Set());
      setConfirmCitedDelete(false);
      setFeedback(
        result.deleted > 0
          ? `Removed ${result.deleted.toLocaleString("en-US")} ${result.deleted === 1 ? "import" : "imports"} — freed ${formatBytes(result.freedBytes)}`
          : "Selected imports were already removed.",
      );
      await loadCandidates();
      onUsageChanged();
      notifyBillingUpdated();
    } catch {
      appLog.error("cleanup delete imports failed", { requested_count: selectedSourceIds.size });
      setError("Could not remove selected imports. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteClick = () => {
    if (selectedSourceIds.size === 0 || busy) return;
    if (selectedCitedCount > 0 && !confirmCitedDelete) {
      setConfirmCitedDelete(true);
      return;
    }
    void performDeleteSources();
  };

  const currentLiveNotes = data?.totals.liveNotes ?? noteCount;
  const currentImportedBytes = data?.totals.importedBytes ?? importedBytes;
  const projectedNotes = Math.max(0, currentLiveNotes - selectedNoteIds.size);
  const projectedBytes = Math.max(0, currentImportedBytes - selectedBytes);

  const copyPrompt = () => {
    const prompt = buildAgentCleanupPrompt({
      notes: currentLiveNotes,
      noteLimit,
      importedBytes: currentImportedBytes,
      importBytesLimit,
    });
    void navigator.clipboard.writeText(prompt).then(() => {
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 2000);
    });
  };

  return (
    <section id="cleanup" className="mt-10 scroll-mt-20 border-t pt-8">
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-baseline sm:justify-between">
        <div>
          <h3 className="font-display text-base font-medium tracking-[-0.02em]">Clean up space</h3>
          <p className="mt-1 max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">
            Retiring a note keeps its history while freeing a slot. Removing an import permanently deletes its raw document text.
          </p>
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">Personal space only</span>
      </div>

      {/* Editorial underline tab switcher */}
      <div className="mt-5 flex items-center gap-5 border-b" role="tablist" aria-label="Cleanup categories">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "notes"}
          onClick={() => {
            setTab("notes");
            setConfirmCitedDelete(false);
          }}
          className={`relative pb-2.5 text-[13px] transition-colors ${
            tab === "notes" ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Notes to retire
          <span className="ml-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
            {counts.all}
          </span>
          {tab === "notes" ? (
            <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-[var(--cta-bg)]" />
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "imports"}
          onClick={() => {
            setTab("imports");
            setConfirmCitedDelete(false);
          }}
          className={`relative pb-2.5 text-[13px] transition-colors ${
            tab === "imports" ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Largest imports
          <span className="ml-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
            {sources.length}
          </span>
          {tab === "imports" ? (
            <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-[var(--cta-bg)]" />
          ) : null}
        </button>
      </div>

      {feedback ? (
        <div role="status" className="mt-4 flex items-center gap-2 text-[13px] text-emerald-400">
          <span className="size-1.5 rounded-full bg-[var(--cta-bg)]" aria-hidden />
          <span>{feedback}</span>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-4 text-[13px] text-[var(--signal)]">{error}</p>
      ) : null}

      {loading ? (
        <div className="mt-5 flex flex-col gap-3">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : tab === "notes" ? (
        <div className="mt-4">
          {/* Filter pills + bulk shortcuts */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {FILTER_LABELS.map((item) => {
                const count = counts[item.id];
                const active = filter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setFilter(item.id)}
                    className={`h-7 rounded-md border px-2.5 text-[12px] transition-colors ${
                      active
                        ? "border-foreground/30 bg-secondary font-medium text-foreground"
                        : "border-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                    }`}
                  >
                    {item.label}
                    <span className="ml-1.5 font-mono text-[11px] tabular-nums opacity-75">{count}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-3 text-[12px]">
              {counts.superseded > 0 ? (
                <button
                  type="button"
                  onClick={selectAllReplaced}
                  className="text-[var(--signal)] underline-offset-4 transition-colors hover:underline"
                >
                  Select all replaced ({counts.superseded})
                </button>
              ) : null}
              {visibleNotes.length > 0 ? (
                <button
                  type="button"
                  onClick={toggleSelectVisibleNotes}
                  className="text-muted-foreground transition-colors hover:text-foreground"
                >
                  {allVisibleSelected ? "Clear visible" : "Select visible"}
                </button>
              ) : null}
            </div>
          </div>

          {/* Live space preview & action bar */}
          {selectedNoteIds.size > 0 ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-y bg-secondary/40 px-3 py-2.5 text-[13px]">
              <span className="font-mono text-[12px] tabular-nums text-foreground">
                Retiring {selectedNoteIds.size.toLocaleString("en-US")}{" "}
                {selectedNoteIds.size === 1 ? "note" : "notes"} →{" "}
                <strong className={noteLimit !== null && projectedNotes < noteLimit ? "font-medium text-emerald-400" : "font-medium"}>
                  {projectedNotes.toLocaleString("en-US")}
                </strong>
                {noteLimit !== null ? ` / ${noteLimit.toLocaleString("en-US")} notes` : " live notes"}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSelectedNoteIds(new Set())}
                  className="h-8 rounded-md px-2.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRetireSelected()}
                  className="h-8 rounded-md bg-[var(--cta-bg)] px-3.5 text-[12px] font-medium text-[var(--cta-fg)] transition-opacity hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
                >
                  {busy ? "Retiring…" : "Retire selected"}
                </button>
              </div>
            </div>
          ) : null}

          {visibleNotes.length === 0 ? (
            <p className="py-8 text-[13px] text-muted-foreground">
              {counts.all === 0
                ? "Nothing obvious to retire right now — your notes are active and unique."
                : "No notes match this filter."}
            </p>
          ) : (
            <ul className="mt-3 divide-y border-t">
              {visibleNotes.map((note) => {
                const checked = selectedNoteIds.has(note.nodeId);
                const isReplaced = note.category === "superseded";
                return (
                  <li key={note.nodeId}>
                    <label className="flex cursor-pointer items-start gap-3 py-3 transition-colors hover:bg-secondary/30">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleNote(note.nodeId)}
                        className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[var(--cta-bg)]"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          {isReplaced ? (
                            <span className="size-1.5 shrink-0 rounded-full bg-[var(--signal)]" aria-hidden />
                          ) : null}
                          <span
                            className={`truncate text-[13px] font-medium ${
                              isReplaced ? "text-muted-foreground line-through decoration-[var(--signal)]/60" : "text-foreground"
                            }`}
                          >
                            {note.title}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[12px] text-muted-foreground">{note.reason}</p>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatShortDate(note.updatedAt)}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <div className="mt-4">
          {selectedSourceIds.size > 0 ? (
            <div className="mb-4 border-y bg-secondary/40 px-3 py-2.5 text-[13px]">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="font-mono text-[12px] tabular-nums text-foreground">
                  Removing {selectedSourceIds.size.toLocaleString("en-US")}{" "}
                  {selectedSourceIds.size === 1 ? "import" : "imports"} → frees{" "}
                  <strong className="font-medium text-emerald-400">{formatBytes(selectedBytes)}</strong>
                  {importBytesLimit !== null
                    ? ` (${formatBytes(projectedBytes)} / ${formatBytes(importBytesLimit)})`
                    : ""}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setSelectedSourceIds(new Set());
                      setConfirmCitedDelete(false);
                    }}
                    className="h-8 rounded-md px-2.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    Clear
                  </button>
                  {!confirmCitedDelete ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleDeleteClick}
                      className="h-8 rounded-md border border-[var(--signal)]/50 bg-[var(--signal)]/15 px-3.5 text-[12px] font-medium text-foreground transition-colors hover:bg-[var(--signal)]/25 active:scale-[0.98] disabled:opacity-50"
                    >
                      {busy ? "Deleting…" : "Delete selected"}
                    </button>
                  ) : null}
                </div>
              </div>

              {confirmCitedDelete ? (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--signal)]/30 pt-2.5 text-[12px]">
                  <p className="max-w-[60ch] text-foreground/90">
                    {selectedCitedCount === 1
                      ? "1 selected import is cited by live notes."
                      : `${selectedCitedCount} selected imports are cited by live notes.`}{" "}
                    Your notes will stay, without those source excerpts.
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmCitedDelete(false)}
                      className="h-7 rounded-md px-2.5 text-[12px] text-muted-foreground hover:text-foreground"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void performDeleteSources()}
                      className="h-7 rounded-md bg-[var(--signal)] px-3 text-[12px] font-medium text-[var(--cta-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      {busy ? "Deleting…" : "Confirm delete"}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {sources.length === 0 ? (
            <p className="py-8 text-[13px] text-muted-foreground">
              No imported documents in your personal space.
            </p>
          ) : (
            <ul className="divide-y border-t">
              {sources.map((source) => {
                const checked = selectedSourceIds.has(source.sourceId);
                const cited = source.citedByCount > 0;
                return (
                  <li key={source.sourceId}>
                    <label className="flex cursor-pointer items-center gap-3 py-3 transition-colors hover:bg-secondary/30">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSource(source.sourceId)}
                        className="size-4 shrink-0 cursor-pointer accent-[var(--cta-bg)]"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[13px] font-medium text-foreground">
                            {source.title}
                          </span>
                          <span
                            className={`shrink-0 rounded-md px-2 py-0.5 font-mono text-[10px] ${
                              cited
                                ? "bg-[var(--signal)]/15 text-[var(--signal)]"
                                : "bg-emerald-500/10 text-emerald-400"
                            }`}
                          >
                            {cited
                              ? `Cited by ${source.citedByCount} ${source.citedByCount === 1 ? "note" : "notes"}`
                              : "Not cited"}
                          </span>
                        </div>
                        <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                          Added {formatShortDate(source.createdAt)}
                        </p>
                      </div>
                      <span className="shrink-0 font-mono text-[12px] font-medium tabular-nums text-foreground">
                        {formatBytes(source.bytes)}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* Compact "Let Claude clean up" strip */}
      <div className="mt-6 flex flex-col gap-3 border-t pt-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-2.5">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-[var(--cta-bg)]" aria-hidden />
          <div>
            <p className="text-[13px] font-medium text-foreground">Let Claude clean up</p>
            <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">
              Copy a prompt for Claude Code or Cursor to review, merge duplicates, and retire old notes with{" "}
              <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">/mcp__trove__trove-curate</code>.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={copyPrompt}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 self-start rounded-md border px-3 text-[12px] font-medium text-foreground transition-colors hover:bg-secondary sm:self-center"
        >
          {copiedPrompt ? (
            <>
              <Check className="size-3.5 text-[var(--cta-bg)]" aria-hidden />
              Copied
            </>
          ) : (
            <>
              <Copy className="size-3.5 text-muted-foreground" aria-hidden />
              Copy prompt
            </>
          )}
        </button>
      </div>
    </section>
  );
}
