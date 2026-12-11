import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeRazorpaySignature,
  createRazorpayOrder,
  RazorpayHttpError,
  verifyRazorpayPayment,
  verifyRazorpaySignature,
} from "../src/razorpay.js";

describe("Razorpay Standard Checkout", () => {
  const SECRET = "test_secret_123456";

  it("computes and verifies HMAC-SHA256(order_id|payment_id, secret)", () => {
    const sig = computeRazorpaySignature("order_abc123", "pay_xyz789", SECRET);
    assert.equal(
      verifyRazorpaySignature({
        orderId: "order_abc123",
        paymentId: "pay_xyz789",
        signature: sig,
        keySecret: SECRET,
      }),
      true,
    );
    assert.equal(
      verifyRazorpaySignature({
        orderId: "order_abc123",
        paymentId: "pay_tampered",
        signature: sig,
        keySecret: SECRET,
      }),
      false,
    );
    assert.equal(
      verifyRazorpaySignature({
        orderId: "order_abc123",
        paymentId: "pay_xyz789",
        signature: "short",
        keySecret: SECRET,
      }),
      false,
    );
  });

  it("rejects create-order when amount is below 100 paise or non-integer", async () => {
    await assert.rejects(
      () => createRazorpayOrder({ amount: 99, currency: "INR" }),
      (error: unknown) => error instanceof RazorpayHttpError && error.status === 400,
    );
    await assert.rejects(
      () => createRazorpayOrder({ amount: 150.5, currency: "INR" }),
      (error: unknown) => error instanceof RazorpayHttpError && error.status === 400,
    );
  });

  it("creates an order through the Razorpay SDK client and returns order_id, amount, currency", async () => {
    let seen: { amount: number; currency: string; receipt: string } | null = null;
    const order = await createRazorpayOrder(
      { amount: 50000, currency: "inr", receipt: "rcpt_001" },
      {
        client: {
          orders: {
            async create(params) {
              seen = params;
              return { id: "order_DBJOWzybf0sJbb", amount: params.amount, currency: params.currency };
            },
          },
        },
      },
    );
    assert.deepEqual(seen, { amount: 50000, currency: "INR", receipt: "rcpt_001" });
    assert.deepEqual(order, {
      order_id: "order_DBJOWzybf0sJbb",
      amount: 50000,
      currency: "INR",
    });
  });

  it("maps Razorpay authentication failures to 401 and other API errors to 500", async () => {
    await assert.rejects(
      () =>
        createRazorpayOrder(
          { amount: 100 },
          {
            client: {
              orders: {
                async create() {
                  throw { statusCode: 401, error: { description: "Authentication failed" } };
                },
              },
            },
          },
        ),
      (error: unknown) => error instanceof RazorpayHttpError && error.status === 401,
    );

    await assert.rejects(
      () =>
        createRazorpayOrder(
          { amount: 100 },
          {
            client: {
              orders: {
                async create() {
                  throw { statusCode: 502, error: { description: "Upstream gateway error" } };
                },
              },
            },
          },
        ),
      (error: unknown) => error instanceof RazorpayHttpError && error.status === 500,
    );
  });

  it("verifyRazorpayPayment rejects missing fields or mismatched signature with 400 and accepts valid signatures", () => {
    assert.throws(
      () => verifyRazorpayPayment({ razorpay_order_id: "order_1" }, { keySecret: SECRET }),
      (error: unknown) => error instanceof RazorpayHttpError && error.status === 400,
    );

    assert.throws(
      () =>
        verifyRazorpayPayment(
          {
            razorpay_order_id: "order_1",
            razorpay_payment_id: "pay_1",
            razorpay_signature: "0".repeat(64),
          },
          { keySecret: SECRET },
        ),
      (error: unknown) => error instanceof RazorpayHttpError && error.status === 400,
    );

    const validSig = computeRazorpaySignature("order_1", "pay_1", SECRET);
    const result = verifyRazorpayPayment(
      {
        razorpay_order_id: "order_1",
        razorpay_payment_id: "pay_1",
        razorpay_signature: validSig,
      },
      { keySecret: SECRET },
    );
    assert.deepEqual(result, { verified: true, order_id: "order_1", payment_id: "pay_1" });
  });
});
