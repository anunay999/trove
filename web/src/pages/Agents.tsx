import { useState } from "react";
import { Lock } from "lucide-react";
import { CodeBlock, CopyButton } from "@/components/CodeBlock";
import { fetchKeys, type ApiKeySummary } from "@/lib/api";
import { formatSpaceDisplay } from "@/lib/spaceState";

const MCP_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/mcp`;
const SKILLS_URL = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}/skills.md`;
const SKILLS_INSTALL = "npx skills add anunay999/trove -g";

const CLIENTS = ["Claude Code", "Codex", "Cursor", "Any MCP client"] as const;
type Client = (typeof CLIENTS)[number];

function clientSnippet(
  client: Client,
  key: string,
  mcpUrl: string,
  headerSpace: string | null,
): { label: string; code: string; hint: string } {
  const urlArg = mcpUrl.includes("?") ? `"${mcpUrl}"` : mcpUrl;
  const jsonHeaders = headerSpace
    ? `{\n        "Authorization": "Bearer ${key}",\n        "X-Trove-Space": "${headerSpace}"\n      }`
    : `{ "Authorization": "Bearer ${key}" }`;

  if (client === "Claude Code") {
    return {
      label: "terminal",
      code: `claude mcp add --transport http trove ${urlArg} --header "Authorization: Bearer ${key}"`,
      hint: "Run in any terminal. Tools like remember, recall, and grep appear in every Claude Code session.",
    };
  }
  if (client === "Codex") {
    return {
      label: "~/.codex/config.toml",
      code: `[mcp_servers.trove]\ncommand = "npx"\nargs = ["-y", "mcp-remote", "${mcpUrl}", "--header", "Authorization: Bearer ${key}"]`,
      hint: "Add to ~/.codex/config.toml. mcp-remote bridges Codex's stdio MCP to the hosted endpoint.",
    };
  }
  if (client === "Cursor") {
    return {
      label: "~/.cursor/mcp.json",
      code: `{\n  "mcpServers": {\n    "trove": {\n      "url": "${mcpUrl}",\n      "headers": ${jsonHeaders}\n    }\n  }\n}`,
      hint: "Add to ~/.cursor/mcp.json (or via Cursor Settings → MCP → Add server).",
    };
  }
  return {
    label: "mcp.json",
    code: `{\n  "mcpServers": {\n    "trove": {\n      "url": "${mcpUrl}",\n      "headers": ${jsonHeaders}\n    }\n  }\n}`,
    hint: "Works with any Streamable HTTP MCP client.",
  };
}

function Section({ title, lede, meta, children }: {
  title: string;
  lede: string;
  meta?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col border-t py-8 first:border-t-0 first:pt-2">
      <div className="flex items-baseline justify-between gap-4">
        <div className="flex min-w-0 items-baseline gap-3">
          <h3 className="text-sm font-medium">{title}</h3>
          <span className="hidden text-[13px] text-muted-foreground sm:inline">{lede}</span>
        </div>
        {meta ? <span className="hidden min-w-0 truncate font-mono text-[11px] text-muted-foreground sm:inline">{meta}</span> : null}
      </div>
      <p className="mt-1 text-[13px] text-muted-foreground sm:hidden">{lede}</p>
      <div className="mt-5 min-w-0">{children}</div>
    </section>
  );
}

function Snippet({ code }: { code: string }) {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-md border bg-card py-2 pl-4 pr-2">
      <pre className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere font-mono text-[12px] leading-relaxed">{code}</pre>
      <CopyButton text={code} />
    </div>
  );
}

function Segmented<T extends string>({ options, value, onChange, label }: {
  options: readonly T[];
  value: T;
  onChange: (next: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === value}
          onClick={() => onChange(option)}
          className={`rounded-md border px-3 py-1.5 text-[13px] transition-colors focus-visible:border-ring focus-visible:outline-none ${
            option === value ? "border-foreground/40 bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {option}
        </button>
      ))}
    </div>
  );
}

export function Agents({
  activeSpace = null,
  pinnedSpaceSlug = null,
  onOpenKeys,
  onOpenAdmin,
}: {
  activeSpace?: string | null;
  pinnedSpaceSlug?: string | null;
  onOpenKeys?: () => void;
  onOpenAdmin?: () => void;
}) {
  const [client, setClient] = useState<Client>("Claude Code");
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null);
  const [keyId, setKeyId] = useState("");
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  // /v1/keys includes secrets. Only ask for them when the user opts in.
  async function chooseKey() {
    setLoading(true);
    setFailed(false);
    try {
      const result = await fetchKeys();
      setKeys(result.keys.filter((key) => !key.revokedAt && key.secret));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  // Pinned trove_* keys are locked server-side to one graph, so they use clean /mcp.
  // Admin-selected spaces pass ?space=<org>/<graph> (and X-Trove-Space in JSON configs).
  const targetedSpace = pinnedSpaceSlug ? null : activeSpace;
  const effectiveMcpUrl = targetedSpace ? `${MCP_URL}?space=${targetedSpace}` : MCP_URL;
  const displaySpace = pinnedSpaceSlug ?? activeSpace;

  const selected = onOpenKeys ? keys?.find((key) => key.id === keyId) : undefined;
  const snippet = clientSnippet(client, selected?.secret ?? "YOUR_TROVE_API_KEY", effectiveMcpUrl, targetedSpace);
  const maskedCode = selected?.secret
    ? clientSnippet(client, "\u2022".repeat(12), effectiveMcpUrl, targetedSpace).code
    : undefined;

  return (
    <div className="flex flex-col">
      <div className="pb-6">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-display text-xl font-medium tracking-[-0.025em]">Connect an agent</h1>
          {displaySpace ? (
            <span className="inline-flex max-w-full items-center gap-1.5 wrap-anywhere rounded-md border border-[var(--cta-bg)]/30 bg-[var(--cta-bg)]/10 px-2 py-0.5 font-mono text-[11px] text-foreground">
              {pinnedSpaceSlug ? <Lock className="size-3 text-[var(--cta-bg)]" aria-hidden /> : null}
              {formatSpaceDisplay(displaySpace)}
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">
          Give each agent its own API key so you can tell which client saved or changed a memory.
        </p>
      </div>

      <Section title="Choose a client" lede="Copy its setup command or configuration." meta={effectiveMcpUrl}>
        {pinnedSpaceSlug ? (
          <div
            role="status"
            className="mb-4 flex items-start gap-2.5 rounded-lg border border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 px-3.5 py-2.5 text-[12.5px]"
          >
            <Lock className="mt-0.5 size-3.5 shrink-0 text-[var(--cta-bg)]" aria-hidden />
            <div className="min-w-0 leading-relaxed text-foreground">
              Connected with a space-pinned key locked to{" "}
              <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11.5px]">
                {formatSpaceDisplay(pinnedSpaceSlug)}
              </code>
              . Point agents at clean{" "}
              <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11.5px]">/mcp</code> — no{" "}
              <code className="font-mono text-[11.5px]">?space=</code> parameter or{" "}
              <code className="font-mono text-[11.5px]">X-Trove-Space</code> header is needed.
            </div>
          </div>
        ) : null}

        <div className="flex flex-col gap-3">
          <Segmented
            options={CLIENTS}
            value={client}
            onChange={(next) => {
              if (next !== client) {
                setClient(next);
                setKeyId("");
              }
            }}
            label="Client"
          />
          {onOpenKeys && (
            <section aria-label="Agent API key" className="flex flex-wrap items-center gap-3 text-sm">
              {keys === null ? (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void chooseKey()}
                  className="min-h-9 rounded-md border bg-card px-3 hover:bg-secondary disabled:opacity-60"
                >
                  {loading ? "Loading keys..." : failed ? "Retry loading keys" : "Choose an API key"}
                </button>
              ) : keys.length > 0 ? (
                <label className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                  API key for {client}
                  <select
                    value={keyId}
                    onChange={(event) => setKeyId(event.target.value)}
                    className="h-9 max-w-full min-w-0 rounded-md border bg-card px-2 text-sm"
                  >
                    <option value="">Use a placeholder</option>
                    {keys.map((key) => (
                      <option key={key.id} value={key.id}>{key.name} &middot; {key.createdAt.slice(0, 10)}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <p role="status">No usable keys are available. You can still copy the template.</p>
              )}
              <button type="button" onClick={onOpenKeys} className="min-h-9 text-primary underline-offset-4 hover:underline">
                Manage API keys
              </button>
              {failed && <p role="alert">Could not load keys. The template is still available.</p>}
            </section>
          )}
          <CodeBlock
            key={client + keyId}
            label={snippet.label}
            code={snippet.code}
            maskedCode={maskedCode}
            copyLabel={selected ? "Copy with key" : "Copy template"}
          />
          <p role="status" className="text-sm text-muted-foreground">
            {selected
              ? "Copy with key puts the full command or configuration on your clipboard. Revealed keys hide after 30 seconds."
              : <>Replace <code className="text-foreground">YOUR_TROVE_API_KEY</code> with a dedicated key for {client} before using the template.</>}
          </p>
        </div>
        <p className="mt-3 wrap-anywhere text-[13px] leading-relaxed text-muted-foreground">
          {snippet.hint}{" "}
          {targetedSpace ? (
            <>
              Snippets target{" "}
              <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11.5px] text-foreground">
                {targetedSpace}
              </code>{" "}
              via <code className="font-mono text-[11.5px] text-foreground">?space=</code> (or the{" "}
              <code className="font-mono text-[11.5px] text-foreground">X-Trove-Space</code> header). For least-privilege agents, mint a pinned{" "}
              <code className="font-mono text-[11.5px] text-foreground">trove_*</code> key in{" "}
              {onOpenAdmin ? (
                <button type="button" onClick={onOpenAdmin} className="text-foreground underline-offset-4 hover:underline">
                  Admin → Orgs &amp; graphs
                </button>
              ) : (
                <span className="text-foreground">Admin</span>
              )}{" "}
              — pinned keys need no <code className="font-mono text-[11.5px] text-foreground">?space=</code> param.{" "}
            </>
          ) : null}
        </p>
      </Section>

      <Section title="Optional skills" lede="Teach the agent how to use Trove.">
        <p className="max-w-[65ch] text-[13px] leading-relaxed text-muted-foreground">
          The tools work on their own. Companion skills teach an agent to recall before re-deriving, cite evidence,
          supersede instead of delete, and curate cleanly.
        </p>
        <div className="mt-3 max-w-2xl">
          <Snippet code={SKILLS_INSTALL} />
        </div>
        <p className="mt-3 wrap-anywhere text-[13px] leading-relaxed text-muted-foreground">
          Every skill is also readable at{" "}
          <a
            href={SKILLS_URL}
            target="_blank"
            rel="noreferrer noopener"
            className="font-mono text-[12px] text-foreground underline-offset-4 hover:underline"
          >
            {SKILLS_URL.replace(/^https?:\/\//, "")}
          </a>
          , so any agent can be told to read one and follow it.
        </p>
      </Section>
    </div>
  );
}
