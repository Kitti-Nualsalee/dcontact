#!/usr/bin/env bash
# #1112: Phone steps 1-3 on UAT Solo (agent1000 calls the sim carrier customer 0810000004; 0810000005 must be under DNC;
# step 3: 0810000004 calls the Phone number 021000013)
#
#   bash scripts/solo-phone-trial.sh [phone-call-trial|phone-ui-trial|phone-inbound-trial]   (default: all)
#
# Needs the VPN, ssh to the Solo VMs and solo.env. It signs in as agent1000 and makes real calls. Never prints secrets.
set -euo pipefail
SOLO_ENV="${SOLO_ENV:-$HOME/.config/dcontact-solo/solo.env}"
[[ -r "$SOLO_ENV" ]] || { echo "solo-phone-trial: $SOLO_ENV is missing" >&2; exit 1; }
value() { sed -n "s/^$1=//p" "$SOLO_ENV" | tail -1; }
workspace_host="$(value SOLO_WORKSPACE_HOST)"
export TRIAL_WORKSPACE="https://$workspace_host"
export TRIAL_HOST_RULES="MAP $workspace_host $(value SOLO_VOICE_IP)"
export TRIAL_CARRIER_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_DATA_IP)"
TRIAL_AGENT_PASSWORD="$(value SOLO_AGENT_PASSWORD)"
export TRIAL_AGENT_PASSWORD
cd "$(dirname "$0")/../apps/workspace"
exec pnpm exec playwright test -c playwright.phone-trial.config.ts "$@"
