#!/usr/bin/env bash
# One-time: create the S3 bucket + DynamoDB lock table that back Terraform's
# remote state, then (if a local state file exists) migrate it into S3.
#
# Run this once per AWS account, with admin-ish credentials, BEFORE the first
# CI deploy. It is idempotent — safe to re-run; existing resources are left
# alone. After this, every `terraform init` (local or CI) uses the S3 backend
# via scripts/deploy/lib.sh:tf_init.
#
# Override names by exporting TF_STATE_BUCKET / TF_STATE_LOCK_TABLE.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_cmd aws

BUCKET="$(tf_state_bucket)"
TABLE="$(tf_state_lock_table)"

log "State bucket: ${BUCKET}"
log "Lock table:   ${TABLE}"
log "Region:       ${AWS_REGION}"

# ── S3 bucket ────────────────────────────────────────────────────────────────
if aws s3api head-bucket --bucket "${BUCKET}" >/dev/null 2>&1; then
  log "Bucket already exists — skipping create."
else
  log "Creating bucket ${BUCKET}..."
  # us-east-1 must NOT pass a LocationConstraint; every other region must.
  if [[ "${AWS_REGION}" == "us-east-1" ]]; then
    aws s3api create-bucket --bucket "${BUCKET}" --region "${AWS_REGION}"
  else
    aws s3api create-bucket --bucket "${BUCKET}" --region "${AWS_REGION}" \
      --create-bucket-configuration "LocationConstraint=${AWS_REGION}"
  fi
fi

log "Enabling versioning + encryption + public-access block..."
aws s3api put-bucket-versioning --bucket "${BUCKET}" \
  --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket "${BUCKET}" \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
aws s3api put-public-access-block --bucket "${BUCKET}" \
  --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

# ── DynamoDB lock table ──────────────────────────────────────────────────────
if aws dynamodb describe-table --table-name "${TABLE}" --region "${AWS_REGION}" >/dev/null 2>&1; then
  log "Lock table already exists — skipping create."
else
  log "Creating lock table ${TABLE}..."
  aws dynamodb create-table --table-name "${TABLE}" \
    --attribute-definitions AttributeName=LockID,AttributeType=S \
    --key-schema AttributeName=LockID,KeyType=HASH \
    --billing-mode PAY_PER_REQUEST --region "${AWS_REGION}" >/dev/null
  log "Waiting for table to become ACTIVE..."
  aws dynamodb wait table-exists --table-name "${TABLE}" --region "${AWS_REGION}"
fi

# ── Migrate any pre-existing local state into S3 ─────────────────────────────
if [[ -f "${TF_DIR}/terraform.tfstate" ]]; then
  warn "Found local ${TF_DIR}/terraform.tfstate."
  warn "Running tf_init will offer to copy it into S3 — answer 'yes' when prompted."
  ( cd "${TF_DIR}" && terraform init -reconfigure \
      -backend-config="bucket=${BUCKET}" \
      -backend-config="key=$(tf_state_key)" \
      -backend-config="region=${AWS_REGION}" \
      -backend-config="dynamodb_table=${TABLE}" )
else
  log "No local state to migrate — initialising fresh S3 backend..."
  tf_init
fi

log "Remote state bootstrap complete."
log "Bucket: ${BUCKET}   Table: ${TABLE}   Key: $(tf_state_key)"
