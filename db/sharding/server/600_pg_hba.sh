#!/usr/bin/env bash
# Замінює стандартний pg_hba.conf образу. Усе, чого тут немає, сервер відхиляє.
cat > "$PGDATA/pg_hba.conf" <<CONF
# TYPE  DATABASE                       USER                    ADDRESS    METHOD
# Лише всередині контейнера: psql через docker compose exec
local   all                            all                                trust
# Інструменти (npm run shard:*)
host    all                            $POSTGRES_USER          samenet    scram-sha-256
# Застосунок і логічна реплікація: лише бази з даними та реєстр
host    "/^(db_[0-9a-f]|registry)$"    ${APP_DB_USER:?}        samenet    scram-sha-256
host    "/^(db_[0-9a-f]|registry)$"    ${REPLICATION_USER:?}   samenet    scram-sha-256
CONF
