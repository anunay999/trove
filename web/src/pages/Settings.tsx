import { ArrowUpRight, Gauge, KeyRound, ShieldCheck } from "lucide-react";
import { ApiKeys } from "@/pages/ApiKeys";
import { Admin } from "@/pages/Admin";
import { getRuntimeConfig } from "@/lib/runtimeConfig";

export type SettingsSection = "keys" | "admin";

type NavItem = {
  id: SettingsSection;
  label: string;
  icon: React.ReactNode;
};

type NavGroup = {
  heading: string;
  items: NavItem[];
};

const SECTION_TITLE: Record<SettingsSection, string> = {
  keys: "API keys",
  admin: "Admin",
};

export function Settings({
  section,
  onSectionChange,
  canViewKeys,
  canViewAdmin,
  canManageOrgs = false,
  showClerkAdmin = false,
  activeSpace = null,
  onSelectSpace,
  onOpenGraphInSpace,
  selfClerkUserId,
  onOpenAgents,
  onOpenUsage,
}: {
  section: SettingsSection;
  onSectionChange: (next: SettingsSection) => void;
  canViewKeys: boolean;
  canViewAdmin: boolean;
  canManageOrgs?: boolean;
  showClerkAdmin?: boolean;
  activeSpace?: string | null;
  onSelectSpace?: (space: string | null) => void;
  onOpenGraphInSpace?: (space: string) => void;
  selfClerkUserId?: string;
  onOpenAgents?: () => void;
  onOpenUsage?: () => void;
}) {
  const { billingEnabled } = getRuntimeConfig();

  // Token-mode or local-auth admins have no Clerk API-keys section; render Admin directly.
  if (!canViewKeys && canViewAdmin) {
    return (
      <Admin
        selfClerkUserId={selfClerkUserId}
        canManageOrgs={canManageOrgs}
        showClerkAdmin={showClerkAdmin}
        activeSpace={activeSpace}
        onSelectSpace={onSelectSpace}
        onOpenGraphInSpace={onOpenGraphInSpace}
      />
    );
  }

  const groups: NavGroup[] = [
    ...(canViewKeys
      ? [{
          heading: "Workspace",
          items: [{ id: "keys" as const, label: "API keys", icon: <KeyRound className="size-4" /> }],
        }]
      : []),
    ...(canViewAdmin
      ? [{
          heading: "Administration",
          items: [{ id: "admin" as const, label: "Admin", icon: <ShieldCheck className="size-4" /> }],
        }]
      : []),
  ];

  const allItems = groups.flatMap((group) => group.items);
  const active: SettingsSection = allItems.some((item) => item.id === section)
    ? section
    : (allItems[0]?.id ?? "keys");

  return (
    <div className="flex flex-col gap-6 md:flex-row md:gap-12">
      <aside className="shrink-0 md:w-52">
        <nav aria-label="Settings sections" className="flex gap-1.5 overflow-x-auto pb-1 md:flex-col md:gap-6 md:overflow-visible md:pb-0">
          {groups.map((group) => (
            <div key={group.heading} className="flex shrink-0 items-center gap-1.5 md:flex-col md:items-stretch md:gap-1">
              <p className="hidden px-2.5 pb-1 text-[11px] font-medium text-muted-foreground md:block">
                {group.heading}
              </p>
              {group.items.map((item) => {
                const current = active === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSectionChange(item.id)}
                    aria-current={current ? "page" : undefined}
                    className={`flex shrink-0 items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                      current
                        ? "bg-emerald-500/10 font-medium text-foreground"
                        : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                    }`}
                  >
                    <span className={current ? "text-[var(--cta-bg)]" : "text-muted-foreground"} aria-hidden>
                      {item.icon}
                    </span>
                    {item.label}
                  </button>
                );
              })}
            </div>
          ))}

          {onOpenUsage ? (
            <div className="flex shrink-0 items-center gap-1.5 md:flex-col md:items-stretch md:gap-1 md:border-t md:pt-4">
              <button
                type="button"
                onClick={onOpenUsage}
                className="flex shrink-0 items-center justify-between gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <span className="inline-flex items-center gap-2.5">
                  <Gauge className="size-4" aria-hidden />
                  {billingEnabled ? "Usage & billing" : "Usage"}
                </span>
                <ArrowUpRight className="size-3.5 opacity-60" aria-hidden />
              </button>
            </div>
          ) : null}
        </nav>
      </aside>

      <div className="min-w-0 flex-1 border-t pt-6 md:border-l md:border-t-0 md:pl-10 md:pt-0">
        <div className="mb-5 flex items-center gap-2 text-[12px] text-muted-foreground">
          <span>Settings</span>
          <span aria-hidden>/</span>
          <span className="text-foreground">{SECTION_TITLE[active]}</span>
        </div>

        {active === "keys" ? (
          <ApiKeys onOpenAgents={onOpenAgents} />
        ) : (
          <Admin
            selfClerkUserId={selfClerkUserId}
            canManageOrgs={canManageOrgs}
            showClerkAdmin={showClerkAdmin}
            activeSpace={activeSpace}
            onSelectSpace={onSelectSpace}
            onOpenGraphInSpace={onOpenGraphInSpace}
          />
        )}
      </div>
    </div>
  );
}
