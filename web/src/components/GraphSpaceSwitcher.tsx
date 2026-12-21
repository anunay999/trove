import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, Lock, Search, X } from "lucide-react";
import {
  ADMIN_ORGS_UPDATED_EVENT,
  fetchAdminGraphs,
  fetchAdminOrgs,
  type GraphSpaceRecord,
  type OrgRecord,
} from "@/lib/api";
import { formatSpaceDisplay, formatSpaceRef } from "@/lib/spaceState";

export type GraphSpaceSwitcherProps = {
  canManageOrgs: boolean;
  pinnedSpaceSlug: string | null;
  activeSpace: string | null;
  onSelectSpace: (space: string | null) => void;
  onManageOrgs?: () => void;
};

type OrgWithGraphs = {
  org: OrgRecord;
  graphs: GraphSpaceRecord[];
};

export function GraphSpaceSwitcher({
  canManageOrgs,
  pinnedSpaceSlug,
  activeSpace,
  onSelectSpace,
  onManageOrgs,
}: GraphSpaceSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState<OrgWithGraphs[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const loadDirectory = useCallback(async () => {
    if (!canManageOrgs) return;
    setLoading(true);
    setError(null);
    try {
      const { orgs } = await fetchAdminOrgs();
      const settled = await Promise.all(
        orgs.map(async (org) => {
          try {
            const { graphs } = await fetchAdminGraphs(org.slug);
            return { org, graphs };
          } catch {
            return { org, graphs: [] as GraphSpaceRecord[] };
          }
        }),
      );
      setGroups(settled);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load graphs.");
    } finally {
      setLoading(false);
    }
  }, [canManageOrgs]);

  useEffect(() => {
    if (!canManageOrgs || pinnedSpaceSlug) return;
    let cancelled = false;
    const runFetch = () => {
      void fetchAdminOrgs()
        .then(({ orgs }) =>
          Promise.all(
            orgs.map(async (org) => {
              try {
                const { graphs } = await fetchAdminGraphs(org.slug);
                return { org, graphs };
              } catch {
                return { org, graphs: [] as GraphSpaceRecord[] };
              }
            }),
          ),
        )
        .then((settled) => {
          if (!cancelled) {
            setGroups(settled);
            setError(null);
          }
        })
        .catch((cause: unknown) => {
          if (!cancelled) {
            setError(cause instanceof Error ? cause.message : "Failed to load graphs.");
          }
        });
    };
    runFetch();
    const onUpdated = () => {
      void loadDirectory();
    };
    window.addEventListener(ADMIN_ORGS_UPDATED_EVENT, onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(ADMIN_ORGS_UPDATED_EVENT, onUpdated);
    };
  }, [canManageOrgs, pinnedSpaceSlug, loadDirectory]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    const focusTimer = window.setTimeout(() => searchInputRef.current?.focus(), 0);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.clearTimeout(focusTimer);
    };
  }, [open]);

  const normalizedQuery = query.trim().toLowerCase();

  const showDefaultOption =
    !normalizedQuery ||
    "all / default".includes(normalizedQuery) ||
    "default".includes(normalizedQuery) ||
    "workspace".includes(normalizedQuery);

  const filteredGroups = useMemo(() => {
    if (!groups) return [];
    if (!normalizedQuery) return groups;
    return groups
      .map(({ org, graphs }) => {
        const orgMatches =
          org.slug.toLowerCase().includes(normalizedQuery) ||
          org.name.toLowerCase().includes(normalizedQuery);
        const matchingGraphs = orgMatches
          ? graphs
          : graphs.filter((graph) => {
              const ref = formatSpaceRef(org.slug, graph.slug);
              return (
                ref.includes(normalizedQuery) ||
                graph.slug.toLowerCase().includes(normalizedQuery) ||
                graph.name.toLowerCase().includes(normalizedQuery)
              );
            });
        return { org, graphs: matchingGraphs, orgMatches };
      })
      .filter((item) => item.orgMatches || item.graphs.length > 0);
  }, [groups, normalizedQuery]);

  // Pinned trove_* API key: read-only lock badge in header.
  if (pinnedSpaceSlug) {
    return (
      <section aria-label="Graph space" className="flex min-w-36 max-w-full items-center gap-2 xl:gap-3">
        <span aria-hidden className="text-xl font-light text-border">/</span>
        <span
          title="API key locked to this isolated graph"
          className="inline-flex h-7 min-w-0 max-w-56 items-center gap-1.5 rounded-md border border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 px-2.5 font-mono text-[11.5px] text-foreground"
        >
          <Lock className="size-3 shrink-0 text-[var(--cta-bg)]" aria-hidden />
          <span className="truncate">{formatSpaceDisplay(pinnedSpaceSlug)}</span>
        </span>
      </section>
    );
  }

  if (!canManageOrgs) return null;

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        setQuery("");
        void loadDirectory();
      }
      return next;
    });
  };

  const handleSelect = (space: string | null) => {
    onSelectSpace(space);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <section aria-label="Graph space" className="flex min-w-36 max-w-full items-center gap-2 xl:gap-3">
      <span aria-hidden className="text-xl font-light text-border">/</span>
      <div
        ref={rootRef}
        className="min-w-0 max-w-60 sm:relative"
        onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
        }}
      >
        <button
          type="button"
          ref={triggerRef}
          onClick={toggleOpen}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label="Switch graph space"
          title={activeSpace ? formatSpaceDisplay(activeSpace) : "All / Default"}
          className="inline-flex h-8 max-w-full items-center gap-2 rounded-md border bg-card px-2.5 text-[12px] text-foreground transition-colors hover:border-foreground/30"
        >
          <span
            className={`size-1.5 shrink-0 rounded-full ${
              activeSpace ? "bg-[var(--cta-bg)]" : "bg-muted-foreground/60"
            }`}
            aria-hidden
          />
          <span
            className={`truncate ${
              activeSpace ? "font-mono text-[11.5px]" : "font-medium"
            }`}
          >
            {activeSpace ? formatSpaceDisplay(activeSpace) : "All / Default"}
          </span>
          <ChevronDown
            className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${
              open ? "rotate-180" : ""
            }`}
            aria-hidden
          />
        </button>

        {open ? (
          <div
            role="dialog"
            aria-label="Graph spaces"
            className="absolute left-0 top-full z-50 mt-1.5 w-80 max-w-[calc(100vw-2rem)] sm:max-w-[50vw] overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-[0_24px_48px_-16px_rgba(0,0,0,0.65)]"
          >
            <div className="flex items-center gap-2 border-b px-2.5 py-2">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter orgs & graphs…"
                aria-label="Filter orgs and graphs"
                className="h-6 min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground"
              />
              {query ? (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear filter"
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>

            <div className="max-h-64 overflow-y-auto sm:max-h-80 p-1.5">
              {showDefaultOption ? (
                <button
                  type="button"
                  onClick={() => handleSelect(null)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                    activeSpace === null
                      ? "bg-secondary text-foreground"
                      : "text-foreground/90 hover:bg-secondary/60"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60" />
                    <span className="truncate font-medium">All / Default</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-[10.5px] text-muted-foreground">default</span>
                    {activeSpace === null ? (
                      <Check className="size-3.5 text-[var(--cta-bg)]" aria-hidden />
                    ) : null}
                  </span>
                </button>
              ) : null}

              {error ? (
                <div className="mt-1 flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[12px] text-destructive">
                  <span className="truncate">{error}</span>
                  <button
                    type="button"
                    onClick={() => void loadDirectory()}
                    className="shrink-0 font-mono text-[10.5px] uppercase tracking-[0.06em] underline underline-offset-2"
                  >
                    Retry
                  </button>
                </div>
              ) : loading && groups === null ? (
                <p className="px-2.5 py-4 text-center font-mono text-[11px] text-muted-foreground">
                  Loading graphs…
                </p>
              ) : filteredGroups.length === 0 ? (
                <p className="px-2.5 py-4 text-center text-[12px] text-muted-foreground">
                  {groups && groups.length > 0
                    ? `No graphs matching "${query.trim()}".`
                    : "No isolated orgs yet."}
                </p>
              ) : (
                <div className="mt-1 flex flex-col gap-2">
                  {filteredGroups.map(({ org, graphs }) => {
                    const orgSuspended = org.status === "suspended";
                    return (
                      <div key={org.id} className="border-t pt-2 first:border-t-0 first:pt-1">
                        <div className="flex items-center justify-between gap-2 px-2 pb-1">
                          <span className="truncate text-[11px] font-medium text-muted-foreground">
                            {org.name}
                            <span className="ml-1.5 font-mono text-[10.5px] text-muted-foreground/70">
                              {org.slug}
                            </span>
                          </span>
                          {orgSuspended ? (
                            <span className="shrink-0 rounded-md bg-red-500/10 px-1.5 py-0.5 font-mono text-[9.5px] uppercase tracking-[0.05em] text-red-400">
                              suspended
                            </span>
                          ) : null}
                        </div>

                        {graphs.length === 0 ? (
                          <p className="px-2.5 py-1 text-[11.5px] text-muted-foreground/70">
                            No graphs yet
                          </p>
                        ) : (
                          <div className="flex flex-col gap-0.5">
                            {graphs.map((graph) => {
                              const ref = formatSpaceRef(org.slug, graph.slug);
                              const isSelected = activeSpace === ref;
                              const isSuspended = orgSuspended || graph.status === "suspended";
                              return (
                                <button
                                  key={graph.id}
                                  type="button"
                                  disabled={isSuspended}
                                  title={
                                    isSuspended
                                      ? "Suspended — reactivate in Admin to open"
                                      : `Switch to ${ref}`
                                  }
                                  onClick={() => handleSelect(ref)}
                                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                                    isSuspended
                                      ? "cursor-not-allowed opacity-55"
                                      : isSelected
                                        ? "bg-secondary text-foreground"
                                        : "text-foreground/90 hover:bg-secondary/60"
                                  }`}
                                >
                                  <span className="flex min-w-0 flex-col">
                                    <span className="flex items-center gap-1.5 font-mono text-[12px]">
                                      <span
                                        className={`size-1.5 shrink-0 rounded-full ${
                                          isSuspended
                                            ? "bg-red-500"
                                            : isSelected
                                              ? "bg-[var(--cta-bg)]"
                                              : "bg-emerald-500/50"
                                        }`}
                                      />
                                      <span className="truncate">
                                        {org.slug} / {graph.slug}
                                      </span>
                                    </span>
                                    {graph.name && graph.name !== graph.slug ? (
                                      <span className="truncate pl-3 text-[11px] text-muted-foreground">
                                        {graph.name}
                                      </span>
                                    ) : null}
                                  </span>

                                  <span className="flex shrink-0 items-center gap-1.5">
                                    {isSuspended ? (
                                      <span className="rounded-md bg-red-500/10 px-1.5 py-0.5 font-mono text-[9.5px] uppercase tracking-[0.05em] text-red-400">
                                        suspended
                                      </span>
                                    ) : typeof graph.nodeCount === "number" ? (
                                      <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                                        {graph.nodeCount.toLocaleString()}
                                      </span>
                                    ) : null}
                                    {isSelected ? (
                                      <Check className="size-3.5 text-[var(--cta-bg)]" aria-hidden />
                                    ) : null}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {onManageOrgs ? (
              <div className="border-t bg-background/60 p-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onManageOrgs();
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
                >
                  <span>Manage orgs &amp; graphs</span>
                  <ArrowRight className="size-3.5" aria-hidden />
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
