import { useCallback, useEffect, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { AdminOrgsPanel } from "@/components/AdminOrgsPanel";
import {
  fetchAdminBillingPlans,
  fetchUsers,
  getImpersonation,
  inviteFromWaitlist,
  setUserStatus,
  updateAdminBillingPlan,
  type AppUser,
  type PlanSummary,
} from "@/lib/api";
import { switchToUser } from "@/components/UserSwitcher";
import { getRuntimeConfig } from "@/lib/runtimeConfig";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const MB = 1024 * 1024;

const STATUS_LABEL: Record<AppUser["status"], string> = {
  active: "Active",
  waitlisted: "Waitlisted",
  suspended: "Suspended",
};

const STATUS_STYLE: Record<AppUser["status"], string> = {
  active: "bg-emerald-500/10 text-emerald-400",
  waitlisted: "bg-amber-500/10 text-amber-400",
  suspended: "bg-red-500/10 text-red-400",
};

const STATUS_DOT: Record<AppUser["status"], string> = {
  active: "bg-emerald-500",
  waitlisted: "bg-amber-500",
  suspended: "bg-red-500",
};

const STATUS_OPTIONS: Array<{ value: AppUser["status"]; hint: string }> = [
  { value: "active", hint: "full access" },
  { value: "waitlisted", hint: "no access" },
  { value: "suspended", hint: "blocked" },
];

type PlanDraft = {
  noteLimit: string;
  importMb: string;
  storageMb: string;
  maxFileMb: string;
  monthlyRecallLimit: string;
  monthlyChatLimit: string;
  monthlyMediaIngestLimit: string;
  priceUsdMonthly: string;
  priceUsdYearly: string;
};

function draftFromPlan(plan: PlanSummary): PlanDraft {
  return {
    noteLimit: plan.noteLimit === null ? "" : String(plan.noteLimit),
    importMb: plan.importBytesLimit === null ? "" : String(Math.round(plan.importBytesLimit / MB)),
    storageMb: plan.storageBytesLimit === null ? "" : String(Math.round(plan.storageBytesLimit / MB)),
    maxFileMb: plan.maxFileBytes === null ? "" : String(Math.round(plan.maxFileBytes / MB)),
    monthlyRecallLimit: plan.monthlyRecallLimit === null ? "" : String(plan.monthlyRecallLimit),
    monthlyChatLimit: plan.monthlyChatLimit === null ? "" : String(plan.monthlyChatLimit),
    monthlyMediaIngestLimit: plan.monthlyMediaIngestLimit === null ? "" : String(plan.monthlyMediaIngestLimit),
    priceUsdMonthly: String(plan.priceUsdMonthly),
    priceUsdYearly: String(plan.priceUsdYearly),
  };
}

function parseNullableInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function PlanLimitsEditor() {
  const [plans, setPlans] = useState<PlanSummary[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, PlanDraft>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchAdminBillingPlans()
      .then((res) => {
        if (res.enabled === false) {
          setPlans([]);
          return;
        }
        setPlans(res.plans);
        const next: Record<string, PlanDraft> = {};
        for (const p of res.plans) next[p.id] = draftFromPlan(p);
        setDrafts(next);
      })
      .catch(() => setPlans([]));
  }, []);

  if (plans === null) {
    return (
      <section className="mt-8 border-t pt-6">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="mt-4 h-28 w-full" />
      </section>
    );
  }
  if (plans.length === 0) return null;

  const updateDraft = (planId: string, field: keyof PlanDraft, value: string) => {
    setDrafts((current) => ({
      ...current,
      [planId]: { ...(current[planId] ?? draftFromPlan(plans[0])), [field]: value },
    }));
  };

  const save = async (planId: "free" | "pro") => {
    const draft = drafts[planId];
    if (!draft) return;
    setSaving(planId);
    setError(null);
    setSavedId(null);
    try {
      const importMb = parseNullableInt(draft.importMb);
      const storageMb = parseNullableInt(draft.storageMb);
      const maxFileMb = parseNullableInt(draft.maxFileMb);
      const res = await updateAdminBillingPlan(planId, {
        noteLimit: parseNullableInt(draft.noteLimit),
        importBytesLimit: importMb === null ? null : importMb * MB,
        storageBytesLimit: storageMb === null ? null : storageMb * MB,
        maxFileBytes: maxFileMb === null ? null : maxFileMb * MB,
        monthlyRecallLimit: parseNullableInt(draft.monthlyRecallLimit),
        monthlyChatLimit: parseNullableInt(draft.monthlyChatLimit),
        monthlyMediaIngestLimit: parseNullableInt(draft.monthlyMediaIngestLimit),
        priceUsdMonthly: parseNullableInt(draft.priceUsdMonthly) ?? 0,
        priceUsdYearly: parseNullableInt(draft.priceUsdYearly) ?? 0,
      });
      setPlans((current) => (current ?? []).map((p) => (p.id === planId ? res.plan : p)));
      setDrafts((current) => ({ ...current, [planId]: draftFromPlan(res.plan) }));
      setSavedId(planId);
      window.setTimeout(() => setSavedId((cur) => (cur === planId ? null : cur)), 2000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to save plan limits.");
    } finally {
      setSaving(null);
    }
  };

  return (
    <section className="mt-8 border-t pt-6">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
        <h3 className="text-sm font-medium">Plan limits</h3>
        <span className="font-mono text-[11px] text-muted-foreground">Live in Postgres · leave blank for unlimited</span>
      </div>
      {error ? <p className="mt-3 text-[13px] text-destructive">{error}</p> : null}
      <div className="mt-4 divide-y border-y">
        {plans.map((plan) => {
          const draft = drafts[plan.id] ?? draftFromPlan(plan);
          return (
            <div key={plan.id} className="py-4">
              <div className="flex items-center justify-between gap-4">
                <p className="text-sm font-medium">{plan.name}</p>
                <div className="flex items-center gap-3">
                  {savedId === plan.id ? (
                    <span className="font-mono text-[11px] text-[var(--cta-bg)]">Saved</span>
                  ) : null}
                  <button
                    type="button"
                    disabled={saving === plan.id}
                    onClick={() => void save(plan.id)}
                    className="h-8 rounded-md border px-3 text-[12px] font-medium transition-colors hover:bg-secondary disabled:opacity-50"
                  >
                    {saving === plan.id ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                {(
                  [
                    ["noteLimit", "Notes"],
                    ["importMb", "Imports (MB)"],
                    ["storageMb", "Media (MB)"],
                    ["maxFileMb", "Max file (MB)"],
                    ["monthlyRecallLimit", "Recalls / mo"],
                    ["monthlyChatLimit", "Chat / mo"],
                    ["monthlyMediaIngestLimit", "Media / mo"],
                    ["priceUsdMonthly", "USD / mo"],
                    ["priceUsdYearly", "USD / yr"],
                  ] as const
                ).map(([field, label]) => (
                  <label key={field} className="flex flex-col gap-1">
                    <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">{label}</span>
                    <input
                      type="number"
                      min={0}
                      value={draft[field]}
                      placeholder="∞"
                      onChange={(e) => updateDraft(plan.id, field, e.target.value)}
                      className="h-8 rounded-md border bg-background px-2.5 font-mono text-[12px] tabular-nums outline-none focus:border-ring"
                    />
                  </label>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ClerkUsersPanel({ selfClerkUserId }: { selfClerkUserId?: string }) {
  const [users, setUsers] = useState<AppUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const viewingAs = getImpersonation();

  const load = useCallback(async () => {
    try {
      const result = await fetchUsers();
      setUsers(result.users);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load users.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const changeStatus = async (clerkUserId: string, status: AppUser["status"]) => {
    setBusy(clerkUserId);
    setError(null);
    try {
      await setUserStatus(clerkUserId, status);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to update access.");
    } finally {
      setBusy(null);
    }
  };

  const waitlisted = (users ?? []).filter((user) => user.status === "waitlisted");

  // The Slack ping for a new landing-page waitlist entry links here with ?invite=<email>.
  const [inviteEmail, setInviteEmail] = useState(
    () => new URLSearchParams(window.location.search).get("invite") ?? "",
  );
  const [inviteNote, setInviteNote] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const sendInvite = async () => {
    const email = inviteEmail.trim();
    if (!email || inviting) return;
    setInviting(true);
    setInviteNote(null);
    setError(null);
    try {
      const { result } = await inviteFromWaitlist(email);
      setInviteNote(
        result === "invited"
          ? `Invited ${email}. They get the "you're in" email with their sign-up link.`
          : result === "approved"
            ? `Approved ${email}. Their welcome email is on its way.`
            : `${email} already has access.`,
      );
      setInviteEmail("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to invite.");
    } finally {
      setInviting(false);
    }
  };

  return (
    <section className="mt-10 border-t pt-6">
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="text-sm font-medium">Members &amp; access</h3>
        {users !== null ? (
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {users.length} member{users.length === 1 ? "" : "s"}
            {waitlisted.length > 0 ? ` · ${waitlisted.length} waitlisted` : ""}
          </span>
        ) : null}
      </div>

      {error && <p className="mt-3 text-[13px] text-destructive">{error}</p>}

      <form
        className="mt-4 flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void sendInvite();
        }}
      >
        <label htmlFor="waitlist-invite" className="sr-only">Email to let in</label>
        <input
          id="waitlist-invite"
          type="email"
          required
          placeholder="email from the waitlist"
          value={inviteEmail}
          onChange={(event) => setInviteEmail(event.target.value)}
          className="h-8 min-w-[240px] flex-1 rounded-md border bg-transparent px-3 text-[13px] outline-none focus-visible:border-[var(--signal)]"
        />
        <button
          type="submit"
          disabled={inviting || !inviteEmail.trim()}
          className="h-8 rounded-md bg-[var(--signal)] px-3 text-[13px] font-medium text-black disabled:opacity-50"
        >
          {inviting ? "Letting in…" : "Let in"}
        </button>
      </form>
      {inviteNote && <p className="mt-2 text-[13px] text-muted-foreground">{inviteNote}</p>}

      {waitlisted.length > 0 && (
        <p className="mt-4 rounded-md border border-[var(--signal)]/40 bg-[var(--signal)]/5 px-4 py-2.5 text-[13px]">
          {waitlisted.length} sign-up{waitlisted.length === 1 ? "" : "s"} waiting for access.
        </p>
      )}

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
              <th className="py-2.5 pr-4 font-medium">User</th>
              <th className="px-4 py-2.5 font-medium">Role</th>
              <th className="px-4 py-2.5 font-medium">Status</th>
              <th className="px-4 py-2.5 font-medium">Joined</th>
              <th className="px-4 py-2.5 font-medium">Access</th>
              <th className="py-2.5 pl-4 font-medium">View as</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {users === null ? (
              <tr><td colSpan={6} className="py-6 text-[13px] text-muted-foreground">Loading…</td></tr>
            ) : users.length === 0 ? (
              <tr><td colSpan={6} className="py-6 text-[13px] text-muted-foreground">No users yet.</td></tr>
            ) : users.map((user) => {
              const isSelf = !!selfClerkUserId && user.clerkUserId === selfClerkUserId;
              const isViewing = viewingAs === user.clerkUserId;
              return (
                <tr key={user.id}>
                  <td className="py-3 pr-4">
                    <p className="font-medium">{user.displayName ?? user.email ?? user.clerkUserId}</p>
                    {user.email && user.displayName && (
                      <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{user.email}</p>
                    )}
                  </td>
                  <td className="px-4 py-3 text-[13px] capitalize">{user.role}</td>
                  <td className="px-4 py-3">
                    <span className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] uppercase tracking-[0.05em] ${STATUS_STYLE[user.status]}`}>
                      {user.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-mono text-[12px] tabular-nums text-muted-foreground">{user.createdAt.slice(0, 10)}</td>
                  <td className="px-4 py-3">
                    {isSelf ? (
                      <span className="text-[12px] text-muted-foreground">You</span>
                    ) : (
                      <Select
                        value={user.status}
                        disabled={busy === user.clerkUserId}
                        onValueChange={(value) => void changeStatus(user.clerkUserId, value as AppUser["status"])}
                      >
                        <SelectTrigger size="sm" className="w-[144px] text-[12px]">
                          <SelectValue>
                            <span className="flex items-center gap-2">
                              <span className={`size-1.5 shrink-0 rounded-full ${STATUS_DOT[user.status]}`} />
                              {STATUS_LABEL[user.status]}
                            </span>
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent align="end">
                          {STATUS_OPTIONS.map((option) => (
                            <SelectItem key={option.value} value={option.value} className="text-[12px]">
                              <span className="flex items-center gap-2">
                                <span className={`size-1.5 shrink-0 rounded-full ${STATUS_DOT[option.value]}`} />
                                {STATUS_LABEL[option.value]}
                                <span className="text-muted-foreground">· {option.hint}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </td>
                  <td className="py-3 pl-4">
                    {isSelf || user.status !== "active" ? (
                      <span className="text-[12px] text-muted-foreground">—</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => switchToUser(isViewing ? null : user.clerkUserId)}
                        className="h-8 rounded-md border px-2.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {isViewing ? "Stop viewing" : "View as"}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function Admin({
  selfClerkUserId,
  canManageOrgs = false,
  showClerkAdmin = false,
  activeSpace = null,
  onSelectSpace,
  onOpenGraphInSpace,
}: {
  selfClerkUserId?: string;
  canManageOrgs?: boolean;
  showClerkAdmin?: boolean;
  activeSpace?: string | null;
  onSelectSpace?: (space: string | null) => void;
  onOpenGraphInSpace?: (space: string) => void;
}) {
  const { billingEnabled, clerkPublishableKey } = getRuntimeConfig();
  const clerkEnabled = !!clerkPublishableKey;
  const showBillingPlans = billingEnabled && clerkEnabled && showClerkAdmin;

  return (
    <div>
      <h2 className="font-display text-xl font-medium tracking-[-0.025em]">Admin</h2>
      <p className="mt-1.5 max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">
        {showClerkAdmin
          ? showBillingPlans
            ? "Manage organizations, isolated graphs, pinned keys, plan limits, and member access."
            : "Manage organizations, isolated graphs, pinned keys, and member access."
          : "Provision organizations and isolated graph spaces, upload documents directly, and mint space-pinned API keys."}
      </p>

      {canManageOrgs ? (
        <AdminOrgsPanel
          activeSpace={activeSpace}
          onSelectSpace={onSelectSpace}
          onOpenGraphInSpace={onOpenGraphInSpace}
        />
      ) : null}

      {showBillingPlans ? <PlanLimitsEditor /> : null}

      {showClerkAdmin ? <ClerkUsersPanel selfClerkUserId={selfClerkUserId} /> : null}
    </div>
  );
}
