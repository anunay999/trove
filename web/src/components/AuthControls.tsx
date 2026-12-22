import { useEffect, useLayoutEffect, useRef, type MutableRefObject, type ReactNode } from "react";
import { SignedIn, SignedOut, UserButton, useAuth, useClerk, useUser } from "@clerk/clerk-react";
import { clerkDark } from "@/themes/clerk";
import { setSessionTokenProvider } from "@/lib/api";
import { posthog } from "@/lib/posthog";

export type AccountMenuItem = { label: string; icon: ReactNode; onSelect: () => void };

/**
 * Header auth widget. Also bridges the Clerk session into the API layer:
 * while signed in, every fetch carries a fresh session JWT. Switching team
 * counts as a session change, so the dashboard reloads in the new team.
 */
export function AuthControls({ onOpenLogin, onSessionChange, dark, menu = [], signOutRef }: {
  onOpenLogin: () => void;
  onSessionChange: (signedIn: boolean, loaded: boolean) => void;
  dark: boolean;
  /** Pages that live under the avatar instead of the tab row. */
  menu?: AccountMenuItem[];
  /** Exposes Clerk signOut so account deletion can cleanly terminate the client session. */
  signOutRef?: MutableRefObject<(() => Promise<void>) | null>;
}) {
  const { isSignedIn, isLoaded, getToken, orgId, userId: sessionUserId } = useAuth();
  const { signOut } = useClerk();
  const { user } = useUser();
  const identifiedId = useRef<string | null>(null);

  useEffect(() => {
    if (!signOutRef) return;
    signOutRef.current = async () => {
      await signOut({ redirectUrl: "/" });
    };
    return () => {
      signOutRef.current = null;
    };
  }, [signOut, signOutRef]);

  // Identify with Clerk's stable user id (PII goes on the person, not events);
  // reset only on the transition out of an identified session.
  const userId = user?.id;
  const userEmail = user?.primaryEmailAddress?.emailAddress;
  const userName = user?.fullName;
  useEffect(() => {
    if (!posthog.__loaded) return;
    if (isSignedIn && userId) {
      if (identifiedId.current === userId) return;
      if (identifiedId.current) posthog.reset();
      posthog.identify(userId, {
        ...(userEmail ? { email: userEmail } : {}),
        ...(userName ? { name: userName } : {}),
      });
      identifiedId.current = userId;
    } else if (isLoaded && !isSignedIn && identifiedId.current) {
      posthog.reset();
      identifiedId.current = null;
    }
  }, [isSignedIn, isLoaded, userId, userEmail, userName]);

  useLayoutEffect(() => {
    setSessionTokenProvider(isSignedIn ? () => getToken() : null);
  }, [isSignedIn, getToken]);

  useLayoutEffect(() => {
    onSessionChange(!!isSignedIn, isLoaded);
  }, [isSignedIn, isLoaded, orgId, sessionUserId, onSessionChange]);

  return (
    <>
      <SignedOut>
        <button
          type="button"
          onClick={onOpenLogin}
          className="h-8 rounded-md bg-[var(--cta-bg)] px-3.5 text-[13px] font-medium text-[var(--cta-fg)] transition-transform active:scale-[0.98]"
        >
          Log in
        </button>
      </SignedOut>
      <SignedIn>
        <UserButton afterSignOutUrl="/" appearance={dark ? { baseTheme: clerkDark } : undefined}>
          <UserButton.MenuItems>
            {menu.map((item) => (
              <UserButton.Action key={item.label} label={item.label} labelIcon={item.icon} onClick={item.onSelect} />
            ))}
            <UserButton.Action label="manageAccount" />
            <UserButton.Action label="signOut" />
          </UserButton.MenuItems>
        </UserButton>
      </SignedIn>
    </>
  );
}
