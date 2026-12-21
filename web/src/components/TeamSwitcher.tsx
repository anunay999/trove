import { useEffect } from "react";
import { OrganizationSwitcher, useOrganization, useOrganizationList } from "@clerk/clerk-react";
import { clerkDark } from "@/themes/clerk";
import { getRuntimeConfig } from "@/lib/runtimeConfig";

/**
 * The team this account's credentials act in. Choosing one makes it the active
 * Clerk organization, and the next API request moves the user's tenant there.
 * Personal is hidden: inside a team, "Mine" already means your private memories.
 * When `allowOrgCreation` is enabled (self-hosted), renders even with 0 orgs so
 * users can create their first team directly from the header.
 */
export function TeamSwitcher({
  dark,
  teamOrgId,
  allowOrgCreation = getRuntimeConfig().allowOrgCreation,
}: {
  dark: boolean;
  teamOrgId: string | null;
  allowOrgCreation?: boolean;
}) {
  const { organization, isLoaded } = useOrganization();
  const { userMemberships, setActive, isLoaded: listLoaded } = useOrganizationList({ userMemberships: true });

  // A session can start with no active org while the server still acts in a team; show that one.
  useEffect(() => {
    if (!isLoaded || organization || !teamOrgId || !setActive) return;
    void setActive({ organization: teamOrgId }).catch(() => undefined);
  }, [isLoaded, organization, teamOrgId, setActive]);

  if (!listLoaded) return null;
  if (!allowOrgCreation && (userMemberships?.count ?? 0) === 0) return null;
  return (
    <>
      <span aria-hidden className="text-xl font-light text-border">/</span>
      <section aria-label="Team" className="min-w-0 max-w-40 [&_button]:max-w-full [&_button]:truncate">
        <OrganizationSwitcher
          hidePersonal
          appearance={{
            baseTheme: dark ? clerkDark : undefined,
            ...(allowOrgCreation
              ? {}
              : { elements: { organizationSwitcherPopoverActionButton__createOrganization: { display: "none" } } }),
          }}
        />
      </section>
    </>
  );
}
