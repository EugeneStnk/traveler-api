-- Зберігання плану одним рядком з документами JSONB. Файл можна виконувати повторно:
-- його застосовують команди npm run storage перед перенесенням даних, а в Docker Compose ще й
-- перший запуск головної бази та її реплік. Порожні таблиці нічого не змінюють: без позначки
-- в storage_info чинним є реляційний спосіб.

-- Який спосіб зберігання чинний. Немає таблиці - реляційний
CREATE TABLE IF NOT EXISTS storage_info (
    only_row   boolean PRIMARY KEY DEFAULT true CHECK (only_row),
    storage    text NOT NULL CHECK (storage IN ('relational', 'jsonb')),
    changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS travel_plan_documents (
    id           uuid PRIMARY KEY,
    version      integer NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    document     jsonb NOT NULL,                   -- поля плану
    locations    jsonb NOT NULL DEFAULT '[]',      -- масив локацій за зростанням visit_order
    location_ids uuid[] NOT NULL DEFAULT '{}',     -- id з масиву в тому ж порядку, заповнює тригер

    CONSTRAINT check_title CHECK (
        jsonb_typeof(document -> 'title') IS NOT DISTINCT FROM 'string'
        AND length(trim(document ->> 'title')) BETWEEN 1 AND 200),
    CONSTRAINT check_currency CHECK (length(document ->> 'currency') = 3),
    CONSTRAINT check_is_public CHECK (jsonb_typeof(document -> 'is_public') IN ('boolean', 'null')),
    -- Дати зберігаються як YYYY-MM-DD, тому їх можна порівнювати як рядки
    CONSTRAINT check_dates CHECK (document ->> 'end_date' >= document ->> 'start_date' COLLATE "C"),
    CONSTRAINT check_budget CHECK ((document ->> 'budget')::numeric BETWEEN 0 AND 99999999.99)
);

CREATE INDEX IF NOT EXISTS idx_documents_updated ON travel_plan_documents (updated_at DESC);
-- PUT і DELETE /locations/:id знають лише id локації
CREATE INDEX IF NOT EXISTS idx_documents_location_ids ON travel_plan_documents USING gin (location_ids)
    WITH (fastupdate = off); -- інакше пошук щоразу читав би список ще не доданих записів

-- Правила для локацій. Не CHECK, а тригер: CHECK перевіряється за кожної зміни рядка і
-- читав би весь масив навіть тоді, коли змінюють лише назву плану
CREATE OR REPLACE FUNCTION check_plan_locations() RETURNS trigger AS $$
DECLARE
    ids uuid[];
    ordered boolean;
BEGIN
    IF jsonb_typeof(NEW.locations) <> 'array' OR NEW.locations @? '$[*] ? (
        !exists(@.name) || @.name.type() != "string" || @.name like_regex "^ *$"
        || !exists(@.version) || @.version.type() != "number" || @.version < 1
        || @.latitude < -90 || @.latitude > 90 || @.longitude < -180 || @.longitude > 180
        || @.budget < 0 || @.budget > 99999999.99)' THEN
        RAISE EXCEPTION 'plan %: wrong location', NEW.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'check_locations';
    END IF;
    IF NEW.locations @? '$[*] ? (@.departure_date < @.arrival_date)' THEN
        RAISE EXCEPTION 'plan %: departure before arrival', NEW.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'check_location_dates';
    END IF;

    -- Номери зростають, отже вони різні
    SELECT coalesce(array_agg(id ORDER BY n), '{}'),
           coalesce(bool_and(visit_order > previous AND name_length <= 200), true)
    INTO ids, ordered
    FROM (
        SELECT n, (l ->> 'id')::uuid AS id, length(l ->> 'name') AS name_length, coalesce((l ->> 'visit_order')::int, 0) AS visit_order,
               lag((l ->> 'visit_order')::int, 1, 0) OVER (ORDER BY n) AS previous
        FROM jsonb_array_elements(NEW.locations) WITH ORDINALITY AS e (l, n)
    ) AS list;
    IF NOT ordered OR array_position(ids, NULL) IS NOT NULL THEN
        RAISE EXCEPTION 'plan %: wrong visit_order, id or length of the name of a location', NEW.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'check_location_order';
    END IF;
    -- Без зайвого присвоєння: якщо колонка не змінилася, індекс GIN оновлювати не потрібно
    IF NEW.location_ids IS DISTINCT FROM ids THEN
        NEW.location_ids := ids;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER check_plan_locations
    BEFORE INSERT OR UPDATE OF locations, location_ids ON travel_plan_documents
    FOR EACH ROW EXECUTE FUNCTION check_plan_locations();

-- Стоїть на копії, яка не використовується: змінити її помилково не можна
CREATE OR REPLACE FUNCTION storage_guard() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'the table % is an old copy, the storage has been changed', TG_TABLE_NAME
        USING ERRCODE = 'TS001';
END;
$$ LANGUAGE plpgsql;

-- Документи як рядки таблиць: перенесення назад і звірка
CREATE OR REPLACE VIEW documents_as_plans AS
SELECT id,
       (document ->> 'title')::varchar(200) AS title,
       document ->> 'description' AS description,
       (document ->> 'start_date')::date AS start_date,
       (document ->> 'end_date')::date AS end_date,
       (document ->> 'budget')::numeric(10,2) AS budget,
       (document ->> 'currency')::varchar(3) AS currency,
       (document ->> 'is_public')::boolean AS is_public,
       version,
       (document ->> 'created_at')::timestamptz AS created_at,
       updated_at
FROM travel_plan_documents;

CREATE OR REPLACE VIEW documents_as_locations AS
SELECT (l ->> 'id')::uuid AS id,
       d.id AS travel_plan_id,
       (l ->> 'name')::varchar(200) AS name,
       l ->> 'address' AS address,
       (l ->> 'latitude')::numeric(10,6) AS latitude,
       (l ->> 'longitude')::numeric(11,6) AS longitude,
       (l ->> 'visit_order')::integer AS visit_order,
       (l ->> 'arrival_date')::timestamptz AS arrival_date,
       (l ->> 'departure_date')::timestamptz AS departure_date,
       (l ->> 'budget')::numeric(10,2) AS budget,
       l ->> 'notes' AS notes,
       (l ->> 'version')::integer AS version,
       (l ->> 'created_at')::timestamptz AS created_at
FROM travel_plan_documents d, jsonb_array_elements(d.locations) AS l;

-- Рядки таблиць як документи: перенесення в JSONB і звірка
CREATE OR REPLACE VIEW plans_as_documents AS
SELECT p.id, p.version, p.updated_at,
       jsonb_build_object(
           'title', p.title, 'description', p.description,
           'start_date', p.start_date, 'end_date', p.end_date,
           'budget', p.budget, 'currency', p.currency, 'is_public', p.is_public,
           'created_at', to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
       ) AS document,
       coalesce(l.list, '[]') AS locations
FROM travel_plans p
LEFT JOIN (
    SELECT travel_plan_id, jsonb_agg(jsonb_build_object(
        'id', id, 'name', name, 'address', address,
        'latitude', latitude, 'longitude', longitude, 'visit_order', visit_order,
        'arrival_date', to_char(arrival_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'departure_date', to_char(departure_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'budget', budget, 'notes', notes, 'version', version,
        'created_at', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ) ORDER BY visit_order) AS list
    FROM locations GROUP BY travel_plan_id
) AS l ON l.travel_plan_id = p.id;
