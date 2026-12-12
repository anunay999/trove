-- Immutable Recall Receipts, Closed-Loop Outcome Feedback, and Write Idempotency.
--
-- Supports:
-- 1. `recall_receipt`: immutable snapshot of every recall (query, as_of, atom_ids,
--    revision_ids, edge_ids, scores, outcome_status) for 1-click `/graph?receipt=<id>`
--    causal replay and Then-vs-Now supersession inspection.
-- 2. `recall_outcome`: actor-scoped outcome feedback (`helped_node_ids`, `misled_node_ids`)
--    validated against `recall_receipt.atom_ids` (anti-gaming).
-- 3. `write_idempotency`: safe retry deduplication for `remember` / `ingest` / `connect` / `forget`.
-- 4. `node.helped_count` / `node.misled_count`: aggregate closed-loop utility counters
--    feeding the bounded Laplace utility prior in `recall.ts`.

create table if not exists recall_receipt (
  id text primary key,
  owner_id text not null,
  actor_id text,
  query text not null,
  as_of timestamptz not null default now(),
  scope text not null default 'mine',
  token_budget int,
  atom_ids text[] not null,
  revision_ids jsonb not null default '{}'::jsonb,
  edge_ids text[] not null default '{}',
  scores jsonb not null default '{}'::jsonb,
  outcome_status text not null default 'pending',
  created_at timestamptz not null default now()
);

create index if not exists recall_receipt_owner_created_idx
  on recall_receipt (owner_id, created_at desc);

create table if not exists recall_outcome (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  receipt_id text not null references recall_receipt(id) on delete cascade,
  actor_id text not null default 'anonymous',
  helped_node_ids text[] not null default '{}',
  misled_node_ids text[] not null default '{}',
  note text,
  created_at timestamptz not null default now(),
  unique (receipt_id, actor_id)
);

create index if not exists recall_outcome_owner_receipt_idx
  on recall_outcome (owner_id, receipt_id);

create table if not exists write_idempotency (
  owner_id text not null,
  operation text not null,
  idempotency_key text not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, operation, idempotency_key)
);

alter table node
  add column if not exists helped_count int not null default 0,
  add column if not exists misled_count int not null default 0;

-- Defense-in-depth RLS matching 040_enable_rls.sql: default-deny for anon/authenticated.
alter table recall_receipt enable row level security;
alter table recall_outcome enable row level security;
alter table write_idempotency enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on table recall_receipt, recall_outcome, write_idempotency from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on table recall_receipt, recall_outcome, write_idempotency from authenticated;
  end if;
end $$;
