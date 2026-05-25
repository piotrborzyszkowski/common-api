#!/usr/bin/env bash
# Apply the full Terraform stack with the image URIs from 20-build-and-push.sh,
# then force a new ECS deployment so the running task picks up the new images.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ -f "${REPO_ROOT}/scripts/deploy/.image-uris" ]] || die "missing .image-uris — run 20-build-and-push.sh first"
# shellcheck disable=SC1091
source "${REPO_ROOT}/scripts/deploy/.image-uris"

cd "${TF_DIR}"

log "terraform apply (full stack)..."
terraform apply -input=false -auto-approve \
  -var "nginx_container_image=${NGINX_IMAGE_URI}" \
  -var "plants_container_image=${PLANTS_IMAGE_URI}" \
  -var "chores_container_image=${CHORES_IMAGE_URI}"

cluster="$(terraform output -raw ecs_cluster_name)"
service="$(terraform output -raw ecs_service_name)"

# terraform apply already updated the service to the new task definition revision;
# wait for the rolling deploy to settle before we hand off to verify.
log "Waiting for service to stabilize (this typically takes 2-5 minutes)..."
aws ecs wait services-stable \
  --cluster "${cluster}" \
  --services "${service}" \
  --region "${AWS_REGION}"

log "Service stable."
terraform output service_url
if terraform output -json route53_nameservers 2>/dev/null | jq -e '. != null' >/dev/null; then
  log "Route 53 nameservers (set these at your registrar):"
  terraform output -json route53_nameservers | jq -r '.[]'
fi
