import {
  connect as opsConnect,
  forget as opsForget,
  ingest as opsIngest,
  remember as opsRemember,
  type ConnectInput,
  type ConnectResult,
  type ForgetResult,
  type IngestResult,
  type RememberResult,
} from "./agentOps.js";
import type { ForgetInput, IngestInput, RecallInput, RememberInput } from "./contracts.js";
import type { GraphOperationContext, GraphStore, RecallCallOptions, RecallResult } from "./graphCore.js";
import { publishLiveEvent, type LiveEventType } from "./liveEvents.js";

/**
 * Unified command facade + composable hook pipeline for core Trove operations
 * (`remember`, `connect`, `forget`, `ingest`, `recall`).
 *
 * Designed as the single seam shared by HTTP routers, MCP tools, and Wave 2
 * extensions:
 * - `beforeWrite`: Living Workspace Policy (`strict` mode), idempotency keys,
 *   quota/plan checks, and input/context normalization.
 * - `afterMutation`: automatic post-commit live SSE pulse + outbound webhooks
 *   and cache invalidation.
 * - `beforeRecall` / `afterRecall`: recall gating and Immutable Recall Receipts.
 */

export type WriteOperation = "remember" | "connect" | "forget" | "ingest";

export type WriteInputByOperation = {
  remember: RememberInput;
  connect: ConnectInput;
  forget: ForgetInput;
  ingest: IngestInput;
};

export type WriteResultByOperation = {
  remember: RememberResult;
  connect: ConnectResult | null;
  forget: ForgetResult;
  ingest: IngestResult;
};

export type WriteCommandOptions = {
  /** Optional caller-supplied idempotency key (for Wave 2 dedupe hooks). */
  idempotencyKey?: string;
};

export type WriteHookContext<Op extends WriteOperation = WriteOperation> = {
  [K in Op]: {
    operation: K;
    input: WriteInputByOperation[K];
    context?: GraphOperationContext | undefined;
    idempotencyKey?: string | undefined;
    /** Per-call scratchpad shared between beforeWrite and afterMutation hooks. */
    meta: Record<string, unknown>;
  };
}[Op];

export type WriteHookOverride<Op extends WriteOperation = WriteOperation> = {
  /** Replace/normalize the command input before execution. */
  input?: WriteInputByOperation[Op] | undefined;
  /** Replace/augment the GraphOperationContext before execution. */
  context?: GraphOperationContext | undefined;
  /** Skip store execution and return a precomputed/idempotent result immediately. */
  shortCircuitResult?: WriteResultByOperation[Op] | undefined;
};

export type MutationHookContext<Op extends WriteOperation = WriteOperation> = {
  [K in Op]: {
    operation: K;
    input: WriteInputByOperation[K];
    result: WriteResultByOperation[K];
    context?: GraphOperationContext | undefined;
    /** Resolved owner space where the mutation landed (null when unscoped). */
    ownerId: string | null;
    /** Node IDs touched by this mutation. */
    nodeIds: string[];
    title?: string | undefined;
    count?: number | undefined;
    durationMs: number;
    meta: Record<string, unknown>;
  };
}[Op];

export type RecallHookContext = {
  input: RecallInput;
  context?: GraphOperationContext | undefined;
  meta: Record<string, unknown>;
};

export type RecallResultHookContext = {
  input: RecallInput;
  result: RecallResult;
  context?: GraphOperationContext | undefined;
  ownerId: string | null;
  durationMs: number;
  meta: Record<string, unknown>;
};

export type TroveServiceHooks = {
  beforeWrite?: (ctx: WriteHookContext) => Promise<void | WriteHookOverride> | void | WriteHookOverride;
  afterMutation?: (ctx: MutationHookContext) => Promise<void> | void;
  beforeRecall?: (ctx: RecallHookContext) => Promise<void> | void;
  afterRecall?: (ctx: RecallResultHookContext) => Promise<void> | void;
  /** Automatically emit a post-commit live SSE pulse event (default: true). */
  emitLiveEvents?: boolean;
  /**
   * Optional error sink for post-commit hooks (`afterMutation` / `afterRecall`).
   * When provided, post-hook failures are forwarded here instead of rejecting
   * the already-committed command.
   */
  onHookError?: (stage: "afterMutation" | "afterRecall", error: unknown) => void;
};

export type TroveService = {
  readonly store: GraphStore;
  remember(input: RememberInput, context?: GraphOperationContext, options?: WriteCommandOptions): Promise<RememberResult>;
  connect(input: ConnectInput, context?: GraphOperationContext, options?: WriteCommandOptions): Promise<ConnectResult | null>;
  forget(input: ForgetInput, context?: GraphOperationContext, options?: WriteCommandOptions): Promise<ForgetResult>;
  ingest(input: IngestInput, context?: GraphOperationContext, options?: WriteCommandOptions): Promise<IngestResult>;
  recall(input: RecallInput, context?: GraphOperationContext, options?: RecallCallOptions): Promise<RecallResult>;
};

function resolveLiveOwner(
  context: GraphOperationContext | undefined,
  space?: "mine" | "team",
): string | null {
  if (space === "team" && context?.sharedOwnerIds?.[0]) return context.sharedOwnerIds[0];
  return context?.ownerId ?? null;
}

/** Compose multiple `TroveServiceHooks` layers sequentially into one hook object. */
export function composeTroveHooks(...layers: Array<TroveServiceHooks | null | undefined>): TroveServiceHooks {
  const active = layers.filter((layer): layer is TroveServiceHooks => Boolean(layer));
  const beforeWrites = active.map((h) => h.beforeWrite).filter((fn): fn is NonNullable<TroveServiceHooks["beforeWrite"]> => Boolean(fn));
  const afterMutations = active.map((h) => h.afterMutation).filter((fn): fn is NonNullable<TroveServiceHooks["afterMutation"]> => Boolean(fn));
  const beforeRecalls = active.map((h) => h.beforeRecall).filter((fn): fn is NonNullable<TroveServiceHooks["beforeRecall"]> => Boolean(fn));
  const afterRecalls = active.map((h) => h.afterRecall).filter((fn): fn is NonNullable<TroveServiceHooks["afterRecall"]> => Boolean(fn));

  let emitLiveEvents: boolean | undefined;
  let onHookError: TroveServiceHooks["onHookError"];
  for (const layer of active) {
    if (layer.emitLiveEvents !== undefined) emitLiveEvents = layer.emitLiveEvents;
    if (layer.onHookError !== undefined) onHookError = layer.onHookError;
  }

  return {
    ...(emitLiveEvents !== undefined ? { emitLiveEvents } : {}),
    ...(onHookError ? { onHookError } : {}),
    ...(beforeWrites.length > 0
      ? {
          async beforeWrite(ctx: WriteHookContext): Promise<void | WriteHookOverride> {
            let currentInput = ctx.input;
            let currentContext = ctx.context;
            let changed = false;
            for (const fn of beforeWrites) {
              const override = await fn({
                ...ctx,
                input: currentInput,
                context: currentContext,
              } as WriteHookContext);
              if (!override) continue;
              if ("shortCircuitResult" in override && override.shortCircuitResult !== undefined) {
                return override;
              }
              if (override.input !== undefined) {
                currentInput = override.input;
                changed = true;
              }
              if (override.context !== undefined) {
                currentContext = override.context;
                changed = true;
              }
            }
            if (changed) {
              return { input: currentInput, context: currentContext };
            }
          },
        }
      : {}),
    ...(afterMutations.length > 0
      ? {
          async afterMutation(ctx: MutationHookContext): Promise<void> {
            for (const fn of afterMutations) {
              await fn(ctx);
            }
          },
        }
      : {}),
    ...(beforeRecalls.length > 0
      ? {
          async beforeRecall(ctx: RecallHookContext): Promise<void> {
            for (const fn of beforeRecalls) {
              await fn(ctx);
            }
          },
        }
      : {}),
    ...(afterRecalls.length > 0
      ? {
          async afterRecall(ctx: RecallResultHookContext): Promise<void> {
            for (const fn of afterRecalls) {
              await fn(ctx);
            }
          },
        }
      : {}),
  };
}

/**
 * Build a `TroveService` facade over `store` with optional single or composed
 * async lifecycle hooks.
 */
export function createTroveService(
  store: GraphStore,
  hooks?: TroveServiceHooks | Array<TroveServiceHooks | null | undefined>,
): TroveService {
  const merged = Array.isArray(hooks) ? composeTroveHooks(...hooks) : (hooks ?? {});
  const shouldEmitLive = merged.emitLiveEvents !== false;

  async function runWrite<Op extends WriteOperation>(
    operation: Op,
    initialInput: WriteInputByOperation[Op],
    initialContext: GraphOperationContext | undefined,
    options: WriteCommandOptions | undefined,
    execute: (input: WriteInputByOperation[Op], context: GraphOperationContext | undefined) => Promise<WriteResultByOperation[Op]>,
    describeMutation: (
      input: WriteInputByOperation[Op],
      result: WriteResultByOperation[Op],
      context: GraphOperationContext | undefined,
    ) => {
      shouldNotify: boolean;
      liveType: LiveEventType;
      ownerId: string | null;
      nodeIds: string[];
      title?: string;
      count?: number;
    },
  ): Promise<WriteResultByOperation[Op]> {
    const meta: Record<string, unknown> = {};
    let input = initialInput;
    let context = initialContext;

    if (merged.beforeWrite) {
      const override = await merged.beforeWrite({
        operation,
        input,
        context,
        ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        meta,
      } as WriteHookContext);
      if (override) {
        if ("shortCircuitResult" in override && override.shortCircuitResult !== undefined) {
          return override.shortCircuitResult as WriteResultByOperation[Op];
        }
        if (override.input !== undefined) input = override.input as WriteInputByOperation[Op];
        if (override.context !== undefined) context = override.context;
      }
    }

    const startedAt = Date.now();
    const result = await execute(input, context);
    const durationMs = Date.now() - startedAt;

    const details = describeMutation(input, result, context);
    if (shouldEmitLive && details.shouldNotify) {
      publishLiveEvent(details.ownerId, {
        type: details.liveType,
        actorId: context?.actorId ?? null,
        nodeIds: details.nodeIds,
        ...(details.title ? { title: details.title } : {}),
        ...(details.count !== undefined ? { count: details.count } : {}),
      });
    }

    if (merged.afterMutation) {
      const mutationCtx = {
        operation,
        input,
        result,
        context,
        ownerId: details.ownerId,
        nodeIds: details.nodeIds,
        ...(details.title ? { title: details.title } : {}),
        ...(details.count !== undefined ? { count: details.count } : {}),
        durationMs,
        meta,
      } as MutationHookContext;
      try {
        await merged.afterMutation(mutationCtx);
      } catch (error) {
        if (merged.onHookError) {
          merged.onHookError("afterMutation", error);
        } else {
          throw error;
        }
      }
    }

    return result;
  }

  return {
    store,

    remember(input, context, options) {
      return runWrite(
        "remember",
        input,
        context,
        options,
        (nextInput, nextContext) => opsRemember(store, nextInput, nextContext),
        (nextInput, result, nextContext) => ({
          shouldNotify: true,
          liveType: "remember",
          ownerId: resolveLiveOwner(nextContext, result.space ?? nextInput.space),
          nodeIds: [result.node.id],
          title: result.node.title,
        }),
      );
    },

    connect(input, context, options) {
      return runWrite(
        "connect",
        input,
        context,
        options,
        (nextInput, nextContext) => opsConnect(store, nextInput, nextContext),
        (_nextInput, result, nextContext) => ({
          shouldNotify: result !== null,
          liveType: "link",
          ownerId: resolveLiveOwner(nextContext),
          nodeIds: result ? [result.fromNodeId, result.toNodeId] : [],
          ...(result ? { title: result.predicate } : {}),
        }),
      );
    },

    forget(input, context, options) {
      return runWrite(
        "forget",
        input,
        context,
        options,
        (nextInput, nextContext) => opsForget(store, nextInput, nextContext),
        (_nextInput, result, nextContext) => {
          const touched = new Set<string>();
          for (const node of result.nodes) touched.add(node.nodeId);
          for (const edge of result.edges) {
            if (edge.fromNodeId) touched.add(edge.fromNodeId);
            if (edge.toNodeId) touched.add(edge.toNodeId);
          }
          const affectedCount = result.tombstoned + result.retired + (result.restored ?? 0);
          return {
            shouldNotify: !result.dryRun && affectedCount > 0,
            liveType: "forget",
            ownerId: resolveLiveOwner(nextContext),
            nodeIds: [...touched],
            count: affectedCount,
          };
        },
      );
    },

    ingest(input, context, options) {
      return runWrite(
        "ingest",
        input,
        context,
        options,
        (nextInput, nextContext) => opsIngest(store, nextInput, nextContext),
        (nextInput, result, nextContext) => ({
          shouldNotify: true,
          liveType: "ingest",
          ownerId: resolveLiveOwner(nextContext, nextInput.space),
          nodeIds: [],
          title: result.source.title,
          count: result.textUnits.length,
        }),
      );
    },

    async recall(input, context, options) {
      const meta: Record<string, unknown> = {};
      if (merged.beforeRecall) {
        await merged.beforeRecall({ input, context, meta });
      }
      const startedAt = Date.now();
      const hookLoadUtilityCounts = typeof meta.loadUtilityCounts === "function"
        ? (meta.loadUtilityCounts as RecallCallOptions["loadUtilityCounts"])
        : undefined;
      const reservedResponseChars = typeof meta.reservedResponseChars === "number"
        ? meta.reservedResponseChars
        : undefined;
      const recallOptions: RecallCallOptions | undefined =
        options || hookLoadUtilityCounts || reservedResponseChars !== undefined
          ? {
              ...(hookLoadUtilityCounts ? { loadUtilityCounts: hookLoadUtilityCounts } : {}),
              ...options,
              ...(reservedResponseChars !== undefined ? { reservedResponseChars } : {}),
            }
          : undefined;
      const result = await store.recall(input, context, recallOptions);
      const durationMs = Date.now() - startedAt;
      const ownerId = resolveLiveOwner(context);

      if (shouldEmitLive) {
        publishLiveEvent(ownerId, {
          type: "recall",
          actorId: context?.actorId ?? null,
          nodeIds: result.atoms.map((atom) => atom.node.id),
          title: input.query,
          count: result.atoms.length,
        });
      }

      if (merged.afterRecall) {
        try {
          await merged.afterRecall({
            input,
            result,
            context,
            ownerId,
            durationMs,
            meta,
          });
        } catch (error) {
          if (merged.onHookError) {
            merged.onHookError("afterRecall", error);
          } else {
            throw error;
          }
        }
      }

      return result;
    },
  };
}
