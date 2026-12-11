-- trove:no-transaction
create index concurrently if not exists source_owner_created_idx on source (owner_id, created_at desc);
