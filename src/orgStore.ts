import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import type { TroveScope } from "./auth.js";
import { UUID_PATTERN, type GraphStore } from "./graphCore.js";

const { Pool } = pg;

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "all",
  "mine",
  "team",
  "personal",
  "shared",
  "default",
  "admin",
]);

export const SPACE_KEY_ALLOWED_SCOPES = [
  "graph:read",
  "graph:write",
  "graph:export",
] as const;

export type SpaceKeyScope = (typeof SPACE_KEY_ALLOWED_SCOPES)[number];

const SPACE_KEY_ALLOWED_SCOPE_SET: ReadonlySet<string> = new Set(SPACE_KEY_ALLOWED_SCOPES);

export const DEFAULT_SPACE_KEY_SCOPES: readonly SpaceKeyScope[] = [
  "graph:read",
  "graph:write",
];

export type OrgStatus = "active" | "suspended";

export type OrgRecord = {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
  graphCount?: number;
};

export type GraphSpaceRecord = {
  id: string;
  tenantId: string;
  orgSlug: string;
  slug: string;
  name: string;
  status: OrgStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
  nodeCount?: number;
  sourceCount?: number;
  keyCount?: number;
};

export type SpaceKeyRecord = {
  id: string;
  tenantId: string;
  spaceId: string;
  orgSlug: string;
  graphSlug: string;
  name: string;
  keyPrefix: string;
  scopes: TroveScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type ResolvedGraphSpace = {
  spaceId: string;
  tenantId: string;
  orgSlug: string;
  graphSlug: string;
  status: OrgStatus;
  orgStatus: OrgStatus;
};

export type ResolvedPinnedKey = {
  keyId: string;
  name: string;
  scopes: TroveScope[];
  spaceId: string;
  tenantId: string;
  orgSlug: string;
  graphSlug: string;
  status: OrgStatus;
  orgStatus: OrgStatus;
};

export type PurgeSpaceFn = (spaceId: string) => Promise<{ storageUris: string[] }>;

export type CreateOrgInput = {
  slug: string;
  name: string;
  metadata?: Record<string, unknown>;
};

export type UpsertOrgInput = {
  name: string;
  metadata?: Record<string, unknown>;
};

export type UpdateOrgInput = {
  name?: string;
  metadata?: Record<string, unknown>;
  status?: OrgStatus;
};

export type CreateGraphInput = {
  slug: string;
  name?: string;
  metadata?: Record<string, unknown>;
};

export type UpsertGraphInput = {
  name?: string;
  metadata?: Record<string, unknown>;
};

export type UpdateGraphInput = {
  name?: string;
  metadata?: Record<string, unknown>;
  status?: OrgStatus;
};

export type CreateSpaceKeyInput = {
  name: string;
  scopes?: TroveScope[];
};

export type DeleteOrgResult = {
  deleted: boolean;
  purgedSpaces: number;
  storageUris: string[];
};

export type WipeGraphResult = {
  storageUris: string[];
};

export type DeleteGraphResult = {
  deleted: boolean;
  storageUris: string[];
};

export class OrgValidationError extends Error {
  readonly status = 400;
  readonly code = "invalid_input";

  constructor(message: string) {
    super(message);
    this.name = "OrgValidationError";
  }
}

export class OrgConflictError extends Error {
  readonly status = 409;
  readonly code = "conflict";

  constructor(message: string) {
    super(message);
    this.name = "OrgConflictError";
  }
}

export class OrgNotFoundError extends Error {
  readonly status = 404;
  readonly code = "not_found";

  constructor(message: string) {
    super(message);
    this.name = "OrgNotFoundError";
  }
}

export class SpaceSuspendedError extends Error {
  readonly status = 403;
  readonly code = "space_suspended";

  constructor(message = "This organization or graph space is suspended.") {
    super(message);
    this.name = "SpaceSuspendedError";
  }
}

export function validateSlug(raw: string, label = "slug"): string {
  if (typeof raw !== "string" || !SLUG_PATTERN.test(raw)) {
    throw new OrgValidationError(
      `Invalid ${label}: must be 1–64 lowercase alphanumeric characters (dots, underscores, and hyphens allowed in the middle).`,
    );
  }
  if (RESERVED_SLUGS.has(raw)) {
    throw new OrgValidationError(`Invalid ${label}: "${raw}" is a reserved name.`);
  }
  return raw;
}

export function validateSpaceKeyScopes(scopes?: readonly string[]): SpaceKeyScope[] {
  const raw = scopes ?? DEFAULT_SPACE_KEY_SCOPES;
  const deduped: SpaceKeyScope[] = [];
  const seen = new Set<string>();
  for (const scope of raw) {
    if (!SPACE_KEY_ALLOWED_SCOPE_SET.has(scope)) {
      throw new OrgValidationError(
        `Invalid space key scope "${scope}". Allowed scopes: ${SPACE_KEY_ALLOWED_SCOPES.join(", ")}.`,
      );
    }
    if (!seen.has(scope)) {
      seen.add(scope);
      deduped.push(scope as SpaceKeyScope);
    }
  }
  if (deduped.length === 0) {
    throw new OrgValidationError("A space API key must include at least one scope.");
  }
  return deduped;
}

export function generateSpaceApiKey(): { key: string; prefix: string; hash: string } {
  const key = `trove_${randomBytes(24).toString("base64url")}`;
  return { key, prefix: key.slice(0, 12), hash: sha256(key) };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeName(name: string, label = "name", maxLen = 200): string {
  if (typeof name !== "string") {
    throw new OrgValidationError(`${label} must be a non-empty string.`);
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    throw new OrgValidationError(`${label} must be between 1 and ${maxLen} characters.`);
  }
  return trimmed;
}

function normalizeMetadata(metadata: unknown): Record<string, unknown> {
  if (metadata === undefined) return {};
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    throw new OrgValidationError("metadata must be a JSON object.");
  }
  return { ...(metadata as Record<string, unknown>) };
}

function normalizeStatus(status: unknown): OrgStatus {
  if (status === "active" || status === "suspended") return status;
  throw new OrgValidationError(`Invalid status "${String(status)}". Expected "active" or "suspended".`);
}

function isPgUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "23505";
}

function asMetadataObject(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function parseRef(spaceRef: string, orgRef?: string):
  | { kind: "slugs"; orgSlug: string; graphSlug: string }
  | { kind: "uuid"; spaceId: string; orgSlug?: string }
  | null {
  const trimmedSpace = typeof spaceRef === "string" ? spaceRef.trim() : "";
  const trimmedOrg = typeof orgRef === "string" && orgRef.trim().length > 0 ? orgRef.trim() : undefined;
  if (!trimmedSpace) return null;

  if (trimmedSpace.includes("/")) {
    const parts = trimmedSpace.split("/");
    if (parts.length !== 2) return null;
    const [orgPart, graphPart] = parts;
    if (!orgPart || !graphPart) return null;
    if (trimmedOrg && trimmedOrg !== orgPart) return null;
    return { kind: "slugs", orgSlug: orgPart, graphSlug: graphPart };
  }

  if (UUID_PATTERN.test(trimmedSpace)) {
    return trimmedOrg ? { kind: "uuid", spaceId: trimmedSpace, orgSlug: trimmedOrg } : { kind: "uuid", spaceId: trimmedSpace };
  }

  if (trimmedOrg) {
    return { kind: "slugs", orgSlug: trimmedOrg, graphSlug: trimmedSpace };
  }

  return null;
}

export interface OrgStore {
  createOrg(input: CreateOrgInput): Promise<OrgRecord>;
  upsertOrg(slug: string, input: UpsertOrgInput): Promise<{ org: OrgRecord; created: boolean }>;
  listOrgs(): Promise<OrgRecord[]>;
  getOrg(orgSlug: string): Promise<{ org: OrgRecord; graphs: GraphSpaceRecord[] } | null>;
  updateOrg(orgSlug: string, input: UpdateOrgInput): Promise<OrgRecord | null>;
  deleteOrg(orgSlug: string, purgeSpace: PurgeSpaceFn): Promise<DeleteOrgResult>;

  createGraph(orgSlug: string, input: CreateGraphInput): Promise<GraphSpaceRecord>;
  upsertGraph(
    orgSlug: string,
    graphSlug: string,
    input?: UpsertGraphInput,
  ): Promise<{ graph: GraphSpaceRecord; created: boolean }>;
  listGraphs(orgSlug: string): Promise<GraphSpaceRecord[]>;
  getGraph(orgSlug: string, graphSlug: string): Promise<GraphSpaceRecord | null>;
  updateGraph(orgSlug: string, graphSlug: string, input: UpdateGraphInput): Promise<GraphSpaceRecord | null>;
  wipeGraph(orgSlug: string, graphSlug: string, purgeSpace: PurgeSpaceFn): Promise<WipeGraphResult>;
  deleteGraph(orgSlug: string, graphSlug: string, purgeSpace: PurgeSpaceFn): Promise<DeleteGraphResult>;

  resolveGraphRef(spaceRef: string, orgRef?: string): Promise<ResolvedGraphSpace | null>;

  createSpaceKey(
    orgSlug: string,
    graphSlug: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }>;
  listSpaceKeys(orgSlug: string, graphSlug: string): Promise<SpaceKeyRecord[]>;
  revokeSpaceKey(orgSlug: string, graphSlug: string, keyId: string): Promise<boolean>;
  resolvePinnedKey(rawKey: string): Promise<ResolvedPinnedKey | null>;

  close?(): Promise<void>;
}

const PINNED_KEY_CACHE_TTL_MS = 15_000;
const PINNED_KEY_MISS_TTL_MS = 5_000;
const PINNED_KEY_CACHE_CAP = 1_000;

function setBoundedCache<T>(
  cache: Map<string, { value: T; expires: number }>,
  key: string,
  value: T,
  ttlMs: number,
  cap = PINNED_KEY_CACHE_CAP,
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

function mapOrgRow(row: Record<string, unknown>, includeGraphCount = false): OrgRecord {
  const record: OrgRecord = {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    status: (row.status === "suspended" ? "suspended" : "active") as OrgStatus,
    metadata: asMetadataObject(row.metadata),
    createdAt: new Date(row.created_at as string).toISOString(),
  };
  if (includeGraphCount || row.graph_count !== undefined) {
    record.graphCount = Number(row.graph_count ?? 0);
  }
  return record;
}

function mapGraphRow(row: Record<string, unknown>, includeCounts = false): GraphSpaceRecord {
  const slug = String(row.slug);
  const record: GraphSpaceRecord = {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    orgSlug: String(row.org_slug),
    slug,
    name: row.name == null ? slug : String(row.name),
    status: (row.status === "suspended" ? "suspended" : "active") as OrgStatus,
    metadata: asMetadataObject(row.metadata),
    createdAt: new Date(row.created_at as string).toISOString(),
  };
  if (includeCounts || row.node_count !== undefined) {
    record.nodeCount = Number(row.node_count ?? 0);
    record.sourceCount = Number(row.source_count ?? 0);
    record.keyCount = Number(row.key_count ?? 0);
  }
  return record;
}

function mapSpaceKeyRow(row: Record<string, unknown>): SpaceKeyRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    spaceId: String(row.space_id),
    orgSlug: String(row.org_slug),
    graphSlug: String(row.graph_slug),
    name: String(row.name),
    keyPrefix: String(row.key_prefix),
    scopes: (Array.isArray(row.scopes) ? row.scopes : []) as TroveScope[],
    createdAt: new Date(row.created_at as string).toISOString(),
    lastUsedAt: row.last_used_at == null ? null : new Date(row.last_used_at as string).toISOString(),
    revokedAt: row.revoked_at == null ? null : new Date(row.revoked_at as string).toISOString(),
  };
}

export class PgOrgStore implements OrgStore {
  private pool: pg.Pool;
  private ownsPool: boolean;
  private pinnedKeyCache = new Map<string, { value: ResolvedPinnedKey | null; expires: number }>();
  private pinnedKeyInFlight = new Map<string, Promise<ResolvedPinnedKey | null>>();

  constructor(options: { connectionString: string; pool?: pg.Pool } | { pool: pg.Pool; connectionString?: string }) {
    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else {
      this.pool = new Pool({
        connectionString: options.connectionString,
        max: 4,
        keepAlive: true,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
      });
      this.ownsPool = true;
      this.pool.on("error", (error) => {
        console.error("[pg-org-pool] idle client error:", error.message);
      });
    }
  }

  private invalidateKeysForTenant(tenantId: string): void {
    for (const [hash, entry] of this.pinnedKeyCache) {
      if (entry.value?.tenantId === tenantId) this.pinnedKeyCache.delete(hash);
    }
  }

  private invalidateKeysForSpace(spaceId: string): void {
    for (const [hash, entry] of this.pinnedKeyCache) {
      if (entry.value?.spaceId === spaceId) this.pinnedKeyCache.delete(hash);
    }
  }

  private async findTenantBySlug(orgSlug: string): Promise<{ id: string; slug: string; status: OrgStatus } | null> {
    const result = await this.pool.query(
      "select id, slug, status from tenant where slug = $1",
      [orgSlug],
    );
    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    return {
      id: String(row.id),
      slug: String(row.slug),
      status: (row.status === "suspended" ? "suspended" : "active") as OrgStatus,
    };
  }

  private async findGraphSpace(
    orgSlug: string,
    graphSlug: string,
  ): Promise<{ id: string; tenantId: string; orgSlug: string; slug: string } | null> {
    const result = await this.pool.query(
      `select s.id, s.tenant_id, t.slug as org_slug, s.slug
       from space s
       join tenant t on t.id = s.tenant_id
       where t.slug = $1 and s.slug = $2 and s.kind = 'graph'`,
      [orgSlug, graphSlug],
    );
    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      orgSlug: String(row.org_slug),
      slug: String(row.slug),
    };
  }

  async createOrg(input: CreateOrgInput): Promise<OrgRecord> {
    const slug = validateSlug(input.slug, "org slug");
    const name = normalizeName(input.name, "org name");
    const metadata = normalizeMetadata(input.metadata);
    try {
      const result = await this.pool.query(
        `insert into tenant (slug, name, metadata, status)
         values ($1, $2, $3::jsonb, 'active')
         returning id, slug, name, status, metadata, created_at`,
        [slug, name, JSON.stringify(metadata)],
      );
      return { ...mapOrgRow(result.rows[0]), graphCount: 0 };
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new OrgConflictError(`Organization "${slug}" already exists.`);
      }
      throw error;
    }
  }

  async upsertOrg(slugRaw: string, input: UpsertOrgInput): Promise<{ org: OrgRecord; created: boolean }> {
    const slug = validateSlug(slugRaw, "org slug");
    const name = normalizeName(input.name, "org name");
    const hasMetadata = input.metadata !== undefined;
    const metadata = normalizeMetadata(input.metadata);

    const result = await this.pool.query(
      `insert into tenant (slug, name, metadata, status)
       values ($1, $2, $3::jsonb, 'active')
       on conflict (slug) where slug is not null do update
         set name = excluded.name,
             metadata = case when $4 then excluded.metadata else tenant.metadata end
       returning id, slug, name, status, metadata, created_at, (xmax = 0) as inserted,
         (select count(*)::int from space s where s.tenant_id = tenant.id and s.kind = 'graph') as graph_count`,
      [slug, name, JSON.stringify(metadata), hasMetadata],
    );
    const row = result.rows[0];
    return {
      org: mapOrgRow(row, true),
      created: row.inserted === true,
    };
  }

  async listOrgs(): Promise<OrgRecord[]> {
    const result = await this.pool.query(
      `select t.id, t.slug, t.name, t.status, t.metadata, t.created_at,
              count(s.id)::int as graph_count
       from tenant t
       left join space s on s.tenant_id = t.id and s.kind = 'graph'
       where t.slug is not null
       group by t.id
       order by t.created_at desc, t.slug asc`,
    );
    return result.rows.map((row) => mapOrgRow(row, true));
  }

  async getOrg(orgSlug: string): Promise<{ org: OrgRecord; graphs: GraphSpaceRecord[] } | null> {
    const orgResult = await this.pool.query(
      `select id, slug, name, status, metadata, created_at
       from tenant
       where slug = $1`,
      [orgSlug],
    );
    if (orgResult.rowCount === 0) return null;
    const graphs = await this.listGraphs(orgSlug);
    const org = { ...mapOrgRow(orgResult.rows[0]), graphCount: graphs.length };
    return { org, graphs };
  }

  async updateOrg(orgSlug: string, input: UpdateOrgInput): Promise<OrgRecord | null> {
    const sets: string[] = [];
    const values: unknown[] = [orgSlug];

    if (input.name !== undefined) {
      values.push(normalizeName(input.name, "org name"));
      sets.push(`name = $${values.length}`);
    }
    if (input.metadata !== undefined) {
      values.push(JSON.stringify(normalizeMetadata(input.metadata)));
      sets.push(`metadata = $${values.length}::jsonb`);
    }
    if (input.status !== undefined) {
      values.push(normalizeStatus(input.status));
      sets.push(`status = $${values.length}`);
    }

    if (sets.length === 0) {
      const result = await this.pool.query(
        `select t.id, t.slug, t.name, t.status, t.metadata, t.created_at,
                (select count(*)::int from space s where s.tenant_id = t.id and s.kind = 'graph') as graph_count
         from tenant t
         where t.slug = $1`,
        [orgSlug],
      );
      return result.rowCount === 0 ? null : mapOrgRow(result.rows[0], true);
    }

    const result = await this.pool.query(
      `update tenant
       set ${sets.join(", ")}
       where slug = $1
       returning id, slug, name, status, metadata, created_at,
         (select count(*)::int from space s where s.tenant_id = tenant.id and s.kind = 'graph') as graph_count`,
      values,
    );
    if (result.rowCount === 0) return null;
    const org = mapOrgRow(result.rows[0], true);
    this.invalidateKeysForTenant(org.id);
    return org;
  }

  async deleteOrg(orgSlug: string, purgeSpace: PurgeSpaceFn): Promise<DeleteOrgResult> {
    const tenant = await this.findTenantBySlug(orgSlug);
    if (!tenant) return { deleted: false, purgedSpaces: 0, storageUris: [] };

    const spacesResult = await this.pool.query(
      "select id from space where tenant_id = $1::uuid",
      [tenant.id],
    );
    const spaceIds = spacesResult.rows.map((row) => String(row.id));

    const storageUriSet = new Set<string>();
    for (const spaceId of spaceIds) {
      const { storageUris } = await purgeSpace(spaceId);
      for (const uri of storageUris) storageUriSet.add(uri);
    }

    this.invalidateKeysForTenant(tenant.id);
    await this.pool.query("delete from user_api_key where tenant_id = $1::uuid", [tenant.id]);
    const del = await this.pool.query("delete from tenant where id = $1::uuid", [tenant.id]);
    return {
      deleted: (del.rowCount ?? 0) > 0,
      purgedSpaces: spaceIds.length,
      storageUris: [...storageUriSet],
    };
  }

  async createGraph(orgSlug: string, input: CreateGraphInput): Promise<GraphSpaceRecord> {
    const slug = validateSlug(input.slug, "graph slug");
    const name = input.name !== undefined ? normalizeName(input.name, "graph name") : slug;
    const metadata = normalizeMetadata(input.metadata);

    const tenant = await this.findTenantBySlug(orgSlug);
    if (!tenant) {
      throw new OrgNotFoundError(`Organization "${orgSlug}" not found.`);
    }

    try {
      const result = await this.pool.query(
        `insert into space (tenant_id, kind, slug, name, metadata, status)
         values ($1::uuid, 'graph', $2, $3, $4::jsonb, 'active')
         returning id, tenant_id, slug, name, status, metadata, created_at`,
        [tenant.id, slug, name, JSON.stringify(metadata)],
      );
      return {
        ...mapGraphRow({ ...result.rows[0], org_slug: tenant.slug }),
        nodeCount: 0,
        sourceCount: 0,
        keyCount: 0,
      };
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new OrgConflictError(`Graph "${orgSlug}/${slug}" already exists.`);
      }
      throw error;
    }
  }

  async upsertGraph(
    orgSlug: string,
    graphSlugRaw: string,
    input: UpsertGraphInput = {},
  ): Promise<{ graph: GraphSpaceRecord; created: boolean }> {
    const slug = validateSlug(graphSlugRaw, "graph slug");
    const hasName = input.name !== undefined;
    const name = hasName ? normalizeName(input.name as string, "graph name") : slug;
    const hasMetadata = input.metadata !== undefined;
    const metadata = normalizeMetadata(input.metadata);

    const tenant = await this.findTenantBySlug(orgSlug);
    if (!tenant) {
      throw new OrgNotFoundError(`Organization "${orgSlug}" not found.`);
    }

    const result = await this.pool.query(
      `insert into space (tenant_id, kind, slug, name, metadata, status)
       values ($1::uuid, 'graph', $2, $3, $4::jsonb, 'active')
       on conflict (tenant_id, slug) where slug is not null do update
         set name = case when $5 then excluded.name else space.name end,
             metadata = case when $6 then excluded.metadata else space.metadata end
       returning id, tenant_id, slug, name, status, metadata, created_at, (xmax = 0) as inserted,
         (select count(*)::int from node n where n.owner_id = space.id and n.deleted_at is null) as node_count,
         (select count(*)::int from source src where src.owner_id = space.id) as source_count,
         (select count(*)::int from user_api_key k where k.space_id = space.id and k.revoked_at is null) as key_count`,
      [tenant.id, slug, name, JSON.stringify(metadata), hasName, hasMetadata],
    );
    const row = result.rows[0];
    return {
      graph: mapGraphRow({ ...row, org_slug: tenant.slug }, true),
      created: row.inserted === true,
    };
  }

  async listGraphs(orgSlug: string): Promise<GraphSpaceRecord[]> {
    const tenant = await this.findTenantBySlug(orgSlug);
    if (!tenant) {
      throw new OrgNotFoundError(`Organization "${orgSlug}" not found.`);
    }

    const result = await this.pool.query(
      `select s.id, s.tenant_id, $2::text as org_slug, s.slug, s.name, s.status, s.metadata, s.created_at,
              (select count(*)::int from node n where n.owner_id = s.id and n.deleted_at is null) as node_count,
              (select count(*)::int from source src where src.owner_id = s.id) as source_count,
              (select count(*)::int from user_api_key k where k.space_id = s.id and k.revoked_at is null) as key_count
       from space s
       where s.tenant_id = $1::uuid and s.kind = 'graph'
       order by s.created_at desc, s.slug asc`,
      [tenant.id, tenant.slug],
    );
    return result.rows.map((row) => mapGraphRow(row, true));
  }

  async getGraph(orgSlug: string, graphSlug: string): Promise<GraphSpaceRecord | null> {
    const result = await this.pool.query(
      `select s.id, s.tenant_id, t.slug as org_slug, s.slug, s.name, s.status, s.metadata, s.created_at,
              (select count(*)::int from node n where n.owner_id = s.id and n.deleted_at is null) as node_count,
              (select count(*)::int from source src where src.owner_id = s.id) as source_count,
              (select count(*)::int from user_api_key k where k.space_id = s.id and k.revoked_at is null) as key_count
       from space s
       join tenant t on t.id = s.tenant_id
       where t.slug = $1 and s.slug = $2 and s.kind = 'graph'`,
      [orgSlug, graphSlug],
    );
    if (result.rowCount === 0) return null;
    return mapGraphRow(result.rows[0], true);
  }

  async updateGraph(orgSlug: string, graphSlug: string, input: UpdateGraphInput): Promise<GraphSpaceRecord | null> {
    const existing = await this.findGraphSpace(orgSlug, graphSlug);
    if (!existing) return null;

    const sets: string[] = [];
    const values: unknown[] = [existing.id];

    if (input.name !== undefined) {
      values.push(normalizeName(input.name, "graph name"));
      sets.push(`name = $${values.length}`);
    }
    if (input.metadata !== undefined) {
      values.push(JSON.stringify(normalizeMetadata(input.metadata)));
      sets.push(`metadata = $${values.length}::jsonb`);
    }
    if (input.status !== undefined) {
      values.push(normalizeStatus(input.status));
      sets.push(`status = $${values.length}`);
    }

    if (sets.length === 0) {
      return this.getGraph(orgSlug, graphSlug);
    }

    const result = await this.pool.query(
      `update space
       set ${sets.join(", ")}
       where id = $1::uuid and kind = 'graph'
       returning id, tenant_id, slug, name, status, metadata, created_at,
         (select count(*)::int from node n where n.owner_id = space.id and n.deleted_at is null) as node_count,
         (select count(*)::int from source src where src.owner_id = space.id) as source_count,
         (select count(*)::int from user_api_key k where k.space_id = space.id and k.revoked_at is null) as key_count`,
      values,
    );
    if (result.rowCount === 0) return null;
    const graph = mapGraphRow({ ...result.rows[0], org_slug: existing.orgSlug }, true);
    this.invalidateKeysForSpace(graph.id);
    return graph;
  }

  async wipeGraph(orgSlug: string, graphSlug: string, purgeSpace: PurgeSpaceFn): Promise<WipeGraphResult> {
    const space = await this.findGraphSpace(orgSlug, graphSlug);
    if (!space) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    const { storageUris } = await purgeSpace(space.id);
    return { storageUris };
  }

  async deleteGraph(orgSlug: string, graphSlug: string, purgeSpace: PurgeSpaceFn): Promise<DeleteGraphResult> {
    const space = await this.findGraphSpace(orgSlug, graphSlug);
    if (!space) return { deleted: false, storageUris: [] };

    const { storageUris } = await purgeSpace(space.id);
    this.invalidateKeysForSpace(space.id);
    await this.pool.query("delete from user_api_key where space_id = $1::uuid", [space.id]);
    const del = await this.pool.query("delete from space where id = $1::uuid and kind = 'graph'", [space.id]);
    return {
      deleted: (del.rowCount ?? 0) > 0,
      storageUris,
    };
  }

  async resolveGraphRef(spaceRef: string, orgRef?: string): Promise<ResolvedGraphSpace | null> {
    const parsed = parseRef(spaceRef, orgRef);
    if (!parsed) return null;

    let result: pg.QueryResult;
    if (parsed.kind === "slugs") {
      result = await this.pool.query(
        `select s.id as space_id, s.tenant_id, t.slug as org_slug, s.slug as graph_slug,
                s.status as space_status, t.status as org_status
         from space s
         join tenant t on t.id = s.tenant_id
         where t.slug = $1 and s.slug = $2 and s.kind = 'graph'`,
        [parsed.orgSlug, parsed.graphSlug],
      );
    } else if (parsed.orgSlug) {
      result = await this.pool.query(
        `select s.id as space_id, s.tenant_id, coalesce(t.slug, '') as org_slug, coalesce(s.slug, '') as graph_slug,
                s.status as space_status, t.status as org_status
         from space s
         join tenant t on t.id = s.tenant_id
         where s.id = $1::uuid and t.slug = $2 and s.kind = 'graph'`,
        [parsed.spaceId, parsed.orgSlug],
      );
    } else {
      result = await this.pool.query(
        `select s.id as space_id, s.tenant_id, coalesce(t.slug, '') as org_slug, coalesce(s.slug, '') as graph_slug,
                s.status as space_status, t.status as org_status
         from space s
         join tenant t on t.id = s.tenant_id
         where s.id = $1::uuid and s.kind = 'graph'`,
        [parsed.spaceId],
      );
    }

    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    return {
      spaceId: String(row.space_id),
      tenantId: String(row.tenant_id),
      orgSlug: String(row.org_slug),
      graphSlug: String(row.graph_slug),
      status: (row.space_status === "suspended" ? "suspended" : "active") as OrgStatus,
      orgStatus: (row.org_status === "suspended" ? "suspended" : "active") as OrgStatus,
    };
  }

  async createSpaceKey(
    orgSlug: string,
    graphSlug: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }> {
    const space = await this.findGraphSpace(orgSlug, graphSlug);
    if (!space) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    const name = normalizeName(input.name, "key name", 128);
    const scopes = validateSpaceKeyScopes(input.scopes);
    const { key, prefix, hash } = generateSpaceApiKey();

    const result = await this.pool.query(
      `insert into user_api_key (user_id, tenant_id, space_id, name, key_prefix, key_hash, scopes, secret)
       values (null, $1::uuid, $2::uuid, $3, $4, $5, $6, null)
       returning id, tenant_id, space_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at`,
      [space.tenantId, space.id, name, prefix, hash, scopes],
    );
    this.pinnedKeyCache.delete(hash);
    const record = mapSpaceKeyRow({
      ...result.rows[0],
      org_slug: space.orgSlug,
      graph_slug: space.slug,
    });
    return { key, record };
  }

  async listSpaceKeys(orgSlug: string, graphSlug: string): Promise<SpaceKeyRecord[]> {
    const space = await this.findGraphSpace(orgSlug, graphSlug);
    if (!space) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    const result = await this.pool.query(
      `select id, tenant_id, space_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
       from user_api_key
       where space_id = $1::uuid
       order by created_at desc`,
      [space.id],
    );
    return result.rows.map((row) =>
      mapSpaceKeyRow({
        ...row,
        org_slug: space.orgSlug,
        graph_slug: space.slug,
      }),
    );
  }

  async revokeSpaceKey(orgSlug: string, graphSlug: string, keyId: string): Promise<boolean> {
    const space = await this.findGraphSpace(orgSlug, graphSlug);
    if (!space) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    if (!UUID_PATTERN.test(keyId)) return false;

    const result = await this.pool.query(
      `update user_api_key
       set revoked_at = now()
       where id = $1::uuid and space_id = $2::uuid and revoked_at is null
       returning key_hash`,
      [keyId, space.id],
    );
    if ((result.rowCount ?? 0) > 0) {
      const hash = result.rows[0]?.key_hash;
      if (hash) this.pinnedKeyCache.delete(String(hash));
      else this.invalidateKeysForSpace(space.id);
      return true;
    }
    return false;
  }

  async resolvePinnedKey(rawKey: string): Promise<ResolvedPinnedKey | null> {
    if (!rawKey.startsWith("trove_")) return null;
    const hash = sha256(rawKey);
    const touchLastUsed = (keyId: string) => {
      void this.pool
        .query(
          "update user_api_key set last_used_at = now() where id = $1::uuid and (last_used_at is null or last_used_at < now() - interval '5 minutes')",
          [keyId],
        )
        .catch(() => {});
    };

    const cached = this.pinnedKeyCache.get(hash);
    if (cached && cached.expires > Date.now()) {
      if (!cached.value) return null;
      touchLastUsed(cached.value.keyId);
      return { ...cached.value, scopes: [...cached.value.scopes] };
    }

    let promise = this.pinnedKeyInFlight.get(hash);
    if (!promise) {
      promise = (async (): Promise<ResolvedPinnedKey | null> => {
        const result = await this.pool.query(
          `select k.id as key_id,
                  k.name,
                  k.scopes,
                  k.space_id,
                  s.tenant_id,
                  coalesce(t.slug, '') as org_slug,
                  coalesce(s.slug, '') as graph_slug,
                  s.status as space_status,
                  t.status as org_status
           from user_api_key k
           join space s on s.id = k.space_id
           join tenant t on t.id = s.tenant_id
           where k.key_hash = $1
             and k.space_id is not null
             and k.revoked_at is null`,
          [hash],
        );
        if (result.rowCount === 0) {
          setBoundedCache(this.pinnedKeyCache, hash, null, PINNED_KEY_MISS_TTL_MS);
          return null;
        }
        const row = result.rows[0];
        const resolved: ResolvedPinnedKey = {
          keyId: String(row.key_id),
          name: String(row.name),
          scopes: (Array.isArray(row.scopes) ? row.scopes : []) as TroveScope[],
          spaceId: String(row.space_id),
          tenantId: String(row.tenant_id),
          orgSlug: String(row.org_slug),
          graphSlug: String(row.graph_slug),
          status: (row.space_status === "suspended" ? "suspended" : "active") as OrgStatus,
          orgStatus: (row.org_status === "suspended" ? "suspended" : "active") as OrgStatus,
        };
        setBoundedCache(this.pinnedKeyCache, hash, resolved, PINNED_KEY_CACHE_TTL_MS);
        return resolved;
      })().finally(() => {
        this.pinnedKeyInFlight.delete(hash);
      });
      this.pinnedKeyInFlight.set(hash, promise);
    }

    const resolved = await promise;
    if (!resolved) return null;
    touchLastUsed(resolved.keyId);
    return { ...resolved, scopes: [...resolved.scopes] };
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }
}

type StoredOrg = {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
};

type StoredGraph = {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  status: OrgStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
};

type StoredSpaceKey = {
  id: string;
  tenantId: string;
  spaceId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: TroveScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export class InMemoryOrgStore implements OrgStore {
  private orgsById = new Map<string, StoredOrg>();
  private orgIdBySlug = new Map<string, string>();
  private graphsById = new Map<string, StoredGraph>();
  private graphIdByKey = new Map<string, string>();
  private keysById = new Map<string, StoredSpaceKey>();
  private keyIdByHash = new Map<string, string>();
  private store?: GraphStore;

  constructor(options?: { store?: GraphStore }) {
    if (options?.store) this.store = options.store;
  }

  private graphCompositeKey(tenantId: string, slug: string): string {
    return `${tenantId}\0${slug}`;
  }

  private countGraphsForOrg(tenantId: string): number {
    let count = 0;
    for (const graph of this.graphsById.values()) {
      if (graph.tenantId === tenantId) count += 1;
    }
    return count;
  }

  private countActiveKeysForSpace(spaceId: string): number {
    let count = 0;
    for (const key of this.keysById.values()) {
      if (key.spaceId === spaceId && key.revokedAt === null) count += 1;
    }
    return count;
  }

  private async toGraphRecord(graph: StoredGraph, orgSlug: string): Promise<GraphSpaceRecord> {
    let nodeCount = 0;
    let sourceCount = 0;
    if (this.store) {
      const ctx = { ownerId: graph.id };
      const [snapshot, sources] = await Promise.all([
        this.store.exportGraph(ctx, { includeContent: false, includeViews: false }),
        this.store.sources({ limit: 100_000 }, ctx),
      ]);
      nodeCount = snapshot.nodes.length;
      sourceCount = sources.length;
    }
    return {
      id: graph.id,
      tenantId: graph.tenantId,
      orgSlug,
      slug: graph.slug,
      name: graph.name,
      status: graph.status,
      metadata: { ...graph.metadata },
      createdAt: graph.createdAt,
      nodeCount,
      sourceCount,
      keyCount: this.countActiveKeysForSpace(graph.id),
    };
  }

  private toOrgRecord(org: StoredOrg): OrgRecord {
    return {
      id: org.id,
      slug: org.slug,
      name: org.name,
      status: org.status,
      metadata: { ...org.metadata },
      createdAt: org.createdAt,
      graphCount: this.countGraphsForOrg(org.id),
    };
  }

  private toSpaceKeyRecord(key: StoredSpaceKey, orgSlug: string, graphSlug: string): SpaceKeyRecord {
    return {
      id: key.id,
      tenantId: key.tenantId,
      spaceId: key.spaceId,
      orgSlug,
      graphSlug,
      name: key.name,
      keyPrefix: key.keyPrefix,
      scopes: [...key.scopes],
      createdAt: key.createdAt,
      lastUsedAt: key.lastUsedAt,
      revokedAt: key.revokedAt,
    };
  }

  private requireOrg(orgSlug: string): StoredOrg {
    const id = this.orgIdBySlug.get(orgSlug);
    const org = id ? this.orgsById.get(id) : undefined;
    if (!org) throw new OrgNotFoundError(`Organization "${orgSlug}" not found.`);
    return org;
  }

  private findGraph(orgSlug: string, graphSlug: string): { org: StoredOrg; graph: StoredGraph } | null {
    const orgId = this.orgIdBySlug.get(orgSlug);
    if (!orgId) return null;
    const org = this.orgsById.get(orgId);
    if (!org) return null;
    const graphId = this.graphIdByKey.get(this.graphCompositeKey(org.id, graphSlug));
    if (!graphId) return null;
    const graph = this.graphsById.get(graphId);
    if (!graph) return null;
    return { org, graph };
  }

  async createOrg(input: CreateOrgInput): Promise<OrgRecord> {
    const slug = validateSlug(input.slug, "org slug");
    const name = normalizeName(input.name, "org name");
    const metadata = normalizeMetadata(input.metadata);
    if (this.orgIdBySlug.has(slug)) {
      throw new OrgConflictError(`Organization "${slug}" already exists.`);
    }
    const org: StoredOrg = {
      id: randomUUID(),
      slug,
      name,
      status: "active",
      metadata,
      createdAt: new Date().toISOString(),
    };
    this.orgsById.set(org.id, org);
    this.orgIdBySlug.set(slug, org.id);
    return this.toOrgRecord(org);
  }

  async upsertOrg(slugRaw: string, input: UpsertOrgInput): Promise<{ org: OrgRecord; created: boolean }> {
    const slug = validateSlug(slugRaw, "org slug");
    const name = normalizeName(input.name, "org name");
    const hasMetadata = input.metadata !== undefined;
    const metadata = normalizeMetadata(input.metadata);

    const existingId = this.orgIdBySlug.get(slug);
    if (existingId) {
      const existing = this.orgsById.get(existingId)!;
      existing.name = name;
      if (hasMetadata) existing.metadata = metadata;
      return { org: this.toOrgRecord(existing), created: false };
    }

    const org: StoredOrg = {
      id: randomUUID(),
      slug,
      name,
      status: "active",
      metadata,
      createdAt: new Date().toISOString(),
    };
    this.orgsById.set(org.id, org);
    this.orgIdBySlug.set(slug, org.id);
    return { org: this.toOrgRecord(org), created: true };
  }

  async listOrgs(): Promise<OrgRecord[]> {
    return [...this.orgsById.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.slug.localeCompare(right.slug))
      .map((org) => this.toOrgRecord(org));
  }

  async getOrg(orgSlug: string): Promise<{ org: OrgRecord; graphs: GraphSpaceRecord[] } | null> {
    const orgId = this.orgIdBySlug.get(orgSlug);
    if (!orgId) return null;
    const org = this.orgsById.get(orgId);
    if (!org) return null;
    const graphs = await this.listGraphs(orgSlug);
    return { org: { ...this.toOrgRecord(org), graphCount: graphs.length }, graphs };
  }

  async updateOrg(orgSlug: string, input: UpdateOrgInput): Promise<OrgRecord | null> {
    const orgId = this.orgIdBySlug.get(orgSlug);
    if (!orgId) return null;
    const org = this.orgsById.get(orgId);
    if (!org) return null;

    if (input.name !== undefined) org.name = normalizeName(input.name, "org name");
    if (input.metadata !== undefined) org.metadata = normalizeMetadata(input.metadata);
    if (input.status !== undefined) org.status = normalizeStatus(input.status);
    return this.toOrgRecord(org);
  }

  async deleteOrg(orgSlug: string, purgeSpace: PurgeSpaceFn): Promise<DeleteOrgResult> {
    const orgId = this.orgIdBySlug.get(orgSlug);
    if (!orgId) return { deleted: false, purgedSpaces: 0, storageUris: [] };
    const org = this.orgsById.get(orgId);
    if (!org) return { deleted: false, purgedSpaces: 0, storageUris: [] };

    const orgGraphs = [...this.graphsById.values()].filter((g) => g.tenantId === org.id);
    const storageUriSet = new Set<string>();
    for (const graph of orgGraphs) {
      const { storageUris } = await purgeSpace(graph.id);
      for (const uri of storageUris) storageUriSet.add(uri);
      this.graphsById.delete(graph.id);
      this.graphIdByKey.delete(this.graphCompositeKey(org.id, graph.slug));
    }

    for (const [keyId, key] of this.keysById) {
      if (key.tenantId === org.id) {
        this.keysById.delete(keyId);
        this.keyIdByHash.delete(key.keyHash);
      }
    }

    this.orgsById.delete(org.id);
    this.orgIdBySlug.delete(org.slug);
    return {
      deleted: true,
      purgedSpaces: orgGraphs.length,
      storageUris: [...storageUriSet],
    };
  }

  async createGraph(orgSlug: string, input: CreateGraphInput): Promise<GraphSpaceRecord> {
    const slug = validateSlug(input.slug, "graph slug");
    const name = input.name !== undefined ? normalizeName(input.name, "graph name") : slug;
    const metadata = normalizeMetadata(input.metadata);
    const org = this.requireOrg(orgSlug);

    const compositeKey = this.graphCompositeKey(org.id, slug);
    if (this.graphIdByKey.has(compositeKey)) {
      throw new OrgConflictError(`Graph "${orgSlug}/${slug}" already exists.`);
    }

    const graph: StoredGraph = {
      id: randomUUID(),
      tenantId: org.id,
      slug,
      name,
      status: "active",
      metadata,
      createdAt: new Date().toISOString(),
    };
    this.graphsById.set(graph.id, graph);
    this.graphIdByKey.set(compositeKey, graph.id);
    return this.toGraphRecord(graph, org.slug);
  }

  async upsertGraph(
    orgSlug: string,
    graphSlugRaw: string,
    input: UpsertGraphInput = {},
  ): Promise<{ graph: GraphSpaceRecord; created: boolean }> {
    const slug = validateSlug(graphSlugRaw, "graph slug");
    const hasName = input.name !== undefined;
    const name = hasName ? normalizeName(input.name as string, "graph name") : slug;
    const hasMetadata = input.metadata !== undefined;
    const metadata = normalizeMetadata(input.metadata);
    const org = this.requireOrg(orgSlug);

    const compositeKey = this.graphCompositeKey(org.id, slug);
    const existingId = this.graphIdByKey.get(compositeKey);
    if (existingId) {
      const existing = this.graphsById.get(existingId)!;
      if (hasName) existing.name = name;
      if (hasMetadata) existing.metadata = metadata;
      return { graph: await this.toGraphRecord(existing, org.slug), created: false };
    }

    const graph: StoredGraph = {
      id: randomUUID(),
      tenantId: org.id,
      slug,
      name,
      status: "active",
      metadata,
      createdAt: new Date().toISOString(),
    };
    this.graphsById.set(graph.id, graph);
    this.graphIdByKey.set(compositeKey, graph.id);
    return { graph: await this.toGraphRecord(graph, org.slug), created: true };
  }

  async listGraphs(orgSlug: string): Promise<GraphSpaceRecord[]> {
    const org = this.requireOrg(orgSlug);
    const graphs = [...this.graphsById.values()]
      .filter((graph) => graph.tenantId === org.id)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.slug.localeCompare(right.slug));
    return Promise.all(graphs.map((graph) => this.toGraphRecord(graph, org.slug)));
  }

  async getGraph(orgSlug: string, graphSlug: string): Promise<GraphSpaceRecord | null> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) return null;
    return this.toGraphRecord(found.graph, found.org.slug);
  }

  async updateGraph(orgSlug: string, graphSlug: string, input: UpdateGraphInput): Promise<GraphSpaceRecord | null> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) return null;
    if (input.name !== undefined) found.graph.name = normalizeName(input.name, "graph name");
    if (input.metadata !== undefined) found.graph.metadata = normalizeMetadata(input.metadata);
    if (input.status !== undefined) found.graph.status = normalizeStatus(input.status);
    return this.toGraphRecord(found.graph, found.org.slug);
  }

  async wipeGraph(orgSlug: string, graphSlug: string, purgeSpace: PurgeSpaceFn): Promise<WipeGraphResult> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    const { storageUris } = await purgeSpace(found.graph.id);
    return { storageUris };
  }

  async deleteGraph(orgSlug: string, graphSlug: string, purgeSpace: PurgeSpaceFn): Promise<DeleteGraphResult> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) return { deleted: false, storageUris: [] };

    const { storageUris } = await purgeSpace(found.graph.id);
    for (const [keyId, key] of this.keysById) {
      if (key.spaceId === found.graph.id) {
        this.keysById.delete(keyId);
        this.keyIdByHash.delete(key.keyHash);
      }
    }
    this.graphsById.delete(found.graph.id);
    this.graphIdByKey.delete(this.graphCompositeKey(found.org.id, found.graph.slug));
    return { deleted: true, storageUris };
  }

  async resolveGraphRef(spaceRef: string, orgRef?: string): Promise<ResolvedGraphSpace | null> {
    const parsed = parseRef(spaceRef, orgRef);
    if (!parsed) return null;

    if (parsed.kind === "slugs") {
      const found = this.findGraph(parsed.orgSlug, parsed.graphSlug);
      if (!found) return null;
      return {
        spaceId: found.graph.id,
        tenantId: found.org.id,
        orgSlug: found.org.slug,
        graphSlug: found.graph.slug,
        status: found.graph.status,
        orgStatus: found.org.status,
      };
    }

    const graph = this.graphsById.get(parsed.spaceId);
    if (!graph) return null;
    const org = this.orgsById.get(graph.tenantId);
    if (!org) return null;
    if (parsed.orgSlug && org.slug !== parsed.orgSlug) return null;
    return {
      spaceId: graph.id,
      tenantId: org.id,
      orgSlug: org.slug,
      graphSlug: graph.slug,
      status: graph.status,
      orgStatus: org.status,
    };
  }

  async createSpaceKey(
    orgSlug: string,
    graphSlug: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    const name = normalizeName(input.name, "key name", 128);
    const scopes = validateSpaceKeyScopes(input.scopes);
    const { key, prefix, hash } = generateSpaceApiKey();

    const stored: StoredSpaceKey = {
      id: randomUUID(),
      tenantId: found.org.id,
      spaceId: found.graph.id,
      name,
      keyPrefix: prefix,
      keyHash: hash,
      scopes,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.keysById.set(stored.id, stored);
    this.keyIdByHash.set(hash, stored.id);
    return {
      key,
      record: this.toSpaceKeyRecord(stored, found.org.slug, found.graph.slug),
    };
  }

  async listSpaceKeys(orgSlug: string, graphSlug: string): Promise<SpaceKeyRecord[]> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    return [...this.keysById.values()]
      .filter((key) => key.spaceId === found.graph.id)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((key) => this.toSpaceKeyRecord(key, found.org.slug, found.graph.slug));
  }

  async revokeSpaceKey(orgSlug: string, graphSlug: string, keyId: string): Promise<boolean> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    const key = this.keysById.get(keyId);
    if (!key || key.spaceId !== found.graph.id || key.revokedAt !== null) return false;
    key.revokedAt = new Date().toISOString();
    return true;
  }

  async resolvePinnedKey(rawKey: string): Promise<ResolvedPinnedKey | null> {
    if (!rawKey.startsWith("trove_")) return null;
    const hash = sha256(rawKey);
    const keyId = this.keyIdByHash.get(hash);
    if (!keyId) return null;
    const key = this.keysById.get(keyId);
    if (!key || key.revokedAt !== null) return null;
    const graph = this.graphsById.get(key.spaceId);
    if (!graph) return null;
    const org = this.orgsById.get(graph.tenantId);
    if (!org) return null;
    key.lastUsedAt = new Date().toISOString();
    return {
      keyId: key.id,
      name: key.name,
      scopes: [...key.scopes],
      spaceId: graph.id,
      tenantId: org.id,
      orgSlug: org.slug,
      graphSlug: graph.slug,
      status: graph.status,
      orgStatus: org.status,
    };
  }
}
