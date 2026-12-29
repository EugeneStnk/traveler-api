#!/usr/bin/env bash
# Останній крок ініціалізації. Параметр почне діяти після перезапуску сервера:
# якби його задати раніше, скрипти чекали б на репліку, якої ще немає.
set -euo pipefail

if [ -n "${SYNCHRONOUS_STANDBY_NAMES:-}" ]; then
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
\getenv names SYNCHRONOUS_STANDBY_NAMES
ALTER SYSTEM SET synchronous_standby_names = :'names';
SQL
fi
