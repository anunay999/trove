import { randomUUID } from "node:crypto";
import { PG_CHANNEL_EVENT, type PgNotifier } from "./pgNotify.js";

/**
 * Owner-scoped in-process live event bus + SSE stream builder + cross-replica
 * Postgres LISTEN/NOTIFY bridge.
 *
 * Maintains a bounded ring buffer per owner (last 100 events) so SSE clients
 * reconnecting with `Last-Event-ID` replay missed events cleanly, and bridges
 * `pg_notify('trove_event', ...)` from peer replicas while deduping self-emitted
 * notifications via `LIVE_EVENTS_INSTANCE_ID`.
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
  /** Monotonic timestamp-prefixed event id used for SSE `Last-Event-ID` replay. */
  id?: string;
  type: LiveEventType;
  ownerId: string | null;
  actorId: string | null;
  nodeIds: string[];
  title?: string;
  count?: number;
  at: string;
};

export type PublishLiveEventInput = {
  id?: string;
  type: LiveEventType;
  actorId?: string | null;
  nodeIds: string[];
  title?: string | null;
  count?: number;
  at?: string;
};

export type SubscribeLiveEventsOptions = {
  /** Replay buffered events strictly after this event id before streaming live events. */
  lastEventId?: string | null | undefined;
};

export type LiveEventListener = (event: LiveEvent) => void;

export type LiveEventBridgePayload = {
  instanceId?: string;
  id?: string;
  type?: LiveEventType;
  action?: string;
  ownerId?: string | null;
  actorId?: string | null;
  nodeIds?: string[];
  entityId?: string;
  entityTable?: string;
  title?: string | null;
  count?: number;
  at?: string;
};

export type AttachLiveEventBridgeOptions = {
  /** Override local instance id for dedupe (defaults to LIVE_EVENTS_INSTANCE_ID). */
  instanceId?: string;
  /** Channel to subscribe to (defaults to "trove_event"). */
  channel?: string;
};

export const LIVE_EVENTS_KEEPALIVE_MS = 25_000;
export const LIVE_EVENT_BUFFER_SIZE = 100;
export const LIVE_EVENTS_INSTANCE_ID = randomUUID();

const MAX_LISTENERS_PER_OWNER = 64;
const MAX_BUFFERED_OWNERS = 1_024;
const GLOBAL_OWNER_KEY = "__global__";
const LIVE_EVENT_TYPES = new Set<LiveEventType>([
  "remember",
  "capture",
  "ingest",
  "update",
  "link",
  "forget",
  "recall",
]);

const listenersByOwner = new Map<string, Set<LiveEventListener>>();
const bufferByOwner = new Map<string, LiveEvent[]>();
let eventSequence = 0;

function normalizeOwnerKey(ownerId: string | null | undefined): string {
  const trimmed = ownerId?.trim();
  return trimmed ? trimmed : GLOBAL_OWNER_KEY;
}

function nextEventId(): string {
  eventSequence += 1;
  return `${Date.now()}-${eventSequence}`;
}

function parseTimestampPrefix(eventId: string): number | null {
  const dash = eventId.indexOf("-");
  if (dash <= 0) return null;
  const ms = Number(eventId.slice(0, dash));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function appendToRingBuffer(key: string, event: LiveEvent): void {
  let ring = bufferByOwner.get(key);
  if (!ring) {
    if (bufferByOwner.size >= MAX_BUFFERED_OWNERS) {
      const oldestKey = bufferByOwner.keys().next();
      if (!oldestKey.done) bufferByOwner.delete(oldestKey.value);
    }
    ring = [];
    bufferByOwner.set(key, ring);
  } else {
    // Refresh insertion order for approximate LRU owner eviction.
    bufferByOwner.delete(key);
    bufferByOwner.set(key, ring);
  }

  ring.push(event);
  if (ring.length > LIVE_EVENT_BUFFER_SIZE) {
    ring.splice(0, ring.length - LIVE_EVENT_BUFFER_SIZE);
  }
}

function missedEventsSince(key: string, lastEventId: string): LiveEvent[] {
  const ring = bufferByOwner.get(key);
  if (!ring || ring.length === 0) return [];

  const exactIndex = ring.findIndex((entry) => entry.id === lastEventId);
  if (exactIndex >= 0) {
    return ring.slice(exactIndex + 1);
  }

  // If the client's cursor aged out of the 100-event ring buffer, replay all
  // currently buffered events when the cursor timestamp predates our oldest.
  const cursorTs = parseTimestampPrefix(lastEventId);
  const oldestTs = ring[0]?.id ? parseTimestampPrefix(ring[0].id) : null;
  if (cursorTs !== null && oldestTs !== null && cursorTs <= oldestTs) {
    return [...ring];
  }

  return [];
}

/** Map a `graph_event.action` string onto a `LiveEventType`, or null for internal/non-live actions. */
export function liveEventTypeFromAction(action: string | undefined): LiveEventType | null {
  if (!action) return null;
  if (LIVE_EVENT_TYPES.has(action as LiveEventType)) return action as LiveEventType;
  switch (action) {
    case "tombstone":
    case "invalidate_edge":
      return "forget";
    case "restore":
    case "share":
    case "unshare":
      return "update";
    default:
      return null;
  }
}

/**
 * Subscribe to live memory events for one owner space.
 * When `options.lastEventId` is supplied, replays missed events from the owner's
 * bounded ring buffer before streaming new events.
 * Returns an idempotent unsubscribe callback.
 */
export function subscribeLiveEvents(
  ownerId: string | null | undefined,
  listener: LiveEventListener,
  options?: SubscribeLiveEventsOptions,
): () => void {
  const key = normalizeOwnerKey(ownerId);
  const lastEventId = options?.lastEventId?.trim();
  if (lastEventId) {
    for (const missed of missedEventsSince(key, lastEventId)) {
      try {
        listener(missed);
      } catch {
        // Broken subscriber must never disrupt subscription setup.
      }
    }
  }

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
 * Publish a live memory pulse event to subscribers of `ownerId` and record it
 * in the owner's bounded replay ring buffer.
 */
export function publishLiveEvent(
  ownerId: string | null | undefined,
  input: PublishLiveEventInput,
): LiveEvent {
  const key = normalizeOwnerKey(ownerId);
  const trimmedTitle = input.title?.trim();
  const event: LiveEvent = {
    id: input.id?.trim() || nextEventId(),
    type: input.type,
    ownerId: ownerId?.trim() ? ownerId.trim() : null,
    actorId: input.actorId?.trim() ? input.actorId.trim() : null,
    nodeIds: [...new Set(input.nodeIds.filter(Boolean))],
    ...(trimmedTitle ? { title: trimmedTitle } : {}),
    ...(input.count !== undefined ? { count: input.count } : {}),
    at: input.at ?? new Date().toISOString(),
  };

  appendToRingBuffer(key, event);

  const bucket = listenersByOwner.get(key);
  if (!bucket || bucket.size === 0) return event;

  for (const listener of bucket) {
    try {
      listener(event);
    } catch {
      // A broken subscriber must never disrupt graph operations or sibling streams.
    }
  }
  return event;
}

/**
 * Bridge Postgres `LISTEN trove_event` notifications from peer replicas into
 * local SSE subscribers, ignoring events emitted by this same process instance.
 * Returns an idempotent detach callback.
 */
export function attachLiveEventBridge(
  notifier: Pick<PgNotifier, "subscribe">,
  options: AttachLiveEventBridgeOptions = {},
): () => void {
  const localInstanceId = options.instanceId ?? LIVE_EVENTS_INSTANCE_ID;
  const channel = options.channel ?? PG_CHANNEL_EVENT;

  return notifier.subscribe(channel, (notification) => {
    if (!notification.payload) return;
    let parsed: LiveEventBridgePayload;
    try {
      parsed = JSON.parse(notification.payload) as LiveEventBridgePayload;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    if (parsed.instanceId && parsed.instanceId === localInstanceId) return;

    const type =
      (parsed.type && LIVE_EVENT_TYPES.has(parsed.type) ? parsed.type : null) ??
      liveEventTypeFromAction(parsed.action);
    if (!type) return;

    const nodeIds = Array.isArray(parsed.nodeIds)
      ? parsed.nodeIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : parsed.entityTable === "node" && typeof parsed.entityId === "string"
        ? [parsed.entityId]
        : [];

    publishLiveEvent(parsed.ownerId ?? null, {
      ...(typeof parsed.id === "string" && parsed.id.trim() ? { id: parsed.id } : {}),
      type,
      actorId: typeof parsed.actorId === "string" ? parsed.actorId : null,
      nodeIds,
      ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
      ...(typeof parsed.count === "number" ? { count: parsed.count } : {}),
      ...(typeof parsed.at === "string" ? { at: parsed.at } : {}),
    });
  });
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

/** Read the currently buffered live events for one owner (newest last). */
export function bufferedLiveEvents(ownerId?: string | null): LiveEvent[] {
  return [...(bufferByOwner.get(normalizeOwnerKey(ownerId)) ?? [])];
}

/** Clear buffered live events (one owner, or all owners when omitted). Primarily for tests. */
export function clearLiveEventBuffer(ownerId?: string | null): void {
  if (ownerId !== undefined) {
    bufferByOwner.delete(normalizeOwnerKey(ownerId));
    return;
  }
  bufferByOwner.clear();
}

/**
 * Build an SSE Response streaming live events for one or more authorized owner
 * spaces (e.g. personal space, team space, or both in `scope=all`).
 */
export function createLiveEventStreamResponse(
  ownerIds: Array<string | null | undefined>,
  signal: AbortSignal,
  options: { keepaliveMs?: number; lastEventId?: string | null } = {},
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

      const sendEvent = (event: LiveEvent) => {
        // WHATWG SSE spec §9.2.6: an `id:` block with empty data updates the
        // client's last-event-id without firing a message, and the following
        // `data:` block delivers the JSON payload with that lastEventId —
        // keeping single-line SSE frame parsers 100% compatible too.
        if (event.id) {
          sendRaw(`id: ${event.id}\n\n`);
        }
        sendRaw(`data: ${JSON.stringify(event)}\n\n`);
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

      // Confirm connection immediately so proxies flush headers and the client
      // can flip its live indicator to connected without waiting for an event.
      sendRaw(": connected\n\n");

      for (const ownerId of uniqueKeys) {
        unsubscribers.push(
          subscribeLiveEvents(ownerId, sendEvent, { lastEventId: options.lastEventId }),
        );
      }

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
