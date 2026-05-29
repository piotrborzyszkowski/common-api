#!/usr/bin/env bash
# Tear down everything Terraform manages. DESTRUCTIVE — DynamoDB data is lost.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

warn "This will destroy ALL common-api AWS resources in region ${AWS_REGION} (env=${ENVIRONMENT})."
warn "DynamoDB tables, ECR images, Cognito user pools, the VPC — all gone."
read -r -p "Type 'destroy' to continue: " confirm
[[ "${confirm}" == "destroy" ]] || die "aborted."

cd "${TF_DIR}"
terraform destroy -input=false -auto-approve
log "Destroyed."
