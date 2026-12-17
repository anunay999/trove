import { Hono, type Context as HonoContext } from "hono";
import { z } from "zod";
import {
  isAdminCaller,
  operationContextFromAuth,
  type AuthContext,
  type TroveScope,
} from "../auth.js";
import {
  appendThreadEventsInputSchema,
  threadEventInputSchema,
} from "../contracts.js";
import { ownerScope, type GraphOperationContext, type GraphStore } from "../graphCore.js";
import { consolidateSummariesRequest, extractThreadRequest } from "../jobs.js";
import {
  OrgValidationError,
  SpaceSuspendedError,
  type OrgStore,
} from "../orgStore.js";
import { parseOtlpTraceRequest } from "../otelIngest.js";
import {
  runCrossSummaryConsolidation,
  runThreadExtraction,
  type CrossSummaryConsolidationResult,
  type SpaceByPathResolver,
  type StrategyLlmCompleter,
  type ThreadExtractionResult,
} from "../strategies.js";
import type { ThreadEventInput, ThreadStore } from "../threadStore.js";
import {
  DEFAULT_MEMORY_STRATEGIES,
  normalizePolicyOwnerId,
  resolveEffectiveWorkspacePolicy,
  resolveWorkspacePolicy,
  type MemoryStrategyConfig,
  type WorkspacePolicyStore,
} from "../workspacePolicy.js";

export type ThreadsRouteDeps = {
  store: GraphStore;
  threadStore: ThreadStore;
  policyStore: WorkspacePolicyStore;
  orgStore?: OrgStore | null;
  resolveSpaceByPath?: SpaceByPathResolver | null;
  /** Optional injectable LLM completer for synchronous flush (defaults to provider from env). */
  strategyLlm?: StrategyLlmCompleter | null;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
};

const EXTRACTION_KINDS = new Set(["summary", "semantic_facts", "preferences", "episodes"]);

const sessionIdSchema = z.string().trim().min(1).max(256);

const batchEventsBodySchema = z.object({
  events: z.array(threadEventInputSchema).min(1).max(500),
  autoExtract: z.boolean().optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
});

const singleEventBodySchema = threadEventInputSchema.extend({
  autoExtract: z.boolean().optional(),
});

const flushThreadBodySchema = z.object({
  async: z.boolean().default(false),
  strategies: z.array(z.string().trim().min(1)).optional(),
  consolidate: z.boolean().default(false),
  sessionEnded: z.boolean().default(true),
  force: z.boolean().default(true),
});

function isTruthyQuery(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

function parseOptionalIntQuery(
  raw: string | undefined,
  opts: { min: number; max: number; label: string },
): number | undefined | Response {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < opts.min || parsed > opts.max) {
    return Response.json(
      { error: "invalid_input", message: `${opts.label} must be an integer between ${opts.min} and ${opts.max}.` },
      { status: 400 },
    );
  }
  return parsed;
}

function buildOwnerChain(
  ownerId: string | null,
  ancestorSpaceIds?: readonly string[],
  sharedOwnerIds?: readonly string[],
): string[] {
  const leafKey = normalizePolicyOwnerId(ownerId);
  const rawAncestors = ancestorSpaceIds && ancestorSpaceIds.length > 0
    ? ancestorSpaceIds
    : (sharedOwnerIds ?? []);
  const rootToParent = [...rawAncestors]
    .reverse()
    .map((id) => normalizePolicyOwnerId(id))
    .filter((id) => id.length > 0 && id !== leafKey);
  return [...new Set([...rootToParent, leafKey])];
}

async function resolveEffectiveThreadStrategies(
  policyStore: WorkspacePolicyStore,
  ownerChain: string[],
): Promise<MemoryStrategyConfig[]> {
  const effective = await resolveEffectiveWorkspacePolicy(policyStore, ownerChain);
  const resolved = resolveWorkspacePolicy(effective);
  const all = resolved.strategies.length > 0 ? resolved.strategies : [...DEFAULT_MEMORY_STRATEGIES];
  return all.filter((strategy) => EXTRACTION_KINDS.has(strategy.kind));
}

function countTotalOtlpSpans(payload: unknown): number {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 0;
  const resourceSpans = (payload as { resourceSpans?: unknown }).resourceSpans;
  if (!Array.isArray(resourceSpans)) return 0;
  let total = 0;
  for (const rs of resourceSpans) {
    if (!rs || typeof rs !== "object" || Array.isArray(rs)) continue;
    const rsObj = rs as { scopeSpans?: unknown; instrumentationLibrarySpans?: unknown };
    const scopes = Array.isArray(rsObj.scopeSpans)
      ? rsObj.scopeSpans
      : Array.isArray(rsObj.instrumentationLibrarySpans)
        ? rsObj.instrumentationLibrarySpans
        : [];
    for (const ss of scopes) {
      if (!ss || typeof ss !== "object" || Array.isArray(ss)) continue;
      const spans = (ss as { spans?: unknown }).spans;
      if (Array.isArray(spans)) total += spans.length;
    }
  }
  return total;
}

async function parseOptionalJsonObject(context: HonoContext): Promise<unknown> {
  const text = await context.req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return Response.json(
      { error: "invalid_input", message: "Request body must be valid JSON." },
      { status: 400 },
    );
  }
}

export function createThreadsRouter(deps: ThreadsRouteDeps): Hono {
  const { store, threadStore, policyStore, orgStore, resolveSpaceByPath, strategyLlm, authorizeRequest } = deps;
  const router = new Hono();

  async function maybeEnqueueAutoExtract(params: {
    ownerId: string | null;
    sessionId: string;
    ownerChain: string[];
    namespacePath?: string;
    operationContext: GraphOperationContext;
  }): Promise<string | undefined> {
    const strategies = await resolveEffectiveThreadStrategies(policyStore, params.ownerChain);
    const enabled = strategies.filter((strategy) => strategy.enabled);
    if (enabled.length === 0) return undefined;

    const minThreshold = Math.min(...enabled.map((strategy) => strategy.trigger.minEvents));
    const unextracted = await threadStore.listEvents(params.ownerId, params.sessionId, {
      unextractedOnly: true,
      limit: Math.max(minThreshold, 1),
    });
    const triggered = enabled.some((strategy) => unextracted.length >= strategy.trigger.minEvents);
    if (!triggered) return undefined;

    const jobReq = extractThreadRequest(params.sessionId, ownerScope(params.operationContext), {
      ...(params.namespacePath ? { namespacePath: params.namespacePath } : {}),
      ...(params.ownerChain.length > 0 ? { ownerChain: params.ownerChain } : {}),
    });
    const job = await store.enqueueJob(jobReq, params.operationContext);
    return job.id;
  }

  // ---- Append raw conversation / tool events to a session thread ------------

  router.post("/v1/threads/:sessionId/events", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write"]);
    if (auth instanceof Response) return auth;

    const sessionId = sessionIdSchema.parse(context.req.param("sessionId"));
    const rawBody = await context.req.json();

    let events: ThreadEventInput[];
    let autoExtract = true;
    if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) && "events" in rawBody) {
      const parsedBatch = batchEventsBodySchema.parse(rawBody);
      if (parsedBatch.sessionId && parsedBatch.sessionId !== sessionId) {
        return context.json(
          { error: "invalid_input", message: "Body sessionId does not match URL :sessionId parameter." },
          400,
        );
      }
      const validated = appendThreadEventsInputSchema.parse({
        sessionId,
        events: parsedBatch.events,
      });
      events = validated.events;
      if (parsedBatch.autoExtract !== undefined) autoExtract = parsedBatch.autoExtract;
    } else {
      const parsedSingle = singleEventBodySchema.parse(rawBody);
      const { autoExtract: singleAutoExtract, ...event } = parsedSingle;
      const validated = appendThreadEventsInputSchema.parse({
        sessionId,
        events: [event],
      });
      events = validated.events;
      if (singleAutoExtract !== undefined) autoExtract = singleAutoExtract;
    }

    const op = operationContextFromAuth(auth);
    const ownerId = op.ownerId ?? null;
    const { appended, latestSeq } = await threadStore.appendEvents(ownerId, sessionId, events);

    let queuedJobId: string | undefined;
    if (autoExtract) {
      const ownerChain = buildOwnerChain(ownerId, auth.ancestorSpaceIds, auth.sharedOwnerIds);
      queuedJobId = await maybeEnqueueAutoExtract({
        ownerId,
        sessionId,
        ownerChain,
        ...(auth.namespacePath ? { namespacePath: auth.namespacePath } : {}),
        operationContext: op,
      });
    }

    return context.json(
      {
        sessionId,
        appended,
        latestSeq,
        ...(queuedJobId ? { queuedJobId } : {}),
      },
      201,
    );
  });

  // ---- Inspect buffered / extracted events in a session thread --------------

  router.get("/v1/threads/:sessionId/events", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;

    const sessionId = sessionIdSchema.parse(context.req.param("sessionId"));
    const afterSeq = parseOptionalIntQuery(context.req.query("afterSeq"), {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      label: "afterSeq",
    });
    if (afterSeq instanceof Response) return afterSeq;

    const limit = parseOptionalIntQuery(context.req.query("limit"), {
      min: 1,
      max: 1000,
      label: "limit",
    });
    if (limit instanceof Response) return limit;

    const unextractedOnly = isTruthyQuery(context.req.query("unextractedOnly"));
    const tail = isTruthyQuery(context.req.query("tail"));

    const op = operationContextFromAuth(auth);
    const ownerId = op.ownerId ?? null;
    const events = await threadStore.listEvents(ownerId, sessionId, {
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(unextractedOnly ? { unextractedOnly: true } : {}),
      ...(tail ? { tail: true } : {}),
    });

    return context.json({ sessionId, events });
  });

  // ---- Explicitly flush (extract & optionally consolidate) a session --------

  router.post("/v1/threads/:sessionId/flush", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write"]);
    if (auth instanceof Response) return auth;

    const sessionId = sessionIdSchema.parse(context.req.param("sessionId"));
    const rawBody = await parseOptionalJsonObject(context);
    if (rawBody instanceof Response) return rawBody;
    const input = flushThreadBodySchema.parse(rawBody);

    const op = operationContextFromAuth(auth);
    const ownerId = op.ownerId ?? null;
    const ownerChain = buildOwnerChain(ownerId, auth.ancestorSpaceIds, auth.sharedOwnerIds);

    if (input.async) {
      const scope = ownerScope(op);
      const queuedJobIds: string[] = [];
      const extractJob = await store.enqueueJob(
        extractThreadRequest(sessionId, scope, {
          sessionEnded: input.sessionEnded,
          force: input.force,
          ...(auth.namespacePath ? { namespacePath: auth.namespacePath } : {}),
          ...(ownerChain.length > 0 ? { ownerChain } : {}),
        }),
        op,
      );
      queuedJobIds.push(extractJob.id);

      if (input.consolidate) {
        const consolidateJob = await store.enqueueJob(
          consolidateSummariesRequest(scope, {
            ...(auth.namespacePath ? { namespacePath: auth.namespacePath } : {}),
            ...(ownerChain.length > 0 ? { ownerChain } : {}),
            force: input.force,
          }),
          op,
        );
        queuedJobIds.push(consolidateJob.id);
      }

      return context.json({ sessionId, queuedJobIds }, 202);
    }

    let explicitStrategies: MemoryStrategyConfig[] | undefined;
    if (input.strategies && input.strategies.length > 0) {
      const requested = new Set(input.strategies.map((entry) => entry.trim().toLowerCase()));
      const available = await resolveEffectiveThreadStrategies(policyStore, ownerChain);
      explicitStrategies = available.filter(
        (strategy) =>
          requested.has(strategy.name.toLowerCase()) || requested.has(strategy.kind.toLowerCase()),
      );
    }

    const extraction: ThreadExtractionResult = await runThreadExtraction({
      store,
      threadStore,
      ownerId,
      sessionId,
      ...(explicitStrategies !== undefined ? { strategies: explicitStrategies } : {}),
      policyStore,
      ownerChain,
      sessionEnded: input.sessionEnded,
      force: input.force,
      ...(auth.namespacePath ? { namespacePath: auth.namespacePath } : {}),
      ...(resolveSpaceByPath ? { resolveSpaceByPath } : {}),
      ...(strategyLlm !== undefined ? { llm: strategyLlm } : {}),
    });

    let consolidation: CrossSummaryConsolidationResult | undefined;
    if (input.consolidate) {
      consolidation = await runCrossSummaryConsolidation({
        store,
        threadStore,
        ownerId,
        policyStore,
        ownerChain,
        ...(auth.namespacePath ? { namespacePath: auth.namespacePath } : {}),
        ...(resolveSpaceByPath ? { resolveSpaceByPath } : {}),
        ...(strategyLlm !== undefined ? { llm: strategyLlm } : {}),
        ...(input.force ? { force: true } : {}),
      });
    }

    return context.json({
      sessionId,
      extraction,
      ...(consolidation ? { consolidation } : {}),
    });
  });

  // ---- OpenTelemetry GenAI OTLP/HTTP JSON trace receiver --------------------

  router.post("/v1/otel/traces", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write"]);
    if (auth instanceof Response) return auth;

    const rawBody = await parseOptionalJsonObject(context);
    if (rawBody instanceof Response) return rawBody;

    const totalSpans = countTotalOtlpSpans(rawBody);
    const { batches, skippedSpans } = parseOtlpTraceRequest(rawBody);
    const acceptedSpans = Math.max(0, totalSpans - skippedSpans);
    const flushNow = isTruthyQuery(context.req.query("flush"));

    const baseOp = operationContextFromAuth(auth);

    // Pre-validate every batch's target namespace before mutating anything so
    // an unauthorized cross-tenant batch fails closed cleanly.
    const resolvedTargets: Array<{
      batch: (typeof batches)[number];
      ownerId: string | null;
      namespacePath: string | undefined;
      ancestorSpaceIds: string[] | undefined;
      op: GraphOperationContext;
    }> = [];

    for (const batch of batches) {
      if (batch.namespace && orgStore) {
        if (auth.pinnedSpaceId) {
          const resolved = await orgStore.resolveGraphRef(batch.namespace);
          if (!resolved || resolved.spaceId !== auth.pinnedSpaceId) {
            return context.json(
              {
                error: "space_forbidden",
                message: `API key is pinned to a different space and cannot ingest OTel spans for "${batch.namespace}".`,
              },
              403,
            );
          }
          if (resolved.status !== "active" || resolved.orgStatus !== "active") {
            return context.json(
              {
                error: "space_suspended",
                message: `Graph space "${resolved.orgSlug}/${resolved.graphSlug}" or its organization is suspended.`,
              },
              403,
            );
          }
          resolvedTargets.push({
            batch,
            ownerId: resolved.spaceId,
            namespacePath: resolved.namespacePath,
            ancestorSpaceIds: resolved.ancestorSpaceIds,
            op: {
              ...baseOp,
              ownerId: resolved.spaceId,
              namespacePath: resolved.namespacePath,
              spaceSlug: `${resolved.orgSlug}/${resolved.graphSlug}`,
              superuser: false,
            },
          });
          continue;
        }

        if (!isAdminCaller(auth)) {
          if (auth.namespacePath && batch.namespace.replace(/^\/+|\/+$/g, "") === auth.namespacePath.replace(/^\/+|\/+$/g, "")) {
            resolvedTargets.push({
              batch,
              ownerId: baseOp.ownerId ?? null,
              namespacePath: auth.namespacePath,
              ancestorSpaceIds: auth.ancestorSpaceIds,
              op: baseOp,
            });
            continue;
          }
          return context.json(
            {
              error: "space_forbidden",
              message: `Admin privileges are required to route OTel spans to namespace "${batch.namespace}".`,
            },
            403,
          );
        }

        let resolved;
        try {
          resolved = await orgStore.resolveGraphRef(batch.namespace, undefined, { autoProvision: true });
        } catch (error) {
          if (error instanceof OrgValidationError) {
            return context.json({ error: "invalid_namespace", message: error.message }, 400);
          }
          if (error instanceof SpaceSuspendedError) {
            return context.json({ error: "space_suspended", message: error.message }, 403);
          }
          throw error;
        }
        if (!resolved) {
          return context.json(
            { error: "space_not_found", message: `Graph space "${batch.namespace}" not found.` },
            404,
          );
        }
        if (resolved.status !== "active" || resolved.orgStatus !== "active") {
          return context.json(
            {
              error: "space_suspended",
              message: `Graph space "${resolved.orgSlug}/${resolved.graphSlug}" or its organization is suspended.`,
            },
            403,
          );
        }
        resolvedTargets.push({
          batch,
          ownerId: resolved.spaceId,
          namespacePath: resolved.namespacePath,
          ancestorSpaceIds: resolved.ancestorSpaceIds,
          op: {
            ...baseOp,
            ownerId: resolved.spaceId,
            sharedOwnerIds: undefined,
            namespacePath: resolved.namespacePath,
            spaceSlug: `${resolved.orgSlug}/${resolved.graphSlug}`,
            superuser: false,
          },
        });
      } else {
        resolvedTargets.push({
          batch,
          ownerId: baseOp.ownerId ?? null,
          namespacePath: auth.namespacePath,
          ancestorSpaceIds: auth.ancestorSpaceIds,
          op: baseOp,
        });
      }
    }

    let appendedEvents = 0;
    const sessions: Array<{
      sessionId: string;
      spaceId: string | null;
      appended: number;
      queuedJobId?: string;
      extraction?: ThreadExtractionResult;
    }> = [];

    for (const target of resolvedTargets) {
      const { appended } = await threadStore.appendEvents(
        target.ownerId,
        target.batch.sessionId,
        target.batch.events,
      );
      appendedEvents += appended.length;

      const ownerChain = buildOwnerChain(
        target.ownerId,
        target.ancestorSpaceIds,
        target.op.sharedOwnerIds,
      );

      let queuedJobId: string | undefined;
      let extraction: ThreadExtractionResult | undefined;
      if (flushNow) {
        extraction = await runThreadExtraction({
          store,
          threadStore,
          ownerId: target.ownerId,
          sessionId: target.batch.sessionId,
          policyStore,
          ownerChain,
          sessionEnded: true,
          force: true,
          ...(target.namespacePath ? { namespacePath: target.namespacePath } : {}),
          ...(resolveSpaceByPath ? { resolveSpaceByPath } : {}),
          ...(strategyLlm !== undefined ? { llm: strategyLlm } : {}),
        });
      } else {
        queuedJobId = await maybeEnqueueAutoExtract({
          ownerId: target.ownerId,
          sessionId: target.batch.sessionId,
          ownerChain,
          ...(target.namespacePath ? { namespacePath: target.namespacePath } : {}),
          operationContext: target.op,
        });
      }

      sessions.push({
        sessionId: target.batch.sessionId,
        spaceId: target.ownerId,
        appended: appended.length,
        ...(queuedJobId ? { queuedJobId } : {}),
        ...(extraction ? { extraction } : {}),
      });
    }

    return context.json({
      acceptedSpans,
      skippedSpans,
      appendedEvents,
      sessions,
    });
  });

  return router;
}
