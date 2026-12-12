try {
  process.loadEnvFile(new URL("../.env", import.meta.url).pathname);
} catch {
  // .env is optional; real environment variables always win.
}

import { randomUUID } from "node:crypto";
import v8 from "node:v8";

import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { Hono, type Context as HonoContext } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { getSkill, llmsTxt, loadMcpSkillCatalog, skillsIndexMarkdown } from "./skills.js";
import { z } from "zod";
import {
  annotateInputSchema,
  captureInputSchema,
  createViewInputSchema,
  deleteViewInputSchema,
  enqueueJobInputSchema,
  eventFeedInputSchema,
  forgetInputSchema,
  shareInputSchema,
  shareableInputSchema,
  graphChatInputSchema,
  grepInputSchema,
  ingestInputSchema,
  invalidateEdgeInputSchema,
  linkInputSchema,
  listViewsInputSchema,
  listJobsInputSchema,
  neighborhoodInputSchema,
  projectInputSchema,
  readViewInputSchema,
  readInputSchema,
  readDocumentInputSchema,
  readSourceInputSchema,
  recallInputSchema,
  rememberInputSchema,
  runJobInputSchema,
  searchInputSchema,
  updateInputSchema,
} from "./contracts.js";
import { forget, ingest, remember } from "./agentOps.js";
import {
  deleteCleanupSources,
  deleteSourcesInputSchema,
  discoverCleanupCandidates,
  personalCleanupContext,
  retireCleanupNotes,
  retireNotesInputSchema,
} from "./cleanup.js";
import { TeamSpaceError } from "./spaces.js";
import {
  AuthError,
  applyImpersonation,
  authErrorBody,
  listServiceTokenSummaries,
  operationContextFromAuth,
  requireAuthFromHeaders,
  type AuthContext,
  type AuthResolvers,
  type TroveScope,
} from "./auth.js";
import {
  createApiKeyResolver,
  createClerkResolver,
  createOAuthResolver,
  createServiceOwnerResolver,
  createSpacesResolver,
  PRE_APPROVED_METADATA_KEY,
} from "./clerkAuth.js";
import {
  buildProtectedResourceMetadata,
  requestOrigin,
  resourceMetadataUrl,
} from "./oauthMetadata.js";
import { createGraphStore } from "./createStore.js";
import {
  EdgeValidityConflictError,
  ownerScope,
  selectSkeletonNodeIds,
  type GraphEvent,
  type GraphSkeletonEdge,
  type GraphSkeletonNode,
  type GraphSkeletonResult,
  type GraphTotals,
} from "./graphCore.js";
import { isSmokeEvent } from "./events.js";
import { scopeEnqueueInput } from "./jobs.js";
import { buildMemoryIndex } from "./memoryIndex.js";
import { buildMorningBriefing, buildTopicBrief } from "./briefing.js";
import { createLiveEventStreamResponse, publishLiveEvent } from "./liveEvents.js";
import { buildCompositionSwarm, buildVitalitySwarm, classifyGraphVitality } from "./vitality.js";
import { sourceDaySeries } from "./sourceStats.js";
import { jobResultAs } from "./jobResults.js";
import { flushTracing, startTracing, tracingEnabled } from "./tracing.js";
import { createGraphChatModelFromEnv } from "./chatModel.js";
import { graphChatResponse } from "./graphChat.js";
import { startJobWorker } from "./jobWorker.js";
import {
  declaresTasksExtension,
  drainExportTasks,
  isTasksMethodRequest,
  type JsonRpcRequestLike,
  McpTaskStore,
  startExportObsidianTask,
  TASKS_EXTENSION_ID,
  taskAckResult,
  taskCreateResult,
  taskDetailedResult,
  type TaskViewer,
} from "./mcpTasks.js";
import { createTroveMcpServerWithPrimer } from "./mcpTools.js";
import { buildObsidianVaultExport } from "./obsidianExport.js";
import { PgGraphStore } from "./pgStore.js";
import { troveTools, visibleTiers } from "./toolDefinitions.js";
import { UserStore, type ApiKeySummary } from "./users.js";
import {
  BillingProviderError,
  FOUNDING_ENDS_AT,
  FOUNDING_PRICE_USD_MONTHLY,
  PLANS,
  PlanLimitError,
  WebhookSignatureError,
  assertRoomFor,
  assertRoomForChat,
  assertRoomForImport,
  assertRoomForMediaIngest,
  assertRoomForRecall,
  assertRoomForStorage,
  billingConfigFromEnv,
  createCheckout,
  createPortalLink,
  effectivePlan,
  isFoundingFreeActive,
  isFoundingMember,
  nextUtcMonthIso,
  proProductIds,
  resolvePlanLimits,
  subscriptionUpdateFromEvent,
  utcPeriodYm,
  verifyWebhook,
  type PlanId,
} from "./billing.js";
import { BillingStore } from "./billingStore.js";
import {
  blobConfigFromEnv,
  buildObjectKey,
  deleteObject,
  formatStorageUri,
  headObject,
  isValidObjectKeyForOwner,
  mediaKindForMimeType,
  normalizeMimeType,
  parseStorageUri,
  presignGetUrl,
  presignPutUrl,
} from "./blobStore.js";
import {
  assertNoSecretsInTeamMedia,
  extractMediaText,
  finalizeSourceInputSchema,
  resolveUploadOwnerId,
  uploadUrlInputSchema,
} from "./multimodal.js";
import {
  loopsConfigFromEnv,
  notifyFirstSignIn,
  notifyPlanUpgraded,
  notifyWaitlistApproved,
} from "./loops.js";
import { createWeeklyDigestTicker } from "./weeklyDigest.js";
import { RateLimitError, RateLimiter, clientIpFromHeaders, type RateLimitBucket } from "./rateLimit.js";
import { DASHBOARD_PATHS, dashboardCacheControl } from "./webRoutes.js";
import { Lifecycle, lifecycleConfigFromEnv } from "./lifecycle.js";
import { runLifecycleDailyPass, startLifecycleDaily } from "./lifecycleDaily.js";
import { createClerkClient } from "@clerk/backend";

const app = new Hono();
const compressMiddleware = compress();
// Compress JSON API responses and static assets (skips SSE streams like /v1/graph-chat, /v1/events/stream and /mcp).
app.use("*", async (context, next) => {
  const path = context.req.path;
  if (path === "/v1/graph-chat" || path === "/v1/chat" || path === "/v1/events/stream" || path === "/mcp") {
    return next();
  }
  return compressMiddleware(context, next);
});

const KB = 1024;
const MB = 1024 * 1024;
const onPayloadTooLarge = (context: HonoContext) =>
  context.json({ error: "payload_too_large", message: "Request body exceeds the maximum allowed size." }, 413);

app.use("/v1/billing/webhook", bodyLimit({ maxSize: 256 * KB, onError: onPayloadTooLarge }));
app.use("/v1/ingest", bodyLimit({ maxSize: 10 * MB, onError: onPayloadTooLarge }));
app.use("/mcp", bodyLimit({ maxSize: 10 * MB, onError: onPayloadTooLarge }));
const defaultApiBodyLimit = bodyLimit({ maxSize: 2 * MB, onError: onPayloadTooLarge });
app.use("/v1/*", async (context, next) => {
  const path = context.req.path;
  if (path === "/v1/ingest" || path === "/v1/billing/webhook") return next();
  return defaultApiBodyLimit(context, next);
});

const rateLimiter = new RateLimiter();

function enforceRateLimit(
  auth: AuthContext | undefined,
  bucket: RateLimitBucket,
  headers?: Headers,
): void {
  if (bucket === "webhook" || bucket === "waitlist") {
    rateLimiter.assertAllowed(bucket, `ip:${headers ? clientIpFromHeaders(headers) : "unknown"}`);
    return;
  }
  // Only rate-limit signed-in hosted accounts; admins and self-hosted/service callers pass.
  if (!auth?.identity || auth.identity.role === "admin") return;
  rateLimiter.assertAllowed(bucket, `user:${auth.identity.userId}`);
}
const { store, driver } = createGraphStore();
const chatModel = createGraphChatModelFromEnv();

const sharedPool = store instanceof PgGraphStore ? store.getPool() : undefined;

// User accounts and per-user API keys need Postgres; without it (in-memory
// dev store) the Clerk/key resolvers stay off and env tokens rule alone.
const userStore = process.env.DATABASE_URL
  ? new UserStore({ connectionString: process.env.DATABASE_URL, ...(sharedPool ? { pool: sharedPool } : {}) })
  : null;
// Paid plans (src/billing.ts): on only when a payment provider is configured
// and accounts exist. Self-hosted, both are null and nothing is metered.
const billing = userStore ? billingConfigFromEnv() : null;
const billingStore = billing && process.env.DATABASE_URL
  ? new BillingStore({ connectionString: process.env.DATABASE_URL, ...(sharedPool ? { pool: sharedPool } : {}) })
  : null;
// Cloudflare R2 / S3 multimodal blob storage (src/blobStore.ts). Optional:
// unset disables binary uploads cleanly with 501 storage_not_configured.
const blobConfig = blobConfigFromEnv();
// Loops communications (src/loops.ts): off when LOOPS_API_KEY is unset or no
// user directory exists; best-effort and never blocks API responses.
const loops = userStore ? loopsConfigFromEnv() : null;
const welcomedUsers = new Set<string>();
const WELCOMED_CACHE_CAP = 2_000;
function markWelcomedInMemory(userId: string): void {
  if (welcomedUsers.size >= WELCOMED_CACHE_CAP) {
    const oldest = welcomedUsers.values().next();
    if (!oldest.done) welcomedUsers.delete(oldest.value);
  }
  welcomedUsers.add(userId);
}

// Lifecycle emails and operator pings (src/lifecycle.ts). Off unless
// LOOPS_API_KEY / TROVE_SLACK_WEBHOOK_URL are set.
const lifecycle = new Lifecycle(lifecycleConfigFromEnv(loops));
const lifecycleProducts = {
  annualProductId: billing?.proAnnualProductId ?? null,
  foundingProductId: billing?.proFoundingProductId ?? null,
};
userStore?.onLifecycle({
  userCreated: (user) => void lifecycle.userCreated(user),
});

/** Run a metered check; when it refuses, tell the lifecycle once before rethrowing. */
async function meteredCheck(
  auth: AuthContext,
  plan: Awaited<ReturnType<typeof resolveCallerBilling>>["plan"],
  period: string,
  check: () => void,
): Promise<void> {
  try {
    check();
  } catch (error) {
    if (error instanceof PlanLimitError && auth.identity) {
      void lifecycle.limitReached(
        { id: auth.identity.userId, email: auth.identity.email },
        plan,
        error.metric,
        period,
      );
    }
    throw error;
  }
}

async function resolveCallerBilling(auth: AuthContext) {
  const userId = auth.identity!.userId;
  const [account, allPlans] = await Promise.all([
    billingStore!.account(userId),
    billingStore!.plans(),
  ]);
  const planId = effectivePlan(account);
  const plan = resolvePlanLimits(allPlans[planId], account?.limitOverrides);
  return {
    account,
    allPlans,
    planId,
    plan,
    ownerId: auth.ownerId ?? userId,
  };
}

/**
 * Throws PlanLimitError when this caller's plan has no room for another note
 * or imported document. Only metered: a signed-in account writing to its own
 * space. Service tokens, admins, "view as" sessions, team spaces and revisions
 * of an existing note all pass, as does every write when billing is off.
 */
async function assertRoomToWrite(
  auth: AuthContext | undefined,
  write: { space?: string | undefined; revises: boolean; importBytes?: number },
): Promise<void> {
  enforceRateLimit(auth, write.importBytes !== undefined ? "ingest" : "write");
  if (!billingStore || !auth?.identity || auth.impersonating) return;
  if (auth.identity.role === "admin" || write.space === "team") return;
  if (write.importBytes !== undefined) {
    const { plan, ownerId } = await resolveCallerBilling(auth);
    if (plan.importBytesLimit === null) return;
    const imported = await billingStore.importedBytes(ownerId);
    await meteredCheck(auth, plan, "all", () => assertRoomForImport(plan, imported, write.importBytes!));
    return;
  }
  if (write.revises) return;
  const { plan, ownerId } = await resolveCallerBilling(auth);
  if (plan.noteLimit === null) return;
  const liveNotes = await billingStore.liveNotes(ownerId);
  await meteredCheck(auth, plan, "all", () => assertRoomFor(plan, liveNotes));
  // Notes only count up one at a time, so the note this write adds is the one that can cross 80%.
  void lifecycle.usageMoved(
    { id: auth.identity.userId, email: auth.identity.email },
    plan,
    "notes",
    liveNotes + 1,
    "all",
  );
}

function recordImportAdded(auth: AuthContext | undefined, space: string | undefined, importBytes: number): void {
  if (!billingStore || !auth?.identity || auth.impersonating || space === "team") return;
  billingStore.noteImportAdded(auth.ownerId ?? auth.identity.userId, importBytes);
}

/**
 * Throws PlanLimitError when this caller's plan cannot accept another media
 * upload (single-file cap, total media storage, or monthly media ingests).
 * Rate limiting is enforced separately by the caller.
 */
async function assertRoomForMediaUpload(
  auth: AuthContext | undefined,
  upload: { space?: string | undefined; byteSize: number },
): Promise<{
  plan: Awaited<ReturnType<typeof resolveCallerBilling>>["plan"];
  ownerId: string;
  period: string;
} | null> {
  if (!billingStore || !auth?.identity || auth.impersonating) return null;
  if (auth.identity.role === "admin" || upload.space === "team") return null;
  const { plan, ownerId } = await resolveCallerBilling(auth);
  const period = utcPeriodYm();
  const [usedStorage, usedMediaIngests] = await Promise.all([
    billingStore.storageBytes(ownerId),
    billingStore.monthlyMediaIngests(ownerId, period),
  ]);
  await meteredCheck(auth, plan, "all", () => assertRoomForStorage(plan, usedStorage, upload.byteSize));
  await meteredCheck(auth, plan, period, () => assertRoomForMediaIngest(plan, usedMediaIngests));
  return { plan, ownerId, period };
}

/**
 * Throws PlanLimitError when this caller has exhausted their monthly recall
 * allowance, and records the recall when allowed. Direct read/grep/export are
 * never metered.
 */
async function assertRoomToRecall(auth: AuthContext | undefined): Promise<void> {
  enforceRateLimit(auth, "recall");
  if (!billingStore || !auth?.identity || auth.impersonating) return;
  if (auth.identity.role === "admin") return;
  const { plan, ownerId } = await resolveCallerBilling(auth);
  const period = utcPeriodYm();
  if (plan.monthlyRecallLimit !== null) {
    const used = await billingStore.monthlyRecalls(ownerId);
    await meteredCheck(auth, plan, period, () => assertRoomForRecall(plan, used));
  }
  const recalls = await billingStore.recordRecall(ownerId);
  void lifecycle.usageMoved({ id: auth.identity.userId, email: auth.identity.email }, plan, "recalls", recalls, period);
}

/**
 * Throws PlanLimitError when this caller has exhausted their monthly AI
 * graph-chat (LLM prose) allowance, and records the call when allowed.
 */
async function assertRoomToChat(auth: AuthContext | undefined): Promise<void> {
  enforceRateLimit(auth, "graph_chat");
  if (!billingStore || !auth?.identity || auth.impersonating) return;
  if (auth.identity.role === "admin") return;
  const { plan, ownerId } = await resolveCallerBilling(auth);
  const period = utcPeriodYm();
  if (plan.monthlyChatLimit !== null) {
    const used = await billingStore.monthlyChats(ownerId);
    await meteredCheck(auth, plan, period, () => assertRoomForChat(plan, used));
  }
  const chats = await billingStore.recordChat(ownerId);
  void lifecycle.usageMoved({ id: auth.identity.userId, email: auth.identity.email }, plan, "chats", chats, period);
}

const authResolvers: AuthResolvers = {};
if (userStore) {
  const sharedResolveSpaces = createSpacesResolver(userStore);
  authResolvers.resolveApiKey = createApiKeyResolver(userStore, sharedResolveSpaces);
  const clerkResolver = createClerkResolver(userStore);
  if (clerkResolver) authResolvers.resolveClerkToken = clerkResolver;
  const oauthResolver = createOAuthResolver(userStore, sharedResolveSpaces);
  if (oauthResolver) authResolvers.resolveOAuthToken = oauthResolver;
  authResolvers.resolveServiceOwnerId = createServiceOwnerResolver(userStore);
}

app.use("/mcp", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowHeaders: [
    "Authorization",
    "Content-Type",
    "X-Trove-Interface",
    "X-Request-Id",
    "mcp-session-id",
    "Last-Event-ID",
    "mcp-protocol-version",
    // Required on every 2026-07-28 POST (SEP-2243): without these in the CORS
    // allowlist a browser connector (claude.ai, Cursor web) cannot send them,
    // and every request dies at the -32020 header check.
    "Mcp-Method",
    "Mcp-Name",
    "Mcp-Param-*",
  ],
  exposeHeaders: ["mcp-session-id", "mcp-protocol-version"],
}));

// ---- MCP serving (SDK v2: protocol 2026-07-28 + 2025-era fallback) ----------
//
// One web-standard handler serves both eras from /mcp: modern requests carry
// their own per-request _meta envelope (no initialize, no session ids); 2025
// clients keep their handshake and are served per-request statelessly — the
// same posture the old code built by hand. The factory runs once per request
// (per connection on stdio), and the per-caller auth context travels through
// the handler's documented authInfo pass-through: the SDK never reads
// Authorization itself.
const taskStore = process.env.DATABASE_URL
  ? new McpTaskStore({ connectionString: process.env.DATABASE_URL, ...(sharedPool ? { pool: sharedPool } : {}) })
  : null;

/** Identity the server stamps in every result's _meta (2026-07-28 SHOULD). */
const TROVE_MCP_SERVER_INFO = { name: "trove", version: "0.2.0" };

const mcpSkills = await loadMcpSkillCatalog();

const mcpHandler = createMcpHandler(
  async (ctx) => {
    const authContext = mcpAuthContextFrom(ctx.authInfo);
    return createTroveMcpServerWithPrimer(store, authContext, {
      era: ctx.era,
      tasks: taskStore !== null,
      skills: mcpSkills,
      beforeWrite: (write) => assertRoomToWrite(authContext, write),
      afterImport: ({ space, importBytes }) => recordImportAdded(authContext, space, importBytes),
      beforeRecall: () => assertRoomToRecall(authContext),
    });
  },
  { onerror: (error) => console.error("[mcp]", error) },
);

/** Pull the trove AuthContext back out of the authInfo pass-through. */
function mcpAuthContextFrom(authInfo: AuthInfo | undefined): AuthContext | undefined {
  const carried = (authInfo?.extra as { troveAuth?: AuthContext } | undefined)?.troveAuth;
  if (carried) return carried;
  // serveStdio-style callers pass no authInfo; without one the surface is the
  // full local-dev toolset, which only happens here when auth is disabled.
  return undefined;
}

function troveMcpAuthInfo(authContext: AuthContext, authorization: string | undefined): AuthInfo {
  return {
    token: parseBearer(authorization) ?? "",
    clientId: authContext.actorId,
    scopes: authContext.scopes,
    extra: { troveAuth: authContext },
  };
}

function parseBearer(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const [scheme, token] = authorization.split(" ", 2);
  return scheme?.toLowerCase() === "bearer" && token ? token : null;
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return JSON.parse(await request.text());
  } catch {
    // A body the JSON parser rejects is the SDK handler's problem to answer
    // (it owns the protocol-level parse errors), not the seam's.
    return undefined;
  }
}

function isToolCallFor(parsed: unknown, toolName: string): parsed is JsonRpcRequestLike {
  if (typeof parsed !== "object" || parsed === null) return false;
  const method = (parsed as { method?: unknown }).method;
  if (method !== "tools/call") return false;
  const params = (parsed as { params?: unknown }).params;
  if (typeof params !== "object" || params === null) return false;
  return (params as { name?: unknown }).name === toolName;
}

function taskViewerFrom(authContext: AuthContext): TaskViewer {
  return {
    actorId: authContext.actorId,
    ownerId: authContext.ownerId,
    superuser: authContext.superuser,
  };
}

const JSON_RPC_HEADERS = { "content-type": "application/json" };

function jsonRpcResultResponse(id: unknown, result: unknown): Response {
  if (id === undefined) return new Response(null, { status: 202 });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: JSON_RPC_HEADERS });
}

function jsonRpcErrorResponse(id: unknown, code: number, message: string, data?: unknown): Response {
  if (id === undefined) return new Response(null, { status: 202 });
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } }),
    { status: 200, headers: JSON_RPC_HEADERS },
  );
}

/** tasks/get | tasks/update | tasks/cancel, dispatched ahead of the SDK. */
async function tasksMethodResponse(parsed: JsonRpcRequestLike, authContext: AuthContext): Promise<Response> {
  if (!declaresTasksExtension(parsed)) {
    // The extension's methods exist only for clients that declared the
    // capability — on any request shape (spec: MUST return -32021).
    return jsonRpcErrorResponse(parsed.id, -32021, "Missing required client capability", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } },
    });
  }
  if (!taskStore) {
    return jsonRpcErrorResponse(parsed.id, -32603, "Task store unavailable (no DATABASE_URL configured).");
  }
  const taskId = (parsed.params as { taskId?: unknown } | undefined)?.taskId;
  if (typeof taskId !== "string") {
    return jsonRpcErrorResponse(parsed.id, -32602, "Invalid params: taskId is required.");
  }
  const task = await taskStore.get(taskId, taskViewerFrom(authContext));
  if (!task) {
    return jsonRpcErrorResponse(parsed.id, -32602, "Failed to retrieve task: Task not found");
  }
  if (parsed.method === "tasks/get") {
    return jsonRpcResultResponse(parsed.id, taskDetailedResult(task, TROVE_MCP_SERVER_INFO));
  }
  if (parsed.method === "tasks/update") {
    // Trove tasks never enter input_required (no mid-task elicitation), so
    // no input request is ever outstanding — per spec, responses for
    // non-outstanding keys are ignored and the update is acknowledged.
    return jsonRpcResultResponse(parsed.id, taskAckResult(TROVE_MCP_SERVER_INFO));
  }
  // tasks/cancel: cooperative. The row flips to cancelled only if the work
  // had not finished; either way the client is done with the handle.
  await taskStore.cancel(taskId);
  return jsonRpcResultResponse(parsed.id, taskAckResult(TROVE_MCP_SERVER_INFO));
}

/**
 * export_obsidian with the tasks extension negotiated: insert the durable
 * task row (its commit is the extension's "durably created" requirement),
 * answer tools/call with the task handle, run the export off the request,
 * and let the client poll tasks/get for the CallToolResult.
 */
async function exportObsidianTaskResponse(parsed: JsonRpcRequestLike, authContext: AuthContext): Promise<Response> {
  const owner = operationContextFromAuth(authContext);
  const task = await taskStore!.create({
    kind: "export_obsidian",
    request: {
      tool: "export_obsidian",
      arguments: (parsed.params as { arguments?: unknown } | undefined)?.arguments ?? {},
    },
    viewer: taskViewerFrom(authContext),
  });
  startExportObsidianTask(store, taskStore!, task.id, owner);
  return jsonRpcResultResponse(parsed.id, taskCreateResult(task, TROVE_MCP_SERVER_INFO));
}

app.get("/health", (context) => {
  return context.json({
    ok: true,
    service: "trove",
    store: driver,
    auth: process.env.TROVE_SERVICE_TOKENS?.trim() ? "token" : "disabled",
  });
});

// OAuth 2.0 Protected Resource Metadata (RFC 9728). Browser MCP connectors
// (claude.ai) read this to discover the Clerk authorization server. Served at
// both the bare path and the /mcp-suffixed path, and left public + CORS-open.
const serveProtectedResourceMetadata = (context: HonoContext) => {
  const origin = requestOrigin(context.req.url, context.req.raw.headers);
  const metadata = buildProtectedResourceMetadata(origin);
  context.header("Access-Control-Allow-Origin", "*");
  if (!metadata) {
    return context.json({ error: "oauth_not_configured", message: "No Clerk publishable key configured." }, 404);
  }
  return context.json(metadata);
};
app.get("/.well-known/oauth-protected-resource", serveProtectedResourceMetadata);
app.get("/.well-known/oauth-protected-resource/mcp", serveProtectedResourceMetadata);

app.get("/ready", async (context) => {
  try {
    await store.health();
    return context.json({ ok: true, service: "trove", store: driver });
  } catch (error) {
    return context.json({
      ok: false,
      service: "trove",
      store: driver,
      error: error instanceof Error ? error.message : "Unknown readiness error",
    }, 503);
  }
});

app.all("/mcp", async (context) => {
  try {
    const authContext = await requireAuthFromHeaders(context.req.raw.headers, ["graph:read"], "mcp", authResolvers);

    // Tasks-extension seam. The io.modelcontextprotocol/tasks methods and
    // task-capable tools/call (export_obsidian) are dispatched HERE, ahead of
    // the SDK handler, because the SDK cannot serve them today: the v2 era
    // gate shadows the historical tasks/get / tasks/cancel core method names
    // with -32601 (typescript-sdk #2598, fix #2599 unmerged at 2.0.0) and the
    // high-level registerTool callback cannot author the "task" result
    // family. Everything else — both eras — goes to the SDK handler below.
    // See src/mcpTasks.ts for the durable Postgres task store.
    if (
      context.req.method === "POST"
      && (context.req.header("content-type") ?? "").startsWith("application/json")
    ) {
      const parsed = await readJsonBody(context.req.raw.clone());
      if (parsed !== undefined && !Array.isArray(parsed)) {
        if (isTasksMethodRequest(parsed)) {
          return tasksMethodResponse(parsed, authContext);
        }
        if (
          taskStore
          && isToolCallFor(parsed, "export_obsidian")
          // Same scope semantics as the tool handler: graph:admin is a
          // super-scope (src/auth.ts hasScope), so either grants export.
          && (authContext.scopes.includes("graph:admin") || authContext.scopes.includes("graph:export"))
          && declaresTasksExtension(parsed)
        ) {
          return exportObsidianTaskResponse(parsed, authContext);
        }
      }
    }

    return await mcpHandler.fetch(context.req.raw, { authInfo: troveMcpAuthInfo(authContext, context.req.header("authorization")) });
  } catch (error) {
    if (error instanceof AuthError) {
      // Point browser MCP clients at the resource metadata so they can start
      // the OAuth flow (RFC 9728 §5.1). Only meaningful on a 401.
      if (error.status === 401) {
        const origin = requestOrigin(context.req.url, context.req.raw.headers);
        context.header("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl(origin)}"`);
      }
      return context.json(authErrorBody(error), error.status);
    }
    throw error;
  }
});

// Every REST body is parsed with a zod schema; without this a bad body fell
// through to Hono's default handler as a bare 500 and the caller never saw
// which field was wrong. Auth errors keep their own status codes above.
app.onError((error, context) => {
  if (error instanceof TeamSpaceError) return context.json({ error: error.code, message: error.message }, 400);
  if (error instanceof RateLimitError) {
    const { result } = error;
    context.header("Retry-After", String(result.retryAfterSeconds));
    context.header("RateLimit-Limit", String(result.limit));
    context.header("RateLimit-Remaining", "0");
    context.header("RateLimit-Reset", String(Math.ceil(result.resetAtMs / 1000)));
    return context.json({
      error: error.code,
      message: error.message,
      bucket: result.bucket,
      retryAfterSeconds: result.retryAfterSeconds,
    }, 429);
  }
  if (error instanceof PlanLimitError) {
    return context.json({
      error: error.code,
      message: error.message,
      plan: error.plan.id,
      metric: error.metric,
      used: error.used,
      limit: error.limit,
      ...(error.resetsAt ? { resetsAt: error.resetsAt } : {}),
    }, 402);
  }
  if (error instanceof z.ZodError) {
    return context.json({
      error: "invalid_input",
      message: error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "),
      issues: error.issues,
    }, 400);
  }
  console.error(error);
  return context.text("Internal Server Error", 500);
});

app.get("/v1/tools", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const tiers = visibleTiers(auth.scopes);
  return context.json({
    tools: troveTools
      .filter((tool) => tiers.has(tool.tier))
      .map((tool) => ({
        name: tool.name,
        tier: tool.tier,
        description: tool.description,
      })),
  });
});

/**
 * The space a dashboard read looks at. "team" swaps the owner for the team's
 * shared space, so every own-space read below reads that space unchanged; the
 * caller's membership was already checked when their spaces were resolved.
 */
function dashboardScope(auth: AuthContext, scope: string | undefined, allowed: string[]) {
  const own = operationContextFromAuth(auth);
  const choice = scope ?? "mine";
  if (!allowed.includes(choice)) {
    return Response.json({ error: "invalid_scope", message: `scope must be one of ${allowed.join(", ")}.` }, { status: 400 });
  }
  if (choice === "mine") return { choice, own, team: null };
  const teamSpace = auth.sharedOwnerIds?.[0];
  if (!teamSpace) return Response.json({ error: "no_team", message: "You are not in a team." }, { status: 404 });
  return { choice, own, team: { ...own, ownerId: teamSpace, sharedOwnerIds: [] } };
}

function liveOwnerForOperation(
  op: ReturnType<typeof operationContextFromAuth>,
  space?: "mine" | "team",
): string | null {
  if (space === "team" && op.sharedOwnerIds?.[0]) return op.sharedOwnerIds[0];
  return op.ownerId ?? null;
}

const graphExpandInputSchema = z.object({
  scope: z.enum(["mine", "team", "all"]).optional(),
  focus: z.string().trim().min(1).optional(),
  ids: z.array(z.string().trim().min(1)).max(200).optional(),
  depth: z.union([z.literal(1), z.literal(2)]).optional(),
  limit: z.number().int().min(1).max(300).optional(),
});

function parsePositiveIntQuery(raw: string | undefined, min: number, max: number): number | null | "invalid" {
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) return "invalid";
  return Math.max(min, Math.min(max, parsed));
}

function mergeGraphTotals(a: GraphTotals, b: GraphTotals): GraphTotals {
  const byType: Record<string, number> = { ...a.byType };
  for (const [key, count] of Object.entries(b.byType)) {
    byType[key] = (byType[key] ?? 0) + count;
  }
  return {
    nodes: a.nodes + b.nodes,
    edges: a.edges + b.edges,
    review: a.review + b.review,
    orphans: a.orphans + b.orphans,
    byType,
  };
}

function mergeSkeletonResults(
  mine: GraphSkeletonResult,
  team: GraphSkeletonResult,
  limit: number,
  focus?: string,
): GraphSkeletonResult & { teamNodeIds: string[] } {
  const totals = mergeGraphTotals(mine.totals, team.totals);
  const nodeById = new Map<string, GraphSkeletonNode>();
  const teamIds = new Set<string>();
  for (const node of mine.nodes) nodeById.set(node.id, node);
  for (const node of team.nodes) {
    teamIds.add(node.id);
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  }
  const edgeById = new Map<string, GraphSkeletonEdge>();
  for (const edge of [...mine.edges, ...team.edges]) {
    if (!edgeById.has(edge.id)) edgeById.set(edge.id, edge);
  }

  const allNodes = [...nodeById.values()];
  const allEdges = [...edgeById.values()];
  let keptNodes = allNodes;
  if (allNodes.length > limit) {
    const focusNode = focus
      ? allNodes.find((node) => node.id === focus || node.slug === focus)
      : undefined;
    const selectedIds = selectSkeletonNodeIds({
      nodes: allNodes.map((node) => ({
        id: node.id,
        degree: node.degree,
        accessCount: node.accessCount,
        updatedAt: node.updatedAt,
        isReview:
          node.type !== "view" &&
          (node.vitality === "fading" || node.vitality === "contested" || node.vitality === "superseded"),
      })),
      edges: allEdges,
      limit,
      focusId: focusNode?.id ?? null,
      totalNodes: totals.nodes,
    });
    keptNodes = selectedIds
      .map((id) => nodeById.get(id))
      .filter((node): node is GraphSkeletonNode => node !== undefined);
  }

  const keptSet = new Set(keptNodes.map((node) => node.id));
  const keptEdges = allEdges.filter(
    (edge) => keptSet.has(edge.fromNodeId) && keptSet.has(edge.toNodeId),
  );
  const teamNodeIds = keptNodes.filter((node) => teamIds.has(node.id)).map((node) => node.id);

  return {
    nodes: keptNodes,
    edges: keptEdges,
    teamNodeIds,
    truncated: keptNodes.length < totals.nodes,
    totals,
  };
}

function searchMatchRank(node: GraphSkeletonNode, qLower: string): number {
  const titleLower = node.title.toLowerCase();
  const slugLower = node.slug.toLowerCase();
  if (titleLower === qLower || slugLower === qLower) return 0;
  if (titleLower.startsWith(qLower) || slugLower.startsWith(qLower)) return 1;
  return 2;
}

app.get("/v1/graph", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team", "all"]);
  if (scope instanceof Response) return scope;

  const parsedLimit = parsePositiveIntQuery(context.req.query("limit"), 1, 1000);
  if (parsedLimit === "invalid") {
    return context.json({ error: "invalid_input", message: "limit must be a positive integer." }, 400);
  }

  // Fast skeleton mode: bounded payload, exact global totals & degrees, zero store.lint(), zero node_revision join.
  if (parsedLimit !== null) {
    const focus = context.req.query("focus")?.trim() || undefined;
    const skeletonOpts = { limit: parsedLimit, ...(focus ? { focus } : {}) };
    if (!scope.team) {
      const skeleton = await store.graphSkeleton(scope.own, skeletonOpts);
      return context.json(skeleton);
    }
    if (scope.choice === "team") {
      const skeleton = await store.graphSkeleton(scope.team, skeletonOpts);
      return context.json({
        ...skeleton,
        teamNodeIds: skeleton.nodes.map((node) => node.id),
      });
    }
    const [mine, team] = await Promise.all([
      store.graphSkeleton(scope.own, skeletonOpts),
      store.graphSkeleton(scope.team, skeletonOpts),
    ]);
    return context.json(mergeSkeletonResults(mine, team, parsedLimit, focus));
  }

  // Legacy full-export path (when `limit` is omitted) — backwards-compatible with existing callers.
  // Omit unused views even on legacy exports so graph_view isn't queried unnecessarily.
  const exportOpts = {
    includeContent: context.req.query("include") === "content",
    includeViews: false,
  };
  if (!scope.team) {
    const [snapshot, lintReport] = await Promise.all([
      store.exportGraph(scope.own, exportOpts),
      store.lint(scope.own),
    ]);
    const { byNodeId } = classifyGraphVitality(snapshot.nodes, snapshot.edges, lintReport.findings);
    return context.json({
      ...snapshot,
      nodes: snapshot.nodes.map((node) => ({
        ...node,
        vitality: byNodeId.get(node.id)?.state ?? "steady",
      })),
    });
  }
  if (scope.choice === "team") {
    const [team, lintReport] = await Promise.all([
      store.exportGraph(scope.team, exportOpts),
      store.lint(scope.team),
    ]);
    const { byNodeId } = classifyGraphVitality(team.nodes, team.edges, lintReport.findings);
    return context.json({
      ...team,
      nodes: team.nodes.map((node) => ({
        ...node,
        vitality: byNodeId.get(node.id)?.state ?? "steady",
      })),
      teamNodeIds: team.nodes.map((node) => node.id),
    });
  }
  // Each edge lives in one space; a private one may point at a team memory, and the union holds both ends.
  const [mine, team, mineLint, teamLint] = await Promise.all([
    store.exportGraph(scope.own, exportOpts),
    store.exportGraph(scope.team, exportOpts),
    store.lint(scope.own),
    store.lint(scope.team),
  ]);
  const combinedNodes = [...mine.nodes, ...team.nodes];
  const combinedEdges = [...mine.edges, ...team.edges];
  const { byNodeId } = classifyGraphVitality(combinedNodes, combinedEdges, [...mineLint.findings, ...teamLint.findings]);
  const teamNodeIds = team.nodes.map((node) => node.id);
  return context.json({
    nodes: combinedNodes.map((node) => ({
      ...node,
      vitality: byNodeId.get(node.id)?.state ?? "steady",
    })),
    edges: combinedEdges,
    views: mine.views,
    teamNodeIds,
  });
});

app.get("/v1/graph/search", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team", "all"]);
  if (scope instanceof Response) return scope;

  const parsedLimit = parsePositiveIntQuery(context.req.query("limit"), 1, 50);
  if (parsedLimit === "invalid") {
    return context.json({ error: "invalid_input", message: "limit must be a positive integer." }, 400);
  }
  const limit = parsedLimit ?? 12;
  const q = (context.req.query("q") ?? "").trim();
  if (q.length < 2) {
    return context.json({
      nodes: [],
      ...(scope.choice === "mine" ? {} : { teamNodeIds: [] }),
    });
  }

  if (!scope.team) {
    const nodes = await store.searchGraphStubs(scope.own, { q, limit });
    return context.json({ nodes });
  }
  if (scope.choice === "team") {
    const nodes = await store.searchGraphStubs(scope.team, { q, limit });
    return context.json({ nodes, teamNodeIds: nodes.map((node) => node.id) });
  }

  const [mineNodes, teamNodes] = await Promise.all([
    store.searchGraphStubs(scope.own, { q, limit }),
    store.searchGraphStubs(scope.team, { q, limit }),
  ]);
  const byId = new Map<string, GraphSkeletonNode>();
  const teamIds = new Set<string>();
  for (const node of mineNodes) byId.set(node.id, node);
  for (const node of teamNodes) {
    teamIds.add(node.id);
    if (!byId.has(node.id)) byId.set(node.id, node);
  }
  const qLower = q.toLowerCase();
  const merged = [...byId.values()]
    .sort(
      (a, b) =>
        searchMatchRank(a, qLower) - searchMatchRank(b, qLower) ||
        b.degree - a.degree ||
        b.accessCount - a.accessCount ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limit);
  const teamNodeIds = merged.filter((node) => teamIds.has(node.id)).map((node) => node.id);
  return context.json({ nodes: merged, teamNodeIds });
});

app.post("/v1/graph/expand", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const rawBody = await context.req.json().catch(() => ({}));
  const body = graphExpandInputSchema.parse(rawBody);
  const scope = dashboardScope(auth, body.scope ?? context.req.query("scope"), ["mine", "team", "all"]);
  if (scope instanceof Response) return scope;

  const limit = body.limit ?? 80;
  const expandOpts = {
    ...(body.focus ? { focus: body.focus } : {}),
    ...(body.ids ? { ids: body.ids } : {}),
    ...(body.depth !== undefined ? { depth: body.depth } : {}),
    limit,
  };

  if (!scope.team) {
    const expanded = await store.expandGraph(scope.own, expandOpts);
    return context.json(expanded);
  }
  if (scope.choice === "team") {
    const expanded = await store.expandGraph(scope.team, expandOpts);
    return context.json({
      ...expanded,
      teamNodeIds: expanded.nodes.map((node) => node.id),
    });
  }

  const [mine, team] = await Promise.all([
    store.expandGraph(scope.own, expandOpts),
    store.expandGraph(scope.team, expandOpts),
  ]);
  const nodeById = new Map<string, GraphSkeletonNode>();
  const teamIds = new Set<string>();
  for (const node of mine.nodes) nodeById.set(node.id, node);
  for (const node of team.nodes) {
    teamIds.add(node.id);
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  }

  const seedRefs = new Set<string>([
    ...(body.focus ? [body.focus] : []),
    ...(body.ids ?? []),
  ]);
  const allNodes = [...nodeById.values()];
  let keptNodes = allNodes;
  if (allNodes.length > limit) {
    const seeds = allNodes.filter((node) => seedRefs.has(node.id) || seedRefs.has(node.slug));
    const seedIdSet = new Set(seeds.map((node) => node.id));
    const rest = allNodes
      .filter((node) => !seedIdSet.has(node.id))
      .sort(
        (a, b) =>
          b.degree - a.degree ||
          b.accessCount - a.accessCount ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.id.localeCompare(b.id),
      );
    keptNodes = [...seeds, ...rest].slice(0, limit);
  }

  const keptSet = new Set(keptNodes.map((node) => node.id));
  const edgeById = new Map<string, GraphSkeletonEdge>();
  for (const edge of [...mine.edges, ...team.edges]) {
    if (keptSet.has(edge.fromNodeId) && keptSet.has(edge.toNodeId) && !edgeById.has(edge.id)) {
      edgeById.set(edge.id, edge);
    }
  }
  const teamNodeIds = keptNodes.filter((node) => teamIds.has(node.id)).map((node) => node.id);
  return context.json({
    nodes: keptNodes,
    edges: [...edgeById.values()],
    teamNodeIds,
  });
});

app.get("/v1/stats", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;

  // ponytail: no "all" here; it would mean merging every rollup below. Graph has it.
  const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team"]);
  if (scope instanceof Response) return scope;
  const owner = scope.team ?? scope.own;
  const leaderboardMode = scope.choice === "team" ? "team" : "agents";
  const [snapshot, jobList, lintReport, sourceRows, memoryDays, memoryTimestamps, eventStats, leaderboard] = await Promise.all([
    store.exportGraph(owner, { includeContent: false }),
    store.jobs({ limit: 100 }, owner),
    store.lint(owner),
    store.sources({ limit: 5000 }, owner),
    store.memoryDays(owner),
    store.memoryTimestamps(owner),
    store.eventStats(owner),
    store.leaderboard(owner, { mode: leaderboardMode, days: 30, limit: 8 }),
  ]);

  // Two honest readings of the same rows. Domain time answers "when is this
  // document from" — the date it claims for itself; ingest time answers "when
  // did I add it". They diverge by months on an imported vault, and a chart
  // that only knows the first reads as broken to someone who just imported.
  const sourceDays = sourceDaySeries(sourceRows);

  // Newest first: jobs come back most-recent-first, so the first match is the
  // current answer and an older run must never overwrite it.
  const latestSelfTest = jobList
    .map((job) => {
      const result = jobResultAs(job, "recall_self_test");
      return result ? { ...result, ranAt: job.finishedAt ?? job.updatedAt } : null;
    })
    .find((row) => row !== null) ?? null;

  const countBy = <T>(items: T[], key: (item: T) => string): Array<{ key: string; count: number }> => {
    const counts = new Map<string, number>();
    for (const item of items) {
      const k = key(item);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([k, count]) => ({ key: k, count }))
      .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key));
  };

  const topAccessed = [...snapshot.nodes]
    .filter((node) => node.accessCount > 0)
    .sort((left, right) => right.accessCount - left.accessCount || left.slug.localeCompare(right.slug))
    .slice(0, 10)
    .map((node) => ({
      id: node.id,
      slug: node.slug,
      title: node.title,
      type: node.type,
      accessCount: node.accessCount,
      lastAccessedAt: node.lastAccessedAt,
    }));

  // Job-queue churn is summarized on the health card; the activity feed shows
  // memory writes. Read newest-first so recency never depends on how far any
  // forward walk got (the log outgrew that window once already).
  const JOB_ACTIONS = new Set(["enqueue_job", "run_job", "fail_job"]);
  const recentEvents: GraphEvent[] = [];
  let recentCursor: string | undefined;
  for (let page = 0; page < 5 && recentEvents.length < 12; page += 1) {
    const recentPage = await store.events({
      ...(recentCursor ? { afterCursor: recentCursor } : {}),
      limit: 100,
      order: "desc",
    }, owner);
    recentEvents.push(...recentPage.events.filter((event) =>
      !isSmokeEvent(event) && !JOB_ACTIONS.has(event.action)));
    if (!recentPage.hasMore || !recentPage.nextCursor) break;
    recentCursor = recentPage.nextCursor;
  }
  recentEvents.splice(12);

  const statsNow = new Date();
  const vitalityResult = classifyGraphVitality(snapshot.nodes, snapshot.edges, lintReport.findings, statsNow);

  return context.json({
    totals: {
      nodes: snapshot.nodes.length,
      edges: snapshot.edges.length,
      views: snapshot.views?.length ?? 0,
      events: eventStats.total,
      // The rollup covers the whole log now; nothing is dropped for size.
      eventsTruncated: false,
      ingests: eventStats.actions.find((row) => row.key === "ingest")?.count ?? 0,
      totalRecalls: snapshot.nodes.reduce((sum, node) => sum + node.accessCount, 0),
    },
    nodeTypes: countBy(snapshot.nodes, (node) => node.type),
    predicates: countBy(snapshot.edges, (edge) => edge.predicate),
    actions: eventStats.actions,
    eventsPerDay: eventStats.perDay,
    // The timeline's subject. Sources are the second series beside it, not the
    // chart: a person writes atoms daily and ingests a document rarely, so a
    // chart of sources alone reads as a broken chart on a growing graph.
    memoriesPerDay: memoryDays,
    sourcesPerDay: sourceDays.byDocumentDate,
    sourcesIngestedPerDay: sourceDays.byIngestDate,
    topAccessed,
    recentEvents,
    jobs: countBy(jobList, (job) => job.status),
    // The last self-test the worker ran: which notes the graph could not find
    // when asked about them in their own words. Read off the job it already
    // fetched rather than probed here — a self-test is 20 recalls, which is a
    // background job's work, never a dashboard request's.
    selfTest: latestSelfTest,
    lint: {
      summary: lintReport.summary,
      findings: lintReport.findings.slice(0, 8),
    },
    vitality: vitalityResult.summary,
    compositionSwarm: buildCompositionSwarm(memoryTimestamps, statsNow),
    vitalitySwarm: buildVitalitySwarm(vitalityResult.byNodeId),
    leaderboard,
  });
});

app.get("/v1/leaderboard", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team"]);
  if (scope instanceof Response) return scope;
  const owner = scope.team ?? scope.own;
  const rawDays = context.req.query("days");
  const parsedDays = rawDays ? Number(rawDays) : undefined;
  const days =
    parsedDays !== undefined && Number.isFinite(parsedDays) && parsedDays >= 1
      ? Math.min(365, Math.round(parsedDays))
      : 30;
  const rawLimit = context.req.query("limit");
  const parsedLimit = rawLimit ? Number(rawLimit) : undefined;
  const limit =
    parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit >= 1
      ? Math.min(20, Math.round(parsedLimit))
      : 8;
  const entries = await store.leaderboard(owner, {
    mode: scope.choice === "team" ? "team" : "agents",
    days,
    limit,
  });
  return context.json({ scope: scope.choice, days, entries });
});

app.post("/v1/search", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), searchInputSchema);
  return context.json(await store.search(input, operationContextFromAuth(auth)));
});

app.post("/v1/read", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), readInputSchema);
  const node = await store.read(input, operationContextFromAuth(auth));
  if (!node) return context.json({ error: "Node not found" }, 404);
  return context.json({ node });
});

app.post("/v1/neighborhood", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), neighborhoodInputSchema);
  return context.json(await store.neighborhood(input, operationContextFromAuth(auth)));
});

app.post("/v1/document", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), readDocumentInputSchema);
  const document = await store.readDocument(input, operationContextFromAuth(auth));
  if (!document) return context.json({ error: "Document not found" }, 404);
  return context.json({ document });
});

app.post("/v1/source", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), readSourceInputSchema);
  const source = await store.readSource(input, operationContextFromAuth(auth));
  if (!source) return context.json({ error: "Source not found" }, 404);
  return context.json({ source });
});

const sourceAssetIdParamSchema = z.string().uuid();

// Step 1 of multimodal upload: validate MIME + quotas and return a SigV4 PUT URL.
app.post("/v1/sources/upload-url", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:ingest"]);
  if (auth instanceof Response) return auth;
  enforceRateLimit(auth, "ingest");
  const input = await parseJsonOrThrow(context.req.json(), uploadUrlInputSchema);
  const mimeType = normalizeMimeType(input.mimeType);
  if (!mediaKindForMimeType(mimeType)) {
    return context.json({
      error: "unsupported_mime_type",
      message: `Unsupported media type "${input.mimeType}". Upload an image (PNG/JPEG/WebP/GIF), PDF, audio, or text/JSON/CSV file.`,
    }, 400);
  }
  if (!blobConfig) {
    return context.json({
      error: "storage_not_configured",
      message: "Object storage (Cloudflare R2) is not configured on this server.",
    }, 501);
  }
  const op = operationContextFromAuth(auth);
  const targetOwnerId = resolveUploadOwnerId(op, input.space);
  await assertRoomForMediaUpload(auth, { space: input.space, byteSize: input.byteSize });

  const uploadId = randomUUID();
  const objectKey = buildObjectKey(targetOwnerId, uploadId, input.filename);
  const storageUri = formatStorageUri(blobConfig.bucket, objectKey);
  const expiresInSeconds = 600;
  const uploadUrl = presignPutUrl(blobConfig, {
    key: objectKey,
    contentType: mimeType,
    contentLength: input.byteSize,
    expiresSeconds: expiresInSeconds,
  });

  return context.json({
    uploadId,
    objectKey,
    storageUri,
    uploadUrl,
    expiresInSeconds,
    requiredHeaders: {
      "Content-Type": mimeType,
      "Content-Length": String(input.byteSize),
    },
  });
});

// Step 2 of multimodal upload: verify real bytes in R2, extract searchable text,
// scan for secrets on team writes, and persist the Layer 1 source + text units.
app.post("/v1/sources/finalize", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:ingest"]);
  if (auth instanceof Response) return auth;
  enforceRateLimit(auth, "ingest");
  const input = await parseJsonOrThrow(context.req.json(), finalizeSourceInputSchema);
  const mimeType = normalizeMimeType(input.mimeType);
  const mediaKind = mediaKindForMimeType(mimeType);
  if (!mediaKind) {
    return context.json({
      error: "unsupported_mime_type",
      message: `Unsupported media type "${input.mimeType}".`,
    }, 400);
  }
  if (!blobConfig) {
    return context.json({
      error: "storage_not_configured",
      message: "Object storage (Cloudflare R2) is not configured on this server.",
    }, 501);
  }

  const op = operationContextFromAuth(auth);
  const targetOwnerId = resolveUploadOwnerId(op, input.space);
  if (!isValidObjectKeyForOwner(input.objectKey, targetOwnerId)) {
    return context.json({
      error: "forbidden_object_key",
      message: "Object key does not belong to the target space.",
    }, 403);
  }

  const head = await headObject(blobConfig, input.objectKey);
  if (!head.exists) {
    return context.json({
      error: "upload_not_found",
      message: "Uploaded object was not found in storage. Request a new upload URL and upload the file first.",
    }, 404);
  }
  const actualBytes = head.contentLength ?? 0;

  let quota: Awaited<ReturnType<typeof assertRoomForMediaUpload>>;
  try {
    quota = await assertRoomForMediaUpload(auth, { space: input.space, byteSize: actualBytes });
  } catch (error) {
    await deleteObject(blobConfig, input.objectKey).catch(() => {});
    throw error;
  }

  const signedGetUrl = mimeType.startsWith("image/") && !input.contentText
    ? presignGetUrl(blobConfig, { key: input.objectKey, expiresSeconds: 180 })
    : undefined;
  const extracted = await extractMediaText({
    title: input.title,
    mimeType,
    byteSize: actualBytes,
    objectKey: input.objectKey,
    contentText: input.contentText,
    caption: input.caption,
    signedGetUrl,
  });

  try {
    assertNoSecretsInTeamMedia(input.space, input.title, extracted.text);
    const result = await ingest(store, {
      kind: mediaKind,
      title: input.title,
      ...(input.uri ? { uri: input.uri } : {}),
      contentText: extracted.text,
      metadata: {
        ...input.metadata,
        mediaExtraction: extracted.extraction,
        ...(input.caption ? { caption: input.caption } : {}),
      },
      ...(input.space ? { space: input.space } : {}),
      storageUri: formatStorageUri(blobConfig.bucket, input.objectKey),
      mimeType,
      byteSize: actualBytes,
    }, op);

    if (quota && billingStore && auth.identity) {
      billingStore.noteStorageAdded(quota.ownerId, actualBytes);
      const mediaIngests = await billingStore.recordMediaIngest(quota.ownerId, quota.period);
      void lifecycle.usageMoved(
        { id: auth.identity.userId, email: auth.identity.email },
        quota.plan,
        "media_ingests",
        mediaIngests,
        quota.period,
      );
    }

    publishLiveEvent(liveOwnerForOperation(op, input.space), {
      type: "ingest",
      actorId: auth.actorId,
      nodeIds: [],
      title: result.source.title,
      count: result.textUnits.length,
    });
    return context.json(result, 201);
  } catch (error) {
    if (error instanceof TeamSpaceError) {
      await deleteObject(blobConfig, input.objectKey).catch(() => {});
    }
    throw error;
  }
});

// Lazy signed GET delivery for binary sources (5-minute expiry).
app.get("/v1/sources/:id/asset", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const idParsed = sourceAssetIdParamSchema.safeParse(context.req.param("id"));
  if (!idParsed.success) {
    return context.json({ error: "invalid_input", message: "Source id must be a valid UUID." }, 400);
  }
  const source = await store.readSource({ sourceId: idParsed.data }, operationContextFromAuth(auth));
  if (!source || !source.storageUri) {
    return context.json({ error: "asset_not_found", message: "Binary asset not found for this source." }, 404);
  }
  if (!blobConfig) {
    return context.json({
      error: "storage_not_configured",
      message: "Object storage (Cloudflare R2) is not configured on this server.",
    }, 501);
  }
  const parsed = parseStorageUri(source.storageUri);
  if (!parsed) {
    return context.json({ error: "asset_not_found", message: "Binary asset location is invalid." }, 404);
  }
  const expiresInSeconds = 300;
  const url = presignGetUrl({ ...blobConfig, bucket: parsed.bucket }, { key: parsed.key, expiresSeconds: expiresInSeconds });
  return context.json({
    sourceId: source.id,
    title: source.title,
    mimeType: source.mimeType ?? "application/octet-stream",
    byteSize: source.byteSize ?? null,
    url,
    expiresInSeconds,
  });
});

app.post("/v1/recall", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), recallInputSchema);
  await assertRoomToRecall(auth);
  const op = operationContextFromAuth(auth);
  const result = await store.recall(input, op);
  publishLiveEvent(liveOwnerForOperation(op), {
    type: "recall",
    actorId: auth.actorId,
    nodeIds: result.atoms.map((atom) => atom.node.id),
    count: result.atoms.length,
    title: input.query,
  });
  return context.json(result);
});

// The dashboard's graph chat. The same read scope and the same owner scoping as
// /v1/recall, because it IS a recall — narrated. The response is a Server-Sent
// Event stream of the traversal as it happens, then the answer's tokens, then
// the citations. A zod failure still lands on app.onError as a 400: the body is
// parsed before any Response is constructed.
app.post("/v1/graph-chat", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), graphChatInputSchema);
  if (chatModel) await assertRoomToChat(auth);
  await assertRoomToRecall(auth);
  return graphChatResponse(store, input, operationContextFromAuth(auth), {
    model: chatModel,
    // A closed tab must abort the model call, not leave it streaming to nobody.
    signal: context.req.raw.signal,
  });
});

app.post("/v1/invalidate-edge", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:link"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), invalidateEdgeInputSchema);
  const edge = await withEdgeValidityConflict(context, () => store.invalidateEdge(input, operationContextFromAuth(auth)));
  if (edge instanceof Response) return edge;
  if (!edge) return context.json({ error: "Edge not found" }, 404);
  return context.json({ edge });
});

app.post("/v1/link", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:link"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), linkInputSchema);
  const op = operationContextFromAuth(auth);
  const edge = await withEdgeValidityConflict(context, () => store.link(input, op));
  if (edge instanceof Response) return edge;
  if (!edge) return context.json({ error: "Unable to resolve link endpoints" }, 404);
  publishLiveEvent(liveOwnerForOperation(op), {
    type: "link",
    actorId: auth.actorId,
    nodeIds: [edge.fromNodeId, edge.toNodeId],
    title: edge.predicate,
  });
  return context.json({ edge }, 201);
});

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

app.post("/v1/ingest", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:ingest"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), ingestInputSchema);
  const importBytes = Buffer.byteLength(input.contentText, "utf8");
  await assertRoomToWrite(auth, { space: input.space, revises: false, importBytes });
  const op = operationContextFromAuth(auth);
  const result = await ingest(store, input, op);
  recordImportAdded(auth, input.space, importBytes);
  publishLiveEvent(liveOwnerForOperation(op, input.space), {
    type: "ingest",
    actorId: auth.actorId,
    nodeIds: [],
    title: result.source.title,
    count: result.textUnits.length,
  });
  return context.json(result, 201);
});

app.post("/v1/capture", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:capture"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), captureInputSchema);
  await assertRoomToWrite(auth, { revises: false });
  const op = operationContextFromAuth(auth);
  const node = await store.capture(input, op);
  publishLiveEvent(liveOwnerForOperation(op), {
    type: "capture",
    actorId: auth.actorId,
    nodeIds: [node.id],
    title: node.title,
  });
  return context.json({ node }, 201);
});

app.post("/v1/remember", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:capture"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), rememberInputSchema);
  await assertRoomToWrite(auth, { space: input.space, revises: !!(input.nodeId || input.slug) });
  const op = operationContextFromAuth(auth);
  const result = await remember(store, input, op);
  publishLiveEvent(liveOwnerForOperation(op, result.space ?? input.space), {
    type: "remember",
    actorId: auth.actorId,
    nodeIds: [result.node.id],
    title: result.node.title,
  });
  return context.json(result, 201);
});

app.post("/v1/grep", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), grepInputSchema);
  return context.json(await store.grep(input, operationContextFromAuth(auth)));
});

app.post("/v1/forget", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:link"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), forgetInputSchema);
  const op = operationContextFromAuth(auth);
  const result = await forget(store, input, op);
  if (!result.dryRun) {
    if (result.tombstoned > 0 && billingStore && auth.identity && !auth.impersonating) {
      billingStore.invalidateUsage(auth.ownerId ?? auth.identity.userId);
    }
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
  return context.json(result);
});

app.post("/v1/shareable", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  if (!store.shareable) return context.json({ error: "teams_need_postgres" }, 501);
  const input = await parseJsonOrThrow(context.req.json(), shareableInputSchema);
  return context.json(await store.shareable(input, operationContextFromAuth(auth)));
});

for (const action of ["share", "unshare"] as const) {
  app.post(`/v1/${action}`, async (context) => {
    const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:capture"]);
    if (auth instanceof Response) return auth;
    const move = store[action];
    if (!move) return context.json({ error: "teams_need_postgres" }, 501);
    const input = await parseJsonOrThrow(context.req.json(), shareInputSchema);
    return context.json(await move.call(store, input, operationContextFromAuth(auth)));
  });
}

app.post("/v1/annotate", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), annotateInputSchema);
  return context.json({ annotation: await store.annotate(input, operationContextFromAuth(auth)) }, 201);
});

app.post("/v1/update", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), updateInputSchema);
  const op = operationContextFromAuth(auth);
  const result = await store.update(input, op);
  if (!result) return context.json({ error: "Node not found" }, 404);
  if ("conflict" in result) return context.json(result, 409);
  publishLiveEvent(liveOwnerForOperation(op), {
    type: "update",
    actorId: auth.actorId,
    nodeIds: [result.id],
    title: result.title,
  });
  return context.json({ node: result });
});

app.post("/v1/project", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), projectInputSchema);
  const result = await store.project(input, operationContextFromAuth(auth));
  if (!result) return context.json({ error: "Node not found" }, 404);
  return context.json(result);
});

app.get("/v1/timeline", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  return context.json({ events: await store.timeline(operationContextFromAuth(auth)) });
});

app.get("/v1/events", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = eventFeedInputSchema.parse({
    afterCursor: context.req.query("afterCursor") || undefined,
    limit: context.req.query("limit") ? Number(context.req.query("limit")) : undefined,
  });
  return context.json(await store.events(input, operationContextFromAuth(auth)));
});

// Live breathing event stream (SSE). Skipped by compressMiddleware so frames
// flush immediately; cleans up listeners and keepalive timer on disconnect.
app.get("/v1/events/stream", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team", "all"]);
  if (scope instanceof Response) return scope;
  const ownerIds: Array<string | null> =
    !scope.team
      ? [scope.own.ownerId ?? null]
      : scope.choice === "team"
        ? [scope.team.ownerId ?? null]
        : [scope.own.ownerId ?? null, scope.team.ownerId ?? null];
  return createLiveEventStreamResponse(ownerIds, context.req.raw.signal);
});

// Deterministic, zero-LLM Morning Briefing for the caller's graph.
app.get("/v1/briefing", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team"]);
  if (scope instanceof Response) return scope;
  const rawWindow = context.req.query("windowHours");
  const parsedWindow = rawWindow ? Number(rawWindow) : undefined;
  const windowHours =
    parsedWindow !== undefined && Number.isFinite(parsedWindow) && parsedWindow >= 1
      ? Math.min(720, Math.round(parsedWindow))
      : undefined;
  const owner = scope.team ?? scope.own;
  return context.json(
    await buildMorningBriefing(store, owner, windowHours !== undefined ? { windowHours } : {}),
  );
});

// Compiled Living Topic Brief (cached by neighborhood source_fingerprint).
app.get("/v1/briefs/:slug", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const scope = dashboardScope(auth, context.req.query("scope"), ["mine", "team"]);
  if (scope instanceof Response) return scope;
  const owner = scope.team ?? scope.own;
  const brief = await buildTopicBrief(store, context.req.param("slug"), owner);
  if (!brief) return context.json({ error: "Topic brief not found" }, 404);
  return context.json(brief);
});

// Session-start memory index. `?format=text` returns the markdown alone, so a
// SessionStart hook can print it straight into the agent's context.
app.get("/v1/index", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const index = await buildMemoryIndex(store, operationContextFromAuth(auth));
  if (context.req.query("format") === "text") {
    return context.body(index.text, 200, { "content-type": "text/markdown; charset=utf-8" });
  }
  return context.json(index);
});

app.get("/v1/lint", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  return context.json(await store.lint(operationContextFromAuth(auth)));
});

// Operator surface, like the MCP `jobs` tool: results carry lint findings and
// reconcile candidates, and the list is owner-scoped besides.
app.get("/v1/jobs", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:admin"]);
  if (auth instanceof Response) return auth;
  const input = listJobsInputSchema.parse({
    status: context.req.query("status"),
    kind: context.req.query("kind"),
    limit: context.req.query("limit") ? Number(context.req.query("limit")) : undefined,
  });
  return context.json({ jobs: await store.jobs(input, operationContextFromAuth(auth)) });
});

app.get("/v1/views", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = listViewsInputSchema.parse({
    query: context.req.query("query") || undefined,
    limit: context.req.query("limit") ? Number(context.req.query("limit")) : undefined,
  });
  return context.json({ views: await store.views(input, operationContextFromAuth(auth)) });
});

app.post("/v1/views/read", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), readViewInputSchema);
  const view = await store.readView(input, operationContextFromAuth(auth));
  if (!view) return context.json({ error: "View not found" }, 404);
  return context.json({ view });
});

app.post("/v1/views", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), createViewInputSchema);
  try {
    return context.json({ view: await store.createView(input, operationContextFromAuth(auth)) }, 201);
  } catch (error) {
    if (error instanceof Error && error.message === "View root node could not be resolved.") {
      return context.json({ error: "invalid_view_root", message: error.message }, 400);
    }
    throw error;
  }
});

app.post("/v1/views/delete", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:update"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), deleteViewInputSchema);
  const result = await store.deleteView(input, operationContextFromAuth(auth));
  if (!result.deleted) return context.json({ error: "View not found" }, 404);
  return context.json(result);
});

app.post("/v1/jobs", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:admin"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), enqueueJobInputSchema);
  const operation = operationContextFromAuth(auth);
  return context.json({ job: await store.enqueueJob(scopeEnqueueInput(input, ownerScope(operation)), operation) }, 201);
});

app.post("/v1/jobs/run", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:admin"]);
  if (auth instanceof Response) return auth;
  const input = await parseJsonOrThrow(context.req.json(), runJobInputSchema);
  const job = await store.runJob(input, operationContextFromAuth(auth));
  if (!job) return context.json({ job: null, message: "No pending job available." });
  return context.json({ job });
});

// Memory forensics. Production RSS climbed ~0.42 GB/day from Aug 25 with flat
// CPU and no FD growth, and the leak could not be pinned from outside the
// process: the cgroup only says "anonymous memory", which is true of a JS
// object leak, a Buffer leak and heap fragmentation alike. These three numbers
// separate those cases — heapUsed climbing means JS objects are retained,
// external/arrayBuffers climbing means Buffers (pg rows, fetch bodies) are, and
// neither climbing while rss does means native allocator fragmentation.
// Admin-only: heap space names and sizes are an internal detail.
app.get("/v1/debug/memory", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:admin"]);
  if (auth instanceof Response) return auth;
  return context.json({
    uptimeSeconds: Math.round(process.uptime()),
    memoryUsage: process.memoryUsage(),
    heapStatistics: v8.getHeapStatistics(),
    heapSpaceStatistics: v8.getHeapSpaceStatistics(),
    resourceUsage: process.resourceUsage(),
  });
});

app.get("/v1/export/obsidian", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:export"]);
  if (auth instanceof Response) return auth;
  const owner = operationContextFromAuth(auth);
  return context.json(buildObsidianVaultExport(
    await store.exportMarkdown(owner),
    await store.timeline(owner),
    await store.exportGraph(owner),
  ));
});

// ---- Identity, per-user API keys, admin ----------------------------------

const createKeyInputSchema = z.object({
  name: z.string().min(1).max(80),
  scopes: z.array(z.enum(["graph:read", "graph:write", "graph:export"])).min(1),
});

const approveUserInputSchema = z.object({
  clerkUserId: z.string().min(1),
});

const setUserStatusInputSchema = z.object({
  clerkUserId: z.string().min(1),
  status: z.enum(["active", "waitlisted", "suspended"]),
});

const updateCommunicationsInputSchema = z.object({
  digestOptOut: z.boolean(),
});

// Who am I? Passes with zero scopes so waitlisted users can see their status.
app.get("/v1/me", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  // Trigger the one-time first-sign-in welcome email for newly active users.
  if (
    loops
    && userStore
    && auth.identity?.status === "active"
    && auth.identity.email
    && !auth.impersonating
    && !welcomedUsers.has(auth.identity.userId)
  ) {
    const userId = auth.identity.userId;
    const origin = requestOrigin(context.req.url, context.req.raw.headers);
    void (async () => {
      const user = await userStore.userById(userId);
      if (!user || user.status !== "active") return;
      if (user.welcomeEmailSentAt) {
        markWelcomedInMemory(user.id);
        return;
      }
      let planName = "Free";
      if (billingStore) {
        const account = await billingStore.account(user.id);
        if (isFoundingFreeActive(account)) planName = "Founding Pro";
        else if (effectivePlan(account) === "pro") planName = "Pro";
      }
      const result = await notifyFirstSignIn(
        { user, planName },
        { config: loops, ledger: userStore, appUrl: origin },
      );
      if (result.ok) markWelcomedInMemory(user.id);
    })().catch((error) => {
      console.error("[loops] first_sign_in error:", error instanceof Error ? error.message : error);
    });
  }
  return context.json({
    actorId: auth.actorId,
    mode: auth.mode,
    scopes: auth.scopes,
    identity: auth.identity ?? null,
    // The tenant this caller's credentials act in (the dashboard's active Clerk org, else personal).
    tenantId: auth.tenantId ?? null,
    // Whether the active tenant has a shared space this caller can read (the dashboard's Team scope).
    hasTeam: (auth.sharedOwnerIds?.length ?? 0) > 0,
    // The Clerk organization behind that team, so the dashboard's switcher can show the one in use.
    teamOrgId: auth.teamOrgId ?? null,
    // Set while an admin is viewing Trove as someone else; the dashboard shows
    // this account's graph and keys, and offers the way back.
    impersonating: auth.impersonating ?? null,
  });
});

app.put("/v1/me/communications", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  if (auth.impersonating) {
    return context.json({ error: "impersonating", message: "Stop viewing as another account first." }, 400);
  }
  const input = await parseJsonOrThrow(context.req.json(), updateCommunicationsInputSchema);
  await userStore!.setDigestOptOut(identity.userId, input.digestOptOut);
  return context.json({ digestOptOut: input.digestOptOut });
});

/**
 * Always the real caller, never an impersonated account: API keys are bearer
 * credentials that outlive the "view as" session, so viewing as a member must
 * not read, mint or revoke their keys.
 */
function requireIdentity(auth: AuthContext): Response | NonNullable<AuthContext["identity"]> {
  const identity = auth.identity;
  if (!identity || !userStore) {
    return new Response(
      JSON.stringify({ error: "clerk_required", message: "Sign in with Clerk to manage API keys." }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  }
  return identity;
}

app.get("/v1/keys", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  // Admins also see the env-configured service tokens (masked) so agent
  // credentials aren't invisible infrastructure.
  const serviceTokens = identity.role === "admin" ? listServiceTokenSummaries() : [];
  return context.json({ keys: await userStore!.listApiKeys(identity.userId), serviceTokens });
});

app.post("/v1/keys", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  enforceRateLimit(auth, "keys");
  if (identity.status !== "active") {
    return context.json({ error: "waitlisted", message: "Your account is on the waitlist." }, 403);
  }
  const input = await parseJsonOrThrow(context.req.json(), createKeyInputSchema);
  const key: ApiKeySummary = await userStore!.createApiKey(identity.userId, input);
  return context.json({ key, secret: key.secret }, 201);
});

app.delete("/v1/keys/:id", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  const revoked = await userStore!.revokeApiKey(identity.userId, context.req.param("id"));
  return context.json({ revoked });
});

// ---- plans and billing (src/billing.ts, docs/billing.md) --------------------

// The caller's plan and how much of it they use. Answers on self-hosted
// instances too, with enabled: false, so the dashboard can hide the panel.
app.get("/v1/billing", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  if (!billingStore) return context.json({ enabled: false, plans: Object.values(PLANS) });
  const ownerId = auth.ownerId ?? identity.userId;
  const periodYm = utcPeriodYm();
  const [account, allPlans, notes, importedBytes, storageBytes, recalls, chats, mediaIngests] = await Promise.all([
    billingStore.account(identity.userId),
    billingStore.plans(),
    billingStore.liveNotes(ownerId, { fresh: true }),
    billingStore.importedBytes(ownerId, { fresh: true }),
    billingStore.storageBytes(ownerId, { fresh: true }),
    billingStore.monthlyRecalls(ownerId, periodYm),
    billingStore.monthlyChats(ownerId, periodYm),
    billingStore.monthlyMediaIngests(ownerId, periodYm),
  ]);
  const planId = effectivePlan(account);
  const resolvedPlan = resolvePlanLimits(allPlans[planId], account?.limitOverrides);
  return context.json({
    enabled: true,
    plan: planId,
    status: account?.status ?? "none",
    founding: isFoundingMember(account),
    foundingFreeActive: isFoundingFreeActive(account),
    foundingEndsAt: account?.foundingEndsAt ?? null,
    foundingPriceUsdMonthly: FOUNDING_PRICE_USD_MONTHLY,
    hasAnnualCheckout: Boolean(billing?.proAnnualProductId),
    usage: {
      notes,
      limit: resolvedPlan.noteLimit,
      importedBytes,
      importBytesLimit: resolvedPlan.importBytesLimit,
      storageBytes,
      storageBytesLimit: resolvedPlan.storageBytesLimit,
      recalls,
      recallLimit: resolvedPlan.monthlyRecallLimit,
      chats,
      chatLimit: resolvedPlan.monthlyChatLimit,
      mediaIngests,
      mediaIngestLimit: resolvedPlan.monthlyMediaIngestLimit,
      periodYm,
      recallsResetAt: nextUtcMonthIso(),
    },
    currentPeriodEnd: account?.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: account?.cancelAtPeriodEnd ?? false,
    canManage: !!account?.providerCustomerId,
    plans: Object.values(allPlans),
  });
});

function billingProviderFailure(context: HonoContext, error: unknown): Response {
  if (error instanceof BillingProviderError) {
    console.error("[billing]", error.message);
    return context.json({ error: "billing_unavailable", message: "The payment provider could not be reached. Try again in a minute." }, 502);
  }
  throw error;
}

const checkoutInputSchema = z.object({
  interval: z.enum(["monthly", "yearly"]).optional(),
}).optional();

// Start a Pro checkout. The provider's page collects the card and the tax.
app.post("/v1/billing/checkout", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  enforceRateLimit(auth, "billing");
  if (!billing || !billingStore) return context.json({ error: "billing_disabled" }, 404);
  if (auth.impersonating) return context.json({ error: "impersonating", message: "Stop viewing as another account first." }, 400);
  const rawBody = await context.req.text();
  let parsedBody: z.infer<typeof checkoutInputSchema>;
  if (rawBody.trim()) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch {
      return context.json({ error: "invalid_input", message: "Request body must be valid JSON." }, 400);
    }
    parsedBody = checkoutInputSchema.parse(rawJson);
  }
  const account = await billingStore.account(identity.userId);
  if (effectivePlan(account) === "pro" && !isFoundingFreeActive(account)) {
    return context.json({ error: "already_pro", message: "This account already has Pro." }, 409);
  }
  const origin = requestOrigin(context.req.url, context.req.raw.headers);
  try {
    const url = await createCheckout(billing, {
      userId: identity.userId,
      email: identity.email,
      name: null,
      customerId: account?.providerCustomerId ?? null,
      returnUrl: `${origin}/usage?billing=done`,
      interval: parsedBody?.interval ?? "monthly",
      founding: isFoundingMember(account),
    });
    return context.json({ url });
  } catch (error) {
    return billingProviderFailure(context, error);
  }
});

// A link to the provider's portal: change card, invoices, cancel.
app.post("/v1/billing/portal", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  enforceRateLimit(auth, "billing");
  if (!billing || !billingStore) return context.json({ error: "billing_disabled" }, 404);
  const account = await billingStore.account(identity.userId);
  if (!account?.providerCustomerId) {
    return context.json({ error: "no_subscription", message: "This account has no subscription to manage." }, 404);
  }
  const origin = requestOrigin(context.req.url, context.req.raw.headers);
  try {
    return context.json({ url: await createPortalLink(billing, account.providerCustomerId, `${origin}/usage`) });
  } catch (error) {
    return billingProviderFailure(context, error);
  }
});

// The provider's webhook. No bearer auth: the Standard Webhooks signature is
// the credential, checked against the raw body before anything is parsed.
app.post("/v1/billing/webhook", async (context) => {
  if (!billing || !billingStore) return context.json({ error: "billing_disabled" }, 404);
  enforceRateLimit(undefined, "webhook", context.req.raw.headers);
  const rawBody = await context.req.text();
  const headers = context.req.raw.headers;
  let payload: unknown;
  try {
    payload = verifyWebhook(billing.webhookKey, rawBody, {
      id: headers.get("webhook-id"),
      timestamp: headers.get("webhook-timestamp"),
      signature: headers.get("webhook-signature"),
    });
  } catch (error) {
    if (error instanceof WebhookSignatureError || error instanceof SyntaxError) {
      return context.json({ error: "invalid_signature" }, 400);
    }
    throw error;
  }
  const webhookId = headers.get("webhook-id")!;
  const eventType = String((payload as { type?: unknown }).type ?? "unknown");
  if (!await billingStore.claimWebhook(webhookId, eventType)) return context.json({ received: true, duplicate: true });
  try {
    const update = subscriptionUpdateFromEvent(payload, proProductIds(billing));
    const knownUserId = update ? await billingStore.userIdFor(update) : null;
    const previous = knownUserId ? await billingStore.account(knownUserId) : null;
    const userId = update ? await billingStore.applySubscription(update) : null;
    if (update && !userId) console.warn(`[billing] ${eventType} for ${update.providerSubscriptionId} matched no user`);
    if (loops && userStore && update && userId && update.plan === "pro" && update.status === "active") {
      const origin = requestOrigin(context.req.url, context.req.raw.headers);
      const isAnnual = billing.proAnnualProductId !== null && update.productId === billing.proAnnualProductId;
      const isFounding = billing.proFoundingProductId !== null && update.productId === billing.proFoundingProductId;
      const billingCadence = isAnnual ? "yearly" : "monthly";
      const planName = isFounding ? "Founding Pro" : "Pro";
      void (async () => {
        const [user, allPlans] = await Promise.all([
          userStore.userById(userId),
          billingStore.plans(),
        ]);
        if (!user) return;
        const priceUsd = isFounding
          ? FOUNDING_PRICE_USD_MONTHLY
          : isAnnual
            ? allPlans.pro.priceUsdYearly
            : allPlans.pro.priceUsdMonthly;
        await notifyPlanUpgraded({
          user,
          subscriptionId: update.providerSubscriptionId,
          planName,
          billingCadence,
          priceUsd,
          nextBillingDate: update.currentPeriodEnd,
        }, { config: loops, ledger: userStore, appUrl: origin });
      })().catch((error) => {
        console.error("[loops] plan_upgraded error:", error instanceof Error ? error.message : error);
      });
    }
    if (userId && userStore) {
      const [next, user] = await Promise.all([billingStore.account(userId), userStore.userById(userId)]);
      if (next && user) void lifecycle.billingChanged(user, previous, next, lifecycleProducts);
    }
    return context.json({ received: true });
  } catch (error) {
    // Let the provider's retry handle it once whatever failed recovers.
    await billingStore.releaseWebhook(webhookId);
    throw error;
  }
});

// ---- personal-space quota cleanup (src/cleanup.ts) --------------------------

// Discover safe cleanup candidates (superseded, duplicate, unused notes + largest
// imported sources) strictly in the caller's personal space. Never blocked by PlanLimitError.
app.get("/v1/cleanup/candidates", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:read"]);
  if (auth instanceof Response) return auth;
  const personal = personalCleanupContext(operationContextFromAuth(auth));
  return context.json(await discoverCleanupCandidates(store, personal));
});

// Soft-retire selected notes in the caller's personal space via forget() and
// immediately invalidate cached quota counters so writes resume right away.
app.post("/v1/cleanup/retire-notes", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:link"]);
  if (auth instanceof Response) return auth;
  enforceRateLimit(auth, "write");
  const input = await parseJsonOrThrow(context.req.json(), retireNotesInputSchema);
  const op = operationContextFromAuth(auth);
  const personal = personalCleanupContext(op);
  const { retired, skipped, retiredIds } = await retireCleanupNotes(store, input.nodeIds, personal);
  if (retired > 0) {
    if (billingStore && auth.identity && !auth.impersonating) {
      billingStore.invalidateUsage(auth.ownerId ?? auth.identity.userId);
    }
    publishLiveEvent(liveOwnerForOperation(op), {
      type: "forget",
      actorId: auth.actorId,
      nodeIds: retiredIds,
      count: retired,
      title: input.reason ?? null,
    });
  }
  return context.json({ retired, skipped });
});

// Permanently delete selected imported sources in the caller's personal space
// and immediately invalidate cached quota counters.
app.post("/v1/cleanup/delete-sources", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, ["graph:write:ingest"]);
  if (auth instanceof Response) return auth;
  enforceRateLimit(auth, "write");
  const input = await parseJsonOrThrow(context.req.json(), deleteSourcesInputSchema);
  const personal = personalCleanupContext(operationContextFromAuth(auth));
  const result = await deleteCleanupSources(store, input.sourceIds, personal);
  if (result.deleted > 0 && billingStore && auth.identity && !auth.impersonating) {
    billingStore.invalidateUsage(auth.ownerId ?? auth.identity.userId);
  }
  return context.json(result);
});

function requireAdmin(auth: AuthContext): Response | NonNullable<AuthContext["identity"]> {
  const identity = requireIdentity(auth);
  if (identity instanceof Response) return identity;
  if (identity.role !== "admin" || identity.status !== "active") {
    return new Response(
      JSON.stringify({ error: "admin_required", message: "Superuser access required." }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  }
  return identity;
}

app.get("/v1/admin/users", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireAdmin(auth);
  if (identity instanceof Response) return identity;
  return context.json({ users: await userStore!.listUsers() });
});

app.post("/v1/admin/users/approve", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireAdmin(auth);
  if (identity instanceof Response) return identity;
  const input = await parseJsonOrThrow(context.req.json(), approveUserInputSchema);
  const transition = await userStore!.setUserStatusWithPrevious(input.clerkUserId, "active", identity.userId);
  if (!transition) return context.json({ error: "not_found", message: "No such user." }, 404);
  if (loops && transition.previousStatus === "waitlisted") {
    const origin = requestOrigin(context.req.url, context.req.raw.headers);
    void notifyWaitlistApproved(transition.user, {
      config: loops,
      ledger: userStore!,
      appUrl: origin,
    }).catch((error) => {
      console.error("[loops] waitlist_approved error:", error instanceof Error ? error.message : error);
    });
  }
  return context.json({ user: transition.user });
});

// Grant / revoke access: move a user between waitlisted / active / suspended.
app.post("/v1/admin/users/status", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireAdmin(auth);
  if (identity instanceof Response) return identity;
  const input = await parseJsonOrThrow(context.req.json(), setUserStatusInputSchema);
  if (input.clerkUserId === identity.clerkUserId) {
    return context.json({ error: "cannot_change_self", message: "You can't change your own access." }, 400);
  }
  const transition = await userStore!.setUserStatusWithPrevious(input.clerkUserId, input.status, identity.userId);
  if (!transition) return context.json({ error: "not_found", message: "No such user." }, 404);
  if (loops && transition.previousStatus === "waitlisted" && transition.user.status === "active") {
    const origin = requestOrigin(context.req.url, context.req.raw.headers);
    void notifyWaitlistApproved(transition.user, {
      config: loops,
      ledger: userStore!,
      appUrl: origin,
    }).catch((error) => {
      console.error("[loops] waitlist_approved error:", error instanceof Error ? error.message : error);
    });
  }
  return context.json({ user: transition.user });
});

// ---- Waitlist -----------------------------------------------------------------

const waitlistInputSchema = z.object({ email: z.string().trim().toLowerCase().email().max(254) });

// The landing page's waitlist form. Public: records the email in Loops (which
// sends the "you're on the list" email) and pings the operator in Slack with a
// link to invite them. 404 when Loops is not configured, so the form falls back
// to posting to Loops directly.
app.post("/v1/waitlist", async (context) => {
  if (!lifecycle.emailsEnabled) return context.json({ error: "waitlist_disabled" }, 404);
  enforceRateLimit(undefined, "waitlist", context.req.raw.headers);
  const input = await parseJsonOrThrow(context.req.json(), waitlistInputSchema);
  await lifecycle.waitlistJoined(input.email);
  return context.json({ joined: true });
});

const clerkBackend = process.env.CLERK_SECRET_KEY ? createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY }) : null;

// Let a waitlisted email in. An existing account is approved on the spot (the
// welcome sequence starts from that). An email with no account gets a Clerk
// invitation that marks it pre-approved, and the "you're in" email with its link.
app.post("/v1/admin/waitlist/invite", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireAdmin(auth);
  if (identity instanceof Response) return identity;
  const input = await parseJsonOrThrow(context.req.json(), waitlistInputSchema);
  const existing = await userStore!.userByEmail(input.email);
  if (existing) {
    if (existing.status === "active") return context.json({ result: "already_active", user: existing });
    const approved = await userStore!.setUserStatus(existing.clerkUserId, "active", identity.userId);
    return context.json({ result: "approved", user: approved });
  }
  if (!clerkBackend) return context.json({ error: "clerk_disabled", message: "Clerk is not configured." }, 503);
  const origin = requestOrigin(context.req.url, context.req.raw.headers);
  try {
    const invitation = await clerkBackend.invitations.createInvitation({
      emailAddress: input.email,
      publicMetadata: { [PRE_APPROVED_METADATA_KEY]: true },
      redirectUrl: `${origin}/`,
      // Loops sends the invite in Trove's voice; without Loops, Clerk sends its own.
      notify: !lifecycle.emailsEnabled,
      ignoreExisting: true,
    });
    if (lifecycle.emailsEnabled && invitation.url) await lifecycle.waitlistInvited(input.email, invitation.url);
    return context.json({ result: "invited", email: input.email });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return context.json({ error: "invite_failed", message: message.slice(0, 300) }, 502);
  }
});

const updateBillingPlanInputSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  noteLimit: z.number().int().min(0).nullable().optional(),
  importBytesLimit: z.number().int().min(0).nullable().optional(),
  monthlyRecallLimit: z.number().int().min(0).nullable().optional(),
  monthlyChatLimit: z.number().int().min(0).nullable().optional(),
  storageBytesLimit: z.number().int().min(0).nullable().optional(),
  maxFileBytes: z.number().int().min(0).nullable().optional(),
  monthlyMediaIngestLimit: z.number().int().min(0).nullable().optional(),
  priceUsdMonthly: z.number().int().min(0).optional(),
  priceUsdYearly: z.number().int().min(0).optional(),
});

const setLimitOverridesInputSchema = z.object({
  noteLimit: z.number().int().min(0).nullable().optional(),
  importBytesLimit: z.number().int().min(0).nullable().optional(),
  monthlyRecallLimit: z.number().int().min(0).nullable().optional(),
  monthlyChatLimit: z.number().int().min(0).nullable().optional(),
  storageBytesLimit: z.number().int().min(0).nullable().optional(),
  maxFileBytes: z.number().int().min(0).nullable().optional(),
  monthlyMediaIngestLimit: z.number().int().min(0).nullable().optional(),
});

// Live-configurable plan limits & per-user overrides (no redeploy needed).
app.get("/v1/admin/billing/plans", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireAdmin(auth);
  if (identity instanceof Response) return identity;
  const plans = billingStore ? await billingStore.plans({ fresh: true }) : PLANS;
  return context.json({
    plans: Object.values(plans),
    foundingEndsAt: FOUNDING_ENDS_AT,
    foundingPriceUsdMonthly: FOUNDING_PRICE_USD_MONTHLY,
  });
});

app.put("/v1/admin/billing/plans/:id", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireAdmin(auth);
  if (identity instanceof Response) return identity;
  if (!billingStore) return context.json({ error: "billing_disabled" }, 404);
  const rawId = context.req.param("id");
  if (rawId !== "free" && rawId !== "pro") {
    return context.json({ error: "invalid_plan", message: "Plan id must be free or pro." }, 400);
  }
  const input = await parseJsonOrThrow(context.req.json(), updateBillingPlanInputSchema);
  const plan = await billingStore.updatePlan(rawId as PlanId, input);
  return context.json({ plan });
});

app.put("/v1/admin/billing/users/:userId/overrides", async (context) => {
  const auth = await authorizeRequest(context.req.raw.headers, []);
  if (auth instanceof Response) return auth;
  const identity = requireAdmin(auth);
  if (identity instanceof Response) return identity;
  if (!billingStore) return context.json({ error: "billing_disabled" }, 404);
  const input = await parseJsonOrThrow(context.req.json(), setLimitOverridesInputSchema);
  const account = await billingStore.setLimitOverrides(context.req.param("userId"), input);
  return context.json({ account });
});

async function authorizeRequest(headers: Headers, scopes: TroveScope[]): Promise<AuthContext | Response> {
  try {
    const auth = await requireAuthFromHeaders(headers, scopes, "http", authResolvers);
    // With no user directory (no DATABASE_URL) nothing resolves, so the header
    // is refused rather than ignored — a silently dropped impersonation would
    // write into the caller's own graph while the caller believed otherwise.
    return await applyImpersonation(auth, headers, async (clerkUserId) => {
      const user = await userStore?.userByClerkId(clerkUserId);
      return user
        ? { userId: user.id, clerkUserId: user.clerkUserId, email: user.email, role: user.role, status: user.status }
        : null;
    });
  } catch (error) {
    if (error instanceof AuthError) return new Response(JSON.stringify(authErrorBody(error)), {
      status: error.status,
      headers: { "content-type": "application/json" },
    });
    throw error;
  }
}

async function parseJsonOrThrow<T extends z.ZodType>(
  jsonPromise: Promise<unknown>,
  schema: T,
): Promise<z.infer<T>> {
  const json = await jsonPromise;
  return schema.parse(json);
}

// The companion skills, readable by URL so a user can hand an agent
// "read https://mytrove.in/skills/trove-curate.md and follow it" instead of
// pasting. Same files as the npx install and the MCP prompts (src/skills.ts).
// Public on purpose: they contain procedure, never data.
const MARKDOWN = "text/markdown; charset=utf-8";
const SKILLS_CACHE = "public, max-age=300";
function publicBaseUrl(context: { req: { url: string; header: (name: string) => string | undefined } }): string {
  const url = new URL(context.req.url);
  const proto = context.req.header("x-forwarded-proto") ?? url.protocol.replace(":", "");
  const host = context.req.header("x-forwarded-host") ?? context.req.header("host") ?? url.host;
  return `${proto}://${host}`;
}
app.get("/skills.md", (context) =>
  context.body(skillsIndexMarkdown(publicBaseUrl(context)), 200, { "content-type": MARKDOWN, "cache-control": SKILLS_CACHE }),
);
app.get("/llms.txt", (context) =>
  context.body(llmsTxt(publicBaseUrl(context)), 200, { "content-type": "text/plain; charset=utf-8", "cache-control": SKILLS_CACHE }),
);
app.get("/skills/:name", (context) => {
  const skill = getSkill(context.req.param("name").replace(/\.md$/, ""));
  if (!skill) return context.text("Unknown skill.", 404);
  return context.body(skill.raw, 200, { "content-type": MARKDOWN, "cache-control": SKILLS_CACHE });
});

// Serve the built dashboard (web/dist) for any non-API path. Run `npm run build`
// inside web/ first; without a build these routes simply 404.
// Only what falls through to the dashboard reaches this: every route above has already answered.
app.use("/*", async (context, next) => {
  await next();
  const cacheControl = dashboardCacheControl(context.req.path, context.res.headers.get("content-type"));
  if (cacheControl) context.res.headers.set("cache-control", cacheControl);
});
app.use("/*", serveStatic({ root: "./web/dist" }));
// The dashboard's tabs live in the URL, and nothing named /graph exists on
// disk, so the static middleware falls through and each tab path has to be
// handed index.html for a reload or a shared link to reach the app. Named one
// by one and registered last, after every API route, /mcp and the skills
// feeds, so this can only ever answer for a path nothing else claimed.
for (const path of DASHBOARD_PATHS) {
  app.get(path, serveStatic({ path: "./web/dist/index.html" }));
}

const port = Number(process.env.PORT ?? "8787");

// Before anything serves. The exporter has to be registered ahead of the first
// traced call or that call opens against a no-op tracer and is lost — and the
// first request can arrive the instant the socket is listening.
void startTracing().then(() => {
  if (tracingEnabled()) console.log("Langfuse tracing enabled.");
});

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Trove listening on http://localhost:${info.port} (${driver})`);
});

// Background maintenance: drain graph_job (embeddings, lint, projections) so
// ingests become semantically searchable without a manual jobs:run. Claiming
// uses `for update skip locked`, so extra instances stay safe. Opt out with
// TROVE_AUTORUN_JOBS=0.
const worker = (process.env.TROVE_AUTORUN_JOBS ?? "1") !== "0"
  ? (() => {
    // How often the in-process worker looks for pending jobs. A constant: no
    // deployment has ever wanted a different number, and one that did would
    // rather change it in a diff than in a dashboard.
    const intervalMs = 30_000;
    const weeklyDigestTick = sharedPool && loops
      ? createWeeklyDigestTicker(sharedPool, {
        config: loops,
        log: (message) => console.log(`[job-worker] ${message}`),
      })
      : undefined;
    const started = startJobWorker(store, {
      intervalMs,
      log: (message) => console.log(`[job-worker] ${message}`),
      ...(weeklyDigestTick ? { onTick: weeklyDigestTick } : {}),
    });
    console.log(`Job worker running (every ${Math.round(intervalMs / 1000)}s; TROVE_AUTORUN_JOBS=0 disables).`);
    return started;
  })()
  : null;

// Daily lifecycle pass (src/lifecycleDaily.ts): contact sync plus quiet,
// renewal and founding reminders. Only with Loops configured and Postgres.
const stopLifecycleDaily = lifecycle.emailsEnabled && sharedPool
  ? startLifecycleDaily(() => runLifecycleDailyPass({
    pool: sharedPool,
    lifecycle,
    billingStore,
    products: lifecycleProducts,
  }))
  : null;

// A signal exits before any timer can fire, so shutdown has to drain the store
// itself: activation bumps sit in a one-second buffer (src/activation.ts) and
// would otherwise be lost with the process. Registered whether or not the job
// worker runs — the buffer fills from reads, not from jobs.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    void (async () => {
      // In-flight task executors are fire-and-forget on the request path.
      // On a deliberate exit, drain them briefly so their rows complete
      // instead of sitting "working" until the ten-minute stale check fails
      // them; anything that did not finish inside the grace period is
      // failed here, honestly and immediately.
      for (const taskId of await drainExportTasks(20_000)) {
        await taskStore?.fail(taskId, {
          code: -32603,
          message: "Task lost: the server restarted mid-execution.",
        });
      }
      await worker?.stop();
      stopLifecycleDaily?.();
      // Tears down the modern MCP leg: aborts in-flight exchanges and closes
      // their per-request instances. Polling tasks survive in Postgres.
      await mcpHandler.close();
      await taskStore?.close();
      await billingStore?.close();
      await userStore?.close();
      if ("close" in store && typeof store.close === "function") await store.close();
      // Spans are batched, so whatever is still buffered dies with the process
      // unless the exporter is drained here — and the last minute before a
      // deploy is exactly the window you most want to see.
      await flushTracing();
    })().catch(() => undefined).finally(() => process.exit(0));
  });
}
