import type { GraphOperationContext, GraphStore } from "./graphCore.js";
import { PG_CHANNEL_JOB, type PgNotifier } from "./pgNotify.js";

const WORKER_CONTEXT: GraphOperationContext = {
  actorId: "job-worker",
  interfaceId: "job-worker",
};

export interface JobWorkerOptions {
  /** Fallback safety polling interval in ms (default: 30_000). */
  intervalMs?: number;
  maxJobsPerTick?: number;
  log?: (message: string) => void;
  onError?: (error: unknown) => void;
  /** Optional periodic hook invoked after draining jobs on each scheduled tick (e.g. weekly digests). */
  onTick?: () => Promise<void>;
  /** Optional Postgres LISTEN/NOTIFY client; wakes the worker immediately on `trove_job`. */
  notifier?: Pick<PgNotifier, "subscribe"> | null;
  /** Postgres NOTIFY channel name to listen on (default: "trove_job"). */
  notifyChannel?: string;
}

export interface JobWorkerHandle {
  /** Trigger an immediate job drain without waiting for the polling interval. */
  wake(): void;
  stop(): Promise<void>;
}

export function startJobWorker(store: GraphStore, options: JobWorkerOptions = {}): JobWorkerHandle {
  const intervalMs = options.intervalMs ?? 30_000;
  const maxJobsPerTick = options.maxJobsPerTick ?? 20;
  const log = options.log ?? (() => {});
  const onError = options.onError ?? ((error: unknown) => {
    console.error("[job-worker]", error instanceof Error ? error.message : error);
  });

  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let wakePending = false;
  let periodicPending = false;
  let activeTick: Promise<void> = Promise.resolve();

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const drainJobs = async (): Promise<void> => {
    let ran = 0;
    while (!stopped && ran < maxJobsPerTick) {
      const job = await store.runJob({}, WORKER_CONTEXT);
      if (!job) break;
      ran += 1;
      if (job.status === "dead") {
        log(`job ${job.kind} (${job.id}) dead after ${job.attempts} attempts: ${job.error ?? "unknown error"}`);
        continue;
      }
      if (job.status === "failed") {
        log(`job ${job.kind} (${job.id}) failed: ${job.error ?? "unknown error"}`);
        continue;
      }
    }
    if (ran > 0) log(`drained ${ran} job(s)`);
  };

  const schedule = (): void => {
    if (stopped) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      trigger(true);
    }, intervalMs);
    timer.unref?.();
  };

  const runLoop = async (initialPeriodic: boolean): Promise<void> => {
    running = true;
    let runPeriodic = initialPeriodic;
    try {
      while (!stopped) {
        wakePending = false;
        await drainJobs();
        if (!stopped && runPeriodic && options.onTick) {
          await options.onTick();
        }
        runPeriodic = periodicPending;
        periodicPending = false;
        if (!wakePending && !runPeriodic) break;
      }
    } finally {
      running = false;
      schedule();
    }
  };

  const trigger = (periodic: boolean): void => {
    if (stopped) return;
    if (running) {
      if (periodic) periodicPending = true;
      else wakePending = true;
      return;
    }
    clearTimer();
    activeTick = runLoop(periodic).catch(onError);
  };

  const unsubscribeNotifier = options.notifier
    ? options.notifier.subscribe(options.notifyChannel ?? PG_CHANNEL_JOB, () => {
        trigger(false);
      })
    : null;

  trigger(true);

  return {
    wake() {
      trigger(false);
    },
    async stop() {
      stopped = true;
      unsubscribeNotifier?.();
      clearTimer();
      await activeTick;
    },
  };
}
