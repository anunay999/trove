# Paid plans (hosted service)

Trove is MIT-licensed and free to self-host. A self-hosted instance has no plans: leave
the variables below unset and billing, pricing UI, plan limits, and per-user SaaS rate
limits stay off — every account is unlimited, Clerk sign-ups stay open (unless
`TROVE_WAITLIST=1`), and in-app team organization creation is enabled. This page is for
the operator of a hosted deployment, such as mytrove.in.

## The plans

| Plan | Price | Notes kept | Imported text | Monthly recalls | Monthly AI graph-chat | Who it is for |
|---|---|---|---|---|---|---|
| Free | $0 | 250 | 5 MB | 1,000 | 30 | Trying Trove with your agents |
| Pro | US$15/mo or US$144/yr | 5,000 | 250 MB | 25,000 | 1,000 | A working graph every agent reads and writes |
| Founding | Free until 31 Mar 2027, then US$10/mo | as Pro | as Pro | as Pro | as Pro | Everyone who joined before paid plans existed |

Defaults live in `src/billing.ts` (`PLANS`) and are seeded into `billing_plan`
by migration `039_billing.sql`. An admin can adjust plan limits or per-user
overrides live without redeploying:

- `GET /v1/admin/billing/plans` — view live plan limits and prices (returns `{ enabled: false, plans: [] }` when billing is off)
- `PUT /v1/admin/billing/plans/:id` — update `free` or `pro` limits/prices (`null` = unlimited)
- `PUT /v1/admin/billing/users/:userId/overrides` — set sparse per-account overrides (`noteLimit`, `importBytesLimit`, `monthlyRecallLimit`)

The landing page copy is in `web/src/components/landing/Pricing.tsx`.

What is metered:

- **Notes**: live notes in the caller's own space (`remember`, `capture`). Revisions of an existing note and team-space writes are never blocked.
- **Imported text**: total UTF-8 bytes of `source.content_text` in the caller's own space (`ingest`).
- **Monthly recalls**: `recall` and `graph-chat` calls per UTC calendar month (resets on the 1st of the next month at `00:00:00Z`).

Direct `read`, `grep`, `export_obsidian`, `forget`, team-space writes, admins,
and service tokens are never blocked. A request past a limit gets HTTP 402
(`error: "plan_limit"`, with `metric`, `used`, `limit`, and optional `resetsAt`),
and over MCP a tool error explaining what still works and how to get room.

## How it works

The payment provider is [Dodo Payments](https://dodopayments.com), a merchant
of record: it is the seller on the customer's receipt, collects and remits
sales tax, VAT and GST, and pays out to the operator's bank account. That is
what lets one operator sell worldwide without a tax registration per country.

1. The dashboard's **Upgrade to Pro** calls `POST /v1/billing/checkout` (with
   optional `{ interval: "monthly" | "yearly" }`), which creates a hosted
   checkout with the user's id in its metadata and returns the page to send
   them to.
2. After payment the provider sends `subscription.*` webhooks to
   `POST /v1/billing/webhook`. The server verifies the Standard Webhooks
   signature against the raw body, records the webhook id so a retry is a
   no-op, and upserts `billing_account`.
3. `GET /v1/billing` reports the plan, founding status, and all three usage
   meters; **Manage billing** opens the provider's portal
   (`POST /v1/billing/portal`) to change the card, see invoices or cancel.

A failed renewal (`on_hold`, `past_due`) or a cancel keeps Pro until the paid
period ends. An unexpired founding window (`founding_ends_at = 2027-03-31T23:59:59Z`)
is never downgraded by a non-active provider event; once a founding member
subscribes to a paid plan (`active`), the paid subscription takes over cleanly.

Sign-ups are open by default whether billing is on or off (set `TROVE_WAITLIST=1`
to hold new accounts for approval in `/admin`). With billing on, new accounts
start active on the Free plan.

## Security (Row-Level Security)

Migration `040_enable_rls.sql` enables Row-Level Security on every table in
`public` (default-deny for Supabase Data API roles `anon` and `authenticated`).
Trove connects as the `postgres` owner role, which bypasses RLS, so app traffic
is unaffected while Supabase Security Advisor warnings stay clear.

## Setup

1. Create a Dodo Payments account and finish verification (business details
   and the bank account for payouts).
2. In **test mode**, create subscription products:
   - Trove Pro monthly: US$15 a month (`TROVE_PRO_PRODUCT_ID`)
   - Optional: Trove Pro annual: US$144 a year (`TROVE_PRO_ANNUAL_PRODUCT_ID`)
   - Optional: Trove Pro founding: US$10 a month (`TROVE_PRO_FOUNDING_PRODUCT_ID`)
3. Create an API key, and a webhook endpoint pointing at
   `https://<your host>/v1/billing/webhook` subscribed to the subscription
   events (`subscription.active`, `subscription.renewed`, `subscription.on_hold`,
   `subscription.cancelled`, `subscription.expired`, `subscription.failed`).
   Copy the webhook signing secret (`whsec_...`).
4. Set on the deployment:

   ```
   DODO_PAYMENTS_API_KEY=...
   DODO_PAYMENTS_WEBHOOK_KEY=whsec_...
   DODO_PAYMENTS_ENVIRONMENT=test_mode
   TROVE_PRO_PRODUCT_ID=pdt_...
   # Optional:
   TROVE_PRO_ANNUAL_PRODUCT_ID=pdt_...
   TROVE_PRO_FOUNDING_PRODUCT_ID=pdt_...
   ```

5. Deploy (migrations `039_billing.sql` and `040_enable_rls.sql` run on boot),
   upgrade a test account with a test card, and check the dashboard shows Pro.
6. Repeat steps 2 and 3 in live mode, switch the values to the live ones with
   `DODO_PAYMENTS_ENVIRONMENT=live_mode`, and redeploy.

Turning billing off again is unsetting any one of the key, the webhook key or
the Pro monthly product: every account is then unlimited, and `billing_account`
keeps its rows for when it comes back.
