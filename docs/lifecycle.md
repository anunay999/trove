# Lifecycle & Engagement Emails (Hosted SaaS)

> **Optional — Hosted SaaS / Integration Guide:** You do **not** need this for self-hosting. Everything here is off by default and best-effort: without `LOOPS_API_KEY`, no email events leave the server; without `TROVE_SLACK_WEBHOOK_URL`, no Slack alerts are sent.

Trove never composes email copy in application code. Instead, the server emits structured contact events to [Loops](https://loops.so) so copy, timing, and branching can be edited in Loops workflows without redeploying — plus optional operator Slack pings for moments that need human attention.

---

## How It Fits Together

- **`src/loops.ts`** — Loops API client, ledger-backed one-time emails (`waitlist_approved`, `first_sign_in`, `plan_upgraded`), and the weekly digest trigger.
- **`src/lifecycle.ts`** — Event emitters for waitlist, billing trouble, plan limits, and operator Slack pings.
- **`src/lifecycleDaily.ts`** — Background pass every 6 hours that syncs contact properties and fires time-based events (`went_quiet`, `renewal_upcoming`, `founding_ending`).

Every send is wrapped in best-effort error handling: a Loops or Slack outage is logged and swallowed so sign-ups, approvals, and billing webhooks never fail.

---

## Events & Loops Workflows

All workflows live in the Loops group **Trove lifecycle** (created as drafts — nothing sends until you enable a workflow in Loops). Event names are a contract between Trove and Loops:

| # | Loops workflow | Event name | Triggered when | Event properties |
|---|---|---|---|---|
| 1 | Waitlist: you're on the list | `waitlist_joined` | Landing waitlist form, or a Clerk sign-up held when `TROVE_WAITLIST=1` | *(none)* |
| 2 | Waitlist: your invite | `waitlist_invited` | Operator invites an email from `/admin` | `inviteUrl` |
| 3 | Waitlist: access approved | `waitlist_approved` | Operator approves a waiting account in `/admin` | Contact name & plan |
| 4 | Onboarding: welcome & first week | `first_sign_in` | First authenticated request of a new account | Contact name & plan |
| 5 | Paid: welcome to the club | `plan_upgraded` | Dodo webhook upgrades the account to Pro | Plan details |
| 6 | Billing: payment failed | `payment_failed` | Renewal charge fails (`on_hold` / `past_due`) | `accessUntil` |
| 7 | Billing: cancelled, then win-back | `subscription_cancelled` | Subscription cancelled or set to cancel at period end | `accessUntil` |
| 8 | Usage: nearing a plan limit | `plan_limit_approaching` | Usage crosses 80% of a limit | `metric`, `used`, `limit`, `plan` |
| 9 | Usage: plan limit reached | `plan_limit_reached` | A write, import, recall, or chat is refused at limit | `metric`, `limit`, `plan` |
| 10 | Re-engage: gone quiet | `went_quiet` | 6-hourly pass: 14 days with no activity | `daysQuiet`, `notes` |
| 11 | Billing: annual renewal reminder | `renewal_upcoming` | 6-hourly pass: annual plan renews in 7 days | `renewsOn` |
| 12 | Founding: free Pro is ending | `founding_ending` | 6-hourly pass: 30 and 7 days before founding Pro ends | `endsOn`, `daysLeft` |
| - | *(no workflow yet)* | `enterprise_lead` | Enterprise form in the pricing section (`POST /v1/leads`) | `company`, `message` |
| 13 | Weekly memory digest | `weekly_digest` | Weekly digest job (for opted-in accounts) | Digest stats (`src/weeklyDigest.ts`) |

- `metric` is human-readable: `notes`, `imported text`, `recalls this month`, or `graph-chat answers this month`.
- **Onboarding (#4)** branches after 1 day on `agentConnected` (nudge to connect an agent vs. confirmation), then sends day-4 and day-8 tips.
- **Cancelled (#7)** sends a win-back email after 30 days only if `planStatus` is not `active`.
- Workflows **#6–#13** are re-eligible so the same contact can receive them again when needed.

### Synced Contact Properties

Updated on every event and during the 6-hourly sync pass:

| Property | Meaning |
|---|---|
| `plan` | `free` or `pro` |
| `planStatus` | Billing status (e.g. `active`, `founding`, `on_hold`, `cancelled`) |
| `planInterval` | `monthly`, `yearly`, or `none` |
| `foundingMember` | `true` for founding members |
| `planRenewsAt` | Next renewal date |
| `notesCount` | Live note count |
| `agentConnected` | `true` once an API key is used or the account has notes |
| `enterpriseLead` | `true` once someone sends the Enterprise form. Filter the Loops audience on it to see every lead, and exclude it from product campaigns |
| `company`, `leadMessage` | What they wrote in their latest enquiry |
| `lastActiveAt` | Timestamp of last graph event or API key use |

---

## Operator Slack Pings

When `TROVE_SLACK_WEBHOOK_URL` is set, Trove sends a short alert for:

- Every Enterprise enquiry, with the company and message
- Every new sign-up (with an `/admin` approval link if `TROVE_WAITLIST=1` is active)
- New Pro subscriptions (monthly/yearly and founding status)
- Failed renewal payments
- Subscription cancellations

*(Point the webhook at a private DM or operator channel, not a shared public channel.)*

---

## Quick Setup Checklist

1. Set `LOOPS_API_KEY` on your server (and optionally `TROVE_SLACK_WEBHOOK_URL` for operator pings).
   - Sign-ups stay open by default — set `TROVE_WAITLIST=1` only if you want new accounts held for `/admin` approval.
2. In Loops, verify your sending domain, sender address, and shared **Trove** theme (**Header** and **Sign-off** components).
3. Deploy (migration `043_communications.sql` creates the send ledger and digest opt-out flag).
4. Review and activate workflows **#1–#5** in Loops first, confirm the initial sends look right, then activate **#6–#13**.
