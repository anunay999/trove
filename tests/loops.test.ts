import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {
  LOOPS_API_BASE_URL,
  dispatchLoopsEmail,
  loopsConfigFromEnv,
  normalizeIdempotencyKey,
  notifyFirstSignIn,
  notifyPlanUpgraded,
  notifyWaitlistApproved,
  sendLoopsEvent,
  sendLoopsTransactional,
  splitDisplayName,
  upsertLoopsContact,
  type CommunicationLedger,
  type LoopsConfig,
} from "../src/loops.js";
import {
  computeUserWeeklyMetrics,
  createWeeklyDigestTicker,
  formatWeeklyDigestVariables,
  isWeeklyDigestWindow,
  isoWeekKey,
  runWeeklyDigests,
  weeklyDigestKey,
  type QueryPool,
} from "../src/weeklyDigest.js";
import { UserStore } from "../src/users.js";
import { hasPostgres, isolateDatabase } from "./helpers.js";

await isolateDatabase("loops");

type RecordedFetch = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

function mockFetch(
  handler: (req: RecordedFetch, attempt: number) => Response | Promise<Response> | Error,
): { fetchImpl: typeof fetch; calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const body = typeof init?.body === "string" && init.body.length > 0
      ? JSON.parse(init.body) as Record<string, unknown>
      : {};
    const recorded: RecordedFetch = { url, method, headers, body };
    calls.push(recorded);
    const outcome = await handler(recorded, calls.length);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function okJson(data: unknown = { success: true }, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function memoryLedger(): CommunicationLedger & { claimed: Set<string>; welcomed: Set<string> } {
  const claimed = new Set<string>();
  const welcomed = new Set<string>();
  return {
    claimed,
    welcomed,
    async claimCommunication(input) {
      if (claimed.has(input.idempotencyKey)) return false;
      claimed.add(input.idempotencyKey);
      return true;
    },
    async releaseCommunication(key) {
      claimed.delete(key);
    },
    async markWelcomeEmailSent(userId) {
      welcomed.add(userId);
    },
  };
}

const TEST_CONFIG: LoopsConfig = {
  apiKey: "loops_test_secret_123",
  baseUrl: LOOPS_API_BASE_URL,
  transactionalIds: {
    waitlistApproved: null,
    welcome: null,
    planUpgraded: null,
    weeklyDigest: null,
  },
};

const noSleep = async () => {};

describe("loops configuration & no-op safety", () => {
  it("returns null when LOOPS_API_KEY is absent or blank", () => {
    assert.equal(loopsConfigFromEnv({}), null);
    assert.equal(loopsConfigFromEnv({ LOOPS_API_KEY: "   " }), null);
  });

  it("parses API key and optional transactional IDs", () => {
    const config = loopsConfigFromEnv({
      LOOPS_API_KEY: "  key_live_abc  ",
      LOOPS_TX_WAITLIST_APPROVED_ID: "tx_waitlist",
      LOOPS_TX_WELCOME_ID: "tx_welcome",
      LOOPS_TX_PLAN_UPGRADED_ID: "tx_pro",
      LOOPS_TX_WEEKLY_DIGEST_ID: "tx_digest",
    });
    assert.ok(config);
    assert.equal(config.apiKey, "key_live_abc");
    assert.equal(config.baseUrl, "https://app.loops.so/api/v1");
    assert.deepEqual(config.transactionalIds, {
      waitlistApproved: "tx_waitlist",
      welcome: "tx_welcome",
      planUpgraded: "tx_pro",
      weeklyDigest: "tx_digest",
    });
  });

  it("no-ops cleanly without calling fetch when config is null", async () => {
    const { fetchImpl, calls } = mockFetch(() => {
      throw new Error("fetch must not be called when Loops is disabled");
    });
    const opts = { fetchImpl, sleep: noSleep };

    assert.deepEqual(
      await upsertLoopsContact(null, { email: "a@example.com" }, opts),
      { ok: true, skipped: true, mode: "contact" },
    );
    assert.deepEqual(
      await sendLoopsEvent(null, { email: "a@example.com", eventName: "first_sign_in" }, opts),
      { ok: true, skipped: true, mode: "event" },
    );
    assert.deepEqual(
      await sendLoopsTransactional(null, { email: "a@example.com", transactionalId: "tx_1" }, opts),
      { ok: true, skipped: true, mode: "transactional" },
    );
    assert.deepEqual(
      await dispatchLoopsEmail(null, {
        email: "a@example.com",
        eventName: "first_sign_in",
        dataVariables: { firstName: "Ada" },
        idempotencyKey: "welcome:u1",
      }, opts),
      { ok: true, skipped: true },
    );
    assert.equal(calls.length, 0);
  });
});

describe("loops HTTP API client", () => {
  it("upserts contacts with Bearer auth and custom properties", async () => {
    const { fetchImpl, calls } = mockFetch(() => okJson({ success: true, id: "cct_123" }));
    const res = await upsertLoopsContact(TEST_CONFIG, {
      email: "ada@example.com",
      userId: "user-1",
      firstName: "Ada",
      lastName: "Lovelace",
      userGroup: "active",
      properties: { waitlistStatus: "approved", unused: undefined },
    }, { fetchImpl, sleep: noSleep });

    assert.equal(res.ok, true);
    assert.equal(res.skipped, false);
    assert.equal(res.id, "cct_123");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "PUT");
    assert.equal(calls[0]?.url, "https://app.loops.so/api/v1/contacts/update");
    assert.equal(calls[0]?.headers.authorization, "Bearer loops_test_secret_123");
    assert.equal(calls[0]?.headers["content-type"], "application/json");
    assert.deepEqual(calls[0]?.body, {
      email: "ada@example.com",
      userId: "user-1",
      firstName: "Ada",
      lastName: "Lovelace",
      userGroup: "active",
      waitlistStatus: "approved",
    });
  });

  it("sends events with Idempotency-Key header and treats 409 as an idempotent duplicate", async () => {
    const { fetchImpl, calls } = mockFetch((_req, attempt) =>
      attempt === 1 ? okJson({ success: true }) : okJson({ success: false, message: "duplicate" }, 409),
    );
    const first = await sendLoopsEvent(TEST_CONFIG, {
      email: "ada@example.com",
      userId: "user-1",
      eventName: "waitlist_approved",
      eventProperties: { appUrl: "https://mytrove.in" },
      idempotencyKey: "waitlist-approved:user-1",
    }, { fetchImpl, sleep: noSleep });

    assert.equal(first.ok, true);
    assert.equal(first.duplicate, undefined);
    assert.equal(calls[0]?.url, "https://app.loops.so/api/v1/events/send");
    assert.equal(calls[0]?.headers["idempotency-key"], "waitlist-approved:user-1");

    const second = await sendLoopsEvent(TEST_CONFIG, {
      email: "ada@example.com",
      userId: "user-1",
      eventName: "waitlist_approved",
      idempotencyKey: "waitlist-approved:user-1",
    }, { fetchImpl, sleep: noSleep });

    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true);
    assert.equal(second.status, 409);
  });

  it("sends transactional emails when template ID is set and falls back to events when unset", async () => {
    const { fetchImpl, calls } = mockFetch(() => okJson({ success: true }));

    const txRes = await dispatchLoopsEmail(TEST_CONFIG, {
      email: "ada@example.com",
      userId: "user-1",
      eventName: "first_sign_in",
      transactionalId: "tx_welcome_123",
      dataVariables: { firstName: "Ada", plan: "Pro", active: true },
      idempotencyKey: "welcome:user-1",
    }, { fetchImpl, sleep: noSleep });

    assert.equal(txRes.ok, true);
    assert.equal(txRes.mode, "transactional");
    assert.equal(calls[0]?.url, "https://app.loops.so/api/v1/transactional");
    assert.equal(calls[0]?.headers["idempotency-key"], "welcome:user-1");
    assert.deepEqual(calls[0]?.body, {
      email: "ada@example.com",
      transactionalId: "tx_welcome_123",
      addToAudience: true,
      dataVariables: { firstName: "Ada", plan: "Pro", active: "true" },
    });

    const eventRes = await dispatchLoopsEmail(TEST_CONFIG, {
      email: "ada@example.com",
      userId: "user-1",
      eventName: "first_sign_in",
      transactionalId: null,
      dataVariables: { firstName: "Ada", plan: "Free" },
      idempotencyKey: "welcome:user-1",
    }, { fetchImpl, sleep: noSleep });

    assert.equal(eventRes.ok, true);
    assert.equal(eventRes.mode, "event");
    assert.equal(calls[1]?.url, "https://app.loops.so/api/v1/events/send");
    assert.equal(calls[1]?.body.eventName, "first_sign_in");
  });

  it("retries transient 429/5xx responses and never throws on persistent network failures", async () => {
    const errors: string[] = [];
    const { fetchImpl, calls } = mockFetch((_req, attempt) => {
      if (attempt === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } });
      if (attempt === 2) return new Response("upstream error", { status: 502 });
      return okJson({ success: true });
    });

    const recovered = await sendLoopsEvent(TEST_CONFIG, {
      email: "ada@example.com",
      eventName: "weekly_digest",
      idempotencyKey: "weekly:u1:2026-W50",
    }, { fetchImpl, sleep: noSleep, logError: (m) => errors.push(m) });

    assert.equal(recovered.ok, true);
    assert.equal(calls.length, 3);
    assert.equal(errors.length, 0);

    const failing = mockFetch(() => new Error("ECONNRESET"));
    const failed = await sendLoopsEvent(TEST_CONFIG, {
      email: "ada@example.com",
      eventName: "weekly_digest",
      idempotencyKey: "weekly:u1:2026-W50",
    }, { fetchImpl: failing.fetchImpl, sleep: noSleep, maxRetries: 1, logError: (m) => errors.push(m) });

    assert.equal(failed.ok, false);
    assert.equal(failed.skipped, false);
    assert.match(failed.error ?? "", /ECONNRESET/);
    assert.equal(failing.calls.length, 2);
    assert.equal(errors.length, 1);
  });

  it("clamps oversized idempotency keys to <= 100 characters deterministically", () => {
    const short = "welcome:550e8400-e29b-41d4-a716-446655440000";
    assert.equal(normalizeIdempotencyKey(short), short);

    const long = `plan-upgraded:${"x".repeat(120)}`;
    const normalized = normalizeIdempotencyKey(long);
    assert.ok(normalized.length <= 100);
    assert.equal(normalized, normalizeIdempotencyKey(long));
    assert.deepEqual(splitDisplayName("  Grace Murray Hopper "), {
      firstName: "Grace",
      lastName: "Murray Hopper",
    });
  });
});

describe("lifecycle triggers", () => {
  it("waitlist_approved updates contact, sends email, deduplicates, and releases claim on failure", async () => {
    const ledger = memoryLedger();
    let shouldFail = true;
    const { fetchImpl, calls } = mockFetch((req) => {
      if (req.url.endsWith("/events/send") && shouldFail) {
        return new Response("down", { status: 503 });
      }
      return okJson({ success: true });
    });

    const user = {
      id: "user-wait-1",
      email: "dev@example.com",
      displayName: "Dev User",
      approvedAt: "2026-12-11T10:00:00Z",
    };

    const failed = await notifyWaitlistApproved(user, {
      config: TEST_CONFIG,
      ledger,
      appUrl: "https://mytrove.in",
      requestOptions: { fetchImpl, sleep: noSleep, maxRetries: 0, logError: () => {} },
    });
    assert.equal(failed.ok, false);
    assert.equal(ledger.claimed.has("waitlist-approved:user-wait-1"), false, "failed send must release claim");

    shouldFail = false;
    const sent = await notifyWaitlistApproved(user, {
      config: TEST_CONFIG,
      ledger,
      appUrl: "https://mytrove.in",
      requestOptions: { fetchImpl, sleep: noSleep, maxRetries: 0 },
    });
    assert.equal(sent.ok, true);
    assert.equal(ledger.claimed.has("waitlist-approved:user-wait-1"), true);

    const eventCall = calls.filter((c) => c.url.endsWith("/events/send")).at(-1);
    assert.equal(eventCall?.headers["idempotency-key"], "waitlist-approved:user-wait-1");
    assert.equal(eventCall?.body.eventName, "waitlist_approved");
    assert.deepEqual(eventCall?.body.eventProperties, {
      firstName: "Dev",
      appUrl: "https://app.mytrove.in",
      mcpUrl: "https://mytrove.in/mcp",
      waitlistStatus: "approved",
    });

    const beforeDupCalls = calls.length;
    const dup = await notifyWaitlistApproved(user, {
      config: TEST_CONFIG,
      ledger,
      requestOptions: { fetchImpl, sleep: noSleep },
    });
    assert.equal(dup.skipped, true);
    assert.equal(dup.duplicate, true);
    assert.equal(calls.length, beforeDupCalls);
  });

  it("first_sign_in fires once for active users, marks welcome sent, and skips waitlisted users", async () => {
    const ledger = memoryLedger();
    const { fetchImpl, calls } = mockFetch(() => okJson({ success: true }));

    const waitlisted = await notifyFirstSignIn(
      { user: { id: "u-wait", email: "w@example.com", status: "waitlisted" } },
      { config: TEST_CONFIG, ledger, requestOptions: { fetchImpl, sleep: noSleep } },
    );
    assert.equal(waitlisted.skipped, true);
    assert.equal(calls.length, 0);

    const activeUser = {
      id: "u-active",
      email: "active@example.com",
      displayName: "Samira Patel",
      status: "active" as const,
      welcomeEmailSentAt: null,
    };
    const first = await notifyFirstSignIn(
      { user: activeUser, planName: "Founding Pro" },
      {
        config: { ...TEST_CONFIG, transactionalIds: { ...TEST_CONFIG.transactionalIds, welcome: "tx_welcome_1" } },
        ledger,
        appUrl: "https://mytrove.in",
        requestOptions: { fetchImpl, sleep: noSleep },
      },
    );
    assert.equal(first.ok, true);
    assert.equal(first.mode, "transactional");
    assert.equal(ledger.welcomed.has("u-active"), true);

    const txCall = calls.find((c) => c.url.endsWith("/transactional"));
    assert.equal(txCall?.headers["idempotency-key"], "welcome:u-active");
    assert.deepEqual(txCall?.body.dataVariables, {
      firstName: "Samira",
      plan: "Founding Pro",
      appUrl: "https://app.mytrove.in",
      mcpUrl: "https://mytrove.in/mcp",
      docsUrl: "https://mytrove.in/skills.md",
    });

    const repeat = await notifyFirstSignIn(
      { user: activeUser, planName: "Founding Pro" },
      { config: TEST_CONFIG, ledger, requestOptions: { fetchImpl, sleep: noSleep } },
    );
    assert.equal(repeat.skipped, true);
    assert.equal(repeat.duplicate, true);
  });

  it("plan_upgraded sends receipt payload idempotently per subscription ID", async () => {
    const ledger = memoryLedger();
    const { fetchImpl, calls } = mockFetch(() => okJson({ success: true }));

    const res = await notifyPlanUpgraded({
      user: { id: "u-pro", email: "pro@example.com", displayName: "Alex Kim" },
      subscriptionId: "sub_abc123",
      planName: "Pro",
      billingCadence: "yearly",
      priceUsd: 144,
      nextBillingDate: "2027-12-11T00:00:00Z",
    }, {
      config: TEST_CONFIG,
      ledger,
      appUrl: "https://mytrove.in",
      requestOptions: { fetchImpl, sleep: noSleep },
    });

    assert.equal(res.ok, true);
    const contactCall = calls.find((c) => c.url.endsWith("/contacts/update"));
    assert.equal(contactCall?.body.userGroup, "pro");
    assert.equal(contactCall?.body.billingCadence, "yearly");

    const eventCall = calls.find((c) => c.url.endsWith("/events/send"));
    assert.equal(eventCall?.headers["idempotency-key"], "plan-upgraded:sub_abc123");
    assert.equal(eventCall?.body.eventName, "plan_upgraded");
    assert.deepEqual(eventCall?.body.eventProperties, {
      firstName: "Alex",
      planName: "Pro",
      billingCadence: "yearly",
      priceUsd: 144,
      subscriptionId: "sub_abc123",
      nextBillingDate: "2027-12-11T00:00:00Z",
      billingUrl: "https://app.mytrove.in/usage",
      appUrl: "https://app.mytrove.in",
    });

    const dup = await notifyPlanUpgraded({
      user: { id: "u-pro", email: "pro@example.com", displayName: "Alex Kim" },
      subscriptionId: "sub_abc123",
      planName: "Pro",
      billingCadence: "yearly",
      priceUsd: 144,
    }, { config: TEST_CONFIG, ledger, requestOptions: { fetchImpl, sleep: noSleep } });
    assert.equal(dup.skipped, true);
    assert.equal(dup.duplicate, true);
  });
});

describe("weekly engagement digest (unit)", () => {
  it("computes ISO-8601 UTC week keys and Monday send window accurately", () => {
    assert.equal(isoWeekKey(new Date("2026-12-11T12:00:00Z")), "2026-W50");
    assert.equal(isoWeekKey(new Date("2025-12-29T00:00:00Z")), "2026-W01");
    assert.equal(isoWeekKey(new Date("2026-01-01T00:00:00Z")), "2026-W01");
    assert.equal(weeklyDigestKey("u1", "2026-W50"), "weekly:u1:2026-W50");

    // 2026-12-14 is Monday.
    assert.equal(isWeeklyDigestWindow(new Date("2026-12-14T08:59:59Z")), false);
    assert.equal(isWeeklyDigestWindow(new Date("2026-12-14T09:00:00Z")), true);
    assert.equal(isWeeklyDigestWindow(new Date("2026-12-14T22:30:00Z")), true);
    assert.equal(isWeeklyDigestWindow(new Date("2026-12-15T10:00:00Z")), false);
  });

  it("aggregates metrics, skips inactive users, and enforces per-week deduplication", async () => {
    const ledger = memoryLedger();
    const fakePool: QueryPool = {
      async query(text: string, values?: unknown[]) {
        if (text.includes("from app_user")) {
          return {
            rows: [
              { id: "u-active", email: "active@example.com", display_name: "Maya Lin" },
              { id: "u-empty", email: "empty@example.com", display_name: "Idle User" },
            ],
          };
        }
        if (text.includes("from space where user_id")) {
          return { rows: [{ id: values?.[0] }] };
        }
        const ownerIds = (values?.[0] as string[]) ?? [];
        const isActiveUser = ownerIds.includes("u-active") || values?.[0] === "u-active";

        if (text.includes("as notes_created_week")) {
          return {
            rows: [isActiveUser
              ? { total_notes: 40, notes_created_week: 7, recalls_week: 12, total_recalls: 115 }
              : { total_notes: 0, notes_created_week: 0, recalls_week: 0, total_recalls: 0 }],
          };
        }
        if (text.includes("as cited_notes_count")) {
          return {
            rows: [isActiveUser
              ? { cited_notes_count: 34, citations_added_week: 9 }
              : { cited_notes_count: 0, citations_added_week: 0 }],
          };
        }
        if (text.includes("as superseded_week")) {
          return { rows: [{ superseded_week: isActiveUser ? 3 : 0 }] };
        }
        if (text.includes("order by") && text.includes("limit 5")) {
          return {
            rows: isActiveUser
              ? [
                { id: "n1", slug: "auth-flow", title: "Auth Flow", type: "pattern", access_count: 18 },
                { id: "n2", slug: "billing", title: "Billing Architecture", type: "domain", access_count: 11 },
              ]
              : [],
          };
        }
        if (text.includes("from reconcile_flag")) {
          return { rows: [{ contradictions_count: isActiveUser ? 2 : 0, duplicates_count: isActiveUser ? 1 : 0 }] };
        }
        if (text.includes("from graph_event")) {
          return { rows: [{ writes_week: isActiveUser ? 14 : 0, active_interfaces: isActiveUser ? ["mcp", "http"] : [] }] };
        }
        if (text.includes("from user_api_key")) {
          return { rows: isActiveUser ? [{ name: "Claude Code" }, { name: "Cursor" }] : [] };
        }
        return { rows: [] };
      },
    };

    // Disabled config -> no-op.
    const disabled = await runWeeklyDigests(fakePool, { config: null, ledger });
    assert.equal(disabled.skippedDisabled, true);
    assert.equal(disabled.sent, 0);

    const { fetchImpl, calls } = mockFetch(() => okJson({ success: true }));
    const monday = new Date("2026-12-14T10:00:00Z"); // 2026-W51

    const firstRun = await runWeeklyDigests(fakePool, {
      now: monday,
      config: TEST_CONFIG,
      ledger,
      pacingMs: 0,
      requestOptions: { fetchImpl, sleep: noSleep },
    });

    assert.equal(firstRun.weekKey, "2026-W51");
    assert.equal(firstRun.evaluated, 2);
    assert.equal(firstRun.sent, 1);
    assert.equal(firstRun.skippedInactive, 1);
    assert.equal(firstRun.skippedAlreadySent, 0);

    const digestCall = calls.find((c) => c.url.endsWith("/events/send"));
    assert.equal(digestCall?.headers["idempotency-key"], "weekly:u-active:2026-W51");
    assert.equal(digestCall?.body.eventName, "weekly_digest");
    const props = digestCall?.body.eventProperties as Record<string, unknown>;
    assert.equal(props.notesCreatedWeek, 7);
    assert.equal(props.totalNotes, 40);
    assert.equal(props.recallsWeek, 12);
    assert.equal(props.citedFactsPct, 85);
    assert.equal(props.citationsAddedWeek, 9);
    assert.equal(props.supersededWeek, 3);
    // 2 contradictions + 1 duplicate + 6 unsourced notes = 9
    assert.equal(props.needsAttentionCount, 9);
    assert.equal(props.topHubsSummary, "Auth Flow (18), Billing Architecture (11)");
    assert.equal(props.activeClientsSummary, "Claude Code, Cursor, mcp, http");

    // Second run in the same week -> deduplicated, zero new sends.
    const callsAfterFirst = calls.length;
    const secondRun = await runWeeklyDigests(fakePool, {
      now: new Date("2026-12-14T18:00:00Z"),
      config: TEST_CONFIG,
      ledger,
      pacingMs: 0,
      requestOptions: { fetchImpl, sleep: noSleep },
    });
    assert.equal(secondRun.sent, 0);
    assert.equal(secondRun.skippedAlreadySent, 1);
    assert.equal(calls.length, callsAfterFirst);

    // Next week -> sends fresh digest for 2026-W52.
    const nextWeekRun = await runWeeklyDigests(fakePool, {
      now: new Date("2026-12-21T10:00:00Z"),
      config: TEST_CONFIG,
      ledger,
      pacingMs: 0,
      requestOptions: { fetchImpl, sleep: noSleep },
    });
    assert.equal(nextWeekRun.weekKey, "2026-W52");
    assert.equal(nextWeekRun.sent, 1);

    // Ticker respects window & hourly throttle.
    let currentTime = new Date("2026-12-22T10:00:00Z"); // Tuesday -> outside window
    const ticker = createWeeklyDigestTicker(fakePool, {
      config: TEST_CONFIG,
      now: () => currentTime,
      checkIntervalMs: 60_000,
      requestOptions: { fetchImpl, sleep: noSleep },
    });
    const beforeTickerCalls = calls.length;
    await ticker();
    assert.equal(calls.length, beforeTickerCalls, "Tuesday tick must not send weekly digests");

    // Advance past check interval onto next Monday window.
    currentTime = new Date("2026-12-28T10:00:00Z"); // 2026-W53
    // Verify formatting helper produces clean scalar map with no undefined entries.
    const metrics = await computeUserWeeklyMetrics(fakePool, "u-active", { now: currentTime });
    const vars = formatWeeklyDigestVariables(
      { id: "u-active", email: "active@example.com", displayName: "Maya Lin" },
      metrics,
      { weekKey: "2026-W53" },
    );
    for (const [k, v] of Object.entries(vars)) {
      assert.ok(typeof v === "string" || typeof v === "number" || typeof v === "boolean", `variable ${k} must be scalar`);
    }
  });
});

describe("loops & weekly digest (Postgres integration)", { skip: hasPostgres() ? false : "requires Postgres DATABASE_URL" }, () => {
  let pool: pg.Pool;
  let users: UserStore;

  before(() => {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL!, max: 4 });
    users = new UserStore({ connectionString: process.env.DATABASE_URL!, pool });
  });

  after(async () => {
    await users?.close();
    await pool?.end();
  });

  it("tracks waitlist transition, welcome flag, digest opt-out, real SQL metrics, and per-week idempotency", async () => {
    const stamp = Date.now();
    const admin = await users.ensureUser(
      { clerkUserId: `clerk_admin_${stamp}`, email: `admin-${stamp}@example.com`, displayName: "Admin User" },
      { adminEmails: [`admin-${stamp}@example.com`] },
    );
    const activeUser = await users.ensureUser({
      clerkUserId: `clerk_active_${stamp}`,
      email: `active-${stamp}@example.com`,
      displayName: "Nora Vance",
    });
    const waitlistedUser = await users.ensureUser({
      clerkUserId: `clerk_wait_${stamp}`,
      email: `wait-${stamp}@example.com`,
      displayName: "Still Waiting",
    });
    const optedOutUser = await users.ensureUser({
      clerkUserId: `clerk_optout_${stamp}`,
      email: `optout-${stamp}@example.com`,
      displayName: "No Digest",
    });
    assert.equal(waitlistedUser.status, "waitlisted");

    // Atomic transition from waitlisted -> active.
    const transition = await users.setUserStatusWithPrevious(activeUser.clerkUserId, "active", admin.id);
    assert.ok(transition);
    assert.equal(transition.previousStatus, "waitlisted");
    assert.equal(transition.user.status, "active");
    assert.equal(transition.user.welcomeEmailSentAt, null);

    // Approve optedOutUser and opt them out of weekly digests.
    await users.approveUser(optedOutUser.clerkUserId, admin.id);
    assert.equal(await users.setDigestOptOut(optedOutUser.id, true), true);
    const refreshedOptOut = await users.userById(optedOutUser.id);
    assert.equal(refreshedOptOut?.digestOptOut, true);

    // Seed real graph rows for activeUser in their personal space (space.id === activeUser.id).
    const now = new Date("2026-12-14T10:00:00Z"); // Monday 2026-W51
    const twoDaysAgo = new Date("2026-12-12T10:00:00Z").toISOString();

    const src = await pool.query(
      `insert into source (kind, title, content_sha256, content_text, owner_id, created_at)
       values ('agent_note', 'Weekly Session', $1, 'Important architecture notes', $2, $3)
       returning id`,
      [`sha_${stamp}`, activeUser.id, twoDaysAgo],
    );
    const sourceId = String(src.rows[0].id);

    const n1 = await pool.query(
      `insert into node (type, slug, title, summary, owner_id, access_count, last_accessed_at, created_at, updated_at)
       values ('decision', $1, 'Use Loops for Email', 'Transactional and weekly digests', $2, 9, $3, $3, $3)
       returning id`,
      [`use-loops-${stamp}`, activeUser.id, twoDaysAgo],
    );
    const n2 = await pool.query(
      `insert into node (type, slug, title, summary, owner_id, access_count, last_accessed_at, created_at, updated_at)
       values ('claim', $1, 'Old SMTP Plan', 'Deprecated email plan', $2, 2, null, $3, $3)
       returning id`,
      [`old-smtp-${stamp}`, activeUser.id, twoDaysAgo],
    );
    const node1Id = String(n1.rows[0].id);
    const node2Id = String(n2.rows[0].id);

    // Cite n1 (50% of 2 notes cited -> 1 unsourced note).
    await pool.query(
      `insert into annotation (source_id, node_id, motivation, owner_id, created_at)
       values ($1, $2, 'supporting', $3, $4)`,
      [sourceId, node1Id, activeUser.id, twoDaysAgo],
    );
    // Add a supersedes edge created this week.
    await pool.query(
      `insert into edge (from_node_id, to_node_id, predicate, owner_id, created_at)
       values ($1, $2, 'supersedes', $3, $4)`,
      [node1Id, node2Id, activeUser.id, twoDaysAgo],
    );
    // Add one contradiction flag between n1 and n2.
    await pool.query(
      `insert into reconcile_flag (owner_id, node_id, other_node_id, code, detail, created_at)
       values ($1, $2, $3, 'contradiction_candidate', 'conflicting email providers', $4)`,
      [activeUser.id, node1Id, node2Id, twoDaysAgo],
    );
    // Add a capture graph_event from an MCP client + a used API key.
    await pool.query(
      `insert into graph_event (interface_id, action, entity_table, entity_id, owner_id, created_at)
       values ('mcp', 'capture', 'node', $1, $2, $3)`,
      [node1Id, activeUser.id, twoDaysAgo],
    );
    const key = await users.createApiKey(activeUser.id, { name: "Claude Code", scopes: ["graph:read"] });
    await pool.query("update user_api_key set last_used_at = $2 where id = $1", [key.id, twoDaysAgo]);

    // Give optedOutUser a note too so we prove opt-out (not inactivity) excluded them.
    await pool.query(
      `insert into node (type, slug, title, summary, owner_id, created_at, updated_at)
       values ('claim', $1, 'Opted Out Note', 'Should not trigger digest', $2, $3, $3)`,
      [`optout-note-${stamp}`, optedOutUser.id, twoDaysAgo],
    );

    const metrics = await computeUserWeeklyMetrics(pool, activeUser.id, { now });
    assert.equal(metrics.totalNotes, 2);
    assert.equal(metrics.notesCreatedWeek, 2);
    assert.equal(metrics.recallsWeek, 1);
    assert.equal(metrics.totalRecalls, 11);
    assert.equal(metrics.citedNotesCount, 1);
    assert.equal(metrics.citedFactsPct, 50);
    assert.equal(metrics.citationsAddedWeek, 1);
    assert.equal(metrics.supersededWeek, 1);
    assert.equal(metrics.contradictionsCount, 1);
    assert.equal(metrics.unsourcedNotesCount, 1);
    assert.equal(metrics.needsAttentionCount, 2);
    assert.equal(metrics.topHubs[0]?.title, "Use Loops for Email");
    assert.ok(metrics.activeClients.includes("Claude Code"));
    assert.ok(metrics.activeClients.includes("mcp"));

    // Run full weekly digest pass against Postgres + mocked fetch.
    const { fetchImpl, calls } = mockFetch(() => okJson({ success: true }));
    const run1 = await runWeeklyDigests(pool, {
      now,
      config: TEST_CONFIG,
      pacingMs: 0,
      requestOptions: { fetchImpl, sleep: noSleep },
    });
    assert.equal(run1.sent, 1, "only activeUser (with notes & not opted out) should receive a digest");
    assert.equal(run1.failed, 0);

    const sentEvent = calls.find((c) => c.url.endsWith("/events/send"));
    assert.equal(sentEvent?.body.email, activeUser.email);
    assert.equal(sentEvent?.headers["idempotency-key"], `weekly:${activeUser.id}:2026-W51`);

    // Second pass in the same week -> Postgres user_communication deduplicates it!
    const callsBeforeRepeat = calls.length;
    const run2 = await runWeeklyDigests(pool, {
      now,
      config: TEST_CONFIG,
      pacingMs: 0,
      requestOptions: { fetchImpl, sleep: noSleep },
    });
    assert.equal(run2.sent, 0);
    assert.equal(run2.skippedAlreadySent, 1);
    assert.equal(calls.length, callsBeforeRepeat);

    // Verify welcome lifecycle trigger writes welcome_email_sent_at & user_communication row.
    const welcome = await notifyFirstSignIn(
      { user: transition.user, planName: "Free" },
      { config: TEST_CONFIG, ledger: users, requestOptions: { fetchImpl, sleep: noSleep } },
    );
    assert.equal(welcome.ok, true);
    const afterWelcome = await users.userById(activeUser.id);
    assert.ok(afterWelcome?.welcomeEmailSentAt, "welcome_email_sent_at should be stamped");
  });
});
