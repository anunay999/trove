import { ArrowRight } from "lucide-react";
import type { LeaderboardEntry } from "@/lib/api";
import { formatWhen } from "@/lib/viz";
import "./charts.css";

export function ConnectAgentsGrid({ entries, scope, onOpenAgents }: {
  entries: LeaderboardEntry[];
  scope: "mine" | "team";
  onOpenAgents?: () => void;
}) {
  const team = scope === "team";
  const title = team ? "Team contributors" : "Agent activity";
  // This is a capped leaderboard with an all-time fallback, not a live session list.
  const latest = [...entries].sort((a, b) => (b.lastActiveAt ?? "").localeCompare(a.lastActiveAt ?? ""));

  return (
    <section className="cns" aria-label={title}>
      <header className="cns-head">
        <h2 className="cns-title">{title}</h2>
        {onOpenAgents && (
          <button
            type="button"
            onClick={onOpenAgents}
            className="inline-flex min-h-8 items-center gap-1 rounded-sm text-xs font-medium text-primary hover:underline"
          >
            Connect an agent <ArrowRight className="size-3" aria-hidden />
          </button>
        )}
      </header>
      {latest.length > 0 ? (
        <>
          <p className="cns-sub">
            Last activity recorded for top {team ? "contributors" : "clients"}.
          </p>
          <ul className="divide-y">
            {latest.map((entry) => (
              <li key={entry.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3 first:pt-0 last:pb-0">
                <strong className="min-w-0 truncate text-sm font-medium" title={entry.name}>{entry.name}</strong>
                <small className="font-mono text-xs text-muted-foreground">
                  {entry.lastActiveAt
                    ? <time dateTime={entry.lastActiveAt} title={new Date(entry.lastActiveAt).toLocaleString()}>{formatWhen(entry.lastActiveAt)}</time>
                    : "Time unavailable"}
                </small>
                <p className="w-full font-mono text-xs text-muted-foreground">
                  {entry.memoriesSaved.toLocaleString()} saved &middot; {entry.recalls.toLocaleString()} recalls
                  {entry.sourcesAdded > 0 && <> &middot; {entry.sourcesAdded.toLocaleString()} {entry.sourcesAdded === 1 ? "source" : "sources"}</>}
                </p>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          {team
            ? "No contributor activity recorded. Save a shared memory to get started."
            : "No client activity recorded. Connect an agent and ask it to save a memory."}
        </p>
      )}
    </section>
  );
}
