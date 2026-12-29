#!/usr/bin/env bash
set -euo pipefail
until pg_isready -h db -p 5432 -U "$POSTGRES_USER"; do
  echo "Waiting for the publisher..."
  sleep 2
done
