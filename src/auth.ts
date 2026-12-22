import { timingSafeEqual } from "node:crypto";
import { optedIn } from "./flags.js";
import { OrgValidationError, SpaceSuspendedError, type OrgStore } from "./orgStore.js";

export type AuthMode = "disabled" | "token" | "clerk";
export type TroveReadScope = "exact" | "ancestors";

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
  /** Shared spaces of the active tenant (or ancestor namespaces when readScope="ancestors"), read but never written through this context. */
  sharedOwnerIds?: string[] | undefined;
  /** The active tenant; unset for service tokens, local dev and impersonation. */
  tenantId?: string | undefined;
  /** Clerk organization of the active tenant; null for a personal one. */
  teamOrgId?: string | undefined;
  /** The caller's role in the active team; unset outside one. */
  teamRole?: "admin" | "member" | undefined;
  /** Space id when authenticated via a space-pinned API key (`trove_*`). */
  pinnedSpaceId?: string | undefined;
  /** Org slug when authenticated via a space-pinned API key. */
  pinnedOrgSlug?: string | undefined;
  /** Graph slug when authenticated via a space-pinned API key. */
  pinnedGraphSlug?: string | undefined;
  /** True when a space-pinned API key defaults to reading ancestor namespaces. */
  pinnedReadAncestors?: boolean | undefined;
  /** Resolved `<org>/<graph>` (or `<org>/<seg1>/<seg2>...`) slug for space-pinned or header-targeted requests. */
  spaceSlug?: string | undefined;
  /** Canonical hierarchical namespace path (e.g. `"/acme/payments/user-42/"`) when targeting a graph namespace. */
  namespacePath?: string | undefined;
  /** Ordered ancestor space IDs (nearest parent -> root) available for read inheritance. */
  ancestorSpaceIds?: string[] | undefined;
  /** Active read scope for hierarchical namespaces (`"exact"` default vs `"ancestors"`). */
  readScope?: TroveReadScope | undefined;
  /** Auth disabled (local/CI): bypass owner scoping, see the whole graph. */
  superuser?: boolean | undefined;
  /** Admin "view as": the account being impersonated. `identity` stays the real admin. */
  impersonating?: AuthIdentity | undefined;
};

/** Header an admin sends to read/write another member's graph: a Clerk user id. */
export const IMPERSONATE_HEADER = "x-trove-impersonate";
/** Header targeting an isolated org graph (`<org>/<graph>`, `/<org>/<seg1>/<seg2>/`, `<graph>` with X-Trove-Org, or space UUID). */
export const SPACE_HEADER = "x-trove-space";
/** Optional companion header naming the org slug when X-Trove-Space carries only the graph slug. */
export const ORG_HEADER = "x-trove-org";
/** Optional header selecting hierarchical read inheritance (`"exact"` default vs `"ancestors"`). */
export const READ_SCOPE_HEADER = "x-trove-read-scope";

/**
 * Pluggable async credential resolvers. `resolveApiKey` handles DB-backed
 * `trove_*` keys; `resolveClerkToken` handles Clerk session JWTs;
 * `resolveOAuthToken` handles Clerk `oat_*` OAuth access tokens from browser
 * MCP connectors. Any may return null to signal "not mine / not valid".
 */
export type ResolvedSpaces = { tenantId: string | null; ownerId: string; sharedOwnerIds: string[]; clerkOrgId?: string | null; teamRole?: "admin" | "member" | null };

export type AuthResolvers = {
  resolveApiKey?: (secret: string) => Promise<{ actorId: string; scopes: TroveScope[]; ownerId?: string; identity?: AuthIdentity; spaces?: ResolvedSpaces } | null>;
  resolveClerkToken?: (token: string) => Promise<{ actorId: string; scopes: TroveScope[]; identity: AuthIdentity; spaces?: ResolvedSpaces } | null>;
  resolveOAuthToken?: (token: string) => Promise<{ actorId: string; scopes: TroveScope[]; identity: AuthIdentity; spaces?: ResolvedSpaces } | null>;
  /** app_user.id that env service tokens act as (config: TROVE_SERVICE_OWNER_EMAIL → oldest admin). */
  resolveServiceOwnerId?: () => Promise<string | undefined>;
  /** Optional OrgStore for resolving space-pinned `trove_*` keys and graph space references. */
  orgStore?: OrgStore | null | undefined;
};

export class AuthError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404,
    public readonly code:
      | "missing_token"
      | "invalid_token"
      | "insufficient_scope"
      | "unknown_user"
      | "inactive_user"
      | "space_suspended"
      | "space_forbidden"
      | "space_not_found"
      | "invalid_header_combination"
      | "invalid_namespace"
      | "invalid_read_scope"
      | "admin_required",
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

async function resolvePinnedSpaceKeyContext(
  bearerToken: string,
  orgStore: OrgStore | null | undefined,
  interfaceId: string,
  requestId: string,
): Promise<AuthContext | null> {
  if (!bearerToken.startsWith("trove_") || !orgStore) return null;
  const pinned = await orgStore.resolvePinnedKey(bearerToken);
  if (!pinned) return null;
  if (pinned.status !== "active" || pinned.orgStatus !== "active") {
    throw new AuthError(
      403,
      "space_suspended",
      `Graph space "${pinned.orgSlug}/${pinned.graphSlug}" or its organization is suspended.`,
    );
  }
  const defaultReadScope: TroveReadScope = pinned.readAncestors ? "ancestors" : "exact";
  return {
    actorId: `space-key:${pinned.keyId}`,
    scopes: [...pinned.scopes],
    mode: "api_key",
    interfaceId,
    requestId,
    ownerId: pinned.spaceId,
    sharedOwnerIds: defaultReadScope === "ancestors" ? [...pinned.ancestorSpaceIds] : [],
    tenantId: pinned.tenantId,
    pinnedSpaceId: pinned.spaceId,
    pinnedOrgSlug: pinned.orgSlug,
    pinnedGraphSlug: pinned.graphSlug,
    pinnedReadAncestors: pinned.readAncestors,
    spaceSlug: `${pinned.orgSlug}/${pinned.graphSlug}`,
    namespacePath: pinned.namespacePath,
    ancestorSpaceIds: [...pinned.ancestorSpaceIds],
    readScope: defaultReadScope,
    superuser: false,
  };
}

export async function requireAuthFromHeaders(
  headers: Headers,
  requiredScopes: TroveScope[],
  defaultInterfaceId = "http",
  resolvers: AuthResolvers = {},
  orgStore?: OrgStore | null,
): Promise<AuthContext> {
  const tokens = parseServiceTokens(process.env.TROVE_SERVICE_TOKENS);
  const interfaceId = interfaceIdFromHeaders(headers, defaultInterfaceId);
  const requestId = requestIdFromHeaders(headers);
  const effectiveOrgStore = orgStore ?? resolvers.orgStore ?? null;
  const authorization = headers.get("authorization");
  const bearerToken = parseBearerToken(authorization);

  if (resolveAuthMode(process.env, resolvers) === "disabled") {
    // Even when auth is disabled locally, honor an explicitly presented pinned
    // space API key so multi-space key isolation works without configuring env tokens.
    if (bearerToken) {
      const pinnedContext = await resolvePinnedSpaceKeyContext(bearerToken, effectiveOrgStore, interfaceId, requestId);
      if (pinnedContext) {
        assertScopes(pinnedContext, requiredScopes);
        return pinnedContext;
      }
    }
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

  // 3a. Space-pinned `trove_*` API keys (works in both token and clerk modes, no Clerk required).
  const pinnedContext = await resolvePinnedSpaceKeyContext(bearerToken, effectiveOrgStore, interfaceId, requestId);
  if (pinnedContext) {
    assertScopes(pinnedContext, requiredScopes);
    return pinnedContext;
  }

  // 3b. DB-backed per-user API keys.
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
  return { ...context, ownerId: spaces.ownerId, sharedOwnerIds: spaces.sharedOwnerIds, tenantId: spaces.tenantId ?? undefined, teamOrgId: spaces.clerkOrgId ?? undefined, teamRole: spaces.teamRole ?? undefined };
}

/** True for active Clerk admins, service tokens carrying `graph:admin`, or local-dev superusers. */
export function isAdminCaller(context: AuthContext): boolean {
  const isClerkAdmin = context.identity?.role === "admin" && context.identity.status === "active";
  return isClerkAdmin || context.scopes.includes("graph:admin") || context.superuser === true;
}

/**
 * Guard for operator/admin APIs that work with either Clerk admin sessions OR
 * `TROVE_SERVICE_TOKENS` carrying `graph:admin` (never requires Clerk).
 */
export function requireAdminCaller(context: AuthContext): Response | null {
  if (isAdminCaller(context)) return null;
  return new Response(
    JSON.stringify({
      error: "admin_required",
      message: "Admin access (graph:admin scope or active admin role) is required.",
    }),
    { status: 403, headers: { "content-type": "application/json" } },
  );
}

function parseReadScope(raw: string | undefined): TroveReadScope | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "exact" || normalized === "ancestors") return normalized;
  throw new AuthError(
    400,
    "invalid_read_scope",
    `Invalid read scope "${raw}". Expected "exact" or "ancestors".`,
  );
}

/**
 * Fail-closed graph space targeting via `X-Trove-Space`, `X-Trove-Org`,
 * `X-Trove-Read-Scope`, or `/mcp?space=&org=&readScope=`. Supports 2-level
 * `<org>/<graph>` and multi-level hierarchical namespaces (`/org/product/user/`),
 * org-validated auto-provisioning for admins when enabled on `namespaceSchema`,
 * and ordered ancestor read-chains (`readScope="ancestors"`). Refuses
 * combinations with `X-Trove-Impersonate`, enforces pinned-key immutability,
 * checks org/graph/ancestor active status, and strips `superuser` so every
 * store call is strictly scoped to the targeted space.
 */
export async function applySpaceTargeting(
  context: AuthContext,
  headers: Headers,
  querySpace: string | undefined,
  orgStore: OrgStore | null | undefined,
  queryOrg?: string | undefined,
  queryReadScope?: string | undefined,
): Promise<AuthContext> {
  const impersonate = headers.get(IMPERSONATE_HEADER)?.trim() || undefined;
  const headerSpace = headers.get(SPACE_HEADER)?.trim() || undefined;
  const headerOrg = headers.get(ORG_HEADER)?.trim() || undefined;
  const qSpace = querySpace?.trim() || undefined;
  const qOrg = queryOrg?.trim() || undefined;
  const headerReadScope = parseReadScope(headers.get(READ_SCOPE_HEADER) ?? undefined);
  const qReadScope = parseReadScope(queryReadScope);

  if (headerOrg && qOrg && headerOrg !== qOrg) {
    throw new AuthError(
      400,
      "invalid_header_combination",
      "Conflicting X-Trove-Org header and org query parameter.",
    );
  }
  const effectiveOrg = headerOrg ?? qOrg;

  if (headerReadScope && qReadScope && headerReadScope !== qReadScope) {
    throw new AuthError(
      400,
      "invalid_header_combination",
      "Conflicting X-Trove-Read-Scope header and readScope query parameter.",
    );
  }
  const requestedReadScope = headerReadScope ?? qReadScope;

  if (impersonate && (headerSpace || effectiveOrg || qSpace || requestedReadScope)) {
    throw new AuthError(
      400,
      "invalid_header_combination",
      "X-Trove-Impersonate cannot be combined with X-Trove-Space, X-Trove-Org, X-Trove-Read-Scope, or ?space=.",
    );
  }

  if (headerSpace && qSpace && headerSpace !== qSpace) {
    throw new AuthError(
      400,
      "invalid_header_combination",
      "Conflicting X-Trove-Space header and space query parameter.",
    );
  }

  const spaceRef = headerSpace ?? qSpace;
  if (effectiveOrg && !spaceRef) {
    throw new AuthError(
      400,
      "invalid_header_combination",
      "X-Trove-Org requires X-Trove-Space (or ?space=).",
    );
  }

  if (!spaceRef) {
    if (context.pinnedSpaceId && requestedReadScope !== undefined) {
      if (requestedReadScope === "ancestors" && !context.pinnedReadAncestors) {
        throw new AuthError(
          403,
          "space_forbidden",
          "This API key is not permitted to read ancestor namespaces.",
        );
      }
      const ancestorSpaceIds = [...(context.ancestorSpaceIds ?? [])];
      return {
        ...context,
        sharedOwnerIds: requestedReadScope === "ancestors" ? ancestorSpaceIds : [],
        readScope: requestedReadScope,
      };
    }
    return context;
  }

  const displayRef = effectiveOrg && !spaceRef.includes("/") ? `${effectiveOrg}/${spaceRef}` : spaceRef;

  if (context.pinnedSpaceId) {
    if (!orgStore) {
      throw new AuthError(404, "space_not_found", `Graph space "${displayRef}" not found.`);
    }
    const resolved = await orgStore.resolveGraphRef(spaceRef, effectiveOrg);
    if (!resolved) {
      throw new AuthError(404, "space_not_found", `Graph space "${displayRef}" not found.`);
    }
    if (resolved.status !== "active" || resolved.orgStatus !== "active") {
      throw new AuthError(
        403,
        "space_suspended",
        `Graph space "${resolved.orgSlug}/${resolved.graphSlug}" or its organization is suspended.`,
      );
    }
    if (resolved.spaceId !== context.pinnedSpaceId) {
      throw new AuthError(
        403,
        "space_forbidden",
        "This API key is pinned to a different graph space and cannot target another space.",
      );
    }
    if (requestedReadScope === "ancestors" && !context.pinnedReadAncestors) {
      throw new AuthError(
        403,
        "space_forbidden",
        "This API key is not permitted to read ancestor namespaces.",
      );
    }
    const effectiveReadScope: TroveReadScope =
      requestedReadScope ?? context.readScope ?? (context.pinnedReadAncestors ? "ancestors" : "exact");
    return {
      ...context,
      sharedOwnerIds: effectiveReadScope === "ancestors" ? [...resolved.ancestorSpaceIds] : [],
      namespacePath: resolved.namespacePath,
      ancestorSpaceIds: [...resolved.ancestorSpaceIds],
      readScope: effectiveReadScope,
    };
  }

  if (!isAdminCaller(context)) {
    throw new AuthError(
      403,
      "space_forbidden",
      "Admin privileges are required to target a graph space via X-Trove-Space.",
    );
  }

  if (!orgStore) {
    throw new AuthError(404, "space_not_found", `Graph space "${displayRef}" not found.`);
  }

  let resolved;
  try {
    resolved = await orgStore.resolveGraphRef(spaceRef, effectiveOrg, { autoProvision: true });
  } catch (error) {
    if (error instanceof OrgValidationError) {
      throw new AuthError(400, "invalid_namespace", error.message);
    }
    if (error instanceof SpaceSuspendedError) {
      throw new AuthError(403, "space_suspended", error.message);
    }
    throw error;
  }

  if (!resolved) {
    throw new AuthError(404, "space_not_found", `Graph space "${displayRef}" not found.`);
  }
  if (resolved.status !== "active" || resolved.orgStatus !== "active") {
    throw new AuthError(
      403,
      "space_suspended",
      `Graph space "${resolved.orgSlug}/${resolved.graphSlug}" or its organization is suspended.`,
    );
  }

  const effectiveReadScope: TroveReadScope = requestedReadScope ?? "exact";
  return {
    ...context,
    ownerId: resolved.spaceId,
    sharedOwnerIds: effectiveReadScope === "ancestors" ? [...resolved.ancestorSpaceIds] : [],
    tenantId: resolved.tenantId,
    teamOrgId: undefined,
    teamRole: undefined,
    spaceSlug: `${resolved.orgSlug}/${resolved.graphSlug}`,
    namespacePath: resolved.namespacePath,
    ancestorSpaceIds: [...resolved.ancestorSpaceIds],
    readScope: effectiveReadScope,
    superuser: false,
  };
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
  if (!isAdminCaller(context)) {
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
  return {
    ...context,
    impersonating: impersonated,
    ownerId: impersonated.userId,
    sharedOwnerIds: undefined,
    tenantId: undefined,
    teamOrgId: undefined,
    teamRole: undefined,
    spaceSlug: undefined,
    namespacePath: undefined,
    ancestorSpaceIds: undefined,
    readScope: undefined,
    superuser: false,
  };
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
    ...(context.namespacePath ? { namespacePath: context.namespacePath } : {}),
    ...(context.spaceSlug ? { spaceSlug: context.spaceSlug } : {}),
    ...(context.teamOrgId ? { teamOrgId: context.teamOrgId } : {}),
    ...(context.teamRole ? { teamRole: context.teamRole } : {}),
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
