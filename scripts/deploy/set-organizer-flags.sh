#!/usr/bin/env bash
# Create or update the organizer API feature-flag config object in S3.
#
# This is the operator-facing rollout control for backend-only organizer toggles
# (see organizer/src/services/featureFlags.ts). It is intentionally separate from
# the mobile app's S3 config so API rollout cadence is owned by common-api.
#
# The app loads this object on startup and refreshes it on a TTL — it is NOT a
# security control, just an operational toggle. Safe code defaults apply whenever
# the object is missing, unreachable, or malformed.
#
# Usage:
#   # write defaults (retry OFF) for dev:
#   S3_BUCKET=my-bucket ./scripts/deploy/set-organizer-flags.sh
#
#   # enable the high-res retry in prod:
#   S3_BUCKET=my-bucket ENVIRONMENT=prod HIGH_RES_RETRY=true \
#     ./scripts/deploy/set-organizer-flags.sh
#
#   # enable accessory suggestions in dev:
#   S3_BUCKET=my-bucket ACCESSORY_SUGGESTIONS=true \
#     ./scripts/deploy/set-organizer-flags.sh
#
# Env overrides:
#   S3_BUCKET             target bucket (required)
#   ENVIRONMENT           deployment env (default: dev) — used to derive the key
#   CONFIG_KEY            full object key (default: organizer/api/<env>/feature-flags.json)
#   HIGH_RES_RETRY        value for OrganizerRecognitionHighResRetryEnabled (default: false)
#   ACCESSORY_SUGGESTIONS value for OrganizerAccessorySuggestionsEnabled (default: false)
#   CONFIG_VERSION        config schema version (default: 1)
#   AWS_REGION            region (default: us-east-1)
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_cmd aws
require_cmd jq

: "${S3_BUCKET:?Set S3_BUCKET (target bucket for the flags object)}"

CONFIG_KEY="${CONFIG_KEY:-organizer/api/${ENVIRONMENT}/feature-flags.json}"
HIGH_RES_RETRY="${HIGH_RES_RETRY:-false}"
ACCESSORY_SUGGESTIONS="${ACCESSORY_SUGGESTIONS:-false}"
CONFIG_VERSION="${CONFIG_VERSION:-1}"

case "${HIGH_RES_RETRY}" in
  true | false) ;;
  *) die "HIGH_RES_RETRY must be 'true' or 'false' (got: ${HIGH_RES_RETRY})" ;;
esac

case "${ACCESSORY_SUGGESTIONS}" in
  true | false) ;;
  *) die "ACCESSORY_SUGGESTIONS must be 'true' or 'false' (got: ${ACCESSORY_SUGGESTIONS})" ;;
esac

# jq builds the JSON so values are typed correctly (booleans/numbers, not strings)
# and never shell-interpolated into the document.
PAYLOAD="$(jq -nc \
  --argjson version "${CONFIG_VERSION}" \
  --argjson retry "${HIGH_RES_RETRY}" \
  --argjson accessory "${ACCESSORY_SUGGESTIONS}" \
  '{version: $version, flags: {OrganizerRecognitionHighResRetryEnabled: $retry, OrganizerAccessorySuggestionsEnabled: $accessory}}')"

TMP_FILE="$(mktemp)"
trap 'rm -f "${TMP_FILE}"' EXIT
printf '%s\n' "${PAYLOAD}" > "${TMP_FILE}"

log "Writing s3://${S3_BUCKET}/${CONFIG_KEY} (OrganizerRecognitionHighResRetryEnabled=${HIGH_RES_RETRY}, OrganizerAccessorySuggestionsEnabled=${ACCESSORY_SUGGESTIONS})"
aws s3 cp \
  "${TMP_FILE}" \
  "s3://${S3_BUCKET}/${CONFIG_KEY}" \
  --region "${AWS_REGION}" \
  --content-type application/json \
  --cache-control "no-cache, max-age=30"

# Verify the object is readable back before declaring success.
aws s3api head-object \
  --bucket "${S3_BUCKET}" \
  --key "${CONFIG_KEY}" \
  --region "${AWS_REGION}" >/dev/null

log "Uploaded. Running tasks pick up the change within the refresh TTL (default 60s)."
log "Config: ${PAYLOAD}"
