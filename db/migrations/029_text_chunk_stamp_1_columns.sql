-- The model and content sha a chunk was last embedded with, so refresh_embeddings finds its backlog through an index instead of anti-joining every chunk.
-- Nullable with no default: metadata-only, no rewrite; refresh_embeddings stamps existing rows in batches.
alter table text_chunk add column if not exists embedded_model text;
alter table text_chunk add column if not exists embedded_sha256 text;
