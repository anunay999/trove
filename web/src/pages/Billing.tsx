import { useState } from "react";
import { RazorpayCheckoutButton } from "@/components/RazorpayCheckoutButton";
import type { VerifyRazorpayPaymentResponse } from "@/lib/api";

const PLANS = [
  {
    id: "pro",
    name: "Pro",
    priceLabel: "₹1,599",
    cadence: "/ month",
    amountPaise: 159_900,
    description: "Trove Pro — monthly subscription",
    features: [
      "10,000 active memories & 40,000 indexed chunks",
      "500 MB multimodal evidence storage (images, PDFs, files)",
      "Memory Doctor, living topic briefs & 30-day recall receipts",
    ],
  },
  {
    id: "team",
    name: "Team",
    priceLabel: "₹2,499",
    cadence: "/ seat / month",
    amountPaise: 249_900,
    description: "Trove Team — monthly workspace seat",
    features: [
      "Shared workspace + private spaces per member",
      "1 GB pooled multimodal storage per seat",
      "Belief-drift watchers, scoped agent principals & 1-year audit replay",
    ],
  },
] as const;

export function Billing({ email, name }: { email?: string | null; name?: string | null }) {
  const [lastVerified, setLastVerified] = useState<VerifyRazorpayPaymentResponse | null>(null);

  return (
    <div className="mx-auto w-full max-w-4xl">
      <h2 className="font-serif text-2xl tracking-tight">Billing &amp; Plans</h2>
      <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
        Upgrade your workspace with Razorpay Standard Checkout. Every payment is cryptographically verified server-side with HMAC-SHA256 before activation.
      </p>

      {lastVerified && (
        <div className="mt-5 rounded-lg border border-emerald-600/30 bg-emerald-500/5 px-4 py-3 text-[13px]">
          <p className="font-medium text-emerald-700 dark:text-emerald-400">Payment verified</p>
          <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
            Order {lastVerified.order_id} · Payment {lastVerified.payment_id}
          </p>
        </div>
      )}

      <div className="mt-6 grid gap-5 sm:grid-cols-2">
        {PLANS.map((plan) => (
          <div key={plan.id} className="flex flex-col justify-between rounded-lg border bg-card p-6">
            <div>
              <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground">{plan.name}</p>
              <div className="mt-2 flex items-baseline gap-1">
                <span className="font-serif text-3xl tracking-tight">{plan.priceLabel}</span>
                <span className="text-[13px] text-muted-foreground">{plan.cadence}</span>
              </div>
              <ul className="mt-4 space-y-2 text-[13px] text-muted-foreground">
                {plan.features.map((feature) => (
                  <li key={feature} className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-emerald-600" />
                    <span>{feature}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="mt-6">
              <RazorpayCheckoutButton
                amount={plan.amountPaise}
                currency="INR"
                label={`Pay ${plan.priceLabel}`}
                description={plan.description}
                prefillName={name}
                prefillEmail={email}
                onVerified={setLastVerified}
              />
            </div>
          </div>
        ))}
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card/60 px-5 py-4">
        <div>
          <p className="text-sm font-medium">Sandbox verification checkout</p>
          <p className="mt-0.5 text-[12px] text-muted-foreground">
            Run an end-to-end ₹1.00 (100 paise) Razorpay test order and signature verification.
          </p>
        </div>
        <RazorpayCheckoutButton
          amount={100}
          currency="INR"
          label="Test ₹1 Checkout"
          description="Trove Razorpay test verification (₹1.00)"
          prefillName={name}
          prefillEmail={email}
          onVerified={setLastVerified}
          className="inline-flex h-8 items-center justify-center rounded-md border bg-background px-3.5 text-[13px] font-medium transition-colors hover:bg-secondary disabled:opacity-50"
        />
      </div>
    </div>
  );
}
