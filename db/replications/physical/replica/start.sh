#!/usr/bin/env bash
# Перший запуск: копія всього сервера db замість initdb і міграцій
set -euo pipefail

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  # --write-recovery-conf створює standby.signal і primary_conninfo
  PGPASSWORD="$REPLICATION_PASSWORD" pg_basebackup \
    --dbname="host=db port=5432 user=$REPLICATION_USER application_name=$REPLICA_NAME" \
    --pgdata="$PGDATA" --slot="$REPLICA_NAME" --wal-method=stream \
    --checkpoint=fast --write-recovery-conf
fi

exec docker-entrypoint.sh "$@"
