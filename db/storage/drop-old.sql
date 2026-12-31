-- Видаляє копію, яка не використовується. Чинна копія і позначка лишаються.
DO $$
DECLARE
    current_storage text;
BEGIN
    SELECT storage INTO STRICT current_storage FROM storage_info;
    IF current_storage = 'jsonb' THEN
        DROP VIEW IF EXISTS plans_as_documents;
        DROP TABLE IF EXISTS locations, travel_plans;
    ELSE
        DROP VIEW IF EXISTS plans_as_documents, documents_as_plans, documents_as_locations;
        DROP TABLE IF EXISTS travel_plan_documents;
    END IF;
END $$;
