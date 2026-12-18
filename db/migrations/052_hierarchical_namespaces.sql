-- Hierarchical Namespaces (/tenant/product/user) + validated auto-provisioning
-- + ordered ancestor read-chains + optional ancestor-read on space-pinned keys.
--
-- Extends migration 050_admin_orgs_and_graph_spaces.sql additively so all
-- existing 2-level <org>/<graph> spaces, Clerk workspaces, and pinned keys
-- continue working without disruption.
--
-- 100% idempotent and boot-safe on both fresh and existing databases.
-- No new tables are created; tenant, space, and user_api_key already have RLS
-- enabled (040_enable_rls.sql) and anon/authenticated grants revoked (024).

set local lock_timeout = '5s';

-- 1. Hierarchical parent link and canonical namespace path on space.
alter table space
  add column if not exists parent_space_id uuid references space(id) on delete cascade,
  add column if not exists namespace_path text;

create unique index if not exists space_namespace_path_key
  on space (namespace_path)
  where namespace_path is not null;

create index if not exists space_parent_idx
  on space (parent_space_id)
  where parent_space_id is not null;

create index if not exists space_namespace_path_prefix_idx
  on space (namespace_path text_pattern_ops)
  where namespace_path is not null;

-- Backfill existing 2-level graph spaces safely.
update space s
   set namespace_path = '/' || t.slug || '/' || s.slug || '/'
  from tenant t
 where s.tenant_id = t.id
   and s.kind = 'graph'
   and t.slug is not null
   and s.slug is not null
   and s.namespace_path is null;

-- 2. Organization-level namespace schema (validated auto-provisioning & policy inheritance).
alter table tenant
  add column if not exists namespace_schema jsonb;

-- 3. Optional default ancestor read-chain opt-in for space-pinned API keys.
alter table user_api_key
  add column if not exists read_ancestors boolean not null default false;
