-- Ensure GIN index exists on node.metadata for JSONB containment (@>) filtering.
-- Fresh databases bootstrapped from db/schema.sql already create this index;
-- `if not exists` makes this migration a safe no-op there while backfilling
-- databases upgraded from older snapshots.
create index if not exists node_metadata_gin_idx on node using gin (metadata);
