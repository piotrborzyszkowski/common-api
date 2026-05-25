#!/usr/bin/env bash
# Bootstrap step: create only the ECR repositories. Run once per AWS account.
#
# Why split this out: we need ECR URIs to tag and push images, but those URIs
# come from Terraform outputs. By targeting just the ECR module here, the
# build-and-push script can use real URIs without needing the rest of the
# infra to exist yet.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

cd "${TF_DIR}"

if [[ ! -f terraform.tfvars ]]; then
  log "terraform.tfvars not found — copying from terraform.tfvars.example"
  cp terraform.tfvars.example terraform.tfvars
  warn "Edit ${TF_DIR}/terraform.tfvars before continuing if you want a custom domain."
fi

log "terraform init..."
terraform init -input=false

log "terraform apply -target=module.ecr (creates ECR repos only)..."
terraform apply -input=false -auto-approve -target=module.ecr

log "ECR repositories:"
terraform output -json ecr_repository_urls | jq .
