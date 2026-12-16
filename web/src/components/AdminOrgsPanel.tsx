import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eraser,
  GitFork,
  KeyRound,
  Pause,
  Play,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createAdminGraph,
  createAdminGraphKey,
  createAdminOrg,
  deleteAdminGraph,
  deleteAdminOrg,
  fetchAdminGraphs,
  fetchAdminGraphKeys,
  fetchAdminOrgs,
  notifyAdminOrgsUpdated,
  revokeAdminGraphKey,
  updateAdminGraph,
  updateAdminOrg,
  uploadSourceFile,
  wipeAdminGraph,
  type GraphSpaceRecord,
  type OrgRecord,
  type OrgStatus,
  type SpaceKeyRecord,
  type SpaceKeyScope,
  type UploadSourceResult,
} from "@/lib/api";
import { formatSpaceRef, isValidSlug, slugifyInput } from "@/lib/spaceState";

const UPLOAD_ACCEPT = ".pdf,.docx,.pptx,.ppt,.xlsx,.txt,.md";

const SPACE_SCOPES: readonly { scope: SpaceKeyScope; label: string }[] = [
  { scope: "graph:read", label: "Read" },
  { scope: "graph:write", label: "Write" },
  { scope: "graph:export", label: "Export" },
];

const STATUS_BADGE: Record<OrgStatus, string> = {
  active: "bg-emerald-500/10 text-emerald-400",
  suspended: "bg-red-500/10 text-red-400",
};

const STATUS_DOT: Record<OrgStatus, string> = {
  active: "bg-emerald-500",
  suspended: "bg-red-500",
};

type UploadFeedback = {
  title: string;
  chars: number;
  units: number;
  detail: string | null;
};

type ConfirmTarget =
  | { kind: "delete-org"; orgSlug: string }
  | { kind: "wipe-graph"; orgSlug: string; graphSlug: string }
  | { kind: "delete-graph"; orgSlug: string; graphSlug: string }
  | { kind: "revoke-key"; orgSlug: string; graphSlug: string; keyId: string }
  | null;

function formatUploadFeedback(result: UploadSourceResult): UploadFeedback {
  const unitChars = result.textUnits.reduce((sum, u) => sum + u.text.length, 0);
  const chars = result.source.contentText?.length || unitChars;
  const parts: string[] = [];
  if (result.document?.format) parts.push(result.document.format.toUpperCase());
  if (typeof result.document?.pageCount === "number") {
    parts.push(`${result.document.pageCount} ${result.document.pageCount === 1 ? "page" : "pages"}`);
  }
  if (typeof result.document?.slideCount === "number") {
    parts.push(`${result.document.slideCount} ${result.document.slideCount === 1 ? "slide" : "slides"}`);
  }
  if (typeof result.document?.sheetCount === "number") {
    parts.push(`${result.document.sheetCount} ${result.document.sheetCount === 1 ? "sheet" : "sheets"}`);
  }
  return {
    title: result.source.title,
    chars,
    units: result.textUnits.length,
    detail: parts.length > 0 ? parts.join(" · ") : null,
  };
}

function GraphKeysDrawer({
  orgSlug,
  graphSlug,
  onKeysChanged,
}: {
  orgSlug: string;
  graphSlug: string;
  onKeysChanged: () => void;
}) {
  const [keys, setKeys] = useState<SpaceKeyRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<SpaceKeyScope[]>(["graph:read", "graph:write"]);
  const [minting, setMinting] = useState(false);
  const [mintedSecret, setMintedSecret] = useState<{ key: string; name: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  const loadKeys = useCallback(async () => {
    try {
      const res = await fetchAdminGraphKeys(orgSlug, graphSlug);
      setKeys(res.keys);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load pinned keys.");
    }
  }, [orgSlug, graphSlug]);

  useEffect(() => {
    let cancelled = false;
    void fetchAdminGraphKeys(orgSlug, graphSlug)
      .then((res) => {
        if (!cancelled) setKeys(res.keys);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Failed to load pinned keys.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [orgSlug, graphSlug]);

  const toggleScope = (scope: SpaceKeyScope) => {
    setScopes((current) => {
      if (current.includes(scope)) {
        if (current.length === 1) return current;
        return current.filter((item) => item !== scope);
      }
      return [...current, scope];
    });
  };

  const handleMint = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || minting) return;
    setMinting(true);
    setError(null);
    try {
      const res = await createAdminGraphKey(orgSlug, graphSlug, { name: trimmed, scopes });
      setMintedSecret({ key: res.key, name: res.record.name });
      setCopied(false);
      setName("");
      await loadKeys();
      onKeysChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to mint pinned key.");
    } finally {
      setMinting(false);
    }
  };

  const handleCopy = async () => {
    if (!mintedSecret) return;
    try {
      await navigator.clipboard.writeText(mintedSecret.key);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback: user can select text directly in the code block.
    }
  };

  const handleRevoke = async (keyId: string) => {
    setRevokingId(keyId);
    setError(null);
    try {
      await revokeAdminGraphKey(orgSlug, graphSlug, keyId);
      setConfirmRevokeId(null);
      await loadKeys();
      onKeysChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to revoke key.");
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="mt-3 rounded-lg border bg-background/80 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound className="size-3.5 text-[var(--cta-bg)]" aria-hidden />
          <span className="text-[12.5px] font-medium">
            Pinned API keys for{" "}
            <span className="font-mono text-[12px] text-muted-foreground">
              {orgSlug} / {graphSlug}
            </span>
          </span>
        </div>
        <span className="font-mono text-[10.5px] text-muted-foreground">
          Locked to this graph · no X-Trove-Space needed
        </span>
      </div>

      {error ? <p className="mt-2.5 text-[12px] text-destructive">{error}</p> : null}

      {mintedSecret ? (
        <div
          role="status"
          className="mt-3 rounded-md border border-[var(--cta-bg)]/40 bg-[var(--cta-bg)]/10 p-3"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[12px] font-medium text-foreground">
                Minted pinned key <span className="font-mono">{mintedSecret.name}</span>
              </p>
              <p className="mt-0.5 text-[11.5px] text-muted-foreground">
                Copy this key now — it is shown once and cannot be retrieved again.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setMintedSecret(null)}
              aria-label="Dismiss new key"
              className="rounded p-1 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <div className="mt-2.5 flex items-center gap-2">
            <code className="min-w-0 flex-1 overflow-x-auto rounded border bg-background px-2.5 py-1.5 font-mono text-[12px] text-foreground select-all">
              {mintedSecret.key}
            </code>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--cta-bg)] px-3 text-[12px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90"
            >
              {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      ) : null}

      <form onSubmit={(event) => void handleMint(event)} className="mt-3 flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Key name (e.g. analyst-cursor)"
          aria-label="Pinned key name"
          className="h-8 min-w-[180px] flex-1 rounded-md border bg-card px-2.5 text-[12.5px] outline-none placeholder:text-muted-foreground focus:border-ring"
        />
        <div className="flex items-center gap-1" role="group" aria-label="Key scopes">
          {SPACE_SCOPES.map((item) => {
            const checked = scopes.includes(item.scope);
            return (
              <button
                key={item.scope}
                type="button"
                aria-pressed={checked}
                onClick={() => toggleScope(item.scope)}
                className={`h-8 rounded-md border px-2 font-mono text-[11px] transition-colors ${
                  checked
                    ? "border-[var(--cta-bg)]/50 bg-[var(--cta-bg)]/10 text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
        <button
          type="submit"
          disabled={minting || !name.trim()}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--cta-bg)] px-3 text-[12px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <Plus className="size-3.5" aria-hidden />
          {minting ? "Minting…" : "Mint key"}
        </button>
      </form>

      <div className="mt-3">
        {keys === null ? (
          <p className="py-2 font-mono text-[11px] text-muted-foreground">Loading keys…</p>
        ) : keys.length === 0 ? (
          <p className="py-2 text-[12px] text-muted-foreground">
            No pinned keys yet. Mint one above to connect an agent strictly to this graph.
          </p>
        ) : (
          <div className="divide-y border-t">
            {keys.map((key) => {
              const revoked = Boolean(key.revokedAt);
              const confirming = confirmRevokeId === key.id;
              return (
                <div key={key.id} className="flex flex-wrap items-center justify-between gap-3 py-2 text-[12px]">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className={`font-medium ${revoked ? "line-through text-muted-foreground" : "text-foreground"}`}>
                      {key.name}
                    </span>
                    <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {key.keyPrefix}…
                    </code>
                    <span className="flex flex-wrap gap-1">
                      {key.scopes.map((scope) => (
                        <span
                          key={scope}
                          className="rounded border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                        >
                          {scope.replace("graph:", "")}
                        </span>
                      ))}
                    </span>
                    {revoked ? (
                      <span className="rounded-full bg-red-500/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.05em] text-red-400">
                        revoked
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      {key.lastUsedAt ? `used ${key.lastUsedAt.slice(0, 10)}` : `created ${key.createdAt.slice(0, 10)}`}
                    </span>
                    {!revoked ? (
                      confirming ? (
                        <span className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={revokingId === key.id}
                            onClick={() => void handleRevoke(key.id)}
                            className="h-6 rounded bg-destructive px-2 text-[11px] font-medium text-white disabled:opacity-50"
                          >
                            {revokingId === key.id ? "Revoking…" : "Revoke"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRevokeId(null)}
                            className="h-6 rounded border px-2 text-[11px] text-muted-foreground hover:text-foreground"
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(key.id)}
                          className="h-6 rounded border px-2 text-[11px] text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive"
                        >
                          Revoke
                        </button>
                      )
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function AdminOrgsPanel({
  activeSpace,
  onSelectSpace,
  onOpenGraphInSpace,
}: {
  activeSpace: string | null;
  onSelectSpace?: (space: string | null) => void;
  onOpenGraphInSpace?: (space: string) => void;
}) {
  const [orgs, setOrgs] = useState<OrgRecord[] | null>(null);
  const [graphsByOrg, setGraphsByOrg] = useState<Record<string, GraphSpaceRecord[]>>({});
  const [loadingOrgGraphs, setLoadingOrgGraphs] = useState<Record<string, boolean>>({});
  const [expandedOrgs, setExpandedOrgs] = useState<Record<string, boolean>>({});
  const [openKeysGraph, setOpenKeysGraph] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmTarget>(null);

  // Create org form
  const [orgName, setOrgName] = useState("");
  const [orgSlug, setOrgSlug] = useState("");
  const [orgSlugTouched, setOrgSlugTouched] = useState(false);
  const [creatingOrg, setCreatingOrg] = useState(false);

  // Per-org create graph drafts
  const [graphDrafts, setGraphDrafts] = useState<
    Record<string, { name: string; slug: string; slugTouched: boolean }>
  >({});

  // Per-graph upload state & feedback
  const [uploadingRef, setUploadingRef] = useState<string | null>(null);
  const [uploadFeedbackByRef, setUploadFeedbackByRef] = useState<Record<string, UploadFeedback>>({});
  const [uploadErrorByRef, setUploadErrorByRef] = useState<Record<string, string>>({});
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const loadOrgGraphs = useCallback(async (slug: string) => {
    setLoadingOrgGraphs((prev) => ({ ...prev, [slug]: true }));
    try {
      const res = await fetchAdminGraphs(slug);
      setGraphsByOrg((prev) => ({ ...prev, [slug]: res.graphs }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Failed to load graphs for ${slug}.`);
    } finally {
      setLoadingOrgGraphs((prev) => ({ ...prev, [slug]: false }));
    }
  }, []);

  const loadOrgs = useCallback(async () => {
    try {
      const res = await fetchAdminOrgs();
      setOrgs(res.orgs);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load organizations.");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchAdminOrgs()
      .then((res) => {
        if (!cancelled) setOrgs(res.orgs);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Failed to load organizations.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleExpandOrg = (slug: string) => {
    setExpandedOrgs((prev) => {
      const next = !prev[slug];
      if (next) void loadOrgGraphs(slug);
      return { ...prev, [slug]: next };
    });
  };

  const handleCreateOrg = async (event: React.FormEvent) => {
    event.preventDefault();
    const slug = orgSlug.trim().toLowerCase();
    const name = orgName.trim();
    if (!name || !isValidSlug(slug) || creatingOrg) return;
    setCreatingOrg(true);
    setError(null);
    setNotice(null);
    try {
      const res = await createAdminOrg({ slug, name });
      setOrgName("");
      setOrgSlug("");
      setOrgSlugTouched(false);
      await loadOrgs();
      setExpandedOrgs((prev) => ({ ...prev, [res.org.slug]: true }));
      await loadOrgGraphs(res.org.slug);
      notifyAdminOrgsUpdated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to create organization.");
    } finally {
      setCreatingOrg(false);
    }
  };

  const handleToggleOrgStatus = async (org: OrgRecord) => {
    const nextStatus: OrgStatus = org.status === "active" ? "suspended" : "active";
    const key = `org-status:${org.slug}`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await updateAdminOrg(org.slug, { status: nextStatus });
      if (nextStatus === "suspended" && activeSpace?.startsWith(`${org.slug}/`)) {
        onSelectSpace?.(null);
      }
      await loadOrgs();
      if (expandedOrgs[org.slug]) await loadOrgGraphs(org.slug);
      notifyAdminOrgsUpdated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to update organization status.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteOrg = async (orgSlugToDelete: string) => {
    const key = `org-delete:${orgSlugToDelete}`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await deleteAdminOrg(orgSlugToDelete);
      setConfirm(null);
      if (activeSpace?.startsWith(`${orgSlugToDelete}/`)) {
        onSelectSpace?.(null);
      }
      setExpandedOrgs((prev) => {
        const next = { ...prev };
        delete next[orgSlugToDelete];
        return next;
      });
      setGraphsByOrg((prev) => {
        const next = { ...prev };
        delete next[orgSlugToDelete];
        return next;
      });
      await loadOrgs();
      notifyAdminOrgsUpdated();
      setNotice(
        `Deleted organization ${orgSlugToDelete} (${res.purgedSpaces} ${res.purgedSpaces === 1 ? "graph" : "graphs"} purged).`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to delete organization.");
    } finally {
      setBusyKey(null);
    }
  };

  const updateGraphDraft = (
    slug: string,
    patch: Partial<{ name: string; slug: string; slugTouched: boolean }>,
  ) => {
    setGraphDrafts((prev) => {
      const current = prev[slug] ?? { name: "", slug: "", slugTouched: false };
      return { ...prev, [slug]: { ...current, ...patch } };
    });
  };

  const handleCreateGraph = async (event: React.FormEvent, targetOrgSlug: string) => {
    event.preventDefault();
    const draft = graphDrafts[targetOrgSlug] ?? { name: "", slug: "", slugTouched: false };
    const slug = draft.slug.trim().toLowerCase();
    const name = draft.name.trim();
    if (!isValidSlug(slug)) return;
    const key = `create-graph:${targetOrgSlug}`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await createAdminGraph(targetOrgSlug, {
        slug,
        ...(name ? { name } : {}),
      });
      updateGraphDraft(targetOrgSlug, { name: "", slug: "", slugTouched: false });
      await Promise.all([loadOrgGraphs(targetOrgSlug), loadOrgs()]);
      notifyAdminOrgsUpdated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to create graph.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleGraphStatus = async (graph: GraphSpaceRecord) => {
    const ref = formatSpaceRef(graph.orgSlug, graph.slug);
    const nextStatus: OrgStatus = graph.status === "active" ? "suspended" : "active";
    const key = `graph-status:${ref}`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await updateAdminGraph(graph.orgSlug, graph.slug, { status: nextStatus });
      if (nextStatus === "suspended" && activeSpace === ref) {
        onSelectSpace?.(null);
      }
      await loadOrgGraphs(graph.orgSlug);
      notifyAdminOrgsUpdated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to update graph status.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleWipeGraph = async (targetOrgSlug: string, targetGraphSlug: string) => {
    const ref = formatSpaceRef(targetOrgSlug, targetGraphSlug);
    const key = `graph-wipe:${ref}`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await wipeAdminGraph(targetOrgSlug, targetGraphSlug);
      setConfirm(null);
      await loadOrgGraphs(targetOrgSlug);
      notifyAdminOrgsUpdated();
      setNotice(
        `Wiped all memories & sources in ${ref}${res.deletedBlobs > 0 ? ` (${res.deletedBlobs} blobs removed)` : ""}. Pinned keys remain intact.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to wipe graph data.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteGraph = async (targetOrgSlug: string, targetGraphSlug: string) => {
    const ref = formatSpaceRef(targetOrgSlug, targetGraphSlug);
    const key = `graph-delete:${ref}`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await deleteAdminGraph(targetOrgSlug, targetGraphSlug);
      setConfirm(null);
      if (openKeysGraph === ref) setOpenKeysGraph(null);
      if (activeSpace === ref) {
        onSelectSpace?.(null);
      }
      await Promise.all([loadOrgGraphs(targetOrgSlug), loadOrgs()]);
      notifyAdminOrgsUpdated();
      setNotice(`Deleted graph ${ref}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to delete graph.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleUploadFile = async (graph: GraphSpaceRecord, file: File) => {
    const ref = formatSpaceRef(graph.orgSlug, graph.slug);
    setUploadingRef(ref);
    setUploadErrorByRef((prev) => {
      const next = { ...prev };
      delete next[ref];
      return next;
    });
    setUploadFeedbackByRef((prev) => {
      const next = { ...prev };
      delete next[ref];
      return next;
    });
    try {
      const result = await uploadSourceFile(file, {}, ref);
      setUploadFeedbackByRef((prev) => ({
        ...prev,
        [ref]: formatUploadFeedback(result),
      }));
      await loadOrgGraphs(graph.orgSlug);
      notifyAdminOrgsUpdated();
    } catch (cause) {
      setUploadErrorByRef((prev) => ({
        ...prev,
        [ref]: cause instanceof Error ? cause.message : "Upload failed.",
      }));
    } finally {
      setUploadingRef(null);
    }
  };

  const normalizedOrgSlug = orgSlug.trim().toLowerCase();
  const orgSlugInvalid = normalizedOrgSlug.length > 0 && !isValidSlug(normalizedOrgSlug);

  return (
    <section className="mt-6 border-t pt-6">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
        <div>
          <h3 className="text-sm font-medium">Organizations &amp; isolated graphs</h3>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">
            Create isolated customer graphs, upload documents directly, and mint space-pinned{" "}
            <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] text-foreground">trove_*</code> keys.
          </p>
        </div>
        {orgs !== null ? (
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {orgs.length} {orgs.length === 1 ? "organization" : "organizations"}
          </span>
        ) : null}
      </div>

      {error ? <p className="mt-3 text-[13px] text-destructive">{error}</p> : null}
      {notice ? (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-md border border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 px-3 py-2 text-[12.5px] text-foreground">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notice"
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* Create organization form */}
      <form
        onSubmit={(event) => void handleCreateOrg(event)}
        className="mt-4 flex flex-wrap items-end gap-2.5 rounded-lg border bg-card p-3.5"
      >
        <label className="flex min-w-[180px] flex-1 flex-col gap-1">
          <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
            Organization name
          </span>
          <input
            type="text"
            value={orgName}
            onChange={(event) => {
              const nextName = event.target.value;
              setOrgName(nextName);
              if (!orgSlugTouched) setOrgSlug(slugifyInput(nextName));
            }}
            placeholder="Acme Corp"
            required
            className="h-8 rounded-md border bg-background px-2.5 text-[13px] outline-none placeholder:text-muted-foreground focus:border-ring"
          />
        </label>
        <label className="flex min-w-[160px] flex-1 flex-col gap-1">
          <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
            Slug
          </span>
          <input
            type="text"
            value={orgSlug}
            onChange={(event) => {
              setOrgSlugTouched(true);
              setOrgSlug(event.target.value.toLowerCase());
            }}
            placeholder="acme"
            required
            className={`h-8 rounded-md border bg-background px-2.5 font-mono text-[12.5px] outline-none placeholder:text-muted-foreground focus:border-ring ${
              orgSlugInvalid ? "border-destructive" : ""
            }`}
          />
        </label>
        <button
          type="submit"
          disabled={creatingOrg || !orgName.trim() || !isValidSlug(normalizedOrgSlug)}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--cta-bg)] px-3.5 text-[12.5px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <Plus className="size-3.5" aria-hidden />
          {creatingOrg ? "Creating…" : "Create org"}
        </button>
        {orgSlugInvalid ? (
          <p className="w-full font-mono text-[11px] text-destructive">
            Slug must be lowercase alphanumeric (a-z, 0-9, ., _, -) and not a reserved keyword.
          </p>
        ) : null}
      </form>

      {/* Organization list */}
      <div className="mt-4">
        {orgs === null ? (
          <div className="flex flex-col gap-2.5">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : orgs.length === 0 ? (
          <div className="rounded-lg border border-dashed px-6 py-10 text-center">
            <p className="text-[13.5px] font-medium text-foreground">No organizations yet</p>
            <p className="mt-1 text-[12.5px] text-muted-foreground">
              Create your first organization above to provision isolated graph spaces and pinned API keys.
            </p>
          </div>
        ) : (
          <div className="divide-y rounded-lg border bg-card">
            {orgs.map((org) => {
              const expanded = Boolean(expandedOrgs[org.slug]);
              const graphs = graphsByOrg[org.slug];
              const loadingGraphs = Boolean(loadingOrgGraphs[org.slug]);
              const orgSuspended = org.status === "suspended";
              const confirmingOrgDelete =
                confirm?.kind === "delete-org" && confirm.orgSlug === org.slug;
              const draft = graphDrafts[org.slug] ?? { name: "", slug: "", slugTouched: false };
              const draftSlug = draft.slug.trim().toLowerCase();
              const draftSlugInvalid = draftSlug.length > 0 && !isValidSlug(draftSlug);
              const graphCount = graphs ? graphs.length : (org.graphCount ?? 0);

              return (
                <div key={org.id} className="p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => toggleExpandOrg(org.slug)}
                      aria-expanded={expanded}
                      className="flex min-w-0 items-center gap-2.5 text-left"
                    >
                      {expanded ? (
                        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      ) : (
                        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      )}
                      <span className="truncate text-[14px] font-medium text-foreground">
                        {org.name}
                      </span>
                      <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {org.slug}
                      </code>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.05em] ${STATUS_BADGE[org.status]}`}
                      >
                        <span className={`size-1.5 rounded-full ${STATUS_DOT[org.status]}`} />
                        {org.status}
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {graphCount} {graphCount === 1 ? "graph" : "graphs"}
                      </span>
                    </button>

                    <div className="flex flex-wrap items-center gap-2">
                      <span className="hidden font-mono text-[11px] tabular-nums text-muted-foreground sm:inline">
                        {org.createdAt.slice(0, 10)}
                      </span>
                      <button
                        type="button"
                        disabled={busyKey === `org-status:${org.slug}`}
                        onClick={() => void handleToggleOrgStatus(org)}
                        className="inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                      >
                        {orgSuspended ? (
                          <>
                            <Play className="size-3" aria-hidden />
                            Activate
                          </>
                        ) : (
                          <>
                            <Pause className="size-3" aria-hidden />
                            Suspend
                          </>
                        )}
                      </button>

                      {confirmingOrgDelete ? (
                        <span className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyKey === `org-delete:${org.slug}`}
                            onClick={() => void handleDeleteOrg(org.slug)}
                            className="h-7 rounded-md bg-destructive px-2.5 text-[12px] font-medium text-white disabled:opacity-50"
                          >
                            {busyKey === `org-delete:${org.slug}` ? "Deleting…" : "Confirm delete"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirm(null)}
                            className="h-7 rounded-md border px-2 text-[12px] text-muted-foreground hover:text-foreground"
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirm({ kind: "delete-org", orgSlug: org.slug })}
                          className="inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[12px] text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive"
                        >
                          <Trash2 className="size-3" aria-hidden />
                          Delete
                        </button>
                      )}
                    </div>
                  </div>

                  {confirmingOrgDelete ? (
                    <p className="mt-2 pl-6 text-[12px] text-destructive">
                      This permanently deletes <strong>{org.slug}</strong> and purges all of its graphs, memories, sources, and pinned keys.
                    </p>
                  ) : null}

                  {/* Expandable Graphs section */}
                  {expanded ? (
                    <div className="mt-4 border-t pt-4 pl-2 sm:pl-6">
                      <form
                        onSubmit={(event) => void handleCreateGraph(event, org.slug)}
                        className="flex flex-wrap items-end gap-2"
                      >
                        <label className="flex min-w-[150px] flex-1 flex-col gap-1">
                          <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
                            Graph name (optional)
                          </span>
                          <input
                            type="text"
                            value={draft.name}
                            onChange={(event) => {
                              const nextName = event.target.value;
                              updateGraphDraft(org.slug, {
                                name: nextName,
                                ...(!draft.slugTouched ? { slug: slugifyInput(nextName) } : {}),
                              });
                            }}
                            placeholder="Engineering"
                            className="h-8 rounded-md border bg-background px-2.5 text-[12.5px] outline-none placeholder:text-muted-foreground focus:border-ring"
                          />
                        </label>
                        <label className="flex min-w-[150px] flex-1 flex-col gap-1">
                          <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
                            Graph slug
                          </span>
                          <input
                            type="text"
                            value={draft.slug}
                            onChange={(event) =>
                              updateGraphDraft(org.slug, {
                                slug: event.target.value.toLowerCase(),
                                slugTouched: true,
                              })
                            }
                            placeholder="engineering"
                            required
                            className={`h-8 rounded-md border bg-background px-2.5 font-mono text-[12px] outline-none placeholder:text-muted-foreground focus:border-ring ${
                              draftSlugInvalid ? "border-destructive" : ""
                            }`}
                          />
                        </label>
                        <button
                          type="submit"
                          disabled={
                            busyKey === `create-graph:${org.slug}` || !isValidSlug(draftSlug)
                          }
                          className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-secondary px-3 text-[12px] font-medium text-foreground transition-colors hover:border-foreground/30 disabled:opacity-50"
                        >
                          <Plus className="size-3.5" aria-hidden />
                          {busyKey === `create-graph:${org.slug}` ? "Adding…" : "Create graph"}
                        </button>
                      </form>
                      {draftSlugInvalid ? (
                        <p className="mt-1.5 font-mono text-[11px] text-destructive">
                          Use lowercase alphanumeric characters (a-z, 0-9, ., _, -), excluding reserved words.
                        </p>
                      ) : null}

                      <div className="mt-3">
                        {loadingGraphs && !graphs ? (
                          <Skeleton className="h-12 w-full" />
                        ) : !graphs || graphs.length === 0 ? (
                          <p className="py-3 text-[12.5px] text-muted-foreground">
                            No graphs in <code className="font-mono">{org.slug}</code> yet.
                          </p>
                        ) : (
                          <div className="divide-y rounded-md border bg-background/40">
                            {graphs.map((graph) => {
                              const ref = formatSpaceRef(org.slug, graph.slug);
                              const isActiveSpace = activeSpace === ref;
                              const graphSuspended = graph.status === "suspended";
                              const effectiveSuspended = orgSuspended || graphSuspended;
                              const keysOpen = openKeysGraph === ref;
                              const isUploading = uploadingRef === ref;
                              const uploadFeedback = uploadFeedbackByRef[ref];
                              const uploadError = uploadErrorByRef[ref];
                              const confirmingWipe =
                                confirm?.kind === "wipe-graph" &&
                                confirm.orgSlug === org.slug &&
                                confirm.graphSlug === graph.slug;
                              const confirmingDelete =
                                confirm?.kind === "delete-graph" &&
                                confirm.orgSlug === org.slug &&
                                confirm.graphSlug === graph.slug;

                              return (
                                <div key={graph.id} className="p-3">
                                  <div className="flex flex-wrap items-center justify-between gap-3">
                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                      <span className="font-mono text-[12.5px] font-medium text-foreground">
                                        {org.slug} / {graph.slug}
                                      </span>
                                      {graph.name && graph.name !== graph.slug ? (
                                        <span className="text-[12px] text-muted-foreground">
                                          {graph.name}
                                        </span>
                                      ) : null}
                                      {isActiveSpace ? (
                                        <span className="rounded-full border border-[var(--cta-bg)]/40 bg-[var(--cta-bg)]/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.05em] text-[var(--cta-bg)]">
                                          active
                                        </span>
                                      ) : null}
                                      {graphSuspended ? (
                                        <span className="rounded-full bg-red-500/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.05em] text-red-400">
                                          suspended
                                        </span>
                                      ) : null}
                                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                                        {(graph.nodeCount ?? 0).toLocaleString()} nodes ·{" "}
                                        {(graph.sourceCount ?? 0).toLocaleString()} sources ·{" "}
                                        {(graph.keyCount ?? 0).toLocaleString()} keys
                                      </span>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <button
                                        type="button"
                                        disabled={effectiveSuspended}
                                        title={
                                          effectiveSuspended
                                            ? "Reactivate graph before opening"
                                            : `Open ${ref} in Graph Explorer`
                                        }
                                        onClick={() => onOpenGraphInSpace?.(ref)}
                                        className="inline-flex h-7 items-center gap-1 rounded-md border bg-card px-2.5 text-[11.5px] font-medium text-foreground transition-colors hover:border-foreground/30 disabled:cursor-not-allowed disabled:opacity-45"
                                      >
                                        <GitFork className="size-3 text-[var(--cta-bg)]" aria-hidden />
                                        Open in Graph
                                      </button>

                                      <input
                                        ref={(node) => {
                                          fileInputRefs.current[ref] = node;
                                        }}
                                        type="file"
                                        accept={UPLOAD_ACCEPT}
                                        className="hidden"
                                        onChange={(event) => {
                                          const file = event.target.files?.[0];
                                          event.currentTarget.value = "";
                                          if (file) void handleUploadFile(graph, file);
                                        }}
                                      />
                                      <button
                                        type="button"
                                        disabled={effectiveSuspended || isUploading}
                                        title="Upload PDF, DOCX, PPTX, PPT, XLSX, TXT, or MD directly into this graph"
                                        onClick={() => fileInputRefs.current[ref]?.click()}
                                        className="inline-flex h-7 items-center gap-1 rounded-md border bg-card px-2.5 text-[11.5px] text-foreground transition-colors hover:border-foreground/30 disabled:cursor-not-allowed disabled:opacity-45"
                                      >
                                        <Upload className="size-3 text-muted-foreground" aria-hidden />
                                        {isUploading ? "Uploading…" : "Upload File"}
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => setOpenKeysGraph(keysOpen ? null : ref)}
                                        className={`inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11.5px] transition-colors ${
                                          keysOpen
                                            ? "border-[var(--cta-bg)]/50 bg-[var(--cta-bg)]/10 text-foreground"
                                            : "bg-card text-muted-foreground hover:text-foreground"
                                        }`}
                                      >
                                        <KeyRound className="size-3" aria-hidden />
                                        Keys
                                      </button>

                                      <button
                                        type="button"
                                        disabled={busyKey === `graph-status:${ref}`}
                                        onClick={() => void handleToggleGraphStatus(graph)}
                                        className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11.5px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                                      >
                                        {graphSuspended ? "Activate" : "Suspend"}
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          setConfirm(
                                            confirmingWipe
                                              ? null
                                              : {
                                                  kind: "wipe-graph",
                                                  orgSlug: org.slug,
                                                  graphSlug: graph.slug,
                                                },
                                          )
                                        }
                                        className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11.5px] text-muted-foreground transition-colors hover:border-[var(--signal)]/60 hover:text-[var(--signal)]"
                                      >
                                        <Eraser className="size-3" aria-hidden />
                                        Wipe
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          setConfirm(
                                            confirmingDelete
                                              ? null
                                              : {
                                                  kind: "delete-graph",
                                                  orgSlug: org.slug,
                                                  graphSlug: graph.slug,
                                                },
                                          )
                                        }
                                        className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11.5px] text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive"
                                      >
                                        <Trash2 className="size-3" aria-hidden />
                                        Delete
                                      </button>
                                    </div>
                                  </div>

                                  {confirmingWipe ? (
                                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--signal)]/40 bg-[var(--signal)]/10 px-3 py-2 text-[12px]">
                                      <span>
                                        Wipe all nodes, edges, and sources in{" "}
                                        <code className="font-mono">{ref}</code>? Pinned keys stay intact.
                                      </span>
                                      <span className="flex items-center gap-1.5">
                                        <button
                                          type="button"
                                          disabled={busyKey === `graph-wipe:${ref}`}
                                          onClick={() => void handleWipeGraph(org.slug, graph.slug)}
                                          className="h-6 rounded bg-[var(--signal)] px-2.5 text-[11.5px] font-medium text-black disabled:opacity-50"
                                        >
                                          {busyKey === `graph-wipe:${ref}` ? "Wiping…" : "Confirm wipe"}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirm(null)}
                                          className="h-6 rounded border px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
                                        >
                                          Cancel
                                        </button>
                                      </span>
                                    </div>
                                  ) : null}

                                  {confirmingDelete ? (
                                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px]">
                                      <span>
                                        Permanently delete <code className="font-mono">{ref}</code>, all
                                        its memories, and its pinned keys?
                                      </span>
                                      <span className="flex items-center gap-1.5">
                                        <button
                                          type="button"
                                          disabled={busyKey === `graph-delete:${ref}`}
                                          onClick={() => void handleDeleteGraph(org.slug, graph.slug)}
                                          className="h-6 rounded bg-destructive px-2.5 text-[11.5px] font-medium text-white disabled:opacity-50"
                                        >
                                          {busyKey === `graph-delete:${ref}`
                                            ? "Deleting…"
                                            : "Confirm delete"}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirm(null)}
                                          className="h-6 rounded border px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
                                        >
                                          Cancel
                                        </button>
                                      </span>
                                    </div>
                                  ) : null}

                                  {uploadError ? (
                                    <div className="mt-2.5 flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
                                      <span>Upload failed: {uploadError}</span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setUploadErrorByRef((prev) => {
                                            const next = { ...prev };
                                            delete next[ref];
                                            return next;
                                          })
                                        }
                                        aria-label="Dismiss upload error"
                                      >
                                        <X className="size-3.5" />
                                      </button>
                                    </div>
                                  ) : null}

                                  {uploadFeedback ? (
                                    <div className="mt-2.5 flex items-center justify-between gap-2 rounded-md border border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 px-3 py-2 text-[12px] text-foreground">
                                      <span>
                                        Uploaded <strong>{uploadFeedback.title}</strong> — extracted{" "}
                                        <span className="font-mono tabular-nums">
                                          {uploadFeedback.chars.toLocaleString()}
                                        </span>{" "}
                                        chars into{" "}
                                        <span className="font-mono tabular-nums">
                                          {uploadFeedback.units}
                                        </span>{" "}
                                        text {uploadFeedback.units === 1 ? "unit" : "units"}
                                        {uploadFeedback.detail ? (
                                          <span className="text-muted-foreground">
                                            {" "}
                                            ({uploadFeedback.detail})
                                          </span>
                                        ) : null}
                                        .
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setUploadFeedbackByRef((prev) => {
                                            const next = { ...prev };
                                            delete next[ref];
                                            return next;
                                          })
                                        }
                                        aria-label="Dismiss upload summary"
                                        className="text-muted-foreground hover:text-foreground"
                                      >
                                        <X className="size-3.5" />
                                      </button>
                                    </div>
                                  ) : null}

                                  {keysOpen ? (
                                    <GraphKeysDrawer
                                      orgSlug={org.slug}
                                      graphSlug={graph.slug}
                                      onKeysChanged={() => {
                                        void loadOrgGraphs(org.slug);
                                        notifyAdminOrgsUpdated();
                                      }}
                                    />
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
