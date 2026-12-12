-- Graduated MCP Skills: procedural playbooks drafted by Hybrid Dream v2
-- (src/dream.ts + src/graduatedSkills.ts) from high-utility pattern clusters.
--
-- Skills start as `candidate` awaiting 1-click human approval via
-- `POST /v1/graduated-skills/:id/approve`. Only `active` skills are projected
-- into private per-workspace MCP skills (SEP-2640).
--
-- owner_id is stored as text ('' for unscoped/local dev, space UUID string for
-- scoped tenants) matching topic_brief_cache (042_living_memory.sql).

create table if not exists graduated_skill (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  slug text not null,
  title text not null,
  description text not null,
  body_markdown text not null,
  source_node_ids text[] not null default '{}',
  status text not null check (status in ('candidate', 'active', 'archived', 'needs_review')) default 'candidate',
  helped_evidence_count int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, slug)
);

create index if not exists graduated_skill_owner_status_idx
  on graduated_skill (owner_id, status, updated_at desc);

alter table graduated_skill enable row level security;

-- Defense-in-depth: block Supabase Data API roles directly when present.
-- Safe no-op on vanilla local/CI Postgres where these roles do not exist.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table graduated_skill from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table graduated_skill from authenticated';
  end if;
end $$;
