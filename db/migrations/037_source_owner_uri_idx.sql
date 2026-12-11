-- trove:no-transaction
create index concurrently if not exists source_owner_uri_idx on source (owner_id, uri) where uri is not null;
