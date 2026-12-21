import { useState } from "react";
import { CodeBlock } from "@/components/CodeBlock";
import { fetchSkillBody, type Stats } from "@/lib/api";

const SITE = `${window.location.protocol}//${window.location.host.replace(/^app\./, "")}`;
const FINDINGS: Record<string, string> = {
  duplicate_title: "Duplicate titles",
  orphan_node: "Unlinked notes",
  missing_evidence: "Missing sources",
  weak_evidence: "Weak sources",
  dangling_edge: "Broken links",
  reconcile_duplicate: "Possible duplicates",
  reconcile_contradiction: "Possible conflicts",
  revised_after_superseded: "Revised after replacement",
  judge_unavailable: "Review service unavailable",
};

export function GraphMaintenance({ lint, scope, activeSpace, pinnedSpaceSlug }: {
  lint: Stats["lint"];
  scope: "mine" | "team";
  activeSpace: string | null;
  pinnedSpaceSlug: string | null;
}) {
  const [procedure, setProcedure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function loadProcedure() {
    if (procedure || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      setProcedure(await fetchSkillBody("trove-curate"));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  const { findings, nodes } = lint.summary;
  const space = pinnedSpaceSlug ?? activeSpace;
  const target = space ? `the "${space}" graph` : scope === "team" ? "our shared team graph" : "my personal graph";
  const url = activeSpace && !pinnedSpaceSlug ? `${SITE}/mcp?space=${activeSpace}` : `${SITE}/mcp`;
  const counts = (lint.byCode ?? []).map(({ key, count }) => `${FINDINGS[key] ?? key.replaceAll("_", " ")} (${count})`);
  const report = `${findings.toLocaleString()} ${findings === 1 ? "finding" : "findings"} across ${nodes.toLocaleString()} ${nodes === 1 ? "note" : "notes"}`;
  const situation = `Review ${target} in Trove (${url}). The graph check reported ${report}. ${counts.join(", ")}`.trim();
  const prompt = `${situation}\n\nFollow the trove-curate skill. If it is not installed, read ${SITE}/skills/trove-curate.md and follow it.`;

  return (
    <section aria-labelledby="maintenance-heading" className="space-y-3 rounded-lg border bg-card p-5">
      <h2 id="maintenance-heading" className="text-sm font-medium">Graph maintenance</h2>
      <p className="text-sm font-medium tabular-nums">{report}</p>
      <p className="text-sm leading-relaxed text-muted-foreground">
        Each finding is one issue reported by a graph check. A note can have several findings, and checks can cap their results.
        Overview shows up to six priority fixes, which can also include well-connected notes that have gone stale.
      </p>
      {counts.length > 0 && (
        <ul className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          {counts.map((label) => <li key={label} className="rounded-md border px-2 py-1">{label}</li>)}
        </ul>
      )}
      <details>
        <summary className="cursor-pointer py-1 text-sm font-medium text-primary">Review with an agent</summary>
        <p className="my-3 text-sm text-muted-foreground">Copy the prompt into an agent connected to this graph.</p>
        <CodeBlock label="Maintenance prompt" code={prompt} copyLabel="Copy prompt" />
        <details className="mt-3" onToggle={(event) => { if (event.currentTarget.open) void loadProcedure(); }}>
          <summary className="cursor-pointer py-1 text-sm">Include the full procedure</summary>
          {failed ? (
            <p role="alert" className="mt-2 text-sm">
              Could not load the procedure.{" "}
              <button type="button" className="underline" onClick={() => void loadProcedure()}>Retry</button>
            </p>
          ) : procedure ? (
            <CodeBlock label="Prompt with procedure" code={`${situation}\n\n${procedure}`} copyLabel="Copy full prompt" />
          ) : <p role="status" className="text-sm text-muted-foreground">Loading procedure...</p>}
        </details>
      </details>
    </section>
  );
}
