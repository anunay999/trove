-- Loops communications ledger & user notification preferences
-- (src/loops.ts, src/weeklyDigest.ts).
--
-- Tracks idempotent delivery of lifecycle emails (waitlist approval, first
-- sign-in welcome, Pro plan upgrade) and per-week engagement digests so server
-- or worker restarts never double-send. Safe to replay on boot.

alter table app_user
  add column if not exists welcome_email_sent_at timestamptz,
  add column if not exists digest_opt_out boolean not null default false;

-- Pre-existing active accounts already onboarded before communications launched;
-- stamp them once so deploying this migration does not send a retroactive
-- "first sign-in" email on their next dashboard load. Waitlisted accounts stay
-- NULL so they receive the welcome email after approval and first sign-in.
update app_user
  set welcome_email_sent_at = coalesce(approved_at, created_at)
  where status = 'active' and welcome_email_sent_at is null;

create table if not exists user_communication (
  idempotency_key text primary key,
  user_id uuid not null references app_user(id) on delete cascade,
  kind text not null,
  channel text not null default 'loops',
  recipient_email text not null,
  metadata jsonb not null default '{}'::jsonb,
  sent_at timestamptz not null default now()
);

create index if not exists user_communication_user_kind_idx
  on user_communication (user_id, kind, sent_at desc);

alter table user_communication enable row level security;
