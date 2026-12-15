import { timingSafeEqual } from "node:crypto";
import { optedIn } from "./flags.js";

export type AuthMode = "disabled" | "token" | "clerk";

export type TroveScope =
  | "graph:admin"
  | "graph:read"
  | "graph:write"
  | "graph:write:capture"
  | "graph:write:update"
  | "graph:write:link"
  | "graph:write:ingest"
  | "graph:export";

export type AuthIdentity = {
  userId: string;
  clerkUserId: string;
  email: string | null;
  role: "admin" | "member";
  status: "waitlisted" | "active" | "suspended";
};

export type AuthContext = {
  actorId: string;
  scopes: TroveScope[];
  mode: "disabled" | "token" | "api_key" | "clerk" | "oauth";
  interfaceId: string;
  requestId: string;
  identity?: AuthIdentity;
  /** space.id this credential writes to: the caller's private space in their active tenant. */
  ownerId?: string | undefined;
  /** Shared spaces of the active tenant, read but never written through this context. */
  sharedOwnerIds?: string[] | undefined;
  /** The active tenant; unset for service tokens, local dev and impersonation. */
  tenantId?: string | undefined;
  /** Clerk organization of the active tenant; null for a personal one. */
  teamOrgId?: string | undefined;
  /** Auth disabled (local/CI): bypass owner scoping, see the whole graph. */
  superuser?: boolean | undefined;
  /** Admin "view as": the account being impersonated. `identity` stays the real admin. */
  impersonating?: AuthIdentity | undefined;
};

/** Header an admin sends to read/write another member's graph: a Clerk user id. */
export const IMPERSONATE_HEADER = "x-trove-impersonate";

/**
 * Pluggable async credential resolvers. `resolveApiKey` handles DB-backed
 * `trove_*` keys; `resolveClerkToken` handles Clerk session JWTs;
 * `resolveOAuthToken` handles Clerk `oat_*` OAuth access tokens from browser
 * MCP connectors. Any may return null to signal "not mine / not valid".
 */
export type ResolvedSpaces = { tenantId: string | null; ownerId: string; sharedOwnerIds: string[]; clerkOrgId?: string | null };

export type AuthResolvers = {
  resolveApiKey?: (secret: string) => Promise<{ actorId: string; scopes: TroveScope[]; ownerId?: string; identity?: AuthIdentity; spaces?: ResolvedSpaces } | null>;
  resolveClerkToken?: (token: string) => Promise<{ actorId: string; scopes: TroveScope[]; identity: AuthIdentity; spaces?: ResolvedSpaces } | null>;
  resolveOAuthToken?: (token: string) => Promise<{ actorId: string; scopes: TroveScope[]; identity: AuthIdentity; spaces?: ResolvedSpaces } | null>;
  /** app_user.id that env service tokens act as (config: TROVE_SERVICE_OWNER_EMAIL → oldest admin). */
  resolveServiceOwnerId?: () => Promise<string | undefined>;
};

export class AuthError extends Error {
  constructor(
    public readonly status: 401 | 403,
    public readonly code:
      | "missing_token"
      | "invalid_token"
      | "insufficient_scope"
      | "unknown_user"
      | "inactive_user",
    message: string,
  ) {
    super(message);
  }
}

type ServiceToken = {
  token: string;
  actorId: string;
  scopes: TroveScope[];
};

const allLocalScopes: TroveScope[] = [
  "graph:admin",
  "graph:read",
  "graph:write",
  "graph:write:capture",
  "graph:write:update",
  "graph:write:link",
  "graph:write:ingest",
  "graph:export",
];

/**
 * Resolve the active authentication mode from environment variables and
 * optional runtime resolvers. Auth is only `"disabled"` when neither a valid
 * `TROVE_SERVICE_TOKENS` entry nor Clerk authentication is configured.
 */
export function resolveAuthMode(
  env: Record<string, string | undefined> = process.env,
  resolvers: AuthResolvers = {},
): AuthMode {
  if (parseServiceTokens(env.TROVE_SERVICE_TOKENS).length > 0) return "token";
  if (
    env.CLERK_SECRET_KEY?.trim()
    || env.CLERK_PUBLISHABLE_KEY?.trim()
    || env.VITE_CLERK_PUBLISHABLE_KEY?.trim()
    || resolvers.resolveClerkToken
    || resolvers.resolveOAuthToken
  ) {
    return "clerk";
  }
  return "disabled";
}

/**
 * Guard against silently booting in production with authentication disabled
 * (`mode: "disabled", superuser: true`). In `NODE_ENV=production`, Trove
 * refuses to start unless at least one valid `TROVE_SERVICE_TOKENS` entry or
 * Clerk authentication (`CLERK_SECRET_KEY` / `CLERK_PUBLISHABLE_KEY`) is
 * configured, OR the operator explicitly opts in with
 * `TROVE_ALLOW_UNAUTHENTICATED=1` (or `true`).
 */
export function assertStrictProductionConfig(
  env: Record<string, string | undefined> = process.env,
): void {
  if (env.NODE_ENV?.trim().toLowerCase() !== "production") return;
  if (resolveAuthMode(env) !== "disabled") return;
  if (optedIn(env.TROVE_ALLOW_UNAUTHENTICATED)) return;

  throw new Error(
    "Refusing to start Trove in production (NODE_ENV=production) with authentication disabled: "
    + "no valid TROVE_SERVICE_TOKENS and no Clerk keys (CLERK_SECRET_KEY / CLERK_PUBLISHABLE_KEY) are configured. "
    + "Configure TROVE_SERVICE_TOKENS (format: token|actor_id|scope,scope) or Clerk authentication, "
    + "or explicitly opt into unauthenticated mode with TROVE_ALLOW_UNAUTHENTICATED=1.",
  );
}

export async function requireAuthFromHeaders(
  headers: Headers,
  requiredScopes: TroveScope[],
  defaultInterfaceId = "http",
  resolvers: AuthResolvers = {},
): Promise<AuthContext> {
  const tokens = parseServiceTokens(process.env.TROVE_SERVICE_TOKENS);
  const interfaceId = interfaceIdFromHeaders(headers, defaultInterfaceId);
  const requestId = requestIdFromHeaders(headers);

  if (resolveAuthMode(process.env, resolvers) === "disabled") {
    // Auth disabled (local dev / CI): single operator, sees the whole graph.
    return {
      actorId: "local-dev",
      scopes: allLocalScopes,
      mode: "disabled",
      interfaceId,
      requestId,
      superuser: true,
    };
  }

  const authorization = headers.get("authorization");
  const bearerToken = parseBearerToken(authorization);
  if (!bearerToken) {
    throw new AuthError(401, "missing_token", "Missing Bearer token.");
  }

  // Resolution order by cheapest-first / prefix. See docs/oauth.md and docs/mcp.md.
  // 1. Environment service tokens (agents, MCP, ops).
  const match = tokens.find((candidate) => constantTimeEqual(candidate.token, bearerToken));
  if (match) {
    // Service tokens act as a configured owner (TROVE_SERVICE_OWNER_EMAIL →
    // oldest admin), so your agents read/write your graph, not everyone's.
    const ownerId = resolvers.resolveServiceOwnerId ? await resolvers.resolveServiceOwnerId() : undefined;
    const context: AuthContext = {
      actorId: match.actorId,
      scopes: match.scopes,
      mode: "token",
      interfaceId,
      requestId,
      ownerId,
    };
    assertScopes(context, requiredScopes);
    return context;
  }

  // 2. Clerk OAuth access tokens from browser MCP connectors (claude.ai).
  if (bearerToken.startsWith("oat_") && resolvers.resolveOAuthToken) {
    const resolved = await resolvers.resolveOAuthToken(bearerToken);
    if (resolved) {
      const context = withSpaces({ ...resolved, mode: "oauth", interfaceId, requestId }, resolved.identity.userId);
      assertScopes(context, requiredScopes);
      return context;
    }
  }

  // 3. DB-backed per-user API keys.
  if (bearerToken.startsWith("trove_") && resolvers.resolveApiKey) {
    const resolved = await resolvers.resolveApiKey(bearerToken);
    if (resolved) {
      const context = withSpaces({ ...resolved, mode: "api_key", interfaceId, requestId }, resolved.ownerId ?? resolved.identity?.userId);
      assertScopes(context, requiredScopes);
      return context;
    }
  }

  // 4. Clerk JWTs. Two kinds share the eyJ… shape: dashboard *session* tokens,
  //    and OAuth *access* tokens when the Clerk instance is set to issue JWTs
  //    (vs opaque oat_). Try the session verifier first (the dashboard is the
  //    dominant caller), then fall back to OAuth-token verification so browser
  //    connectors work regardless of the instance's token-format setting.
  if (bearerToken.split(".").length === 3) {
    if (resolvers.resolveClerkToken) {
      const resolved = await resolvers.resolveClerkToken(bearerToken);
      if (resolved) {
        const context = withSpaces({ ...resolved, mode: "clerk", interfaceId, requestId }, resolved.identity.userId);
        assertScopes(context, requiredScopes);
        return context;
      }
    }
    if (resolvers.resolveOAuthToken) {
      const resolved = await resolvers.resolveOAuthToken(bearerToken);
      if (resolved) {
        const context = withSpaces({ ...resolved, mode: "oauth", interfaceId, requestId }, resolved.identity.userId);
        assertScopes(context, requiredScopes);
        return context;
      }
    }
  }

  throw new AuthError(401, "invalid_token", "Invalid Bearer token.");
}

/** Resolver output to context: the resolved spaces when there are any, else the user's own id (their personal space). */
function withSpaces(
  resolved: Omit<AuthContext, "ownerId"> & { ownerId?: string; spaces?: ResolvedSpaces },
  userId: string | undefined,
): AuthContext {
  const { spaces, ...context } = resolved;
  if (!spaces) return { ...context, ownerId: userId };
  return { ...context, ownerId: spaces.ownerId, sharedOwnerIds: spaces.sharedOwnerIds, tenantId: spaces.tenantId ?? undefined, teamOrgId: spaces.clerkOrgId ?? undefined };
}

/**
 * Admin "view as user". An active admin (or the local-dev superuser) may send
 * `X-Trove-Impersonate: <clerkUserId>` to work inside another member's graph.
 * Only the graph owner changes: `identity` stays the real admin, so admin
 * routes — including the control that switches back — keep working, the audit
 * log still names the human who acted, and the credential routes (`/v1/keys`)
 * stay pointed at the caller's own account. Impersonation is a lens on the
 * graph, never a way to read or mint someone else's API keys.
 */
export async function applyImpersonation(
  context: AuthContext,
  headers: Headers,
  lookup: (clerkUserId: string) => Promise<AuthIdentity | null>,
): Promise<AuthContext> {
  const target = headers.get(IMPERSONATE_HEADER)?.trim();
  if (!target) return context;

  // Admin dashboard sessions, the local-dev superuser, and env service tokens
  // (the only credentials that ever carry graph:admin — per-user API keys top
  // out at read/write/export) may act as someone else.
  const isAdmin = context.identity?.role === "admin" && context.identity.status === "active";
  if (!isAdmin && !context.superuser && !context.scopes.includes("graph:admin")) {
    throw new AuthError(403, "insufficient_scope", "Only admins can view Trove as another user.");
  }
  // Impersonating yourself is just being yourself.
  if (context.identity && target === context.identity.clerkUserId) return context;

  const impersonated = await lookup(target);
  if (!impersonated) {
    throw new AuthError(403, "unknown_user", `No Trove user with Clerk id ${target}.`);
  }
  // Suspending or waitlisting an account zeroes its own scopes. Viewing as one
  // would hand it the admin's scopes instead and thaw a deliberately frozen
  // graph, so a target must be active — same bar as issuing them a key.
  if (impersonated.status !== "active") {
    throw new AuthError(403, "inactive_user", `${target} is ${impersonated.status}; only active users can be viewed as.`);
  }

  // ponytail: view-as shows the target's personal space only; their team spaces would need their active tenant.
  return { ...context, impersonating: impersonated, ownerId: impersonated.userId, sharedOwnerIds: undefined, tenantId: undefined, teamOrgId: undefined, superuser: false };
}

/**
 * Env-configured service tokens for the admin keys page: masked preview for
 * display plus the full value so admins can copy agent credentials.
 */
export function listServiceTokenSummaries(): Array<{ actorId: string; scopes: TroveScope[]; tokenPreview: string; token: string }> {
  return parseServiceTokens(process.env.TROVE_SERVICE_TOKENS).map((token) => ({
    actorId: token.actorId,
    scopes: token.scopes,
    tokenPreview: `${token.token.slice(0, 9)}…`,
    token: token.token,
  }));
}

export function operationContextFromAuth(context: AuthContext) {
  return {
    actorId: context.actorId,
    interfaceId: context.interfaceId,
    requestId: context.requestId,
    ownerId: context.ownerId,
    sharedOwnerIds: context.sharedOwnerIds,
    superuser: context.superuser,
  };
}

export function assertScopes(context: AuthContext, requiredScopes: TroveScope[]): void {
  const missing = requiredScopes.filter((scope) => !hasScope(context.scopes, scope));
  if (missing.length > 0) {
    throw new AuthError(403, "insufficient_scope", `Missing required scope: ${missing.join(", ")}`);
  }
}

export function authErrorBody(error: AuthError) {
  return {
    error: error.code,
    message: error.message,
  };
}

function parseBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() || null;
}

function interfaceIdFromHeaders(headers: Headers, defaultInterfaceId: string): string {
  return headers.get("x-trove-interface")?.trim() || defaultInterfaceId;
}

function requestIdFromHeaders(headers: Headers): string {
  return headers.get("x-request-id")?.trim() || globalThis.crypto.randomUUID();
}

const VALID_TROVE_SCOPES = new Set<string>([
  "graph:admin",
  "graph:read",
  "graph:write",
  "graph:write:capture",
  "graph:write:update",
  "graph:write:link",
  "graph:write:ingest",
  "graph:export",
]);

let cachedServiceTokensRaw: string | undefined;
let cachedServiceTokens: ServiceToken[] = [];

function parseServiceTokens(raw: string | undefined): ServiceToken[] {
  if (raw === cachedServiceTokensRaw) return cachedServiceTokens;
  cachedServiceTokensRaw = raw;
  if (!raw?.trim()) {
    cachedServiceTokens = [];
    return cachedServiceTokens;
  }

  cachedServiceTokens = raw.split(";").flatMap((entry) => {
    const [token, actorId, scopesRaw] = entry.split("|").map((part) => part?.trim());
    if (!token || !actorId || !scopesRaw) return [];

    const scopes = scopesRaw
      .split(",")
      .map((scope) => scope.trim())
      .filter(isTroveScope);

    return scopes.length > 0 ? [{ token, actorId, scopes }] : [];
  });
  return cachedServiceTokens;
}

function isTroveScope(scope: string): scope is TroveScope {
  return VALID_TROVE_SCOPES.has(scope);
}

function hasScope(scopes: TroveScope[], required: TroveScope): boolean {
  if (scopes.includes("graph:admin")) return true;
  if (scopes.includes(required)) return true;
  if (required.startsWith("graph:write") && scopes.includes("graph:write")) return true;
  return false;
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}
