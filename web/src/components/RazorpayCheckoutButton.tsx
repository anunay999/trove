import { useState } from "react";
import { createRazorpayOrder, verifyRazorpayPayment, type VerifyRazorpayPaymentResponse } from "@/lib/api";

type RazorpaySuccessResponse = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};

type RazorpayFailedEvent = {
  error?: {
    code?: string;
    description?: string;
    reason?: string;
  };
};

type RazorpayInstance = {
  open(): void;
  on(event: "payment.failed", handler: (response: RazorpayFailedEvent) => void): void;
};

type RazorpayConstructor = new (options: {
  key: string;
  amount: number;
  currency: string;
  order_id: string;
  name: string;
  description: string;
  prefill?: { name?: string; email?: string };
  theme?: { color?: string };
  handler: (response: RazorpaySuccessResponse) => void | Promise<void>;
  modal?: { ondismiss?: () => void };
}) => RazorpayInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

export type RazorpayCheckoutButtonProps = {
  /** Amount in paise (minimum 100 = ₹1.00). */
  amount: number;
  currency?: string;
  receipt?: string;
  label: string;
  description: string;
  prefillName?: string | null;
  prefillEmail?: string | null;
  className?: string;
  onVerified?: (result: VerifyRazorpayPaymentResponse) => void;
};

export function RazorpayCheckoutButton({
  amount,
  currency = "INR",
  receipt,
  label,
  description,
  prefillName,
  prefillEmail,
  className,
  onVerified,
}: RazorpayCheckoutButtonProps) {
  const [status, setStatus] = useState<"idle" | "creating" | "verifying" | "verified">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleCheckout = async () => {
    setError(null);
    setMessage(null);

    const keyId = import.meta.env.VITE_RAZORPAY_KEY_ID?.trim();
    if (!keyId) {
      setError("Razorpay public key (VITE_RAZORPAY_KEY_ID) is not configured.");
      return;
    }
    if (typeof window.Razorpay !== "function") {
      setError("Razorpay Checkout script failed to load. Please refresh and try again.");
      return;
    }

    setStatus("creating");
    try {
      const order = await createRazorpayOrder({ amount, currency, receipt });
      let handledOutcome = false;

      const rzp = new window.Razorpay({
        key: keyId,
        amount: order.amount,
        currency: order.currency,
        order_id: order.order_id,
        name: "Trove",
        description,
        prefill: {
          ...(prefillName ? { name: prefillName } : {}),
          ...(prefillEmail ? { email: prefillEmail } : {}),
        },
        theme: { color: "#15803d" },
        handler: async (response) => {
          handledOutcome = true;
          setStatus("verifying");
          setError(null);
          try {
            const verified = await verifyRazorpayPayment({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            });
            setStatus("verified");
            setMessage(`Payment verified (${verified.payment_id}).`);
            onVerified?.(verified);
          } catch (cause) {
            setStatus("idle");
            setError(cause instanceof Error ? cause.message : "Payment verification failed.");
          }
        },
        modal: {
          ondismiss: () => {
            if (!handledOutcome) {
              setStatus("idle");
              setMessage("Checkout cancelled before payment completed.");
            }
          },
        },
      });

      rzp.on("payment.failed", (failure) => {
        handledOutcome = true;
        setStatus("idle");
        const detail = failure.error?.description ?? failure.error?.reason ?? "Payment failed.";
        setError(detail);
      });

      rzp.open();
    } catch (cause) {
      setStatus("idle");
      setError(cause instanceof Error ? cause.message : "Could not start Razorpay checkout.");
    }
  };

  const busy = status === "creating" || status === "verifying";

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={() => void handleCheckout()}
        className={
          className ??
          "inline-flex h-9 items-center justify-center rounded-md bg-emerald-700 px-4 text-sm font-medium text-white transition-colors hover:bg-emerald-800 disabled:opacity-50"
        }
      >
        {status === "creating"
          ? "Creating order…"
          : status === "verifying"
            ? "Verifying payment…"
            : status === "verified"
              ? "Paid & verified"
              : label}
      </button>
      {message && <p className="text-[12px] text-emerald-700 dark:text-emerald-400">{message}</p>}
      {error && <p className="text-[12px] text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
