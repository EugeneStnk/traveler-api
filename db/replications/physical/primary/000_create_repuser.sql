-- Фізична реплікація передає журнал усього сервера, тому прав на таблиці не потрібно
\getenv user REPLICATION_USER
\getenv password REPLICATION_PASSWORD
CREATE ROLE :"user" WITH LOGIN REPLICATION PASSWORD :'password';
-- Слот не дає видалити журнал, якого репліка ще не отримала
SELECT pg_create_physical_replication_slot(name) FROM unnest(ARRAY['replica1', 'replica2']) AS name;
