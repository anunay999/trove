-- Open graph_job.kind to any non-empty registered job kind (see JobRegistry in src/jobs.ts).
-- Idempotently drops any existing CHECK constraint targeting graph_job.kind regardless of
-- auto-generated constraint name, then keeps kind non-null and non-empty.
do $$
declare
  constraint_rec record;
  kind_attnum smallint;
begin
  select attnum
    into kind_attnum
    from pg_attribute
   where attrelid = 'graph_job'::regclass
     and attname = 'kind'
     and not attisdropped;

  if kind_attnum is not null then
    for constraint_rec in
      select c.conname
        from pg_constraint c
       where c.conrelid = 'graph_job'::regclass
         and c.contype = 'c'
         and c.conkey = array[kind_attnum]
    loop
      execute format('alter table graph_job drop constraint if exists %I', constraint_rec.conname);
    end loop;
  end if;
end $$;

alter table graph_job
  alter column kind set not null,
  add constraint graph_job_kind_nonempty_check check (length(trim(kind)) > 0);
