import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { GraphEdge, GraphNode } from "./contracts.js";
import {
  ownerScope,
  type GraphOperationContext,
  type GraphStore,
  type RecallResult,
} from "./graphCore.js";
import { withTransaction } from "./pg/helpers.js";
import type {
  TroveServiceHooks,
  WriteHookContext,
  WriteOperation,
} from "./troveService.js";

export type RecallOutcomeStatus = "pending" | "helped" | "mixed" | "misled";

export type UtilityCounts = {
  helped: number;
  misled: number;
};

export type RecallReceipt = {
  id: string;
  ownerId: string;
  actorId: string | null;
  query: string;
  asOf: string;
  scope: string;
  tokenBudget: number | null;
  atomIds: string[];
  /** Node ID -> revision ID captured when the recall ran. */
  revisionIds: Record<string, string>;
  edgeIds: string[];
  /** Node ID -> recall score captured when the recall ran. */
  scores: Record<string, number>;
  /** Optional Node ID -> slug map captured alongside the receipt for slug-based outcome reporting. */
  atomSlugs?: Record<string, string>;
  outcomeStatus: RecallOutcomeStatus;
  createdAt: string;
};

export type RecallOutcome = {
  id: string;
  ownerId: string;
  receiptId: string;
  actorId: string;
  helpedNodeIds: string[];
  misledNodeIds: string[];
  note: string | null;
  createdAt: string;
};

export const reportOutcomeInputSchema = z.object({
  receiptId: z.string().trim().min(1).max(128),
  helped: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  misled: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  note: z.string().trim().max(2000).optional(),
});

/** Store input: the voter is set by the server, so `actorId` is not in the public schema above. */
const recordOutcomeInputSchema = reportOutcomeInputSchema.extend({
  actorId: z.string().trim().min(1).max(128).optional(),
});

export type ReportOutcomeInput = z.infer<typeof recordOutcomeInputSchema>;

export type RecordOutcomeResult = {
  outcome: RecallOutcome;
  outcomeStatus: RecallOutcomeStatus;
  updatedCounts: Record<string, UtilityCounts>;
};

export type SupersededAtomDiff = {
  nodeId: string;
  slug: string;
  title: string;
  replacedByTitle?: string;
  replacedByNodeId?: string;
};

export type RevisedAtomDiff = {
  nodeId: string;
  slug: string;
  title: string;
  thenRevisionId: string;
  nowRevisionId: string;
};

export type RecallReplayResult = {
  receipt: RecallReceipt;
  nodes: GraphNode[];
  edges: GraphEdge[];
  supersededNow: SupersededAtomDiff[];
  revisedSince?: RevisedAtomDiff[];
};

export type RecallResultWithReceipt = RecallResult & {
  receiptId?: string;
  replayUrl?: string;
};

export class ReceiptNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = "RECEIPT_NOT_FOUND" as const;

  constructor(receiptId: string) {
    super(`Recall receipt not found: ${receiptId}`);
    this.name = "ReceiptNotFoundError";
  }
}

export class OutcomeValidationError extends Error {
  readonly status = 400 as const;
  readonly code: "INVALID_OUTCOME_ATOMS" | "CONFLICTING_OUTCOME_ATOMS" | "EMPTY_OUTCOME";
  readonly invalidIds?: string[];

  constructor(
    code: "INVALID_OUTCOME_ATOMS" | "CONFLICTING_OUTCOME_ATOMS" | "EMPTY_OUTCOME",
    message: string,
    invalidIds?: string[],
  ) {
    super(message);
    this.name = "OutcomeValidationError";
    this.code = code;
    if (invalidIds && invalidIds.length > 0) this.invalidIds = invalidIds;
  }
}

export interface RecallReceiptStore {
  saveReceipt(receipt: RecallReceipt): Promise<RecallReceipt>;
  getReceipt(id: string, ownerId: string | null): Promise<RecallReceipt | null>;
  listReceipts(ownerId: string | null, limit?: number): Promise<RecallReceipt[]>;
  recordOutcome(ownerId: string | null, input: ReportOutcomeInput): Promise<RecordOutcomeResult>;
  getUtilityCounts(ownerId: string | null, nodeIds: string[]): Promise<Map<string, UtilityCounts>>;
  getIdempotentResult<T = unknown>(ownerId: string | null, operation: string, key: string): Promise<T | null>;
  saveIdempotentResult(ownerId: string | null, operation: string, key: string, response: unknown): Promise<void>;
}

/**
 * Bounded Laplace-smoothed utility prior in `[-0.08, +0.08]`.
 *
 * Asymmetric by design: a misleading memory penalizes twice as strongly as a
 * helpful memory boosts, while `+5` Laplace smoothing prevents a single report
 * from wildly swinging ranking.
 */
export function computeLaplaceUtilityPrior(helped: number, misled: number): number {
  const safeHelped = Number.isFinite(helped) && helped > 0 ? helped : 0;
  const safeMisled = Number.isFinite(misled) && misled > 0 ? misled : 0;
  const raw = 0.08 * ((safeHelped - 2 * safeMisled) / (safeHelped + safeMisled + 5));
  return Math.max(-0.08, Math.min(0.08, raw));
}

export function generateReceiptId(): string {
  return `rcpt_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function normalizeOwnerKey(ownerId: string | null | undefined): string {
  return ownerId?.trim() || "";
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function deriveOutcomeStatus(helpedTotal: number, misledTotal: number): RecallOutcomeStatus {
  if (helpedTotal > 0 && misledTotal > 0) return "mixed";
  if (helpedTotal > 0) return "helped";
  if (misledTotal > 0) return "misled";
  return "pending";
}

function resolveValidatedAtomRefs(
  receipt: RecallReceipt,
  rawHelped: string[] | undefined,
  rawMisled: string[] | undefined,
  slugToNodeId: Map<string, string>,
): { helpedNodeIds: string[]; misledNodeIds: string[] } {
  const allowedIds = new Set(receipt.atomIds);
  const invalid: string[] = [];

  const resolveList = (refs: string[] | undefined): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of refs ?? []) {
      const ref = raw.trim();
      if (!ref) continue;
      let resolved: string | undefined;
      if (allowedIds.has(ref)) {
        resolved = ref;
      } else {
        const bySlug = slugToNodeId.get(ref) ?? slugToNodeId.get(ref.toLowerCase());
        if (bySlug && allowedIds.has(bySlug)) {
          resolved = bySlug;
        }
      }
      if (!resolved) {
        invalid.push(ref);
        continue;
      }
      if (!seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    }
    return out;
  };

  const helpedNodeIds = resolveList(rawHelped);
  const misledNodeIds = resolveList(rawMisled);

  if (invalid.length > 0) {
    throw new OutcomeValidationError(
      "INVALID_OUTCOME_ATOMS",
      `Outcome references atom(s) not present in receipt ${receipt.id}: ${invalid.join(", ")}`,
      invalid,
    );
  }

  const helpedSet = new Set(helpedNodeIds);
  const overlap = misledNodeIds.filter((id) => helpedSet.has(id));
  if (overlap.length > 0) {
    throw new OutcomeValidationError(
      "CONFLICTING_OUTCOME_ATOMS",
      `Atom(s) cannot be marked as both helped and misled in the same outcome: ${overlap.join(", ")}`,
      overlap,
    );
  }

  if (helpedNodeIds.length === 0 && misledNodeIds.length === 0) {
    throw new OutcomeValidationError(
      "EMPTY_OUTCOME",
      "Outcome must include at least one helped or misled atom from the receipt.",
    );
  }

  return { helpedNodeIds, misledNodeIds };
}

function computeUtilityDeltas(
  prevHelped: string[],
  prevMisled: string[],
  nextHelped: string[],
  nextMisled: string[],
): Map<string, UtilityCounts> {
  const deltas = new Map<string, UtilityCounts>();
  const bump = (nodeId: string, dHelped: number, dMisled: number) => {
    const cur = deltas.get(nodeId) ?? { helped: 0, misled: 0 };
    cur.helped += dHelped;
    cur.misled += dMisled;
    deltas.set(nodeId, cur);
  };
  for (const id of prevHelped) bump(id, -1, 0);
  for (const id of prevMisled) bump(id, 0, -1);
  for (const id of nextHelped) bump(id, 1, 0);
  for (const id of nextMisled) bump(id, 0, 1);
  return deltas;
}

export class InMemoryReceiptStore implements RecallReceiptStore {
  private readonly receipts = new Map<string, RecallReceipt>();
  private readonly outcomes = new Map<string, Map<string, RecallOutcome>>();
  private readonly utilityByOwner = new Map<string, Map<string, UtilityCounts>>();
  private readonly idempotency = new Map<string, unknown>();

  async saveReceipt(receipt: RecallReceipt): Promise<RecallReceipt> {
    const existing = this.receipts.get(receipt.id);
    if (existing) return cloneJson(existing);
    const normalized: RecallReceipt = {
      ...cloneJson(receipt),
      ownerId: normalizeOwnerKey(receipt.ownerId),
    };
    this.receipts.set(normalized.id, normalized);
    return cloneJson(normalized);
  }

  async getReceipt(id: string, ownerId: string | null): Promise<RecallReceipt | null> {
    const receipt = this.receipts.get(id);
    if (!receipt) return null;
    if (ownerId !== null && receipt.ownerId !== normalizeOwnerKey(ownerId)) {
      return null;
    }
    return cloneJson(receipt);
  }

  async listReceipts(ownerId: string | null, limit = 20): Promise<RecallReceipt[]> {
    const cap = Math.max(1, Math.min(100, Math.floor(limit)));
    const expectedOwner = ownerId === null ? null : normalizeOwnerKey(ownerId);
    const matches = [...this.receipts.values()]
      .filter((receipt) => expectedOwner === null || receipt.ownerId === expectedOwner)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, cap);
    return matches.map((receipt) => cloneJson(receipt));
  }

  async recordOutcome(ownerId: string | null, rawInput: ReportOutcomeInput): Promise<RecordOutcomeResult> {
    const input = recordOutcomeInputSchema.parse(rawInput);
    const receipt = this.receipts.get(input.receiptId);
    if (!receipt || (ownerId !== null && receipt.ownerId !== normalizeOwnerKey(ownerId))) {
      throw new ReceiptNotFoundError(input.receiptId);
    }

    const slugToNodeId = new Map<string, string>();
    if (receipt.atomSlugs) {
      for (const [nodeId, slug] of Object.entries(receipt.atomSlugs)) {
        slugToNodeId.set(slug, nodeId);
        slugToNodeId.set(slug.toLowerCase(), nodeId);
      }
    }

    const { helpedNodeIds, misledNodeIds } = resolveValidatedAtomRefs(
      receipt,
      input.helped,
      input.misled,
      slugToNodeId,
    );

    const actorId = input.actorId?.trim() || "anonymous";
    let byActor = this.outcomes.get(receipt.id);
    if (!byActor) {
      byActor = new Map<string, RecallOutcome>();
      this.outcomes.set(receipt.id, byActor);
    }

    const previous = byActor.get(actorId);
    const deltas = computeUtilityDeltas(
      previous?.helpedNodeIds ?? [],
      previous?.misledNodeIds ?? [],
      helpedNodeIds,
      misledNodeIds,
    );

    const nowIso = new Date().toISOString();
    const outcome: RecallOutcome = {
      id: previous?.id ?? randomUUID(),
      ownerId: receipt.ownerId,
      receiptId: receipt.id,
      actorId,
      helpedNodeIds,
      misledNodeIds,
      note: input.note ?? null,
      createdAt: previous?.createdAt ?? nowIso,
    };
    byActor.set(actorId, outcome);

    let ownerCounts = this.utilityByOwner.get(receipt.ownerId);
    if (!ownerCounts) {
      ownerCounts = new Map<string, UtilityCounts>();
      this.utilityByOwner.set(receipt.ownerId, ownerCounts);
    }

    const updatedCounts: Record<string, UtilityCounts> = {};
    for (const [nodeId, delta] of deltas.entries()) {
      const current = ownerCounts.get(nodeId) ?? { helped: 0, misled: 0 };
      const next: UtilityCounts = {
        helped: Math.max(0, current.helped + delta.helped),
        misled: Math.max(0, current.misled + delta.misled),
      };
      ownerCounts.set(nodeId, next);
      updatedCounts[nodeId] = { ...next };
    }

    let helpedTotal = 0;
    let misledTotal = 0;
    for (const entry of byActor.values()) {
      helpedTotal += entry.helpedNodeIds.length;
      misledTotal += entry.misledNodeIds.length;
    }
    const outcomeStatus = deriveOutcomeStatus(helpedTotal, misledTotal);
    receipt.outcomeStatus = outcomeStatus;

    return {
      outcome: cloneJson(outcome),
      outcomeStatus,
      updatedCounts,
    };
  }

  async getUtilityCounts(ownerId: string | null, nodeIds: string[]): Promise<Map<string, UtilityCounts>> {
    const result = new Map<string, UtilityCounts>();
    if (nodeIds.length === 0) return result;
    const uniqueIds = [...new Set(nodeIds)];

    if (ownerId !== null) {
      const ownerCounts = this.utilityByOwner.get(normalizeOwnerKey(ownerId));
      if (!ownerCounts) return result;
      for (const nodeId of uniqueIds) {
        const counts = ownerCounts.get(nodeId);
        if (counts) result.set(nodeId, { ...counts });
      }
      return result;
    }

    // Unscoped/superuser read: check unscoped bucket first, otherwise aggregate matching nodeIds.
    const unscoped = this.utilityByOwner.get("");
    for (const nodeId of uniqueIds) {
      const direct = unscoped?.get(nodeId);
      if (direct) {
        result.set(nodeId, { ...direct });
        continue;
      }
      let helped = 0;
      let misled = 0;
      let found = false;
      for (const bucket of this.utilityByOwner.values()) {
        const counts = bucket.get(nodeId);
        if (counts) {
          helped += counts.helped;
          misled += counts.misled;
          found = true;
        }
      }
      if (found) result.set(nodeId, { helped, misled });
    }
    return result;
  }

  private idempotencyKey(ownerId: string | null, operation: string, key: string): string {
    return `${normalizeOwnerKey(ownerId)}::${operation}::${key}`;
  }

  async getIdempotentResult<T = unknown>(
    ownerId: string | null,
    operation: string,
    key: string,
  ): Promise<T | null> {
    const composite = this.idempotencyKey(ownerId, operation, key);
    if (!this.idempotency.has(composite)) return null;
    return cloneJson(this.idempotency.get(composite)) as T;
  }

  async saveIdempotentResult(
    ownerId: string | null,
    operation: string,
    key: string,
    response: unknown,
  ): Promise<void> {
    const composite = this.idempotencyKey(ownerId, operation, key);
    if (this.idempotency.has(composite)) return;
    this.idempotency.set(composite, cloneJson(response));
  }
}

type PgPoolLike = Pick<pg.Pool, "query" | "connect">;

type ReceiptRow = {
  id: string;
  owner_id: string;
  actor_id: string | null;
  query: string;
  as_of: string | Date;
  scope: string;
  token_budget: number | null;
  atom_ids: string[];
  revision_ids: Record<string, string> | null;
  edge_ids: string[] | null;
  scores: Record<string, number> | null;
  outcome_status: string;
  created_at: string | Date;
};

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToReceipt(row: ReceiptRow): RecallReceipt {
  const status = row.outcome_status;
  const outcomeStatus: RecallOutcomeStatus =
    status === "helped" || status === "mixed" || status === "misled" ? status : "pending";
  return {
    id: row.id,
    ownerId: row.owner_id,
    actorId: row.actor_id,
    query: row.query,
    asOf: toIso(row.as_of),
    scope: row.scope,
    tokenBudget: row.token_budget,
    atomIds: row.atom_ids ?? [],
    revisionIds: row.revision_ids ?? {},
    edgeIds: row.edge_ids ?? [],
    scores: row.scores ?? {},
    outcomeStatus,
    createdAt: toIso(row.created_at),
  };
}

export class PgReceiptStore implements RecallReceiptStore {
  constructor(private readonly pool: PgPoolLike) {}

  async saveReceipt(receipt: RecallReceipt): Promise<RecallReceipt> {
    const ownerId = normalizeOwnerKey(receipt.ownerId);
    const asOf = receipt.asOf || new Date().toISOString();
    const createdAt = receipt.createdAt || asOf;
    const { rows } = await this.pool.query<ReceiptRow>(
      `insert into recall_receipt (
         id, owner_id, actor_id, query, as_of, scope, token_budget,
         atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at
       )
       values ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8::text[], $9::jsonb, $10::text[], $11::jsonb, $12, $13::timestamptz)
       on conflict (id) do nothing
       returning id, owner_id, actor_id, query, as_of, scope, token_budget,
                 atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at`,
      [
        receipt.id,
        ownerId,
        receipt.actorId,
        receipt.query,
        asOf,
        receipt.scope || "mine",
        receipt.tokenBudget,
        receipt.atomIds,
        JSON.stringify(receipt.revisionIds ?? {}),
        receipt.edgeIds ?? [],
        JSON.stringify(receipt.scores ?? {}),
        receipt.outcomeStatus || "pending",
        createdAt,
      ],
    );
    if (rows[0]) {
      const saved = rowToReceipt(rows[0]);
      if (receipt.atomSlugs) saved.atomSlugs = { ...receipt.atomSlugs };
      return saved;
    }
    const existing = await this.getReceipt(receipt.id, null);
    return existing ?? { ...receipt, ownerId, asOf, createdAt };
  }

  async getReceipt(id: string, ownerId: string | null): Promise<RecallReceipt | null> {
    const queryResult = ownerId !== null
      ? await this.pool.query<ReceiptRow>(
          `select id, owner_id, actor_id, query, as_of, scope, token_budget,
                  atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at
           from recall_receipt
           where id = $1 and owner_id = $2`,
          [id, normalizeOwnerKey(ownerId)],
        )
      : await this.pool.query<ReceiptRow>(
          `select id, owner_id, actor_id, query, as_of, scope, token_budget,
                  atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at
           from recall_receipt
           where id = $1`,
          [id],
        );
    return queryResult.rows[0] ? rowToReceipt(queryResult.rows[0]) : null;
  }

  async listReceipts(ownerId: string | null, limit = 20): Promise<RecallReceipt[]> {
    const cap = Math.max(1, Math.min(100, Math.floor(limit)));
    const queryResult = ownerId !== null
      ? await this.pool.query<ReceiptRow>(
          `select id, owner_id, actor_id, query, as_of, scope, token_budget,
                  atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at
           from recall_receipt
           where owner_id = $1
           order by created_at desc, id desc
           limit $2`,
          [normalizeOwnerKey(ownerId), cap],
        )
      : await this.pool.query<ReceiptRow>(
          `select id, owner_id, actor_id, query, as_of, scope, token_budget,
                  atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at
           from recall_receipt
           order by created_at desc, id desc
           limit $1`,
          [cap],
        );
    return queryResult.rows.map(rowToReceipt);
  }

  async recordOutcome(ownerId: string | null, rawInput: ReportOutcomeInput): Promise<RecordOutcomeResult> {
    const input = recordOutcomeInputSchema.parse(rawInput);

    return withTransaction(this.pool, async (client) => {
      const receiptRes = ownerId !== null
        ? await client.query<ReceiptRow>(
            `select id, owner_id, actor_id, query, as_of, scope, token_budget,
                    atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at
             from recall_receipt
             where id = $1 and owner_id = $2
             for update`,
            [input.receiptId, normalizeOwnerKey(ownerId)],
          )
        : await client.query<ReceiptRow>(
            `select id, owner_id, actor_id, query, as_of, scope, token_budget,
                    atom_ids, revision_ids, edge_ids, scores, outcome_status, created_at
             from recall_receipt
             where id = $1
             for update`,
            [input.receiptId],
          );

      const receiptRow = receiptRes.rows[0];
      if (!receiptRow) {
        throw new ReceiptNotFoundError(input.receiptId);
      }
      const receipt = rowToReceipt(receiptRow);

      // Resolve slugs for atoms belonging to this receipt when caller passes slugs instead of IDs.
      const slugToNodeId = new Map<string, string>();
      const allowedSet = new Set(receipt.atomIds);
      const allRefs = [...(input.helped ?? []), ...(input.misled ?? [])];
      const needsSlugLookup = allRefs.some((ref) => !allowedSet.has(ref.trim()));
      if (needsSlugLookup && receipt.atomIds.length > 0) {
        const slugRes = await client.query<{ id: string; slug: string }>(
          `select id::text as id, slug
           from node
           where id::text = any($1::text[])`,
          [receipt.atomIds],
        );
        for (const row of slugRes.rows) {
          slugToNodeId.set(row.slug, row.id);
          slugToNodeId.set(row.slug.toLowerCase(), row.id);
        }
      }

      const { helpedNodeIds, misledNodeIds } = resolveValidatedAtomRefs(
        receipt,
        input.helped,
        input.misled,
        slugToNodeId,
      );

      const actorId = input.actorId?.trim() || "anonymous";
      const prevRes = await client.query<{ helped_node_ids: string[]; misled_node_ids: string[] }>(
        `select helped_node_ids, misled_node_ids
         from recall_outcome
         where receipt_id = $1 and actor_id = $2
         for update`,
        [receipt.id, actorId],
      );
      const prev = prevRes.rows[0];

      const upsertRes = await client.query<{
        id: string;
        owner_id: string;
        receipt_id: string;
        actor_id: string;
        helped_node_ids: string[];
        misled_node_ids: string[];
        note: string | null;
        created_at: string | Date;
      }>(
        `insert into recall_outcome (
           owner_id, receipt_id, actor_id, helped_node_ids, misled_node_ids, note
         )
         values ($1, $2, $3, $4::text[], $5::text[], $6)
         on conflict (receipt_id, actor_id) do update
           set helped_node_ids = excluded.helped_node_ids,
               misled_node_ids = excluded.misled_node_ids,
               note = excluded.note
         returning id::text as id, owner_id, receipt_id, actor_id,
                   helped_node_ids, misled_node_ids, note, created_at`,
        [receipt.ownerId, receipt.id, actorId, helpedNodeIds, misledNodeIds, input.note ?? null],
      );
      const row = upsertRes.rows[0]!;
      const outcome: RecallOutcome = {
        id: row.id,
        ownerId: row.owner_id,
        receiptId: row.receipt_id,
        actorId: row.actor_id,
        helpedNodeIds: row.helped_node_ids ?? [],
        misledNodeIds: row.misled_node_ids ?? [],
        note: row.note,
        createdAt: toIso(row.created_at),
      };

      const deltas = computeUtilityDeltas(
        prev?.helped_node_ids ?? [],
        prev?.misled_node_ids ?? [],
        helpedNodeIds,
        misledNodeIds,
      );

      const updatedCounts: Record<string, UtilityCounts> = {};
      for (const [nodeId, delta] of deltas.entries()) {
        if (delta.helped === 0 && delta.misled === 0) continue;
        const countRes = await client.query<{ id: string; helped_count: number; misled_count: number }>(
          `update node
           set helped_count = greatest(0, helped_count + $2),
               misled_count = greatest(0, misled_count + $3)
           where id::text = $1
           returning id::text as id, helped_count, misled_count`,
          [nodeId, delta.helped, delta.misled],
        );
        if (countRes.rows[0]) {
          updatedCounts[nodeId] = {
            helped: Number(countRes.rows[0].helped_count),
            misled: Number(countRes.rows[0].misled_count),
          };
        }
      }

      const totalsRes = await client.query<{ helped_total: number; misled_total: number }>(
        `select
           coalesce(sum(cardinality(helped_node_ids)), 0)::int as helped_total,
           coalesce(sum(cardinality(misled_node_ids)), 0)::int as misled_total
         from recall_outcome
         where receipt_id = $1`,
        [receipt.id],
      );
      const outcomeStatus = deriveOutcomeStatus(
        Number(totalsRes.rows[0]?.helped_total ?? 0),
        Number(totalsRes.rows[0]?.misled_total ?? 0),
      );

      await client.query(
        `update recall_receipt
         set outcome_status = $2
         where id = $1`,
        [receipt.id, outcomeStatus],
      );

      return { outcome, outcomeStatus, updatedCounts };
    });
  }

  async getUtilityCounts(_ownerId: string | null, nodeIds: string[]): Promise<Map<string, UtilityCounts>> {
    const result = new Map<string, UtilityCounts>();
    const uniqueIds = [...new Set(nodeIds.filter((id) => id.trim().length > 0))];
    if (uniqueIds.length === 0) return result;

    const { rows } = await this.pool.query<{ id: string; helped_count: number; misled_count: number }>(
      `select id::text as id, helped_count, misled_count
       from node
       where id::text = any($1::text[])`,
      [uniqueIds],
    );
    for (const row of rows) {
      result.set(row.id, {
        helped: Number(row.helped_count ?? 0),
        misled: Number(row.misled_count ?? 0),
      });
    }
    return result;
  }

  async getIdempotentResult<T = unknown>(
    ownerId: string | null,
    operation: string,
    key: string,
  ): Promise<T | null> {
    const { rows } = await this.pool.query<{ response: T }>(
      `select response
       from write_idempotency
       where owner_id = $1 and operation = $2 and idempotency_key = $3`,
      [normalizeOwnerKey(ownerId), operation, key],
    );
    return rows[0] ? (rows[0].response as T) : null;
  }

  async saveIdempotentResult(
    ownerId: string | null,
    operation: string,
    key: string,
    response: unknown,
  ): Promise<void> {
    await this.pool.query(
      `insert into write_idempotency (owner_id, operation, idempotency_key, response)
       values ($1, $2, $3, $4::jsonb)
       on conflict (owner_id, operation, idempotency_key) do nothing`,
      [normalizeOwnerKey(ownerId), operation, key, JSON.stringify(response)],
    );
  }
}

export type CreateReceiptHooksOptions = {
  /** Optional base URL prefix for replayUrl (default: "" -> "/graph?receipt=<id>"). */
  replayBaseUrl?: string;
  /** Default scope label stored on receipts when sharedOwnerIds is empty (default: "mine"). */
  defaultScope?: string;
  /** Optional custom receipt ID generator (default: generateReceiptId). */
  generateReceiptId?: () => string;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
  /** Optional fallback idempotency key when not passed on command options or input. */
  idempotencyKey?: string;
};

const IDEMPOTENCY_META_KEY = "__troveIdempotency";

type IdempotencyMeta = {
  key: string;
  ownerId: string;
};

function resolveWriteOwnerId(
  operation: WriteOperation,
  input: unknown,
  context: GraphOperationContext | undefined,
): string {
  const space =
    (operation === "remember" || operation === "ingest") &&
    input &&
    typeof input === "object" &&
    "space" in input
      ? (input as { space?: "mine" | "team" }).space
      : undefined;
  if (space === "team" && context?.sharedOwnerIds?.[0]) {
    return normalizeOwnerKey(context.sharedOwnerIds[0]);
  }
  return normalizeOwnerKey(context?.ownerId);
}

function extractIdempotencyKey(
  ctx: WriteHookContext,
  options?: CreateReceiptHooksOptions,
): string | null {
  const fromInput =
    ctx.input && typeof ctx.input === "object" && "idempotencyKey" in ctx.input
      ? (ctx.input as { idempotencyKey?: unknown }).idempotencyKey
      : undefined;
  const candidate = ctx.idempotencyKey ?? fromInput ?? options?.idempotencyKey;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Composable `TroveServiceHooks` adding:
 * - `beforeWrite` / `afterMutation`: safe retry deduplication via `idempotencyKey`.
 * - `afterRecall`: immutable `recall_receipt` stamping (`id: "rcpt_..."`), attaching
 *   `receiptId` and `replayUrl: "/graph?receipt=<id>"` onto the recall result.
 */
export function createReceiptAndIdempotencyHooks(
  receiptStore: RecallReceiptStore,
  options?: CreateReceiptHooksOptions,
): TroveServiceHooks {
  const receiptFields = () => {
    const receiptId = options?.generateReceiptId?.() ?? generateReceiptId();
    const base = options?.replayBaseUrl?.replace(/\/$/, "") ?? "";
    return { receiptId, replayUrl: `${base}/graph?receipt=${encodeURIComponent(receiptId)}` };
  };
  return {
    async beforeWrite(ctx) {
      const key = extractIdempotencyKey(ctx, options);
      if (!key) return;
      const ownerId = resolveWriteOwnerId(ctx.operation, ctx.input, ctx.context);
      const cached = await receiptStore.getIdempotentResult(ownerId, ctx.operation, key);
      if (cached !== null) {
        return {
          shortCircuitResult: cached as never,
        };
      }
      ctx.meta[IDEMPOTENCY_META_KEY] = { key, ownerId } satisfies IdempotencyMeta;
    },

    async afterMutation(ctx) {
      const meta = ctx.meta[IDEMPOTENCY_META_KEY] as IdempotencyMeta | undefined;
      if (!meta) return;
      await receiptStore.saveIdempotentResult(meta.ownerId, ctx.operation, meta.key, ctx.result);
    },

    beforeRecall(ctx) {
      const fields = receiptFields();
      ctx.meta.receiptFields = fields;
      // Reserve the serialized receipt fields and their leading comma.
      ctx.meta.reservedResponseChars = JSON.stringify(fields).length - 1;
    },

    async afterRecall(ctx) {
      const nowDate = options?.now ? options.now() : new Date();
      const asOf = nowDate.toISOString();
      const { receiptId: id, replayUrl } = (ctx.meta.receiptFields as ReturnType<typeof receiptFields> | undefined) ?? receiptFields();
      const ownerId = normalizeOwnerKey(ctx.ownerId ?? ctx.context?.ownerId);

      const atomIds: string[] = [];
      const revisionIds: Record<string, string> = {};
      const scores: Record<string, number> = {};
      const atomSlugs: Record<string, string> = {};

      for (const atom of ctx.result.atoms) {
        atomIds.push(atom.node.id);
        if (atom.node.revisionId) revisionIds[atom.node.id] = atom.node.revisionId;
        scores[atom.node.id] = atom.score;
        if (atom.node.slug) atomSlugs[atom.node.id] = atom.node.slug;
      }

      const edgeIds = ctx.result.edges.map((edge) => edge.id);
      const scope = ctx.context?.sharedOwnerIds?.length
        ? "all"
        : (options?.defaultScope ?? "mine");

      const receipt: RecallReceipt = {
        id,
        ownerId,
        actorId: ctx.context?.actorId ?? null,
        query: ctx.input.query,
        asOf,
        scope,
        tokenBudget: ctx.result.tokenBudget ?? ctx.input.tokenBudget ?? null,
        atomIds,
        revisionIds,
        edgeIds,
        scores,
        atomSlugs,
        outcomeStatus: "pending",
        createdAt: asOf,
      };

      await receiptStore.saveReceipt(receipt);

      const augmented = ctx.result as RecallResultWithReceipt;
      augmented.receiptId = id;
      augmented.replayUrl = replayUrl;
      augmented.spentTokens = Math.ceil(JSON.stringify(augmented).length / 4);
    },
  };
}

function toGraphNode(node: GraphNode): GraphNode {
  return {
    id: node.id,
    type: node.type,
    slug: node.slug,
    title: node.title,
    summary: node.summary,
    content: node.content,
    revisionId: node.revisionId,
    updatedAt: node.updatedAt,
    accessCount: node.accessCount,
    lastAccessedAt: node.lastAccessedAt,
    ...(node.metadata !== undefined ? { metadata: node.metadata } : {}),
  };
}

/**
 * Hydrate an immutable recall receipt into a 1-click Then-vs-Now causal replay
 * payload (`nodes`, `edges`, and any atoms superseded or revised since `asOf`).
 */
export async function buildRecallReplay(
  receiptStore: RecallReceiptStore,
  store: GraphStore,
  receiptId: string,
  context?: GraphOperationContext,
): Promise<RecallReplayResult | null> {
  const scope = ownerScope(context);
  const receiptOwnerId = scope.scoped ? scope.ownerId : null;
  const receipt = await receiptStore.getReceipt(receiptId, receiptOwnerId);
  if (!receipt) return null;

  const uniqueAtomIds = [...new Set(receipt.atomIds)];
  const atomIdSet = new Set(uniqueAtomIds);
  const receiptEdgeIdSet = new Set(receipt.edgeIds);

  // Hydrate all recalled atoms without perturbing activation counts, plus check supersession in parallel.
  const [readResults, supersededMap, neighborhoods] = await Promise.all([
    Promise.all(
      uniqueAtomIds.map(async (nodeId) => {
        const current = await store.read({ nodeId }, context, { trackAccess: false });
        if (current) return current;
        // Fallback to historical snapshot if the atom was tombstoned after the receipt was stamped.
        return store.read({ nodeId, asOf: receipt.asOf }, context, { trackAccess: false });
      }),
    ),
    uniqueAtomIds.length > 0
      ? store.supersededBy(uniqueAtomIds, context)
      : Promise.resolve(new Map<string, { byNodeId: string; byTitle: string }>()),
    Promise.all(
      uniqueAtomIds.map((nodeId) =>
        store.neighborhood({ nodeId, depth: 1, includeExpired: true }, context),
      ),
    ),
  ]);

  const nodes: GraphNode[] = [];
  const nodeById = new Map<string, GraphNode>();
  for (const readNode of readResults) {
    if (!readNode) continue;
    const clean = toGraphNode(readNode);
    nodes.push(clean);
    nodeById.set(clean.id, clean);
  }

  // Collect edges that were stamped on the receipt OR actively connect recalled atoms.
  const edgeById = new Map<string, GraphEdge>();
  for (const hood of neighborhoods) {
    for (const edge of hood.edges) {
      if (edgeById.has(edge.id)) continue;
      const inReceipt = receiptEdgeIdSet.has(edge.id);
      const connectsAtoms =
        atomIdSet.has(edge.fromNodeId) && atomIdSet.has(edge.toNodeId) && !edge.expiredAt;
      if (inReceipt || connectsAtoms) {
        edgeById.set(edge.id, edge);
      }
    }
  }

  const supersededNow: SupersededAtomDiff[] = [];
  for (const nodeId of uniqueAtomIds) {
    const sup = supersededMap.get(nodeId);
    if (!sup) continue;
    const node = nodeById.get(nodeId);
    supersededNow.push({
      nodeId,
      slug: node?.slug ?? receipt.atomSlugs?.[nodeId] ?? nodeId,
      title: node?.title ?? receipt.atomSlugs?.[nodeId] ?? nodeId,
      ...(sup.byTitle ? { replacedByTitle: sup.byTitle } : {}),
      ...(sup.byNodeId ? { replacedByNodeId: sup.byNodeId } : {}),
    });
  }

  const revisedSince: RevisedAtomDiff[] = [];
  for (const node of nodes) {
    const thenRevisionId = receipt.revisionIds[node.id];
    if (thenRevisionId && node.revisionId && thenRevisionId !== node.revisionId) {
      revisedSince.push({
        nodeId: node.id,
        slug: node.slug,
        title: node.title,
        thenRevisionId,
        nowRevisionId: node.revisionId,
      });
    }
  }

  return {
    receipt,
    nodes,
    edges: [...edgeById.values()],
    supersededNow,
    ...(revisedSince.length > 0 ? { revisedSince } : {}),
  };
}
