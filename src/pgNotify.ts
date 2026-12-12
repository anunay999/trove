import pg from "pg";

/** Channel notified when a new graph_job row commits (payload: job kind). */
export const PG_CHANNEL_JOB = "trove_job";

/** Channel notified when a graph mutation event commits (payload: compact JSON envelope). */
export const PG_CHANNEL_EVENT = "trove_event";

const CHANNEL_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;

export type PgNotification = {
  channel: string;
  payload: string | undefined;
  processId?: number;
};

export type PgNotificationHandler = (notification: PgNotification) => void;

/** Minimal pg.Client subset needed for LISTEN/NOTIFY (also injectable in tests). */
export type PgListenClient = {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<unknown>;
  on(event: "notification", listener: (msg: pg.Notification) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  removeAllListeners?: () => unknown;
};

export type PgNotifierOptions = {
  /** Initial Postgres LISTEN channels (validated SQL identifiers). */
  channels?: string[];
  /** Optional catch-all notification handler across all subscribed channels. */
  onNotify?: PgNotificationHandler;
  /** Optional error callback; defaults to console.error. */
  onError?: (error: unknown) => void;
  /** Optional informational logger. */
  log?: (message: string) => void;
  /** Initial reconnect delay in milliseconds (default: 1000). */
  initialBackoffMs?: number;
  /** Maximum reconnect delay in milliseconds (default: 30000). */
  maxBackoffMs?: number;
  /** Optional client factory override for unit tests. */
  createClient?: (connectionString: string) => PgListenClient;
};

export type PgNotifier = {
  /** False when created without a Postgres connection string (safe no-op). */
  readonly enabled: boolean;
  /**
   * Subscribe to notifications for a specific channel. Issues `LISTEN`
   * immediately when connected and re-issues on every reconnect.
   * Returns an idempotent unsubscribe callback.
   */
  subscribe(channel: string, handler: PgNotificationHandler): () => void;
  /** True while the dedicated pg.Client is connected and listening. */
  isConnected(): boolean;
  /** Await the initial connection attempt (idempotent; no-op when disabled). */
  start(): Promise<void>;
  /** Permanently stop reconnecting, cancel timers, and close the dedicated client. */
  close(): Promise<void>;
};

export function assertValidPgChannel(channel: string): string {
  if (!CHANNEL_NAME_PATTERN.test(channel)) {
    throw new Error(`Invalid Postgres LISTEN/NOTIFY channel name: ${JSON.stringify(channel)}`);
  }
  return channel;
}

/**
 * Dedicated `pg.Client` wrapper for Postgres `LISTEN/NOTIFY`.
 *
 * Uses one dedicated client outside the query pool (because `LISTEN` state is
 * session-scoped), automatically reconnects with exponential backoff
 * (`1s..30s`), re-registers all subscribed channels after reconnect, and is
 * completely no-op safe when `connectionString` is absent (memory mode).
 */
export function createPgNotifier(
  connectionString?: string | null,
  options: PgNotifierOptions = {},
): PgNotifier {
  const trimmedUrl = connectionString?.trim() ?? "";
  const channels = new Set<string>();
  for (const ch of options.channels ?? []) {
    channels.add(assertValidPgChannel(ch));
  }

  const handlersByChannel = new Map<string, Set<PgNotificationHandler>>();
  const onNotify = options.onNotify;
  const onError = options.onError ?? ((error: unknown) => {
    console.error("[pg-notify]", error instanceof Error ? error.message : error);
  });
  const log = options.log ?? (() => {});
  const initialBackoffMs = Math.max(10, options.initialBackoffMs ?? 1_000);
  const maxBackoffMs = Math.max(initialBackoffMs, options.maxBackoffMs ?? 30_000);
  const clientFactory: (url: string) => PgListenClient =
    options.createClient ?? ((url) => new pg.Client({ connectionString: url, keepAlive: true }));

  if (!trimmedUrl) {
    return {
      enabled: false,
      subscribe(channel: string, handler: PgNotificationHandler): () => void {
        assertValidPgChannel(channel);
        let bucket = handlersByChannel.get(channel);
        if (!bucket) {
          bucket = new Set();
          handlersByChannel.set(channel, bucket);
        }
        bucket.add(handler);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          const current = handlersByChannel.get(channel);
          if (!current) return;
          current.delete(handler);
          if (current.size === 0) handlersByChannel.delete(channel);
        };
      },
      isConnected: () => false,
      start: async () => {},
      close: async () => {
        handlersByChannel.clear();
      },
    };
  }

  let closed = false;
  let connected = false;
  let backoffMs = initialBackoffMs;
  let generation = 0;
  let activeClient: PgListenClient | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let inflightConnect: Promise<void> | null = null;

  const dispatch = (msg: PgNotification): void => {
    if (onNotify) {
      try {
        onNotify(msg);
      } catch (error) {
        onError(error);
      }
    }
    const bucket = handlersByChannel.get(msg.channel);
    if (!bucket) return;
    for (const handler of bucket) {
      try {
        handler(msg);
      } catch (error) {
        onError(error);
      }
    }
  };

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = (myGeneration: number): void => {
    if (closed || myGeneration !== generation || reconnectTimer !== null) return;
    const delay = backoffMs;
    backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
    log(`reconnecting in ${delay}ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed && myGeneration === generation) {
        void connectOnce();
      }
    }, delay);
    reconnectTimer.unref?.();
  };

  const dropClient = async (client: PgListenClient): Promise<void> => {
    try {
      client.removeAllListeners?.();
    } catch {
      // Ignore cleanup errors on already-closed clients.
    }
    try {
      await client.end();
    } catch {
      // Ignore socket errors during teardown.
    }
  };

  const handleDisconnect = (client: PgListenClient, myGeneration: number, error?: unknown): void => {
    if (myGeneration !== generation) return;
    connected = false;
    if (activeClient === client) activeClient = null;
    if (error !== undefined && !closed) onError(error);
    void dropClient(client);
    if (!closed) scheduleReconnect(myGeneration);
  };

  const connectOnce = async (): Promise<void> => {
    if (closed) return;
    if (inflightConnect) return inflightConnect;

    const myGeneration = ++generation;
    const client = clientFactory(trimmedUrl);
    activeClient = client;

    client.on("notification", (msg) => {
      if (closed || myGeneration !== generation) return;
      dispatch({
        channel: msg.channel,
        payload: msg.payload,
        ...(msg.processId !== undefined ? { processId: msg.processId } : {}),
      });
    });

    client.on("error", (error) => {
      handleDisconnect(client, myGeneration, error);
    });

    client.on("end", () => {
      handleDisconnect(client, myGeneration);
    });

    let attempt: Promise<void> | null = null;
    attempt = (async () => {
      try {
        await client.connect();
        if (closed || myGeneration !== generation) {
          await dropClient(client);
          return;
        }
        for (const channel of channels) {
          await client.query(`listen ${channel}`);
          if (closed || myGeneration !== generation) {
            await dropClient(client);
            return;
          }
        }
        connected = true;
        backoffMs = initialBackoffMs;
        log(`listening on ${channels.size > 0 ? [...channels].join(", ") : "(no channels yet)"}`);
      } catch (error) {
        handleDisconnect(client, myGeneration, error);
      } finally {
        if (inflightConnect === attempt) inflightConnect = null;
      }
    })();

    inflightConnect = attempt;
    return attempt;
  };

  // Start connecting immediately so callers do not have to remember start().
  const initialConnect = connectOnce();

  return {
    enabled: true,
    subscribe(channel: string, handler: PgNotificationHandler): () => void {
      const valid = assertValidPgChannel(channel);
      const isNewChannel = !channels.has(valid);
      channels.add(valid);

      let bucket = handlersByChannel.get(valid);
      if (!bucket) {
        bucket = new Set();
        handlersByChannel.set(valid, bucket);
      }
      bucket.add(handler);

      if (isNewChannel && connected && activeClient && !closed) {
        const client = activeClient;
        const myGen = generation;
        void client.query(`listen ${valid}`).catch((error) => {
          handleDisconnect(client, myGen, error);
        });
      }

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const current = handlersByChannel.get(valid);
        if (!current) return;
        current.delete(handler);
        if (current.size === 0) handlersByChannel.delete(valid);
      };
    },
    isConnected: () => connected && !closed,
    async start(): Promise<void> {
      if (closed) return;
      await (inflightConnect ?? initialConnect);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      connected = false;
      generation += 1;
      clearReconnectTimer();
      const client = activeClient;
      activeClient = null;
      handlersByChannel.clear();
      if (client) await dropClient(client);
      if (inflightConnect) {
        await inflightConnect.catch(() => undefined);
      }
    },
  };
}

/** Convenience helper: create a PgNotifier and await its initial connect attempt. */
export async function startPgNotifier(
  connectionString?: string | null,
  options: PgNotifierOptions = {},
): Promise<PgNotifier> {
  const notifier = createPgNotifier(connectionString, options);
  await notifier.start();
  return notifier;
}
