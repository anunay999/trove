import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AuthenticateWithRedirectCallback } from "@clerk/clerk-react";
import { GITHUB_PATH } from "@/lib/brandIcons";
import { clearLayout, layoutOwnerKey } from "@/lib/graphLayoutCache";
import { getRuntimeConfig, isMarketingFrontDoor } from "@/lib/runtimeConfig";
import { defaultSignedOutView, type SignedOutView } from "@/lib/signedOutView";
import { Overview } from "@/pages/Overview";
// The force-graph library is the biggest thing we ship. Split it out so the
// landing, which most visitors never scroll past, doesn't download the explorer.
const GraphView = lazy(() => import("@/pages/GraphView").then((m) => ({ default: m.GraphView })));
import { Landing } from "@/pages/Landing";
import { Agents } from "@/pages/Agents";
import { UsageActivity } from "@/pages/UsageActivity";
import { Settings, type SettingsSection } from "@/pages/Settings";
import { WaitlistGate } from "@/pages/WaitlistGate";
import { Gauge, KeyRound, ShieldCheck } from "lucide-react";
import { motion } from "motion/react";
import { AuthControls, type AccountMenuItem } from "@/components/AuthControls";
import { TeamSwitcher } from "@/components/TeamSwitcher";
import { LoginDrawer } from "@/components/LoginDrawer";
import { QuotaBanner } from "@/components/QuotaBanner";
import { UserSwitcher, switchToUser, userLabel } from "@/components/UserSwitcher";
import {
  fetchGraph,
  fetchMe,
  takeImpersonationBounce,
  fetchStats,
  getImpersonation,
  setImpersonation,
  type GraphSnapshot,
  type Me,
  type Scope,
  type Stats,
} from "@/lib/api";

type Tab = "overview" | "graph" | "agents" | "usage" | "keys" | "settings" | "admin";

// The tab is the URL. /graph, /agents, /usage, /keys, /settings and /admin are
// first-class addresses you can link, bookmark and reload, and the back button
// walks them cleanly. Overview is the root; /overview is accepted and normalised
// away. Keep this list in step with DASHBOARD_PATHS in src/webRoutes.ts —
// tests/web-routes.test.ts enforces 1-to-1 sync.
const TABS: Tab[] = ["overview", "graph", "agents", "usage", "keys", "settings", "admin"];

const SETTINGS_TABS = new Set<Tab>(["keys", "settings", "admin"]);

function isSettingsTab(candidate: Tab): boolean {
  return SETTINGS_TABS.has(candidate);
}

function settingsSectionFor(candidate: Tab): SettingsSection {
  if (candidate === "admin") return "admin";
  return "keys";
}

/** Quick account shortcuts in the Clerk avatar dropdown. */
const MENU_TABS: Partial<Record<Tab, { label: string; icon: ReactNode }>> = {
  usage: { label: "Usage & billing", icon: <Gauge className="size-4" /> },
  keys: { label: "API keys", icon: <KeyRound className="size-4" /> },
  admin: { label: "Admin", icon: <ShieldCheck className="size-4" /> },
};

function tabFromPath(pathname: string): Tab {
  const segment = pathname.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
  if (!segment) return "overview";
  return TABS.find((candidate) => candidate === segment) ?? "overview";
}

function pathForTab(tab: Tab): string {
  return tab === "overview" ? "/" : `/${tab}`;
}

function overviewScopeFromSearch(search: string): Exclude<Scope, "all"> {
  return new URLSearchParams(search).get("scope") === "team" ? "team" : "mine";
}

function searchWithoutOverviewParams(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("scope");
  params.delete("brief");
  params.delete("node");
  const next = params.toString();
  return next ? `?${next}` : "";
}

function nodeIdFromSearch(search: string): string | null {
  const raw = new URLSearchParams(search).get("node")?.trim();
  return raw ? raw : null;
}

function goToApp(hash = "") {
  const host = window.location.hostname.replace(/^www\./, "");
  const port = window.location.port ? `:${window.location.port}` : "";
  window.location.assign(`${window.location.protocol}//app.${host}${port}/${hash}`);
}

export default function App() {
  const config = getRuntimeConfig();
  const clerkEnabled = !!config.clerkPublishableKey;
  // On hosted SaaS, app.<domain> is the product and the bare marketing domain is
  // the front door. Self-hosted deployments skip the landing page completely and
  // open the Trove app (or Clerk sign-in) directly on their own host.
  const isFrontDoor = isMarketingFrontDoor(config, window.location.hostname);
  const [tab, setTab] = useState<Tab>(() => tabFromPath(window.location.pathname));
  // The app is dark only; components still take `dark` so their palettes stay explicit.
  const dark = true;
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
  const [graphFocusNodeId, setGraphFocusNodeId] = useState<string | null>(() =>
    nodeIdFromSearch(window.location.search),
  );
  const graphFocusNodeIdRef = useRef<string | null>(graphFocusNodeId);
  useEffect(() => {
    graphFocusNodeIdRef.current = graphFocusNodeId;
  }, [graphFocusNodeId]);
  // A "view as" that the API refused bounces back to yourself on reload; this
  // carries the reason across so the switcher is not silently inert.
  const [error, setError] = useState<string | null>(() => takeImpersonationBounce());
  const [me, setMe] = useState<Me | null>(null);
  // Whose memories each page shows. Overview has no "all": its rollups are per space.
  const [overviewScope, setOverviewScope] = useState<Exclude<Scope, "all">>(() =>
    overviewScopeFromSearch(window.location.search),
  );
  const [graphScope, setGraphScope] = useState<Scope>("mine");
  // A key-only dashboard never gets `me` (that is the Clerk session's answer), so the mount probe's team flag stands in.
  const [probedTeam, setProbedTeam] = useState(false);
  const hasTeam = !!(me?.hasTeam ?? probedTeam);
  // Agents reads lint from the same stats, and that is always your own graph.
  const statsScope = hasTeam && (tab === "overview" || tab === "usage") ? overviewScope : "mine";
  const snapshotScope = hasTeam ? graphScope : "mine";
  const [signedIn, setSignedIn] = useState(false);
  const [drawer, setDrawer] = useState<{ open: boolean; mode: "sign-in" | "sign-up"; email?: string }>({ open: false, mode: "sign-in" });
  /**
   * What a signed-out visitor sees on the app host.
   *
   * It used to be "connect" — the API-key form, as the front page of the
   * product. That was right when a key was the only way in and is wrong now
   * that accounts are: someone arriving at app.<domain> is asked for a
   * credential they have probably never minted, with the actual way in (log in)
   * relegated to a line of small print underneath.
   *
   * So the key form stops being the default and becomes what it always was — a
   * fallback. It is still reachable by the #connect hash the landing links to,
   * and it is still the DEFAULT on a deployment with no Clerk, where a key is
   * genuinely the only credential that exists.
   */
  const [signedOutView, setSignedOutView] = useState<SignedOutView>(() => defaultSignedOutView(clerkEnabled));
  // OAuth providers bounce back to #/sso-callback after the drawer has
  // unmounted; a mounted Clerk callback component must finish the handshake.
  const [ssoCallback] = useState(() => window.location.hash.includes("sso-callback"));
  // Until Clerk finishes restoring the session, showing the landing would
  // flash it at every signed-in reload; hold a quiet splash instead.
  const [clerkLoaded, setClerkLoaded] = useState(!clerkEnabled);

  useEffect(() => {
    // If Clerk can't initialize (outage, wrong domain), don't brick the page.
    const fallback = window.setTimeout(() => setClerkLoaded(true), 4000);
    return () => window.clearTimeout(fallback);
  }, []);
  // With Clerk enabled, a stored API key no longer auto-opens the dashboard —
  // the landing is the front door; the key path is an explicit choice.
  const [tokenDashboard, setTokenDashboard] = useState(false);

  useEffect(() => {
    document.documentElement.classList.add("dark");
    window.localStorage.removeItem("trove_theme");
  }, []);

  // /v1/me is where the API says whether it wants a credential at all. A local
  // or demo server started with auth off answers mode "disabled" to anyone, and
  // then parking on the connect form asks for a key that server would ignore —
  // which is how the dashboard managed to render with no tab row at all. A
  // Clerk session change is not the only way to learn this, so ask once at
  // mount, on every path. Kept apart from `me`: this is the server's mode, not
  // the caller's identity, and it must never race the session's own answer.
  const [authDisabled, setAuthDisabled] = useState(false);
  const [authProbed, setAuthProbed] = useState(false);
  useEffect(() => {
    let live = true;
    void fetchMe()
      .then((result) => {
        if (!live) return;
        setAuthDisabled(result.mode === "disabled");
        setProbedTeam(!!result.hasTeam);
      })
      .catch(() => undefined)
      .finally(() => {
        if (live) setAuthProbed(true);
      });
    return () => {
      live = false;
    };
  }, []);

  const hasApiToken = !!window.localStorage.getItem("trove_token");
  const tokenMode = !signedIn && hasApiToken && (tokenDashboard || !clerkEnabled);
  const canLoad = signedIn || tokenMode || authDisabled;

  /**
   * Decoupled, route-scoped loaders with independent sequence guards:
   * - Never fire guaranteed 401s before auth is settled (e.g. anonymous / bot visits).
   * - Only fetch /v1/graph when the Graph tab is active, and only fetch /v1/stats
   *   when Overview or Agents is active. Changing one scope never refetches the other.
   */
  const statsSeq = useRef(0);
  const graphSeq = useRef(0);
  const loadStats = useCallback(async () => {
    const seq = (statsSeq.current += 1);
    setError(null);
    setStatsLoading(true);
    try {
      const statsResult = await fetchStats(statsScope);
      if (seq !== statsSeq.current) return;
      setStats(statsResult);
    } catch (cause) {
      if (seq !== statsSeq.current) return;
      setError(cause instanceof Error ? cause.message : "Failed to load Trove stats.");
    } finally {
      if (seq === statsSeq.current) setStatsLoading(false);
    }
  }, [statsScope]);

  const loadGraph = useCallback(async () => {
    const seq = (graphSeq.current += 1);
    setError(null);
    try {
      const focus = nodeIdFromSearch(window.location.search) ?? graphFocusNodeIdRef.current;
      const graphResult = await fetchGraph(snapshotScope, {
        limit: 180,
        ...(focus ? { focus } : {}),
      });
      if (seq !== graphSeq.current) return;
      setSnapshot(graphResult);
    } catch (cause) {
      if (seq !== graphSeq.current) return;
      setError(cause instanceof Error ? cause.message : "Failed to load Trove graph.");
    }
  }, [snapshotScope]);

  const load = useCallback(async () => {
    if (tab === "graph") {
      await loadGraph();
    } else {
      await loadStats();
    }
  }, [tab, loadGraph, loadStats]);

  useEffect(() => {
    if (!canLoad) return;
    if (tab === "overview" || tab === "agents" || tab === "usage") void loadStats();
  }, [canLoad, tab, loadStats]);

  useEffect(() => {
    if (!canLoad) return;
    if (tab === "graph") void loadGraph();
  }, [canLoad, tab, loadGraph]);

  const onSessionChange = useCallback((isSignedIn: boolean, loaded: boolean) => {
    setClerkLoaded(loaded);
    setSignedIn(isSignedIn);
    if (isSignedIn) {
      setDrawer((current) => ({ ...current, open: false }));
      void fetchMe().then(setMe).catch(() => setMe(null));
    } else {
      setMe(null);
      // A "view as" choice belongs to the admin who made it, not to the
      // browser. Once Clerk has settled on signed-out, drop it so the next
      // person to sign in here starts in their own account. Gated on `loaded`
      // because Clerk reports signed-out while it is still restoring.
      if (loaded && getImpersonation()) setImpersonation(null);
    }
  }, []);

  const identity = me?.identity ?? null;
  const impersonating = me?.impersonating ?? null;
  // A layout belongs to the graph it describes, and viewing as someone else is
  // a different graph again.
  const layoutOwner = layoutOwnerKey(identity, impersonating);
  const isWaitlisted = signedIn && identity != null && identity.status !== "active";
  const isAdmin = identity?.role === "admin" && identity.status === "active";
  const dashboardReady = !error && (signedIn ? !isWaitlisted : tokenMode || authDisabled);
  const clerkSettling = clerkEnabled && !clerkLoaded;
  const showLanding = isFrontDoor;
  // Without Clerk the key form is the default view, so wait for /v1/me first:
  // a server with auth off needs no key, and the form must not flash at it.
  const showConnect = !signedIn && !dashboardReady && signedOutView === "connect" && (clerkEnabled || authProbed);
  // Everything else a signed-out visitor to the app host can be: not the
  // landing (that is the front door's job), not the key form, and never the
  // dashboard branches below — those read `stats` and would render an empty
  // shell. A 401 from an unauthenticated load lands here too, which is why the
  // connect form no longer special-cases it.
  const showSignIn = !signedIn && !dashboardReady && !showLanding && !showConnect && clerkEnabled;

  const disconnectKey = useCallback(() => {
    window.localStorage.removeItem("trove_token");
    clearLayout();
    setImpersonation(null);
    setTokenDashboard(false);
    setSignedOutView(defaultSignedOutView(clerkEnabled));
    setStats(null);
    setSnapshot(null);
    setError(null);
  }, [clerkEnabled]);

  const hasAccountSettings = signedIn && identity?.status === "active";
  const allTabs: Tab[] = hasAccountSettings
    ? (isAdmin
        ? ["overview", "graph", "agents", "usage", "keys", "settings", "admin"]
        : ["overview", "graph", "agents", "usage", "keys", "settings"])
    : ["overview", "graph", "agents", "usage"];
  // "View as" is a lens on another member's graph; account settings, billing,
  // API keys, and admin controls belong to your own account.
  const tabs: Tab[] = impersonating
    ? allTabs.filter((candidate) => !isSettingsTab(candidate))
    : allTabs;
  const activeTab: Tab = tabs.includes(tab) ? tab : "overview";
  const accountMenu = clerkEnabled && !isFrontDoor && signedIn;
  // Primary header destinations: Overview, Graph, Agents, Usage, and (when signed in) Settings.
  const navTabs: Array<{ id: Tab; label: string; active: boolean }> = [
    { id: "overview", label: "Overview", active: activeTab === "overview" },
    { id: "graph", label: "Graph", active: activeTab === "graph" },
    { id: "agents", label: "Agents", active: activeTab === "agents" },
    { id: "usage", label: "Usage", active: activeTab === "usage" },
    ...(tabs.includes("keys")
      ? [{ id: "keys" as const, label: "Settings", active: isSettingsTab(activeTab) }]
      : []),
  ];

  // Clicking a tab is a navigation, not a state change: push it, so back and
  // forward walk the tabs instead of walking out of the app.
  const selectTab = useCallback((next: Tab, hash = "") => {
    setTab(next);
    if (next === "graph") {
      graphFocusNodeIdRef.current = null;
      setGraphFocusNodeId(null);
    }
    const nextPath = pathForTab(next);
    const nextSearch = next === "overview" || next === "usage"
      ? (overviewScope === "team" ? "?scope=team" : "")
      : searchWithoutOverviewParams(window.location.search);
    if (
      window.location.pathname !== nextPath
      || window.location.search !== nextSearch
      || window.location.hash !== hash
    ) {
      window.history.pushState(null, "", nextPath + nextSearch + hash);
    }
    if (hash) {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  }, [overviewScope]);

  const exploreInGraph = useCallback((nodeId: string) => {
    if (statsScope === "team" && hasTeam) setGraphScope("team");
    graphFocusNodeIdRef.current = nodeId;
    setGraphFocusNodeId(nodeId);
    setTab("graph");
    const nextUrl = `/graph?node=${encodeURIComponent(nodeId)}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.pushState(null, "", nextUrl);
    }
  }, [statsScope, hasTeam]);

  const accountMenuItems: AccountMenuItem[] = tabs.flatMap((candidate) => {
    const item = MENU_TABS[candidate];
    if (!item) return [];
    const label = candidate === "usage" && !config.billingEnabled ? "Usage" : item.label;
    return [{ ...item, label, onSelect: () => selectTab(candidate) }];
  });
  // A new scope is a different graph: drop the old one so nothing stale stays on screen.
  const changeGraphScope = useCallback((next: Scope) => {
    setSnapshot(null);
    setGraphScope(next);
  }, []);
  const changeOverviewScope = useCallback((next: Exclude<Scope, "all">) => {
    setStats(null);
    setOverviewScope(next);
    const params = new URLSearchParams(window.location.search);
    if (next === "team") params.set("scope", "team");
    else params.delete("scope");
    params.delete("brief");
    const qs = params.toString();
    const target = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", target);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setTab(tabFromPath(window.location.pathname));
      setOverviewScope(overviewScopeFromSearch(window.location.search));
      const nextNode = nodeIdFromSearch(window.location.search);
      graphFocusNodeIdRef.current = nextNode;
      setGraphFocusNodeId(nextNode);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Nothing about the URL is trustworthy until the tab row is: Clerk settled,
  // the API's auth mode heard, and — once signed in — the identity that decides
  // whether keys and admin are on the list at all. Correcting before then would
  // rewrite a perfectly good deep link into "/" and then back again.
  const navigationSettled = !clerkSettling && authProbed && (!signedIn || me !== null);

  // A path this visitor cannot open — /admin as a member, /keys while viewing as
  // someone else, any tab at all before the dashboard opens — resolves the way
  // `activeTab` already resolves it, and the address bar is rewritten to agree
  // rather than left standing as a claim the page does not honour. replaceState,
  // because nobody asked for this history entry. The hash rides along untouched:
  // the front-door drawers and Clerk's #/sso-callback own it.
  useEffect(() => {
    if (!navigationSettled) return;
    const canonical = dashboardReady ? pathForTab(activeTab) : "/";
    if (window.location.pathname !== canonical) {
      window.history.replaceState(null, "", canonical + window.location.search + window.location.hash);
    }
  }, [activeTab, dashboardReady, navigationSettled]);

  const openLogin = useCallback(() => {
    if (isFrontDoor) return goToApp("#login");
    setDrawer({ open: true, mode: "sign-in" });
  }, [isFrontDoor]);
  const openSignUp = useCallback((email?: string) => {
    if (isFrontDoor) return goToApp(`#signup${email ? `?email=${encodeURIComponent(email)}` : ""}`);
    setDrawer({ open: true, mode: "sign-up", email });
  }, [isFrontDoor]);

  // Arriving from the front door (or via deep hash on a self-hosted instance):
  // open the drawer the visitor asked for, once Clerk is ready to render it.
  // Already signed in? The hash is stale; drop it.
  useEffect(() => {
    if (isFrontDoor || !clerkLoaded) return;
    const hash = window.location.hash;
    if (!hash.startsWith("#login") && !hash.startsWith("#signup") && !hash.startsWith("#connect")) return;
    if (!signedIn) {
      if (hash.startsWith("#login")) setDrawer({ open: true, mode: "sign-in" });
      else if (hash.startsWith("#signup")) {
        const email = new URLSearchParams(hash.split("?")[1] ?? "").get("email") ?? undefined;
        setDrawer({ open: true, mode: "sign-up", email });
      } else setSignedOutView("connect");
    }
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, [isFrontDoor, clerkLoaded, signedIn]);

  return (
    // The landing is always dark. The night tokens go on the shell, not just the
    // header: the header is 90% opaque, so a light body showed through as a grey bar.
    <div
      className={`${showLanding ? "landing-chrome bg-background" : ""} ${
        activeTab === "graph" && dashboardReady ? "flex h-dvh flex-col overflow-hidden" : "flex min-h-screen flex-col"
      }`}
    >
      <header className="sticky top-0 z-20 shrink-0 border-b bg-background/95 backdrop-blur-sm">
        {/* Three regions, and the outer two carry the centring. The tabs used to
            take `flex-1` and start at their own left edge, which pinned them
            against the wordmark and left the whole right half empty. Giving the
            brand and the controls `flex-1` instead makes them equal, so the
            nav — sized to its content — sits on the header's true centre
            whatever the tab count, and still lands right when there is no nav
            at all (signed out), where two equal siblings simply split the bar.

            Below sm none of that applies: five tabs and the account controls do
            not fit one 375px line, so the tab row wraps to its own (order-last,
            full width, bled to the edges so it scrolls past the padding). From
            sm it sits back inline and absorbs any remaining squeeze by
            scrolling, so the document never gets a horizontal scrollbar. */}
        <div
          className={`flex min-h-14 w-full flex-wrap items-center gap-x-6 gap-y-2 px-6 py-2 sm:flex-nowrap sm:py-0 ${
            /* The app bar spans the window. Centring the tabs was only half the
               problem: the row itself sat in a max-w-7xl container, so on a wide
               screen the wordmark and the account both stopped short of the
               corners by whatever gutter the container left — about 180px at
               2000px wide — and read as floating rather than anchored. The
               canvas underneath is already full-bleed, which made it obvious.

               The landing keeps the container: it is a marketing page whose
               content is measured to a column, and a header wider than the page
               it heads would be the same mistake in the other direction. */
            showLanding ? "mx-auto max-w-7xl 2xl:max-w-[88rem]" : ""
          }`}
        >
          <div className="flex min-w-0 shrink-0 items-center gap-3 sm:flex-1">
            <a href="/" className="flex shrink-0 items-center gap-2 font-display text-[19px] font-medium tracking-[-0.03em]">
              <img src="/favicon.svg?v=3" alt="" className="size-5" />
              Trove
            </a>
            {showLanding ? (
              <nav aria-label="Sections" className="ml-6 hidden items-center gap-6 text-[13px] text-muted-foreground md:flex">
                <a href="#features" className="transition-colors hover:text-foreground">Features</a>
                <a href="#compare" className="transition-colors hover:text-foreground">Compare</a>
                <a href="#pricing" className="transition-colors hover:text-foreground">Pricing</a>
                <a href="#faq" className="transition-colors hover:text-foreground">FAQ</a>
              </nav>
            ) : null}
            {accountMenu && dashboardReady && !impersonating ? (
              <TeamSwitcher
                dark={dark}
                teamOrgId={me?.teamOrgId ?? null}
                allowOrgCreation={config.allowOrgCreation}
              />
            ) : null}
          </div>
          {dashboardReady && !showLanding && (
            <nav className="order-last -mx-6 flex w-[calc(100%+3rem)] items-center gap-1 overflow-x-auto px-6 py-1 [scrollbar-width:none] sm:order-none sm:mx-0 sm:w-auto sm:min-w-0 sm:shrink sm:justify-center sm:px-0 [&::-webkit-scrollbar]:hidden">
              {navTabs.map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  onClick={() => selectTab(candidate.id)}
                  aria-current={candidate.active ? "page" : undefined}
                  className={`relative shrink-0 px-3 py-2 text-[13px] transition-colors ${
                    candidate.active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {candidate.label}
                  {candidate.active ? (
                    <motion.span
                      layoutId="tab-strata"
                      transition={{ type: "spring", stiffness: 520, damping: 40 }}
                      className="absolute inset-x-3 bottom-0 h-[2px] rounded-full bg-[var(--cta-bg)]"
                    />
                  ) : null}
                </button>
              ))}
            </nav>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3 sm:flex-1 sm:justify-end">
            {dashboardReady && !showLanding && (activeTab === "overview" || activeTab === "graph" || activeTab === "usage") && (
              <button
                type="button"
                onClick={() => void load()}
                className="h-7 rounded-md px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-[var(--muted)] hover:text-foreground"
              >
                Refresh
              </button>
            )}
            {tokenMode && (
              <button
                type="button"
                onClick={disconnectKey}
                className="h-7 rounded-md px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-[var(--muted)] hover:text-foreground"
              >
                Disconnect
              </button>
            )}
            <a
              href="https://github.com/anunay999/trove"
              target="_blank"
              rel="noreferrer noopener"
              aria-label="Trove on GitHub"
              className="flex size-7 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:text-foreground"
            >
              <svg viewBox="0 0 24 24" className="size-[15px] fill-current" aria-hidden>
                <path d={GITHUB_PATH} />
              </svg>
            </a>
            {isAdmin && identity && dashboardReady && (
              <UserSwitcher self={identity} impersonating={impersonating} />
            )}
            {/* The front door has no session of its own to show: Log in always goes to the app. */}
            {clerkEnabled && isFrontDoor && (
              <>
                <button
                  type="button"
                  onClick={openLogin}
                  className="h-8 rounded-[7px] border border-[var(--input)] bg-[var(--card)] px-3.5 text-[13px] font-medium text-foreground transition-[border-color,transform] hover:border-[var(--glacier)] active:scale-[0.98]"
                >
                  Log in
                </button>
                <button
                  type="button"
                  onClick={() => openSignUp()}
                  className="hidden h-8 rounded-[7px] bg-[var(--cta-bg)] px-3.5 text-[13px] font-semibold text-[var(--cta-fg)] transition-[opacity,transform] hover:opacity-90 active:scale-[0.98] sm:inline-flex sm:items-center"
                >
                  Start free
                </button>
              </>
            )}
            {clerkEnabled && !isFrontDoor && <AuthControls onOpenLogin={openLogin} onSessionChange={onSessionChange} dark={dark} menu={accountMenu ? accountMenuItems : []} />}
          </div>
        </div>
      </header>

      {impersonating && (
        <div className="shrink-0 border-b border-amber-600/30 bg-amber-500/10">
          <div className="mx-auto flex h-9 w-full max-w-7xl items-center gap-3 px-6 text-[13px] 2xl:max-w-[88rem]">
            <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            <span className="truncate">
              Viewing Trove as <strong className="font-medium">{userLabel(impersonating)}</strong>. Anything you
              write lands in their graph, recorded as you.
            </span>
            <button
              type="button"
              onClick={() => switchToUser(null)}
              className="ml-auto shrink-0 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground transition-colors hover:text-foreground"
            >
              Back to my account
            </button>
          </div>
        </div>
      )}

      {dashboardReady && !showLanding && !impersonating && hasAccountSettings && config.billingEnabled && (
        <QuotaBanner
          enabled={true}
          onOpenUsage={() => selectTab("usage")}
          onOpenCleanup={() => selectTab("usage", "#cleanup")}
        />
      )}

      {showLanding ? (
        <Landing onJoin={(email) => openSignUp(email)} onLogin={openLogin} onConnectKey={() => goToApp("#connect")} />
      ) : clerkSettling ? (
        <div className="flex flex-1 items-center justify-center">
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted-foreground">Loading…</p>
        </div>
      ) : isWaitlisted ? (
        <WaitlistGate email={identity?.email ?? null} dark={dark} />
      ) : showSignIn ? (
        <div className="mx-auto mt-24 w-full max-w-sm rounded-xl border bg-card p-8 text-center shadow-[0_30px_60px_-40px_var(--ice-deep)]">
          <h2 className="text-2xl font-medium tracking-[-0.025em]">Your memory is behind a login</h2>
          <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
            Log in to open it.
          </p>
          <button
            type="button"
            onClick={openLogin}
            className="mt-6 h-10 w-full rounded-[7px] bg-[var(--cta-bg)] text-sm font-medium text-[var(--cta-fg)] transition-transform active:scale-[0.98]"
          >
            Log in
          </button>
          <p className="mt-4 text-[13px] text-muted-foreground">
            or{" "}
            <button
              type="button"
              onClick={() => setSignedOutView("connect")}
              className="font-medium text-foreground underline-offset-4 hover:underline"
            >
              use an API key
            </button>
          </p>
        </div>
      ) : showConnect ? (
        <div className="mx-auto mt-24 w-full max-w-sm rounded-xl border bg-card p-8 shadow-[0_30px_60px_-40px_var(--ice-deep)]">
          <h2 className="text-2xl font-medium tracking-[-0.025em]">Connect to Trove</h2>
          <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
            Enter your API key to open the dashboard.
          </p>
          <form
            className="mt-5 flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get("token");
              if (typeof value === "string" && value.trim()) {
                window.localStorage.setItem("trove_token", value.trim());
                setTokenDashboard(true);
                // Without Clerk this stays on the key form, so a key the
                // server refuses brings the form back instead of a bare 401.
                setSignedOutView(defaultSignedOutView(clerkEnabled));
                void load();
              }
            }}
          >
            <input
              name="token"
              type="password"
              placeholder="API key"
              autoFocus
              className="h-10 rounded-[7px] border border-[var(--input)] bg-background px-3 font-mono text-sm outline-none placeholder:text-muted-foreground focus:border-ring focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--glacier)_18%,transparent)]"
            />
            <button
              type="submit"
              className="h-10 rounded-[7px] bg-primary text-sm font-medium text-primary-foreground transition-transform active:scale-[0.98]"
            >
              Connect
            </button>
          </form>
          {clerkEnabled && (
            <p className="mt-4 text-center text-[13px] text-muted-foreground">
              or{" "}
              <button type="button" onClick={openLogin} className="font-medium text-foreground underline-offset-4 hover:underline">
                log in
              </button>
            </p>
          )}
        </div>
      ) : error ? (
        <div className="mx-auto mt-16 max-w-md rounded-lg border bg-card p-6 text-center">
          <p className="text-sm text-muted-foreground">{error}</p>
          <p className="mt-2 font-mono text-[11px] text-muted-foreground">
            Is the Trove API running on :8787?
          </p>
        </div>
      ) : activeTab === "overview" ? (
        <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
          <Overview
            stats={stats}
            dark={dark}
            scope={statsScope}
            onScopeChange={hasTeam ? changeOverviewScope : undefined}
            onOpenGraph={() => {
              if (statsScope === "team" && hasTeam) setGraphScope("team");
              selectTab("graph");
            }}
            onExploreInGraph={exploreInGraph}
            onOpenAgents={() => selectTab("agents")}
            onOpenUsage={() => selectTab("usage")}
          />
        </main>
      ) : activeTab === "graph" ? (
        <main className="min-h-0 flex-1">
          <Suspense fallback={<div className="h-full w-full" />}>
            <GraphView
              key={snapshotScope}
              snapshot={snapshot}
              dark={dark}
              layoutOwner={layoutOwner && snapshotScope !== "mine" ? `${layoutOwner}~${snapshotScope}` : layoutOwner}
              scope={snapshotScope}
              onScopeChange={hasTeam ? changeGraphScope : undefined}
              initialNodeId={graphFocusNodeId}
              onNavigateUsage={tabs.includes("usage") ? (hash) => selectTab("usage", hash ?? "") : undefined}
            />
          </Suspense>
        </main>
      ) : activeTab === "agents" ? (
        <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
          <Agents stats={stats} onOpenKeys={tabs.includes("keys") ? () => selectTab("keys") : undefined} />
        </main>
      ) : activeTab === "usage" ? (
        <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
          <UsageActivity
            stats={stats}
            statsLoading={statsLoading}
            scope={statsScope}
            onScopeChange={hasTeam ? changeOverviewScope : undefined}
            hasAccountSettings={hasAccountSettings && !impersonating}
          />
        </main>
      ) : (
        <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
          <Settings
            section={settingsSectionFor(activeTab)}
            onSectionChange={(section) => selectTab(section)}
            canViewKeys={tabs.includes("keys")}
            canViewAdmin={tabs.includes("admin")}
            selfClerkUserId={identity?.clerkUserId}
            onOpenAgents={() => selectTab("agents")}
            onOpenUsage={() => selectTab("usage")}
          />
        </main>
      )}

      {clerkEnabled && (
        <LoginDrawer
          open={drawer.open}
          mode={drawer.mode}
          prefillEmail={drawer.email}
          onClose={() => setDrawer((current) => ({ ...current, open: false }))}
          dark={dark}
        />
      )}

      {clerkEnabled && ssoCallback && !signedIn && (
        <div className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-3 bg-background">
          <AuthenticateWithRedirectCallback signInFallbackRedirectUrl="/" signUpFallbackRedirectUrl="/" />
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted-foreground">Completing sign-in…</p>
        </div>
      )}
    </div>
  );
}
