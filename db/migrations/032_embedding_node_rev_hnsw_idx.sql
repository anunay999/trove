-- Dedicated partial HNSW index for node_revision vectors (~1.5k-10k rows),
-- isolating semantic node search from the 100x larger text_chunk vector pool
-- so multi-tenant iterative HNSW scans never hit max_scan_tuples prematurely.
do $$
declare
  col_type text;
  opclass text;
begin
  select format_type(atttypid, null)
    into col_type
    from pg_attribute
   where attrelid = 'embedding'::regclass
     and attname = 'embedding';

  if col_type is null then
    return;
  end if;

  opclass := case when col_type like 'halfvec%' then 'halfvec_cosine_ops' else 'vector_cosine_ops' end;

  if to_regclass('embedding_node_rev_hnsw_idx') is null then
    execute format(
      'create index embedding_node_rev_hnsw_idx on embedding using hnsw (embedding %s) where owner_table = ''node_revision''',
      opclass
    );
  end if;
end $$;
