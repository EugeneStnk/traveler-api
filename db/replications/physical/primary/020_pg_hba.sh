#!/usr/bin/env bash
set -euo pipefail
# Для реплікації потрібне окреме правило: "all" її не охоплює
echo "host replication repuser samenet scram-sha-256" >> "$PGDATA/pg_hba.conf"
