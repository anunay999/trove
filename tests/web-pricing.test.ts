import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FOUNDING_ENDS_AT, FOUNDING_PRICE_USD_MONTHLY, PLANS } from "../src/billing.js";
import { estimateUsage, foundingOffer, OFFERS, yearlySaving } from "../web/src/content/pricing.js";

describe("public pricing", () => {
  it("advertises the actual default limits and prices", () => {
    assert.deepEqual(OFFERS, PLANS);
    assert.equal(yearlySaving, 36);
    assert.equal(OFFERS.pro.priceUsdYearly / 12, 12);
    assert.ok(foundingOffer.includes(`$${FOUNDING_PRICE_USD_MONTHLY}/month`));
    assert.ok(foundingOffer.includes(new Date(FOUNDING_ENDS_AT).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" })));
  });

  it("includes each AI graph chat in both monthly allowances", () => {
    assert.deepEqual(estimateUsage(20, 20, 2, 20), { lookups: 820, chats: 20, plan: OFFERS.free });
    assert.deepEqual(estimateUsage(500, 20, 2, 250), { lookups: 20_250, chats: 250, plan: OFFERS.pro });
    assert.equal(estimateUsage(650, 20, 2, 250).plan, undefined);
    assert.equal(estimateUsage(0, 20, 2, 31).plan, OFFERS.pro);
    assert.equal(estimateUsage(0, 20, 2, 1_001).plan, undefined);
  });

  it("allows exact limits and rounds a fractional monthly estimate up", () => {
    assert.equal(estimateUsage(500, 1, 2, 0).plan, OFFERS.free);
    assert.equal(estimateUsage(500, 1, 2, 1).plan, OFFERS.pro);
    assert.equal(estimateUsage(12_500, 1, 2, 0).plan, OFFERS.pro);
    assert.equal(estimateUsage(12_500, 1, 2, 1).plan, undefined);
    assert.equal(estimateUsage(3, 1, 1.25, 1).lookups, 5);
    assert.equal(estimateUsage(100, 1, 1.1, 0).lookups, 110);
  });
});
