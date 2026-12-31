\pset format unaligned
\pset tuples_only on
CREATE FUNCTION probe(what text, n int) RETURNS text LANGUAGE plpgsql AS $$
DECLARE a pg_lsn; b pg_lsn; r uuid;
BEGIN
  a := pg_current_wal_insert_lsn();
  FOR r IN SELECT id FROM travel_plan_documents ORDER BY id LIMIT n LOOP
    UPDATE travel_plan_documents SET document = document || '{"title":"Нова назва"}', version = version + 1, updated_at = now() WHERE id = r;
  END LOOP;
  b := pg_current_wal_insert_lsn();
  RETURN what || ': WAL на операцію ' || round(pg_wal_lsn_diff(b, a) / n) || ' байт';
END $$;
CREATE FUNCTION fill(l int) RETURNS void LANGUAGE sql AS $$
  TRUNCATE travel_plan_documents;
  INSERT INTO travel_plan_documents (id, document, locations) SELECT gen_random_uuid(), '{"title":"x","currency":"USD","is_public":false,"description":"Опис"}',
    (SELECT jsonb_agg(jsonb_build_object('id', gen_random_uuid(), 'name', 'Місце ' || n, 'visit_order', n, 'version', 1, 'notes', md5(n::text || p))) FROM generate_series(1, l) n) FROM generate_series(1, 200) p;
$$;
ALTER TABLE travel_plan_documents SET (fillfactor = 50, autovacuum_enabled = off);
SELECT fill(500); SELECT probe('з індексом updated_at, fillfactor 50', 100);
SELECT pg_stat_force_next_flush(); SELECT 'HOT: ' || n_tup_hot_upd || ' з ' || n_tup_upd FROM pg_stat_user_tables WHERE relname = 'travel_plan_documents';
DROP INDEX idx_documents_updated;
SELECT fill(500); SELECT probe('без індексу, fillfactor 50', 100);
SELECT pg_stat_force_next_flush(); SELECT 'HOT: ' || n_tup_hot_upd || ' з ' || n_tup_upd FROM pg_stat_user_tables WHERE relname = 'travel_plan_documents';
DROP INDEX idx_documents_location_ids;
CREATE INDEX idx_documents_updated ON travel_plan_documents (updated_at DESC);
SELECT fill(500); SELECT probe('без GIN, з індексом updated_at', 100);
