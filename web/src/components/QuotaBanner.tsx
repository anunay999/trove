import { useCallback, useEffect, useState } from "react";
import { X } from "lucide-react";
import {
  BILLING_UPDATED_EVENT,
  fetchBilling,
  type BillingState,
  type LimitMetric,
} from "@/lib/api";

const MB = 1024 * 1024;
const DISMISS_STORAGE_KEY = "trove_quota_banner_dismissed";

function formatMb(bytes: number): string {
  const mb = bytes / MB;
  if (mb === 0) return "0 MB";
  if (mb < 0.1) return "<0.1 MB";
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function formatResetDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

type MeterPressure = {
  metric: LimitMetric;
  ratio: number;
  used: number;
  limit: number;
  isStorage: boolean;
  reached: boolean;
};

function highestPressureMeter(billing: Extract<BillingState, { enabled: true }>): MeterPressure | null {
  const { notes, limit, importedBytes, importBytesLimit, recalls, recallLimit, chats, chatLimit } = billing.usage;
  const meters: MeterPressure[] = [];
  if (limit !== null && limit > 0) {
    meters.push({ metric: "notes", ratio: notes / limit, used: notes, limit, isStorage: true, reached: notes >= limit });
  }
  if (importBytesLimit !== null && importBytesLimit > 0) {
    meters.push({
      metric: "import_bytes",
      ratio: importedBytes / importBytesLimit,
      used: importedBytes,
      limit: importBytesLimit,
      isStorage: true,
      reached: importedBytes >= importBytesLimit,
    });
  }
  if (recallLimit !== null && recallLimit > 0) {
    meters.push({ metric: "recalls", ratio: recalls / recallLimit, used: recalls, limit: recallLimit, isStorage: false, reached: recalls >= recallLimit });
  }
  if (chatLimit !== null && chatLimit > 0) {
    meters.push({ metric: "chats", ratio: chats / chatLimit, used: chats, limit: chatLimit, isStorage: false, reached: chats >= chatLimit });
  }
  if (meters.length === 0) return null;

  // Prefer reached meters first, then highest ratio; tie-break storage meters ahead of monthly ones.
  meters.sort((a, b) => {
    if (a.reached !== b.reached) return a.reached ? -1 : 1;
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    if (a.isStorage !== b.isStorage) return a.isStorage ? -1 : 1;
    return 0;
  });

  const top = meters[0];
  if (!top || top.ratio < 0.8) return null;
  return top;
}

function bannerCopy(
  meter: MeterPressure,
  planName: string,
  resetsOn: string,
  canUpgrade: boolean,
): string {
  const pct = Math.min(99, Math.round(meter.ratio * 100));
  const upgradeSuffix = canUpgrade ? " or upgrade to Pro" : "";

  if (meter.reached) {
    if (meter.metric === "notes") {
      return `Note limit reached (${meter.used.toLocaleString("en-US")} / ${meter.limit.toLocaleString("en-US")}). Reading and recall still work — retire old notes to keep saving${upgradeSuffix}.`;
    }
    if (meter.metric === "import_bytes") {
      return `Import space full (${formatMb(meter.used)} / ${formatMb(meter.limit)}). Existing sources stay readable — remove large imports${upgradeSuffix}.`;
    }
    if (meter.metric === "recalls") {
      return `Monthly recall limit reached (resets ${resetsOn} UTC). Direct read, search, and exports still work${canUpgrade ? " — upgrade to Pro for more" : ""}.`;
    }
    return `Monthly graph-chat limit reached (resets ${resetsOn} UTC). Direct recall, search, and notes still work${canUpgrade ? " — upgrade to Pro for more" : ""}.`;
  }

  if (meter.metric === "notes") {
    return `You're at ${pct}% of your ${planName} notes limit (${meter.used.toLocaleString("en-US")} / ${meter.limit.toLocaleString("en-US")}). Clean up unused memories${upgradeSuffix}.`;
  }
  if (meter.metric === "import_bytes") {
    return `You're at ${pct}% of your ${planName} import space (${formatMb(meter.used)} / ${formatMb(meter.limit)}). Remove large imports${upgradeSuffix}.`;
  }
  if (meter.metric === "recalls") {
    return `You're at ${pct}% of your monthly recalls (${meter.used.toLocaleString("en-US")} / ${meter.limit.toLocaleString("en-US")}, resets ${resetsOn} UTC).${canUpgrade ? " Upgrade to Pro for more." : ""}`;
  }
  return `You're at ${pct}% of your monthly graph-chat answers (${meter.used.toLocaleString("en-US")} / ${meter.limit.toLocaleString("en-US")}, resets ${resetsOn} UTC).${canUpgrade ? " Upgrade to Pro for more." : ""}`;
}

/**
 * Slim, calm amber hairline strip below the header when any quota hits 80%+.
 * Stays invisible below 80%, dismissible for the session between 80–99%, and
 * persistent at 100% until space is freed or the plan is upgraded.
 */
export function QuotaBanner({
  enabled,
  onOpenUsage,
  onOpenCleanup,
}: {
  enabled: boolean;
  onOpenUsage: () => void;
  onOpenCleanup: () => void;
}) {
  const [billing, setBilling] = useState<Extract<BillingState, { enabled: true }> | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(() => {
    try {
      return window.sessionStorage.getItem(DISMISS_STORAGE_KEY);
    } catch {
      return null;
    }
  });

  const refresh = useCallback(() => {
    if (!enabled) return;
    void fetchBilling()
      .then((state) => {
        if (state.enabled) setBilling(state);
        else setBilling(null);
      })
      .catch(() => undefined);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setBilling(null);
      return;
    }
    refresh();
    const onUpdated = () => refresh();
    window.addEventListener(BILLING_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(BILLING_UPDATED_EVENT, onUpdated);
  }, [enabled, refresh]);

  if (!billing) return null;

  const meter = highestPressureMeter(billing);
  if (!meter) return null;

  const dismissToken = `${meter.metric}:approaching`;
  if (!meter.reached && dismissedKey === dismissToken) return null;

  const plan = billing.plans.find((candidate) => candidate.id === billing.plan);
  const planName = plan?.name ?? (billing.plan === "pro" ? "Pro" : "Free");
  const resetsOn = formatResetDate(billing.usage.recallsResetAt);
  const canUpgrade = billing.plan === "free";
  const message = bannerCopy(meter, planName, resetsOn, canUpgrade);

  const dismiss = () => {
    setDismissedKey(dismissToken);
    try {
      window.sessionStorage.setItem(DISMISS_STORAGE_KEY, dismissToken);
    } catch {
      // sessionStorage can be blocked in private browsing; state still hides it.
    }
  };

  return (
    <div
      role={meter.reached ? "status" : "note"}
      className="shrink-0 border-b border-[var(--signal)]/30 bg-[var(--signal)]/[0.08]"
    >
      <div className="mx-auto flex min-h-10 w-full max-w-7xl flex-col items-start gap-x-4 gap-y-2 px-4 py-2 sm:flex-row sm:items-center sm:px-6 text-[13px] 2xl:max-w-[88rem]">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            className="size-1.5 shrink-0 rounded-full bg-[var(--signal)]"
            aria-hidden
          />
          <p className="min-w-0 leading-snug text-foreground/95">{message}</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {meter.isStorage ? (
            <button
              type="button"
              onClick={onOpenCleanup}
              className="h-7 rounded-md border border-[var(--signal)]/40 bg-background/60 px-2.5 text-[12px] font-medium text-foreground transition-colors hover:bg-secondary"
            >
              Clean up space
            </button>
          ) : null}
          {canUpgrade ? (
            <button
              type="button"
              onClick={onOpenUsage}
              className="h-7 rounded-md bg-[var(--cta-bg)] px-2.5 text-[12px] font-medium text-[var(--cta-fg)] transition-opacity hover:opacity-90 active:scale-[0.98]"
            >
              {meter.reached ? "Upgrade to Pro" : "Upgrade"}
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenUsage}
              className="h-7 rounded-md border px-2.5 text-[12px] text-foreground transition-colors hover:bg-secondary"
            >
              View usage
            </button>
          )}
          {!meter.reached ? (
            <button
              type="button"
              onClick={dismiss}
              aria-label="Dismiss quota notice"
              className="flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
