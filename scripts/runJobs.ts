import { createGraphStore } from "../src/createStore.js";
import { flushTracing, startTracing } from "../src/tracing.js";

const WORKER_ACTOR_ID = "trove-worker";
const DEFAULT_MAX_JOBS = 10;

const maxJobs = Number(process.argv[2] ?? DEFAULT_MAX_JOBS);
if (!Number.isInteger(maxJobs) || maxJobs < 1) {
  throw new Error("maxJobs argument must be a positive integer.");
}

const { store, driver } = createGraphStore();
const context = {
  actorId: WORKER_ACTOR_ID,
  interfaceId: "worker",
  requestId: `worker-${Date.now()}`,
};

let processed = 0;

await startTracing();

try {
  while (processed < maxJobs) {
    const job = await store.runJob({}, context);
    if (!job || job.status === "pending" || job.status === "running") break;

    processed += 1;
    console.log(JSON.stringify({
      id: job.id,
      kind: job.kind,
      status: job.status,
      attempts: job.attempts,
      error: job.error,
    }));
  }

  console.log(JSON.stringify({ ok: true, driver, processed }));
} finally {
  if ("close" in store && typeof store.close === "function") {
    await store.close();
  }
  // A short-lived process loses everything still in the span buffer, which for
  // a one-shot drain is the whole run.
  await flushTracing();
}
