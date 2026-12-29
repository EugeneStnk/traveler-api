-- Окремий користувач, від імені якого репліка читає зміни
CREATE ROLE repuser WITH LOGIN REPLICATION PASSWORD 'rep_pass';
GRANT USAGE ON SCHEMA public TO repuser;
-- SELECT потрібен для початкового копіювання таблиць
GRANT SELECT ON ALL TABLES IN SCHEMA public TO repuser;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO repuser;
