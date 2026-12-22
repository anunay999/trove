import { AlertTriangle, ArrowUpRight, Gauge, KeyRound, ShieldCheck } from "lucide-react";
import { ApiKeys } from "@/pages/ApiKeys";
import { Admin } from "@/pages/Admin";
import { DangerZone } from "@/pages/DangerZone";
import { getRuntimeConfig } from "@/lib/runtimeConfig";

export type SettingsSection = "keys" | "danger" | "admin";

type NavItem = {
  id: SettingsSection;
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
};

type NavGroup = {
  heading: string;
  items: NavItem[];
};

const SECTION_TITLE: Record<SettingsSection, string> = {
  keys: "API keys",
  danger: "Danger zone",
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
  selfEmail,
  hasTeam,
  onOpenAgents,
  onOpenUsage,
  onMemoryReset,
  onAccountDeleted,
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
  selfEmail?: string | null;
  hasTeam?: boolean;
  onOpenAgents?: () => void;
  onOpenUsage?: () => void;
  onMemoryReset?: () => void;
  onAccountDeleted?: () => Promise<void> | void;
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
      ? [
          {
            heading: "Workspace",
            items: [{ id: "keys" as const, label: "API keys", icon: <KeyRound className="size-4" /> }],
          },
          {
            heading: "Account",
            items: [
              {
                id: "danger" as const,
                label: "Danger zone",
                icon: <AlertTriangle className="size-4" />,
                danger: true,
              },
            ],
          },
        ]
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
                        ? item.danger
                          ? "bg-destructive/10 font-medium text-destructive"
                          : "bg-primary/10 font-medium text-primary"
                        : item.danger
                          ? "text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                    }`}
                  >
                    <span
                      className={
                        current
                          ? item.danger
                            ? "text-destructive"
                            : "text-[var(--cta-bg)]"
                          : item.danger
                            ? "text-destructive/70"
                            : "text-muted-foreground"
                      }
                      aria-hidden
                    >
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
        ) : active === "danger" ? (
          <DangerZone
            email={selfEmail ?? null}
            hasTeam={Boolean(hasTeam)}
            onOpenUsage={onOpenUsage}
            onMemoryReset={onMemoryReset ?? (() => undefined)}
            onAccountDeleted={onAccountDeleted ?? (() => undefined)}
          />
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
