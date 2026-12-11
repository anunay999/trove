-- Subscriptions for the hosted service (src/billing.ts, docs/billing.md).
--
-- One row per paying (or comped) user. The payment provider is the source of
-- truth; this table is the last state its webhooks told us, so a read of a
-- user's plan never waits on the provider. Self-hosted instances never write
-- here: with no provider configured every account is unlimited.
--
-- Idempotent: guarded creates and an on-conflict backfill.

create table if not exists billing_account (
  user_id uuid primary key references app_user(id) on delete cascade,
  plan text not null default 'free' check (plan in ('free', 'pro')),
  -- The provider's subscription status (active, on_hold, cancelled, expired,
  -- failed, ...), or 'founding' for an account comped at launch.
  status text not null default 'none',
  provider text,
  provider_customer_id text,
  provider_subscription_id text unique,
  product_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  updated_at timestamptz not null default now()
);

create index if not exists billing_account_customer_idx on billing_account (provider_customer_id);

-- Webhook ids already handled. Providers retry deliveries, so the same event
-- can arrive more than once; this makes handling it twice a no-op.
create table if not exists billing_webhook_event (
  webhook_id text primary key,
  event_type text not null,
  received_at timestamptz not null default now()
);

-- Founding members: everyone who signed up before paid plans existed keeps an
-- unlimited Pro account, so turning billing on never blocks a write for the
-- people who were here first. Runs once (the migration ledger), and the
-- conflict guard keeps it from touching a row a webhook already wrote.
insert into billing_account (user_id, plan, status)
select id, 'pro', 'founding' from app_user
on conflict (user_id) do nothing;
