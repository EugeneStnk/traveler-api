-- Документи -> таблиці, разом з усіма змінами, зробленими в режимі JSONB. Увесь файл
-- виконується в одній транзакції після 002_jsonb_storage.sql.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM storage_info WHERE storage = 'jsonb') THEN
        RAISE EXCEPTION 'the storage is already relational';
    END IF;
END $$;

-- Читати можна, запис чекає до кінця перенесення
LOCK TABLE travel_plan_documents IN SHARE ROW EXCLUSIVE MODE;

DROP TRIGGER IF EXISTS storage_guard ON travel_plans;
DROP TRIGGER IF EXISTS storage_guard ON locations;
TRUNCATE travel_plans, locations;
INSERT INTO travel_plans SELECT * FROM documents_as_plans;
INSERT INTO locations SELECT * FROM documents_as_locations;

-- Рядки, зібрані знову в документи, мають точно збігтися з джерелом
DO $$
DECLARE
    different bigint;
BEGIN
    SELECT count(*) INTO different
    FROM (SELECT id, version, updated_at, document, locations FROM travel_plan_documents) AS a
    FULL JOIN plans_as_documents AS b USING (id)
    WHERE (a.version, a.updated_at, a.document, a.locations)
        IS DISTINCT FROM (b.version, b.updated_at, b.document, b.locations);
    IF different > 0 THEN
        RAISE EXCEPTION 'the plans differ after the migration: % rows', different;
    END IF;
END $$;

CREATE OR REPLACE TRIGGER storage_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON travel_plan_documents FOR EACH STATEMENT EXECUTE FUNCTION storage_guard();

UPDATE storage_info SET storage = 'relational', changed_at = now();
ANALYZE travel_plans, locations;
