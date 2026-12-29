-- Фізична реплікація передає журнал усього сервера, тому прав на таблиці не потрібно
CREATE ROLE repuser WITH LOGIN REPLICATION PASSWORD 'rep_pass';
-- Слот не дає видалити журнал, якого репліка ще не отримала
SELECT pg_create_physical_replication_slot('replica1');
