/**
 * Built-in personal-space quota cleanup: discover safe notes to retire and
 * largest imported sources to remove, soft-retire notes via `forget`, and
 * safely hard-delete sources in strict foreign-key order.
 *
 * Every operation here strips `sharedOwnerIds` so cleanup ONLY inspects or
 * mutates the caller's personal space and never touches a shared team space.
 */

import { z } from "zod";
import { forget } from "./agentOps.js";
import type {
  CleanupCandidatesResult,
  CleanupNoteCandidate,
  CleanupSourceCandidate,
  DeleteSourcesResult,
  GraphOperationContext,
  GraphStore,
} from "./graphCore.js";

export type {
  CleanupCandidatesResult,
  CleanupNoteCandidate,
  CleanupSourceCandidate,
  DeleteSourcesResult,
};

export const CLEANUP_MAX_NOTES = 50;
export const CLEANUP_MAX_SOURCES = 30;
export const CLEANUP_UNUSED_AGE_DAYS = 14;
export const CLEANUP_UNUSED_AGE_MS = CLEANUP_UNUSED_AGE_DAYS * 86_400_000;

export const retireNotesInputSchema = z.object({
  nodeIds: z.array(z.string().min(1)).min(1).max(50),
  reason: z.string().max(240).optional(),
});

export const deleteSourcesInputSchema = z.object({
  sourceIds: z.array(z.string().min(1)).min(1).max(20),
});

export type RawSupersededNote = {
  nodeId: string;
  slug: string;
  title: string;
  updatedAt: string;
  accessCount: number;
  byTitle: string | null;
};

export type RawDuplicateNote = {
  nodeId: string;
  slug: string;
  title: string;
  updatedAt: string;
  accessCount: number;
  otherTitle: string | null;
  source: "reconcile" | "title";
};

export type RawUnusedNote = {
  nodeId: string;
  slug: string;
  title: string;
  updatedAt: string;
  accessCount: number;
  degree: number;
};

function shortTitle(title: string | null | undefined): string {
  const cleaned = (title ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}…` : cleaned;
}

/**
 * Deduplicate and prioritize cleanup note candidates across both storage
 * drivers with consistent plain-language reasons:
 *   1. superseded (safest: already replaced by a newer note)
 *   2. duplicate  (reconcile duplicate or duplicate title)
 *   3. unused     (never accessed; >14d old first, then lowest-degree / oldest)
 */
export function assembleCleanupNoteCandidates(input: {
  superseded: RawSupersededNote[];
  duplicates: RawDuplicateNote[];
  unused: RawUnusedNote[];
  nowMs?: number;
  limit?: number;
}): CleanupNoteCandidate[] {
  const limit = input.limit ?? CLEANUP_MAX_NOTES;
  const nowMs = input.nowMs ?? Date.now();
  const seen = new Set<string>();
  const out: CleanupNoteCandidate[] = [];

  for (const row of input.superseded) {
    if (out.length >= limit) break;
    if (seen.has(row.nodeId)) continue;
    seen.add(row.nodeId);
    const by = shortTitle(row.byTitle);
    out.push({
      nodeId: row.nodeId,
      slug: row.slug,
      title: row.title,
      category: "superseded",
      reason: by ? `Replaced by "${by}"` : "Replaced by newer note",
      updatedAt: row.updatedAt,
      accessCount: row.accessCount,
    });
  }

  for (const row of input.duplicates) {
    if (out.length >= limit) break;
    if (seen.has(row.nodeId)) continue;
    seen.add(row.nodeId);
    const other = shortTitle(row.otherTitle);
    const reason = row.source === "reconcile"
      ? (other ? `Possible duplicate of "${other}"` : "Possible duplicate")
      : "Shares title with a newer note";
    out.push({
      nodeId: row.nodeId,
      slug: row.slug,
      title: row.title,
      category: "duplicate",
      reason,
      updatedAt: row.updatedAt,
      accessCount: row.accessCount,
    });
  }

  const cutoffMs = nowMs - CLEANUP_UNUSED_AGE_MS;
  const sortedUnused = [...input.unused].sort((left, right) => {
    const leftOld = Date.parse(left.updatedAt) <= cutoffMs ? 0 : 1;
    const rightOld = Date.parse(right.updatedAt) <= cutoffMs ? 0 : 1;
    if (leftOld !== rightOld) return leftOld - rightOld;
    if (left.degree !== right.degree) return left.degree - right.degree;
    return left.updatedAt.localeCompare(right.updatedAt) || left.nodeId.localeCompare(right.nodeId);
  });

  for (const row of sortedUnused) {
    if (out.length >= limit) break;
    if (seen.has(row.nodeId)) continue;
    seen.add(row.nodeId);
    out.push({
      nodeId: row.nodeId,
      slug: row.slug,
      title: row.title,
      category: "unused",
      reason: "Never used",
      updatedAt: row.updatedAt,
      accessCount: row.accessCount,
    });
  }

  return out;
}

/** Force personal-space scoping (never reads or mutates shared team spaces). */
export function personalCleanupContext(context?: GraphOperationContext): GraphOperationContext | undefined {
  if (!context) return undefined;
  return { ...context, sharedOwnerIds: undefined };
}

export async function discoverCleanupCandidates(
  store: GraphStore,
  context?: GraphOperationContext,
): Promise<CleanupCandidatesResult> {
  return store.cleanupCandidates(personalCleanupContext(context));
}

function isNotFoundOrInvalidId(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message.startsWith("forget: no node with id ")) return true;
  const code = (error as { code?: unknown }).code;
  return code === "22P02";
}

export async function retireCleanupNotes(
  store: GraphStore,
  nodeIds: string[],
  context?: GraphOperationContext,
): Promise<{ retired: number; skipped: number; retiredIds: string[] }> {
  const personal = personalCleanupContext(context);
  const uniqueIds = [...new Set(nodeIds)];
  let retired = 0;
  let skipped = 0;
  const retiredIds: string[] = [];

  for (const nodeId of uniqueIds) {
    try {
      const result = await forget(store, { nodeIds: [nodeId] }, personal);
      if (result.tombstoned > 0) {
        retired += result.tombstoned;
        retiredIds.push(nodeId);
      } else {
        skipped += 1;
      }
    } catch (error) {
      if (isNotFoundOrInvalidId(error)) {
        skipped += 1;
        continue;
      }
      throw error;
    }
  }

  return { retired, skipped, retiredIds };
}

export async function deleteCleanupSources(
  store: GraphStore,
  sourceIds: string[],
  context?: GraphOperationContext,
): Promise<DeleteSourcesResult> {
  return store.deleteSources(sourceIds, personalCleanupContext(context));
}
