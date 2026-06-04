#!/usr/bin/env bash
# Populate (or rotate) the organizer OpenAI provider key in AWS Secrets Manager.
#
# The Terraform stack creates the secret *container*; this script writes its
# value so the real key never lives in Terraform state, the repo, or CI logs.
#
# Usage:
#   # read the key from an env var (preferred for CI):
#   OPENAI_API_KEY=sk-... ./scripts/deploy/set-openai-secret.sh
#
#   # or be prompted interactively (input hidden):
#   ./scripts/deploy/set-openai-secret.sh
#
# Env overrides:
#   ENVIRONMENT   deployment env (default: dev) — used to derive the secret name
#   SECRET_NAME   full secret name (default: common-api/<env>/organizer/openai)
#   AWS_REGION    region (default: us-east-1)
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_cmd aws
require_cmd jq

SECRET_NAME="${SECRET_NAME:-common-api/${ENVIRONMENT}/organizer/openai}"

# Resolve the key: env var if present, else hidden prompt. Never echoed.
KEY="${OPENAI_API_KEY:-}"
if [[ -z "${KEY}" ]]; then
  read -r -s -p "Enter OpenAI API key for ${SECRET_NAME}: " KEY
  echo >&2
fi
[[ -n "${KEY}" ]] || die "no key provided"

# Store as JSON ({"OPENAI_API_KEY": "..."}) to match the app's secret contract.
# jq builds the payload so the key is never interpolated into a logged string.
PAYLOAD="$(jq -nc --arg k "${KEY}" '{OPENAI_API_KEY: $k}')"

if aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
     --region "${AWS_REGION}" >/dev/null 2>&1; then
  log "Updating existing secret ${SECRET_NAME}..."
  aws secretsmanager put-secret-value \
    --secret-id "${SECRET_NAME}" \
    --secret-string "${PAYLOAD}" \
    --region "${AWS_REGION}" \
    --query 'VersionId' --output text >/dev/null
else
  log "Creating secret ${SECRET_NAME}..."
  aws secretsmanager create-secret \
    --name "${SECRET_NAME}" \
    --description "OpenAI provider API key for organizer recognition (${ENVIRONMENT})" \
    --secret-string "${PAYLOAD}" \
    --region "${AWS_REGION}" \
    --query 'ARN' --output text >/dev/null
fi

# Defensive: clear the key from the environment of this shell.
unset KEY PAYLOAD OPENAI_API_KEY
log "Secret ${SECRET_NAME} populated. (value not printed)"
log "Rotation = re-run this script with a new key; the app picks it up within ~10 min."
