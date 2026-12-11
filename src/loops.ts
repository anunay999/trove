/**
 * Loops communications client & lifecycle email triggers.
 *
 * Zero-dependency `fetch` client for the Loops v1 API
 * (`https://app.loops.so/api/v1`). Gracefully disabled when `LOOPS_API_KEY` is
 * unset so local dev, self-hosters, and CI work with zero email configuration.
 *
 * Every lifecycle send is:
 *  - Best-effort and non-blocking: delivery errors are logged and never throw
 *    into auth, waitlist approval, or billing webhook handlers.
 *  - Doubly idempotent: guarded locally via Postgres (`user_communication`) and
 *    remotely via the Loops `Idempotency-Key` header (<= 100 chars).
 *  - Template-optional: if a `LOOPS_TX_*_ID` env var is set, Trove sends the
 *    published transactional email directly; otherwise it falls back cleanly to
 *    a structured Loops event (`waitlist_approved`, `first_sign_in`,
 *    `plan_upgraded`, `weekly_digest`) so Loops Workflows can trigger on it.
 */

import { createHash } from "node:crypto";

export const LOOPS_API_BASE_URL = "https://app.loops.so/api/v1";
export const DEFAULT_APP_URL = "https://app.mytrove.in";

const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 250;
const MAX_IDEMPOTENCY_KEY_LEN = 100;

export type LoopsScalar = string | number | boolean;
export type LoopsTransactionalVariable = string | number;

export type LoopsConfig = {
  apiKey: string;
  baseUrl: string;
  transactionalIds: {
    waitlistApproved: string | null;
    welcome: string | null;
    planUpgraded: string | null;
    weeklyDigest: string | null;
  };
};

type LoopsEnv = Partial<Record<
  | "LOOPS_API_KEY"
  | "LOOPS_TX_WAITLIST_APPROVED_ID"
  | "LOOPS_TX_WELCOME_ID"
  | "LOOPS_TX_PLAN_UPGRADED_ID"
  | "LOOPS_TX_WEEKLY_DIGEST_ID",
  string | undefined
>>;

// Each variable is read by its full name so tests/env-surface.test.ts can see
// every environment variable this module consumes.
function loopsEnvFromProcess(): LoopsEnv {
  return {
    LOOPS_API_KEY: process.env.LOOPS_API_KEY,
    LOOPS_TX_WAITLIST_APPROVED_ID: process.env.LOOPS_TX_WAITLIST_APPROVED_ID,
    LOOPS_TX_WELCOME_ID: process.env.LOOPS_TX_WELCOME_ID,
    LOOPS_TX_PLAN_UPGRADED_ID: process.env.LOOPS_TX_PLAN_UPGRADED_ID,
    LOOPS_TX_WEEKLY_DIGEST_ID: process.env.LOOPS_TX_WEEKLY_DIGEST_ID,
  };
}

export function loopsConfigFromEnv(env: LoopsEnv = loopsEnvFromProcess()): LoopsConfig | null {
  const apiKey = env.LOOPS_API_KEY?.trim();
  if (!apiKey) return null;
  return {
    apiKey,
    baseUrl: LOOPS_API_BASE_URL,
    transactionalIds: {
      waitlistApproved: env.LOOPS_TX_WAITLIST_APPROVED_ID?.trim() || null,
      welcome: env.LOOPS_TX_WELCOME_ID?.trim() || null,
      planUpgraded: env.LOOPS_TX_PLAN_UPGRADED_ID?.trim() || null,
      weeklyDigest: env.LOOPS_TX_WEEKLY_DIGEST_ID?.trim() || null,
    },
  };
}

export type LoopsResult = {
  ok: boolean;
  skipped: boolean;
  duplicate?: boolean;
  mode?: "contact" | "event" | "transactional";
  status?: number;
  id?: string;
  error?: string;
};

export type LoopsRequestOptions = {
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  retryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  logError?: (message: string) => void;
};

export type LoopsContactInput = {
  email: string;
  userId?: string | undefined;
  firstName?: string | undefined;
  lastName?: string | undefined;
  userGroup?: string | undefined;
  subscribed?: boolean | undefined;
  mailingLists?: Record<string, boolean> | undefined;
  properties?: Record<string, LoopsScalar | null | undefined> | undefined;
};

export type LoopsEventInput = {
  email: string;
  userId?: string | undefined;
  eventName: string;
  eventProperties?: Record<string, LoopsScalar | undefined> | undefined;
  contactProperties?: Record<string, LoopsScalar | undefined> | undefined;
  mailingLists?: Record<string, boolean> | undefined;
  idempotencyKey?: string | undefined;
};

export type LoopsTransactionalInput = {
  email: string;
  transactionalId: string;
  addToAudience?: boolean | undefined;
  dataVariables?: Record<string, LoopsScalar | undefined> | undefined;
  idempotencyKey?: string | undefined;
};

export type DispatchLoopsEmailInput = {
  email: string;
  userId?: string | undefined;
  eventName: string;
  transactionalId?: string | null | undefined;
  addToAudience?: boolean | undefined;
  dataVariables: Record<string, LoopsScalar | undefined>;
  contactProperties?: Record<string, LoopsScalar | undefined> | undefined;
  idempotencyKey: string;
};

export type CommunicationKind =
  | "waitlist_approved"
  | "first_sign_in"
  | "plan_upgraded"
  | "weekly_digest";

export interface CommunicationLedger {
  claimCommunication(input: {
    idempotencyKey: string;
    userId: string;
    kind: CommunicationKind;
    recipientEmail: string;
    metadata?: Record<string, unknown>;
  }): Promise<boolean>;
  releaseCommunication(idempotencyKey: string): Promise<void>;
  markWelcomeEmailSent?(userId: string): Promise<void>;
}

/** Loops enforces <= 100 chars on the Idempotency-Key header. */
export function normalizeIdempotencyKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_IDEMPOTENCY_KEY_LEN) return trimmed;
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 32);
  return `${trimmed.slice(0, MAX_IDEMPOTENCY_KEY_LEN - 33)}:${hash}`;
}

/** Split a display name cleanly into first/last name for Loops contact fields. */
export function splitDisplayName(displayName: string | null | undefined): {
  firstName?: string;
  lastName?: string;
} {
  const cleaned = displayName?.trim();
  if (!cleaned) return {};
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
  const firstName = parts[0];
  const lastName = parts.length > 1 ? parts.slice(1).join(" ") : undefined;
  return {
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
  };
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Loops transactional `dataVariables` accept string or number values. */
function toTransactionalVariables(
  vars?: Record<string, LoopsScalar | undefined>,
): Record<string, LoopsTransactionalVariable> {
  const out: Record<string, LoopsTransactionalVariable> = {};
  if (!vars) return out;
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) continue;
    out[key] = typeof value === "boolean" ? (value ? "true" : "false") : value;
  }
  return out;
}

function toEventProperties(
  vars?: Record<string, LoopsScalar | undefined>,
): Record<string, LoopsScalar> {
  const out: Record<string, LoopsScalar> = {};
  if (!vars) return out;
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function retryDelayForResponse(response: Response, attempt: number, baseMs: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 5_000);
    }
  }
  return baseMs * Math.pow(2, attempt);
}

async function loopsRequest(
  config: LoopsConfig,
  input: {
    method: "POST" | "PUT";
    path: string;
    body: Record<string, unknown>;
    idempotencyKey?: string | undefined;
    mode: "contact" | "event" | "transactional";
  },
  options: LoopsRequestOptions = {},
): Promise<LoopsResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const sleep = options.sleep ?? defaultSleep;
  const logError = options.logError ?? ((msg: string) => console.error(msg));

  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    "Content-Type": "application/json",
  };
  if (input.idempotencyKey) {
    headers["Idempotency-Key"] = normalizeIdempotencyKey(input.idempotencyKey);
  }

  const url = `${config.baseUrl}${input.path}`;
  const serialized = JSON.stringify(input.body);

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: input.method,
        headers,
        body: serialized,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }

      if (response.ok) {
        return {
          ok: true,
          skipped: false,
          mode: input.mode,
          status: response.status,
          ...(typeof parsed?.id === "string" ? { id: parsed.id } : {}),
        };
      }

      // Loops returns HTTP 409 when an Idempotency-Key was already processed.
      if (response.status === 409 && input.idempotencyKey) {
        return {
          ok: true,
          skipped: false,
          duplicate: true,
          mode: input.mode,
          status: 409,
        };
      }

      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        await sleep(retryDelayForResponse(response, attempt, retryBaseMs));
        continue;
      }

      const detail = typeof parsed?.message === "string" ? parsed.message : text.slice(0, 240);
      const message = `[loops] ${input.method} ${input.path} failed (${response.status}): ${detail || "unknown error"}`;
      logError(message);
      return {
        ok: false,
        skipped: false,
        mode: input.mode,
        status: response.status,
        error: detail || `HTTP ${response.status}`,
      };
    } catch (error) {
      if (attempt < maxRetries) {
        await sleep(retryBaseMs * Math.pow(2, attempt));
        continue;
      }
      const detail = error instanceof Error ? error.message : String(error);
      logError(`[loops] ${input.method} ${input.path} error: ${detail}`);
      return {
        ok: false,
        skipped: false,
        mode: input.mode,
        error: detail,
      };
    }
  }

  return { ok: false, skipped: false, mode: input.mode, error: "exhausted retries" };
}

/** Upsert a contact in Loops (`PUT /api/v1/contacts/update`). */
export async function upsertLoopsContact(
  config: LoopsConfig | null,
  input: LoopsContactInput,
  options?: LoopsRequestOptions,
): Promise<LoopsResult> {
  if (!config) return { ok: true, skipped: true, mode: "contact" };
  const email = input.email.trim();
  if (!email) return { ok: true, skipped: true, mode: "contact" };

  const body = stripUndefined({
    ...input.properties,
    email,
    userId: input.userId,
    firstName: input.firstName,
    lastName: input.lastName,
    userGroup: input.userGroup,
    subscribed: input.subscribed,
    mailingLists: input.mailingLists,
  });

  return loopsRequest(config, {
    method: "PUT",
    path: "/contacts/update",
    body,
    mode: "contact",
  }, options);
}

/** Emit a Loops event (`POST /api/v1/events/send`) to trigger a Loops Workflow. */
export async function sendLoopsEvent(
  config: LoopsConfig | null,
  input: LoopsEventInput,
  options?: LoopsRequestOptions,
): Promise<LoopsResult> {
  if (!config) return { ok: true, skipped: true, mode: "event" };
  const email = input.email.trim();
  if (!email) return { ok: true, skipped: true, mode: "event" };

  const eventProperties = toEventProperties(input.eventProperties);
  const body = stripUndefined({
    ...(input.contactProperties ? toEventProperties(input.contactProperties) : {}),
    email,
    userId: input.userId,
    eventName: input.eventName,
    ...(Object.keys(eventProperties).length > 0 ? { eventProperties } : {}),
    mailingLists: input.mailingLists,
  });

  return loopsRequest(config, {
    method: "POST",
    path: "/events/send",
    body,
    idempotencyKey: input.idempotencyKey,
    mode: "event",
  }, options);
}

/** Send a Loops transactional email (`POST /api/v1/transactional`). */
export async function sendLoopsTransactional(
  config: LoopsConfig | null,
  input: LoopsTransactionalInput,
  options?: LoopsRequestOptions,
): Promise<LoopsResult> {
  if (!config) return { ok: true, skipped: true, mode: "transactional" };
  const email = input.email.trim();
  if (!email) return { ok: true, skipped: true, mode: "transactional" };

  const dataVariables = toTransactionalVariables(input.dataVariables);
  const body = stripUndefined({
    email,
    transactionalId: input.transactionalId,
    addToAudience: input.addToAudience ?? true,
    ...(Object.keys(dataVariables).length > 0 ? { dataVariables } : {}),
  });

  return loopsRequest(config, {
    method: "POST",
    path: "/transactional",
    body,
    idempotencyKey: input.idempotencyKey,
    mode: "transactional",
  }, options);
}

/**
 * Send via Loops transactional email when a template ID is configured, or fall
 * back cleanly to a Loops event so Loops Workflows can handle the email without
 * pre-configured transactional IDs.
 */
export async function dispatchLoopsEmail(
  config: LoopsConfig | null,
  input: DispatchLoopsEmailInput,
  options?: LoopsRequestOptions,
): Promise<LoopsResult> {
  if (!config) return { ok: true, skipped: true };
  if (input.transactionalId) {
    return sendLoopsTransactional(config, {
      email: input.email,
      transactionalId: input.transactionalId,
      addToAudience: input.addToAudience ?? true,
      dataVariables: input.dataVariables,
      idempotencyKey: input.idempotencyKey,
    }, options);
  }
  return sendLoopsEvent(config, {
    email: input.email,
    userId: input.userId,
    eventName: input.eventName,
    eventProperties: input.dataVariables,
    contactProperties: input.contactProperties,
    idempotencyKey: input.idempotencyKey,
  }, options);
}

// ---- Lifecycle triggers ------------------------------------------------------

export type LifecycleUser = {
  id: string;
  email: string | null;
  displayName?: string | null | undefined;
  status?: "waitlisted" | "active" | "suspended" | undefined;
  approvedAt?: string | null | undefined;
  welcomeEmailSentAt?: string | null | undefined;
};

export type LifecycleDeps = {
  config: LoopsConfig | null;
  ledger?: CommunicationLedger | null | undefined;
  appUrl?: string | undefined;
  requestOptions?: LoopsRequestOptions | undefined;
};

/**
 * The dashboard's origin for links in emails. Since the landing/app split the
 * dashboard (/usage, /keys, /admin) lives on app.<domain> and the bare domain
 * shows only the landing, so a request that arrived on the bare domain (a
 * billing webhook, say) still links people to the app host.
 */
export function dashboardUrl(appUrl?: string): string {
  const raw = (appUrl?.trim() || DEFAULT_APP_URL).replace(/\/+$/, "");
  try {
    const url = new URL(raw);
    const host = url.hostname;
    const local = host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
    if (!local && !host.startsWith("app.") && host.split(".").length === 2) url.hostname = `app.${host}`;
    return url.origin;
  } catch {
    return DEFAULT_APP_URL;
  }
}

/** The public front door (MCP endpoint, skills docs): the dashboard origin without `app.`. */
export function frontDoorUrl(appUrl: string): string {
  return appUrl.replace("://app.", "://");
}

function cleanBaseUrl(appUrl?: string): string {
  return dashboardUrl(appUrl);
}

/**
 * Waitlist approved -> access granted (`waitlist_approved`).
 * Updates the contact (`waitlistStatus: "approved"`, `userGroup: "active"`) and
 * dispatches the access-granted email idempotently per user.
 */
export async function notifyWaitlistApproved(
  user: LifecycleUser,
  deps: LifecycleDeps,
): Promise<LoopsResult> {
  const email = user.email?.trim();
  if (!deps.config || !email) return { ok: true, skipped: true };

  const idempotencyKey = `waitlist-approved:${user.id}`;
  if (deps.ledger) {
    const claimed = await deps.ledger.claimCommunication({
      idempotencyKey,
      userId: user.id,
      kind: "waitlist_approved",
      recipientEmail: email,
    });
    if (!claimed) return { ok: true, skipped: true, duplicate: true };
  }

  const appUrl = cleanBaseUrl(deps.appUrl);
  const { firstName, lastName } = splitDisplayName(user.displayName);

  await upsertLoopsContact(deps.config, {
    email,
    userId: user.id,
    firstName,
    lastName,
    userGroup: "active",
    properties: {
      waitlistStatus: "approved",
      approvedAt: user.approvedAt ?? new Date().toISOString(),
    },
  }, deps.requestOptions);

  const result = await dispatchLoopsEmail(deps.config, {
    email,
    userId: user.id,
    eventName: "waitlist_approved",
    transactionalId: deps.config.transactionalIds.waitlistApproved,
    addToAudience: true,
    idempotencyKey,
    contactProperties: {
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      userGroup: "active",
      waitlistStatus: "approved",
    },
    dataVariables: {
      firstName: firstName ?? "there",
      appUrl,
      mcpUrl: `${frontDoorUrl(appUrl)}/mcp`,
      waitlistStatus: "approved",
    },
  }, deps.requestOptions);

  if (!result.ok && deps.ledger) {
    await deps.ledger.releaseCommunication(idempotencyKey).catch(() => {});
  }
  return result;
}

/**
 * First sign-in welcome & quick-connect email (`first_sign_in`).
 * Fires exactly once for an approved (`active`) user, including MCP setup URL
 * (`https://mytrove.in/mcp`) and active plan context.
 */
export async function notifyFirstSignIn(
  input: {
    user: LifecycleUser;
    planName?: string | undefined;
  },
  deps: LifecycleDeps,
): Promise<LoopsResult> {
  const { user } = input;
  const email = user.email?.trim();
  if (!deps.config || !email) return { ok: true, skipped: true };
  if (user.status && user.status !== "active") return { ok: true, skipped: true };
  if (user.welcomeEmailSentAt) return { ok: true, skipped: true, duplicate: true };

  const idempotencyKey = `welcome:${user.id}`;
  const planName = input.planName?.trim() || "Free";

  if (deps.ledger) {
    const claimed = await deps.ledger.claimCommunication({
      idempotencyKey,
      userId: user.id,
      kind: "first_sign_in",
      recipientEmail: email,
      metadata: { plan: planName },
    });
    if (!claimed) return { ok: true, skipped: true, duplicate: true };
  }

  const appUrl = cleanBaseUrl(deps.appUrl);
  const { firstName, lastName } = splitDisplayName(user.displayName);

  await upsertLoopsContact(deps.config, {
    email,
    userId: user.id,
    firstName,
    lastName,
    userGroup: "active",
    properties: {
      plan: planName.toLowerCase(),
      firstSignInAt: new Date().toISOString(),
    },
  }, deps.requestOptions);

  const result = await dispatchLoopsEmail(deps.config, {
    email,
    userId: user.id,
    eventName: "first_sign_in",
    transactionalId: deps.config.transactionalIds.welcome,
    addToAudience: true,
    idempotencyKey,
    contactProperties: {
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      userGroup: "active",
      plan: planName.toLowerCase(),
    },
    dataVariables: {
      firstName: firstName ?? "there",
      plan: planName,
      appUrl,
      mcpUrl: `${frontDoorUrl(appUrl)}/mcp`,
      docsUrl: `${frontDoorUrl(appUrl)}/skills.md`,
    },
  }, deps.requestOptions);

  if (result.ok) {
    await deps.ledger?.markWelcomeEmailSent?.(user.id).catch(() => {});
  } else if (deps.ledger) {
    await deps.ledger.releaseCommunication(idempotencyKey).catch(() => {});
  }
  return result;
}

/**
 * Pro plan activation / upgrade receipt & welcome (`plan_upgraded`).
 * Idempotent per provider subscription ID so webhook retries or renewals for
 * the same subscription never double-send the initial upgrade welcome.
 */
export async function notifyPlanUpgraded(
  input: {
    user: LifecycleUser;
    subscriptionId: string;
    planName: string;
    billingCadence: "monthly" | "yearly";
    priceUsd?: number | undefined;
    nextBillingDate?: string | null | undefined;
  },
  deps: LifecycleDeps,
): Promise<LoopsResult> {
  const { user } = input;
  const email = user.email?.trim();
  if (!deps.config || !email) return { ok: true, skipped: true };

  const idempotencyKey = `plan-upgraded:${input.subscriptionId}`;
  if (deps.ledger) {
    const claimed = await deps.ledger.claimCommunication({
      idempotencyKey,
      userId: user.id,
      kind: "plan_upgraded",
      recipientEmail: email,
      metadata: {
        subscriptionId: input.subscriptionId,
        planName: input.planName,
        billingCadence: input.billingCadence,
      },
    });
    if (!claimed) return { ok: true, skipped: true, duplicate: true };
  }

  const appUrl = cleanBaseUrl(deps.appUrl);
  const { firstName, lastName } = splitDisplayName(user.displayName);

  await upsertLoopsContact(deps.config, {
    email,
    userId: user.id,
    firstName,
    lastName,
    userGroup: "pro",
    properties: {
      plan: "pro",
      billingCadence: input.billingCadence,
    },
  }, deps.requestOptions);

  const result = await dispatchLoopsEmail(deps.config, {
    email,
    userId: user.id,
    eventName: "plan_upgraded",
    transactionalId: deps.config.transactionalIds.planUpgraded,
    addToAudience: true,
    idempotencyKey,
    contactProperties: {
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      userGroup: "pro",
      plan: "pro",
    },
    dataVariables: {
      firstName: firstName ?? "there",
      planName: input.planName,
      billingCadence: input.billingCadence,
      ...(input.priceUsd !== undefined ? { priceUsd: input.priceUsd } : {}),
      subscriptionId: input.subscriptionId,
      nextBillingDate: input.nextBillingDate ?? "",
      billingUrl: `${appUrl}/usage`,
      appUrl,
    },
  }, deps.requestOptions);

  if (!result.ok && deps.ledger) {
    await deps.ledger.releaseCommunication(idempotencyKey).catch(() => {});
  }
  return result;
}
