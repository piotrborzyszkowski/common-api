#!/usr/bin/env bash
# Verify local tooling and AWS credentials before any deployment step.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

log "Checking local tooling..."
require_cmd aws
require_cmd docker
require_cmd terraform
require_cmd jq
require_cmd git

aws --version
docker version --format '{{.Client.Version}}' >/dev/null || die "docker daemon is not running"
echo "docker:    $(docker version --format '{{.Client.Version}}')"
echo "terraform: $(terraform version | head -1)"
echo "jq:        $(jq --version)"

log "Checking AWS credentials..."
caller="$(aws sts get-caller-identity --output json)" || die "aws sts get-caller-identity failed — configure credentials"
echo "${caller}" | jq .

account_id="$(echo "${caller}" | jq -r .Account)"
log "Account: ${account_id}   Region: ${AWS_REGION}   Env: ${ENVIRONMENT}   Image tag: ${IMAGE_TAG}"

log "Probing region reachability..."
aws ec2 describe-regions --region "${AWS_REGION}" --region-names "${AWS_REGION}" >/dev/null \
  || die "cannot reach region ${AWS_REGION} — typo or missing permission?"

log "Prereqs OK."
