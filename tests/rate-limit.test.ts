import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RateLimitError, RateLimiter, clientIpFromHeaders } from "../src/rateLimit.js";

describe("RateLimiter", () => {
  it("allows up to the bucket limit and rejects the next request with retryAfterSeconds", () => {
    const limiter = new RateLimiter({
      rules: { billing: { limit: 3, windowMs: 60_000 } },
    });
    const t0 = 1_700_000_040_000; // aligned start of a 60s window (divisible by 60_000? let's align explicitly)
    const start = Math.floor(t0 / 60_000) * 60_000;

    assert.equal(limiter.consume("billing", "user:1", start).allowed, true);
    assert.equal(limiter.consume("billing", "user:1", start + 1_000).allowed, true);
    assert.equal(limiter.consume("billing", "user:1", start + 2_000).allowed, true);

    const blocked = limiter.consume("billing", "user:1", start + 3_000);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
    assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 60);

    // Different caller key is unaffected.
    assert.equal(limiter.consume("billing", "user:2", start + 3_000).allowed, true);
  });

  it("slides smoothly across window boundaries and recovers after the window passes", () => {
    const limiter = new RateLimiter({
      rules: { graph_chat: { limit: 2, windowMs: 60_000 } },
    });
    const start = 600_000;
    assert.equal(limiter.consume("graph_chat", "u1", start + 50_000).allowed, true);
    assert.equal(limiter.consume("graph_chat", "u1", start + 55_000).allowed, true);

    // 5 seconds into the next window: previous weight is ~1.83, so +1 > 2 is still blocked.
    assert.equal(limiter.consume("graph_chat", "u1", start + 65_000).allowed, false);

    // Halfway into the next window (30s): previous weight is 1.0, so 1 request is allowed.
    assert.equal(limiter.consume("graph_chat", "u1", start + 90_000).allowed, true);
    // And a second one immediately is blocked.
    assert.throws(() => limiter.assertAllowed("graph_chat", "u1", start + 90_001), RateLimitError);
  });

  it("bounds memory under an IP flood", () => {
    const limiter = new RateLimiter({
      rules: { webhook: { limit: 5, windowMs: 60_000 } },
      maxEntries: 20,
    });
    const start = 600_000;
    for (let i = 0; i < 100; i += 1) {
      assert.equal(limiter.consume("webhook", `ip:${i}`, start).allowed, true);
    }
    // No crash and limiter still enforces for fresh keys.
    for (let i = 0; i < 5; i += 1) {
      assert.equal(limiter.consume("webhook", "ip:target", start).allowed, true);
    }
    assert.equal(limiter.consume("webhook", "ip:target", start).allowed, false);
  });

  it("extracts client IP from proxy headers", () => {
    assert.equal(clientIpFromHeaders(new Headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" })), "1.2.3.4");
    assert.equal(clientIpFromHeaders(new Headers({ "x-real-ip": "5.6.7.8" })), "5.6.7.8");
    assert.equal(clientIpFromHeaders(new Headers()), "unknown");
  });
});
