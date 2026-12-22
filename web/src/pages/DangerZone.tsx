import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RotateCcw, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  HttpError,
  deleteAccount,
  fetchPersonalStats,
  notifyBillingUpdated,
  resetMemory,
  type ResetMemoryResponse,
  type Stats,
} from "@/lib/api";
import { getRuntimeConfig } from "@/lib/runtimeConfig";
import { posthog } from "@/lib/posthog";
import { appLog } from "@/lib/logs";

const RESET_PHRASE = "reset memory";
const FALLBACK_DELETE_PHRASE = "delete my account";

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? singular : plural}`;
}

export function DangerZone({
  email,
  hasTeam,
  onOpenUsage,
  onMemoryReset,
  onAccountDeleted,
}: {
  email: string | null;
  hasTeam: boolean;
  onOpenUsage?: () => void;
  onMemoryReset: () => void;
  onAccountDeleted: () => Promise<void> | void;
}) {
  const { billingEnabled } = getRuntimeConfig();
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);

  const [resetOpen, setResetOpen] = useState(false);
  const [resetInput, setResetInput] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetFeedback, setResetFeedback] = useState<string | null>(null);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteInput, setDeleteInput] = useState("");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<{ code?: string; message: string } | null>(null);

  const loadPersonalStats = useCallback(async () => {
    setStatsLoading(true);
    try {
      const next = await fetchPersonalStats();
      setStats(next);
    } catch {
      setStats(null);
    } finally {
      setStatsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPersonalStats();
  }, [loadPersonalStats]);

  const deleteConfirmPhrase = email?.trim() ? email.trim() : FALLBACK_DELETE_PHRASE;
  const resetMatches = resetInput.trim().toLowerCase() === RESET_PHRASE;
  const deleteMatches = deleteInput.trim().toLowerCase() === deleteConfirmPhrase.toLowerCase();

  const handleResetOpenChange = (open: boolean) => {
    if (resetBusy) return;
    setResetOpen(open);
    if (!open) {
      setResetInput("");
      setResetError(null);
    }
  };

  const handleDeleteOpenChange = (open: boolean) => {
    if (deleteBusy) return;
    setDeleteOpen(open);
    if (!open) {
      setDeleteInput("");
      setDeleteError(null);
    }
  };

  const submitReset = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!resetMatches || resetBusy) return;
    setResetBusy(true);
    setResetError(null);
    setResetFeedback(null);
    try {
      const result: ResetMemoryResponse = await resetMemory(resetInput.trim());
      posthog.capture("memory_reset_completed", {
        deleted_nodes: result.deletedNodes,
        deleted_edges: result.deletedEdges,
        deleted_sources: result.deletedSources,
      });
      appLog.info("memory reset completed", {
        deleted_nodes: result.deletedNodes,
        deleted_sources: result.deletedSources,
      });
      setResetOpen(false);
      setResetInput("");
      const summary = [
        pluralize(result.deletedNodes, "note"),
        pluralize(result.deletedEdges, "link"),
        pluralize(result.deletedSources, "source"),
      ].join(", ");
      setResetFeedback(
        result.deletedNodes === 0 && result.deletedEdges === 0 && result.deletedSources === 0
          ? "Your personal memory space was already empty."
          : `Memory reset complete — removed ${summary}. Your account and API keys were kept.`,
      );
      onMemoryReset();
      notifyBillingUpdated();
      await loadPersonalStats();
    } catch (cause) {
      appLog.error("memory reset failed");
      setResetError(
        cause instanceof Error ? cause.message : "Could not reset memory right now. Try again in a moment.",
      );
    } finally {
      setResetBusy(false);
    }
  };

  const submitDelete = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!deleteMatches || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const result = await deleteAccount(deleteInput.trim());
      posthog.capture("account_deleted", {
        deleted_nodes: result.deletedNodes,
        deleted_sources: result.deletedSources,
        subscription_cancelled: result.subscriptionCancelled,
      });
      posthog.reset();
      await onAccountDeleted();
    } catch (cause) {
      appLog.error("account deletion failed");
      if (cause instanceof HttpError) {
        setDeleteError({ code: cause.code, message: cause.message });
      } else {
        setDeleteError({
          message: cause instanceof Error ? cause.message : "Could not delete your account right now. Try again in a moment.",
        });
      }
      setDeleteBusy(false);
    }
  };

  const totals = stats?.totals;
  const isAlreadyEmpty = totals != null && totals.nodes === 0 && totals.ingests === 0 && totals.edges === 0;

  return (
    <div>
      <div>
        <h2 className="font-display text-xl font-medium tracking-[-0.025em]">Danger zone</h2>
        <p className="mt-1.5 max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">
          Permanent actions for your personal memory graph and Trove account.
        </p>
      </div>

      {/* Top warning callout (Plausible / Railway pattern) */}
      <div
        role="note"
        className="mt-6 flex items-start gap-3 rounded-lg border border-destructive/35 bg-destructive/[0.07] px-4 py-3.5"
      >
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        <div className="min-w-0 text-[13px] leading-relaxed">
          <p className="font-medium text-foreground">Irreversible actions</p>
          <p className="mt-0.5 text-muted-foreground">
            Resetting memory or deleting your account permanently removes data and cannot be undone.
            {hasTeam ? " Shared team memories remain in their workspace." : ""}
          </p>
        </div>
      </div>

      {resetFeedback ? (
        <div
          role="status"
          className="mt-5 flex items-center gap-2.5 rounded-lg border border-primary/30 bg-primary/[0.06] px-4 py-3 text-[13px] text-primary"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
          <span>{resetFeedback}</span>
        </div>
      ) : null}

      {/* Divided danger-zone container (Railway / Mistral AI pattern) */}
      <div className="mt-6 divide-y divide-destructive/20 rounded-lg border border-destructive/35 bg-card">
        {/* Row 1: Reset memory */}
        <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-foreground">Reset memory</h3>
            <p className="mt-1 max-w-[60ch] text-[13px] leading-relaxed text-muted-foreground">
              Permanently erase every note, link, imported document, uploaded file, saved view, recall receipt, learned
              skill, and workspace policy in your personal space. Your account
              {billingEnabled ? ", billing plan," : ""} and API keys stay intact.
            </p>
            <div className="mt-2.5">
              {statsLoading ? (
                <Skeleton className="h-4 w-48" />
              ) : totals ? (
                <p className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {isAlreadyEmpty
                    ? "Personal space is empty"
                    : `${pluralize(totals.nodes, "note")} · ${pluralize(totals.edges, "link")} · ${pluralize(totals.ingests, "source")} · ${pluralize(totals.views, "view")}`}
                </p>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setResetError(null);
              setResetInput("");
              setResetOpen(true);
            }}
            className="inline-flex h-9 shrink-0 items-center justify-center gap-2 self-start rounded-md border border-destructive/45 bg-destructive/10 px-3.5 text-[13px] font-medium text-destructive transition-colors hover:bg-destructive/20 active:scale-[0.98] sm:self-center"
          >
            <RotateCcw className="size-3.5" aria-hidden />
            Reset memory
          </button>
        </div>

        {/* Row 2: Delete account */}
        <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-foreground">Delete account</h3>
            <p className="mt-1 max-w-[60ch] text-[13px] leading-relaxed text-muted-foreground">
              Permanently delete your Trove account, all personal memories and uploaded media, all API keys,
              {billingEnabled ? " team memberships, and any active paid subscription." : " and team memberships."}
            </p>
            {email ? (
              <p className="mt-2.5 font-mono text-[11px] text-muted-foreground">
                Account: {email}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => {
              setDeleteError(null);
              setDeleteInput("");
              setDeleteOpen(true);
            }}
            className="inline-flex h-9 shrink-0 items-center justify-center gap-2 self-start rounded-md bg-destructive px-3.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 active:scale-[0.98] sm:self-center"
          >
            <Trash2 className="size-3.5" aria-hidden />
            Delete account
          </button>
        </div>
      </div>

      {/* Confirmation Modal 1: Reset memory (Render / Lovable / Lindy pattern) */}
      <Dialog open={resetOpen} onOpenChange={handleResetOpenChange}>
        <DialogContent className="border border-border bg-card sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="font-display text-lg font-medium tracking-[-0.02em]">
              Reset your memory
            </DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed">
              This action is permanent and cannot be undone.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={submitReset} className="flex flex-col gap-4">
            <div className="rounded-md border border-destructive/25 bg-destructive/[0.07] px-3.5 py-3 text-[12px] leading-relaxed">
              <p className="font-medium text-destructive">This will permanently remove:</p>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 text-muted-foreground">
                <li>
                  All notes, revisions, links, and saved views in your personal space
                  {totals && totals.nodes > 0 ? ` (${pluralize(totals.nodes, "note")})` : ""}
                </li>
                <li>All imported documents, uploaded files, and activity history</li>
                <li>Personal workspace policies, recall receipts, learned skills, and pending jobs</li>
              </ul>
              <p className="mt-2.5 border-t border-destructive/15 pt-2 text-muted-foreground">
                Your account{billingEnabled ? ", billing plan," : ""} and API keys
                {hasTeam ? ", plus shared team memories," : ""} will stay intact.
              </p>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] text-muted-foreground">
                Type{" "}
                <code className="rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[12px] text-destructive">
                  {RESET_PHRASE}
                </code>{" "}
                to confirm
              </span>
              <input
                type="text"
                value={resetInput}
                onChange={(event) => setResetInput(event.target.value)}
                placeholder={RESET_PHRASE}
                autoComplete="off"
                spellCheck={false}
                autoFocus
                disabled={resetBusy}
                className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-[13px] text-foreground outline-none placeholder:text-muted-foreground/50 focus:border-destructive/60 focus:ring-2 focus:ring-destructive/20 disabled:opacity-50"
              />
            </label>

            {resetError ? (
              <p role="alert" className="text-[12px] leading-relaxed text-destructive">
                {resetError}
              </p>
            ) : null}

            <DialogFooter className="pt-1">
              <button
                type="button"
                disabled={resetBusy}
                onClick={() => handleResetOpenChange(false)}
                className="h-9 rounded-md border px-3.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!resetMatches || resetBusy}
                className="h-9 rounded-md bg-destructive px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {resetBusy ? "Resetting…" : "Reset memory"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Confirmation Modal 2: Delete account (Render / Lovable / Lindy / Manus pattern) */}
      <Dialog open={deleteOpen} onOpenChange={handleDeleteOpenChange}>
        <DialogContent className="border border-border bg-card sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="font-display text-lg font-medium tracking-[-0.02em]">
              Delete your account
            </DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed">
              This action is permanent and cannot be undone.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={submitDelete} className="flex flex-col gap-4">
            <div className="rounded-md border border-destructive/25 bg-destructive/[0.07] px-3.5 py-3 text-[12px] leading-relaxed">
              <p className="font-medium text-destructive">This will permanently delete:</p>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 text-muted-foreground">
                <li>Your Trove account and sign-in credentials immediately</li>
                <li>All personal memories, imported documents, uploaded media, policies, and skills</li>
                <li>All API keys (connected agents will lose access immediately)</li>
                {billingEnabled ? <li>Any active paid subscription (cancelled immediately)</li> : null}
                <li>Your team memberships{hasTeam ? " (shared team memories remain with the workspace)" : ""}</li>
              </ul>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] text-muted-foreground">
                Type{" "}
                <code className="break-all rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[12px] text-destructive">
                  {deleteConfirmPhrase}
                </code>{" "}
                to confirm
              </span>
              <input
                type="text"
                value={deleteInput}
                onChange={(event) => setDeleteInput(event.target.value)}
                placeholder={deleteConfirmPhrase}
                autoComplete="off"
                spellCheck={false}
                autoFocus
                disabled={deleteBusy}
                className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-[13px] text-foreground outline-none placeholder:text-muted-foreground/50 focus:border-destructive/60 focus:ring-2 focus:ring-destructive/20 disabled:opacity-50"
              />
            </label>

            {deleteError ? (
              <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-[12px] leading-relaxed text-destructive">
                <p>{deleteError.message}</p>
                {deleteError.code === "subscription_cancel_failed" && onOpenUsage ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDeleteOpen(false);
                      onOpenUsage();
                    }}
                    className="mt-2 font-medium text-foreground underline underline-offset-4 hover:opacity-80"
                  >
                    Open {billingEnabled ? "Usage & billing" : "Usage"} →
                  </button>
                ) : null}
              </div>
            ) : null}

            <DialogFooter className="pt-1">
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => handleDeleteOpenChange(false)}
                className="h-9 rounded-md border px-3.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!deleteMatches || deleteBusy}
                className="h-9 rounded-md bg-destructive px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {deleteBusy ? "Deleting account…" : "Delete account"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
