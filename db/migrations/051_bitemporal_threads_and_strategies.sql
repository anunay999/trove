-- Bi-temporal foundation fields on source, node, and node_revision plus
-- append-only thread_event buffer and strategy_watermark cursors for async
-- memory extraction and cross-summary consolidation (Phase 1 core).
--
-- 100% idempotent and boot-safe on both fresh and existing databases.
-- New tables enable RLS and revoke anon/authenticated grants matching
-- 046_workspace_policy.sql and 048_graduated_skills.sql.

set local lock_timeout = '5s';

-- 1. Source world-time (occurred_at): decouples when a trace/document happened
--    from when it was ingested (created_at).
alter table source
  add column if not exists occurred_at timestamptz;

create index if not exists source_owner_occurred_idx
  on source (owner_id, coalesce(occurred_at, created_at) desc);

-- 2. Node bi-temporal intervals, consolidation timestamp, and optional TTL.
alter table node
  add column if not exists valid_from timestamptz,
  add column if not exists valid_until timestamptz,
  add column if not exists event_time timestamptz,
  add column if not exists consolidated_at timestamptz,
  add column if not exists expires_at timestamptz;

create index if not exists node_expires_at_idx
  on node (expires_at)
  where expires_at is not null and deleted_at is null;

-- 3. Node revision change_reason: lets maintenance/consolidation revisions
--    (`consolidation:*`) avoid silently reviving superseded facts.
alter table node_revision
  add column if not exists change_reason text;

-- 4. Append-only thread/session event buffer for live traces and turns.
create table if not exists thread_event (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references space(id) on delete cascade,
  session_id text not null,
  seq bigint generated always as identity,
  actor_id text,
  role text not null,
  content text not null,
  tool_name text,
  occurred_at timestamptz not null default now(),
  recorded_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  extracted_at timestamptz
);

create index if not exists thread_event_owner_session_seq_idx
  on thread_event (owner_id, session_id, seq);

create index if not exists thread_event_unextracted_idx
  on thread_event (owner_id, session_id, seq)
  where extracted_at is null;

-- 5. Per-(owner, strategy, session) extraction and consolidation watermarks.
--    owner_id is stored as text ('' for unscoped/self-hosted mode, space UUID
--    string for scoped callers), matching space_policy and graduated_skill.
create table if not exists strategy_watermark (
  owner_id text not null,
  strategy_name text not null,
  session_id text not null default '',
  last_seq bigint not null default 0,
  last_digest text,
  last_run_at timestamptz not null default now(),
  primary key (owner_id, strategy_name, session_id)
);

alter table thread_event enable row level security;
alter table strategy_watermark enable row level security;

-- Defense-in-depth: block Supabase Data API roles directly when present.
-- Safe no-op on vanilla local/CI Postgres where these roles do not exist.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table thread_event from anon';
    execute 'revoke all on table strategy_watermark from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table thread_event from authenticated';
    execute 'revoke all on table strategy_watermark from authenticated';
  end if;
end $$;
