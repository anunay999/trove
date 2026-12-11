-- Enable Row-Level Security on every table in public as defense-in-depth.
--
-- Migration 024 already revoked all grants from Supabase's `anon` and
-- `authenticated` roles. Enabling RLS with no permissive policies enforces
-- default-deny for any Data API role and clears Supabase's RLS Security
-- Advisor warnings across all tables, while Trove's direct `postgres`
-- connection (BYPASSRLS) continues unchanged with zero overhead.
do $$
declare
  tbl record;
begin
  for tbl in
    select schemaname, tablename
    from pg_tables
    where schemaname = 'public'
  loop
    execute format('alter table %I.%I enable row level security', tbl.schemaname, tbl.tablename);
  end loop;
end $$;
