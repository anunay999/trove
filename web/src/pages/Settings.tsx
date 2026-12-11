import { Gauge, KeyRound, ShieldCheck } from "lucide-react";
import { PlanCard } from "@/components/PlanCard";
import { ApiKeys } from "@/pages/ApiKeys";
import { Admin } from "@/pages/Admin";

export type SettingsSection = "usage" | "keys" | "admin";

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
  usage: "Usage & billing",
  keys: "API keys",
  admin: "Admin",
};

export function Settings({
  section,
  onSectionChange,
  canViewKeys,
  canViewAdmin,
  selfClerkUserId,
  onOpenAgents,
}: {
  section: SettingsSection;
  onSectionChange: (next: SettingsSection) => void;
  canViewKeys: boolean;
  canViewAdmin: boolean;
  selfClerkUserId?: string;
  onOpenAgents?: () => void;
}) {
  const groups: NavGroup[] = [
    {
      heading: "Workspace",
      items: [
        { id: "usage", label: "Usage & billing", icon: <Gauge className="size-4" /> },
        ...(canViewKeys ? [{ id: "keys" as const, label: "API keys", icon: <KeyRound className="size-4" /> }] : []),
      ],
    },
    ...(canViewAdmin
      ? [{
          heading: "Administration",
          items: [{ id: "admin" as const, label: "Admin", icon: <ShieldCheck className="size-4" /> }],
        }]
      : []),
  ];

  const allItems = groups.flatMap((group) => group.items);
  const active: SettingsSection = allItems.some((item) => item.id === section) ? section : "usage";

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
        </nav>
      </aside>

      <div className="min-w-0 flex-1 border-t pt-6 md:border-l md:border-t-0 md:pl-10 md:pt-0">
        <div className="mb-5 flex items-center gap-2 text-[12px] text-muted-foreground">
          <span>Settings</span>
          <span aria-hidden>/</span>
          <span className="text-foreground">{SECTION_TITLE[active]}</span>
        </div>

        {active === "usage" ? (
          <PlanCard />
        ) : active === "keys" ? (
          <ApiKeys onOpenAgents={onOpenAgents} />
        ) : (
          <Admin selfClerkUserId={selfClerkUserId} />
        )}
      </div>
    </div>
  );
}
