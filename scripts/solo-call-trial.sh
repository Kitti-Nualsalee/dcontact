#!/usr/bin/env bash
# #1126: real calls on UAT Solo through the sim carrier (agent1000 and the simulated customer 0810000004)
#
#   bash scripts/solo-call-trial.sh [inbound,link,preview,callback]
#
# Needs the VPN, ssh to the Solo VMs and solo.env. It takes over agent1000 and adds calls, a campaign and a callback
# to the demo tenant, so first check that nobody else is testing. Never prints secrets.
# TRIAL_CONTACT_IDS: contacts of the preview campaign (default: Sim Customer 0810000004, and 0810000005 which has no consent)
set -euo pipefail
SOLO_ENV="${SOLO_ENV:-$HOME/.config/dcontact-solo/solo.env}"
[[ -r "$SOLO_ENV" ]] || { echo "solo-call-trial: $SOLO_ENV is missing" >&2; exit 1; }
value() { sed -n "s/^$1=//p" "$SOLO_ENV" | tail -1; }
console_host="$(value SOLO_CONSOLE_HOST)"
workspace_host="$(value SOLO_WORKSPACE_HOST)"
voice_ip="$(value SOLO_VOICE_IP)"
export TRIAL_STEPS="${1:-inbound,link,preview,callback}"
export TRIAL_CONSOLE="https://$console_host" TRIAL_WORKSPACE="https://$workspace_host"
export TRIAL_HOST_RULES="MAP $console_host $voice_ip, MAP $workspace_host $voice_ip"
export TRIAL_CARRIER_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_DATA_IP)"
export TRIAL_CONSOLE_SIGN_IN="${TRIAL_CONSOLE_SIGN_IN:-เข้าสู่ระบบ|Sign in}" # allow-thai: the Console's sign-in button
export TRIAL_CONTACT_IDS="${TRIAL_CONTACT_IDS:-2ceb282e-e7e7-4c3c-881a-53a156ad2183,48091aaa-db5f-47d5-853b-1e8a263995d2}"
TRIAL_AGENT_PASSWORD="$(value SOLO_AGENT_PASSWORD)"
TRIAL_ADMIN_PASSWORD="$(value SOLO_ADMIN_PASSWORD)"
export TRIAL_AGENT_PASSWORD TRIAL_ADMIN_PASSWORD
cd "$(dirname "$0")/../apps/workspace"
exec pnpm exec playwright test -c playwright.outside-call-trial.config.ts
