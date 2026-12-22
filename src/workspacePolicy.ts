import { readFile } from "node:fs/promises";
import type pg from "pg";
import { z } from "zod";
import { nodeTypeSchema, type NodeType } from "./contracts.js";
import { withTransaction } from "./pg/helpers.js";
import type { TroveServiceHooks, WriteHookContext } from "./troveService.js";
import {
  CANONICAL_PREDICATES,
  CITED_FACT_TYPES,
  GIANT_CONTENT_CHARS,
  UNCITED_CLAIM_HINT,
} from "./writeGuardrails.js";

/**
 * Living Workspace Policy (Layer 2) + Opt-In `trove.policy.json` (Layer 3).
 *
 * - Zero-config by default (`enforcement: "nudge"`): every existing workspace
 *   behaves identically with soft, non-blocking guardrails.
 * - Opt-in `enforcement: "strict"`: hard-rejects unknown registered kinds,
 *   conflicting base types, oversized blobs (> GIANT_CONTENT_CHARS), and
 *   uncited claims lacking `inferred: true` with HTTP 422 `PolicyViolationError`.
 * - Single JSON schema shared between DB storage (`space_policy`), HTTP/MCP
 *   steering, and optional GitOps/Docker `TROVE_POLICY_FILE` seed/export.
 */

export const policyEnforcementSchema = z.enum(["nudge", "strict"]);
export type PolicyEnforcement = z.infer<typeof policyEnforcementSchema>;

export const workspaceKindSpecSchema = z.object({
  baseType: nodeTypeSchema,
  description: z.string().trim().min(1).max(240).optional(),
  defaultHub: z.string().trim().min(1).max(128).optional(),
  predicate: z.string().trim().min(1).max(64).optional(),
  requireCitation: z.boolean().optional(),
});

export type WorkspaceKindSpec = {
  baseType: NodeType;
  description?: string | undefined;
  defaultHub?: string | undefined;
  predicate?: string | undefined;
  requireCitation?: boolean | undefined;
};

export const workspaceRetentionPolicySchema = z.object({
  retireAfterDays: z.number().int().min(1).max(3650).nullable().optional(),
  retireSupersededAfterDays: z.number().int().min(1).max(3650).nullable().optional(),
  keepSeries: z.number().int().min(1).max(1000).nullable().optional(),
});

export type WorkspaceRetentionPolicy = z.infer<typeof workspaceRetentionPolicySchema>;

export const memoryStrategyKindSchema = z.enum([
  "summary",
  "semantic_facts",
  "preferences",
  "episodes",
  "reflections",
]);
export type MemoryStrategyKind = z.infer<typeof memoryStrategyKindSchema>;

const DEFAULT_STRATEGY_TRIGGER = {
  minEvents: 4,
  idleSeconds: 300,
  onSessionEnd: true,
} as const;

export const memoryStrategyTriggerSchema = z.object({
  minEvents: z.number().int().min(1).max(10_000).default(DEFAULT_STRATEGY_TRIGGER.minEvents),
  idleSeconds: z.number().int().min(0).max(2_592_000).default(DEFAULT_STRATEGY_TRIGGER.idleSeconds),
  onSessionEnd: z.boolean().default(DEFAULT_STRATEGY_TRIGGER.onSessionEnd),
});
export type MemoryStrategyTrigger = z.output<typeof memoryStrategyTriggerSchema>;
export type MemoryStrategyTriggerInput = z.input<typeof memoryStrategyTriggerSchema>;

export const memoryStrategyConfigSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Strategy name must be a lowercase slug (1-64 chars: a-z, 0-9, -, _)."),
  kind: memoryStrategyKindSchema,
  enabled: z.boolean().default(true),
  trigger: memoryStrategyTriggerSchema.default(DEFAULT_STRATEGY_TRIGGER),
  targetNamespaceTemplate: z.string().trim().min(1).max(256).optional(),
  promptOverride: z.string().trim().min(1).max(8000).optional(),
  skillPromptRef: z.string().trim().min(1).max(128).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  ttlDays: z.number().positive().max(3650).optional(),
  maxTokensPerRun: z.number().int().positive().max(1_000_000).optional(),
});
export type MemoryStrategyConfig = z.output<typeof memoryStrategyConfigSchema>;
export type MemoryStrategyConfigInput = z.input<typeof memoryStrategyConfigSchema>;

/** Preset declarative strategies for workspaces opting into async memory extraction & consolidation. */
export const DEFAULT_MEMORY_STRATEGIES: readonly MemoryStrategyConfig[] = [
  {
    name: "session-summary",
    kind: "summary",
    enabled: true,
    trigger: { minEvents: 4, idleSeconds: 300, onSessionEnd: true },
    maxTokensPerRun: 2048,
  },
  {
    name: "semantic-facts",
    kind: "semantic_facts",
    enabled: true,
    trigger: { minEvents: 4, idleSeconds: 300, onSessionEnd: true },
    maxTokensPerRun: 2048,
  },
  {
    name: "user-preferences",
    kind: "preferences",
    enabled: true,
    trigger: { minEvents: 4, idleSeconds: 300, onSessionEnd: true },
    maxTokensPerRun: 1024,
  },
  {
    name: "episodes",
    kind: "episodes",
    enabled: true,
    trigger: { minEvents: 6, idleSeconds: 600, onSessionEnd: true },
    maxTokensPerRun: 2048,
  },
  {
    name: "cross-session-reflections",
    kind: "reflections",
    enabled: true,
    trigger: { minEvents: 4, idleSeconds: 1800, onSessionEnd: false },
    maxTokensPerRun: 4096,
  },
];

export const workspacePolicySchema = z.object({
  enforcement: policyEnforcementSchema.optional(),
  kinds: z.record(z.string().trim().min(1).max(64), workspaceKindSpecSchema).optional(),
  predicates: z.array(z.string().trim().min(1).max(64)).max(100).optional(),
  predicateAliases: z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(64)).optional(),
  anchors: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
  rules: z.array(z.string().trim().min(1).max(240)).max(50).optional(),
  retention: workspaceRetentionPolicySchema.optional(),
  strategies: z.array(memoryStrategyConfigSchema).max(32).optional(),
});

export type WorkspacePolicy = z.input<typeof workspacePolicySchema>;

export const policyProposalKindSchema = z.enum([
  "add_predicate",
  "alias_predicate",
  "register_kind",
  "pin_anchor",
  "add_rule",
]);
export type PolicyProposalKind = z.infer<typeof policyProposalKindSchema>;

export const policyProposalStatusSchema = z.enum(["pending", "approved", "dismissed"]);
export type PolicyProposalStatus = z.infer<typeof policyProposalStatusSchema>;

export const policyProposalSchema = z.object({
  id: z.string().trim().min(1).max(128),
  kind: policyProposalKindSchema,
  title: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(400),
  patch: workspacePolicySchema,
  evidenceCount: z.number().int().min(0).optional(),
  status: policyProposalStatusSchema.default("pending"),
  createdAt: z.string(),
  resolvedAt: z.string().nullable().optional(),
});

export type PolicyProposal = z.infer<typeof policyProposalSchema>;

export type PolicyProposalInput = Omit<PolicyProposal, "status" | "createdAt"> & {
  status?: PolicyProposalStatus;
  createdAt?: string;
};

export type ResolvedWorkspacePolicy = {
  enforcement: PolicyEnforcement;
  kinds: Record<string, WorkspaceKindSpec>;
  /** Workspace-configured custom predicates merged with canonical defaults (deduplicated). */
  predicates: string[];
  predicateSet: ReadonlySet<string>;
  /** Custom predicates added explicitly by this workspace beyond CANONICAL_PREDICATES. */
  customPredicates: string[];
  predicateAliases: Record<string, string>;
  anchors: string[];
  anchorSet: ReadonlySet<string>;
  rules: string[];
  retention: {
    retireAfterDays: number | null;
    retireSupersededAfterDays: number | null;
    keepSeries: number | null;
  };
  /** Declarative async memory extraction & consolidation strategies (empty unless configured). */
  strategies: MemoryStrategyConfig[];
  hasCustomizations: boolean;
};

export type SerializedResolvedWorkspacePolicy = Omit<ResolvedWorkspacePolicy, "predicateSet" | "anchorSet">;

export type PolicyViolation = {
  check: string;
  message: string;
  hint: string;
};

export class PolicyViolationError extends Error {
  readonly status = 422 as const;
  readonly code = "POLICY_VIOLATION" as const;
  readonly violations: PolicyViolation[];

  constructor(violations: PolicyViolation[], message?: string) {
    const summary =
      message ??
      (violations.length === 1
        ? violations[0]!.message
        : `Workspace policy (strict) rejected write with ${violations.length} violations: ${violations.map((v) => v.check).join(", ")}.`);
    super(summary);
    this.name = "PolicyViolationError";
    this.violations = violations;
  }

  toJSON(): {
    error: "POLICY_VIOLATION";
    code: "POLICY_VIOLATION";
    status: 422;
    message: string;
    violations: PolicyViolation[];
  } {
    return {
      error: this.code,
      code: this.code,
      status: this.status,
      message: this.message,
      violations: this.violations,
    };
  }
}

export type ResolveProposalResult = {
  proposal: PolicyProposal;
  policy: WorkspacePolicy;
};

export interface WorkspacePolicyStore {
  getPolicy(ownerId?: string | null): Promise<WorkspacePolicy>;
  setPolicy(ownerId: string | null | undefined, policy: WorkspacePolicy): Promise<WorkspacePolicy>;
  mergePolicy(ownerId: string | null | undefined, patch: WorkspacePolicy): Promise<WorkspacePolicy>;
  listProposals(ownerId?: string | null, status?: PolicyProposalStatus | "all"): Promise<PolicyProposal[]>;
  addProposals(ownerId: string | null | undefined, proposals: PolicyProposalInput[]): Promise<PolicyProposal[]>;
  resolveProposal(
    ownerId: string | null | undefined,
    id: string,
    action: "approve" | "dismiss",
  ): Promise<ResolveProposalResult | null>;
  /** Optional node metadata patch persistence (used by policy hooks for `metadata.kind`). */
  persistNodeMetadata?(nodeId: string, patch: Record<string, unknown>): Promise<void>;
  /** Optional node metadata lookup (used in tests and policy diagnostics). */
  getNodeMetadata?(nodeId: string): Promise<Record<string, unknown> | null>;
}

/** Normalize owner/space key: null/undefined/whitespace collapse to `""` (unscoped/self-hosted space). */
export function normalizePolicyOwnerId(ownerId?: string | null): string {
  return (ownerId ?? "").trim();
}

/** Normalize a predicate string for case/hyphen/whitespace-insensitive matching. */
export function normalizePredicateKey(predicate: string): string {
  return predicate.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function dedupeStrings(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function clonePolicy(policy: WorkspacePolicy): WorkspacePolicy {
  return structuredClone(policy);
}

function parseStoredPolicy(raw: unknown): WorkspacePolicy {
  if (!raw || typeof raw !== "object") return {};
  const parsed = workspacePolicySchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

function parseStoredProposals(raw: unknown): PolicyProposal[] {
  if (!Array.isArray(raw)) return [];
  const out: PolicyProposal[] = [];
  for (const item of raw) {
    const parsed = policyProposalSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function mergeStrategiesByName(
  base: readonly MemoryStrategyConfig[] | undefined,
  patch: readonly MemoryStrategyConfig[] | undefined,
): MemoryStrategyConfig[] | undefined {
  if (!base && !patch) return undefined;
  const byName = new Map<string, MemoryStrategyConfig>();
  for (const item of base ?? []) {
    byName.set(item.name, structuredClone(item));
  }
  for (const item of patch ?? []) {
    byName.set(item.name, structuredClone(item));
  }
  return [...byName.values()];
}

/**
 * Pure policy merger: layers `patch` over `base`, uniting arrays (deduplicated),
 * merging maps (`kinds`, `predicateAliases`, `retention`), and overriding
 * declarative `strategies` by `name`.
 */
export function mergeWorkspacePolicies(base: WorkspacePolicy, patch: WorkspacePolicy): WorkspacePolicy {
  const validBase = workspacePolicySchema.parse(base ?? {});
  const validPatch = workspacePolicySchema.parse(patch ?? {});

  const enforcement = validPatch.enforcement ?? validBase.enforcement;

  const kinds =
    validBase.kinds || validPatch.kinds
      ? { ...validBase.kinds, ...validPatch.kinds }
      : undefined;

  const predicates =
    validBase.predicates || validPatch.predicates
      ? dedupeStrings([...(validBase.predicates ?? []), ...(validPatch.predicates ?? [])])
      : undefined;

  const predicateAliases =
    validBase.predicateAliases || validPatch.predicateAliases
      ? { ...validBase.predicateAliases, ...validPatch.predicateAliases }
      : undefined;

  const anchors =
    validBase.anchors || validPatch.anchors
      ? dedupeStrings([...(validBase.anchors ?? []), ...(validPatch.anchors ?? [])])
      : undefined;

  const rules =
    validBase.rules || validPatch.rules
      ? dedupeStrings([...(validBase.rules ?? []), ...(validPatch.rules ?? [])])
      : undefined;

  const retention =
    validBase.retention || validPatch.retention
      ? { ...validBase.retention, ...validPatch.retention }
      : undefined;

  const strategies = mergeStrategiesByName(validBase.strategies, validPatch.strategies);

  return workspacePolicySchema.parse({
    ...(enforcement !== undefined ? { enforcement } : {}),
    ...(kinds && Object.keys(kinds).length > 0 ? { kinds } : {}),
    ...(predicates && predicates.length > 0 ? { predicates } : {}),
    ...(predicateAliases && Object.keys(predicateAliases).length > 0 ? { predicateAliases } : {}),
    ...(anchors && anchors.length > 0 ? { anchors } : {}),
    ...(rules && rules.length > 0 ? { rules } : {}),
    ...(retention && Object.keys(retention).length > 0 ? { retention } : {}),
    ...(strategies && strategies.length > 0 ? { strategies } : {}),
  });
}

/**
 * Load and merge effective workspace policies along a hierarchical `ownerChain`
 * ordered from root ancestor to leaf (e.g. `[tenantSpaceId, productSpaceId, userSpaceId]`).
 *
 * Child policies override parent policies:
 * - `strategies`: child overrides parent by `strategy.name` (other parent strategies are inherited).
 * - `kinds`, `predicateAliases`, `retention`: child keys override parent keys.
 * - `predicates`, `anchors`, `rules`: deduplicated union across the chain.
 */
export async function resolveEffectiveWorkspacePolicy(
  policyStore: WorkspacePolicyStore,
  ownerChain: string[],
): Promise<WorkspacePolicy> {
  const normalizedChain: string[] = [];
  const seen = new Set<string>();
  for (const rawOwnerId of ownerChain) {
    const key = normalizePolicyOwnerId(rawOwnerId);
    if (seen.has(key)) continue;
    seen.add(key);
    normalizedChain.push(key);
  }
  if (normalizedChain.length === 0) return {};

  let effective: WorkspacePolicy = {};
  for (const ownerId of normalizedChain) {
    const layer = await policyStore.getPolicy(ownerId);
    effective = mergeWorkspacePolicies(effective, layer);
  }
  return effective;
}

/**
 * Pure resolver merging Trove defaults (`CANONICAL_PREDICATES`, `enforcement: "nudge"`)
 * with workspace-level overrides.
 */
export function resolveWorkspacePolicy(policy?: WorkspacePolicy | null): ResolvedWorkspacePolicy {
  const parsed = policy ? workspacePolicySchema.parse(policy) : {};
  const enforcement: PolicyEnforcement = parsed.enforcement ?? "nudge";

  const kinds: Record<string, WorkspaceKindSpec> = {};
  if (parsed.kinds) {
    for (const [key, spec] of Object.entries(parsed.kinds)) {
      const normalizedKey = key.trim();
      if (!normalizedKey) continue;
      kinds[normalizedKey] = {
        baseType: spec.baseType,
        ...(spec.description ? { description: spec.description } : {}),
        ...(spec.defaultHub ? { defaultHub: spec.defaultHub } : {}),
        ...(spec.predicate ? { predicate: spec.predicate } : {}),
        ...(spec.requireCitation !== undefined ? { requireCitation: spec.requireCitation } : {}),
      };
    }
  }

  const canonicalSet = new Set<string>(CANONICAL_PREDICATES);
  const configuredPredicates = dedupeStrings(parsed.predicates);
  const customPredicates = configuredPredicates.filter((p) => !canonicalSet.has(p));
  const predicates = dedupeStrings([...configuredPredicates, ...CANONICAL_PREDICATES]);
  const predicateSet = new Set<string>(predicates);

  const predicateAliases: Record<string, string> = {};
  if (parsed.predicateAliases) {
    for (const [alias, target] of Object.entries(parsed.predicateAliases)) {
      const cleanAlias = alias.trim();
      const cleanTarget = target.trim();
      if (cleanAlias && cleanTarget && cleanAlias !== cleanTarget) {
        predicateAliases[cleanAlias] = cleanTarget;
      }
    }
  }

  const anchors = dedupeStrings(parsed.anchors);
  const anchorSet = new Set<string>(anchors);
  const rules = dedupeStrings(parsed.rules);

  const retention = {
    retireAfterDays: parsed.retention?.retireAfterDays ?? null,
    retireSupersededAfterDays: parsed.retention?.retireSupersededAfterDays ?? null,
    keepSeries: parsed.retention?.keepSeries ?? null,
  };

  const strategies: MemoryStrategyConfig[] = [];
  if (parsed.strategies && parsed.strategies.length > 0) {
    const byName = new Map<string, MemoryStrategyConfig>();
    for (const strategy of parsed.strategies) {
      byName.set(strategy.name, structuredClone(strategy));
    }
    strategies.push(...byName.values());
  }

  const hasCustomizations =
    enforcement === "strict" ||
    Object.keys(kinds).length > 0 ||
    configuredPredicates.length > 0 ||
    Object.keys(predicateAliases).length > 0 ||
    anchors.length > 0 ||
    rules.length > 0 ||
    retention.retireAfterDays !== null ||
    retention.retireSupersededAfterDays !== null ||
    retention.keepSeries !== null ||
    strategies.length > 0;

  return {
    enforcement,
    kinds,
    predicates,
    predicateSet,
    customPredicates,
    predicateAliases,
    anchors,
    anchorSet,
    rules,
    retention,
    strategies,
    hasCustomizations,
  };
}

/** Strip non-JSON `Set` fields from `ResolvedWorkspacePolicy` for HTTP/MCP serialization. */
export function serializeResolvedPolicy(resolved: ResolvedWorkspacePolicy): SerializedResolvedWorkspacePolicy {
  const { predicateSet: _ps, anchorSet: _as, ...rest } = resolved;
  return rest;
}

/**
 * Resolve a predicate through `policy.predicateAliases` (supporting exact and
 * case/hyphen-normalized keys, safely preventing cycles).
 */
export function resolvePredicateAlias(
  predicate: string,
  policy?: ResolvedWorkspacePolicy | null,
): { predicate: string; aliasedFrom?: string } {
  const trimmed = predicate.trim();
  if (!policy || Object.keys(policy.predicateAliases).length === 0 || !trimmed) {
    return { predicate: trimmed || predicate };
  }

  // Build normalized lookup once for case/hyphen-insensitive alias resolution.
  const normalizedLookup = new Map<string, string>();
  for (const [alias, target] of Object.entries(policy.predicateAliases)) {
    normalizedLookup.set(alias, target);
    const normKey = normalizePredicateKey(alias);
    if (!normalizedLookup.has(normKey)) normalizedLookup.set(normKey, target);
  }

  let current = trimmed;
  const visited = new Set<string>([current]);
  for (let hop = 0; hop < 4; hop += 1) {
    const next = normalizedLookup.get(current) ?? normalizedLookup.get(normalizePredicateKey(current));
    if (!next || visited.has(next)) break;
    visited.add(next);
    current = next;
  }

  if (current !== trimmed) {
    return { predicate: current, aliasedFrom: trimmed };
  }
  return { predicate: trimmed };
}

/** Serialize a WorkspacePolicy as formatted `trove.policy.json` (Layer 3). */
export function exportPolicyJson(policy: WorkspacePolicy): string {
  const validated = workspacePolicySchema.parse(policy ?? {});
  return `${JSON.stringify(validated, null, 2)}\n`;
}

/**
 * Load and validate a `trove.policy.json` file from disk (Layer 3 GitOps/Docker seed).
 */
export async function loadPolicyFile(filePath: string): Promise<WorkspacePolicy> {
  const rawText = await readFile(filePath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `Invalid JSON in workspace policy file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const validated = workspacePolicySchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(`Invalid workspace policy schema in ${filePath}: ${validated.error.message}`);
  }
  return validated.data;
}

/**
 * Seed a space's workspace policy from a `TROVE_POLICY_FILE` JSON file on boot.
 * Defaults to `mode: "merge"` so runtime customizations are preserved unless
 * `"replace"` is explicitly requested.
 */
export async function seedPolicyFromFile(
  policyStore: WorkspacePolicyStore,
  ownerId: string | null | undefined,
  filePath: string,
  options: { mode?: "merge" | "replace" } = {},
): Promise<{ seeded: boolean; policy: WorkspacePolicy }> {
  const filePolicy = await loadPolicyFile(filePath);
  const mode = options.mode ?? "merge";
  const policy =
    mode === "replace"
      ? await policyStore.setPolicy(ownerId, filePolicy)
      : await policyStore.mergePolicy(ownerId, filePolicy);
  return { seeded: true, policy };
}

/**
 * In-memory implementation of `WorkspacePolicyStore` for tests and zero-DB mode.
 */
export class InMemoryPolicyStore implements WorkspacePolicyStore {
  private readonly policies = new Map<string, WorkspacePolicy>();
  private readonly proposals = new Map<string, PolicyProposal[]>();
  private readonly nodeMetadata = new Map<string, Record<string, unknown>>();

  async getPolicy(ownerId?: string | null): Promise<WorkspacePolicy> {
    const key = normalizePolicyOwnerId(ownerId);
    const existing = this.policies.get(key);
    return existing ? clonePolicy(existing) : {};
  }

  async setPolicy(ownerId: string | null | undefined, policy: WorkspacePolicy): Promise<WorkspacePolicy> {
    const key = normalizePolicyOwnerId(ownerId);
    const validated = workspacePolicySchema.parse(policy ?? {});
    this.policies.set(key, clonePolicy(validated));
    return clonePolicy(validated);
  }

  async mergePolicy(ownerId: string | null | undefined, patch: WorkspacePolicy): Promise<WorkspacePolicy> {
    const key = normalizePolicyOwnerId(ownerId);
    const current = this.policies.get(key) ?? {};
    const merged = mergeWorkspacePolicies(current, patch);
    this.policies.set(key, clonePolicy(merged));
    return clonePolicy(merged);
  }

  async listProposals(
    ownerId?: string | null,
    status: PolicyProposalStatus | "all" = "pending",
  ): Promise<PolicyProposal[]> {
    const key = normalizePolicyOwnerId(ownerId);
    const list = this.proposals.get(key) ?? [];
    const filtered = status === "all" ? list : list.filter((p) => p.status === status);
    return filtered.map((p) => structuredClone(p));
  }

  async addProposals(
    ownerId: string | null | undefined,
    incoming: PolicyProposalInput[],
  ): Promise<PolicyProposal[]> {
    const key = normalizePolicyOwnerId(ownerId);
    const list = this.proposals.get(key) ?? [];
    const existingIds = new Set(list.map((p) => p.id));
    const added: PolicyProposal[] = [];
    const now = new Date().toISOString();

    for (const item of incoming) {
      const normalized = policyProposalSchema.parse({
        ...item,
        status: item.status ?? "pending",
        createdAt: item.createdAt ?? now,
      });
      if (existingIds.has(normalized.id)) continue;
      existingIds.add(normalized.id);
      list.push(normalized);
      added.push(structuredClone(normalized));
    }

    this.proposals.set(key, list);
    return added;
  }

  async resolveProposal(
    ownerId: string | null | undefined,
    id: string,
    action: "approve" | "dismiss",
  ): Promise<ResolveProposalResult | null> {
    const key = normalizePolicyOwnerId(ownerId);
    const list = this.proposals.get(key) ?? [];
    const index = list.findIndex((p) => p.id === id);
    if (index === -1) return null;

    const existing = list[index]!;
    let policy = this.policies.get(key) ?? {};
    if (existing.status === "pending") {
      if (action === "approve") {
        policy = mergeWorkspacePolicies(policy, existing.patch);
        this.policies.set(key, clonePolicy(policy));
      }
      const updated: PolicyProposal = {
        ...existing,
        status: action === "approve" ? "approved" : "dismissed",
        resolvedAt: new Date().toISOString(),
      };
      list[index] = updated;
      this.proposals.set(key, list);
      return { proposal: structuredClone(updated), policy: clonePolicy(policy) };
    }

    return { proposal: structuredClone(existing), policy: clonePolicy(policy) };
  }

  async persistNodeMetadata(nodeId: string, patch: Record<string, unknown>): Promise<void> {
    const current = this.nodeMetadata.get(nodeId) ?? {};
    this.nodeMetadata.set(nodeId, { ...current, ...patch });
  }

  async getNodeMetadata(nodeId: string): Promise<Record<string, unknown> | null> {
    const existing = this.nodeMetadata.get(nodeId);
    return existing ? { ...existing } : null;
  }
}

export type PgPolicyQueryFn = <R extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  values?: unknown[],
) => Promise<{ rows: R[] }>;

export type PgPolicyPool = {
  query: PgPolicyQueryFn;
  connect?: pg.Pool["connect"];
};

type PolicyRow = {
  policy: unknown;
  proposals: unknown;
};

/**
 * Postgres-backed `WorkspacePolicyStore` reading/writing `space_policy`
 * (migration `046_workspace_policy.sql`) and patching `node.metadata` for `kind`.
 */
export class PgPolicyStore implements WorkspacePolicyStore {
  constructor(private readonly pool: PgPolicyPool) {}

  private async runTx<T>(fn: (query: PgPolicyQueryFn) => Promise<T>): Promise<T> {
    if (typeof this.pool.connect === "function") {
      return withTransaction(this.pool as pg.Pool, (client) => fn(client.query.bind(client) as PgPolicyQueryFn));
    }
    return fn(this.pool.query.bind(this.pool));
  }

  async getPolicy(ownerId?: string | null): Promise<WorkspacePolicy> {
    const key = normalizePolicyOwnerId(ownerId);
    const result = await this.pool.query<Pick<PolicyRow, "policy">>(
      "select policy from space_policy where owner_id = $1",
      [key],
    );
    return parseStoredPolicy(result.rows[0]?.policy);
  }

  async setPolicy(ownerId: string | null | undefined, policy: WorkspacePolicy): Promise<WorkspacePolicy> {
    const key = normalizePolicyOwnerId(ownerId);
    const validated = workspacePolicySchema.parse(policy ?? {});
    await this.pool.query(
      `insert into space_policy (owner_id, policy, updated_at)
       values ($1, $2::jsonb, now())
       on conflict (owner_id) do update
         set policy = excluded.policy,
             updated_at = now()`,
      [key, JSON.stringify(validated)],
    );
    return clonePolicy(validated);
  }

  async mergePolicy(ownerId: string | null | undefined, patch: WorkspacePolicy): Promise<WorkspacePolicy> {
    const key = normalizePolicyOwnerId(ownerId);
    return this.runTx(async (query) => {
      const existing = await query<Pick<PolicyRow, "policy">>(
        "select policy from space_policy where owner_id = $1 for update",
        [key],
      );
      const current = parseStoredPolicy(existing.rows[0]?.policy);
      const merged = mergeWorkspacePolicies(current, patch);
      await query(
        `insert into space_policy (owner_id, policy, updated_at)
         values ($1, $2::jsonb, now())
         on conflict (owner_id) do update
           set policy = excluded.policy,
               updated_at = now()`,
        [key, JSON.stringify(merged)],
      );
      return clonePolicy(merged);
    });
  }

  async listProposals(
    ownerId?: string | null,
    status: PolicyProposalStatus | "all" = "pending",
  ): Promise<PolicyProposal[]> {
    const key = normalizePolicyOwnerId(ownerId);
    const result = await this.pool.query<Pick<PolicyRow, "proposals">>(
      "select proposals from space_policy where owner_id = $1",
      [key],
    );
    const all = parseStoredProposals(result.rows[0]?.proposals);
    return status === "all" ? all : all.filter((p) => p.status === status);
  }

  async addProposals(
    ownerId: string | null | undefined,
    incoming: PolicyProposalInput[],
  ): Promise<PolicyProposal[]> {
    const key = normalizePolicyOwnerId(ownerId);
    return this.runTx(async (query) => {
      const existing = await query<Pick<PolicyRow, "proposals">>(
        "select proposals from space_policy where owner_id = $1 for update",
        [key],
      );
      const list = parseStoredProposals(existing.rows[0]?.proposals);
      const existingIds = new Set(list.map((p) => p.id));
      const added: PolicyProposal[] = [];
      const now = new Date().toISOString();

      for (const item of incoming) {
        const normalized = policyProposalSchema.parse({
          ...item,
          status: item.status ?? "pending",
          createdAt: item.createdAt ?? now,
        });
        if (existingIds.has(normalized.id)) continue;
        existingIds.add(normalized.id);
        list.push(normalized);
        added.push(structuredClone(normalized));
      }

      if (added.length > 0) {
        await query(
          `insert into space_policy (owner_id, proposals, updated_at)
           values ($1, $2::jsonb, now())
           on conflict (owner_id) do update
             set proposals = excluded.proposals,
                 updated_at = now()`,
          [key, JSON.stringify(list)],
        );
      }

      return added;
    });
  }

  async resolveProposal(
    ownerId: string | null | undefined,
    id: string,
    action: "approve" | "dismiss",
  ): Promise<ResolveProposalResult | null> {
    const key = normalizePolicyOwnerId(ownerId);
    return this.runTx(async (query) => {
      const existing = await query<PolicyRow>(
        "select policy, proposals from space_policy where owner_id = $1 for update",
        [key],
      );
      if (existing.rows.length === 0) return null;

      let policy = parseStoredPolicy(existing.rows[0]?.policy);
      const list = parseStoredProposals(existing.rows[0]?.proposals);
      const index = list.findIndex((p) => p.id === id);
      if (index === -1) return null;

      const proposal = list[index]!;
      if (proposal.status === "pending") {
        if (action === "approve") {
          policy = mergeWorkspacePolicies(policy, proposal.patch);
        }
        const updated: PolicyProposal = {
          ...proposal,
          status: action === "approve" ? "approved" : "dismissed",
          resolvedAt: new Date().toISOString(),
        };
        list[index] = updated;
        await query(
          `update space_policy
             set policy = $2::jsonb,
                 proposals = $3::jsonb,
                 updated_at = now()
           where owner_id = $1`,
          [key, JSON.stringify(policy), JSON.stringify(list)],
        );
        return { proposal: structuredClone(updated), policy: clonePolicy(policy) };
      }

      return { proposal: structuredClone(proposal), policy: clonePolicy(policy) };
    });
  }

  async persistNodeMetadata(nodeId: string, patch: Record<string, unknown>): Promise<void> {
    await this.pool.query(
      `update node
         set metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb
       where id = $1`,
      [nodeId, JSON.stringify(patch)],
    );
  }

  async getNodeMetadata(nodeId: string): Promise<Record<string, unknown> | null> {
    const result = await this.pool.query<{ metadata: unknown }>(
      "select metadata from node where id = $1",
      [nodeId],
    );
    const raw = result.rows[0]?.metadata;
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  }
}

function ownerForWriteHook(ctx: WriteHookContext): string {
  const space =
    ctx.operation === "remember" || ctx.operation === "ingest"
      ? ctx.input.space
      : undefined;
  if (space === "team" && ctx.context?.sharedOwnerIds?.[0]) {
    return normalizePolicyOwnerId(ctx.context.sharedOwnerIds[0]);
  }
  return normalizePolicyOwnerId(ctx.context?.ownerId);
}

/** What strict enforcement refuses about one note; empty in `nudge` mode. Shared by `remember` and `share`. */
export function strictPolicyViolations(
  resolved: ResolvedWorkspacePolicy,
  note: { kind: string | undefined; type: NodeType | undefined; contentLength: number; hasEvidence: boolean; inferred: boolean },
): PolicyViolation[] {
  if (resolved.enforcement !== "strict") return [];
  const { kind } = note;
  const kindSpec = kind ? resolved.kinds[kind] : undefined;
  const registeredKinds = Object.keys(resolved.kinds);
  const effectiveType: NodeType = note.type ?? kindSpec?.baseType ?? "claim";
  const violations: PolicyViolation[] = [];

  if (kind && !kindSpec && registeredKinds.length > 0) {
    violations.push({
      check: "unknown_kind",
      message: `Unknown kind "${kind}". Registered kinds: ${registeredKinds.join(", ")}.`,
      hint: `Use a registered kind (${registeredKinds.join(", ")}) or register "${kind}" in workspace policy.`,
    });
  }
  if (kindSpec && effectiveType !== kindSpec.baseType) {
    violations.push({
      check: "kind_base_type",
      message: `Kind "${kind}" requires baseType "${kindSpec.baseType}", got "${effectiveType}".`,
      hint: `Pass type: "${kindSpec.baseType}" (or omit type so Trove aligns it automatically from kind "${kind}").`,
    });
  }
  if (note.contentLength > GIANT_CONTENT_CHARS) {
    violations.push({
      check: "oversized_atom",
      message: `Note content is ${note.contentLength} chars, exceeding the strict limit of ${GIANT_CONTENT_CHARS} chars.`,
      hint: "Ingest raw material with ingest() and remember 3–5 atomic notes citing its spans instead.",
    });
  }
  const requiresCitation = kindSpec?.requireCitation ?? CITED_FACT_TYPES.has(effectiveType);
  if (requiresCitation && !note.hasEvidence && !note.inferred) {
    violations.push({
      check: "uncited_claim",
      message: `Strict workspace policy requires citation evidence (or inferred: true) for ${
        kind ? `kind "${kind}" (${effectiveType})` : `type "${effectiveType}"`
      }.`,
      hint: UNCITED_CLAIM_HINT,
    });
  }
  return violations;
}

/**
 * Composable `TroveServiceHooks` enforcing Living Workspace Policy on writes:
 * - `beforeWrite` (`remember`): tracks `kind` for `metadata.kind`, auto-aligns
 *   `baseType` from registered `policy.kinds`, normalizes link predicates via
 *   `predicateAliases`, and in `enforcement === "strict"` rejects unknown kinds,
 *   conflicting explicit base types, oversized blobs (`> GIANT_CONTENT_CHARS`),
 *   and uncited claims lacking `inferred: true` with `PolicyViolationError` (422).
 * - `beforeWrite` (`connect`): normalizes `predicate` through `predicateAliases`.
 * - `afterMutation` (`remember`): stamps `node.metadata.kind`, persists it via
 *   `policyStore.persistNodeMetadata` (when supported), and enriches orphan hints
 *   with `kinds[kind].defaultHub` when configured.
 */
export function createPolicyHooks(policyStore: WorkspacePolicyStore): TroveServiceHooks {
  return {
    async beforeWrite(ctx) {
      if (ctx.operation !== "remember" && ctx.operation !== "connect") {
        return undefined;
      }

      const ownerId = ownerForWriteHook(ctx);
      const rawPolicy = await policyStore.getPolicy(ownerId);
      const resolved = resolveWorkspacePolicy(rawPolicy);
      ctx.meta.policyOwnerId = ownerId;
      ctx.meta.resolvedPolicy = resolved;

      if (ctx.operation === "connect") {
        const rawPredicate = ctx.input.predicate ?? "relates_to";
        const { predicate, aliasedFrom } = resolvePredicateAlias(rawPredicate, resolved);
        if (aliasedFrom) {
          ctx.meta.aliasedFrom = aliasedFrom;
          return {
            input: {
              ...ctx.input,
              predicate,
            },
          };
        }
        return undefined;
      }

      // operation === "remember"
      const nextInput = { ...ctx.input };
      let changed = false;

      const rawKind = typeof nextInput.kind === "string" ? nextInput.kind.trim() : undefined;
      const kind = rawKind && rawKind.length > 0 ? rawKind : undefined;
      if (kind !== undefined) {
        ctx.meta.kind = kind;
        ctx.meta.metadata = { kind };
        if (nextInput.kind !== kind) {
          nextInput.kind = kind;
          changed = true;
        }
      }

      const kindSpec = kind ? resolved.kinds[kind] : undefined;

      // 1. Auto-align `type` to the registered kind; strict mode refuses an explicit mismatch below.
      if (kindSpec) {
        if (nextInput.type === undefined || nextInput.type === "claim") {
          if (nextInput.type !== kindSpec.baseType) {
            nextInput.type = kindSpec.baseType;
            changed = true;
          }
        } else if (nextInput.type !== kindSpec.baseType && resolved.enforcement !== "strict") {
          nextInput.type = kindSpec.baseType;
          changed = true;
        }
      }

      // 2. Normalize any inline link predicates via `policy.predicateAliases`.
      if (nextInput.links && nextInput.links.length > 0 && Object.keys(resolved.predicateAliases).length > 0) {
        let linksChanged = false;
        const normalizedLinks = nextInput.links.map((link) => {
          const rawPred = link.predicate ?? "relates_to";
          const { predicate, aliasedFrom } = resolvePredicateAlias(rawPred, resolved);
          if (aliasedFrom) {
            linksChanged = true;
            return { ...link, predicate };
          }
          return link;
        });
        if (linksChanged) {
          nextInput.links = normalizedLinks;
          changed = true;
        }
      }

      // 3. Strict enforcement checks (none in default `nudge` mode).
      const violations = strictPolicyViolations(resolved, {
        kind,
        type: nextInput.type,
        contentLength: nextInput.content?.length ?? 0,
        hasEvidence: (nextInput.evidence?.length ?? 0) > 0,
        inferred: nextInput.inferred === true,
      });
      if (violations.length > 0) throw new PolicyViolationError(violations);

      return changed ? { input: nextInput } : undefined;
    },

    async afterMutation(ctx) {
      if (ctx.operation !== "remember") return;

      const kind = typeof ctx.meta.kind === "string" ? ctx.meta.kind : undefined;
      const resolved = ctx.meta.resolvedPolicy as ResolvedWorkspacePolicy | undefined;

      if (kind) {
        ctx.result.node.metadata = {
          ...ctx.result.node.metadata,
          kind,
        };
        if (policyStore.persistNodeMetadata) {
          await policyStore.persistNodeMetadata(ctx.result.node.id, { kind });
        }
      }

      const kindSpec = kind && resolved ? resolved.kinds[kind] : undefined;
      if (kindSpec?.defaultHub && ctx.result.action === "created" && !ctx.result.quality.checks.linked) {
        const predicate = kindSpec.predicate ?? "part_of";
        const defaultHubSlug = kindSpec.defaultHub;
        const existingHubs = ctx.result.orphanWarning?.suggestedHubs ?? [];
        const matchIndex = existingHubs.findIndex((h) => h.slug === defaultHubSlug);
        const orderedHubs =
          matchIndex >= 0
            ? [existingHubs[matchIndex]!, ...existingHubs.filter((_, i) => i !== matchIndex)]
            : [
                {
                  slug: defaultHubSlug,
                  title: defaultHubSlug,
                  type: "domain" as const,
                  degree: 0,
                },
                ...existingHubs,
              ].slice(0, 3);
        const connectHint = `connect(fromSlug: '${ctx.result.node.slug}', toSlug: '${defaultHubSlug}', predicate: '${predicate}')`;
        ctx.result.orphanWarning = {
          message:
            `Created unlinked ${kind} (${ctx.result.node.type}) "${ctx.result.node.title}" (${ctx.result.node.slug}) with 0 edges. ` +
            `Attach it to its default hub with ${connectHint}.`,
          suggestedHubs: orderedHubs,
        };
        if (ctx.result.quality.checks.unique) {
          ctx.result.quality.hint = `Link this ${kind} to its default hub with ${connectHint}.`;
        }
      }
    },
  };
}
