-- trove:no-transaction
create index concurrently if not exists text_unit_search_tsv_idx on text_unit using gin (search_tsv);
