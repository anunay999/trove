import { Hono } from "hono";
import { z } from "zod";
import { operationContextFromAuth, type AuthContext, type TroveScope } from "../auth.js";
import { ownerScope, type GraphStore } from "../graphCore.js";
import {
  buildRecallReplay,
  OutcomeValidationError,
  ReceiptNotFoundError,
  reportOutcomeInputSchema,
  type RecallReceiptStore,
} from "../receipts.js";

export type ReceiptsRouteDeps = {
  store: GraphStore;
  receiptStore: RecallReceiptStore;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
};

function parseLimitQuery(raw: string | undefined, defaultLimit = 20): number | "invalid" {
  if (raw === undefined || raw === "") return defaultLimit;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) return "invalid";
  return Math.max(1, Math.min(100, parsed));
}

export function createReceiptsRouter(deps: ReceiptsRouteDeps): Hono {
  const { store, receiptStore, authorizeRequest } = deps;
  const router = new Hono();

  router.get("/v1/receipts", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;

    const limit = parseLimitQuery(context.req.query("limit"));
    if (limit === "invalid") {
      return context.json({ error: "invalid_input", message: "limit must be a positive integer." }, 400);
    }

    const op = operationContextFromAuth(auth);
    const scope = ownerScope(op);
    const ownerId = scope.scoped ? scope.ownerId : null;
    const receipts = await receiptStore.listReceipts(ownerId, limit);
    return context.json({ receipts });
  });

  router.get("/v1/receipts/:id", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
    if (auth instanceof Response) return auth;

    const receiptId = context.req.param("id").trim();
    if (!receiptId) {
      return context.json({ error: "invalid_input", message: "Receipt id is required." }, 400);
    }

    const op = operationContextFromAuth(auth);
    const replay = await buildRecallReplay(receiptStore, store, receiptId, op);
    if (!replay) {
      return context.json({ error: "RECEIPT_NOT_FOUND", message: `Recall receipt not found: ${receiptId}` }, 404);
    }
    return context.json(replay);
  });

  router.post("/v1/outcomes", async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:capture"]);
    if (auth instanceof Response) return auth;

    let rawBody: unknown;
    try {
      rawBody = await context.req.json();
    } catch {
      return context.json({ error: "invalid_json", message: "Request body must be valid JSON." }, 400);
    }

    let input: z.infer<typeof reportOutcomeInputSchema>;
    try {
      input = reportOutcomeInputSchema.parse(rawBody);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return context.json({ error: "invalid_input", issues: error.issues }, 400);
      }
      throw error;
    }

    const op = operationContextFromAuth(auth);
    const scope = ownerScope(op);
    const ownerId = scope.scoped ? scope.ownerId : null;

    try {
      const result = await receiptStore.recordOutcome(ownerId, {
        ...input,
        actorId: input.actorId ?? auth.actorId,
      });
      return context.json(result, 200);
    } catch (error) {
      if (error instanceof ReceiptNotFoundError) {
        return context.json({ error: error.code, message: error.message }, 404);
      }
      if (error instanceof OutcomeValidationError) {
        return context.json(
          {
            error: error.code,
            message: error.message,
            ...(error.invalidIds ? { invalidIds: error.invalidIds } : {}),
          },
          400,
        );
      }
      throw error;
    }
  });

  return router;
}
