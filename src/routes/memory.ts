import { Hono, type Context as HonoContext } from "hono";
import { z } from "zod";
import { forget, remember } from "../agentOps.js";
import { operationContextFromAuth, type AuthContext, type TroveScope } from "../auth.js";
import {
  forgetInputSchema,
  invalidateEdgeInputSchema,
  linkInputSchema,
  neighborhoodInputSchema,
  readInputSchema,
  recallInputSchema,
  rememberInputSchema,
  searchInputSchema,
} from "../contracts.js";
import { EdgeValidityConflictError, type GraphStore, type RecallCallOptions } from "../graphCore.js";
import { publishLiveEvent } from "../liveEvents.js";
import type { ThreadStore } from "../threadStore.js";
import type { TroveService } from "../troveService.js";

export type MemoryRouteDeps = {
  store: GraphStore;
  /** Optional hook-bearing service facade (policy, idempotency, receipts). */
  service?: TroveService;
  /** Optional thread store supplying live working-memory events for recall(sessionId). */
  threadStore?: ThreadStore | null;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
  assertRoomToWrite: (
    auth: AuthContext | undefined,
    write: { space?: string | undefined; revises: boolean; importBytes?: number },
  ) => Promise<void>;
  assertRoomToRecall: (auth: AuthContext | undefined) => Promise<void>;
  onForgetTombstoned?: (auth: AuthContext) => void;
};

export function liveOwnerForOperation(
  op: ReturnType<typeof operationContextFromAuth>,
  space?: "mine" | "team",
): string | null {
  if (space === "team" && op.sharedOwnerIds?.[0]) return op.sharedOwnerIds[0];
  return op.ownerId ?? null;
}

export async function parseJsonOrThrow<T extends z.ZodType>(
  jsonPromise: Promise<unknown>,
  schema: T,
): Promise<z.infer<T>> {
  const json = await jsonPromise;
  return schema.parse(json);
}

function isTruthyQuery(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

// A write that would give one link two versions at the same world-time
// instant, or end a version before it began, is the caller's conflict (409),
// not a server failure. The body names the edge that owns the interval.
async function withEdgeValidityConflict<T>(
  context: HonoContext,
  run: () => T | Promise<T>,
): Promise<T | Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof EdgeValidityConflictError) {
      return context.json({ error: error.message, conflictingEdgeId: error.conflictingEdgeId }, 409);
    }
    throw error;
  }
}

export function createMemoryRouter(deps: MemoryRouteDeps): Hono {
  const { store, service, threadStore, authorizeRequest, assertRoomToWrite, assertRoomToRecall, onForgetTombstoned } = deps;
  const router = new Hono();

  router.post("/v1/search", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), searchInputSchema);
    return context.json(await store.search(input, operationContextFromAuth(auth)));
  });

  router.post("/v1/read", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), readInputSchema);
    const node = await store.read(
      input,
      operationContextFromAuth(auth),
      input.includeExpired ? { includeExpired: true } : undefined,
    );
    if (!node) return context.json({ error: "Node not found" }, 404);
    return context.json({ node });
  });

  router.get("/v1/nodes/:slug", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const slug = context.req.param("slug");
    const asOf = context.req.query("asOf")?.trim() || undefined;
    const includeExpired = isTruthyQuery(context.req.query("includeExpired"));
    const input = readInputSchema.parse({
      slug,
      ...(asOf ? { asOf } : {}),
      ...(includeExpired ? { includeExpired: true } : {}),
    });
    const node = await store.read(
      input,
      operationContextFromAuth(auth),
      includeExpired ? { includeExpired: true } : undefined,
    );
    if (!node) return context.json({ error: "Node not found" }, 404);
    return context.json({ node });
  });

  router.post("/v1/neighborhood", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), neighborhoodInputSchema);
    return context.json(await store.neighborhood(input, operationContextFromAuth(auth)));
  });

  router.post("/v1/recall", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), recallInputSchema);
    await assertRoomToRecall(auth);
    const op = operationContextFromAuth(auth);
    const recallOptions: RecallCallOptions | undefined =
      input.sessionId && threadStore
        ? {
            sessionId: input.sessionId,
            loadRecentEvents: (sid) =>
              threadStore.listEvents(op.ownerId ?? null, sid, {
                unextractedOnly: true,
                limit: 20,
                tail: true,
              }),
          }
        : undefined;
    if (service) {
      return context.json(await service.recall(input, op, recallOptions));
    }
    const result = await store.recall(input, op, recallOptions);
    publishLiveEvent(liveOwnerForOperation(op), {
      type: "recall",
      actorId: auth.actorId,
      nodeIds: result.atoms.map((atom) => atom.node.id),
      count: result.atoms.length,
      title: input.query,
    });
    return context.json(result);
  });

  router.post("/v1/invalidate-edge", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:link"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), invalidateEdgeInputSchema);
    const edge = await withEdgeValidityConflict(context, () => store.invalidateEdge(input, operationContextFromAuth(auth)));
    if (edge instanceof Response) return edge;
    if (!edge) return context.json({ error: "Edge not found" }, 404);
    return context.json({ edge });
  });

  router.post("/v1/link", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:link"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), linkInputSchema);
    const op = operationContextFromAuth(auth);
    const edge = await withEdgeValidityConflict(context, () =>
      service ? service.connect(input, op) : store.link(input, op));
    if (edge instanceof Response) return edge;
    if (!edge) return context.json({ error: "Unable to resolve link endpoints" }, 404);
    if (!service) {
      publishLiveEvent(liveOwnerForOperation(op), {
        type: "link",
        actorId: auth.actorId,
        nodeIds: [edge.fromNodeId, edge.toNodeId],
        title: edge.predicate,
      });
    }
    return context.json({ edge }, 201);
  });

  router.post("/v1/remember", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:capture"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), rememberInputSchema);
    await assertRoomToWrite(auth, { space: input.space, revises: !!(input.nodeId || input.slug) });
    const op = operationContextFromAuth(auth);
    if (service) {
      const result = await service.remember(
        input,
        op,
        input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined,
      );
      return context.json(result, 201);
    }
    const result = await remember(store, input, op);
    publishLiveEvent(liveOwnerForOperation(op, result.space ?? input.space), {
      type: "remember",
      actorId: auth.actorId,
      nodeIds: [result.node.id],
      title: result.node.title,
    });
    return context.json(result, 201);
  });

  router.post("/v1/forget", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:link"]);
    if (auth instanceof Response) return auth;
    const input = await parseJsonOrThrow(context.req.json(), forgetInputSchema);
    const op = operationContextFromAuth(auth);
    const result = service ? await service.forget(input, op) : await forget(store, input, op);
    if (!result.dryRun) {
      if (result.tombstoned > 0) {
        onForgetTombstoned?.(auth);
      }
      if (!service) {
        const affectedIds = [
          ...result.nodes.map((node) => node.nodeId),
          ...result.edges.flatMap((edge) =>
            [edge.fromNodeId, edge.toNodeId].filter((id): id is string => Boolean(id)),
          ),
        ];
        publishLiveEvent(liveOwnerForOperation(op), {
          type: "forget",
          actorId: auth.actorId,
          nodeIds: affectedIds,
          count: result.tombstoned + result.retired,
          title: result.nodes[0]?.title ?? null,
        });
      }
    }
    return context.json(result);
  });

  return router;
}
