/**
 * Lifecycle and engagement messaging for the hosted service.
 *
 * Trove never writes an email itself. It tells Loops (https://loops.so) what
 * happened, as an event on a contact, and the copy, timing and branching live
 * in Loops workflows the operator edits without a deploy. docs/lifecycle.md
 * lists every event, the workflow it starts and how to switch each one on.
 *
 * src/loops.ts owns the Loops client and the three ledger-backed emails
 * (waitlist_approved, first_sign_in, plan_upgraded) plus the weekly digest.
 * This module adds the rest of the lifecycle on the same client: the waitlist
 * and invites, billing trouble, plan limits, going quiet, renewals and the
 * founding-member deadline.
 *
 * The operator also gets a Slack message for the moments that need a person:
 * a new waitlist entry to approve, a new paying member, a cancellation.
 *
 * Everything here is best effort and off by default. Without LOOPS_API_KEY no
 * event leaves the process; without TROVE_SLACK_WEBHOOK_URL no Slack message
 * does. A failure is logged and swallowed: a sign-up or a webhook must never
 * fail because an email provider is slow.
 *
 * The decisions that must be right (which billing change is which event, when
 * a usage count crosses a threshold, who has gone quiet) are pure functions,
 * tested without the network.
 */

import { randomUUID } from "node:crypto";
import type { AppUser } from "./users.js";
import type { BillingAccount, Plan, LimitMetric } from "./billing.js";
import {
  loopsConfigFromEnv,
  sendLoopsEvent,
  upsertLoopsContact,
  type LoopsConfig,
  type LoopsRequestOptions,
} from "./loops.js";

/** Event names as Loops sees them. Renaming one breaks the workflow it starts. */
export const LIFECYCLE_EVENTS = {
  /** Joined the waitlist (landing form, or a Clerk sign-up that is waiting). */
  waitlistJoined: "waitlist_joined",
  /** The operator invited a waitlisted email; carries `inviteUrl`. */
  waitlistInvited: "waitlist_invited",
  /** Sent the Enterprise form on the pricing section. */
  enterpriseLead: "enterprise_lead",
  /** A renewal charge failed; the plan is in its grace period. */
  paymentFailed: "payment_failed",
  /** Cancelled, or set to cancel at the end of the period. */
  subscriptionCancelled: "subscription_cancelled",
  /** Usage crossed 80% of a plan limit. */
  planLimitApproaching: "plan_limit_approaching",
  /** Usage hit a plan limit and a write or recall was refused. */
  planLimitReached: "plan_limit_reached",
  /** No activity for QUIET_AFTER_DAYS. */
  wentQuiet: "went_quiet",
  /** An annual plan renews in RENEWAL_NOTICE_DAYS. */
  renewalUpcoming: "renewal_upcoming",
  /** A founding member's free Pro ends in 30 or 7 days. */
  foundingEnding: "founding_ending",
} as const;

export type LifecycleEventName = (typeof LIFECYCLE_EVENTS)[keyof typeof LIFECYCLE_EVENTS];

/** Usage share at which the "approaching your limit" email goes out. */
export const APPROACHING_LIMIT_SHARE = 0.8;
/** Days without activity before the "went quiet" nudge. */
export const QUIET_AFTER_DAYS = 14;
/** Days before an annual renewal that the reminder goes out. */
export const RENEWAL_NOTICE_DAYS = 7;
/** Days before founding Pro ends that a reminder goes out. */
export const FOUNDING_NOTICE_DAYS = [30, 7] as const;

const REQUEST_TIMEOUT_MS = 5_000;
// The dashboard (and /admin) lives on the app host since #201; the bare domain is the landing.
const PUBLIC_ORIGIN = "https://app.mytrove.in";

export type LifecycleContact = {
  email: string;
  /** app_user.id; absent for a landing-form waitlist entry with no account yet. */
  userId?: string | null;
  firstName?: string | null;
  /** Contact properties Loops can filter and personalise on. */
  properties?: Record<string, string | number | boolean | null>;
};

export type LifecycleEvent = {
  name: LifecycleEventName;
  properties?: Record<string, string | number | boolean>;
  /** Same key within 24h is delivered once (Loops Idempotency-Key). */
  idempotencyKey?: string;
};

export type LifecycleConfig = {
  /** The shared Loops client config (src/loops.ts); null means no email leaves. */
  loops: LoopsConfig | null;
  slackWebhookUrl: string | null;
};

export function lifecycleConfigFromEnv(loops: LoopsConfig | null = loopsConfigFromEnv()): LifecycleConfig {
  return {
    loops,
    slackWebhookUrl: process.env.TROVE_SLACK_WEBHOOK_URL?.trim() || null,
  };
}

type Fetch = typeof fetch;

export class Lifecycle {
  constructor(
    private config: LifecycleConfig,
    private fetchImpl: Fetch = fetch,
    private log: (message: string) => void = (message) => console.warn(`[lifecycle] ${message}`),
    private loopsOptions: LoopsRequestOptions = {},
  ) {}

  get emailsEnabled(): boolean {
    return this.config.loops !== null;
  }

  private get requestOptions(): LoopsRequestOptions {
    return { fetchImpl: this.fetchImpl, logError: this.log, ...this.loopsOptions };
  }

  /** Record an event on a contact (creating or updating the contact). Never throws; false when it was not recorded. */
  async track(contact: LifecycleContact, event: LifecycleEvent): Promise<boolean> {
    if (!this.config.loops) return false;
    try {
      const result = await sendLoopsEvent(this.config.loops, {
        email: contact.email,
        userId: contact.userId ?? undefined,
        eventName: event.name,
        eventProperties: event.properties,
        contactProperties: contactPropertiesFor(contact),
        idempotencyKey: event.idempotencyKey,
      }, this.requestOptions);
      if (!result.ok) this.log(`loops ${event.name} failed: ${result.error ?? result.status ?? "unknown"}`);
      return result.ok;
    } catch (error) {
      this.log(`loops ${event.name} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Create or update a contact's properties without starting anything. Never throws. */
  async updateContact(contact: LifecycleContact): Promise<void> {
    if (!this.config.loops) return;
    try {
      await upsertLoopsContact(this.config.loops, {
        email: contact.email,
        userId: contact.userId ?? undefined,
        firstName: contact.firstName ?? undefined,
        properties: contact.properties,
      }, this.requestOptions);
    } catch (error) {
      this.log(`loops contact failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A message to the operator's Slack. Never throws. */
  async notify(text: string): Promise<void> {
    if (!this.config.slackWebhookUrl) return;
    try {
      const response = await this.fetchImpl(this.config.slackWebhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) this.log(`slack ${response.status}`);
    } catch (error) {
      this.log(`slack failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---- the moments ----------------------------------------------------------

  /** Someone left their email on the landing page. */
  async waitlistJoined(email: string): Promise<void> {
    await Promise.all([
      this.track(
        { email, properties: { accessStatus: "waitlist", source: "waitlist" } },
        { name: LIFECYCLE_EVENTS.waitlistJoined, idempotencyKey: `waitlist:${email.toLowerCase()}` },
      ),
      this.notify(
        `New waitlist entry: ${email}\nInvite them: ${PUBLIC_ORIGIN}/admin?invite=${encodeURIComponent(email)}`,
      ),
    ]);
  }

  /** Someone asked about Enterprise. False means Loops has no record, so the form must not say it was sent. */
  async enterpriseLead(lead: { email: string; company: string; message: string }): Promise<boolean> {
    const { email, company, message } = lead;
    // Visitors write these fields. Escaping stops a message from paging a whole Slack channel.
    const plain = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const [recorded] = await Promise.all([
      this.track(
        { email, properties: { enterpriseLead: true, company, leadMessage: message } },
        { name: LIFECYCLE_EVENTS.enterpriseLead, properties: { company, message }, idempotencyKey: randomUUID() },
      ),
      this.notify(`New Enterprise enquiry: ${plain(email)}, ${plain(company)}\n${plain(message)}`),
    ]);
    return recorded;
  }

  /** The operator invited a waitlisted email to create an account. */
  async waitlistInvited(email: string, inviteUrl: string): Promise<void> {
    await this.track(
      { email, properties: { accessStatus: "invited" } },
      { name: LIFECYCLE_EVENTS.waitlistInvited, properties: { inviteUrl } },
    );
  }

  /** A new account row. A waiting one also gets the waitlist email and a Slack ping to approve. */
  async userCreated(user: AppUser): Promise<void> {
    if (!user.email) return;
    const contact = contactForUser(user);
    if (user.status === "waitlisted") {
      await Promise.all([
        this.track(contact, {
          name: LIFECYCLE_EVENTS.waitlistJoined,
          idempotencyKey: `waitlist:${user.email.toLowerCase()}`,
        }),
        this.notify(
          `New sign-up waiting for access: ${user.email}${user.displayName ? ` (${user.displayName})` : ""}\n`
          + `Approve: ${PUBLIC_ORIGIN}/admin`,
        ),
      ]);
      return;
    }
    await Promise.all([
      this.updateContact(contact),
      this.notify(`New sign-up: ${user.email}${user.displayName ? ` (${user.displayName})` : ""}`),
    ]);
  }

  /** A billing webhook changed an account. */
  async billingChanged(
    user: { id: string; email: string | null; displayName: string | null },
    previous: BillingAccount | null,
    next: BillingAccount,
    products: { annualProductId: string | null; foundingProductId: string | null },
  ): Promise<void> {
    if (!user.email) return;
    const events = billingLifecycleEvents(previous, next, products);
    // The "welcome to the club" email is plan_upgraded (src/loops.ts); this is the operator's ping.
    const member = newPaidMember(previous, next, products);
    if (member) {
      await this.notify(`New Pro member: ${user.email}, ${member.interval}${member.founding ? " (founding)" : ""}`);
    }
    const contact: LifecycleContact = {
      email: user.email,
      userId: user.id,
      firstName: firstNameOf(user.displayName),
      properties: billingContactProperties(next, products),
    };
    if (events.length === 0) {
      await this.updateContact(contact);
      return;
    }
    await Promise.all(events.map(async (event) => {
      await this.track(contact, event);
      const note = slackLineForBillingEvent(event, user.email!);
      if (note) await this.notify(note);
    }));
  }

  /** A metered count moved. Sends the 80% nudge when the count crosses it. */
  async usageMoved(
    user: { id: string; email: string | null },
    plan: Plan,
    metric: LimitMetric,
    used: number,
    period: string,
  ): Promise<void> {
    if (!user.email) return;
    const limit = limitFor(plan, metric);
    if (limit === null || !crossesApproachingShare(used, limit)) return;
    await this.track({ email: user.email, userId: user.id }, {
      name: LIFECYCLE_EVENTS.planLimitApproaching,
      properties: { metric: metricLabel(metric), used, limit, plan: plan.name },
      idempotencyKey: `approaching:${user.id}:${metric}:${period}`,
    });
  }

  /** A write or recall was refused for a plan limit. Once per metric per period. */
  async limitReached(
    user: { id: string; email: string | null },
    plan: Plan,
    metric: LimitMetric,
    period: string,
  ): Promise<void> {
    if (!user.email) return;
    const limit = limitFor(plan, metric);
    if (limit === null) return;
    await this.track({ email: user.email, userId: user.id }, {
      name: LIFECYCLE_EVENTS.planLimitReached,
      properties: { metric: metricLabel(metric), limit, plan: plan.name },
      idempotencyKey: `reached:${user.id}:${metric}:${period}`,
    });
  }
}

// ---- pure decisions ----------------------------------------------------------

function firstNameOf(displayName: string | null | undefined): string | null {
  const first = displayName?.trim().split(/\s+/)[0];
  return first ? first : null;
}

function contactPropertiesFor(contact: LifecycleContact): Record<string, string | number | boolean> {
  const properties: Record<string, string | number | boolean> = {};
  if (contact.firstName) properties.firstName = contact.firstName;
  for (const [key, value] of Object.entries(contact.properties ?? {})) {
    if (value !== null && value !== undefined) properties[key] = value;
  }
  return properties;
}

export function contactForUser(user: AppUser): LifecycleContact {
  return {
    email: user.email!,
    userId: user.id,
    firstName: firstNameOf(user.displayName),
    properties: {
      accessStatus: user.status,
      source: "app",
      ...(user.approvedAt ? { accessGrantedAt: user.approvedAt } : {}),
    },
  };
}

/** True when `used` has just reached the approaching share of `limit` (counts move by one). */
export function crossesApproachingShare(used: number, limit: number): boolean {
  if (limit <= 0) return false;
  const threshold = Math.ceil(limit * APPROACHING_LIMIT_SHARE);
  return used === threshold;
}

function limitFor(plan: Plan, metric: LimitMetric): number | null {
  switch (metric) {
    case "notes": return plan.noteLimit;
    case "import_bytes": return plan.importBytesLimit;
    case "recalls": return plan.monthlyRecallLimit;
    case "chats": return plan.monthlyChatLimit;
    case "storage_bytes": return plan.storageBytesLimit;
    case "media_ingests": return plan.monthlyMediaIngestLimit;
  }
}

function metricLabel(metric: LimitMetric): string {
  switch (metric) {
    case "notes": return "notes";
    case "import_bytes": return "imported text";
    case "recalls": return "recalls this month";
    case "chats": return "graph-chat answers this month";
    case "storage_bytes": return "media storage";
    case "media_ingests": return "media uploads this month";
  }
}

function intervalOf(account: BillingAccount, products: { annualProductId: string | null }): "yearly" | "monthly" {
  return products.annualProductId && account.productId === products.annualProductId ? "yearly" : "monthly";
}

export function billingContactProperties(
  account: BillingAccount,
  products: { annualProductId: string | null; foundingProductId: string | null },
): Record<string, string | boolean> {
  const properties: Record<string, string | boolean> = {
    plan: account.plan,
    planStatus: account.status,
    planInterval: account.plan === "pro" ? intervalOf(account, products) : "none",
    foundingMember: account.status === "founding" || account.foundingEndsAt !== null
      || (products.foundingProductId !== null && account.productId === products.foundingProductId),
  };
  if (account.currentPeriodEnd) properties.planRenewsAt = account.currentPeriodEnd;
  return properties;
}

const PAYING = new Set(["active"]);
const FAILED = new Set(["on_hold", "past_due", "failed"]);

/**
 * Which lifecycle events a billing change is. Compares the account before and
 * after one webhook, so a repeated or out-of-order delivery of the same state
 * produces nothing.
 */
export function billingLifecycleEvents(
  previous: BillingAccount | null,
  next: BillingAccount,
  _products: { annualProductId: string | null; foundingProductId: string | null },
): LifecycleEvent[] {
  const events: LifecycleEvent[] = [];
  const subscription = next.providerSubscriptionId ?? "none";

  if (FAILED.has(next.status) && !(previous && FAILED.has(previous.status))) {
    events.push({
      name: LIFECYCLE_EVENTS.paymentFailed,
      properties: next.currentPeriodEnd ? { accessUntil: next.currentPeriodEnd.slice(0, 10) } : {},
      idempotencyKey: `failed:${subscription}:${next.currentPeriodEnd ?? ""}`,
    });
  }

  const cancelledNow = next.status === "cancelled" || next.cancelAtPeriodEnd;
  const cancelledBefore = previous !== null && (previous.status === "cancelled" || previous.cancelAtPeriodEnd)
    && previous.providerSubscriptionId === next.providerSubscriptionId;
  if (cancelledNow && !cancelledBefore && next.status !== "founding") {
    events.push({
      name: LIFECYCLE_EVENTS.subscriptionCancelled,
      properties: next.currentPeriodEnd ? { accessUntil: next.currentPeriodEnd.slice(0, 10) } : {},
      idempotencyKey: `cancelled:${subscription}`,
    });
  }
  return events;
}

/**
 * A new paying member from one webhook, for the operator's Slack: pro and
 * active now, not before, and not a failed payment on the same subscription
 * that recovered.
 */
export function newPaidMember(
  previous: BillingAccount | null,
  next: BillingAccount,
  products: { annualProductId: string | null; foundingProductId: string | null },
): { interval: "yearly" | "monthly"; founding: boolean } | null {
  const wasPaying = previous !== null && previous.plan === "pro" && PAYING.has(previous.status);
  const isPaying = next.plan === "pro" && PAYING.has(next.status);
  if (!isPaying || wasPaying) return null;
  const recovered = previous !== null && previous.providerSubscriptionId === next.providerSubscriptionId
    && FAILED.has(previous.status);
  if (recovered) return null;
  return {
    interval: intervalOf(next, products),
    founding: products.foundingProductId !== null && next.productId === products.foundingProductId,
  };
}

function slackLineForBillingEvent(event: LifecycleEvent, email: string): string | null {
  switch (event.name) {
    case LIFECYCLE_EVENTS.paymentFailed:
      return `Payment failed: ${email}`;
    case LIFECYCLE_EVENTS.subscriptionCancelled:
      return `Cancelled: ${email}`;
    default:
      return null;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from `now` until `iso`, rounded down. Negative once it has passed. */
export function daysUntil(iso: string, now: Date): number {
  return Math.floor((new Date(iso).getTime() - now.getTime()) / DAY_MS);
}

/** Whole days since `iso`, rounded down. */
export function daysSince(iso: string, now: Date): number {
  return Math.floor((now.getTime() - new Date(iso).getTime()) / DAY_MS);
}

export type DailySnapshot = {
  user: { id: string; email: string; displayName: string | null };
  account: BillingAccount | null;
  liveNotes: number;
  /** Last time the account wrote, recalled or used a key; null if never. */
  lastActiveAt: string | null;
  annualProductId: string | null;
};

/**
 * The time-based events a daily pass sends for one account. Each fires on one
 * day only (the day a window is crossed), and its idempotency key carries that
 * window, so running the pass several times a day sends it once.
 */
export function dailyLifecycleEvents(snapshot: DailySnapshot, now: Date): LifecycleEvent[] {
  const events: LifecycleEvent[] = [];
  const { user, account, lastActiveAt } = snapshot;

  // Quiet: exactly QUIET_AFTER_DAYS since the last activity. Someone who never
  // did anything is covered by the onboarding sequence, not this.
  if (lastActiveAt && daysSince(lastActiveAt, now) === QUIET_AFTER_DAYS) {
    events.push({
      name: LIFECYCLE_EVENTS.wentQuiet,
      properties: { daysQuiet: QUIET_AFTER_DAYS, notes: snapshot.liveNotes },
      idempotencyKey: `quiet:${user.id}:${lastActiveAt.slice(0, 10)}`,
    });
  }

  if (account && account.plan === "pro" && account.status === "active" && account.currentPeriodEnd
    && !account.cancelAtPeriodEnd && snapshot.annualProductId && account.productId === snapshot.annualProductId
    && daysUntil(account.currentPeriodEnd, now) === RENEWAL_NOTICE_DAYS - 1) {
    events.push({
      name: LIFECYCLE_EVENTS.renewalUpcoming,
      properties: { renewsOn: account.currentPeriodEnd.slice(0, 10) },
      idempotencyKey: `renewal:${user.id}:${account.currentPeriodEnd.slice(0, 10)}`,
    });
  }

  if (account && account.status === "founding" && account.foundingEndsAt) {
    const left = daysUntil(account.foundingEndsAt, now);
    for (const notice of FOUNDING_NOTICE_DAYS) {
      if (left === notice - 1) {
        events.push({
          name: LIFECYCLE_EVENTS.foundingEnding,
          properties: { endsOn: account.foundingEndsAt.slice(0, 10), daysLeft: notice },
          idempotencyKey: `founding:${user.id}:${notice}`,
        });
      }
    }
  }
  return events;
}
