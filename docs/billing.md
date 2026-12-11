# Paid plans (hosted service)

Trove is AGPL and free to self-host. A self-hosted instance has no plans: leave
the variables below unset and every account is unlimited. This page is for the
operator of a hosted deployment, such as mytrove.in.

## The plans

| Plan | Price | Notes kept | Who it is for |
|---|---|---|---|
| Free | $0 | 1,000 | Trying Trove with your agents |
| Pro | US$12 a month | 50,000 | A working graph every agent reads and writes |
| Founding | free | as Pro | Everyone who signed up before paid plans existed |

The limits are constants in `src/billing.ts` (`PLANS`), and the landing page's
copy is in `web/src/components/landing/Pricing.tsx`; change both together.

What is metered: live notes in the caller's own space. Reads, recall, grep,
revisions of an existing note, team-space writes, admins and service tokens are
never blocked. A write past the limit gets HTTP 402 (`error: "plan_limit"`), and
over MCP a tool error whose text tells the agent that reading still works and
how to get room.

## How it works

The payment provider is [Dodo Payments](https://dodopayments.com), a merchant
of record: it is the seller on the customer's receipt, collects and remits
sales tax, VAT and GST, and pays out to the operator's bank account. That is
what lets one operator sell worldwide without a tax registration per country.

1. The dashboard's **Upgrade to Pro** calls `POST /v1/billing/checkout`, which
   creates a hosted checkout with the user's id in its metadata and returns the
   page to send them to.
2. After payment the provider sends `subscription.*` webhooks to
   `POST /v1/billing/webhook`. The server verifies the Standard Webhooks
   signature against the raw body, records the webhook id so a retry is a
   no-op, and upserts `billing_account`.
3. `GET /v1/billing` reports the plan and usage; **Manage billing** opens the
   provider's portal (`POST /v1/billing/portal`) to change the card, see
   invoices or cancel.

A failed renewal (`on_hold`, `past_due`) or a cancel keeps Pro until the paid
period ends. Founding accounts are never changed by a provider event.

With billing on, sign-ups no longer wait for approval: new accounts start
active on Free, and the one waitlisted account is let in on its next sign-in.

## Setup

1. Create a Dodo Payments account and finish verification (business details
   and the bank account for payouts).
2. In **test mode**, create a subscription product: Trove Pro, US$12 a month.
   Copy its product id (`pdt_...`).
3. Create an API key, and a webhook endpoint pointing at
   `https://<your host>/v1/billing/webhook` subscribed to the subscription
   events. Copy the webhook signing secret.
4. Set on the deployment:

   ```
   DODO_PAYMENTS_API_KEY=...
   DODO_PAYMENTS_WEBHOOK_KEY=...
   DODO_PAYMENTS_ENVIRONMENT=test
   TROVE_PRO_PRODUCT_ID=pdt_...
   ```

5. Deploy (migration `032_billing.sql` runs on boot), upgrade a test account
   with a test card, and check the dashboard shows Pro.
6. Repeat steps 2 and 3 in live mode, switch the four values to the live ones
   with `DODO_PAYMENTS_ENVIRONMENT=live`, and redeploy.

Turning billing off again is unsetting any one of the key, the webhook key or
the product: every account is then unlimited, and `billing_account` keeps its
rows for when it comes back.
