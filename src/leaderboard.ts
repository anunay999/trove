export type LeaderboardEntry = {
  id: string;
  name: string;
  kind: "member" | "agent";
  memoriesSaved: number;
  recalls: number;
  sourcesAdded: number;
  activeDays: number;
  lastActiveAt: string | null;
};

export type LeaderboardOptions = {
  mode?: "team" | "agents";
  days?: number;
  limit?: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLERK_USER_RE = /^user_[a-zA-Z0-9]+$/;

export const LEADERBOARD_SYSTEM_ACTORS = new Set(["job-worker", "trove-dream", "system"]);
export const LEADERBOARD_JOB_ACTIONS = new Set(["enqueue_job", "run_job", "fail_job"]);
export const LEADERBOARD_MEMORY_ACTIONS = new Set(["capture", "update", "share"]);

export function isOpaqueActorId(value: string | null | undefined): boolean {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return true;
  return UUID_RE.test(trimmed) || CLERK_USER_RE.test(trimmed);
}

function titleCaseWords(raw: string): string {
  return raw
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Turn an interface or agent handle into a short, human-readable label.
 * Never returns raw UUIDs or Clerk user IDs.
 */
export function formatAgentName(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || isOpaqueActorId(trimmed)) return "MCP Agent";

  const key = trimmed.toLowerCase();
  if (key === "claude-code" || key === "mcp-claude-code" || key === "claude_code") return "Claude Code";
  if (key === "claude-desktop" || key === "mcp-claude-desktop") return "Claude Desktop";
  if (key === "claude" || key === "mcp-claude") return "Claude";
  if (key === "cursor" || key === "mcp-cursor") return "Cursor";
  if (key === "codex" || key === "mcp-codex") return "Codex";
  if (key === "windsurf" || key === "mcp-windsurf") return "Windsurf";
  if (key === "mcp-http" || key === "mcp-stdio" || key === "mcp" || key === "local-stdio-agent") return "MCP Agent";
  if (key === "http" || key === "web" || key === "dashboard") return "Dashboard";
  if (key === "local-dev" || key === "memory-seed") return "Local agent";
  if (key === "cli" || key === "trove-cli") return "CLI";

  const stripped = trimmed.replace(/^mcp[-_]/i, "").replace(/[-_]+/g, " ").trim();
  return stripped ? titleCaseWords(stripped) : "MCP Agent";
}

/**
 * Turn a team member's user/actor metadata into a clean display name.
 * Never leaks raw UUIDs or Clerk user IDs.
 */
export function formatMemberName(input: {
  displayName?: string | null;
  email?: string | null;
  handle?: string | null;
}): string {
  const display = input.displayName?.trim();
  if (display && !isOpaqueActorId(display)) return display;

  const email = input.email?.trim();
  if (email) {
    const local = email.split("@")[0]?.replace(/[._-]+/g, " ").trim();
    if (local) return titleCaseWords(local);
  }

  const handle = input.handle?.trim();
  if (handle && !isOpaqueActorId(handle)) {
    return formatAgentName(handle);
  }

  return "Team member";
}

/**
 * Resolve the agent grouping key for personal-scope leaderboards.
 * Named agent handles win; opaque Clerk/UUID handles fall back to interfaceId.
 */
export function resolveAgentKey(actorHandle: string | null | undefined, interfaceId: string | null | undefined): string {
  const handle = actorHandle?.trim() ?? "";
  const iface = interfaceId?.trim() ?? "";
  if (handle && !isOpaqueActorId(handle) && handle !== "local-dev") {
    return handle;
  }
  if (iface) return iface;
  if (handle && !isOpaqueActorId(handle)) return handle;
  return "mcp";
}

export function leaderboardScore(entry: Pick<LeaderboardEntry, "memoriesSaved" | "recalls" | "sourcesAdded">): number {
  return entry.memoriesSaved * 3 + entry.recalls + entry.sourcesAdded * 2;
}

export function sortLeaderboard(entries: LeaderboardEntry[], limit = 8): LeaderboardEntry[] {
  return [...entries]
    .sort((left, right) => {
      const scoreDiff = leaderboardScore(right) - leaderboardScore(left);
      if (scoreDiff !== 0) return scoreDiff;
      const rightTime = right.lastActiveAt ?? "";
      const leftTime = left.lastActiveAt ?? "";
      if (rightTime !== leftTime) return rightTime.localeCompare(leftTime);
      return left.name.localeCompare(right.name);
    })
    .slice(0, Math.max(1, limit));
}
