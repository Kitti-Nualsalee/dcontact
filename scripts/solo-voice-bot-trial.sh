#!/usr/bin/env bash
# #1365 5d: a voice flow hands real calls to voice bots over SIP on UAT Solo (customer 0810000004 calls 021000011)
#
#   bash scripts/solo-voice-bot-trial.sh [resolved,handoff,hangup,noanswer,left]
#
# Needs the VPN, ssh to the Solo VMs, solo.env, the bots' numbers on the sim carrier (`solo-uat.sh sim-carrier`), the
# sample bot (profile sample-bot) behind the endpoint "Sample services", and macOS (`say`, `afconvert`) for the prompts.
# Never prints secrets.
set -euo pipefail
SOLO_ENV="${SOLO_ENV:-$HOME/.config/dcontact-solo/solo.env}"
[[ -r "$SOLO_ENV" ]] || { echo "solo-voice-bot-trial: $SOLO_ENV is missing" >&2; exit 1; }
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
prompt "bot menu" "กด 1 บอตตอบจบ กด 2 บอตส่งต่อ กด 3 บอตวางสาย กด 4 บอตไม่รับสาย กด 5 วางสายระหว่างคุยกับบอต" # allow-thai: what the caller hears
prompt goodbye "ขอบคุณที่ใช้บริการ สวัสดีค่ะ" # allow-thai: what the caller hears
prompt "bot sorry" "ขออภัยค่ะ บอตไม่พร้อมให้บริการ" # allow-thai: what the caller hears
export VOICE_BOT_TRIAL_PROMPTS="$prompts" VOICE_BOT_TRIAL_STEPS="${1:-resolved,handoff,hangup,noanswer,left}"
export WEBCHAT_TRIAL_CONSOLE="https://$console_host" WEBCHAT_TRIAL_WORKSPACE="https://$workspace_host"
export WEBCHAT_TRIAL_HOST_RULES="MAP $console_host $voice_ip, MAP $workspace_host $voice_ip"
export TRIAL_CARRIER_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_DATA_IP)"
export TRIAL_APP_SSH="${SOLO_SSH_USER:-osdadmin}@$(value SOLO_APP_IP)" # the sample bot's log
WEBCHAT_TRIAL_AGENT_PASSWORD="$(value SOLO_AGENT_PASSWORD)"
WEBCHAT_TRIAL_ADMIN_PASSWORD="$(value SOLO_ADMIN_PASSWORD)"
export WEBCHAT_TRIAL_AGENT_PASSWORD WEBCHAT_TRIAL_ADMIN_PASSWORD
cd "$(dirname "$0")/../apps/workspace"
pnpm exec playwright test -c playwright.webchat-trial.config.ts voice-bot-trial
