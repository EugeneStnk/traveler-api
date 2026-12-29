#!/usr/bin/env bash
# Образ postgres виконує цей файл один раз, коли том з даними порожній:
# спочатку таблиці, потім налаштування реплікації для цієї ролі сервера.
set -euo pipefail

for file in /docker-entrypoint-migrations/* /docker-entrypoint-replications/*; do
  echo "Applying $file"
  case "$file" in
    *.sql) psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f "$file" ;;
    *.sh) bash "$file" ;;
  esac
done
