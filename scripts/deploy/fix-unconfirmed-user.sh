#!/usr/bin/env bash
#
# fix-unconfirmed-user.sh — rescue an account stuck in Cognito's UNCONFIRMED
# state (registered, but the emailed code was never entered).
#
# That state is a dead end for the user: login fails with
# UserNotConfirmedException, re-registering fails with UsernameExistsException,
# and password reset fails with InvalidParameterException — because the email
# was never verified, Cognito has no verified channel to send a reset code to.
# The normal in-app fix is ResendConfirmationCode; this script is the admin
# escape hatch for accounts that are already wedged (or for dev churn).
#
# Actions:
#   confirm (default)  admin-confirm-sign-up + mark email_verified=true, so the
#                      user can log in with the password they already chose AND
#                      future password resets work.
#   --resend           send a fresh confirmation code (non-admin, what the app
#                      should be doing itself).
#   --delete           remove the account entirely so the email can register
#                      again from scratch. Destructive; prompts unless --yes.
#   --status           show the user's status and attributes, change nothing.
#
# Usage:
#   ./scripts/deploy/fix-unconfirmed-user.sh someone@example.com
#   ./scripts/deploy/fix-unconfirmed-user.sh someone@example.com --status
#   ./scripts/deploy/fix-unconfirmed-user.sh someone@example.com --resend
#   ./scripts/deploy/fix-unconfirmed-user.sh someone@example.com --delete --yes
#   APP=users ENVIRONMENT=prod ./scripts/deploy/fix-unconfirmed-user.sh a@b.com
#
# APP is one of: plants (default) | chores | users
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

: "${APP:=plants}"

EMAIL=""
ACTION="confirm"
ASSUME_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --status)  ACTION="status";  shift ;;
    --resend)  ACTION="resend";  shift ;;
    --delete)  ACTION="delete";  shift ;;
    --confirm) ACTION="confirm"; shift ;;
    --yes|-y)  ASSUME_YES=1;     shift ;;
    -h|--help) awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*)        die "unknown flag: $1" ;;
    *)         [[ -z "${EMAIL}" ]] || die "unexpected argument: $1"; EMAIL="$1"; shift ;;
  esac
done

[[ -n "${EMAIL}" ]] || die "usage: $0 <email> [--status|--resend|--confirm|--delete]"
require_cmd aws

# Reuse the pool/client resolution rather than duplicating the APP mapping.
COGNITO_USER_POOL_ID=""
COGNITO_CLIENT_ID=""
params="$(APP="${APP}" "${SCRIPT_DIR}/get-cognito-params.sh" 2>/dev/null)" \
  || die "could not resolve the Cognito pool (run get-cognito-params.sh on its own to see why)"
eval "${params}"
[[ -n "${COGNITO_USER_POOL_ID}" ]] || die "no user pool id resolved for APP=${APP}"

log "app=${APP} environment=${ENVIRONMENT} pool=${COGNITO_USER_POOL_ID} user=${EMAIL}"

show_status() {
  aws cognito-idp admin-get-user \
    --user-pool-id "${COGNITO_USER_POOL_ID}" \
    --username "${EMAIL}" \
    --region "${AWS_REGION}" \
    --query '{Status:UserStatus,Enabled:Enabled,Created:UserCreateDate,Attributes:UserAttributes}' \
    --output table
}

case "${ACTION}" in
  status)
    show_status
    ;;

  resend)
    # Non-admin call — exactly what the mobile app should do on
    # UserNotConfirmedException. Needs the app client id, not admin rights.
    [[ -n "${COGNITO_CLIENT_ID}" ]] || die "no app client id resolved for APP=${APP}"
    aws cognito-idp resend-confirmation-code \
      --client-id "${COGNITO_CLIENT_ID}" \
      --username "${EMAIL}" \
      --region "${AWS_REGION}" >/dev/null
    log "confirmation code re-sent to ${EMAIL}"
    ;;

  confirm)
    aws cognito-idp admin-confirm-sign-up \
      --user-pool-id "${COGNITO_USER_POOL_ID}" \
      --username "${EMAIL}" \
      --region "${AWS_REGION}" >/dev/null 2>&1 \
      || warn "admin-confirm-sign-up failed (already confirmed?) — continuing to verify the email"

    # Confirming alone leaves email_verified=false, which keeps password reset
    # broken forever. Set it explicitly so the account is fully recovered.
    aws cognito-idp admin-update-user-attributes \
      --user-pool-id "${COGNITO_USER_POOL_ID}" \
      --username "${EMAIL}" \
      --user-attributes Name=email_verified,Value=true \
      --region "${AWS_REGION}" >/dev/null

    log "confirmed ${EMAIL} and marked its email verified — it can log in with the existing password"
    show_status
    ;;

  delete)
    if [[ "${ASSUME_YES}" -ne 1 ]]; then
      warn "about to PERMANENTLY DELETE ${EMAIL} from pool ${COGNITO_USER_POOL_ID} (${ENVIRONMENT})"
      read -r -p "type the email again to confirm: " typed
      [[ "${typed}" == "${EMAIL}" ]] || die "aborted (input did not match)"
    fi
    aws cognito-idp admin-delete-user \
      --user-pool-id "${COGNITO_USER_POOL_ID}" \
      --username "${EMAIL}" \
      --region "${AWS_REGION}" >/dev/null
    log "deleted ${EMAIL} — the address can register again from scratch"
    ;;
esac
