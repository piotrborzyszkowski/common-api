#!/usr/bin/env bash
# Populate (or rotate) the organizer app keys in AWS SSM Parameter Store.
#
# These are the app-LEVEL keys the mobile client sends as `X-App-Key`. They gate
# anonymous abuse of the recognition endpoint; they are NOT per-user auth. The
# Terraform stack does not create this parameter (its value is a secret), so
# this script seeds/rotates it. Stored as a JSON array so multiple keys are
# valid at once — which is what makes zero-downtime rotation possible.
#
# Usage:
#   # generate a fresh random key and ADD it (default):
#   ./scripts/deploy/set-app-keys.sh
#
#   # add a specific key from an env var (e.g. CI):
#   APP_KEY=my-key ./scripts/deploy/set-app-keys.sh
#
#   # REPLACE all existing keys with a single new one (revokes the rest):
#   MODE=replace ./scripts/deploy/set-app-keys.sh
#
#   # remove one key (rotation step 2, after clients have adopted the new one):
#   MODE=remove APP_KEY=old-key ./scripts/deploy/set-app-keys.sh
#
# Env overrides:
#   ENVIRONMENT   deployment env (default: dev) — used to derive the param name
#   PARAM_NAME    full SSM parameter name (default: /common-api/<env>/organizer/app-keys)
#   AWS_REGION    region (default: us-east-1)
#   MODE          add (default) | replace | remove
#   APP_KEY       key value to add/remove; if empty in add/replace mode, one is generated
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_cmd aws
require_cmd jq

PARAM_NAME="${PARAM_NAME:-/common-api/${ENVIRONMENT}/organizer/app-keys}"
MODE="${MODE:-add}"

# Read the existing keys (JSON array). Missing param → empty array.
current_json() {
  local raw
  if raw="$(aws ssm get-parameter --name "${PARAM_NAME}" --with-decryption \
              --region "${AWS_REGION}" --query Parameter.Value --output text 2>/dev/null)"; then
    # Accept either a JSON array or a CSV; normalize to a JSON array.
    if printf '%s' "${raw}" | jq -e 'type == "array"' >/dev/null 2>&1; then
      printf '%s' "${raw}"
    else
      printf '%s' "${raw}" | jq -Rc 'split(",") | map(gsub("^\\s+|\\s+$";"")) | map(select(length > 0))'
    fi
  else
    echo '[]'
  fi
}

GENERATED=""
resolve_key() {
  KEY="${APP_KEY:-}"
  if [[ -z "${KEY}" ]]; then
    KEY="$(openssl rand -hex 32)"
    GENERATED="1"
  fi
}

CURRENT="$(current_json)"

case "${MODE}" in
  add)
    resolve_key
    UPDATED="$(printf '%s' "${CURRENT}" | jq -c --arg k "${KEY}" '. + [$k] | unique')"
    ;;
  replace)
    resolve_key
    UPDATED="$(jq -nc --arg k "${KEY}" '[$k]')"
    ;;
  remove)
    [[ -n "${APP_KEY:-}" ]] || die "MODE=remove requires APP_KEY=<key-to-remove>"
    KEY="${APP_KEY}"
    UPDATED="$(printf '%s' "${CURRENT}" | jq -c --arg k "${KEY}" 'map(select(. != $k))')"
    ;;
  *)
    die "unknown MODE: ${MODE} (expected add|replace|remove)"
    ;;
esac

aws ssm put-parameter \
  --name "${PARAM_NAME}" \
  --type SecureString \
  --value "${UPDATED}" \
  --overwrite \
  --region "${AWS_REGION}" \
  --query 'Version' --output text >/dev/null

COUNT="$(printf '%s' "${UPDATED}" | jq 'length')"
log "Parameter ${PARAM_NAME} updated (${COUNT} key(s) now valid)."
log "The service picks up changes within its cache TTL (~5 min); no redeploy needed."

# Only print a key value when we generated it — an operator needs it once to
# hand to the client. Pre-supplied keys are never echoed.
if [[ -n "${GENERATED}" ]]; then
  log "New app key (store it now — it is not retrievable in plaintext later):"
  printf '%s\n' "${KEY}"
fi

unset KEY APP_KEY UPDATED CURRENT
