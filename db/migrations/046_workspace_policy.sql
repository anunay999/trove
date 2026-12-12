-- Living Workspace Policy: per-space JSON policy and dream-discovered proposals
-- (src/workspacePolicy.ts, src/routes/policy.ts).
--
-- owner_id is stored as text ('' for unscoped/self-hosted mode, space UUID
-- string for scoped callers) so both modes work identically to topic_brief_cache.

create table if not exists space_policy (
  owner_id text primary key,
  policy jsonb not null default '{}'::jsonb,
  proposals jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

alter table space_policy enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table space_policy from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table space_policy from authenticated';
  end if;
end $$;
