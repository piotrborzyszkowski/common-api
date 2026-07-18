#!/usr/bin/env bash
# Apply the full Terraform stack with the image URIs from 20-build-and-push.sh.
#
# If $DOMAIN is set (default: nobssoftware.eu), this deploy includes HTTPS via
# CloudFront + ACM. Cert issuance requires the registrar to delegate the
# domain's NS records to the AWS hosted zone we create — on the first run we
# stop after creating the zone, print the NS records, and ask the operator
# to delegate and re-run.
#
# Override via env:
#   DOMAIN=""                      → HTTP-only via the task public IP
#   DOMAIN="example.com"           → use that domain instead of nobssoftware.eu
#   SKIP_NS_WAIT=1                 → don't pause for NS delegation (CI/non-interactive)
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ -f "${REPO_ROOT}/scripts/deploy/.image-uris" ]] || die "missing .image-uris — run 20-build-and-push.sh first"
# shellcheck disable=SC1091
source "${REPO_ROOT}/scripts/deploy/.image-uris"

: "${DOMAIN:=nobssoftware.eu}"

cd "${TF_DIR}"

tf_apply() {
  terraform apply -input=false -auto-approve \
    -var "domain_name=${DOMAIN}" \
    -var "nginx_container_image=${NGINX_IMAGE_URI}" \
    -var "plants_container_image=${PLANTS_IMAGE_URI}" \
    -var "chores_container_image=${CHORES_IMAGE_URI}" \
    -var "organizer_container_image=${ORGANIZER_IMAGE_URI}" \
    -var "baking_container_image=${BAKING_IMAGE_URI}" \
    "$@"
}

zone_delegated() {
  # Returns 0 when the registrar has switched delegation to Route 53 — i.e.
  # at least one AWS-assigned nameserver is seen in a public NS lookup for
  # the apex of $DOMAIN. We try several resolvers because their caches can
  # lag each other by minutes during propagation.
  local ns
  ns="$(terraform output -json route53_nameservers 2>/dev/null \
    | jq -r 'if . == null then empty else .[0] end' \
    | sed 's/\.$//')" || return 1
  [[ -z "${ns}" ]] && return 1
  local resolver
  for resolver in "" "@1.1.1.1" "@8.8.8.8" "@9.9.9.9"; do
    # shellcheck disable=SC2086
    if dig +short +time=3 +tries=1 NS "${DOMAIN}" ${resolver} \
        | sed 's/\.$//' \
        | grep -qiFx "${ns}"; then
      return 0
    fi
  done
  return 1
}

# Always init before applying: -reconfigure makes it idempotent, and it (re)installs
# any modules added to main.tf since the last run. Without this, adding a new module
# (e.g. plants_secrets) fails apply with "Module not installed" until init is re-run.
log "terraform init (install modules + S3 backend)..."
tf_init

if [[ -n "${DOMAIN}" ]]; then
  log "Phase 1/3: ensure Route 53 hosted zone for ${DOMAIN} exists..."
  tf_apply -target=module.dns_lambda

  if ! zone_delegated && [[ "${SKIP_NS_WAIT:-0}" != "1" ]]; then
    log "Nameserver delegation not detected yet."
    log "Set these 4 nameservers at your registrar for ${DOMAIN}:"
    terraform output -json route53_nameservers | jq -r '.[]' | sed 's/^/    /'
    log ""
    log "Once the registrar shows the AWS nameservers, verify locally:"
    log "    dig NS ${DOMAIN} +short"
    log ""
    log "Then re-run this script to continue (apply cert + CloudFront + ECS)."
    exit 0
  fi
  log "Nameserver delegation looks live. Continuing."
fi

log "Phase 2/3: full terraform apply (cert validation may take a few minutes)..."
tf_apply

cluster="$(terraform output -raw ecs_cluster_name)"
service="$(terraform output -raw ecs_service_name)"

log "Phase 3/3: waiting for ECS service to stabilize (2-5 minutes)..."
aws ecs wait services-stable \
  --cluster "${cluster}" \
  --services "${service}" \
  --region "${AWS_REGION}"

log "Service stable."
log "Public URL: $(terraform output -raw service_url)"
log "Origin URL: $(terraform output -raw origin_url)"
