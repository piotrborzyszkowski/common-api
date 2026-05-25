#!/usr/bin/env bash
# Shared helpers sourced by every numbered deploy script.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TF_DIR="${REPO_ROOT}/plants/infra/terraform"

# Defaults — override by exporting before running a script.
: "${AWS_REGION:=us-east-1}"
: "${ENVIRONMENT:=dev}"
: "${IMAGE_TAG:=$(cd "${REPO_ROOT}" && git rev-parse --short HEAD 2>/dev/null || date -u +%Y%m%d%H%M%S)}"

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
