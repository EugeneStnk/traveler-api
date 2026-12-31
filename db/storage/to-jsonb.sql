-- Таблиці -> документи. Увесь файл виконується в одній транзакції після 002_jsonb_storage.sql.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM storage_info WHERE storage = 'jsonb') THEN
        RAISE EXCEPTION 'the storage is already jsonb';
    END IF;
END $$;

-- Читати можна, запис чекає до кінця перенесення
LOCK TABLE travel_plans, locations IN SHARE ROW EXCLUSIVE MODE;

DROP TRIGGER IF EXISTS storage_guard ON travel_plan_documents;
TRUNCATE travel_plan_documents;
INSERT INTO travel_plan_documents (id, version, updated_at, document, locations)
SELECT id, version, updated_at, document, locations FROM plans_as_documents;

-- Документи, розкладені назад у рядки, мають точно збігтися з таблицями
DO $$
DECLARE
    different bigint;
BEGIN
    SELECT count(*) INTO different FROM (
        (SELECT * FROM travel_plans EXCEPT ALL SELECT * FROM documents_as_plans)
        UNION ALL (SELECT * FROM documents_as_plans EXCEPT ALL SELECT * FROM travel_plans)
    ) AS d;
    IF different > 0 THEN
        RAISE EXCEPTION 'the plans differ after the migration: % rows', different;
    END IF;
    SELECT count(*) INTO different FROM (
        (SELECT * FROM locations EXCEPT ALL SELECT * FROM documents_as_locations)
        UNION ALL (SELECT * FROM documents_as_locations EXCEPT ALL SELECT * FROM locations)
    ) AS d;
    IF different > 0 THEN
        RAISE EXCEPTION 'the locations differ after the migration: % rows', different;
    END IF;
END $$;

CREATE OR REPLACE TRIGGER storage_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON travel_plans FOR EACH STATEMENT EXECUTE FUNCTION storage_guard();
CREATE OR REPLACE TRIGGER storage_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON locations FOR EACH STATEMENT EXECUTE FUNCTION storage_guard();

INSERT INTO storage_info (storage) VALUES ('jsonb')
ON CONFLICT (only_row) DO UPDATE SET storage = EXCLUDED.storage, changed_at = now();
ANALYZE travel_plan_documents;
