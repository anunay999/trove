-- trove:no-transaction
create index concurrently if not exists graph_job_claimable_idx on graph_job (priority desc, created_at) where status = 'pending';
