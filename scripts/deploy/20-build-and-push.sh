#!/usr/bin/env bash
# Build linux/amd64 images for nginx + plants + chores and push them to ECR.
# Tags each image with both the short git SHA (IMAGE_TAG) and `latest`.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

cd "${TF_DIR}"
ecr_urls_json="$(terraform output -json ecr_repository_urls 2>/dev/null || echo 'null')"
case "${ecr_urls_json}" in
  ''|'null'|'{}') die "no ECR outputs found — run 10-bootstrap.sh first" ;;
esac

nginx_repo="$(echo "${ecr_urls_json}"     | jq -er .nginx)"     || die "ECR output missing .nginx"
plants_repo="$(echo "${ecr_urls_json}"    | jq -er .plants)"    || die "ECR output missing .plants"
chores_repo="$(echo "${ecr_urls_json}"    | jq -er .chores)"    || die "ECR output missing .chores"
organizer_repo="$(echo "${ecr_urls_json}" | jq -er .organizer)" || die "ECR output missing .organizer"
baking_repo="$(echo "${ecr_urls_json}"    | jq -er .baking)"    || die "ECR output missing .baking"

registry="$(ecr_registry)"
log "Logging in to ${registry}..."
aws ecr get-login-password --region "${AWS_REGION}" \
  | docker login --username AWS --password-stdin "${registry}"

build_push() {
  local context="$1" repo_url="$2" name="$3"
  local sha_uri="${repo_url}:${IMAGE_TAG}"
  local latest_uri="${repo_url}:latest"
  log "Building ${name} -> ${sha_uri}"
  # --platform linux/amd64 because Fargate is amd64 and dev machines may be arm64.
  docker buildx build \
    --platform linux/amd64 \
    --provenance=false \
    -t "${sha_uri}" \
    -t "${latest_uri}" \
    --push \
    "${context}"
  echo "${sha_uri}"
}

cd "${REPO_ROOT}"
PLANTS_URI="$(build_push plants       "${plants_repo}"    plants)"
CHORES_URI="$(build_push chores       "${chores_repo}"    chores)"
ORGANIZER_URI="$(build_push organizer "${organizer_repo}" organizer)"
BAKING_URI="$(build_push baking       "${baking_repo}"    baking)"
NGINX_URI="$( build_push nginx        "${nginx_repo}"     nginx)"

# Stash URIs so 30-deploy.sh picks them up.
cat > "${REPO_ROOT}/scripts/deploy/.image-uris" <<EOF
PLANTS_IMAGE_URI="${PLANTS_URI}"
CHORES_IMAGE_URI="${CHORES_URI}"
ORGANIZER_IMAGE_URI="${ORGANIZER_URI}"
BAKING_IMAGE_URI="${BAKING_URI}"
NGINX_IMAGE_URI="${NGINX_URI}"
IMAGE_TAG="${IMAGE_TAG}"
EOF
log "Image URIs written to scripts/deploy/.image-uris"
cat "${REPO_ROOT}/scripts/deploy/.image-uris"
