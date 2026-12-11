# Lifecycle and engagement emails

Trove never writes an email itself. The server tells [Loops](https://loops.so)
what happened, as an event on a contact, and the copy, timing and branching live
in Loops workflows that can be edited without a deploy. The operator also gets a
Slack message for the moments that need a person.

- `src/loops.ts`: the Loops client, plus the ledger-backed emails
  (`waitlist_approved`, `first_sign_in`, `plan_upgraded`) and the weekly digest.
- `src/lifecycle.ts`: the rest of the lifecycle (waitlist, billing trouble,
  plan limits, going quiet, renewals, founding deadline) and the Slack pings.
- `src/lifecycleDaily.ts`: a pass every 6 hours that syncs contact properties
  and sends the time-based events (quiet, renewal, founding).

Everything is off by default and best effort. Without `LOOPS_API_KEY` no event
leaves the process; without `TROVE_SLACK_WEBHOOK_URL` no Slack message does. A
failed send is logged and swallowed, so sign-up, approval and billing webhooks
never fail because of email.

## Events and workflows

All workflows live in the Loops group **Trove lifecycle** and were created as
drafts. Nothing sends until a workflow is started in Loops.

| # | Loops workflow | Event | Fired by | Event properties |
|---|---|---|---|---|
| 1 | Waitlist: you're on the list | `waitlist_joined` | Landing waitlist form, or a Clerk sign-up held by `TROVE_WAITLIST=1` | none |
| 2 | Waitlist: your invite | `waitlist_invited` | Operator invites an email from `/admin` | `inviteUrl` |
| 3 | Waitlist: access approved | `waitlist_approved` | Operator approves a waiting account in `/admin` | contact name and plan |
| 4 | Onboarding: welcome and first week | `first_sign_in` | First authenticated request of a new account | contact name and plan |
| 5 | Paid: welcome to the club | `plan_upgraded` | Dodo webhook moves the account to Pro | plan details |
| 6 | Billing: payment failed | `payment_failed` | Renewal charge fails (on_hold / past_due) | `accessUntil` |
| 7 | Billing: cancelled, then win-back | `subscription_cancelled` | Cancelled, or set to cancel at period end | `accessUntil` |
| 8 | Usage: nearing a plan limit | `plan_limit_approaching` | Usage crosses 80% of a limit | `metric`, `used`, `limit`, `plan` |
| 9 | Usage: plan limit reached | `plan_limit_reached` | A write, import, recall or chat is refused at the limit | `metric`, `limit`, `plan` |
| 10 | Re-engage: gone quiet | `went_quiet` | Daily pass: 14 days with no activity | `daysQuiet`, `notes` |
| 11 | Billing: annual renewal reminder | `renewal_upcoming` | Daily pass: annual plan renews in 7 days | `renewsOn` |
| 12 | Founding: free Pro is ending | `founding_ending` | Daily pass: 30 and 7 days before founding Pro ends | `endsOn`, `daysLeft` |
| 13 | Weekly memory digest | `weekly_digest` | Weekly digest job, for accounts that have not opted out | digest stats (see `src/weeklyDigest.ts`) |

Event names are a contract: renaming one in code breaks the workflow it starts.

`metric` is one of `notes`, `imported text`, `recalls this month` or
`graph-chat answers this month`, so the subject line reads naturally.

### Workflow shapes

- **4 Onboarding**: welcome email now; after 1 day it branches on the contact
  property `agentConnected`. Not connected gets "Your agents are still
  forgetting" (how to connect Claude Code, or an API key for Cursor and Codex);
  connected gets "Your agent remembers now". Both rejoin, then day 4 "Give your
  agents the docs you already have" and day 8 "Getting the most out of Trove".
- **7 Cancelled**: cancellation email now; after 30 days, only if `planStatus`
  is not `active`, the win-back email.
- Workflows 6 to 13 are re-eligible: the same contact can go through them again.

### Contact properties

Kept current on every event and by the daily pass:

| Property | Meaning |
|---|---|
| `plan` | `free` or `pro` |
| `planStatus` | billing status, for example `active`, `founding`, `on_hold`, `cancelled` |
| `planInterval` | `monthly`, `yearly`, or `none` on Free |
| `foundingMember` | true for founding members |
| `planRenewsAt` | next renewal date |
| `notesCount` | live notes |
| `agentConnected` | an API key has been used or the account has notes |
| `lastActiveAt` | last graph event or API key use |

`agentConnected` is set by the daily pass, which runs every 6 hours, so it is
fresh by the time onboarding branches after one day.

## Transactional IDs: leave them unset

`src/loops.ts` can send a published Loops transactional email directly when a
`LOOPS_TX_*_ID` variable is set. When it is, the matching event is **not** sent,
so workflows 3, 4, 5 and 13 would never start. With the workflows above, leave
`LOOPS_TX_WAITLIST_APPROVED_ID`, `LOOPS_TX_WELCOME_ID`,
`LOOPS_TX_PLAN_UPGRADED_ID` and `LOOPS_TX_WEEKLY_DIGEST_ID` unset.

## Slack pings

With `TROVE_SLACK_WEBHOOK_URL` set, the operator gets a message for:

- every new sign-up; a waiting one comes with a link to `/admin` to approve it
- a new Pro member, with monthly or yearly and whether they are founding
- a failed payment
- a cancellation

Point the webhook at a direct message, not a shared channel.

## Branding in Loops

- Theme **Trove** (team default), with a **Header** component (logo) and a
  **Sign-off** component (signature and tagline). Edit either once and every
  email picks it up.
- Each email has its own illustration, uploaded to Loops. The changelog
  illustration is used by the draft campaign **Product update / changelog
  (template)**: duplicate it for each release.

## Switching it on

1. Set `LOOPS_API_KEY` on the server, and `TROVE_SLACK_WEBHOOK_URL` for the pings.
   Set `TROVE_WAITLIST=1` only if sign-ups should wait for approval.
2. In Loops, confirm the sending domain and the sender address on each email.
3. Deploy. Migration `043_communications.sql` adds the send ledger and the
   digest opt-out flag.
4. Review each workflow in Loops and start it. Start 1 to 5 first; the others
   can follow.
5. Watch the first few sends in Loops before starting the rest.

Nothing is sent to anyone until step 4.
