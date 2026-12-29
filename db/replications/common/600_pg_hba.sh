#!/usr/bin/env bash
# Замінює стандартний pg_hba.conf образу, який дозволяє вхід будь-кому з будь-якої
# адреси до будь-якої бази. Усе, чого тут немає, сервер відхиляє.
set -euo pipefail

cat > "$PGDATA/pg_hba.conf" <<EOF
# TYPE  DATABASE       USER                 ADDRESS    METHOD
# Лише всередині контейнера: psql через docker compose exec
local   all            all                             trust
# Мережі Docker, до яких підключено контейнер, і тільки з паролем
host    $POSTGRES_DB   $POSTGRES_USER       samenet    scram-sha-256
# Логічна реплікація читає конкретну базу, фізична - журнал усього сервера
host    $POSTGRES_DB   $REPLICATION_USER    samenet    scram-sha-256
host    replication    $REPLICATION_USER    samenet    scram-sha-256
EOF
