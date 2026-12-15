#!/usr/bin/env bash
# #1248: real calls through a voice flow on UAT Solo (customer 0810000004 of the sim carrier calls 021000011)
#
#   bash scripts/solo-voice-flow-trial.sh [silent,number,agent,restart,away,many,sensitive,restore]
#
# Needs the VPN, ssh to the Solo VMs, solo.env and macOS (`say`, `afconvert`) for the prompts. The agent step also needs
# a D-Phone of agent1000 online (WEBCHAT_TRIAL_DEVICE, see apps/workspace/e2e-real/dphone-sign-in.mjs).
# Never prints secrets.
set -euo pipefail
SOLO_ENV="${SOLO_ENV:-$HOME/.config/dcontact-solo/solo.env}"
[[ -r "$SOLO_ENV" ]] || { echo "solo-voice-flow-trial: $SOLO_ENV is missing" >&2; exit 1; }
value() { sed -n "s/^$1=//p" "$SOLO_ENV" | tail -1; }
console_host="$(value SOLO_CONSOLE_HOST)"
workspace_host="$(value SOLO_WORKSPACE_HOST)"
voice_ip="$(value SOLO_VOICE_IP)"
prompts="$(mktemp -d)"
trap 'rm -rf "$prompts"' EXIT
prompt() { # prompt <name> <text>
  say -v "${TRIAL_VOICE:-Kanya}" -o "$prompts/$1.aiff" "$2"
  afconvert -f WAVE -d LEI16@8000 -c 1 "$prompts/$1.aiff" "$prompts/$1.wav"
}
prompt greeting "สวัสดีค่ะ ยินดีต้อนรับสู่ดีคอนแทค" # allow-thai: what the caller hears
prompt menu "กด 1 สำหรับสมาชิก กด 0 เพื่อคุยกับเจ้าหน้าที่" # allow-thai: what the caller hears
prompt "member number" "กรุณากดหมายเลขสมาชิก แล้วกดสี่เหลี่ยม" # allow-thai: what the caller hears
prompt goodbye "ขอบคุณที่ใช้บริการ สวัสดีค่ะ" # allow-thai: what the caller hears
export VOICE_FLOW_TRIAL_PROMPTS="$prompts" VOICE_FLOW_TRIAL_STEPS="${1:-silent,number,agent}"
export WEBCHAT_TRIAL_CONSOLE="https://$console_host" WEBCHAT_TRIAL_WORKSPACE="https://$workspace_host"
export WEBCHAT_TRIAL_HOST_RULES="MAP $console_host $voice_ip, MAP $workspace_host $voice_ip"
export TRIAL_CARRIER_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_DATA_IP)"
export TRIAL_APP_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_APP_IP)" # the restart and away steps
WEBCHAT_TRIAL_AGENT_PASSWORD="$(value SOLO_AGENT_PASSWORD)"
WEBCHAT_TRIAL_ADMIN_PASSWORD="$(value SOLO_ADMIN_PASSWORD)"
export WEBCHAT_TRIAL_AGENT_PASSWORD WEBCHAT_TRIAL_ADMIN_PASSWORD
cd "$(dirname "$0")/../apps/workspace"
pnpm exec playwright test -c playwright.webchat-trial.config.ts voice-flow-trial
