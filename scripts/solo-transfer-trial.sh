#!/usr/bin/env bash
# #1267: real transfers between two queues on UAT Solo (customer 0810000004 of the sim carrier calls 021000011)
#
#   TRANSFER_TRIAL_DEVICES=<device of agent1000>,<device of agent1001> bash scripts/solo-transfer-trial.sh [chain,leave,restart,ringing,consult,wait,requeue,history]
#
# Needs the VPN, ssh to the Solo VMs, solo.env, CALL_TRANSFER=on and a D-Phone online for each Agent
# (apps/workspace/e2e-real/dphone-sign-in.mjs, one app and TRIAL_CDP_PORT each). First check that nobody else is
# testing: it takes over both Agents, the restart step restarts Telephony and the ringing step kills it. Never prints secrets.
set -euo pipefail
SOLO_ENV="${SOLO_ENV:-$HOME/.config/dcontact-solo/solo.env}"
[[ -r "$SOLO_ENV" ]] || { echo "solo-transfer-trial: $SOLO_ENV is missing" >&2; exit 1; }
value() { sed -n "s/^$1=//p" "$SOLO_ENV" | tail -1; }
console_host="$(value SOLO_CONSOLE_HOST)"
workspace_host="$(value SOLO_WORKSPACE_HOST)"
voice_ip="$(value SOLO_VOICE_IP)"
export TRANSFER_TRIAL_STEPS="${1:-chain,leave,restart,ringing,consult,wait,requeue,history}"
export WEBCHAT_TRIAL_CONSOLE="https://$console_host" WEBCHAT_TRIAL_WORKSPACE="https://$workspace_host"
export WEBCHAT_TRIAL_HOST_RULES="MAP $console_host $voice_ip, MAP $workspace_host $voice_ip"
export TRIAL_CARRIER_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_DATA_IP)"
export TRIAL_APP_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_APP_IP)"
WEBCHAT_TRIAL_AGENT_PASSWORD="$(value SOLO_AGENT_PASSWORD)"
WEBCHAT_TRIAL_ADMIN_PASSWORD="$(value SOLO_ADMIN_PASSWORD)"
export WEBCHAT_TRIAL_AGENT_PASSWORD WEBCHAT_TRIAL_ADMIN_PASSWORD
cd "$(dirname "$0")/../apps/workspace"
exec pnpm exec playwright test -c playwright.webchat-trial.config.ts call-transfer-trial
