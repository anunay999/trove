import { useCallback, useEffect, useRef, useState } from "react";
import { CleanupPanel } from "@/components/CleanupPanel";
import { Skeleton } from "@/components/ui/skeleton";
import { posthog } from "@/lib/posthog";
import {
  BILLING_UPDATED_EVENT,
  fetchBilling,
  openBillingPortal,
  startCheckout,
  type BillingInterval,
  type BillingState,
  type PlanSummary,
} from "@/lib/api";

const MB = 1024 * 1024;

function formatMb(bytes: number): string {
  const mb = bytes / MB;
  if (mb === 0) return "0 MB";
  if (mb < 0.1) return "<0.1 MB";
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function formatLimitCount(value: number | null): string {
  return value === null ? "Unlimited" : value.toLocaleString("en-US");
}

function formatLimitBytes(value: number | null): string {
  return value === null ? "Unlimited" : formatMb(value);
}

function formatUtcDate(iso: string, includeYear: boolean): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" } : {}),
    timeZone: "UTC",
  });
}

function UsageRow({
  label,
  description,
  usedText,
  limitText,
  share,
  nearLimit,
  hint,
}: {
  label: string;
  description: string;
  usedText: string;
  limitText: string;
  share: number;
  nearLimit: boolean;
  hint?: string;
}) {
  const pct = Math.min(100, Math.round(Math.max(0, share) * 100));
  return (
    <div className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <span className="text-[13px] font-medium text-foreground">{label}</span>
          <span className="ml-2 text-[12px] text-muted-foreground">{description}</span>
        </div>
        <span className={`font-mono text-[12px] tabular-nums ${nearLimit ? "text-[var(--signal)]" : "text-muted-foreground"}`}>
          <strong className="font-medium text-foreground">{usedText}</strong> / {limitText}
          <span className="ml-2 text-[11px] text-muted-foreground">({pct}%)</span>
        </span>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
        <div
          className={`h-full rounded-full transition-[width] duration-300 ${nearLimit ? "bg-[var(--signal)]" : "bg-[var(--cta-bg)]"}`}
          style={{ width: `${Math.min(1, Math.max(0, share)) * 100}%` }}
        />
      </div>
      {hint ? <p className="mt-2 text-[12px] leading-relaxed text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function PlanComparison({ plans, activePlanId }: { plans: PlanSummary[]; activePlanId: "free" | "pro" }) {
  if (plans.length === 0) return null;
  return (
    <section className="mt-10 border-t pt-8">
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="text-sm font-medium">Plans</h3>
        <span className="font-mono text-[11px] text-muted-foreground">USD · tax calculated at checkout</span>
      </div>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-left text-[13px]">
          <thead>
            <tr className="border-b font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
              <th className="py-2.5 pr-4 font-medium">Plan</th>
              <th className="px-4 py-2.5 font-medium">Price</th>
              <th className="px-4 py-2.5 font-medium">Notes</th>
              <th className="px-4 py-2.5 font-medium">Imported text</th>
              <th className="px-4 py-2.5 font-medium">Media storage</th>
              <th className="px-4 py-2.5 font-medium">Recalls / mo</th>
              <th className="px-4 py-2.5 font-medium">Graph chat / mo</th>
              <th className="py-2.5 pl-4 font-medium">Media / mo</th>
            </tr>
          </thead>
          <tbody className="divide-y font-mono text-[12px] tabular-nums">
            {plans.map((p) => {
              const isCurrent = p.id === activePlanId;
              const price = p.priceUsdMonthly === 0
                ? "$0"
                : p.priceUsdYearly > 0
                  ? `$${p.priceUsdMonthly}/mo · $${p.priceUsdYearly}/yr`
                  : `$${p.priceUsdMonthly}/mo`;
              return (
                <tr key={p.id} className={isCurrent ? "text-foreground" : "text-muted-foreground"}>
                  <td className="py-3 pr-4 font-sans text-[13px] font-medium">
                    <span className="inline-flex items-center gap-2">
                      {p.name}
                      {isCurrent ? (
                        <span className="rounded-md bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-normal text-emerald-400">
                          current
                        </span>
                      ) : null}
                    </span>
                  </td>
                  <td className="px-4 py-3">{price}</td>
                  <td className="px-4 py-3">{formatLimitCount(p.noteLimit)}</td>
                  <td className="px-4 py-3">{formatLimitBytes(p.importBytesLimit)}</td>
                  <td className="px-4 py-3">{formatLimitBytes(p.storageBytesLimit)}</td>
                  <td className="px-4 py-3">{formatLimitCount(p.monthlyRecallLimit)}</td>
                  <td className="px-4 py-3">{formatLimitCount(p.monthlyChatLimit)}</td>
                  <td className="py-3 pl-4">{formatLimitCount(p.monthlyMediaIngestLimit)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * Usage & billing view inside Settings (/usage). Groups persistent storage
 * quotas separately from monthly-resetting allowances, alongside plan status
 * and Dodo checkout/portal actions.
 */
export function PlanCard({ space }: { space?: string | null }) {
  const [billing, setBilling] = useState<BillingState | null | "loading">("loading");
  const [interval, setInterval] = useState<BillingInterval>("monthly");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState<boolean>(() => window.location.hash === "#cleanup");
  const [pendingScrollToCleanup, setPendingScrollToCleanup] = useState<boolean>(() => window.location.hash === "#cleanup");
  const autoOpenedForPressure = useRef(false);
  const justPaid = new URLSearchParams(window.location.search).get("billing") === "done";

  const refreshBilling = useCallback(() => {
    void fetchBilling()
      .then((next) => {
        setBilling(next);
        if (next.enabled && !autoOpenedForPressure.current) {
          const { notes, limit, importedBytes, importBytesLimit } = next.usage;
          const noteHot = limit !== null && limit > 0 && notes / limit >= 0.8;
          const importHot = importBytesLimit !== null && importBytesLimit > 0 && importedBytes / importBytesLimit >= 0.8;
          if (noteHot || importHot) {
            autoOpenedForPressure.current = true;
            setCleanupOpen(true);
          }
        }
      })
      .catch(() => setBilling(null));
  }, []);

  useEffect(() => {
    refreshBilling();
    const onUpdated = () => refreshBilling();
    window.addEventListener(BILLING_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(BILLING_UPDATED_EVENT, onUpdated);
  }, [refreshBilling]);

  useEffect(() => {
    const onHashChange = () => {
      if (window.location.hash === "#cleanup") {
        setCleanupOpen(true);
        setPendingScrollToCleanup(true);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (!cleanupOpen || !pendingScrollToCleanup || billing === "loading") return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById("cleanup")?.scrollIntoView({ behavior: "smooth", block: "start" });
      setPendingScrollToCleanup(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [cleanupOpen, pendingScrollToCleanup, billing]);

  if (billing === "loading") {
    return (
      <div className="flex flex-col gap-6">
        <Skeleton className="h-14 w-72 max-w-full" />
        <div className="flex flex-col gap-4 border-t pt-6">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      </div>
    );
  }

  if (!billing) {
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        Could not load your plan limits.{" "}
        <button type="button" className="underline" onClick={refreshBilling}>Retry</button>
      </p>
    );
  }

  if (!billing.enabled) {
    return (
      <div>
        <h2 className="font-display text-xl font-medium tracking-[-0.025em]">Usage &amp; billing</h2>
        <p className="mt-2 max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">
          Billing is off on this deployment. Self-hosted instances run with unlimited notes, imported text, recalls, and graph chat.
        </p>
      </div>
    );
  }

  const go = async (action: () => Promise<{ url: string }>) => {
    setBusy(true);
    setError(null);
    try {
      window.location.assign((await action()).url);
    } catch {
      setError("The payment page could not be opened. Try again in a minute.");
      setBusy(false);
    }
  };

  const plan = billing.plans.find((candidate) => candidate.id === billing.plan);
  const pro = billing.plans.find((candidate) => candidate.id === "pro");
  const {
    notes,
    limit,
    importedBytes,
    importBytesLimit,
    storageBytes,
    storageBytesLimit,
    recalls,
    recallLimit,
    chats,
    chatLimit,
    mediaIngests,
    mediaIngestLimit,
    recallsResetAt,
  } = billing.usage;

  const noteShare = limit ? Math.min(1, notes / limit) : 0;
  const importShare = importBytesLimit ? Math.min(1, importedBytes / importBytesLimit) : 0;
  const storageShare = storageBytesLimit ? Math.min(1, storageBytes / storageBytesLimit) : 0;
  const recallShare = recallLimit ? Math.min(1, recalls / recallLimit) : 0;
  const chatShare = chatLimit ? Math.min(1, chats / chatLimit) : 0;
  const mediaIngestShare = mediaIngestLimit ? Math.min(1, mediaIngests / mediaIngestLimit) : 0;

  const renews = billing.currentPeriodEnd ? formatUtcDate(billing.currentPeriodEnd, true) : null;
  const foundingEnds = billing.foundingEndsAt ? formatUtcDate(billing.foundingEndsAt, true) : "Mar 31, 2027";
  const resetsOn = formatUtcDate(recallsResetAt, false);

  const proMonthly = pro?.priceUsdMonthly ?? 15;
  const proYearly = pro?.priceUsdYearly ?? 144;

  let detail: string;
  if (billing.foundingFreeActive) {
    detail = `Pro is free until ${foundingEnds}, then US$${billing.foundingPriceUsdMonthly}/month.`;
  } else if (billing.plan === "pro") {
    detail = renews
      ? (billing.cancelAtPeriodEnd ? `Ends on ${renews}.` : `Renews on ${renews}.`)
      : "Thanks for supporting Trove.";
  } else if (justPaid) {
    detail = "Payment received. Pro turns on as soon as the payment provider confirms it, usually within a minute.";
  } else if (billing.founding) {
    detail = `Founding member rate: keep Pro for US$${billing.foundingPriceUsdMonthly}/month.`;
  } else {
    detail =
      `Upgrade to Pro for ${formatLimitCount(pro?.noteLimit ?? 5_000)} notes, `
      + `${formatLimitBytes(pro?.importBytesLimit ?? 250 * MB)} imported text, `
      + `${formatLimitCount(pro?.monthlyRecallLimit ?? 25_000)} recalls/month, and `
      + `${formatLimitCount(pro?.monthlyChatLimit ?? 1_000)} graph-chat answers/month.`;
  }

  const canUpgrade = billing.plan === "free";
  const hasStorageMeters = limit !== null || importBytesLimit !== null || storageBytesLimit !== null;
  const hasMonthlyMeters = recallLimit !== null || chatLimit !== null || mediaIngestLimit !== null;
  const defaultCleanupTab = importShare > noteShare ? "imports" : "notes";

  const openCleanup = () => {
    setCleanupOpen(true);
    setPendingScrollToCleanup(true);
    if (window.location.hash !== "#cleanup") {
      window.history.replaceState(null, "", window.location.pathname + window.location.search + "#cleanup");
    }
  };

  return (
    <div>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="font-display text-xl font-medium tracking-[-0.025em]">
              {plan?.name ?? billing.plan} plan
            </h2>
            {billing.founding ? (
              <span className="rounded-md bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] text-emerald-400">
                Founding member
              </span>
            ) : null}
          </div>
          <p className="mt-1.5 max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">{detail}</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {canUpgrade && billing.hasAnnualCheckout && !billing.founding ? (
            <div className="inline-flex rounded-md border p-0.5 font-mono text-[12px] tabular-nums">
              <button
                type="button"
                onClick={() => setInterval("monthly")}
                className={`rounded px-2.5 py-1 transition-colors ${interval === "monthly" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                ${proMonthly}/mo
              </button>
              <button
                type="button"
                onClick={() => setInterval("yearly")}
                className={`rounded px-2.5 py-1 transition-colors ${interval === "yearly" ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                ${proYearly}/yr
              </button>
            </div>
          ) : null}
          {canUpgrade ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const checkoutInterval = billing.founding ? "monthly" : interval;
                posthog.capture("upgrade_checkout_started", {
                  billing_interval: checkoutInterval,
                  founding: billing.founding,
                });
                void go(() => startCheckout(checkoutInterval));
              }}
              className="h-9 rounded-md bg-[var(--cta-bg)] px-4 text-sm font-medium text-[var(--cta-fg)] transition-opacity hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
            >
              {busy ? "Opening…" : "Upgrade to Pro"}
            </button>
          ) : null}
          <button
            type="button"
            onClick={openCleanup}
            className="h-9 rounded-md border px-4 text-sm transition-colors hover:bg-secondary"
          >
            Clean up space
          </button>
          {billing.canManage ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                posthog.capture("billing_portal_opened", { plan: billing.plan });
                void go(openBillingPortal);
              }}
              className="h-9 rounded-md border px-4 text-sm transition-colors hover:bg-secondary disabled:opacity-50"
            >
              Manage billing
            </button>
          ) : null}
        </div>
      </div>

      {error ? <p className="mt-4 text-[13px] text-destructive">{error}</p> : null}

      {hasStorageMeters ? (
        <section className="mt-8 border-t pt-6">
          <div className="flex items-baseline justify-between gap-4">
            <h3 className="text-sm font-medium">Storage</h3>
            <span className="wrap-anywhere font-mono text-[11px] text-muted-foreground">{space ? `Graph: ${space}` : "Personal space"}</span>
          </div>
          <div className="mt-4 divide-y">
            {limit !== null ? (
              <UsageRow
                label="Notes"
                description="all saved notes except retired ones"
                usedText={notes.toLocaleString("en-US")}
                limitText={limit.toLocaleString("en-US")}
                share={noteShare}
                nearLimit={noteShare >= 0.8}
                hint={
                  notes >= limit
                    ? "Reading and recall still work. Retire old notes below to keep saving, or upgrade to Pro."
                    : undefined
                }
              />
            ) : null}
            {importBytesLimit !== null ? (
              <UsageRow
                label="Imported text"
                description="ingested documents & vaults"
                usedText={formatMb(importedBytes)}
                limitText={formatMb(importBytesLimit)}
                share={importShare}
                nearLimit={importShare >= 0.8}
                hint={
                  importedBytes >= importBytesLimit
                    ? "Existing sources stay readable. Remove large imports below to free space, or upgrade to Pro."
                    : undefined
                }
              />
            ) : null}
            {storageBytesLimit !== null ? (
              <UsageRow
                label="Media storage"
                description="images, PDFs, audio & files"
                usedText={formatMb(storageBytes)}
                limitText={formatMb(storageBytesLimit)}
                share={storageShare}
                nearLimit={storageShare >= 0.8}
                hint={
                  storageBytes >= storageBytesLimit
                    ? "Existing media stays readable and recall still works, but new media uploads wait until you upgrade."
                    : undefined
                }
              />
            ) : null}
          </div>
        </section>
      ) : null}

      {hasMonthlyMeters ? (
        <section className="mt-8 border-t pt-6">
          <div className="flex items-baseline justify-between gap-4">
            <h3 className="text-sm font-medium">Monthly allowance</h3>
            <span className="font-mono text-[11px] text-muted-foreground">Resets {resetsOn} UTC</span>
          </div>
          <div className="mt-4 divide-y">
            {recallLimit !== null ? (
              <UsageRow
                label="Recalls"
                description="semantic + graph retrieval calls"
                usedText={recalls.toLocaleString("en-US")}
                limitText={recallLimit.toLocaleString("en-US")}
                share={recallShare}
                nearLimit={recallShare >= 0.8}
                hint={
                  recalls >= recallLimit
                    ? `Monthly recall allowance reached; resets ${resetsOn} UTC. Direct reads, grep, and exports still work.`
                    : undefined
                }
              />
            ) : null}
            {chatLimit !== null ? (
              <UsageRow
                label="AI graph chat"
                description="narrated answers in the explorer"
                usedText={chats.toLocaleString("en-US")}
                limitText={chatLimit.toLocaleString("en-US")}
                share={chatShare}
                nearLimit={chatShare >= 0.8}
                hint={
                  chats >= chatLimit
                    ? `Monthly graph-chat allowance reached; resets ${resetsOn} UTC. Direct recall, grep, and notes still work.`
                    : undefined
                }
              />
            ) : null}
            {mediaIngestLimit !== null ? (
              <UsageRow
                label="Media ingests"
                description="multimodal files processed"
                usedText={mediaIngests.toLocaleString("en-US")}
                limitText={mediaIngestLimit.toLocaleString("en-US")}
                share={mediaIngestShare}
                nearLimit={mediaIngestShare >= 0.8}
                hint={
                  mediaIngests >= mediaIngestLimit
                    ? `Monthly media upload allowance reached; resets ${resetsOn} UTC. Text ingest, notes, and recall still work.`
                    : undefined
                }
              />
            ) : null}
          </div>
        </section>
      ) : null}

      {cleanupOpen ? (
        <CleanupPanel
          noteCount={notes}
          noteLimit={limit}
          importedBytes={importedBytes}
          importBytesLimit={importBytesLimit}
          defaultTab={defaultCleanupTab}
          onUsageChanged={refreshBilling}
        />
      ) : null}

      <PlanComparison plans={billing.plans} activePlanId={billing.plan} />
    </div>
  );
}
