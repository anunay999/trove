import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FOUNDING_ENDS_AT, FOUNDING_PRICE_USD_MONTHLY, PLANS } from "../src/billing.js";
import { foundingOffer, OFFERS, yearlySaving } from "../web/src/content/pricing.js";

describe("public pricing", () => {
  it("advertises the actual default limits and prices", () => {
    assert.deepEqual(OFFERS, PLANS);
    assert.equal(yearlySaving, 36);
    assert.equal(OFFERS.pro.priceUsdYearly / 12, 12);
    assert.ok(foundingOffer.includes(`$${FOUNDING_PRICE_USD_MONTHLY}/month`));
    assert.ok(foundingOffer.includes(new Date(FOUNDING_ENDS_AT).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" })));
  });
});
