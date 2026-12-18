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

export type NamespaceLevelRule = {
  key: string;
  regex?: string | undefined;
  allowedValues?: string[] | undefined;
};

export type NamespaceSchema = {
  levels: NamespaceLevelRule[];
  autoProvision?: boolean | undefined;
  inheritPolicy?: boolean | undefined;
};

export type SplitNamespacePath = {
  orgSlug: string;
  segments: string[];
  graphSlug: string;
  parentPath: string | null;
  ancestorPaths: string[];
};

export type EnsureNamespacePathOptions = {
  name?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
};

export type EnsureNamespacePathResult = {
  space: GraphSpaceRecord;
  created: boolean;
  ancestorsCreated: number;
};

export type DeleteNamespaceSubtreeResult = {
  deleted: number;
  purgedSpaces: string[];
  storageUris: string[];
};

export type ResolveGraphRefOptions = {
  autoProvision?: boolean | undefined;
};

export const MIN_NAMESPACE_SEGMENTS = 2;
export const MAX_NAMESPACE_SEGMENTS = 6;

export type OrgRecord = {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  metadata: Record<string, unknown>;
  namespaceSchema?: NamespaceSchema | null | undefined;
  createdAt: string;
  graphCount?: number;
};

export type GraphSpaceRecord = {
  id: string;
  tenantId: string;
  orgSlug: string;
  slug: string;
  namespacePath: string;
  parentSpaceId: string | null;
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
  namespacePath: string;
  name: string;
  keyPrefix: string;
  scopes: TroveScope[];
  readAncestors: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type ResolvedGraphSpace = {
  spaceId: string;
  tenantId: string;
  orgSlug: string;
  graphSlug: string;
  namespacePath: string;
  ancestorSpaceIds: string[];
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
  namespacePath: string;
  ancestorSpaceIds: string[];
  readAncestors: boolean;
  status: OrgStatus;
  orgStatus: OrgStatus;
};

export type PurgeSpaceFn = (spaceId: string) => Promise<{ storageUris: string[] }>;

export type CreateOrgInput = {
  slug: string;
  name: string;
  metadata?: Record<string, unknown>;
  namespaceSchema?: NamespaceSchema | null | undefined;
};

export type UpsertOrgInput = {
  name: string;
  metadata?: Record<string, unknown>;
  namespaceSchema?: NamespaceSchema | null | undefined;
};

export type UpdateOrgInput = {
  name?: string;
  metadata?: Record<string, unknown>;
  status?: OrgStatus;
  namespaceSchema?: NamespaceSchema | null | undefined;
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
  readAncestors?: boolean | undefined;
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

function validateNamespaceSubSegment(raw: string, label = "namespace segment"): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new OrgValidationError(`Invalid ${label}: segment must be a non-empty string.`);
  }
  if (raw === "." || raw === ".." || raw.includes("..")) {
    throw new OrgValidationError(`Invalid ${label}: path traversal is not allowed.`);
  }
  if (!SLUG_PATTERN.test(raw)) {
    throw new OrgValidationError(
      `Invalid ${label} "${raw}": must be 1–64 lowercase alphanumeric characters (dots, underscores, and hyphens allowed in the middle).`,
    );
  }
  return raw;
}

/**
 * Normalize a hierarchical namespace path into canonical `/<org>/<seg1>[/<seg2>...]/` form.
 * Accepts 2 to 6 slug segments (org root + 1 to 5 sub-segments) and rejects empty
 * segments, path traversal, invalid characters, and reserved root names.
 */
export function normalizeNamespacePath(raw: string): string {
  if (typeof raw !== "string") {
    throw new OrgValidationError("Namespace path must be a non-empty string.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new OrgValidationError("Namespace path must be a non-empty string.");
  }
  if (/[\s\\?#\0]/.test(trimmed)) {
    throw new OrgValidationError("Invalid namespace path: unexpected characters or whitespace.");
  }
  if (trimmed.includes("//")) {
    throw new OrgValidationError("Invalid namespace path: empty segments ('//') are not allowed.");
  }

  let body = trimmed;
  if (body.startsWith("/")) body = body.slice(1);
  if (body.endsWith("/")) body = body.slice(0, -1);
  if (body.length === 0) {
    throw new OrgValidationError("Namespace path must contain between 2 and 6 segments.");
  }

  const parts = body.split("/");
  if (parts.length < MIN_NAMESPACE_SEGMENTS || parts.length > MAX_NAMESPACE_SEGMENTS) {
    throw new OrgValidationError(
      `Namespace path must contain between ${MIN_NAMESPACE_SEGMENTS} and ${MAX_NAMESPACE_SEGMENTS} segments (got ${parts.length}).`,
    );
  }

  const root = parts[0]!;
  if (root === "." || root === ".." || root.includes("..")) {
    throw new OrgValidationError("Invalid namespace path: path traversal is not allowed.");
  }
  validateSlug(root, "org slug");

  for (let i = 1; i < parts.length; i += 1) {
    validateNamespaceSubSegment(parts[i]!, `namespace segment ${i}`);
  }

  return `/${parts.join("/")}/`;
}

/**
 * Split a canonical (or raw) namespace path into its org root, sub-segments,
 * relative graphSlug, immediate parent path, and nearest-parent-first ancestor paths.
 */
export function splitNamespacePath(normalized: string): SplitNamespacePath {
  const canonical = normalizeNamespacePath(normalized);
  const allParts = canonical.slice(1, -1).split("/");
  const orgSlug = allParts[0]!;
  const segments = allParts.slice(1);
  const graphSlug = segments.join("/");
  const ancestorPaths: string[] = [];
  for (let i = segments.length - 1; i >= 1; i -= 1) {
    ancestorPaths.push(`/${orgSlug}/${segments.slice(0, i).join("/")}/`);
  }
  const parentPath = ancestorPaths[0] ?? null;
  return {
    orgSlug,
    segments,
    graphSlug,
    parentPath,
    ancestorPaths,
  };
}

/**
 * Validate sub-org namespace segments (e.g. `["payments", "user-42"]`) against
 * an optional organization `NamespaceSchema`. Throws `OrgValidationError` if
 * segment count, allowed values, or level regex constraints fail.
 */
export function validateNamespaceSegments(
  segments: string[],
  schema?: NamespaceSchema | null,
): void {
  if (!Array.isArray(segments) || segments.length < 1 || segments.length > MAX_NAMESPACE_SEGMENTS - 1) {
    throw new OrgValidationError(
      `Namespace must have between 1 and ${MAX_NAMESPACE_SEGMENTS - 1} segments under the organization.`,
    );
  }
  for (let i = 0; i < segments.length; i += 1) {
    validateNamespaceSubSegment(segments[i]!, `namespace segment ${i + 1}`);
  }

  if (!schema || !Array.isArray(schema.levels) || schema.levels.length === 0) {
    return;
  }

  if (segments.length > schema.levels.length) {
    throw new OrgValidationError(
      `Namespace depth (${segments.length}) exceeds the organization's schema limit (${schema.levels.length}).`,
    );
  }

  for (let i = 0; i < segments.length; i += 1) {
    const rule = schema.levels[i]!;
    const value = segments[i]!;
    if (rule.allowedValues && rule.allowedValues.length > 0 && !rule.allowedValues.includes(value)) {
      throw new OrgValidationError(
        `Invalid namespace segment "${value}" for level "${rule.key}": allowed values are ${rule.allowedValues.join(", ")}.`,
      );
    }
    if (rule.regex !== undefined) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(rule.regex);
      } catch {
        throw new OrgValidationError(`Invalid regex pattern configured for namespace level "${rule.key}".`);
      }
      if (!pattern.test(value)) {
        throw new OrgValidationError(
          `Invalid namespace segment "${value}" for level "${rule.key}": does not match /${rule.regex}/.`,
        );
      }
    }
  }
}

export function normalizeNamespaceSchema(raw: unknown): NamespaceSchema | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new OrgValidationError("namespaceSchema must be a JSON object or null.");
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.levels)) {
    throw new OrgValidationError("namespaceSchema.levels must be an array.");
  }
  if (obj.levels.length > MAX_NAMESPACE_SEGMENTS - 1) {
    throw new OrgValidationError(
      `namespaceSchema.levels can define at most ${MAX_NAMESPACE_SEGMENTS - 1} levels.`,
    );
  }

  const levels: NamespaceLevelRule[] = [];
  for (let i = 0; i < obj.levels.length; i += 1) {
    const entry = obj.levels[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new OrgValidationError(`namespaceSchema.levels[${i}] must be an object.`);
    }
    const ruleObj = entry as Record<string, unknown>;
    const key = normalizeName(ruleObj.key as string, `namespaceSchema.levels[${i}].key`, 64);
    const rule: NamespaceLevelRule = { key };

    if (ruleObj.regex !== undefined) {
      if (typeof ruleObj.regex !== "string" || ruleObj.regex.length === 0 || ruleObj.regex.length > 256) {
        throw new OrgValidationError(
          `namespaceSchema.levels[${i}].regex must be a non-empty string up to 256 characters.`,
        );
      }
      try {
        // Validate regex syntax eagerly on write so bad patterns never land in tenant rows.
        new RegExp(ruleObj.regex);
      } catch {
        throw new OrgValidationError(
          `namespaceSchema.levels[${i}].regex is not a valid regular expression.`,
        );
      }
      rule.regex = ruleObj.regex;
    }

    if (ruleObj.allowedValues !== undefined) {
      if (!Array.isArray(ruleObj.allowedValues)) {
        throw new OrgValidationError(`namespaceSchema.levels[${i}].allowedValues must be an array of strings.`);
      }
      const allowedValues: string[] = [];
      for (const value of ruleObj.allowedValues) {
        if (typeof value !== "string" || value.length === 0) {
          throw new OrgValidationError(
            `namespaceSchema.levels[${i}].allowedValues entries must be non-empty strings.`,
          );
        }
        validateNamespaceSubSegment(value, `namespaceSchema.levels[${i}].allowedValues entry`);
        allowedValues.push(value);
      }
      rule.allowedValues = allowedValues;
    }

    levels.push(rule);
  }

  if (obj.autoProvision !== undefined && typeof obj.autoProvision !== "boolean") {
    throw new OrgValidationError("namespaceSchema.autoProvision must be a boolean.");
  }
  if (obj.inheritPolicy !== undefined && typeof obj.inheritPolicy !== "boolean") {
    throw new OrgValidationError("namespaceSchema.inheritPolicy must be a boolean.");
  }

  const schema: NamespaceSchema = { levels };
  if (obj.autoProvision !== undefined) schema.autoProvision = obj.autoProvision;
  if (obj.inheritPolicy !== undefined) schema.inheritPolicy = obj.inheritPolicy;
  return schema;
}

function asNamespaceSchema(value: unknown): NamespaceSchema | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.levels)) return null;
  const levels: NamespaceLevelRule[] = [];
  for (const item of obj.levels) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.key !== "string") continue;
    const rule: NamespaceLevelRule = { key: rec.key };
    if (typeof rec.regex === "string") rule.regex = rec.regex;
    if (Array.isArray(rec.allowedValues)) {
      rule.allowedValues = rec.allowedValues.filter((v): v is string => typeof v === "string");
    }
    levels.push(rule);
  }
  const schema: NamespaceSchema = { levels };
  if (typeof obj.autoProvision === "boolean") schema.autoProvision = obj.autoProvision;
  if (typeof obj.inheritPolicy === "boolean") schema.inheritPolicy = obj.inheritPolicy;
  return schema;
}

function cloneNamespaceSchema(schema: NamespaceSchema | null | undefined): NamespaceSchema | null {
  if (!schema) return null;
  return {
    levels: schema.levels.map((level) => ({
      key: level.key,
      ...(level.regex !== undefined ? { regex: level.regex } : {}),
      ...(level.allowedValues !== undefined ? { allowedValues: [...level.allowedValues] } : {}),
    })),
    ...(schema.autoProvision !== undefined ? { autoProvision: schema.autoProvision } : {}),
    ...(schema.inheritPolicy !== undefined ? { inheritPolicy: schema.inheritPolicy } : {}),
  };
}

function normalizeSubtreePrefix(orgSlug: string, prefixPath?: string, requireNonEmpty = false): string {
  const trimmed = typeof prefixPath === "string" ? prefixPath.trim() : "";
  if (!trimmed) {
    if (requireNonEmpty) {
      throw new OrgValidationError("Subtree prefixPath must be a non-empty string.");
    }
    return `/${orgSlug}/`;
  }
  if (/[\s\\?#\0]/.test(trimmed)) {
    throw new OrgValidationError("Invalid namespace prefix: unexpected characters or whitespace.");
  }
  if (trimmed.includes("//")) {
    throw new OrgValidationError("Invalid namespace prefix: empty segments ('//') are not allowed.");
  }
  let body = trimmed;
  if (body.startsWith("/")) body = body.slice(1);
  if (body.endsWith("/")) body = body.slice(0, -1);
  if (!body) {
    return `/${orgSlug}/`;
  }
  const parts = body.split("/");
  if (parts[0] === orgSlug) {
    if (parts.length === 1) return `/${orgSlug}/`;
    return normalizeNamespacePath(parts.join("/"));
  }
  return normalizeNamespacePath(`${orgSlug}/${parts.join("/")}`);
}

function escapeLikePrefix(prefix: string): string {
  return `${prefix.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
}

function namespaceDepth(namespacePath: string): number {
  return namespacePath.replace(/^\/|\/$/g, "").split("/").filter(Boolean).length;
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

type ParsedGraphRef =
  | { kind: "path"; namespacePath: string; orgSlug: string; graphSlug: string; segments: string[] }
  | { kind: "invalid_path"; orgSlug: string; error: OrgValidationError }
  | { kind: "uuid"; spaceId: string; orgSlug?: string };

function parseRef(spaceRef: string, orgRef?: string): ParsedGraphRef | null {
  const trimmedSpace = typeof spaceRef === "string" ? spaceRef.trim() : "";
  const trimmedOrg = typeof orgRef === "string" && orgRef.trim().length > 0 ? orgRef.trim() : undefined;
  if (!trimmedSpace) return null;

  if (UUID_PATTERN.test(trimmedSpace)) {
    return trimmedOrg
      ? { kind: "uuid", spaceId: trimmedSpace, orgSlug: trimmedOrg }
      : { kind: "uuid", spaceId: trimmedSpace };
  }

  if (trimmedSpace.includes("/")) {
    const withoutLeading = trimmedSpace.startsWith("/") ? trimmedSpace.slice(1) : trimmedSpace;
    const firstPart = withoutLeading.split("/")[0] ?? "";
    if (!firstPart) return null;
    if (trimmedOrg && trimmedOrg !== firstPart) return null;

    try {
      const canonical = normalizeNamespacePath(trimmedSpace);
      const split = splitNamespacePath(canonical);
      return {
        kind: "path",
        namespacePath: canonical,
        orgSlug: split.orgSlug,
        graphSlug: split.graphSlug,
        segments: split.segments,
      };
    } catch (error) {
      if (error instanceof OrgValidationError && SLUG_PATTERN.test(firstPart)) {
        return { kind: "invalid_path", orgSlug: firstPart, error };
      }
      return null;
    }
  }

  if (trimmedOrg) {
    try {
      const canonical = normalizeNamespacePath(`${trimmedOrg}/${trimmedSpace}`);
      const split = splitNamespacePath(canonical);
      return {
        kind: "path",
        namespacePath: canonical,
        orgSlug: split.orgSlug,
        graphSlug: split.graphSlug,
        segments: split.segments,
      };
    } catch (error) {
      if (error instanceof OrgValidationError && SLUG_PATTERN.test(trimmedOrg)) {
        return { kind: "invalid_path", orgSlug: trimmedOrg, error };
      }
      return null;
    }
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

  ensureNamespacePath(
    namespacePath: string,
    opts?: EnsureNamespacePathOptions,
  ): Promise<EnsureNamespacePathResult>;
  listNamespaceSubtree(orgSlug: string, prefixPath?: string): Promise<GraphSpaceRecord[]>;
  deleteNamespaceSubtree(
    orgSlug: string,
    prefixPath: string,
    purgeSpace: PurgeSpaceFn,
  ): Promise<DeleteNamespaceSubtreeResult>;

  resolveGraphRef(
    spaceRef: string,
    orgRef?: string,
    opts?: ResolveGraphRefOptions,
  ): Promise<ResolvedGraphSpace | null>;

  createSpaceKey(
    orgSlug: string,
    graphSlug: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }>;
  listSpaceKeys(orgSlug: string, graphSlug: string): Promise<SpaceKeyRecord[]>;
  revokeSpaceKey(orgSlug: string, graphSlug: string, keyId: string): Promise<boolean>;

  createNamespaceKey(
    namespacePath: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }>;
  listNamespaceKeys(namespacePath: string): Promise<SpaceKeyRecord[]>;
  revokeNamespaceKey(namespacePath: string, keyId: string): Promise<boolean>;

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
    namespaceSchema: asNamespaceSchema(row.namespace_schema),
    createdAt: new Date(row.created_at as string).toISOString(),
  };
  if (includeGraphCount || row.graph_count !== undefined) {
    record.graphCount = Number(row.graph_count ?? 0);
  }
  return record;
}

function mapGraphRow(row: Record<string, unknown>, includeCounts = false): GraphSpaceRecord {
  const orgSlug = String(row.org_slug);
  const slug = String(row.slug);
  const namespacePath =
    typeof row.namespace_path === "string" && row.namespace_path.length > 0
      ? row.namespace_path
      : `/${orgSlug}/${slug}/`;
  const record: GraphSpaceRecord = {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    orgSlug,
    slug,
    namespacePath,
    parentSpaceId: row.parent_space_id == null ? null : String(row.parent_space_id),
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
  const orgSlug = String(row.org_slug);
  const graphSlug = String(row.graph_slug);
  const namespacePath =
    typeof row.namespace_path === "string" && row.namespace_path.length > 0
      ? row.namespace_path
      : `/${orgSlug}/${graphSlug}/`;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    spaceId: String(row.space_id),
    orgSlug,
    graphSlug,
    namespacePath,
    name: String(row.name),
    keyPrefix: String(row.key_prefix),
    scopes: (Array.isArray(row.scopes) ? row.scopes : []) as TroveScope[],
    readAncestors: Boolean(row.read_ancestors),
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

  private invalidateKeysForSpaceAndDescendants(spaceId: string): void {
    for (const [hash, entry] of this.pinnedKeyCache) {
      if (entry.value?.spaceId === spaceId || entry.value?.ancestorSpaceIds.includes(spaceId)) {
        this.pinnedKeyCache.delete(hash);
      }
    }
  }

  private async findTenantBySlug(
    orgSlug: string,
  ): Promise<{ id: string; slug: string; status: OrgStatus; namespaceSchema: NamespaceSchema | null } | null> {
    const result = await this.pool.query(
      "select id, slug, status, namespace_schema from tenant where slug = $1",
      [orgSlug],
    );
    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    return {
      id: String(row.id),
      slug: String(row.slug),
      status: (row.status === "suspended" ? "suspended" : "active") as OrgStatus,
      namespaceSchema: asNamespaceSchema(row.namespace_schema),
    };
  }

  private async findGraphSpace(
    orgSlug: string,
    graphSlug: string,
  ): Promise<{
    id: string;
    tenantId: string;
    orgSlug: string;
    slug: string;
    namespacePath: string;
    parentSpaceId: string | null;
  } | null> {
    const result = await this.pool.query(
      `select s.id, s.tenant_id, t.slug as org_slug, s.slug, s.namespace_path, s.parent_space_id
       from space s
       join tenant t on t.id = s.tenant_id
       where t.slug = $1 and s.slug = $2 and s.kind = 'graph'`,
      [orgSlug, graphSlug],
    );
    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    const resolvedOrgSlug = String(row.org_slug);
    const resolvedSlug = String(row.slug);
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      orgSlug: resolvedOrgSlug,
      slug: resolvedSlug,
      namespacePath:
        typeof row.namespace_path === "string" && row.namespace_path.length > 0
          ? row.namespace_path
          : `/${resolvedOrgSlug}/${resolvedSlug}/`,
      parentSpaceId: row.parent_space_id == null ? null : String(row.parent_space_id),
    };
  }

  private async findSpaceByNamespacePath(
    canonicalPath: string,
  ): Promise<{
    id: string;
    tenantId: string;
    orgSlug: string;
    slug: string;
    namespacePath: string;
    parentSpaceId: string | null;
  } | null> {
    const result = await this.pool.query(
      `select s.id, s.tenant_id, t.slug as org_slug, s.slug, s.namespace_path, s.parent_space_id
       from space s
       join tenant t on t.id = s.tenant_id
       where s.namespace_path = $1 and s.kind = 'graph'`,
      [canonicalPath],
    );
    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    const resolvedOrgSlug = String(row.org_slug);
    const resolvedSlug = String(row.slug);
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      orgSlug: resolvedOrgSlug,
      slug: resolvedSlug,
      namespacePath:
        typeof row.namespace_path === "string" && row.namespace_path.length > 0
          ? row.namespace_path
          : canonicalPath,
      parentSpaceId: row.parent_space_id == null ? null : String(row.parent_space_id),
    };
  }

  private async resolveAncestorChain(
    spaceId: string,
  ): Promise<{ ancestorSpaceIds: string[]; anySuspended: boolean }> {
    const result = await this.pool.query(
      `with recursive ancestors as (
         select p.id, p.parent_space_id, p.status, 1 as depth
         from space s
         join space p on p.id = s.parent_space_id
         where s.id = $1::uuid
         union all
         select p.id, p.parent_space_id, p.status, a.depth + 1
         from ancestors a
         join space p on p.id = a.parent_space_id
         where a.depth < ${MAX_NAMESPACE_SEGMENTS}
       )
       select id, status
       from ancestors
       order by depth asc`,
      [spaceId],
    );
    const ancestorSpaceIds: string[] = [];
    let anySuspended = false;
    for (const row of result.rows) {
      if (row.status === "suspended") {
        anySuspended = true;
      } else {
        ancestorSpaceIds.push(String(row.id));
      }
    }
    return { ancestorSpaceIds, anySuspended };
  }

  private async getGraphById(spaceId: string, orgSlug: string): Promise<GraphSpaceRecord | null> {
    const result = await this.pool.query(
      `select s.id, s.tenant_id, $2::text as org_slug, s.slug, s.namespace_path, s.parent_space_id,
              s.name, s.status, s.metadata, s.created_at,
              (select count(*)::int from node n where n.owner_id = s.id and n.deleted_at is null) as node_count,
              (select count(*)::int from source src where src.owner_id = s.id) as source_count,
              (select count(*)::int from user_api_key k where k.space_id = s.id and k.revoked_at is null) as key_count
       from space s
       where s.id = $1::uuid and s.kind = 'graph'`,
      [spaceId, orgSlug],
    );
    if (result.rowCount === 0) return null;
    return mapGraphRow(result.rows[0], true);
  }

  async createOrg(input: CreateOrgInput): Promise<OrgRecord> {
    const slug = validateSlug(input.slug, "org slug");
    const name = normalizeName(input.name, "org name");
    const metadata = normalizeMetadata(input.metadata);
    const namespaceSchema = normalizeNamespaceSchema(input.namespaceSchema);
    try {
      const result = await this.pool.query(
        `insert into tenant (slug, name, metadata, namespace_schema, status)
         values ($1, $2, $3::jsonb, $4::jsonb, 'active')
         returning id, slug, name, status, metadata, namespace_schema, created_at`,
        [slug, name, JSON.stringify(metadata), namespaceSchema === null ? null : JSON.stringify(namespaceSchema)],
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
    const hasNamespaceSchema = input.namespaceSchema !== undefined;
    const namespaceSchema = hasNamespaceSchema ? normalizeNamespaceSchema(input.namespaceSchema) : null;

    const result = await this.pool.query(
      `insert into tenant (slug, name, metadata, namespace_schema, status)
       values ($1, $2, $3::jsonb, $5::jsonb, 'active')
       on conflict (slug) where slug is not null do update
         set name = excluded.name,
             metadata = case when $4 then excluded.metadata else tenant.metadata end,
             namespace_schema = case when $6 then excluded.namespace_schema else tenant.namespace_schema end
       returning id, slug, name, status, metadata, namespace_schema, created_at, (xmax = 0) as inserted,
         (select count(*)::int from space s where s.tenant_id = tenant.id and s.kind = 'graph') as graph_count`,
      [
        slug,
        name,
        JSON.stringify(metadata),
        hasMetadata,
        namespaceSchema === null ? null : JSON.stringify(namespaceSchema),
        hasNamespaceSchema,
      ],
    );
    const row = result.rows[0];
    return {
      org: mapOrgRow(row, true),
      created: row.inserted === true,
    };
  }

  async listOrgs(): Promise<OrgRecord[]> {
    const result = await this.pool.query(
      `select t.id, t.slug, t.name, t.status, t.metadata, t.namespace_schema, t.created_at,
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
      `select id, slug, name, status, metadata, namespace_schema, created_at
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
    if (input.namespaceSchema !== undefined) {
      const normalized = normalizeNamespaceSchema(input.namespaceSchema);
      values.push(normalized === null ? null : JSON.stringify(normalized));
      sets.push(`namespace_schema = $${values.length}::jsonb`);
    }

    if (sets.length === 0) {
      const result = await this.pool.query(
        `select t.id, t.slug, t.name, t.status, t.metadata, t.namespace_schema, t.created_at,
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
       returning id, slug, name, status, metadata, namespace_schema, created_at,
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
      `select id, namespace_path
       from space
       where tenant_id = $1::uuid`,
      [tenant.id],
    );
    const spaceRows = spacesResult.rows
      .map((row) => ({
        id: String(row.id),
        depth: typeof row.namespace_path === "string" ? namespaceDepth(row.namespace_path) : 0,
      }))
      .sort((left, right) => right.depth - left.depth);

    const storageUriSet = new Set<string>();
    for (const space of spaceRows) {
      const { storageUris } = await purgeSpace(space.id);
      for (const uri of storageUris) storageUriSet.add(uri);
    }

    this.invalidateKeysForTenant(tenant.id);
    await this.pool.query("delete from user_api_key where tenant_id = $1::uuid", [tenant.id]);
    const del = await this.pool.query("delete from tenant where id = $1::uuid", [tenant.id]);
    return {
      deleted: (del.rowCount ?? 0) > 0,
      purgedSpaces: spaceRows.length,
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
    const namespacePath = `/${tenant.slug}/${slug}/`;

    try {
      const result = await this.pool.query(
        `insert into space (tenant_id, kind, slug, namespace_path, parent_space_id, name, metadata, status)
         values ($1::uuid, 'graph', $2, $3, null, $4, $5::jsonb, 'active')
         returning id, tenant_id, slug, namespace_path, parent_space_id, name, status, metadata, created_at`,
        [tenant.id, slug, namespacePath, name, JSON.stringify(metadata)],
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
    const namespacePath = `/${tenant.slug}/${slug}/`;

    const result = await this.pool.query(
      `insert into space (tenant_id, kind, slug, namespace_path, parent_space_id, name, metadata, status)
       values ($1::uuid, 'graph', $2, $3, null, $4, $5::jsonb, 'active')
       on conflict (tenant_id, slug) where slug is not null do update
         set name = case when $6 then excluded.name else space.name end,
             metadata = case when $7 then excluded.metadata else space.metadata end,
             namespace_path = coalesce(space.namespace_path, excluded.namespace_path)
       returning id, tenant_id, slug, namespace_path, parent_space_id, name, status, metadata, created_at, (xmax = 0) as inserted,
         (select count(*)::int from node n where n.owner_id = space.id and n.deleted_at is null) as node_count,
         (select count(*)::int from source src where src.owner_id = space.id) as source_count,
         (select count(*)::int from user_api_key k where k.space_id = space.id and k.revoked_at is null) as key_count`,
      [tenant.id, slug, namespacePath, name, JSON.stringify(metadata), hasName, hasMetadata],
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
      `select s.id, s.tenant_id, $2::text as org_slug, s.slug, s.namespace_path, s.parent_space_id,
              s.name, s.status, s.metadata, s.created_at,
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
      `select s.id, s.tenant_id, t.slug as org_slug, s.slug, s.namespace_path, s.parent_space_id,
              s.name, s.status, s.metadata, s.created_at,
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
       returning id, tenant_id, slug, namespace_path, parent_space_id, name, status, metadata, created_at,
         (select count(*)::int from node n where n.owner_id = space.id and n.deleted_at is null) as node_count,
         (select count(*)::int from source src where src.owner_id = space.id) as source_count,
         (select count(*)::int from user_api_key k where k.space_id = space.id and k.revoked_at is null) as key_count`,
      values,
    );
    if (result.rowCount === 0) return null;
    const graph = mapGraphRow({ ...result.rows[0], org_slug: existing.orgSlug }, true);
    this.invalidateKeysForSpaceAndDescendants(graph.id);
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

    const subtree = await this.deleteNamespaceSubtree(space.orgSlug, space.namespacePath, purgeSpace);
    return {
      deleted: subtree.deleted > 0,
      storageUris: subtree.storageUris,
    };
  }

  async ensureNamespacePath(
    namespacePath: string,
    opts?: EnsureNamespacePathOptions,
  ): Promise<EnsureNamespacePathResult> {
    const canonical = normalizeNamespacePath(namespacePath);
    const { orgSlug, segments } = splitNamespacePath(canonical);
    const tenant = await this.findTenantBySlug(orgSlug);
    if (!tenant) {
      throw new OrgNotFoundError(`Organization "${orgSlug}" not found.`);
    }

    if (tenant.namespaceSchema) {
      validateNamespaceSegments(segments, tenant.namespaceSchema);
    }

    const leafNameOverride =
      opts?.name !== undefined ? normalizeName(opts.name, "graph name") : undefined;
    const leafMetadata = normalizeMetadata(opts?.metadata);

    let parentSpaceId: string | null = null;
    let leafSpaceId = "";
    let leafCreated = false;
    let ancestorsCreated = 0;

    for (let i = 0; i < segments.length; i += 1) {
      const isLeaf = i === segments.length - 1;
      const levelSegments = segments.slice(0, i + 1);
      const levelSlug = levelSegments.join("/");
      const levelPath = `/${tenant.slug}/${levelSlug}/`;
      const levelName = isLeaf && leafNameOverride !== undefined
        ? leafNameOverride
        : levelSegments[levelSegments.length - 1]!;
      const levelMetadata = isLeaf ? leafMetadata : {};

      let spaceId: string | null = null;
      let inserted = false;

      try {
        const ins: pg.QueryResult<{ id: string }> = await this.pool.query(
          `insert into space (tenant_id, kind, slug, namespace_path, parent_space_id, name, metadata, status)
           values ($1::uuid, 'graph', $2, $3, $4::uuid, $5, $6::jsonb, 'active')
           on conflict (namespace_path) where namespace_path is not null do nothing
           returning id`,
          [tenant.id, levelSlug, levelPath, parentSpaceId, levelName, JSON.stringify(levelMetadata)],
        );
        if ((ins.rowCount ?? 0) > 0 && ins.rows[0]) {
          spaceId = String(ins.rows[0].id);
          inserted = true;
        }
      } catch (error) {
        if (!isPgUniqueViolation(error)) throw error;
      }

      if (!spaceId) {
        const existing: pg.QueryResult<{ id: string; namespace_path: string | null }> = await this.pool.query(
          `select id, namespace_path
           from space
           where kind = 'graph'
             and (namespace_path = $1 or (tenant_id = $2::uuid and slug = $3))
           limit 1`,
          [levelPath, tenant.id, levelSlug],
        );
        if (existing.rowCount === 0 || !existing.rows[0]) {
          throw new OrgConflictError(`Unable to provision namespace "${levelPath}".`);
        }
        spaceId = String(existing.rows[0].id);
        if (existing.rows[0].namespace_path == null) {
          await this.pool.query(
            `update space
             set namespace_path = coalesce(namespace_path, $2),
                 parent_space_id = coalesce(parent_space_id, $3::uuid)
             where id = $1::uuid`,
            [spaceId, levelPath, parentSpaceId],
          );
        }
      }

      if (inserted) {
        if (isLeaf) leafCreated = true;
        else ancestorsCreated += 1;
      }
      parentSpaceId = spaceId;
      if (isLeaf) leafSpaceId = spaceId;
    }

    const space = await this.getGraphById(leafSpaceId, tenant.slug);
    if (!space) {
      throw new OrgNotFoundError(`Namespace "${canonical}" not found after provisioning.`);
    }
    return {
      space,
      created: leafCreated,
      ancestorsCreated,
    };
  }

  async listNamespaceSubtree(orgSlug: string, prefixPath?: string): Promise<GraphSpaceRecord[]> {
    const tenant = await this.findTenantBySlug(orgSlug);
    if (!tenant) {
      throw new OrgNotFoundError(`Organization "${orgSlug}" not found.`);
    }
    const prefix = normalizeSubtreePrefix(tenant.slug, prefixPath, false);
    const likePattern = escapeLikePrefix(prefix);

    const result = await this.pool.query(
      `select s.id, s.tenant_id, $2::text as org_slug, s.slug, s.namespace_path, s.parent_space_id,
              s.name, s.status, s.metadata, s.created_at,
              (select count(*)::int from node n where n.owner_id = s.id and n.deleted_at is null) as node_count,
              (select count(*)::int from source src where src.owner_id = s.id) as source_count,
              (select count(*)::int from user_api_key k where k.space_id = s.id and k.revoked_at is null) as key_count
       from space s
       where s.tenant_id = $1::uuid
         and s.kind = 'graph'
         and coalesce(s.namespace_path, '/' || $2::text || '/' || s.slug || '/') like $3 escape '\\'
       order by coalesce(s.namespace_path, '/' || $2::text || '/' || s.slug || '/') asc`,
      [tenant.id, tenant.slug, likePattern],
    );
    return result.rows.map((row) => mapGraphRow(row, true));
  }

  async deleteNamespaceSubtree(
    orgSlug: string,
    prefixPath: string,
    purgeSpace: PurgeSpaceFn,
  ): Promise<DeleteNamespaceSubtreeResult> {
    const tenant = await this.findTenantBySlug(orgSlug);
    if (!tenant) {
      return { deleted: 0, purgedSpaces: [], storageUris: [] };
    }
    const prefix = normalizeSubtreePrefix(tenant.slug, prefixPath, true);
    const likePattern = escapeLikePrefix(prefix);

    const spacesResult = await this.pool.query(
      `select s.id,
              coalesce(s.namespace_path, '/' || $2::text || '/' || s.slug || '/') as namespace_path
       from space s
       where s.tenant_id = $1::uuid
         and s.kind = 'graph'
         and coalesce(s.namespace_path, '/' || $2::text || '/' || s.slug || '/') like $3 escape '\\'`,
      [tenant.id, tenant.slug, likePattern],
    );

    const targets = spacesResult.rows
      .map((row) => ({
        id: String(row.id),
        namespacePath: String(row.namespace_path),
      }))
      .sort(
        (left, right) =>
          namespaceDepth(right.namespacePath) - namespaceDepth(left.namespacePath)
          || right.namespacePath.localeCompare(left.namespacePath),
      );

    const purgedSpaces: string[] = [];
    const storageUriSet = new Set<string>();
    let deleted = 0;

    for (const target of targets) {
      const { storageUris } = await purgeSpace(target.id);
      for (const uri of storageUris) storageUriSet.add(uri);
      purgedSpaces.push(target.id);

      this.invalidateKeysForSpaceAndDescendants(target.id);
      await this.pool.query("delete from user_api_key where space_id = $1::uuid", [target.id]);
      const del = await this.pool.query("delete from space where id = $1::uuid and kind = 'graph'", [target.id]);
      if ((del.rowCount ?? 0) > 0) deleted += 1;
    }

    return {
      deleted,
      purgedSpaces,
      storageUris: [...storageUriSet],
    };
  }

  async resolveGraphRef(
    spaceRef: string,
    orgRef?: string,
    opts?: ResolveGraphRefOptions,
  ): Promise<ResolvedGraphSpace | null> {
    const parsed = parseRef(spaceRef, orgRef);
    if (!parsed) return null;

    if (parsed.kind === "invalid_path") {
      if (opts?.autoProvision) {
        const tenant = await this.findTenantBySlug(parsed.orgSlug);
        if (tenant && tenant.status === "active" && tenant.namespaceSchema?.autoProvision === true) {
          throw parsed.error;
        }
      }
      return null;
    }

    const queryByPath = async (
      namespacePath: string,
      orgSlug: string,
      graphSlug: string,
    ): Promise<pg.QueryResult> =>
      this.pool.query(
        `select s.id as space_id, s.tenant_id, t.slug as org_slug, s.slug as graph_slug,
                s.namespace_path, s.status as space_status, t.status as org_status
         from space s
         join tenant t on t.id = s.tenant_id
         where s.kind = 'graph'
           and (s.namespace_path = $1 or (t.slug = $2 and s.slug = $3))
         limit 1`,
        [namespacePath, orgSlug, graphSlug],
      );

    let result: pg.QueryResult;
    if (parsed.kind === "path") {
      result = await queryByPath(parsed.namespacePath, parsed.orgSlug, parsed.graphSlug);
      if (result.rowCount === 0 && opts?.autoProvision) {
        const tenant = await this.findTenantBySlug(parsed.orgSlug);
        if (!tenant || tenant.status !== "active" || tenant.namespaceSchema?.autoProvision !== true) {
          return null;
        }
        validateNamespaceSegments(parsed.segments, tenant.namespaceSchema);

        const { ancestorPaths } = splitNamespacePath(parsed.namespacePath);
        if (ancestorPaths.length > 0) {
          const suspendedAncestors = await this.pool.query(
            `select id from space
             where tenant_id = $1::uuid
               and kind = 'graph'
               and namespace_path = any($2::text[])
               and status = 'suspended'
             limit 1`,
            [tenant.id, ancestorPaths],
          );
          if ((suspendedAncestors.rowCount ?? 0) > 0) {
            throw new SpaceSuspendedError(
              `Cannot provision "${parsed.namespacePath}" under a suspended ancestor namespace.`,
            );
          }
        }

        await this.ensureNamespacePath(parsed.namespacePath);
        result = await queryByPath(parsed.namespacePath, parsed.orgSlug, parsed.graphSlug);
      }
    } else if (parsed.orgSlug) {
      result = await this.pool.query(
        `select s.id as space_id, s.tenant_id, coalesce(t.slug, '') as org_slug, coalesce(s.slug, '') as graph_slug,
                s.namespace_path, s.status as space_status, t.status as org_status
         from space s
         join tenant t on t.id = s.tenant_id
         where s.id = $1::uuid and t.slug = $2 and s.kind = 'graph'`,
        [parsed.spaceId, parsed.orgSlug],
      );
    } else {
      result = await this.pool.query(
        `select s.id as space_id, s.tenant_id, coalesce(t.slug, '') as org_slug, coalesce(s.slug, '') as graph_slug,
                s.namespace_path, s.status as space_status, t.status as org_status
         from space s
         join tenant t on t.id = s.tenant_id
         where s.id = $1::uuid and s.kind = 'graph'`,
        [parsed.spaceId],
      );
    }

    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    const spaceId = String(row.space_id);
    const orgSlug = String(row.org_slug);
    const graphSlug = String(row.graph_slug);
    const namespacePath =
      typeof row.namespace_path === "string" && row.namespace_path.length > 0
        ? row.namespace_path
        : `/${orgSlug}/${graphSlug}/`;
    const { ancestorSpaceIds, anySuspended } = await this.resolveAncestorChain(spaceId);
    const effectiveSpaceStatus: OrgStatus =
      row.space_status === "suspended" || anySuspended ? "suspended" : "active";

    return {
      spaceId,
      tenantId: String(row.tenant_id),
      orgSlug,
      graphSlug,
      namespacePath,
      ancestorSpaceIds,
      status: effectiveSpaceStatus,
      orgStatus: (row.org_status === "suspended" ? "suspended" : "active") as OrgStatus,
    };
  }

  private async createKeyForSpace(
    space: { id: string; tenantId: string; orgSlug: string; slug: string; namespacePath: string },
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }> {
    const name = normalizeName(input.name, "key name", 128);
    const scopes = validateSpaceKeyScopes(input.scopes);
    const readAncestors = Boolean(input.readAncestors);
    const { key, prefix, hash } = generateSpaceApiKey();

    const result = await this.pool.query(
      `insert into user_api_key (user_id, tenant_id, space_id, name, key_prefix, key_hash, scopes, read_ancestors, secret)
       values (null, $1::uuid, $2::uuid, $3, $4, $5, $6, $7, null)
       returning id, tenant_id, space_id, name, key_prefix, scopes, read_ancestors, created_at, last_used_at, revoked_at`,
      [space.tenantId, space.id, name, prefix, hash, scopes, readAncestors],
    );
    this.pinnedKeyCache.delete(hash);
    const record = mapSpaceKeyRow({
      ...result.rows[0],
      org_slug: space.orgSlug,
      graph_slug: space.slug,
      namespace_path: space.namespacePath,
    });
    return { key, record };
  }

  private async listKeysForSpace(space: {
    id: string;
    orgSlug: string;
    slug: string;
    namespacePath: string;
  }): Promise<SpaceKeyRecord[]> {
    const result = await this.pool.query(
      `select id, tenant_id, space_id, name, key_prefix, scopes, read_ancestors, created_at, last_used_at, revoked_at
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
        namespace_path: space.namespacePath,
      }),
    );
  }

  private async revokeKeyForSpace(spaceId: string, keyId: string): Promise<boolean> {
    if (!UUID_PATTERN.test(keyId)) return false;

    const result = await this.pool.query(
      `update user_api_key
       set revoked_at = now()
       where id = $1::uuid and space_id = $2::uuid and revoked_at is null
       returning key_hash`,
      [keyId, spaceId],
    );
    if ((result.rowCount ?? 0) > 0) {
      const hash = result.rows[0]?.key_hash;
      if (hash) this.pinnedKeyCache.delete(String(hash));
      else this.invalidateKeysForSpaceAndDescendants(spaceId);
      return true;
    }
    return false;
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
    return this.createKeyForSpace(space, input);
  }

  async listSpaceKeys(orgSlug: string, graphSlug: string): Promise<SpaceKeyRecord[]> {
    const space = await this.findGraphSpace(orgSlug, graphSlug);
    if (!space) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    return this.listKeysForSpace(space);
  }

  async revokeSpaceKey(orgSlug: string, graphSlug: string, keyId: string): Promise<boolean> {
    const space = await this.findGraphSpace(orgSlug, graphSlug);
    if (!space) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    return this.revokeKeyForSpace(space.id, keyId);
  }

  async createNamespaceKey(
    namespacePath: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }> {
    const canonical = normalizeNamespacePath(namespacePath);
    const space = await this.findSpaceByNamespacePath(canonical);
    if (!space) {
      throw new OrgNotFoundError(`Namespace "${canonical}" not found.`);
    }
    return this.createKeyForSpace(space, input);
  }

  async listNamespaceKeys(namespacePath: string): Promise<SpaceKeyRecord[]> {
    const canonical = normalizeNamespacePath(namespacePath);
    const space = await this.findSpaceByNamespacePath(canonical);
    if (!space) {
      throw new OrgNotFoundError(`Namespace "${canonical}" not found.`);
    }
    return this.listKeysForSpace(space);
  }

  async revokeNamespaceKey(namespacePath: string, keyId: string): Promise<boolean> {
    const canonical = normalizeNamespacePath(namespacePath);
    const space = await this.findSpaceByNamespacePath(canonical);
    if (!space) {
      throw new OrgNotFoundError(`Namespace "${canonical}" not found.`);
    }
    return this.revokeKeyForSpace(space.id, keyId);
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
      return {
        ...cached.value,
        scopes: [...cached.value.scopes],
        ancestorSpaceIds: [...cached.value.ancestorSpaceIds],
      };
    }

    let promise = this.pinnedKeyInFlight.get(hash);
    if (!promise) {
      promise = (async (): Promise<ResolvedPinnedKey | null> => {
        const result = await this.pool.query(
          `select k.id as key_id,
                  k.name,
                  k.scopes,
                  k.read_ancestors,
                  k.space_id,
                  s.tenant_id,
                  coalesce(t.slug, '') as org_slug,
                  coalesce(s.slug, '') as graph_slug,
                  s.namespace_path,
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
        const spaceId = String(row.space_id);
        const orgSlug = String(row.org_slug);
        const graphSlug = String(row.graph_slug);
        const namespacePath =
          typeof row.namespace_path === "string" && row.namespace_path.length > 0
            ? row.namespace_path
            : `/${orgSlug}/${graphSlug}/`;
        const { ancestorSpaceIds, anySuspended } = await this.resolveAncestorChain(spaceId);
        const effectiveSpaceStatus: OrgStatus =
          row.space_status === "suspended" || anySuspended ? "suspended" : "active";

        const resolved: ResolvedPinnedKey = {
          keyId: String(row.key_id),
          name: String(row.name),
          scopes: (Array.isArray(row.scopes) ? row.scopes : []) as TroveScope[],
          spaceId,
          tenantId: String(row.tenant_id),
          orgSlug,
          graphSlug,
          namespacePath,
          ancestorSpaceIds,
          readAncestors: Boolean(row.read_ancestors),
          status: effectiveSpaceStatus,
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
    return {
      ...resolved,
      scopes: [...resolved.scopes],
      ancestorSpaceIds: [...resolved.ancestorSpaceIds],
    };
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
  namespaceSchema: NamespaceSchema | null;
  createdAt: string;
};

type StoredGraph = {
  id: string;
  tenantId: string;
  slug: string;
  namespacePath: string;
  parentSpaceId: string | null;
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
  readAncestors: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export class InMemoryOrgStore implements OrgStore {
  private orgsById = new Map<string, StoredOrg>();
  private orgIdBySlug = new Map<string, string>();
  private graphsById = new Map<string, StoredGraph>();
  private graphIdByKey = new Map<string, string>();
  private graphIdByPath = new Map<string, string>();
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

  private resolveAncestorChain(
    spaceId: string,
  ): { ancestorSpaceIds: string[]; anySuspended: boolean } {
    const ancestorSpaceIds: string[] = [];
    let anySuspended = false;
    const visited = new Set<string>([spaceId]);
    let current = this.graphsById.get(spaceId);
    let depth = 0;

    while (current?.parentSpaceId && depth < MAX_NAMESPACE_SEGMENTS) {
      const parentId = current.parentSpaceId;
      if (visited.has(parentId)) break;
      visited.add(parentId);
      const parent = this.graphsById.get(parentId);
      if (!parent) break;
      if (parent.status === "suspended") {
        anySuspended = true;
      } else {
        ancestorSpaceIds.push(parent.id);
      }
      current = parent;
      depth += 1;
    }

    return { ancestorSpaceIds, anySuspended };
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
      namespacePath: graph.namespacePath,
      parentSpaceId: graph.parentSpaceId,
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
      namespaceSchema: cloneNamespaceSchema(org.namespaceSchema),
      createdAt: org.createdAt,
      graphCount: this.countGraphsForOrg(org.id),
    };
  }

  private toSpaceKeyRecord(
    key: StoredSpaceKey,
    orgSlug: string,
    graphSlug: string,
    namespacePath: string,
  ): SpaceKeyRecord {
    return {
      id: key.id,
      tenantId: key.tenantId,
      spaceId: key.spaceId,
      orgSlug,
      graphSlug,
      namespacePath,
      name: key.name,
      keyPrefix: key.keyPrefix,
      scopes: [...key.scopes],
      readAncestors: key.readAncestors,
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

  private findGraphByPath(canonicalPath: string): { org: StoredOrg; graph: StoredGraph } | null {
    const graphId = this.graphIdByPath.get(canonicalPath);
    if (!graphId) return null;
    const graph = this.graphsById.get(graphId);
    if (!graph) return null;
    const org = this.orgsById.get(graph.tenantId);
    if (!org) return null;
    return { org, graph };
  }

  async createOrg(input: CreateOrgInput): Promise<OrgRecord> {
    const slug = validateSlug(input.slug, "org slug");
    const name = normalizeName(input.name, "org name");
    const metadata = normalizeMetadata(input.metadata);
    const namespaceSchema = normalizeNamespaceSchema(input.namespaceSchema);
    if (this.orgIdBySlug.has(slug)) {
      throw new OrgConflictError(`Organization "${slug}" already exists.`);
    }
    const org: StoredOrg = {
      id: randomUUID(),
      slug,
      name,
      status: "active",
      metadata,
      namespaceSchema,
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
    const hasNamespaceSchema = input.namespaceSchema !== undefined;
    const namespaceSchema = hasNamespaceSchema ? normalizeNamespaceSchema(input.namespaceSchema) : null;

    const existingId = this.orgIdBySlug.get(slug);
    if (existingId) {
      const existing = this.orgsById.get(existingId)!;
      existing.name = name;
      if (hasMetadata) existing.metadata = metadata;
      if (hasNamespaceSchema) existing.namespaceSchema = namespaceSchema;
      return { org: this.toOrgRecord(existing), created: false };
    }

    const org: StoredOrg = {
      id: randomUUID(),
      slug,
      name,
      status: "active",
      metadata,
      namespaceSchema,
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
    if (input.namespaceSchema !== undefined) {
      org.namespaceSchema = normalizeNamespaceSchema(input.namespaceSchema);
    }
    return this.toOrgRecord(org);
  }

  async deleteOrg(orgSlug: string, purgeSpace: PurgeSpaceFn): Promise<DeleteOrgResult> {
    const orgId = this.orgIdBySlug.get(orgSlug);
    if (!orgId) return { deleted: false, purgedSpaces: 0, storageUris: [] };
    const org = this.orgsById.get(orgId);
    if (!org) return { deleted: false, purgedSpaces: 0, storageUris: [] };

    const orgGraphs = [...this.graphsById.values()]
      .filter((g) => g.tenantId === org.id)
      .sort(
        (left, right) =>
          namespaceDepth(right.namespacePath) - namespaceDepth(left.namespacePath)
          || right.namespacePath.localeCompare(left.namespacePath),
      );
    const storageUriSet = new Set<string>();
    for (const graph of orgGraphs) {
      const { storageUris } = await purgeSpace(graph.id);
      for (const uri of storageUris) storageUriSet.add(uri);
      this.graphsById.delete(graph.id);
      this.graphIdByKey.delete(this.graphCompositeKey(org.id, graph.slug));
      this.graphIdByPath.delete(graph.namespacePath);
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
    const namespacePath = `/${org.slug}/${slug}/`;
    if (this.graphIdByKey.has(compositeKey) || this.graphIdByPath.has(namespacePath)) {
      throw new OrgConflictError(`Graph "${orgSlug}/${slug}" already exists.`);
    }

    const graph: StoredGraph = {
      id: randomUUID(),
      tenantId: org.id,
      slug,
      namespacePath,
      parentSpaceId: null,
      name,
      status: "active",
      metadata,
      createdAt: new Date().toISOString(),
    };
    this.graphsById.set(graph.id, graph);
    this.graphIdByKey.set(compositeKey, graph.id);
    this.graphIdByPath.set(namespacePath, graph.id);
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
    const namespacePath = `/${org.slug}/${slug}/`;
    const existingId = this.graphIdByKey.get(compositeKey) ?? this.graphIdByPath.get(namespacePath);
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
      namespacePath,
      parentSpaceId: null,
      name,
      status: "active",
      metadata,
      createdAt: new Date().toISOString(),
    };
    this.graphsById.set(graph.id, graph);
    this.graphIdByKey.set(compositeKey, graph.id);
    this.graphIdByPath.set(namespacePath, graph.id);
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

    const subtree = await this.deleteNamespaceSubtree(found.org.slug, found.graph.namespacePath, purgeSpace);
    return { deleted: subtree.deleted > 0, storageUris: subtree.storageUris };
  }

  async ensureNamespacePath(
    namespacePath: string,
    opts?: EnsureNamespacePathOptions,
  ): Promise<EnsureNamespacePathResult> {
    const canonical = normalizeNamespacePath(namespacePath);
    const { orgSlug, segments } = splitNamespacePath(canonical);
    const org = this.requireOrg(orgSlug);

    if (org.namespaceSchema) {
      validateNamespaceSegments(segments, org.namespaceSchema);
    }

    const leafNameOverride =
      opts?.name !== undefined ? normalizeName(opts.name, "graph name") : undefined;
    const leafMetadata = normalizeMetadata(opts?.metadata);

    let parentSpaceId: string | null = null;
    let leafGraph: StoredGraph | null = null;
    let leafCreated = false;
    let ancestorsCreated = 0;

    for (let i = 0; i < segments.length; i += 1) {
      const isLeaf = i === segments.length - 1;
      const levelSegments = segments.slice(0, i + 1);
      const levelSlug = levelSegments.join("/");
      const levelPath = `/${org.slug}/${levelSlug}/`;
      const levelName = isLeaf && leafNameOverride !== undefined
        ? leafNameOverride
        : levelSegments[levelSegments.length - 1]!;
      const levelMetadata = isLeaf ? leafMetadata : {};

      const existingId =
        this.graphIdByPath.get(levelPath) ?? this.graphIdByKey.get(this.graphCompositeKey(org.id, levelSlug));
      let graph: StoredGraph;

      if (existingId && this.graphsById.has(existingId)) {
        graph = this.graphsById.get(existingId)!;
      } else {
        graph = {
          id: randomUUID(),
          tenantId: org.id,
          slug: levelSlug,
          namespacePath: levelPath,
          parentSpaceId,
          name: levelName,
          status: "active",
          metadata: levelMetadata,
          createdAt: new Date().toISOString(),
        };
        this.graphsById.set(graph.id, graph);
        this.graphIdByKey.set(this.graphCompositeKey(org.id, levelSlug), graph.id);
        this.graphIdByPath.set(levelPath, graph.id);
        if (isLeaf) leafCreated = true;
        else ancestorsCreated += 1;
      }

      parentSpaceId = graph.id;
      if (isLeaf) leafGraph = graph;
    }

    return {
      space: await this.toGraphRecord(leafGraph!, org.slug),
      created: leafCreated,
      ancestorsCreated,
    };
  }

  async listNamespaceSubtree(orgSlug: string, prefixPath?: string): Promise<GraphSpaceRecord[]> {
    const org = this.requireOrg(orgSlug);
    const prefix = normalizeSubtreePrefix(org.slug, prefixPath, false);
    const graphs = [...this.graphsById.values()]
      .filter((graph) => graph.tenantId === org.id && graph.namespacePath.startsWith(prefix))
      .sort((left, right) => left.namespacePath.localeCompare(right.namespacePath));
    return Promise.all(graphs.map((graph) => this.toGraphRecord(graph, org.slug)));
  }

  async deleteNamespaceSubtree(
    orgSlug: string,
    prefixPath: string,
    purgeSpace: PurgeSpaceFn,
  ): Promise<DeleteNamespaceSubtreeResult> {
    const orgId = this.orgIdBySlug.get(orgSlug);
    if (!orgId) return { deleted: 0, purgedSpaces: [], storageUris: [] };
    const org = this.orgsById.get(orgId);
    if (!org) return { deleted: 0, purgedSpaces: [], storageUris: [] };

    const prefix = normalizeSubtreePrefix(org.slug, prefixPath, true);
    const targets = [...this.graphsById.values()]
      .filter((graph) => graph.tenantId === org.id && graph.namespacePath.startsWith(prefix))
      .sort(
        (left, right) =>
          namespaceDepth(right.namespacePath) - namespaceDepth(left.namespacePath)
          || right.namespacePath.localeCompare(left.namespacePath),
      );

    const purgedSpaces: string[] = [];
    const storageUriSet = new Set<string>();
    let deleted = 0;

    for (const target of targets) {
      const { storageUris } = await purgeSpace(target.id);
      for (const uri of storageUris) storageUriSet.add(uri);
      purgedSpaces.push(target.id);

      for (const [keyId, key] of this.keysById) {
        if (key.spaceId === target.id) {
          this.keysById.delete(keyId);
          this.keyIdByHash.delete(key.keyHash);
        }
      }
      this.graphsById.delete(target.id);
      this.graphIdByKey.delete(this.graphCompositeKey(org.id, target.slug));
      this.graphIdByPath.delete(target.namespacePath);
      deleted += 1;
    }

    return {
      deleted,
      purgedSpaces,
      storageUris: [...storageUriSet],
    };
  }

  async resolveGraphRef(
    spaceRef: string,
    orgRef?: string,
    opts?: ResolveGraphRefOptions,
  ): Promise<ResolvedGraphSpace | null> {
    const parsed = parseRef(spaceRef, orgRef);
    if (!parsed) return null;

    if (parsed.kind === "invalid_path") {
      if (opts?.autoProvision) {
        const orgId = this.orgIdBySlug.get(parsed.orgSlug);
        const org = orgId ? this.orgsById.get(orgId) : undefined;
        if (org && org.status === "active" && org.namespaceSchema?.autoProvision === true) {
          throw parsed.error;
        }
      }
      return null;
    }

    let org: StoredOrg | undefined;
    let graph: StoredGraph | undefined;

    if (parsed.kind === "path") {
      const found = this.findGraphByPath(parsed.namespacePath) ?? this.findGraph(parsed.orgSlug, parsed.graphSlug);
      if (found) {
        org = found.org;
        graph = found.graph;
      } else if (opts?.autoProvision) {
        const orgId = this.orgIdBySlug.get(parsed.orgSlug);
        const candidateOrg = orgId ? this.orgsById.get(orgId) : undefined;
        if (!candidateOrg || candidateOrg.status !== "active" || candidateOrg.namespaceSchema?.autoProvision !== true) {
          return null;
        }
        validateNamespaceSegments(parsed.segments, candidateOrg.namespaceSchema);

        const { ancestorPaths } = splitNamespacePath(parsed.namespacePath);
        for (const ancestorPath of ancestorPaths) {
          const ancestor = this.findGraphByPath(ancestorPath);
          if (ancestor && ancestor.graph.status === "suspended") {
            throw new SpaceSuspendedError(
              `Cannot provision "${parsed.namespacePath}" under a suspended ancestor namespace.`,
            );
          }
        }

        await this.ensureNamespacePath(parsed.namespacePath);
        const provisioned = this.findGraphByPath(parsed.namespacePath);
        if (!provisioned) return null;
        org = provisioned.org;
        graph = provisioned.graph;
      } else {
        return null;
      }
    } else {
      graph = this.graphsById.get(parsed.spaceId);
      if (!graph) return null;
      org = this.orgsById.get(graph.tenantId);
      if (!org) return null;
      if (parsed.orgSlug && org.slug !== parsed.orgSlug) return null;
    }

    const { ancestorSpaceIds, anySuspended } = this.resolveAncestorChain(graph.id);
    const effectiveStatus: OrgStatus = graph.status === "suspended" || anySuspended ? "suspended" : "active";

    return {
      spaceId: graph.id,
      tenantId: org.id,
      orgSlug: org.slug,
      graphSlug: graph.slug,
      namespacePath: graph.namespacePath,
      ancestorSpaceIds,
      status: effectiveStatus,
      orgStatus: org.status,
    };
  }

  private createKeyForStoredSpace(
    org: StoredOrg,
    graph: StoredGraph,
    input: CreateSpaceKeyInput,
  ): { key: string; record: SpaceKeyRecord } {
    const name = normalizeName(input.name, "key name", 128);
    const scopes = validateSpaceKeyScopes(input.scopes);
    const readAncestors = Boolean(input.readAncestors);
    const { key, prefix, hash } = generateSpaceApiKey();

    const stored: StoredSpaceKey = {
      id: randomUUID(),
      tenantId: org.id,
      spaceId: graph.id,
      name,
      keyPrefix: prefix,
      keyHash: hash,
      scopes,
      readAncestors,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.keysById.set(stored.id, stored);
    this.keyIdByHash.set(hash, stored.id);
    return {
      key,
      record: this.toSpaceKeyRecord(stored, org.slug, graph.slug, graph.namespacePath),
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
    return this.createKeyForStoredSpace(found.org, found.graph, input);
  }

  async listSpaceKeys(orgSlug: string, graphSlug: string): Promise<SpaceKeyRecord[]> {
    const found = this.findGraph(orgSlug, graphSlug);
    if (!found) {
      throw new OrgNotFoundError(`Graph "${orgSlug}/${graphSlug}" not found.`);
    }
    return [...this.keysById.values()]
      .filter((key) => key.spaceId === found.graph.id)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((key) => this.toSpaceKeyRecord(key, found.org.slug, found.graph.slug, found.graph.namespacePath));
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

  async createNamespaceKey(
    namespacePath: string,
    input: CreateSpaceKeyInput,
  ): Promise<{ key: string; record: SpaceKeyRecord }> {
    const canonical = normalizeNamespacePath(namespacePath);
    const found = this.findGraphByPath(canonical);
    if (!found) {
      throw new OrgNotFoundError(`Namespace "${canonical}" not found.`);
    }
    return this.createKeyForStoredSpace(found.org, found.graph, input);
  }

  async listNamespaceKeys(namespacePath: string): Promise<SpaceKeyRecord[]> {
    const canonical = normalizeNamespacePath(namespacePath);
    const found = this.findGraphByPath(canonical);
    if (!found) {
      throw new OrgNotFoundError(`Namespace "${canonical}" not found.`);
    }
    return [...this.keysById.values()]
      .filter((key) => key.spaceId === found.graph.id)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((key) => this.toSpaceKeyRecord(key, found.org.slug, found.graph.slug, found.graph.namespacePath));
  }

  async revokeNamespaceKey(namespacePath: string, keyId: string): Promise<boolean> {
    const canonical = normalizeNamespacePath(namespacePath);
    const found = this.findGraphByPath(canonical);
    if (!found) {
      throw new OrgNotFoundError(`Namespace "${canonical}" not found.`);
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
    const { ancestorSpaceIds, anySuspended } = this.resolveAncestorChain(graph.id);
    const effectiveStatus: OrgStatus = graph.status === "suspended" || anySuspended ? "suspended" : "active";
    return {
      keyId: key.id,
      name: key.name,
      scopes: [...key.scopes],
      spaceId: graph.id,
      tenantId: org.id,
      orgSlug: org.slug,
      graphSlug: graph.slug,
      namespacePath: graph.namespacePath,
      ancestorSpaceIds,
      readAncestors: key.readAncestors,
      status: effectiveStatus,
      orgStatus: org.status,
    };
  }
}
