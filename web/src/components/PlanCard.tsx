import { useEffect, useState } from "react";
import {
  fetchBilling,
  openBillingPortal,
  startCheckout,
  type BillingInterval,
  type BillingState,
} from "@/lib/api";

const MB = 1024 * 1024;

function formatMb(bytes: number): string {
  const mb = bytes / MB;
  if (mb === 0) return "0 MB";
  if (mb < 0.1) return "<0.1 MB";
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function UsageBar({
  label,
  usedText,
  limitText,
  share,
  nearLimit,
  hint,
}: {
  label: string;
  usedText: string;
  limitText: string;
  share: number;
  nearLimit: boolean;
  hint?: string;
}) {
  return (
    <div>
      <div className="flex justify-between text-[12px] text-muted-foreground">
        <span>{label}</span>
        <span className={nearLimit ? "text-foreground" : undefined}>
          {usedText} of {limitText}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-secondary">
        <div
          className={`h-full rounded-full ${nearLimit ? "bg-amber-500" : "bg-primary"}`}
          style={{ width: `${Math.min(1, Math.max(0, share)) * 100}%` }}
        />
      </div>
      {hint ? <p className="mt-1.5 text-[12px] text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/**
 * The account's plan, how much of it is used, and the way to change it.
 * Renders nothing on a self-hosted instance, where billing is off.
 */
export function PlanCard() {
  const [billing, setBilling] = useState<BillingState | null>(null);
  const [interval, setInterval] = useState<BillingInterval>("monthly");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const justPaid = new URLSearchParams(window.location.search).get("billing") === "done";

  useEffect(() => {
    fetchBilling().then(setBilling).catch(() => setBilling(null));
  }, []);

  if (!billing?.enabled) return null;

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
    recalls,
    recallLimit,
    chats,
    chatLimit,
    recallsResetAt,
  } = billing.usage;

  const noteShare = limit ? Math.min(1, notes / limit) : 0;
  const importShare = importBytesLimit ? Math.min(1, importedBytes / importBytesLimit) : 0;
  const recallShare = recallLimit ? Math.min(1, recalls / recallLimit) : 0;
  const chatShare = chatLimit ? Math.min(1, chats / chatLimit) : 0;

  const renews = billing.currentPeriodEnd ? new Date(billing.currentPeriodEnd).toLocaleDateString() : null;
  const foundingEnds = billing.foundingEndsAt
    ? new Date(billing.foundingEndsAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
    : "31 Mar 2027";
  const recallsReset = new Date(recallsResetAt).toLocaleDateString(undefined, { day: "numeric", month: "short" });

  const proMonthly = pro?.priceUsdMonthly ?? 15;
  const proYearly = pro?.priceUsdYearly ?? 144;

  let detail: string;
  if (billing.foundingFreeActive) {
    detail = `Founding member: Pro is free until ${foundingEnds}, then US$${billing.foundingPriceUsdMonthly}/month.`;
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
      `Pro includes ${pro?.noteLimit?.toLocaleString() ?? "5,000"} notes, `
      + `${pro?.importBytesLimit ? formatMb(pro.importBytesLimit) : "250 MB"} imported text, and `
      + `${pro?.monthlyRecallLimit?.toLocaleString() ?? "25,000"} recalls/month for `
      + `US$${proMonthly}/mo`
      + (proYearly > 0 ? ` or US$${proYearly}/yr.` : ".");
  }

  const canUpgrade = billing.plan === "free";

  return (
    <section className="mb-10 rounded-lg border bg-card p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground">Plan</p>
          <h3 className="mt-1 text-lg font-medium">
            {plan?.name ?? billing.plan}
            {billing.founding ? <span className="ml-2 text-[13px] font-normal text-muted-foreground">Founding member</span> : null}
          </h3>
          <p className="mt-1 text-[13px] text-muted-foreground">{detail}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {canUpgrade && billing.hasAnnualCheckout && !billing.founding ? (
            <div className="inline-flex rounded-md border p-0.5 text-[12px]">
              <button
                type="button"
                onClick={() => setInterval("monthly")}
                className={`rounded px-2.5 py-1 transition-colors ${interval === "monthly" ? "bg-secondary text-foreground" : "text-muted-foreground"}`}
              >
                ${proMonthly}/mo
              </button>
              <button
                type="button"
                onClick={() => setInterval("yearly")}
                className={`rounded px-2.5 py-1 transition-colors ${interval === "yearly" ? "bg-secondary text-foreground" : "text-muted-foreground"}`}
              >
                ${proYearly}/yr
              </button>
            </div>
          ) : null}
          {canUpgrade ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void go(() => startCheckout(billing.founding ? "monthly" : interval))}
              className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-transform active:scale-[0.98] disabled:opacity-50"
            >
              {busy ? "Opening…" : "Upgrade to Pro"}
            </button>
          ) : null}
          {billing.canManage ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void go(openBillingPortal)}
              className="h-9 rounded-md border px-4 text-sm transition-colors hover:bg-secondary disabled:opacity-50"
            >
              Manage billing
            </button>
          ) : null}
        </div>
      </div>
      <div className="mt-5 flex flex-col gap-3.5">
        {limit !== null ? (
          <UsageBar
            label="Notes"
            usedText={notes.toLocaleString()}
            limitText={limit.toLocaleString()}
            share={noteShare}
            nearLimit={noteShare >= 0.8}
            hint={
              notes >= limit
                ? "Your agents can still read and recall, but new notes wait until you upgrade or retire old ones."
                : undefined
            }
          />
        ) : null}
        {importBytesLimit !== null ? (
          <UsageBar
            label="Imported text"
            usedText={formatMb(importedBytes)}
            limitText={formatMb(importBytesLimit)}
            share={importShare}
            nearLimit={importShare >= 0.8}
            hint={
              importedBytes >= importBytesLimit
                ? "Existing sources stay readable, but new document imports wait until you upgrade."
                : undefined
            }
          />
        ) : null}
        {recallLimit !== null ? (
          <UsageBar
            label={`Recalls (resets ${recallsReset})`}
            usedText={recalls.toLocaleString()}
            limitText={recallLimit.toLocaleString()}
            share={recallShare}
            nearLimit={recallShare >= 0.8}
            hint={
              recalls >= recallLimit
                ? `Monthly recall limit reached; resets ${recallsReset}. Direct reads, grep, and exports still work.`
                : undefined
            }
          />
        ) : null}
        {chatLimit !== null ? (
          <UsageBar
            label={`Graph chat (resets ${recallsReset})`}
            usedText={chats.toLocaleString()}
            limitText={chatLimit.toLocaleString()}
            share={chatShare}
            nearLimit={chatShare >= 0.8}
            hint={
              chats >= chatLimit
                ? `Monthly AI graph-chat limit reached; resets ${recallsReset}. Direct recall, grep, and notes still work.`
                : undefined
            }
          />
        ) : null}
      </div>
      {error ? <p className="mt-3 text-[12px] text-destructive">{error}</p> : null}
    </section>
  );
}
