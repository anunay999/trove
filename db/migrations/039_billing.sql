-- Subscriptions, configurable plan limits, and monthly usage metering for the
-- hosted service (src/billing.ts, src/billingStore.ts, docs/billing.md).
--
-- Self-hosted instances never enforce these tables: with no payment provider
-- configured, every account is unlimited.

create table if not exists billing_plan (
  id text primary key check (id in ('free', 'pro')),
  name text not null,
  note_limit integer,
  import_bytes_limit bigint,
  monthly_recall_limit integer,
  price_usd_monthly integer not null default 0,
  price_usd_yearly integer not null default 0,
  updated_at timestamptz not null default now()
);

insert into billing_plan (
  id, name, note_limit, import_bytes_limit, monthly_recall_limit, price_usd_monthly, price_usd_yearly
)
values
  ('free', 'Free', 250, 5242880, 1000, 0, 0),
  ('pro', 'Pro', 5000, 262144000, 25000, 15, 144)
on conflict (id) do nothing;

create table if not exists billing_account (
  user_id uuid primary key references app_user(id) on delete cascade,
  plan text not null default 'free' check (plan in ('free', 'pro')),
  -- Provider subscription status (active, on_hold, cancelled, expired, failed,
  -- ...) or 'founding' for accounts comped before paid launch.
  status text not null default 'none',
  provider text,
  provider_customer_id text,
  provider_subscription_id text unique,
  product_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  -- Founding members hold Pro free until this date, then move to $10/month.
  founding_ends_at timestamptz,
  -- Sparse per-account limit overrides ({ noteLimit, importBytesLimit, monthlyRecallLimit }).
  limit_overrides jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists billing_account_customer_idx on billing_account (provider_customer_id);

-- Atomic monthly recall counters per owner space (period_ym = 'YYYY-MM' UTC).
create table if not exists billing_monthly_usage (
  owner_id uuid not null,
  period_ym text not null,
  recalls integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (owner_id, period_ym)
);

-- Webhook ids already handled. Providers retry deliveries, so the same event
-- can arrive more than once; this makes handling it twice a no-op.
create table if not exists billing_webhook_event (
  webhook_id text primary key,
  event_type text not null,
  received_at timestamptz not null default now()
);

-- Founding members: everyone who signed up before paid plans launched keeps
-- Pro free until 31 March 2027, then gets the $10/month founding rate.
insert into billing_account (user_id, plan, status, founding_ends_at)
select id, 'pro', 'founding', '2027-03-31T23:59:59Z'::timestamptz from app_user
on conflict (user_id) do nothing;
