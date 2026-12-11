-- trove:no-transaction
create index concurrently if not exists graph_event_owner_created_idx on graph_event (owner_id, created_at desc, id desc);
