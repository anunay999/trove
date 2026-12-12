import { useCallback, useEffect, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { posthog } from "@/lib/posthog";
import { appLog } from "@/lib/logs";
import { createKey, fetchKeys, revokeKey, type ApiKeySummary, type ServiceTokenSummary } from "@/lib/api";

const SCOPE_OPTIONS = [
  { scope: "graph:read", label: "Read", hint: "search, recall, dashboard" },
  { scope: "graph:write", label: "Write", hint: "capture, ingest, link, update" },
  { scope: "graph:export", label: "Export", hint: "Obsidian / markdown projections" },
];

export function ApiKeys({ onOpenAgents }: { onOpenAgents?: () => void }) {
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null);
  const [serviceTokens, setServiceTokens] = useState<ServiceTokenSummary[]>([]);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["graph:read", "graph:write"]);
  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await fetchKeys();
      setKeys(result.keys);
      setServiceTokens(result.serviceTokens ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load keys.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleScope = (scope: string) => {
    setScopes((current) => current.includes(scope)
      ? current.filter((candidate) => candidate !== scope)
      : [...current, scope]);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || scopes.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await createKey(name.trim(), scopes);
      posthog.capture("api_key_created", { scopes, scope_count: scopes.length });
      appLog.info("api key created", { scope_count: scopes.length });
      setFreshSecret(result.secret);
      setName("");
      setCopied(false);
      await load();
    } catch (cause) {
      appLog.error("api key creation failed", { scope_count: scopes.length });
      setError(cause instanceof Error ? cause.message : "Failed to create key.");
    } finally {
      setBusy(false);
    }
  };

  const active = (keys ?? []).filter((key) => !key.revokedAt);
  const revoked = (keys ?? []).filter((key) => key.revokedAt);

  return (
    <div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-baseline sm:justify-between">
        <div>
          <h2 className="font-display text-xl font-medium tracking-[-0.025em]">API keys</h2>
          <p className="mt-1.5 max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">
            Keys authenticate agents and scripts against your Trove. Mint one per agent so the audit log stays clear.
          </p>
        </div>
        {onOpenAgents ? (
          <button
            type="button"
            onClick={onOpenAgents}
            className="shrink-0 text-[13px] text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
          >
            Connect an agent →
          </button>
        ) : null}
      </div>

      <form onSubmit={submit} className="mt-6 border-t pt-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex-1">
            <span className="text-[12px] font-medium text-muted-foreground">Key name</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. claude-code-laptop"
              className="mt-1.5 h-9 w-full rounded-md border bg-background px-3 text-sm outline-none placeholder:text-muted-foreground focus:border-ring"
            />
          </label>
          <button
            type="submit"
            disabled={busy || !name.trim() || scopes.length === 0}
            className="h-9 shrink-0 rounded-md bg-[var(--cta-bg)] px-4 text-sm font-medium text-[var(--cta-fg)] transition-opacity hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
          >
            {busy ? "Creating…" : "Create key"}
          </button>
        </div>
        <fieldset className="mt-4 flex flex-wrap gap-2">
          <legend className="mb-1.5 w-full text-[12px] font-medium text-muted-foreground">Permissions</legend>
          {SCOPE_OPTIONS.map((option) => {
            const checked = scopes.includes(option.scope);
            return (
              <button
                key={option.scope}
                type="button"
                onClick={() => toggleScope(option.scope)}
                aria-pressed={checked}
                className={`rounded-md border px-3 py-1.5 text-left text-[13px] transition-colors ${
                  checked ? "border-foreground/40 bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span className="font-medium">{option.label}</span>
                <span className="ml-1.5 text-[11px] text-muted-foreground">{option.hint}</span>
              </button>
            );
          })}
        </fieldset>
      </form>

      {freshSecret && (
        <div className="mt-6 rounded-lg border border-[var(--signal)]/40 bg-[var(--signal)]/5 p-4">
          <p className="text-[13px] font-medium">Copy this key now — you can also find snippets prefilled on the Agents tab.</p>
          <div className="mt-2.5 flex items-center gap-2">
            <code className="flex-1 overflow-x-auto rounded-md border bg-background px-3 py-2 font-mono text-[12px]">{freshSecret}</code>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(freshSecret).then(() => setCopied(true));
              }}
              className="h-8 shrink-0 rounded-md border px-3 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
            >
              {copied ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              onClick={() => setFreshSecret(null)}
              className="h-8 shrink-0 rounded-md border px-3 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {error && <p className="mt-4 text-[13px] text-destructive">{error}</p>}

      <section className="mt-8 border-t pt-6">
        <div className="flex items-baseline justify-between gap-4">
          <h3 className="text-sm font-medium">Active keys</h3>
          {keys !== null ? (
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {active.length} active{revoked.length > 0 ? ` · ${revoked.length} revoked` : ""}
            </span>
          ) : null}
        </div>
        <div className="mt-4">
          {keys === null ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : active.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No active keys yet. Create one above to connect an agent.</p>
          ) : (
            <ul className="divide-y border-y">
              {active.map((key) => (
                <li key={key.id} className="flex items-center gap-4 py-3.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{key.name}</p>
                    <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {key.keyPrefix}…  ·  {key.scopes.join(", ")}  ·  created {key.createdAt.slice(0, 10)}
                      {key.lastUsedAt ? `  ·  last used ${key.lastUsedAt.slice(0, 10)}` : "  ·  never used"}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={!key.secret}
                    title={key.secret ? "Copy key" : "Created before keys were retrievable; recreate to copy"}
                    onClick={() => {
                      if (!key.secret) return;
                      void navigator.clipboard.writeText(key.secret).then(() => {
                        setCopiedKeyId(key.id);
                        window.setTimeout(() => setCopiedKeyId((current) => (current === key.id ? null : current)), 1600);
                      });
                    }}
                    aria-label={`Copy ${key.name} key`}
                    className="flex size-8 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {copiedKeyId === key.id ? (
                      <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden>
                        <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    ) : (
                      <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden>
                        <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                        <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                      </svg>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm(`Revoke "${key.name}"? Agents using it will lose access immediately.`)) {
                        void revokeKey(key.id).then(() => {
                          posthog.capture("api_key_revoked", { scopes: key.scopes, was_used: Boolean(key.lastUsedAt) });
                          return load();
                        });
                      }
                    }}
                    className="h-8 shrink-0 rounded-md border px-3 text-[12px] text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive"
                  >
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {serviceTokens.length > 0 && (
        <section className="mt-8 border-t pt-6">
          <h3 className="text-sm font-medium">Service tokens</h3>
          <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
            Environment-configured credentials managed via{" "}
            <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">TROVE_SERVICE_TOKENS</code>.
          </p>
          <ul className="mt-4 divide-y border-y">
            {serviceTokens.map((token) => (
              <li key={token.actorId} className="flex items-center gap-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{token.actorId}</p>
                  <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                    {token.tokenPreview}  ·  {token.scopes.join(", ")}
                  </p>
                </div>
                <button
                  type="button"
                  title="Copy token"
                  aria-label={`Copy ${token.actorId} token`}
                  onClick={() => {
                    void navigator.clipboard.writeText(token.token).then(() => {
                      setCopiedKeyId(`svc-${token.actorId}`);
                      window.setTimeout(() => setCopiedKeyId((current) => (current === `svc-${token.actorId}` ? null : current)), 1600);
                    });
                  }}
                  className="flex size-8 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:text-foreground"
                >
                  {copiedKeyId === `svc-${token.actorId}` ? (
                    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden>
                      <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden>
                      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                    </svg>
                  )}
                </button>
                <span className="shrink-0 rounded-full bg-secondary px-2.5 py-1 font-mono text-[11px] uppercase tracking-[0.05em] text-muted-foreground">
                  env
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
