-- trove:no-transaction
create index concurrently if not exists graph_job_throttle_idx on graph_job (kind, dedupe_key, finished_at desc) where status = 'succeeded' and dedupe_key is not null;
