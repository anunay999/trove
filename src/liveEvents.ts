/**
 * Owner-scoped in-process live event bus + SSE stream builder.
 *
 * Designed for $0 idle cost: when no dashboard tab is subscribed for an owner,
 * `publishLiveEvent` is a single Map lookup and immediate return with zero
 * allocations. Every SSE stream cleans up its listeners and keepalive timer on
 * `request.signal` abort or reader cancellation.
 */

export type LiveEventType =
  | "remember"
  | "capture"
  | "ingest"
  | "update"
  | "link"
  | "forget"
  | "recall";

export type LiveEvent = {
  type: LiveEventType;
  ownerId: string | null;
  actorId: string | null;
  nodeIds: string[];
  title?: string;
  count?: number;
  at: string;
};

export type PublishLiveEventInput = {
  type: LiveEventType;
  actorId?: string | null;
  nodeIds: string[];
  title?: string | null;
  count?: number;
  at?: string;
};

export type LiveEventListener = (event: LiveEvent) => void;

export const LIVE_EVENTS_KEEPALIVE_MS = 25_000;
const MAX_LISTENERS_PER_OWNER = 64;
const GLOBAL_OWNER_KEY = "__global__";

const listenersByOwner = new Map<string, Set<LiveEventListener>>();

function normalizeOwnerKey(ownerId: string | null | undefined): string {
  const trimmed = ownerId?.trim();
  return trimmed ? trimmed : GLOBAL_OWNER_KEY;
}

/**
 * Subscribe to live memory events for one owner space.
 * Returns an idempotent unsubscribe callback.
 */
export function subscribeLiveEvents(
  ownerId: string | null | undefined,
  listener: LiveEventListener,
): () => void {
  const key = normalizeOwnerKey(ownerId);
  let bucket = listenersByOwner.get(key);
  if (!bucket) {
    bucket = new Set();
    listenersByOwner.set(key, bucket);
  }
  while (bucket.size >= MAX_LISTENERS_PER_OWNER) {
    const oldest = bucket.values().next();
    if (oldest.done) break;
    bucket.delete(oldest.value);
  }
  bucket.add(listener);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = listenersByOwner.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByOwner.delete(key);
  };
}

/**
 * Publish a live memory pulse event to subscribers of `ownerId`.
 * No-op with zero allocations when nobody is listening for that owner.
 */
export function publishLiveEvent(
  ownerId: string | null | undefined,
  input: PublishLiveEventInput,
): void {
  const key = normalizeOwnerKey(ownerId);
  const bucket = listenersByOwner.get(key);
  if (!bucket || bucket.size === 0) return;

  const trimmedTitle = input.title?.trim();
  const event: LiveEvent = {
    type: input.type,
    ownerId: ownerId?.trim() ? ownerId.trim() : null,
    actorId: input.actorId?.trim() ? input.actorId.trim() : null,
    nodeIds: [...new Set(input.nodeIds.filter(Boolean))],
    ...(trimmedTitle ? { title: trimmedTitle } : {}),
    ...(input.count !== undefined ? { count: input.count } : {}),
    at: input.at ?? new Date().toISOString(),
  };

  for (const listener of bucket) {
    try {
      listener(event);
    } catch {
      // A broken subscriber must never disrupt graph operations or sibling streams.
    }
  }
}

/** Current active subscriber count (all owners, or one specific owner). */
export function activeLiveListenerCount(ownerId?: string | null): number {
  if (ownerId !== undefined) {
    return listenersByOwner.get(normalizeOwnerKey(ownerId))?.size ?? 0;
  }
  let total = 0;
  for (const bucket of listenersByOwner.values()) total += bucket.size;
  return total;
}

/**
 * Build an SSE Response streaming live events for one or more authorized owner
 * spaces (e.g. personal space, team space, or both in `scope=all`).
 */
export function createLiveEventStreamResponse(
  ownerIds: Array<string | null | undefined>,
  signal: AbortSignal,
  options: { keepaliveMs?: number } = {},
): Response {
  const keepaliveMs = Math.max(50, options.keepaliveMs ?? LIVE_EVENTS_KEEPALIVE_MS);
  const uniqueKeys = [...new Map(ownerIds.map((id) => [normalizeOwnerKey(id), id ?? null])).values()];
  const encoder = new TextEncoder();

  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const unsubscribers: Array<() => void> = [];
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

      const sendRaw = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          teardown();
        }
      };

      const teardown = () => {
        if (closed) return;
        closed = true;
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        for (const unsub of unsubscribers) unsub();
        unsubscribers.length = 0;
        signal.removeEventListener("abort", teardown);
        try {
          controller.close();
        } catch {
          // Already closed or cancelled.
        }
      };

      cleanup = teardown;

      if (signal.aborted) {
        teardown();
        return;
      }

      signal.addEventListener("abort", teardown, { once: true });

      for (const ownerId of uniqueKeys) {
        unsubscribers.push(
          subscribeLiveEvents(ownerId, (event) => {
            sendRaw(`data: ${JSON.stringify(event)}\n\n`);
          }),
        );
      }

      // Confirm connection immediately so proxies flush headers and the client
      // can flip its live indicator to connected without waiting for an event.
      sendRaw(": connected\n\n");

      keepaliveTimer = setInterval(() => {
        sendRaw(": ping\n\n");
      }, keepaliveMs);
      keepaliveTimer.unref?.();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
