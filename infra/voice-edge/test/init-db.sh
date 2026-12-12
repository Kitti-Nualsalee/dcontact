#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /voice-edge/schema.sql
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v kamailio_password="$KAMAILIO_DB_PASSWORD" -f /voice-edge/grant-kamailio.sql
# the Platform API role (#1194): applying it here checks the grant against the same PostgreSQL as Kamailio
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v platform_password=platform-test-only -f /voice-edge/grant-platform.sql
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /voice-edge/seed.sql
