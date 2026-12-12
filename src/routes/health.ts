import v8 from "node:v8";
import { Hono } from "hono";
import { resolveAuthMode, type AuthContext, type AuthMode, type TroveScope } from "../auth.js";
import type { GraphStore } from "../graphCore.js";

export type HealthRouteDeps = {
  store: Pick<GraphStore, "health">;
  driver: string;
  authorizeRequest: (headers: Headers, scopes: TroveScope[]) => Promise<AuthContext | Response>;
  resolveAuthMode?: () => AuthMode;
};

export function createHealthRouter(deps: HealthRouteDeps): Hono {
  const router = new Hono();
  const getAuthMode = deps.resolveAuthMode ?? (() => resolveAuthMode());

  router.get("/health", (context) => {
    return context.json({
      ok: true,
      service: "trove",
      store: deps.driver,
      auth: getAuthMode(),
    });
  });

  router.get("/ready", async (context) => {
    try {
      await deps.store.health();
      return context.json({ ok: true, service: "trove", store: deps.driver });
    } catch (error) {
      return context.json({
        ok: false,
        service: "trove",
        store: deps.driver,
        error: error instanceof Error ? error.message : "Unknown readiness error",
      }, 503);
    }
  });

  // Memory forensics. Production RSS climbed ~0.42 GB/day from Aug 25 with flat
  // CPU and no FD growth, and the leak could not be pinned from outside the
  // process: the cgroup only says "anonymous memory", which is true of a JS
  // object leak, a Buffer leak and heap fragmentation alike. These three numbers
  // separate those cases — heapUsed climbing means JS objects are retained,
  // external/arrayBuffers climbing means Buffers (pg rows, fetch bodies) are, and
  // neither climbing while rss does means native allocator fragmentation.
  // Admin-only: heap space names and sizes are an internal detail.
  router.get("/v1/debug/memory", async (context) => {
    const auth = await deps.authorizeRequest(context.req.raw.headers, ["graph:admin"]);
    if (auth instanceof Response) return auth;
    return context.json({
      uptimeSeconds: Math.round(process.uptime()),
      memoryUsage: process.memoryUsage(),
      heapStatistics: v8.getHeapStatistics(),
      heapSpaceStatistics: v8.getHeapSpaceStatistics(),
      resourceUsage: process.resourceUsage(),
    });
  });

  return router;
}
