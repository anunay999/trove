# Paid Plans & Billing (Hosted SaaS)

> **Optional — Hosted SaaS / Integration Guide:** You do **not** need this for self-hosting. Trove is MIT-licensed and free to self-host: leave the Dodo Payments variables unset and billing, pricing UI, plan limits, and per-user SaaS rate limits stay completely off — every account is unlimited, sign-ups stay open (unless `TROVE_WAITLIST=1`), and in-app team organization creation is enabled.

This guide is for operators running a multi-tenant hosted SaaS deployment (such as `mytrove.in`).

---

## Plans & Default Limits

| Plan | Price | Live notes | Imported text | Monthly recalls | Monthly AI graph-chat |
|---|---|---|---|---|---|
| **Free** | $0 | 250 | 5 MB | 1,000 | 30 |
| **Pro** | US$15/mo or US$144/yr | 5,000 | 250 MB | 25,000 | 1,000 |
| **Founding** | Free until 31 Mar 2027, then US$10/mo | Same as Pro | Same as Pro | Same as Pro | Same as Pro |

Defaults live in `src/billing.ts` (`PLANS`) and seed into `billing_plan` via migration `039_billing.sql`. Landing page pricing copy lives in `web/src/components/landing/Pricing.tsx`.

### What Is Metered (and What Is Never Blocked)

- **Metered:**
  - **Notes:** Live notes in the caller's personal space (`remember`, `capture`). Revising an existing note is never blocked.
  - **Imported text:** Total UTF-8 bytes of `source.content_text` in the caller's personal space (`ingest`).
  - **Monthly recalls:** `recall` and `graph-chat` calls per UTC calendar month (resets on the 1st of the next month at `00:00:00Z`).
- **Never blocked:** Direct `read`, `grep`, `export_obsidian`, `forget`, team-space writes, admins, and service tokens.
- **When a limit is hit:** HTTP returns `402` (`{ error: "plan_limit", metric, used, limit, resetsAt? }`); MCP returns an actionable tool error explaining what still works.

### Live Admin Overrides (No Redeploy Needed)

| Endpoint | Description |
|---|---|
| `GET /v1/admin/billing/plans` | View live plan limits and prices (returns `{ enabled: false, plans: [] }` when billing is off) |
| `PUT /v1/admin/billing/plans/:id` | Update `free` or `pro` limits/prices (`null` = unlimited) |
| `PUT /v1/admin/billing/users/:userId/overrides` | Set per-account overrides (`noteLimit`, `importBytesLimit`, `monthlyRecallLimit`) |

---

## How Checkout & Webhooks Work

Trove uses [Dodo Payments](https://dodopayments.com) as a merchant of record (handling global sales tax, VAT, and GST automatically):

1. **Checkout:** Dashboard **Upgrade to Pro** calls `POST /v1/billing/checkout` (optional `{ interval: "monthly" | "yearly" }`), creating a hosted checkout tagged with the user's ID.
2. **Webhook sync:** Dodo posts `subscription.*` events to `POST /v1/billing/webhook`. Trove verifies the Standard Webhooks signature against the raw body, deduplicates retries by webhook ID, and upserts `billing_account`.
3. **Self-serve portal:** `GET /v1/billing` returns the caller's plan, founding status, and usage meters; **Manage billing** calls `POST /v1/billing/portal` so users can update cards, view invoices, or cancel.

**Grace & Founding rules:**
- A failed renewal (`on_hold`, `past_due`) or cancellation preserves Pro access until the paid period ends.
- An active Founding window (`founding_ends_at = 2027-03-31T23:59:59Z`) is never downgraded by non-active provider events; subscribing to a paid plan (`active`) transitions cleanly.
- Sign-ups remain open by default whether billing is on or off (set `TROVE_WAITLIST=1` only if you want to hold new accounts for manual approval in `/admin`). When billing is on, new accounts start on the **Free** plan.

---

## Setup Checklist

1. Create and verify a [Dodo Payments](https://dodopayments.com) account.
2. In **test mode**, create your subscription products:
   - Pro monthly (US$15/mo) → `TROVE_PRO_PRODUCT_ID`
   - Optional: Pro annual (US$144/yr) → `TROVE_PRO_ANNUAL_PRODUCT_ID`
   - Optional: Pro founding (US$10/mo) → `TROVE_PRO_FOUNDING_PRODUCT_ID`
3. Create an API key and a webhook endpoint at `https://<your-host>/v1/billing/webhook` subscribed to:
   `subscription.active`, `subscription.renewed`, `subscription.on_hold`, `subscription.cancelled`, `subscription.expired`, `subscription.failed`. Copy the signing secret (`whsec_…`).
4. Set the environment variables on your deployment:

   ```bash
   DODO_PAYMENTS_API_KEY=...
   DODO_PAYMENTS_WEBHOOK_KEY=whsec_...
   DODO_PAYMENTS_ENVIRONMENT=test_mode
   TROVE_PRO_PRODUCT_ID=pdt_...
   # Optional:
   TROVE_PRO_ANNUAL_PRODUCT_ID=pdt_...
   TROVE_PRO_FOUNDING_PRODUCT_ID=pdt_...
   ```

5. Deploy (migrations `039_billing.sql` and `040_enable_rls.sql` run on boot) and verify a test upgrade in the dashboard.
6. Recreate products/webhooks in live mode, switch to `DODO_PAYMENTS_ENVIRONMENT=live_mode`, and redeploy.

> **Turning billing back off:** Unset any one of `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, or `TROVE_PRO_PRODUCT_ID`. Every account becomes unlimited again while existing `billing_account` rows remain preserved.

### Database Security Note (RLS)

Migration `040_enable_rls.sql` enables Row-Level Security on all `public` tables (default-deny for Supabase Data API roles `anon` and `authenticated`). Trove connects as the `postgres` owner role, which bypasses RLS, so app queries work normally while Supabase Security Advisor checks stay green.
