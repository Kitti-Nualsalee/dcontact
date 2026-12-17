#!/bin/sh
# Stands in for the Prisma schema engine; used only through prisma-without-argv-secret.mjs
set -eu
: "${SOLO_PRISMA_DATABASE_URL:?run through prisma-without-argv-secret.mjs}"
: "${SOLO_PRISMA_SCHEMA_ENGINE:?run through prisma-without-argv-secret.mjs}"

if [ "${1:-}" = cli ]; then
  # The probe takes the URL as an argument. Skip it: the engine started next connects by itself and fails with
  # the same Prisma error when the database is unreachable. solo-uat.sh data has already created the database
  for argument in "$@"; do
    [ "$argument" != can-connect-to-database ] || exit 0
  done
  echo "prisma-schema-engine.sh: unsupported schema engine command" >&2
  exit 64
fi

DATABASE_URL="$SOLO_PRISMA_DATABASE_URL"
export DATABASE_URL
exec "$SOLO_PRISMA_SCHEMA_ENGINE" "$@"
