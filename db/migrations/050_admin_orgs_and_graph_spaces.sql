-- Admin-managed organizations (tenants), isolated named graph spaces, and
-- space-pinned API keys (show-once, hashed-only, no Clerk/app_user required).
--
-- Extends migration 025_tenants_and_spaces.sql and 004_users_and_api_keys.sql
-- additively so Clerk-managed orgs, personal spaces, and admin-managed
-- org -> isolated graph hierarchies coexist cleanly.
--
-- 100% idempotent and boot-safe on both fresh and existing databases.
-- No new tables are created; tenant, space, and user_api_key already have RLS
-- enabled (040_enable_rls.sql) and anon/authenticated grants revoked (024).

set local lock_timeout = '5s';

-- 1. Organizations (tenant): add external slug, metadata, and active/suspended status.
alter table tenant
  add column if not exists slug text,
  add column if not exists metadata jsonb not null default '{}'::jsonb,
  add column if not exists status text not null default 'active';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.tenant'::regclass
      and conname = 'tenant_status_check'
  ) then
    alter table tenant
      add constraint tenant_status_check
      check (status in ('active', 'suspended'));
  end if;
end $$;

create unique index if not exists tenant_slug_key
  on tenant (slug)
  where slug is not null;

-- 2. Isolated graph spaces (space): allow kind = 'graph', add slug/name/metadata/status.
do $$
declare
  r record;
begin
  for r in
    select c.conname
    from pg_constraint c
    join pg_attribute a
      on a.attrelid = c.conrelid
     and a.attnum = any(c.conkey)
    where c.conrelid = 'public.space'::regclass
      and c.contype = 'c'
      and a.attname = 'kind'
      and pg_get_constraintdef(c.oid) not like '%''graph''%'
  loop
    execute format('alter table public.space drop constraint %I', r.conname);
  end loop;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.space'::regclass
      and conname = 'space_kind_check'
  ) then
    alter table public.space
      add constraint space_kind_check
      check (kind in ('private', 'shared', 'graph'));
  end if;
end $$;

alter table space
  add column if not exists slug text,
  add column if not exists name text,
  add column if not exists metadata jsonb not null default '{}'::jsonb,
  add column if not exists status text not null default 'active';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.space'::regclass
      and conname = 'space_status_check'
  ) then
    alter table space
      add constraint space_status_check
      check (status in ('active', 'suspended'));
  end if;
end $$;

create unique index if not exists space_tenant_slug_key
  on space (tenant_id, slug)
  where slug is not null;

create index if not exists space_tenant_kind_idx
  on space (tenant_id, kind);

-- 3. Space-pinned API keys (user_api_key): allow user_id IS NULL when pinned to space_id.
alter table user_api_key
  alter column user_id drop not null;

alter table user_api_key
  add column if not exists tenant_id uuid references tenant(id) on delete cascade,
  add column if not exists space_id uuid references space(id) on delete cascade;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.user_api_key'::regclass
      and conname = 'user_api_key_owner_check'
  ) then
    alter table user_api_key
      add constraint user_api_key_owner_check
      check (user_id is not null or space_id is not null);
  end if;
end $$;

create index if not exists user_api_key_space_idx
  on user_api_key (space_id)
  where space_id is not null;

create index if not exists user_api_key_tenant_idx
  on user_api_key (tenant_id)
  where tenant_id is not null;
