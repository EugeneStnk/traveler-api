#!/bin/sh
# Готує сервери PostgreSQL ($SERVERS) до моніторингу. Повторний запуск нічого не псує.
# Роль бачить статистику сервера (pg_monitor), але не дані таблиць.
set -eu

for server in $SERVERS; do
  tries=0
  until pg_isready -q -h "$server"; do
    tries=$((tries + 1))
    if [ "$tries" -ge 90 ]; then echo "$server does not answer" >&2; exit 1; fi
    sleep 1
  done
  # Фізична репліка отримує роль від головної бази, але pg_hba.conf у кожного сервера свій
  psql -X -q -v ON_ERROR_STOP=1 -h "$server" -d "$PGDATABASE" <<'SQL'
\getenv user MONITORING_DB_USER
\getenv password MONITORING_DB_PASSWORD
SELECT NOT pg_is_in_recovery() AS writable \gset
\if :writable
  SELECT format('CREATE ROLE %I', :'user')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'user') \gexec
  -- Чужу роль, наприклад адміністратора, змінювати не можна
  SELECT rolsuper OR rolreplication AS wrong FROM pg_roles WHERE rolname = :'user' \gset
  \if :wrong
    DO $$ BEGIN RAISE 'MONITORING_DB_USER must be a separate role'; END $$;
  \endif
  SET password_encryption = 'scram-sha-256';
  ALTER ROLE :"user" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
    CONNECTION LIMIT 5 PASSWORD :'password';
  GRANT pg_monitor TO :"user";
\endif

-- Правила лабораторних 4 і 6 відхиляють усіх, кого немає у списку, тому додаємо рядок
SELECT NOT EXISTS (SELECT 1 FROM pg_hba_file_rules WHERE :'user' = ANY (user_name)) AS missing \gset
\if :missing
  SELECT format('COPY (SELECT %L) TO PROGRAM %L',
    format('host    %s    %s    samenet    scram-sha-256', quote_ident(current_database()), quote_ident(:'user')),
    'cat >> "$PGDATA/pg_hba.conf"') \gexec
  SELECT pg_reload_conf() \g /dev/null
\endif
SQL
  echo "$server: ready"
done
