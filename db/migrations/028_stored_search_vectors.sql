-- Stored full-text vectors so lexical search stops re-parsing every candidate row's text on each query.
-- Nullable, no default, no rewrite: triggers fill new writes, scripts/backfillSearchVectors.ts fills old rows, and search computes vectors until no row is null.
alter table text_unit add column if not exists search_tsv tsvector;
alter table node add column if not exists search_tsv tsvector;
alter table node_revision add column if not exists search_tsv tsvector;

-- Each expression is exactly the one its existing GIN expression index uses, so stored equals computed.
create or replace function text_unit_search_tsv() returns trigger language plpgsql as $$
begin
  new.search_tsv := to_tsvector('english', new.text);
  return new;
end $$;

create or replace function node_search_tsv() returns trigger language plpgsql as $$
begin
  new.search_tsv := to_tsvector('english', coalesce(new.title, '') || ' ' || coalesce(new.summary, ''));
  return new;
end $$;

create or replace function node_revision_search_tsv() returns trigger language plpgsql as $$
begin
  new.search_tsv := to_tsvector('english', coalesce(new.content, ''));
  return new;
end $$;

drop trigger if exists text_unit_search_tsv on text_unit;
create trigger text_unit_search_tsv
  before insert or update of text on text_unit
  for each row execute function text_unit_search_tsv();

drop trigger if exists node_search_tsv on node;
create trigger node_search_tsv
  before insert or update of title, summary on node
  for each row execute function node_search_tsv();

drop trigger if exists node_revision_search_tsv on node_revision;
create trigger node_revision_search_tsv
  before insert or update of content on node_revision
  for each row execute function node_revision_search_tsv();

-- Small tables and an all-null column, so these plain builds take milliseconds; text_unit builds concurrently in 029.
create index if not exists node_search_tsv_idx on node using gin (search_tsv) where deleted_at is null;
create index if not exists node_revision_search_tsv_idx on node_revision using gin (search_tsv);

-- Lets search ask "is the backfill done?" with an index probe; empty once it is (text_unit's is 030).
create index if not exists node_search_tsv_null_idx on node (id) where search_tsv is null;
create index if not exists node_revision_search_tsv_null_idx on node_revision (id) where search_tsv is null;
