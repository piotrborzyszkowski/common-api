#!/usr/bin/env bash
#
# get-cognito-params.sh — print the Cognito user-pool id and app-client id a
# client needs (mobile app config, or COGNITO_* env vars for a local API run).
#
# There is nothing secret here: a user-pool id and a public app-client id are
# both safe to embed in a mobile binary (the client is created with
# generate_secret = false). This script just saves you digging them out of the
# console.
#
# Resolution order:
#   1. Terraform outputs   — authoritative, needs state access (S3 backend)
#   2. AWS CLI discovery   — by pool name "<prefix>-<environment>", used when
#                            Terraform state is unavailable (e.g. someone else
#                            deployed it)
#
# Usage:
#   ./scripts/deploy/get-cognito-params.sh                      # plants, dev
#   APP=chores ./scripts/deploy/get-cognito-params.sh
#   ENVIRONMENT=prod ./scripts/deploy/get-cognito-params.sh
#   ./scripts/deploy/get-cognito-params.sh --env-file plants/.env
#
#   eval "$(./scripts/deploy/get-cognito-params.sh)"            # export into the shell
#
# APP is one of: plants (default) | chores | users
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

: "${APP:=plants}"

ENV_FILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift 2 ;;
    -h|--help)  awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *)          die "unknown argument: $1" ;;
  esac
done

# Terraform output prefix and the pool's Terraform name_prefix differ for
# historical reasons (the plants pool is called "plantera").
case "${APP}" in
  plants) TF_PREFIX="plants_cognito";       POOL_PREFIX="plantera" ;;
  chores) TF_PREFIX="chores_cognito";       POOL_PREFIX="chores" ;;
  users)  TF_PREFIX="common_users_cognito"; POOL_PREFIX="common-users" ;;
  *)      die "unknown APP '${APP}' (expected: plants | chores | users)" ;;
esac

POOL_NAME="${POOL_PREFIX}-${ENVIRONMENT}"
require_cmd aws

USER_POOL_ID=""
CLIENT_ID=""

# ── 1. Terraform outputs ─────────────────────────────────────────────────────
if command -v terraform >/dev/null 2>&1; then
  log "trying Terraform outputs (${TF_PREFIX}_*) …"
  if tf_init >/dev/null 2>&1; then
    USER_POOL_ID="$(terraform -chdir="${TF_DIR}" output -raw "${TF_PREFIX}_user_pool_id" 2>/dev/null || true)"
    CLIENT_ID="$(terraform -chdir="${TF_DIR}" output -raw "${TF_PREFIX}_app_client_id" 2>/dev/null || true)"
  else
    warn "terraform init failed (no state access?) — falling back to AWS CLI"
  fi
else
  warn "terraform not installed — falling back to AWS CLI"
fi

# ── 2. AWS CLI discovery by pool name ────────────────────────────────────────
if [[ -z "${USER_POOL_ID}" ]]; then
  log "looking up user pool '${POOL_NAME}' in ${AWS_REGION} …"
  USER_POOL_ID="$(aws cognito-idp list-user-pools \
    --max-results 60 --region "${AWS_REGION}" \
    --query "UserPools[?Name=='${POOL_NAME}'].Id | [0]" \
    --output text 2>/dev/null || true)"
  [[ "${USER_POOL_ID}" == "None" ]] && USER_POOL_ID=""
  [[ -n "${USER_POOL_ID}" ]] || die "no Cognito user pool named '${POOL_NAME}' in ${AWS_REGION} (is it deployed? right ENVIRONMENT/AWS_REGION/profile?)"
fi

if [[ -z "${CLIENT_ID}" ]]; then
  log "looking up app client for ${USER_POOL_ID} …"
  # The Terraform client is named "<prefix>-<env>-api-client"; prefer that exact
  # match and fall back to the only client if the naming ever changes.
  CLIENT_ID="$(aws cognito-idp list-user-pool-clients \
    --user-pool-id "${USER_POOL_ID}" --max-results 60 --region "${AWS_REGION}" \
    --query "UserPoolClients[?ClientName=='${POOL_NAME}-api-client'].ClientId | [0]" \
    --output text 2>/dev/null || true)"
  if [[ -z "${CLIENT_ID}" || "${CLIENT_ID}" == "None" ]]; then
    CLIENT_ID="$(aws cognito-idp list-user-pool-clients \
      --user-pool-id "${USER_POOL_ID}" --max-results 60 --region "${AWS_REGION}" \
      --query 'UserPoolClients[0].ClientId' --output text 2>/dev/null || true)"
  fi
  [[ -n "${CLIENT_ID}" && "${CLIENT_ID}" != "None" ]] || die "user pool ${USER_POOL_ID} has no app client"
fi

log "app=${APP} environment=${ENVIRONMENT} region=${AWS_REGION} pool=${POOL_NAME}"

emit() {
  echo "COGNITO_USER_POOL_ID=${USER_POOL_ID}"
  echo "COGNITO_CLIENT_ID=${CLIENT_ID}"
}

if [[ -n "${ENV_FILE}" ]]; then
  mkdir -p "$(dirname "${ENV_FILE}")"
  touch "${ENV_FILE}"
  # Replace existing entries in place rather than appending duplicates.
  tmp="$(mktemp)"
  grep -vE '^(COGNITO_USER_POOL_ID|COGNITO_CLIENT_ID)=' "${ENV_FILE}" > "${tmp}" || true
  emit >> "${tmp}"
  mv "${tmp}" "${ENV_FILE}"
  log "wrote COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID to ${ENV_FILE}"
else
  emit
fi
