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
- For `past_due`, Trove uses [Dodo's grace deadline](https://docs.dodopayments.com/developer-resources/webhooks/intents/subscription) (`past_due_ends_at`) when present. Otherwise the cutoff for `past_due`, `on_hold`, or `cancelled` is `next_billing_date`.
- An active Founding window (`founding_ends_at = 2027-03-31T23:59:59Z`) is never downgraded by non-active provider events; subscribing to a paid plan (`active`) transitions cleanly.
- Sign-ups remain open by default whether billing is on or off (set `TROVE_WAITLIST=1` only if you want to hold new accounts for manual approval in `/admin`). When billing is on, new accounts start on the **Free** plan.

---

## Setup Checklist

Exercise checkout in **test mode** on an isolated app and database first. Repeat the following steps in **live mode** after Dodo's Verification page confirms live payments are active.

1. Create or import the [subscription products](https://docs.dodopayments.com/features/products). Copy the IDs from the destination mode. Check each price, currency, repeat interval and archive status. A public product page can confirm the offer loads. Send buyers through Trove's signed-in **Usage** page so the checkout includes `metadata.trove_user_id`.

   | Server variable | Recurring price | Required for |
   |---|---|---|
   | `TROVE_PRO_PRODUCT_ID` | USD 15 monthly | Enabling billing |
   | `TROVE_PRO_ANNUAL_PRODUCT_ID` | USD 144 yearly | Annual checkout |
   | `TROVE_PRO_FOUNDING_PRODUCT_ID` | USD 10 monthly | Founding checkout after complimentary access |

   Without an annual or founding ID, a request for that rate returns `503 checkout_unavailable`. Keep Trove's displayed prices in sync with Dodo. The Dodo product sets the amount charged.
2. Under **Developer → API keys**, provision a [mode-specific server key](https://docs.dodopayments.com/api-reference/introduction) allowed to create checkout and customer portal sessions. Store it privately as `DODO_PAYMENTS_API_KEY`.
3. Under **Developer → Webhooks**, add an enabled HTTPS endpoint at `https://<your-host>/v1/billing/webhook`. Select [subscription events](https://docs.dodopayments.com/developer-resources/webhooks/intents/subscription), including `subscription.active`, `subscription.updated`, `subscription.renewed`, `subscription.plan_changed`, `subscription.past_due`, `subscription.on_hold`, `subscription.paused`, `subscription.unpaused`, `subscription.cancelled`, `subscription.failed` and `subscription.expired`. Store that endpoint's signing secret as `DODO_PAYMENTS_WEBHOOK_KEY`.
4. If the database has previously accepted test events, review existing Dodo customer, subscription and product references in `billing_account` before switching. These rows have no mode column. Test subscriptions can still grant Pro, and test customer IDs can be reused in checkout or portal requests. Preserve founding grants and account overrides.
5. Release the matching keys, product IDs and `DODO_PAYMENTS_ENVIRONMENT` together on the server with Postgres configured. Use `test_mode` for testing and explicitly set `live_mode` for production. Only `live_mode` or `live` selects the live host. Other values, including an unset mode, select test. Verify the running service's resolved host without printing secrets. `GET /v1/config` reporting `billingEnabled: true` only confirms that Trove initialized the billing store.

### Check the integration

- Keep new purchases on hold until the live endpoint is enabled and signed delivery is verified. If checkout was live while the endpoint was disabled, compare Dodo's subscriptions with Trove's billing records and [recover missing messages](https://docs.dodopayments.com/developer-resources/webhooks#replaying-and-recovering-messages) as needed. Verify each affected account against its latest subscription state.
- In the endpoint's [Testing tab](https://docs.dodopayments.com/developer-resources/webhooks), send a signed example and check its delivery log for HTTP 200 and `received: true`. A 400 `invalid_signature` calls for checking the endpoint secret, raw request body, signature headers and clock. A 404 `billing_disabled` means the service lacks billing configuration.
- A sample can be acknowledged without matching an account. Verify the complete flow with an authorized checkout from Trove. Check that the signed `subscription.active` event carries the expected product and Trove user ID, then verify `GET /v1/billing` reports `plan: "pro"`, `status: "active"` and `canManage: true` for that user. Open **Manage billing** to confirm the portal resolves. A redirect to `/usage?billing=done` alone proves no entitlement.

> **Turning billing back off:** Unset any one of `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, or `TROVE_PRO_PRODUCT_ID`. Every account becomes unlimited again while existing `billing_account` rows remain preserved.

### Database Security Note (RLS)

Migration `040_enable_rls.sql` enables Row-Level Security on all `public` tables (default-deny for Supabase Data API roles `anon` and `authenticated`). Trove connects as the `postgres` owner role, which bypasses RLS, so app queries work normally while Supabase Security Advisor checks stay green.
