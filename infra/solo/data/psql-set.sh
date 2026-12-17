#!/bin/sh
# Print a psql \set line for a secret in solo.env, to be piped into psql in front of the SQL that uses it.
# `psql -v name=<secret>` would show the secret to everyone who can run ps on the VM; stdin does not
#
#   SOLO_ENV=/path/solo.env sh psql-set.sh <psql variable> <name in solo.env>
set -eu

: "${SOLO_ENV:?SOLO_ENV is required}"
[ "$#" -eq 2 ] || { echo "usage: psql-set.sh <psql variable> <name in solo.env>" >&2; exit 64; }

# psql reads \ and ' specially inside a single-quoted \set value
value="$(sed -n "s/^$2=//p" "$SOLO_ENV" | tail -1 | sed -e 's/\\/\\\\/g' -e "s/'/''/g")"
[ -n "$value" ] || { echo "$2 is missing in solo.env" >&2; exit 64; }
# printf is a shell builtin: the value is not an argument of any process
printf "\\\\set %s '%s'\n" "$1" "$value"
