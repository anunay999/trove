-- trove:no-transaction
-- The model a chunk's current content is embedded under, or null; pgStore's chunk backlog queries match this expression exactly.
create index concurrently if not exists text_chunk_embedded_under_idx
  on text_chunk ((case when embedded_sha256 = content_sha256 then embedded_model end));
