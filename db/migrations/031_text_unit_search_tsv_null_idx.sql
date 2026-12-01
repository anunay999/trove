-- trove:no-transaction
create index concurrently if not exists text_unit_search_tsv_null_idx on text_unit (id) where search_tsv is null;
