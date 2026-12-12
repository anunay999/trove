import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createGraphStore } from "./createStore.js";
import type { GraphStore } from "./graphCore.js";
import { startJobWorker, type JobWorkerHandle } from "./jobWorker.js";
import { PG_CHANNEL_JOB, startPgNotifier, type PgNotifier } from "./pgNotify.js";
import { flushTracing, startTracing } from "./tracing.js";

/**
 * Standalone Trove background job worker entrypoint for multi-replica hosted
 * production (`TROVE_AUTORUN_JOBS=0` on HTTP replicas, dedicated worker replica
 * running `node dist/src/worker.js`). Self-hosted installs continue running the
 * in-process worker by default (`TROVE_AUTORUN_JOBS=1`).
 */

export type StandaloneWorkerOptions = {
  /** Override DATABASE_URL for LISTEN/NOTIFY (defaults to process.env.DATABASE_URL). */
  databaseUrl?: string | null;
  /** Override store instance (defaults to createGraphStore()). */
  store?: GraphStore;
  /** Fallback safety polling interval in ms (default: 30_000). */
  intervalMs?: number;
  /** Max jobs drained per wakeup/tick (default: 20). */
  maxJobsPerTick?: number;
  /** Keep the Node.js event loop alive between reconnects (default: false when called programmatically, true as CLI entrypoint). */
  keepAlive?: boolean;
  log?: (message: string) => void;
  onError?: (error: unknown) => void;
};

export type StandaloneWorkerHandle = {
  readonly driver: "memory" | "postgres" | "custom";
  readonly store: GraphStore;
  readonly notifier: PgNotifier;
  readonly worker: JobWorkerHandle;
  stop(): Promise<void>;
};

export async function startStandaloneWorker(
  options: StandaloneWorkerOptions = {},
): Promise<StandaloneWorkerHandle> {
  const log = options.log ?? ((message: string) => console.log(`[worker] ${message}`));
  const onError = options.onError ?? ((error: unknown) => {
    console.error("[worker]", error instanceof Error ? error.message : error);
  });

  const intervalMs = options.intervalMs ?? 30_000;
  const maxJobsPerTick = options.maxJobsPerTick ?? 20;

  const created = options.store ? null : createGraphStore();
  const store = options.store ?? created!.store;
  const driver: StandaloneWorkerHandle["driver"] = options.store ? "custom" : created!.driver;
  const databaseUrl = options.databaseUrl !== undefined ? options.databaseUrl : process.env.DATABASE_URL;

  const notifier = await startPgNotifier(databaseUrl, {
    channels: [PG_CHANNEL_JOB],
    log: (message) => log(`pg-notify: ${message}`),
    onError: (error) => onError(error),
  });

  const worker = startJobWorker(store, {
    intervalMs,
    maxJobsPerTick,
    notifier,
    log,
    onError,
  });

  // Keep standalone process alive even while pgNotify is temporarily reconnecting.
  const keepAliveTimer = options.keepAlive
    ? setInterval(() => {}, 60_000)
    : null;

  log(
    `started (${driver}, listen=${notifier.enabled ? (notifier.isConnected() ? "connected" : "reconnecting") : "off"}, fallback=${Math.round(intervalMs / 1000)}s)`,
  );

  let stopped = false;
  return {
    driver,
    store,
    notifier,
    worker,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (keepAliveTimer !== null) clearInterval(keepAliveTimer);
      await worker.stop();
      await notifier.close();
      if (!options.store && "close" in store && typeof store.close === "function") {
        await store.close();
      }
      log("stopped cleanly");
    },
  };
}

async function runMain(): Promise<void> {
  await startTracing();
  const handle = await startStandaloneWorker({ keepAlive: true });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] received ${signal}, shutting down...`);
    void handle
      .stop()
      .then(() => flushTracing())
      .catch((error) => {
        console.error("[worker] shutdown error:", error);
      })
      .finally(() => {
        process.exit(0);
      });
  };

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => shutdown(signal));
  }
}

const isEntrypoint = Boolean(
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url,
);

if (isEntrypoint) {
  runMain().catch((error: unknown) => {
    console.error("[worker] fatal error:", error);
    process.exit(1);
  });
}
