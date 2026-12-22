import { createHash } from "node:crypto";
import { createClerkClient, verifyToken } from "@clerk/backend";
import type { AuthIdentity, AuthResolvers, ResolvedSpaces, TroveScope } from "./auth.js";
import type { Spaces, TeamRole, UserStore } from "./users.js";
/**
 * Whether new accounts start active. Open by default for both hosted and
 * self-hosted Clerk deployments, unless TROVE_WAITLIST=1 holds every new
 * account for operator approval in /admin.
 */
export function signupsAreOpen(): boolean {
  return process.env.TROVE_WAITLIST !== "1";
}

/** Set on a Clerk invitation the operator sent from the waitlist (POST /v1/admin/waitlist/invite). */
export const PRE_APPROVED_METADATA_KEY = "troveApproved";

function isPreApproved(metadata: unknown): boolean {
  return !!metadata && typeof metadata === "object"
    && (metadata as Record<string, unknown>)[PRE_APPROVED_METADATA_KEY] === true;
}

const ADMIN_SCOPES: TroveScope[] = ["graph:admin"];
const MEMBER_SCOPES: TroveScope[] = ["graph:read", "graph:write", "graph:export"];

function setBoundedEntry<T>(
  cache: Map<string, { value: T; expires: number }>,
  key: string,
  value: T,
  ttlMs: number,
  cap = 1000,
): void {
  const now = Date.now();
  cache.delete(key);
  cache.set(key, { value, expires: now + ttlMs });
  if (cache.size > cap) {
    for (const [k, entry] of cache) {
      if (entry.expires <= now) cache.delete(k);
    }
    while (cache.size > cap) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }
}

/**
 * Both identity caches below are keyed by Clerk subject and were write-only:
 * entries were checked for expiry on read but never removed, so a subject that
 * authenticated once and never returned kept its identity resident for the life
 * of the process. Storing through here drops what has already expired and caps
 * what survives, so the cache tracks *recent* callers rather than every caller.
 */
function cacheIdentity<T extends { identity: AuthIdentity }>(
  cache: Map<string, T & { expires: number }>,
  sub: string,
  value: T,
  ttlMs: number,
  cap = 1000,
): void {
  const now = Date.now();
  cache.delete(sub);
  cache.set(sub, { ...value, expires: now + ttlMs });
  if (cache.size > cap) {
    for (const [key, entry] of cache) {
      if (entry.expires <= now) cache.delete(key);
    }
    while (cache.size > cap) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }
}

export type ActiveOrg = { clerkOrgId: string; slug: string | null; role: TeamRole };

/** Clerk reports an org admin as `admin` in v2 tokens and `org:admin` elsewhere. */
function teamRoleFromClerk(role: string | undefined): TeamRole {
  return role === "admin" || role === "org:admin" ? "admin" : "member";
}

/** The organization a Clerk session token says is active (v2 `o` claim, or v1 `org_*`); null on a personal session. */
export function activeOrgFromClaims(payload: Record<string, unknown>): ActiveOrg | null {
  const o = payload.o as { id?: string; slg?: string; rol?: string } | undefined;
  const id = o?.id ?? (payload.org_id as string | undefined);
  if (!id) return null;
  const role = o ? o.rol : (payload.org_role as string | undefined);
  const slug = o ? o.slg : (payload.org_slug as string | undefined);
  return { clerkOrgId: id, slug: slug ?? null, role: teamRoleFromClerk(role) };
}

function toResolvedSpaces(spaces: Spaces): ResolvedSpaces {
  return { tenantId: spaces.tenantId, ownerId: spaces.ownerId, sharedOwnerIds: spaces.sharedOwnerIds, clerkOrgId: spaces.clerkOrgId, teamRole: spaces.teamRole };
}

export type AuthCacheInvalidator = {
  register: (evict: (clerkUserId: string) => void) => void;
  invalidateUser: (clerkUserId: string) => void;
};

/** Small registry that lets account deletion immediately drop cached Clerk/OAuth/org state. */
export function createAuthCacheInvalidator(): AuthCacheInvalidator {
  const listeners = new Set<(clerkUserId: string) => void>();
  return {
    register(evict) {
      listeners.add(evict);
    },
    invalidateUser(clerkUserId) {
      for (const evict of listeners) {
        try {
          evict(clerkUserId);
        } catch {
          // Cache eviction is best-effort and must never throw.
        }
      }
    },
  };
}

/**
 * Spaces for credentials that carry no organization (API keys, OAuth): they act
 * in the user's active tenant, which the dashboard session sets. Membership is
 * rechecked against Clerk (cached + singleflight), so a removed member drops back to personal
 * and a role change reaches the team-admin checks.
 */
export function createSpacesResolver(
  users: UserStore,
  invalidator?: AuthCacheInvalidator,
): (user: { userId: string; clerkUserId: string }) => Promise<ResolvedSpaces> {
  const secretKey = process.env.CLERK_SECRET_KEY;
  const clerk = secretKey ? createClerkClient({ secretKey }) : null;
  const cache = new Map<string, { value: TeamRole | null; expires: number }>();
  const inFlight = new Map<string, Promise<TeamRole | null | undefined>>();
  const CACHE_TTL_MS = 60_000;

  invalidator?.register((clerkUserId) => {
    const prefix = `${clerkUserId}|`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  });

  /** The user's role in the organization, null when not a member, undefined when Clerk cannot say. */
  const clerkRole = async (clerkUserId: string, clerkOrgId: string): Promise<TeamRole | null | undefined> => {
    if (!clerk) return undefined;
    const key = `${clerkUserId}|${clerkOrgId}`;
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const pending = inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const list = await clerk.users.getOrganizationMembershipList({ userId: clerkUserId, limit: 100 });
        const membership = list.data.find((entry) => entry.organization.id === clerkOrgId);
        const role = membership ? teamRoleFromClerk(membership.role) : null;
        setBoundedEntry(cache, key, role, CACHE_TTL_MS);
        return role;
      } catch {
        // Clerk unreachable: trust the stored membership rather than move writes to the personal space.
        return undefined;
      }
    })().finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
  };

  return async ({ userId, clerkUserId }) => {
    const spaces = await users.spacesFor(userId);
    if (!spaces.clerkOrgId) return toResolvedSpaces(spaces);
    const role = await clerkRole(clerkUserId, spaces.clerkOrgId);
    if (role === null) {
      await users.removeMembership(userId, spaces.clerkOrgId);
      return toResolvedSpaces(await users.spacesFor(userId));
    }
    if (role && role !== spaces.teamRole) {
      await users.setTeamRole(userId, spaces.clerkOrgId, role);
      return toResolvedSpaces({ ...spaces, teamRole: role });
    }
    return toResolvedSpaces(spaces);
  };
}

function scopesFor(identity: AuthIdentity): TroveScope[] {
  if (identity.status !== "active") return [];
  return identity.role === "admin" ? ADMIN_SCOPES : MEMBER_SCOPES;
}

export function createClerkResolver(
  users: UserStore,
  invalidator?: AuthCacheInvalidator,
): NonNullable<AuthResolvers["resolveClerkToken"]> | null {
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!secretKey) return null;

  const clerk = createClerkClient({ secretKey });
  const adminEmails = (process.env.TROVE_ADMIN_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);
  const adminEmailSet = new Set(adminEmails.map((email) => email.toLowerCase()));
  const openSignups = signupsAreOpen();

  // Clerk profile lookups are rate-limited and slow; the sub → identity
  // mapping is stable enough to cache briefly. Keyed with the active org, so
  // switching teams in the dashboard takes effect on the next request.
  const cache = new Map<string, { identity: AuthIdentity; spaces: ResolvedSpaces; expires: number }>();
  const inFlight = new Map<string, Promise<{ identity: AuthIdentity; spaces: ResolvedSpaces }>>();
  const CACHE_TTL_MS = 60_000;

  invalidator?.register((clerkUserId) => {
    const prefix = `${clerkUserId}|`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  });

  return async (token: string) => {
    let sub: string;
    let org: ActiveOrg | null;
    try {
      const payload = await verifyToken(token, { secretKey });
      sub = payload.sub;
      org = activeOrgFromClaims(payload as unknown as Record<string, unknown>);
    } catch {
      return null;
    }

    const cacheKey = `${sub}|${org?.clerkOrgId ?? ""}|${org?.role ?? ""}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      return { actorId: sub, scopes: scopesFor(cached.identity), identity: cached.identity, spaces: cached.spaces };
    }

    let pending = inFlight.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        // Fast path: existing user in Postgres skips the external Clerk profile API round-trip.
        let user = await users.userByClerkId(sub);
        const needsAdminPromote =
          user !== null &&
          user.email !== null &&
          adminEmailSet.has(user.email.trim().toLowerCase()) &&
          (user.role !== "admin" || user.status === "waitlisted");
        const needsOpenPromote = openSignups && user !== null && user.status === "waitlisted";

        if (!user || needsAdminPromote || needsOpenPromote) {
          let email: string | null = user?.email ?? null;
          let displayName: string | null = user?.displayName ?? null;
          let preApproved = false;
          if (!user) {
            try {
              const profile = await clerk.users.getUser(sub);
              email = profile.primaryEmailAddress?.emailAddress ?? profile.emailAddresses[0]?.emailAddress ?? null;
              displayName = [profile.firstName, profile.lastName].filter(Boolean).join(" ") || null;
              preApproved = isPreApproved(profile.publicMetadata);
            } catch {
              // Profile fetch failing shouldn't kill auth; proceed with what the JWT proves.
            }
          }
          user = await users.ensureUser({ clerkUserId: sub, email, displayName }, { adminEmails, openSignups, preApproved });
        }

        const identity: AuthIdentity = {
          userId: user.id,
          clerkUserId: user.clerkUserId,
          email: user.email,
          role: user.role,
          status: user.status,
        };
        // Avoid running the 6-query joinOrg write transaction when the user is already in this org with this role.
        let currentSpaces = await users.spacesFor(user.id);
        if (org && (currentSpaces.clerkOrgId !== org.clerkOrgId || currentSpaces.teamRole !== org.role)) {
          await users.joinOrg(user.id, { clerkOrgId: org.clerkOrgId, name: org.slug ?? org.clerkOrgId, role: org.role });
          currentSpaces = await users.spacesFor(user.id);
        }
        const spaces = toResolvedSpaces(currentSpaces);
        cacheIdentity(cache, cacheKey, { identity, spaces }, CACHE_TTL_MS);
        return { identity, spaces };
      })().finally(() => {
        inFlight.delete(cacheKey);
      });
      inFlight.set(cacheKey, pending);
    }

    const { identity, spaces } = await pending;
    return { actorId: sub, scopes: scopesFor(identity), identity, spaces };
  };
}

export function createApiKeyResolver(
  users: UserStore,
  sharedResolveSpaces?: ReturnType<typeof createSpacesResolver>,
): NonNullable<AuthResolvers["resolveApiKey"]> {
  const resolveSpaces = sharedResolveSpaces ?? createSpacesResolver(users);
  return async (secret: string) => {
    const resolved = await users.resolveApiKey(secret);
    if (!resolved) return null;
    const spaces = await resolveSpaces({ userId: resolved.userId, clerkUserId: resolved.actorId });
    return { actorId: resolved.actorId, scopes: resolved.scopes, ownerId: resolved.userId, spaces };
  };
}

/**
 * Owner (app_user.id) that env service tokens act as. Cached briefly with
 * singleflight; before a user has ever signed in it resolves to undefined, in
 * which case service-token writes fall back to unowned (superuser-null) rather
 * than failing.
 */
export function createServiceOwnerResolver(users: UserStore): NonNullable<AuthResolvers["resolveServiceOwnerId"]> {
  const preferredEmail = process.env.TROVE_SERVICE_OWNER_EMAIL?.trim() || undefined;
  let cache: { ownerId: string | undefined; expires: number } | null = null;
  let inFlight: Promise<string | undefined> | null = null;
  const CACHE_TTL_MS = 60_000;
  return async () => {
    if (cache && cache.expires > Date.now()) return cache.ownerId;
    if (inFlight) return inFlight;
    inFlight = users.ownerForServiceToken(preferredEmail)
      .then((ownerId) => {
        cache = { ownerId, expires: Date.now() + CACHE_TTL_MS };
        return ownerId;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}

/**
 * Resolve a Clerk OAuth access token (`oat_…`) issued to a browser MCP client
 * (claude.ai custom connector). The token's `subject` is the Clerk user id, so
 * the identity → Trove-scope mapping is identical to the dashboard session
 * path: waitlisted users authenticate but hold no graph scopes until approved.
 */
export function createOAuthResolver(
  users: UserStore,
  sharedResolveSpaces?: ReturnType<typeof createSpacesResolver>,
  invalidator?: AuthCacheInvalidator,
): NonNullable<AuthResolvers["resolveOAuthToken"]> | null {
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!secretKey) return null;

  const publishableKey = process.env.CLERK_PUBLISHABLE_KEY || process.env.VITE_CLERK_PUBLISHABLE_KEY;
  const clerk = createClerkClient(publishableKey ? { secretKey, publishableKey } : { secretKey });
  const adminEmails = (process.env.TROVE_ADMIN_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);
  const adminEmailSet = new Set(adminEmails.map((email) => email.toLowerCase()));
  const openSignups = signupsAreOpen();

  const tokenCache = new Map<string, { value: string | null; expires: number }>();
  const tokenInFlight = new Map<string, Promise<string | null>>();
  const identityCache = new Map<string, { identity: AuthIdentity; expires: number }>();
  const identityInFlight = new Map<string, Promise<AuthIdentity>>();
  const TOKEN_TTL_MS = 30_000;
  const CACHE_TTL_MS = 60_000;
  const resolveSpaces = sharedResolveSpaces ?? createSpacesResolver(users, invalidator);

  invalidator?.register((clerkUserId) => {
    identityCache.delete(clerkUserId);
    for (const [tokenHash, entry] of tokenCache) {
      if (entry.value === clerkUserId) tokenCache.delete(tokenHash);
    }
  });

  const verifyOAuthSubject = async (token: string): Promise<string | null> => {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const cached = tokenCache.get(tokenHash);
    if (cached && cached.expires > Date.now()) return cached.value;
    const pending = tokenInFlight.get(tokenHash);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const request = new Request("https://trove.local/mcp", {
          headers: { authorization: `Bearer ${token}` },
        });
        const requestState = await clerk.authenticateRequest(request, { acceptsToken: "oauth_token" });
        if (!requestState.isAuthenticated) return null;
        const auth = requestState.toAuth();
        if (!auth || auth.tokenType !== "oauth_token" || !auth.subject) return null;
        setBoundedEntry(tokenCache, tokenHash, auth.subject, TOKEN_TTL_MS);
        return auth.subject;
      } catch {
        return null;
      }
    })().finally(() => {
      tokenInFlight.delete(tokenHash);
    });
    tokenInFlight.set(tokenHash, promise);
    return promise;
  };

  return async (token: string) => {
    const sub = await verifyOAuthSubject(token);
    if (!sub) return null;

    const cached = identityCache.get(sub);
    if (cached && cached.expires > Date.now()) {
      return { actorId: sub, scopes: scopesFor(cached.identity), identity: cached.identity, spaces: await resolveSpaces(cached.identity) };
    }

    let pending = identityInFlight.get(sub);
    if (!pending) {
      pending = (async () => {
        let user = await users.userByClerkId(sub);
        const needsAdminPromote =
          user !== null &&
          user.email !== null &&
          adminEmailSet.has(user.email.trim().toLowerCase()) &&
          (user.role !== "admin" || user.status === "waitlisted");
        const needsOpenPromote = openSignups && user !== null && user.status === "waitlisted";

        if (!user || needsAdminPromote || needsOpenPromote) {
          let email: string | null = user?.email ?? null;
          let displayName: string | null = user?.displayName ?? null;
          let preApproved = false;
          if (!user) {
            try {
              const profile = await clerk.users.getUser(sub);
              email = profile.primaryEmailAddress?.emailAddress ?? profile.emailAddresses[0]?.emailAddress ?? null;
              displayName = [profile.firstName, profile.lastName].filter(Boolean).join(" ") || null;
              preApproved = isPreApproved(profile.publicMetadata);
            } catch {
              // Profile fetch failing shouldn't kill auth; proceed with what the token proves.
            }
          }
          user = await users.ensureUser({ clerkUserId: sub, email, displayName }, { adminEmails, openSignups, preApproved });
        }

        const identity: AuthIdentity = {
          userId: user.id,
          clerkUserId: user.clerkUserId,
          email: user.email,
          role: user.role,
          status: user.status,
        };
        cacheIdentity(identityCache, sub, { identity }, CACHE_TTL_MS);
        return identity;
      })().finally(() => {
        identityInFlight.delete(sub);
      });
      identityInFlight.set(sub, pending);
    }

    const identity = await pending;
    return { actorId: sub, scopes: scopesFor(identity), identity, spaces: await resolveSpaces(identity) };
  };
}
