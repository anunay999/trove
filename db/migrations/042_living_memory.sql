-- Living Memory: persistent cache for compiled Living Topic Briefs.
--
-- Briefs are keyed by (owner_id, node_id) and invalidated strictly by
-- source_fingerprint (SHA-256 of the hub + its 1-hop neighborhood, edges,
-- citations, and relevant lint findings). Zero background polling and $0 idle
-- cost: a brief recompiles only when read after its neighborhood changes.
--
-- owner_id is stored as text ('' for unscoped/operator reads, space UUID string
-- for scoped callers) so the composite primary key works uniformly for both.

create table if not exists topic_brief_cache (
  owner_id text not null default '',
  node_id uuid not null references node(id) on delete cascade,
  slug text not null,
  source_fingerprint text not null,
  markdown text not null,
  compiled_at timestamptz not null default now(),
  primary key (owner_id, node_id)
);

create index if not exists topic_brief_cache_owner_slug_idx
  on topic_brief_cache (owner_id, slug);

alter table topic_brief_cache enable row level security;
