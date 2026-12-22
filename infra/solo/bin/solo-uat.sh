#!/usr/bin/env bash
# #923: brings up the D-Contact Solo UAT on three VMs. Run from the operator machine at the repository root
#
#   bash infra/solo/bin/solo-uat.sh <init-env|build|data|app|voice|sim-carrier|sim-softphones|platform-operator|click-to-call|status> [--reset]
#
# First-time order: init-env → build → data → app → voice
#   init-env   create solo.env (all secrets) outside the repository once; never overwrites an existing file
#   build      ship the working tree source and build images on the app and voice VMs (no registry)
#   data       prepare the databases on the data VM and the voice edge tables (--reset = drop the Solo databases and recreate)
#   app        bring up the stack on the app VM, migrate, Demo seed (owner approved 19 Nov 2026)
#   voice      bring up nginx, Kamailio, FreeSWITCH on the voice VM
#   sim-carrier  #1126 simulated trunk provider: Asterisk on the data VM, trunk sim-carrier and its numbers
#   sim-softphones  #1126 auto-answer customer softphones 0810000004-0810000005 (baresip on the data VM)
#   platform-operator <username> <email>  #1194 a platform operator for the Platform Console (profile platform);
#              temporary password in platform-operators.env next to solo.env, password change and TOTP at the first login
#   click-to-call <status|on|off> [hours]  #1359 Voice Delivery Gate for D-Phone click-to-call to the sandbox numbers
#              (SIP_TEST_CUSTOMERS) of the tenant SOLO_VOICE_TENANT_ID; docs/solo-uat.md, section click-to-call
#   status     container status on both VMs
#
# Tunable through env: SOLO_ENV, SOLO_SSH_USER, SOLO_SIM_TRUNK_IP (used by init-env and data)
# Secrets are never printed: files go over scp and get chmod 600 on the target
# Secrets are never arguments of a process either (ps shows those to every account): use stdin, a file with mode 600,
# or the environment (`export X; docker run -e X`). scripts/solo-uat-secrets.test.mjs checks every command run here
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
SOLO_ENV="${SOLO_ENV:-$HOME/.config/dcontact-solo/solo.env}"
SSH_USER="${SOLO_SSH_USER:-osdadmin}"
REMOTE_ROOT=/opt/dcontact-solo
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

log() { printf '# %s\n' "$*"; }
fail() { printf 'solo-uat: %s\n' "$*" >&2; exit 1; }

env_value() {
  sed -n "s/^$1=//p" "$SOLO_ENV" | tail -1
}

remote() { # remote <ip> <command>
  ssh "${SSH_OPTS[@]}" "$SSH_USER@$1" "$2"
}

load_hosts() {
  [[ -r "$SOLO_ENV" ]] || fail "$SOLO_ENV is missing; run init-env first"
  VOICE_IP="$(env_value SOLO_VOICE_IP)"
  APP_IP="$(env_value SOLO_APP_IP)"
  DATA_IP="$(env_value SOLO_DATA_IP)"
  CONSOLE_HOST="$(env_value SOLO_CONSOLE_HOST)"
  WORKSPACE_HOST="$(env_value SOLO_WORKSPACE_HOST)"
  # QM media/ASR hosts are optional: older solo.env files lack them, so fall back to .invalid names no request matches
  MEDIA_HOST="$(env_value SOLO_MEDIA_HOST)"; MEDIA_HOST="${MEDIA_HOST:-media.invalid}"
  ASR_HOST="$(env_value SOLO_ASR_HOST)"; ASR_HOST="${ASR_HOST:-asr.invalid}"
  IMAGE_TAG="$(env_value SOLO_IMAGE_TAG)"
}

secret() {
  openssl rand -hex 24
}

cmd_init_env() {
  if [[ -e "$SOLO_ENV" ]]; then
    log "$SOLO_ENV already exists; not overwriting"
    return
  fi
  mkdir -p "$(dirname "$SOLO_ENV")"
  local voice=192.168.31.206 app=192.168.31.207 data=192.168.31.208
  local console=dcontact-solo-uat.osd.co.th workspace=dcontact-solo-workspace-uat.osd.co.th
  local media=dcontact-solo-media-uat.osd.co.th asr=dcontact-solo-asr-uat.osd.co.th
  local owner app_db platform provisioner directory esl
  owner="$(secret)"; app_db="$(secret)"; platform="$(secret)"; provisioner="$(secret)"
  directory="$(secret)"; esl="$(secret)"
  cat >"$SOLO_ENV" <<EOF
# UAT Solo (#923), created by solo-uat.sh init-env. Never commit it or paste it into an issue or chat
SOLO_VOICE_IP=$voice
SOLO_APP_IP=$app
SOLO_DATA_IP=$data
SOLO_CONSOLE_HOST=$console
SOLO_WORKSPACE_HOST=$workspace
# QM hosts (reachable from the app VM only; no DNS needed, containers use extra_hosts)
SOLO_MEDIA_HOST=$media
SOLO_ASR_HOST=$asr
SOLO_IMAGE_TAG=dev
# IP of the LAN machine used as the simulated trunk (softphone/SIPp); Kamailio accepts inbound calls from this IP only
SOLO_SIM_TRUNK_IP=${SOLO_SIM_TRUNK_IP:-}

SOLO_DB_OWNER_PASSWORD=$owner
SOLO_DB_APP_PASSWORD=$app_db
SOLO_DB_PLATFORM_PASSWORD=$platform
SOLO_DB_PROVISIONER_PASSWORD=$provisioner
SOLO_KEYCLOAK_DB_PASSWORD=$(secret)
SOLO_VOICE_EDGE_OWNER_PASSWORD=$(secret)
SOLO_KAMAILIO_DB_PASSWORD=$(secret)
SOLO_VOICE_EDGE_PLATFORM_PASSWORD=$(secret)
# Password of the demo users (admin@demo.local, agent1000/1001@demo.local)
SOLO_ADMIN_PASSWORD=$(secret | cut -c1-16)
SOLO_AGENT_PASSWORD=$(secret | cut -c1-16)

# Runs as non-production like the dev stack: Kafka consumers still use an in-memory idempotency store,
# which the production guard rejects. Every secret is set in solo.env, so no dev fallback values are used
NODE_ENV=development
DATABASE_URL=postgresql://dcontact:$owner@$data:5432/dcontact?schema=public
APPLICATION_DATABASE_URL=postgresql://dcontact_app:$app_db@$data:5432/dcontact?schema=public
PLATFORM_DATABASE_URL=postgresql://dcontact_platform:$platform@$data:5432/dcontact?schema=public
PROVISIONER_DATABASE_URL=postgresql://dcontact_provisioner:$provisioner@$data:5432/dcontact?schema=public
KAFKA_BROKERS=redpanda:29092
REDIS_URL=redis://redis:6379
KEYCLOAK_ISSUER=https://$console/auth/realms/dcontact
KEYCLOAK_JWKS_URI=http://keycloak:8080/auth/realms/dcontact/protocol/openid-connect/certs
KEYCLOAK_AUDIENCE=dcontact-api
KEYCLOAK_ADMIN_URL=http://keycloak:8080/auth
KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME=solo-admin
KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD=$(secret)
KEYCLOAK_C360_CLIENT_ID=dcontact-c360-introspection-dev
KEYCLOAK_C360_CLIENT_SECRET=$(secret)
KEYCLOAK_ACCOUNT_SERVICE_SECRET=$(secret)
ACCOUNT_SECRET_KEY=$(openssl rand -base64 32)
WORKSPACE_ORIGIN=https://$workspace
CONSOLE_PUBLIC_URL=https://$console
TELEPHONY_NODE_ID=fs-solo
SIP_BROWSER_NODES_JSON=[{"telephonyNodeId":"fs-solo","wssUrl":"wss://$workspace/sip-ws"}]
SIP_ICE_SERVERS_JSON=[]
FREESWITCH_DIRECTORY_PASSWORD=$directory
# UAT test customer numbers inside FreeSWITCH (docs/solo-uat.md, test customer section); refused in production
SIP_TEST_CUSTOMERS=1990:answer,1991:noanswer,1992:busy
FREESWITCH_ESL_HOST=$voice
FREESWITCH_ESL_PORT=8021
FREESWITCH_ESL_PASSWORD=$esl
FS_ESL_PASSWORD=$esl
FREESWITCH_SIP_DOMAIN=dcontact.local
ROUTER_INBOUND_VOICE_GROUP_ID=dcontact-router-solo
IAM_SEGMENT_PROJECTION_GROUP_ID=dcontact-iam-segment-solo
S3_ENDPOINT=http://object-storage:9000
S3_REGION=us-east-1
S3_ACCESS_KEY=solo$(secret | cut -c1-12)
S3_SECRET_KEY=$(secret)
S3_FORCE_PATH_STYLE=true
S3_BUCKET_RECORDINGS=recordings
S3_BUCKET_GOVERNANCE_EXPORTS=governance-exports
S3_BUCKET_UAT_EVIDENCE=uat-evidence
S3_BUCKET_PROMPTS=voice-prompts
# #1111 internal chat files: private bucket, ClamAV (add chat-files to COMPOSE_PROFILES) and the signed download origin.
# Downloads go to the API on the Workspace host with the user's token; tenants turn chat on with module_collab
S3_BUCKET_COLLAB=collab
CHAT_CLAMD_HOST=clamav
CHAT_MEDIA_ORIGIN=https://$workspace
CHAT_MEDIA_SIGNING_KEY=$(secret)
RECORDING_SUPERVISOR_PLAYBACK=on
QM_HUMAN_EVALUATION=on
# Set to on together with COMPOSE_PROFILES=qm: Admins may then turn transcription on for a managed queue
QM_TRANSCRIPTION=off
SMTP_HOST=mailpit
SMTP_PORT=1025
SMTP_SECURE=false
SMTP_FROM=no-reply@dcontact.local
SMTP_HELO=dcontact.local
LINE_WEBHOOK_TENANT_ID=00000000-0000-4000-8000-000000000000
LINE_WEBHOOK_SECRET_SOURCE=disabled
LINE_WEBHOOK_CHANNEL_ACCOUNT_ID=solo-disabled
LINE_WEBHOOK_DESTINATION=solo-disabled
LINE_WEBHOOK_PAYLOAD_KEY_REF=solo-disabled
# QM uses the protocol v1 ASR simulator until a real model exists; QM stays off until COMPOSE_PROFILES=qm is set
QM_MEDIA_ENDPOINT=https://$media
QM_TRANSCRIPTION_PROVIDER_ID=dcontact-asr-simulator
QM_TRANSCRIPTION_ENDPOINT=https://$asr/v1/transcriptions
QM_TRANSCRIPTION_API_KEY=$(secret)
QM_SCORING_PROVIDER_ID=deployment-scorer
# No scorer yet: empty = transcription only, no auto-QM draft
QM_SCORING_ENDPOINT=
QM_SCORING_MODEL_ID=not-configured
QM_SCORING_PROMPT_VERSION=not-configured
QM_SCORING_API_KEY=not-configured-in-solo-uat
EOF
  chmod 600 "$SOLO_ENV"
  log "Created $SOLO_ENV (mode 600)"
}

set_env_value() { # set_env_value <name> <value>
  local tmp
  tmp="$(mktemp)"
  name="$1" value="$2" awk -F= 'BEGIN { done = 0; name = ENVIRON["name"]; value = ENVIRON["value"] }
    $1 == name { print name "=" value; done = 1; next }
    { print }
    END { if (!done) print name "=" value }' "$SOLO_ENV" >"$tmp"
  cat "$tmp" >"$SOLO_ENV"
  rm -f "$tmp"
}

valid_ipv4_cidr() {
  local ip="${1%/*}" prefix="${1#*/}" octet
  [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] && ((10#$prefix <= 32)) || return 1
  for octet in ${ip//./ }; do ((10#$octet <= 255)) || return 1; done
}

profile_enabled() { # profile_enabled <name>: the compose profile is listed in COMPOSE_PROFILES of solo.env
  grep -E '^COMPOSE_PROFILES=' "$SOLO_ENV" | tail -n 1 | cut -d= -f2- | tr ',' '\n' | grep -qx "$1"
}

session_renewal() { # prints "on" or nothing; #1187 U7.3: one setting for the Workspace button and the Keycloak sign-in step
  local value
  value="$(env_value SOLO_SESSION_RENEWAL)"
  [[ -z "$value" || "$value" == on ]] || fail "SOLO_SESSION_RENEWAL must be empty or on"
  printf '%s' "$value"
}

ship_source() { # ship_source <ip>: ship the working tree (without git-ignored files) to /tmp/solo-build
  # Leave out macOS metadata (._* files): javac for the Keycloak extension tries to compile them
  ( cd "$ROOT" && git ls-files -co --exclude-standard -z |
    COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs --null -cf - -T - ) |
    remote "$1" 'mkdir -p /tmp/solo-build && find /tmp/solo-build -mindepth 1 -delete && tar -xf - -C /tmp/solo-build'
}

cmd_build() {
  load_hosts
  local tag softphone renewal
  # only for a server without Device Hub: with DEVICE_HUB=on every Agent takes calls on a D-Phone device (#1186)
  softphone="$(env_value SOLO_SOFTPHONE_CONTROL)"
  [[ -z "$softphone" || "$softphone" == device-hub ]] || fail "SOLO_SOFTPHONE_CONTROL must be empty or device-hub"
  renewal="$(session_renewal)"
  tag="$(cd "$ROOT" && git rev-parse --short=12 HEAD)"
  if [[ -n "$(cd "$ROOT" && git status --porcelain)" ]]; then tag="$tag-dirty"; fi
  log "build image tag $tag"
  ship_source "$APP_IP"
  remote "$APP_IP" "cd /tmp/solo-build && set -e
    docker build -q -f infra/solo/app/Dockerfile --target services --build-arg SOURCE_SHA=$tag -t dcontact-solo/services:$tag .
    docker build -q -f infra/solo/app/Dockerfile --target ops -t dcontact-solo/ops:$tag .
    docker build -q -f infra/keycloak/Dockerfile --build-arg SOURCE_SHA=$tag -t dcontact-solo/keycloak:$tag .
    docker build -q -f apps/console/Dockerfile \
      --build-arg SOURCE_SHA=$tag \
      --build-arg VITE_KC_ISSUER=https://$CONSOLE_HOST/auth/realms/dcontact \
      --build-arg VITE_KC_CLIENT_ID=agent-desktop \
      --build-arg VITE_WORKSPACE_KC_CLIENT_ID=agent-desktop \
      --build-arg VITE_SOFTPHONE_CONTROL=$softphone \
      --build-arg VITE_SESSION_RENEWAL=$renewal \
      --build-arg VITE_CONSOLE_URL=https://$CONSOLE_HOST \
      --build-arg VITE_WORKSPACE_URL=https://$WORKSPACE_HOST \
      --build-arg VITE_UAT_ENVIRONMENT=solo-uat \
      --build-arg VITE_UAT_PACK_VERSION=solo-uat \
      -t dcontact-solo/web:$tag ."
  if profile_enabled platform; then
    # #1194 Platform API and Platform Console; the console calls the API on its own origin (/api through its Caddy)
    remote "$APP_IP" "cd /tmp/solo-build && set -e
      docker build -q -f apps/platform-api/Dockerfile --build-arg SOURCE_SHA=$tag -t dcontact-solo/platform:$tag .
      docker build -q -f apps/platform-console/Dockerfile --build-arg SOURCE_SHA=$tag \
        --build-arg VITE_KC_ISSUER=https://$CONSOLE_HOST/auth/realms/dcontact -t dcontact-solo/platform-console:$tag ."
  fi
  ship_source "$VOICE_IP"
  remote "$VOICE_IP" "cd /tmp/solo-build && docker build -q -t dcontact-solo/kamailio:$tag infra/voice-edge/kamailio"
  set_env_value SOLO_IMAGE_TAG "$tag"
  log "Build done; set SOLO_IMAGE_TAG=$tag in solo.env"
}

prepare_remote_dir() { # prepare_remote_dir <ip> <subdir>
  remote "$1" "sudo install -d -o $SSH_USER -g $SSH_USER -m 700 $REMOTE_ROOT $REMOTE_ROOT/$2"
}

cmd_data() {
  load_hosts
  local reset="${1:-}"
  # #1194: solo.env files from before the Platform Console lack the voice edge platform password
  [[ -n "$(env_value SOLO_VOICE_EDGE_PLATFORM_PASSWORD)" ]] || { set_env_value SOLO_VOICE_EDGE_PLATFORM_PASSWORD "$(secret)"; log "Set SOLO_VOICE_EDGE_PLATFORM_PASSWORD in solo.env"; }
  prepare_remote_dir "$DATA_IP" data
  scp -q "${SSH_OPTS[@]}" "$ROOT/infra/solo/data/init-db.sh" "$ROOT/infra/solo/data/psql-set.sh" "$ROOT/infra/voice-edge/schema.sql" \
    "$ROOT/infra/voice-edge/grant-kamailio.sql" "$ROOT/infra/voice-edge/grant-platform.sql" "$SOLO_ENV" "$SSH_USER@$DATA_IP:$REMOTE_ROOT/data/"
  remote "$DATA_IP" "cd $REMOTE_ROOT/data && chmod 600 solo.env && sudo SOLO_ENV=$REMOTE_ROOT/data/solo.env sh init-db.sh $reset"
  # Voice edge tables and the read-only Kamailio role.
  # SQL goes over stdin because the postgres user cannot read files in the operator's mode-700 directory,
  # and so do the passwords: psql-set.sh prints a \set line that is piped in front of the SQL
  local psql="sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 -d dcontact_voice_edge"
  remote "$DATA_IP" "cd $REMOTE_ROOT/data && export SOLO_ENV=solo.env && test -r grant-kamailio.sql && test -r grant-platform.sql && $psql <schema.sql \
    && set_line=\"\$(sh psql-set.sh kamailio_password SOLO_KAMAILIO_DB_PASSWORD)\" \
    && { printf '%s\n' \"\$set_line\"; cat grant-kamailio.sql; } | $psql \
    && set_line=\"\$(sh psql-set.sh platform_password SOLO_VOICE_EDGE_PLATFORM_PASSWORD)\" \
    && { printf '%s\n' \"\$set_line\"; cat grant-platform.sql; } | $psql"
  local sim
  sim="$(env_value SOLO_SIM_TRUNK_IP)"
  if [[ -n "$sim" ]]; then
    [[ "$sim" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fail "SOLO_SIM_TRUNK_IP is not IPv4"
    remote "$DATA_IP" "sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 -d dcontact_voice_edge -c \"
      INSERT INTO tenant_edge (tenant_domain, max_channels) VALUES ('dcontact.local', 35)
        ON CONFLICT (tenant_domain) DO NOTHING;
      INSERT INTO trunk (id, name, tenant_domain, source_ip, host) VALUES ('lan-sim', 'LAN simulated trunk', 'dcontact.local', '$sim', '$sim')
        ON CONFLICT (id) DO UPDATE SET source_ip = EXCLUDED.source_ip, host = EXCLUDED.host
        WHERE (trunk.source_ip, trunk.host) IS DISTINCT FROM (EXCLUDED.source_ip, EXCLUDED.host);
      INSERT INTO number (e164, tenant_domain, trunk_id, route_to) VALUES
        ('021000001', 'dcontact.local', 'lan-sim', '2000'), ('021000002', 'dcontact.local', 'lan-sim', '2001'),
        ('021000004', 'dcontact.local', 'lan-sim', '2002')
        ON CONFLICT (e164) DO NOTHING;\""
    log "Simulated trunk lan-sim accepts calls from $sim: 021000001 → queue (2000), 021000002 → IVR (2001), 021000004 → managed queue (2002)"
  else
    log "SOLO_SIM_TRUNK_IP is not set in solo.env; skipping the simulated trunk"
  fi
  remote "$DATA_IP" "shred -u $REMOTE_ROOT/data/solo.env"
  log "Databases on the data VM are ready"
}

ops() { # ops <shell command>: run in the ops container on the stack network
  # `-e NAME` without a value: docker takes it from the exported variable, so ps does not show it
  remote "$APP_IP" "cd $REMOTE_ROOT/app \
    && export DCONTACT_LINK_DATABASE_URL=\"\$(sed -n 's/^DATABASE_URL=//p' solo.env)\" \
    && export DCONTACT_LINK_ADMIN_PASSWORD=\"\$(sed -n 's/^SOLO_ADMIN_PASSWORD=//p' solo.env)\" \
    && export DCONTACT_LINK_AGENT_PASSWORD=\"\$(sed -n 's/^SOLO_AGENT_PASSWORD=//p' solo.env)\" \
    && docker run --rm --network dcontact-solo_default --env-file solo.env \
    -e DCONTACT_LINK_DATABASE_URL -e DCONTACT_LINK_ADMIN_PASSWORD -e DCONTACT_LINK_AGENT_PASSWORD \
    -e SOLO_API_ORIGIN=http://api:3000 \
    dcontact-solo/ops:$IMAGE_TAG sh -ec '$1'"
}

wait_healthy() { # wait_healthy <service> <tries>
  local tries="$2"
  for _ in $(seq 1 "$tries"); do
    if remote "$APP_IP" "docker inspect -f '{{.State.Health.Status}}' dcontact-solo-$1-1 2>/dev/null" | grep -q healthy; then
      return 0
    fi
    sleep 5
  done
  fail "$1 is not healthy"
}

RECORDINGS_EXPORT=/srv/dcontact-solo/recordings
RECORDINGS_MOUNT_ROOT=/mnt/dcontact-solo
RECORDINGS_MOUNT=$RECORDINGS_MOUNT_ROOT/recordings

require_ipv4() { # require_ipv4 <name> <value>
  [[ "$2" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fail "$1 is not IPv4"
}

export_recordings() { # NFS export of recordings on the voice VM; idempotent, called by both `app` and `voice`
  # FreeSWITCH (root) writes WAVs into this directory; Telephony (uid 10001) on the app VM creates tenant directories
  # and reads the files over NFS. Export only to the app VM IP and squash every request to 10001 (no root across machines),
  # and turn off NFSv3 to leave v4 only; restart nfsd only when the config changes (a restart enters a 90-second grace period)
  require_ipv4 SOLO_APP_IP "$APP_IP"
  remote "$VOICE_IP" "set -eu
    command -v exportfs >/dev/null || { sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y -qq nfs-kernel-server >/dev/null; }
    sudo install -d -o 10001 -g 10001 -m 0770 $RECORDINGS_EXPORT
    sudo chown 10001:10001 $RECORDINGS_EXPORT && sudo chmod 0770 $RECORDINGS_EXPORT
    sudo install -d -m 0755 /etc/exports.d /etc/nfs.conf.d
    printf '%s %s(rw,sync,no_subtree_check,all_squash,anonuid=10001,anongid=10001)\n' $RECORDINGS_EXPORT '$APP_IP' |
      sudo tee /etc/exports.d/dcontact-solo.exports >/dev/null
    conf=/etc/nfs.conf.d/dcontact-solo.conf
    if ! printf '[nfsd]\nvers3=n\n' | sudo cmp -s - \$conf; then
      printf '[nfsd]\nvers3=n\n' | sudo tee \$conf >/dev/null
      sudo systemctl enable nfs-server && sudo systemctl restart nfs-server
    else
      sudo systemctl enable --now nfs-server
    fi
    sudo exportfs -ra
    test \"\$(stat -c '%u:%g %a' $RECORDINGS_EXPORT)\" = '10001:10001 770'
    sudo exportfs -s | grep -q '^$RECORDINGS_EXPORT[[:space:]]*$APP_IP('"
  log "Exported recordings at $RECORDINGS_EXPORT to $APP_IP (NFSv4 only)"
}

mount_recordings() { # The app VM mounts the voice VM export as a systemd automount; idempotent
  # The Telephony container binds the parent directory ($RECORDINGS_MOUNT_ROOT, rslave), not the automount point itself,
  # so it always starts even when the voice VM is down (binding the automount point directly fails with ENODEV when NFS does not answer).
  # When NFS does not answer, fs calls get an error within ~12 seconds (soft,timeo=20,retrans=2) instead of hanging.
  # After changing the options, umount this point yourself first (automount does not remount while in use)
  require_ipv4 SOLO_VOICE_IP "$VOICE_IP"
  remote "$APP_IP" "set -eu
    command -v mount.nfs >/dev/null || { sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y -qq nfs-common >/dev/null; }
    sudo install -d -m 0755 $RECORDINGS_MOUNT_ROOT
    # Create the mount point only the first time: while mounted, install -d would chmod the directory on the voice VM over NFS
    sudo test -d $RECORDINGS_MOUNT || sudo mkdir -m 0755 $RECORDINGS_MOUNT
    sudo sed -i '\#[[:space:]]$RECORDINGS_MOUNT[[:space:]]#d' /etc/fstab
    printf '%s\n' '$VOICE_IP:$RECORDINGS_EXPORT $RECORDINGS_MOUNT nfs4 rw,soft,timeo=20,retrans=2,_netdev,nofail,x-systemd.automount,x-systemd.mount-timeout=10s 0 0' |
      sudo tee -a /etc/fstab >/dev/null
    sudo systemctl daemon-reload
    sudo systemctl start \"\$(systemd-escape -p --suffix=automount $RECORDINGS_MOUNT)\"
    sudo stat -c '%u:%g %a' $RECORDINGS_MOUNT/. | grep -q '^10001:10001 770\$'"
  log "Mounted recordings from $VOICE_IP at $RECORDINGS_MOUNT"
}

line_tunnel_enabled() {
  grep -E '^COMPOSE_PROFILES=' "$SOLO_ENV" | tail -n 1 | cut -d= -f2- | tr ',' '\n' | grep -qx 'line-tunnel'
}

cmd_app() {
  load_hosts
  local renewal
  renewal="$(session_renewal)"
  if line_tunnel_enabled; then
    grep -qE '^CLOUDFLARE_TUNNEL_TOKEN=.+' "$SOLO_ENV" || fail "COMPOSE_PROFILES has line-tunnel but CLOUDFLARE_TUNNEL_TOKEN is empty"
  fi
  # The demo site writes these into HTML through Caddy templates: accept only the exact shapes
  local demo_origin demo_tenant demo_widget uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  demo_origin="$(env_value SOLO_DEMO_CHAT_ORIGIN)"
  demo_tenant="$(env_value SOLO_DEMO_WEBCHAT_TENANT)"
  demo_widget="$(env_value SOLO_DEMO_WEBCHAT_WIDGET)"
  [[ -z "$demo_origin" || "$demo_origin" =~ ^https://[a-z0-9.-]+$ ]] || fail "SOLO_DEMO_CHAT_ORIGIN must be https://<host> without a path"
  [[ -z "$demo_tenant" || "$demo_tenant" =~ $uuid ]] || fail "SOLO_DEMO_WEBCHAT_TENANT must be a lowercase UUID"
  [[ -z "$demo_widget" || "$demo_widget" =~ $uuid ]] || fail "SOLO_DEMO_WEBCHAT_WIDGET must be a lowercase UUID"
  [[ -z "$demo_origin$demo_tenant$demo_widget" || ( -n "$demo_origin" && -n "$demo_tenant" && -n "$demo_widget" ) ]] ||
    fail "set SOLO_DEMO_CHAT_ORIGIN, SOLO_DEMO_WEBCHAT_TENANT and SOLO_DEMO_WEBCHAT_WIDGET together, or none of them"
  [[ "$IMAGE_TAG" != dev ]] || log "SOLO_IMAGE_TAG=dev (not built with this script yet)"
  if profile_enabled platform; then
    [[ -n "$(env_value SOLO_VOICE_EDGE_PLATFORM_PASSWORD)" ]] || fail "profile platform needs SOLO_VOICE_EDGE_PLATFORM_PASSWORD: run data first"
  fi
  prepare_remote_dir "$APP_IP" app
  local work
  work="$(mktemp -d)"
  mkdir -p "$work/keycloak-import"
  node "$ROOT/infra/solo/bin/render-realm.mjs" "$CONSOLE_HOST" "$WORKSPACE_HOST" >"$work/keycloak-import/realm-dcontact.json"
  cp "$ROOT/infra/solo/app/docker-compose.yml" "$ROOT/infra/solo/app/Caddyfile" "$ROOT/infra/solo/app/Caddyfile.platform" "$work/"
  cp -R "$ROOT/infra/solo/app/demo-site" "$work/"
  cp "$SOLO_ENV" "$work/solo.env"
  ( cd "$work" && COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -cf - . ) | remote "$APP_IP" "tar -xf - -C $REMOTE_ROOT/app && chmod 600 $REMOTE_ROOT/app/solo.env && chmod 755 $REMOTE_ROOT/app/keycloak-import && chmod 644 $REMOTE_ROOT/app/keycloak-import/realm-dcontact.json $REMOTE_ROOT/app/Caddyfile $REMOTE_ROOT/app/Caddyfile.platform && chmod -R a+rX $REMOTE_ROOT/app/demo-site"
  rm -rf "$work"
  # Telephony reads recordings from the voice VM over NFS
  export_recordings
  mount_recordings
  local compose="cd $REMOTE_ROOT/app && docker compose --env-file solo.env"
  remote "$APP_IP" "$compose up -d redis redpanda redpanda-init object-storage mailpit keycloak"
  wait_healthy keycloak 60
  if [[ "$renewal" == on ]]; then
    # before the new Workspace is served (its button needs this step) and before the migrations, so a refusal changes nothing else
    log "Keycloak browser flow: signing in again renews the session (SOLO_SESSION_RENEWAL=on)"
    ops 'node scripts/keycloak-account-service-setup.mjs --browser-flow-only --renew-session-on-reauth && node scripts/keycloak-account-service-setup.mjs --browser-flow-only --renew-session-on-reauth --verify'
  fi
  log "Object storage buckets, migrate, rls, app database seed and Keycloak user linking"
  # the Prisma CLI passes DATABASE_URL to its engine as an argument; the wrapper keeps the password out of it
  local prisma='node infra/solo/app/prisma-without-argv-secret.mjs'
  ops "node scripts/object-storage-init.mjs && $prisma pnpm db:migrate && $prisma pnpm db:rls && pnpm db:seed && node scripts/link-keycloak-dev-identity.mjs && node scripts/keycloak-solo-hardening.mjs"
  if profile_enabled platform; then
    log "Platform Console clients and the password + OTP flow in Keycloak (no dev users)"
    ops "PLATFORM_CONSOLE_REDIRECT=https://$CONSOLE_HOST:8443 node scripts/keycloak-platform-setup.mjs --no-dev-users"
  fi
  remote "$APP_IP" "$compose up -d"
  # The Caddyfile is extracted as a new file (new inode): recreate web so it loads it even when the image tag is unchanged
  remote "$APP_IP" "$compose up -d --force-recreate --no-deps web"
  # Caddyfile.platform is a new inode too; a removed profile is stopped explicitly, like the LINE tunnel below
  if profile_enabled platform; then
    remote "$APP_IP" "$compose up -d --force-recreate --no-deps platform-console"
  else
    remote "$APP_IP" "$compose --profile platform rm -sf platform-console platform-api"
  fi
  # up -d never stops a service whose profile was removed; the LINE tunnel is an internet entry, so stop it explicitly
  if ! line_tunnel_enabled; then
    remote "$APP_IP" "$compose --profile line-tunnel rm -sf line-tunnel"
  fi
  for _ in $(seq 1 60); do
    if remote "$APP_IP" "docker exec dcontact-solo-api-1 node -e \"fetch('http://127.0.0.1:3000/api/v1/me/navigation').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))\"" 2>/dev/null; then
      break
    fi
    sleep 5
  done
  log "Demo seed (teams, identity binding, scope, CONTACT_CREATE)"
  ops 'node scripts/solo-uat-seed.mjs'
  remote "$APP_IP" "$compose ps --format 'table {{.Service}}\t{{.Status}}'"
}

cmd_voice() {
  load_hosts
  prepare_remote_dir "$VOICE_IP" voice
  local work
  work="$(mktemp -d)"
  mkdir -p "$work/freeswitch/base" "$work/freeswitch/overrides"
  cp -R "$ROOT/infra/freeswitch/conf/." "$work/freeswitch/base/"
  cp -R "$ROOT/infra/solo/voice/freeswitch/overrides/." "$work/freeswitch/overrides/"
  cp "$ROOT/infra/solo/voice/freeswitch/entrypoint.sh" "$work/freeswitch/"
  cp "$ROOT/infra/solo/voice/docker-compose.yml" "$work/"
  local cidrs allow="" cidr
  # #1194 who may open the Platform Console on :8443 (space separated); default the office LAN and the VPN
  cidrs="$(env_value SOLO_PLATFORM_ALLOWED_CIDRS)"
  for cidr in ${cidrs:-192.168.31.0/24 192.168.253.0/24}; do
    valid_ipv4_cidr "$cidr" || fail "SOLO_PLATFORM_ALLOWED_CIDRS has a value that is not IPv4/prefix: $cidr"
    allow+="    allow $cidr;\\n"
  done
  sed -e "s#__SOLO_PLATFORM_ALLOW__#${allow%\\n}#" \
    -e "s/__SOLO_APP_IP__/$APP_IP/g" -e "s/__SOLO_CONSOLE_HOST__/$CONSOLE_HOST/g" \
    -e "s/__SOLO_WORKSPACE_HOST__/$WORKSPACE_HOST/g" -e "s/__SOLO_MEDIA_HOST__/$MEDIA_HOST/g" \
    -e "s/__SOLO_ASR_HOST__/$ASR_HOST/g" "$ROOT/infra/solo/voice/nginx.conf" >"$work/nginx.conf"
  printf '# set 1 = FreeSWITCH profile pstn-sim on the same VM\n1 sip:%s:5080 0 0\n' "$VOICE_IP" >"$work/dispatcher.list"
  # voice gets only the values it uses, not the app database secrets
  grep -E '^(SOLO_VOICE_IP|SOLO_APP_IP|SOLO_DATA_IP|SOLO_IMAGE_TAG|SOLO_KAMAILIO_DB_PASSWORD|TELEPHONY_NODE_ID|FREESWITCH_ESL_PASSWORD|FREESWITCH_DIRECTORY_PASSWORD|SOLO_TURN_RELAY_IP)=' \
    "$SOLO_ENV" >"$work/.env"
  ( cd "$work" && COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -cf - . ) | remote "$VOICE_IP" "tar -xf - -C $REMOTE_ROOT/voice && cd $REMOTE_ROOT/voice && chmod 600 .env && chmod -R a+rX freeswitch nginx.conf dispatcher.list"
  rm -rf "$work"
  # The star.osd.co.th cert goes in tls/server.crt and tls/server.key; until then a temporary self-signed cert is used
  remote "$VOICE_IP" "cd $REMOTE_ROOT/voice && mkdir -p tls && if [ ! -s tls/server.crt ] || [ ! -s tls/server.key ]; then
      openssl req -x509 -newkey rsa:2048 -nodes -days 90 -subj '/CN=$CONSOLE_HOST' \
        -addext 'subjectAltName=DNS:$CONSOLE_HOST,DNS:$WORKSPACE_HOST' \
        -keyout tls/server.key -out tls/server.crt 2>/dev/null && echo '# Using a temporary self-signed cert';
    fi; chmod 644 tls/server.crt; chmod 640 tls/server.key; sudo chgrp 101 tls/server.key"
  export_recordings
  # nginx.conf is extracted as a new file (new inode): the running container keeps the old one and compose does not recreate it
  # a bad nginx.conf would take down 443 and /sip-ws too: test it before the running nginx is replaced
  remote "$VOICE_IP" "cd $REMOTE_ROOT/voice && docker compose run --rm --no-deps --entrypoint nginx nginx -t -q" ||
    fail "the new nginx.conf does not pass nginx -t; the running nginx was left as it is"
  remote "$VOICE_IP" "cd $REMOTE_ROOT/voice && docker compose up -d && docker compose up -d --force-recreate --no-deps nginx && sleep 15 && docker compose ps --format 'table {{.Service}}\t{{.Status}}'"
  # Telephony connects to ESL once at start and does not retry, so restart it after FreeSWITCH is up
  remote "$APP_IP" "docker restart dcontact-solo-telephony-1 >/dev/null"
  log "Restarting Telephony so it connects to the FreeSWITCH ESL"
}

# #1126: Asterisk on the data VM plays a trunk provider. Kamailio trusts it by IP (trunk sim-carrier) and
# customer softphones register on it as their own phone number (0810000001-0810000005)
# 021000013 is a Phone number (#1112 step 3): route 3000 rings the user set in phone_inbound_routes
SIM_CARRIER_DIDS=(021000011:2002 021000012:2000 021000013:3000)
cmd_sim_carrier() {
  load_hosts
  require_ipv4 SOLO_DATA_IP "$DATA_IP"
  require_ipv4 SOLO_VOICE_IP "$VOICE_IP"
  # trunk.source_ip is unique: the LAN simulated trunk cannot share the carrier's IP
  [[ "$(env_value SOLO_SIM_TRUNK_IP)" != "$DATA_IP" ]] || fail "SOLO_SIM_TRUNK_IP must not be the data VM ($DATA_IP)"
  local password work
  password="$(env_value SOLO_SIM_CARRIER_PASSWORD)"
  [[ -z "$password" || "$password" =~ ^[A-Za-z0-9]{8,64}$ ]] || fail "SOLO_SIM_CARRIER_PASSWORD must be 8-64 letters or digits"
  if [[ -z "$password" ]]; then
    # short enough to type into a softphone; the carrier only takes registrations from the LAN/VPN
    password="$(openssl rand -hex 6)"
    set_env_value SOLO_SIM_CARRIER_PASSWORD "$password"
    log "Set SOLO_SIM_CARRIER_PASSWORD in solo.env"
  fi
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' RETURN
  for file in pjsip.conf extensions.conf queues.conf rtp.conf modules.conf; do
    sed -e "s/@CARRIER_IP@/$DATA_IP/g" -e "s/@EDGE_IP@/$VOICE_IP/g" \
      -f <(printf 's/@PASSWORD@/%s/g\n' "$password") "$ROOT/infra/solo/sim-carrier/$file" >"$work/$file"
  done
  log "Installing Asterisk on the data VM ($DATA_IP)"
  remote "$DATA_IP" "dpkg -s asterisk >/dev/null 2>&1 || sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y -q asterisk asterisk-core-sounds-en-gsm >/dev/null"
  ( cd "$work" && COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -cf - . ) |
    remote "$DATA_IP" "sudo sh -c 'tar -xf - --no-same-owner -C /etc/asterisk && cd /etc/asterisk &&
      chown asterisk:asterisk pjsip.conf extensions.conf queues.conf rtp.conf modules.conf &&
      chmod 640 pjsip.conf extensions.conf queues.conf rtp.conf modules.conf &&
      systemctl enable -q asterisk && systemctl restart asterisk'"

  local rows="" entry
  for entry in "${SIM_CARRIER_DIDS[@]}"; do
    rows+="${rows:+,}('${entry%%:*}', 'dcontact.local', 'sim-carrier', '${entry##*:}')"
  done
  remote "$DATA_IP" "sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 -d dcontact_voice_edge -c \"
    INSERT INTO tenant_edge (tenant_domain, max_channels) VALUES ('dcontact.local', 35)
      ON CONFLICT (tenant_domain) DO NOTHING;
    INSERT INTO trunk (id, name, tenant_domain, source_ip, host) VALUES ('sim-carrier', 'Asterisk sim carrier (#1126)', 'dcontact.local', '$DATA_IP', '$DATA_IP')
      ON CONFLICT (id) DO UPDATE SET source_ip = EXCLUDED.source_ip, host = EXCLUDED.host
      WHERE (trunk.source_ip, trunk.host) IS DISTINCT FROM (EXCLUDED.source_ip, EXCLUDED.host);
    INSERT INTO number (e164, tenant_domain, trunk_id, route_to) VALUES $rows
      ON CONFLICT (e164) DO NOTHING;\""
  log "Trunk sim-carrier ($DATA_IP): ${SIM_CARRIER_DIDS[*]} (DID:route); outside calls of dcontact.local present 021000011"
  log "Customer softphones: register 0810000001-0810000005 at $DATA_IP:5060 (UDP), password SOLO_SIM_CARRIER_PASSWORD in solo.env"
}

# #1126: customer softphones that answer by themselves (baresip on the data VM), so a callback or Outbound
# Preview call can be tested without a person holding a phone. Each one sends a tone and records what it hears
SIM_SOFTPHONES=(0810000004 0810000005)
cmd_sim_softphones() {
  load_hosts
  require_ipv4 SOLO_DATA_IP "$DATA_IP"
  local password work number index dir
  password="$(env_value SOLO_SIM_CARRIER_PASSWORD)"
  [[ "$password" =~ ^[A-Za-z0-9]{8,64}$ ]] || fail "run sim-carrier first: SOLO_SIM_CARRIER_PASSWORD is missing"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' RETURN
  cp "$ROOT/infra/solo/sim-carrier/baresip/baresip-sim@.service" "$work/"
  for number in "${SIM_SOFTPHONES[@]}"; do
    index="${number: -1}"
    dir="/var/lib/baresip-sim/$number"
    mkdir -p "$work/$number"
    sed -e "s/@NUMBER@/$number/g" -e "s/@CARRIER_IP@/$DATA_IP/g" -e "s/@SIP_PORT@/507$index/g" \
      -e "s#@DIR@#$dir#g" -e "s/@RTP_PORTS@/11${index}00-11${index}99/g" -e "s/@CTRL_PORT@/450$index/g" \
      "$ROOT/infra/solo/sim-carrier/baresip/config" >"$work/$number/config"
    printf '<sip:%s@%s>;auth_pass=%s;answermode=auto;regint=300;audio_codecs=PCMU,PCMA\n' \
      "$number" "$DATA_IP" "$password" >"$work/$number/accounts"
  done
  log "Installing baresip softphones on the data VM ($DATA_IP): ${SIM_SOFTPHONES[*]}"
  remote "$DATA_IP" "dpkg -s baresip-core >/dev/null 2>&1 || sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y -q --no-install-recommends baresip-core >/dev/null"
  ( cd "$work" && COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs -cf - . ) |
    remote "$DATA_IP" "sudo sh -c 'id baresip >/dev/null 2>&1 || useradd --system --home-dir /var/lib/baresip-sim --shell /usr/sbin/nologin baresip
      stage=\$(mktemp -d) && tar -xf - --no-same-owner -C \$stage &&
      install -m 644 \$stage/baresip-sim@.service /etc/systemd/system/ && systemctl daemon-reload &&
      for number in ${SIM_SOFTPHONES[*]}; do
        mkdir -p /var/lib/baresip-sim/\$number && cp \$stage/\$number/config \$stage/\$number/accounts /var/lib/baresip-sim/\$number/ &&
        chown -R baresip:baresip /var/lib/baresip-sim/\$number && chmod 700 /var/lib/baresip-sim/\$number &&
        chmod 600 /var/lib/baresip-sim/\$number/accounts &&
        systemctl enable -q baresip-sim@\$number && systemctl restart baresip-sim@\$number || exit 1
      done; rm -rf \$stage'"
  log "Auto-answer softphones ${SIM_SOFTPHONES[*]}: control on 127.0.0.1:4504/4505 of $DATA_IP, audio in /var/lib/baresip-sim/<number>/last-call.wav"
}

# #1359: runs the gate control inside the ops container (the app role; refuses any node other than fs-solo)
cmd_click_to_call() {
  load_hosts
  local action="${1:-}" hours="${2:-}" actor
  [[ "$action" =~ ^(status|on|off)$ ]] || fail "usage: click-to-call <status|on|off> [hours 1-168]"
  [[ -z "$hours" || ( "$action" == on && "$hours" =~ ^[0-9]{1,3}$ ) ]] || fail "usage: click-to-call on [hours 1-168]"
  actor="operator:$(id -un | tr -c 'A-Za-z0-9_-' '_' | cut -c1-48)"
  case "$action" in
    status) ops "cd apps/telephony && node dist/solo-voice-control-main.js status" ;;
    *) ops "cd apps/telephony && node dist/solo-voice-control-main.js $action $actor $hours" ;;
  esac
}

# #1194: a platform operator for the Platform Console. The temporary password goes to platform-operators.env next to
# solo.env (never printed); a line stays marked "pending" until Keycloak confirms the user was created.
# Keycloak asks for a new password and a TOTP app at the first login. The subject joins the write allowlist
cmd_platform_operator() {
  load_hosts
  local username="${1:-}" email="${2:-}" password result subject allowlist
  [[ "$username" =~ ^[a-z0-9._-]{3,64}$ ]] || fail "usage: platform-operator <username a-z0-9._-> <email>"
  [[ "$email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || fail "usage: platform-operator <username> <email>"
  profile_enabled platform || fail "add platform to COMPOSE_PROFILES in solo.env and run build and app first"
  password="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)"
  # kept apart from solo.env (which every app service and the data VM receive); written before the remote call,
  # so the password is not lost when the connection drops after Keycloak created the user
  local passwords
  passwords="$(dirname "$SOLO_ENV")/platform-operators.env"
  ( umask 077; printf '%s=%s # pending\n' "$username" "$password" >>"$passwords" )
  result="$(printf '%s' "$password" | remote "$APP_IP" "cd $REMOTE_ROOT/app \
    && export KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME=\"\$(sed -n 's/^KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME=//p' solo.env)\" \
    && export KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD=\"\$(sed -n 's/^KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD=//p' solo.env)\" \
    && docker run --rm -i --network dcontact-solo_default \
    -e KEYCLOAK_ADMIN_URL=http://keycloak:8080/auth \
    -e KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME -e KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD \
    -e PLATFORM_UAT_OPERATOR_USERNAME=$username -e PLATFORM_UAT_OPERATOR_EMAIL=$email \
    dcontact-solo/ops:$IMAGE_TAG node scripts/platform-uat-create-operator.mjs")"
  subject="$(printf '%s' "$result" | sed -n 's/.*"subject":"\([0-9a-f-]\{36\}\)".*/\1/p')"
  [[ -n "$subject" ]] || fail "the operator was not created (its line in $passwords stays marked pending)"
  ( umask 077; line="$username=$password" \
      awk '$0 == ENVIRON["line"] " # pending" { print ENVIRON["line"]; next } { print }' "$passwords" >"$passwords.tmp" && mv "$passwords.tmp" "$passwords" )
  allowlist="$(env_value SOLO_PLATFORM_OPERATOR_ALLOWLIST)"
  set_env_value SOLO_PLATFORM_OPERATOR_ALLOWLIST "${allowlist:+$allowlist,}$subject"
  scp -q "${SSH_OPTS[@]}" "$SOLO_ENV" "$SSH_USER@$APP_IP:$REMOTE_ROOT/app/solo.env"
  remote "$APP_IP" "chmod 600 $REMOTE_ROOT/app/solo.env && cd $REMOTE_ROOT/app && docker compose --env-file solo.env up -d --no-deps platform-api >/dev/null"
  log "Platform operator $username ($subject) can write; temporary password in $passwords, change it and add a TOTP app at the first login"
  log "Platform Console: https://$CONSOLE_HOST:8443"
}

cmd_status() {
  load_hosts
  for ip in "$APP_IP" "$VOICE_IP"; do
    log "$ip"
    remote "$ip" "docker ps --format 'table {{.Names}}\t{{.Status}}'"
  done
}

case "${1:-}" in
  init-env) cmd_init_env ;;
  build) cmd_build ;;
  data) cmd_data "${2:-}" ;;
  app) cmd_app ;;
  voice) cmd_voice ;;
  sim-carrier) cmd_sim_carrier ;;
  sim-softphones) cmd_sim_softphones ;;
  platform-operator) cmd_platform_operator "${2:-}" "${3:-}" ;;
  click-to-call) cmd_click_to_call "${2:-}" "${3:-}" ;;
  status) cmd_status ;;
  *) sed -n '2,23p' "$0"; exit 64 ;;
esac
