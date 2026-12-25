/**
 * Lightweight in-memory sliding-window rate limiter for hosted HTTP & MCP
 * routes (zero external dependencies, bounded memory).
 *
 * Uses a two-window weighted approximation: each caller+bucket tracks only the
 * current window count and the previous window count, giving smooth rolling
 * enforcement without storing per-request timestamps.
 */

export type RateLimitBucket = "graph_chat" | "recall" | "ingest" | "write" | "billing" | "keys" | "webhook" | "waitlist" | "danger";

export type RateLimitRule = {
  /** Maximum requests allowed per window. */
  limit: number;
  /** Window duration in milliseconds. */
  windowMs: number;
};

/**
 * Default per-caller rate limits (requests per minute).
 * Generous for real interactive + agent workflows while stopping runaway loops
 * and scripted free-tier abuse from burning LLM/embedding budgets.
 */
export const RATE_LIMIT_RULES: Record<RateLimitBucket, RateLimitRule> = {
  graph_chat: { limit: 20, windowMs: 60_000 },
  recall: { limit: 60, windowMs: 60_000 },
  ingest: { limit: 30, windowMs: 60_000 },
  write: { limit: 120, windowMs: 60_000 },
  billing: { limit: 10, windowMs: 60_000 },
  keys: { limit: 10, windowMs: 60_000 },
  webhook: { limit: 120, windowMs: 60_000 },
  // Public landing forms: a person sends one once; a burst is a script.
  waitlist: { limit: 5, windowMs: 60_000 },
  // Destructive account actions (memory reset, account deletion).
  danger: { limit: 5, windowMs: 60_000 },
};

export type RateLimitResult = {
  allowed: boolean;
  bucket: RateLimitBucket;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
};

export class RateLimitError extends Error {
  readonly code = "rate_limited";

  constructor(readonly result: RateLimitResult) {
    super(
      `Too many requests (${result.bucket.replace("_", "-")}). `
      + `Retry in ${result.retryAfterSeconds}s.`,
    );
  }
}

type CounterEntry = {
  windowStart: number;
  current: number;
  previous: number;
};

const MAX_ENTRIES = 10_000;

export class RateLimiter {
  private entries = new Map<string, CounterEntry>();
  private rules: Record<RateLimitBucket, RateLimitRule>;
  private maxEntries: number;

  constructor(options: { rules?: Partial<Record<RateLimitBucket, RateLimitRule>>; maxEntries?: number } = {}) {
    this.rules = { ...RATE_LIMIT_RULES, ...options.rules };
    this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
  }

  /**
   * Consume one request token for `(bucket, key)` at `nowMs`.
   * Returns `{ allowed: false, retryAfterSeconds, ... }` without incrementing
   * once the sliding window limit is reached.
   */
  consume(bucket: RateLimitBucket, key: string, nowMs: number = Date.now()): RateLimitResult {
    const rule = this.rules[bucket];
    const windowMs = rule.windowMs;
    const currentWindowStart = Math.floor(nowMs / windowMs) * windowMs;
    const mapKey = `${bucket}:${key}`;

    let entry = this.entries.get(mapKey);
    if (!entry) {
      this.evictIfNeeded(nowMs, windowMs);
      entry = { windowStart: currentWindowStart, current: 0, previous: 0 };
      this.entries.set(mapKey, entry);
    } else if (entry.windowStart !== currentWindowStart) {
      const elapsedWindows = Math.floor((currentWindowStart - entry.windowStart) / windowMs);
      entry.previous = elapsedWindows === 1 ? entry.current : 0;
      entry.current = 0;
      entry.windowStart = currentWindowStart;
    }

    const elapsedRatio = (nowMs - currentWindowStart) / windowMs;
    const weightedCount = entry.previous * (1 - elapsedRatio) + entry.current;
    const resetAtMs = currentWindowStart + windowMs;

    if (weightedCount + 1 > rule.limit) {
      // Estimate earliest time the weighted count drops below `limit`.
      let waitMs = resetAtMs - nowMs;
      if (entry.previous > 0 && entry.current < rule.limit) {
        const neededDrop = weightedCount + 1 - rule.limit;
        const fractionNeeded = neededDrop / entry.previous;
        waitMs = Math.min(waitMs, Math.ceil(fractionNeeded * windowMs));
      }
      const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
      return {
        allowed: false,
        bucket,
        limit: rule.limit,
        remaining: 0,
        resetAtMs,
        retryAfterSeconds,
      };
    }

    entry.current += 1;
    const afterCount = entry.previous * (1 - elapsedRatio) + entry.current;
    return {
      allowed: true,
      bucket,
      limit: rule.limit,
      remaining: Math.max(0, Math.floor(rule.limit - afterCount)),
      resetAtMs,
      retryAfterSeconds: 0,
    };
  }

  /** Consume and throw `RateLimitError` when over limit. */
  assertAllowed(bucket: RateLimitBucket, key: string, nowMs: number = Date.now()): RateLimitResult {
    const result = this.consume(bucket, key, nowMs);
    if (!result.allowed) throw new RateLimitError(result);
    return result;
  }

  private evictIfNeeded(nowMs: number, windowMs: number): void {
    if (this.entries.size < this.maxEntries) return;
    const staleBefore = nowMs - windowMs * 2;
    for (const [k, v] of this.entries) {
      if (v.windowStart < staleBefore) {
        this.entries.delete(k);
        if (this.entries.size < this.maxEntries * 0.8) return;
      }
    }
    // Hard cap: drop oldest insertion-order keys if still full (under flood).
    const overflow = this.entries.size - Math.floor(this.maxEntries * 0.8);
    let removed = 0;
    for (const k of this.entries.keys()) {
      this.entries.delete(k);
      removed += 1;
      if (removed >= overflow) break;
    }
  }
}

/** Extract best-effort client IP behind Railway / Cloudflare / reverse proxies. */
export function clientIpFromHeaders(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  return "unknown";
}
