-- Окремий користувач, від імені якого репліка читає зміни
\getenv user REPLICATION_USER
\getenv password REPLICATION_PASSWORD
CREATE ROLE :"user" WITH LOGIN REPLICATION PASSWORD :'password';
GRANT USAGE ON SCHEMA public TO :"user";
-- SELECT потрібен для початкового копіювання таблиць
GRANT SELECT ON ALL TABLES IN SCHEMA public TO :"user";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO :"user";
