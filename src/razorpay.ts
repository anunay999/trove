import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import Razorpay from "razorpay";
import { z } from "zod";

export const MIN_ORDER_AMOUNT_PAISE = 100;

export const createOrderInputSchema = z.object({
  amount: z
    .number({ message: "amount must be a number in paise." })
    .int("amount must be an integer in paise.")
    .min(MIN_ORDER_AMOUNT_PAISE, `amount must be at least ${MIN_ORDER_AMOUNT_PAISE} paise.`),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO code (e.g. INR).")
    .default("INR"),
  receipt: z
    .string()
    .trim()
    .min(1)
    .max(40, "receipt must be at most 40 characters.")
    .optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderInputSchema>;

export const verifyPaymentInputSchema = z.object({
  razorpay_order_id: z.string().trim().min(1, "razorpay_order_id is required."),
  razorpay_payment_id: z.string().trim().min(1, "razorpay_payment_id is required."),
  razorpay_signature: z.string().trim().min(1, "razorpay_signature is required."),
});

export type VerifyPaymentInput = z.infer<typeof verifyPaymentInputSchema>;

export type CreatedRazorpayOrder = {
  order_id: string;
  amount: number;
  currency: string;
};

export type VerifiedRazorpayPayment = {
  verified: true;
  order_id: string;
  payment_id: string;
};

export class RazorpayHttpError extends Error {
  constructor(
    public readonly status: 400 | 401 | 500,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RazorpayHttpError";
  }
}

export type RazorpayOrderCreator = {
  orders: {
    create(params: {
      amount: number;
      currency: string;
      receipt: string;
    }): Promise<{ id: string; amount: number | string; currency: string }>;
  };
};

export function razorpayCredentialsFromEnv(): { keyId: string; keySecret: string } | null {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret };
}

/**
 * Compute Razorpay's Standard Checkout HMAC-SHA256 signature:
 * HMAC_SHA256(order_id + "|" + payment_id, RAZORPAY_KEY_SECRET).
 */
export function computeRazorpaySignature(orderId: string, paymentId: string, keySecret: string): string {
  return createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

/** Constant-time signature verification against RAZORPAY_KEY_SECRET. */
export function verifyRazorpaySignature(input: {
  orderId: string;
  paymentId: string;
  signature: string;
  keySecret: string;
}): boolean {
  if (!input.orderId || !input.paymentId || !input.signature || !input.keySecret) return false;
  const expected = computeRazorpaySignature(input.orderId, input.paymentId, input.keySecret);
  const expectedBuf = Buffer.from(expected, "utf8");
  const receivedBuf = Buffer.from(input.signature.trim().toLowerCase(), "utf8");
  if (expectedBuf.length !== receivedBuf.length) return false;
  return timingSafeEqual(expectedBuf, receivedBuf);
}

function defaultReceipt(): string {
  return `trove_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function razorpayErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === "number") return statusCode;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") return status;
  return undefined;
}

function razorpayErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const nested = (error as { error?: { description?: unknown; reason?: unknown } }).error;
    if (typeof nested?.description === "string" && nested.description.trim()) {
      return nested.description.trim();
    }
    if (typeof nested?.reason === "string" && nested.reason.trim()) {
      return nested.reason.trim();
    }
  }
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return "Razorpay order creation failed.";
}

/** Create a Razorpay order via the official SDK (POST https://api.razorpay.com/v1/orders). */
export async function createRazorpayOrder(
  rawInput: unknown,
  deps: {
    client?: RazorpayOrderCreator;
    credentials?: { keyId: string; keySecret: string } | null;
  } = {},
): Promise<CreatedRazorpayOrder> {
  const parsed = createOrderInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new RazorpayHttpError(400, "invalid_order_request", first?.message ?? "Invalid order request.");
  }

  let client = deps.client;
  if (!client) {
    const creds = deps.credentials === undefined ? razorpayCredentialsFromEnv() : deps.credentials;
    if (!creds) {
      throw new RazorpayHttpError(
        500,
        "razorpay_not_configured",
        "Razorpay credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured.",
      );
    }
    client = new Razorpay({ key_id: creds.keyId, key_secret: creds.keySecret });
  }

  const receipt = parsed.data.receipt ?? defaultReceipt();
  try {
    const order = await client.orders.create({
      amount: parsed.data.amount,
      currency: parsed.data.currency,
      receipt,
    });
    return {
      order_id: String(order.id),
      amount: Number(order.amount),
      currency: String(order.currency),
    };
  } catch (error) {
    const status = razorpayErrorStatus(error);
    const message = razorpayErrorMessage(error);
    if (status === 401 || /authentication failed/i.test(message)) {
      throw new RazorpayHttpError(401, "razorpay_auth_failed", `Razorpay authentication failed: ${message}`);
    }
    throw new RazorpayHttpError(500, "razorpay_order_failed", message);
  }
}

/** Verify a Razorpay Standard Checkout callback payload using HMAC-SHA256. */
export function verifyRazorpayPayment(
  rawInput: unknown,
  options: { keySecret?: string | null } = {},
): VerifiedRazorpayPayment {
  const parsed = verifyPaymentInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new RazorpayHttpError(400, "missing_payment_fields", first?.message ?? "Missing required payment verification fields.");
  }

  const keySecret = options.keySecret === undefined
    ? process.env.RAZORPAY_KEY_SECRET?.trim() ?? null
    : options.keySecret;
  if (!keySecret) {
    throw new RazorpayHttpError(500, "razorpay_not_configured", "RAZORPAY_KEY_SECRET is not configured.");
  }

  const valid = verifyRazorpaySignature({
    orderId: parsed.data.razorpay_order_id,
    paymentId: parsed.data.razorpay_payment_id,
    signature: parsed.data.razorpay_signature,
    keySecret,
  });
  if (!valid) {
    throw new RazorpayHttpError(400, "invalid_signature", "Payment signature verification failed.");
  }

  return {
    verified: true,
    order_id: parsed.data.razorpay_order_id,
    payment_id: parsed.data.razorpay_payment_id,
  };
}
