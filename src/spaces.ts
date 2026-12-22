import { SPACE_RULES } from "./contracts.js";
import type { GraphOperationContext } from "./graphCore.js";

export class TeamSpaceError extends Error {
  constructor(
    public readonly code: "no_team" | "credential_in_team_write" | "secret_in_write" | "secret_in_media" | "space_required",
    message: string,
  ) {
    super(message);
  }
}

// ponytail: pattern list, not a scanner; catches the token shapes and password-bearing URLs seen in real notes.
// Deterministic by design: no model on the write path.
const TOKEN_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g },
  { label: "Anthropic or OpenAI API key", pattern: /\b(?:sk|rk)-[A-Za-z0-9_-]{20,}/g },
  { label: "Stripe secret key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { label: "GitHub token", pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}/g },
  { label: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { label: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { label: "Databricks token", pattern: /\bdapi[a-f0-9]{30,}/g },
  { label: "Trove API key", pattern: /\btrove_[a-f0-9]{40}\b/g },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: "JSON web token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { label: "bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/g },
];
const URL_WITH_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]+)@([^\s/:?]+)/gi;
const SECRET_ASSIGNMENT = /\b[A-Za-z0-9_]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|token|private[_-]?key|key)[A-Za-z0-9_]*["'`]?\s*(?:[:=]|\|)\s*["'`]?([A-Za-z0-9+/_=.-]{16,})/gi;
const LOCAL_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|host\.docker\.internal)$/i;
const PLACEHOLDER = /^(?:<.*>|\$\{.*\}|\$[A-Z_]+|\*+|x+|password|postgres|changeme)$/i;

/** A likely secret, located but never quoted: callers report the kind and the span, not the value. */
export type SecretMatch = { label: string; start: number; end: number };

/** Every likely secret in a text: known token shapes, a password in a non-local URL, or a long random value assigned to a secret-named key. */
export function findSecrets(text: string): SecretMatch[] {
  const found: SecretMatch[] = [];
  for (const { label, pattern } of TOKEN_PATTERNS) {
    for (const match of text.matchAll(pattern)) found.push({ label, start: match.index, end: match.index + match[0].length });
  }
  for (const match of text.matchAll(URL_WITH_PASSWORD)) {
    const [, password, host] = match;
    if (LOCAL_HOST.test(host!) || PLACEHOLDER.test(password!)) continue;
    // Span the password only: the URL around it is not secret and stays readable after redaction.
    const start = match.index + match[0].indexOf(`:${password}@`) + 1;
    found.push({ label: "connection string with a password", start, end: start + password!.length });
  }
  for (const match of text.matchAll(SECRET_ASSIGNMENT)) {
    const value = match[1]!;
    if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) continue;
    const start = match.index + match[0].lastIndexOf(value);
    found.push({ label: "secret value assigned to a password, key or token field", start, end: start + value.length });
  }
  // One report per span: the widest match wins where shapes overlap.
  found.sort((left, right) => left.start - right.start || right.end - left.end);
  return found.filter((match, index) => index === 0 || match.start >= found[index - 1]!.end);
}

/** True when text holds something that works as a credential. */
export function looksLikeCredential(text: string): boolean {
  return findSecrets(text).length > 0;
}

/** The kinds found, for a refusal message. Never the values. */
export function describeSecrets(matches: SecretMatch[]): string {
  return [...new Set(matches.map((match) => match.label))].join(", ");
}

export type SpaceWriteContext = GraphOperationContext & {
  namespacePath?: string | undefined;
  spaceSlug?: string | undefined;
  teamOrgId?: string | undefined;
  teamRole?: "admin" | "member" | undefined;
};

/** The team space this caller may write to; a hierarchical namespace's `sharedOwnerIds` are read-only ancestors, not a team. */
export function writableTeamId(context: SpaceWriteContext | undefined): string | undefined {
  const isHierarchicalNamespace = Boolean((context?.namespacePath || context?.spaceSlug) && !context?.teamOrgId);
  return isHierarchicalNamespace ? undefined : context?.sharedOwnerIds?.[0];
}

/** Refusal body when a caller who is not a team admin tries to change the team policy; null when they may. */
export function refuseTeamPolicyChange(context: SpaceWriteContext | undefined): { error: "team_admin_required"; message: string } | null {
  if (context?.teamRole === "admin") return null;
  return {
    error: "team_admin_required",
    message: "Only a team admin can change the team policy or settle its proposals. Nothing was changed; ask a team admin to do it.",
  };
}

/**
 * The context a write runs in. A team member must name the space, since a note in
 * the wrong one cannot be unseen. A team write runs as the team's shared space, so any
 * member revises the same team note; it is refused when no team is active or the text
 * looks like a credential.
 *
 * When targeting a hierarchical namespace (`namespacePath` or `spaceSlug` set without
 * a Clerk `teamOrgId`), `sharedOwnerIds` carries read-only ancestor spaces rather than
 * a writable team workspace: omitting `space` writes directly to `context.ownerId`
 * (the leaf namespace) instead of throwing `space_required`.
 */
export function contextForSpace(
  space: "mine" | "team" | undefined,
  context: SpaceWriteContext | undefined,
  text: string,
): GraphOperationContext | undefined {
  const team = writableTeamId(context);
  // A secret is refused in every space, private included: notes are recalled
  // into other sessions, exported and shared, and a leak cannot be undone.
  const secrets = findSecrets(text);
  if (secrets.length > 0) {
    throw new TeamSpaceError(
      space === "team" ? "credential_in_team_write" : "secret_in_write",
      `Not saved: this contains what looks like a secret (${describeSecrets(secrets)}). Remove it and save again; keep secrets in a password manager or an environment variable, never in Trove.`,
    );
  }
  if (!space && team) {
    throw new TeamSpaceError("space_required", `Choose where this goes and call again with space. ${SPACE_RULES}`);
  }
  if ((space ?? "mine") === "mine") return context;
  if (!team) {
    throw new TeamSpaceError("no_team", 'No team is active, so there is no team space to write to. Switch to a team in the dashboard, or write with space: "mine".');
  }
  return { ...context, ownerId: team, sharedOwnerIds: undefined };
}
