#!/bin/sh
# #923 Solo: assemble the FreeSWITCH config = the dev config (infra/freeswitch/conf) + the Solo overrides
# then substitute IPs and secrets from env into /etc/freeswitch, which is a tmpfs (secrets never reach disk)
set -eu
umask 077

require() { # require <name> <value> <pattern>
  if [ -z "$2" ]; then
    echo "$1 is required" >&2
    exit 64
  fi
  if ! printf '%s' "$2" | grep -Eq "$3"; then
    echo "$1 has an invalid format" >&2
    exit 64
  fi
}
require SOLO_VOICE_IP "${SOLO_VOICE_IP:-}" '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'
require SOLO_APP_IP "${SOLO_APP_IP:-}" '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'
require TELEPHONY_NODE_ID "${TELEPHONY_NODE_ID:-}" '^[A-Za-z0-9_.-]{1,128}$'
require FREESWITCH_ESL_PASSWORD "${FREESWITCH_ESL_PASSWORD:-}" '^[A-Za-z0-9]{16,}$'
require FREESWITCH_DIRECTORY_PASSWORD "${FREESWITCH_DIRECTORY_PASSWORD:-}" '^[A-Za-z0-9]{16,}$'
if [ -n "${SOLO_TURN_RELAY_IP:-}" ]; then
  require SOLO_TURN_RELAY_IP "$SOLO_TURN_RELAY_IP" '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'
fi

cp -R /solo-freeswitch/base/. /etc/freeswitch/
cp -R /solo-freeswitch/overrides/. /etc/freeswitch/
mkdir -p /etc/freeswitch/tls
# sed and fs_cli read the passwords from files on the same tmpfs, not from arguments that ps on the VM would show
secrets=/etc/freeswitch/.secrets.sed
cat >"$secrets" <<EOF
s/__FREESWITCH_ESL_PASSWORD__/${FREESWITCH_ESL_PASSWORD}/g
s/__FREESWITCH_DIRECTORY_PASSWORD__/${FREESWITCH_DIRECTORY_PASSWORD}/g
EOF
for file in $(find /etc/freeswitch -name '*.xml'); do
  # no TURN relay configured: drop the ACL line that would name it
  if [ -z "${SOLO_TURN_RELAY_IP:-}" ]; then sed -i '/__SOLO_TURN_RELAY_IP__/d' "$file"; fi
  sed -i \
    -e "s/__SOLO_TURN_RELAY_IP__/${SOLO_TURN_RELAY_IP:-}/g" \
    -e "s/__SOLO_VOICE_IP__/${SOLO_VOICE_IP}/g" \
    -e "s/__SOLO_APP_IP__/${SOLO_APP_IP}/g" \
    -e "s/__TELEPHONY_NODE_ID__/${TELEPHONY_NODE_ID}/g" \
    -f "$secrets" \
    "$file"
done
rm -f "$secrets"
# the compose healthcheck runs fs_cli with HOME=/etc/freeswitch
cat >/etc/freeswitch/.fs_cli_conf <<EOF
[default]
host => 127.0.0.1
port => 8021
password => ${FREESWITCH_ESL_PASSWORD}
EOF
if grep -rqE '__(SOLO|TELEPHONY|FREESWITCH)_[A-Z_]*__' /etc/freeswitch; then
  echo "config still contains placeholders that were not substituted" >&2
  exit 64
fi
unset FREESWITCH_ESL_PASSWORD FREESWITCH_DIRECTORY_PASSWORD

# the config containing secrets is written with umask 077, while the recording files that FreeSWITCH (root) creates
# must be readable by Telephony (uid 10001) over NFS — other users on the VM cannot get in because the directory on the host is 0770
umask 022
exec /docker-entrypoint.sh
