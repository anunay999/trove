-- Phase 2: Quota-guarded multimodal Layer 1 evidence (Cloudflare R2 + images/PDFs/audio/files).
--
-- Extends source_kind with binary media kinds, adds nullable object-storage
-- pointers on `source`, and adds live-configurable binary storage + monthly
-- media ingest quotas to `billing_plan` and `billing_monthly_usage`.
--
-- 100% idempotent. No new tables are introduced; existing tables already have
-- RLS enabled by migration 040_enable_rls.sql.

alter type source_kind add value if not exists 'image';
alter type source_kind add value if not exists 'pdf';
alter type source_kind add value if not exists 'audio';
alter type source_kind add value if not exists 'file';

alter table source
  add column if not exists storage_uri text,
  add column if not exists mime_type text,
  add column if not exists byte_size bigint;

create index if not exists source_owner_storage_idx
  on source (owner_id)
  where storage_uri is not null;

alter table billing_plan
  add column if not exists storage_bytes_limit bigint,
  add column if not exists max_file_bytes bigint,
  add column if not exists monthly_media_ingest_limit integer;

-- Free: 50 MB total media storage, 5 MB max single file, 15 media ingests/month.
update billing_plan
  set
    storage_bytes_limit = coalesce(storage_bytes_limit, 52428800),
    max_file_bytes = coalesce(max_file_bytes, 5242880),
    monthly_media_ingest_limit = coalesce(monthly_media_ingest_limit, 15)
  where id = 'free';

-- Pro: 500 MB total media storage, 15 MB max single file, 200 media ingests/month.
update billing_plan
  set
    storage_bytes_limit = coalesce(storage_bytes_limit, 524288000),
    max_file_bytes = coalesce(max_file_bytes, 15728640),
    monthly_media_ingest_limit = coalesce(monthly_media_ingest_limit, 200)
  where id = 'pro';

alter table billing_monthly_usage
  add column if not exists media_ingests integer not null default 0;
