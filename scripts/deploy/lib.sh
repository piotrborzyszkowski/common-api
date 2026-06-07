#!/usr/bin/env bash
# Shared helpers sourced by every numbered deploy script.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TF_DIR="${REPO_ROOT}/plants/infra/terraform"

# Defaults — override by exporting before running a script.
: "${AWS_REGION:=us-east-1}"
: "${ENVIRONMENT:=dev}"
_default_tag() {
  cd "${REPO_ROOT}" || return
  local sha
  if sha="$(git rev-parse --short HEAD 2>/dev/null)"; then
    # Append -dirty when the tree has uncommitted changes so successive deploys
    # from a dirty tree don't all push to the same tag.
    if ! git diff --quiet HEAD -- 2>/dev/null; then
      echo "${sha}-dirty-$(date -u +%H%M%S)"
    else
      echo "${sha}"
    fi
  else
    date -u +%Y%m%d%H%M%S
  fi
}
: "${IMAGE_TAG:=$(_default_tag)}"

export AWS_REGION ENVIRONMENT IMAGE_TAG

log()  { printf '\033[1;34m[deploy]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n'   "$*" >&2; }
die()  { printf '\033[1;31m[error]\033[0m %s\n'  "$*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

aws_account_id() {
  aws sts get-caller-identity --query Account --output text
}

ecr_registry() {
  echo "$(aws_account_id).dkr.ecr.${AWS_REGION}.amazonaws.com"
}

# ── Remote state (S3 + DynamoDB lock) ────────────────────────────────────────
# Names derive from the account ID so they're globally unique with no per-account
# editing. Override by exporting TF_STATE_BUCKET / TF_STATE_LOCK_TABLE / TF_STATE_KEY.
tf_state_bucket()     { echo "${TF_STATE_BUCKET:-common-api-tfstate-$(aws_account_id)}"; }
tf_state_lock_table() { echo "${TF_STATE_LOCK_TABLE:-common-api-tflock}"; }
tf_state_key()        { echo "${TF_STATE_KEY:-${ENVIRONMENT}/terraform.tfstate}"; }

# Initialise Terraform against the partial S3 backend declared in providers.tf.
# -reconfigure keeps it idempotent across runs and fresh CI runners with no local
# .terraform dir. The bucket + lock table must already exist (05-bootstrap-state.sh).
tf_init() {
  cd "${TF_DIR}"
  terraform init -input=false -reconfigure \
    -backend-config="bucket=$(tf_state_bucket)" \
    -backend-config="key=$(tf_state_key)" \
    -backend-config="region=${AWS_REGION}" \
    -backend-config="dynamodb_table=$(tf_state_lock_table)"
}
