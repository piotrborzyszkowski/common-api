#!/usr/bin/env bash
#
# dothemagic.sh — send a photo to the organizer recognition API and show the result.
#
# Usage:
#   ./dothemagic.sh ./myphoto.jpg
#
# Configuration (override via environment variables):
#   API_URL    Base URL of the API.            default: http://localhost:3003
#              - Local dev (service directly):  http://localhost:3003
#              - Through nginx / deployed:       https://api.example.com/organizer
#   APP_KEY    App key sent as X-App-Key.        default: dev-local-key
#
# Examples:
#   ./dothemagic.sh photo.jpg
#   APP_KEY=my-real-key API_URL=https://api.nobssoftware.eu/organizer ./dothemagic.sh photo.jpg
#
set -euo pipefail

API_URL="${API_URL:-http://localhost:3003}"
APP_KEY="${APP_KEY:-dev-local-key}"

# ── Args ───────────────────────────────────────────────────────────────────
if [[ $# -lt 1 ]]; then
  echo "usage: $0 <path-to-image>" >&2
  exit 64
fi

PHOTO="$1"
if [[ ! -f "$PHOTO" ]]; then
  echo "error: file not found: $PHOTO" >&2
  exit 66
fi

command -v curl   >/dev/null 2>&1 || { echo "error: curl is required" >&2; exit 69; }
command -v base64 >/dev/null 2>&1 || { echo "error: base64 is required" >&2; exit 69; }

# ── Guess MIME type from the extension ──────────────────────────────────────
case "$(echo "${PHOTO##*.}" | tr '[:upper:]' '[:lower:]')" in
  jpg|jpeg) MIME="image/jpeg" ;;
  png)      MIME="image/png"  ;;
  webp)     MIME="image/webp" ;;
  heic)     MIME="image/heic" ;;
  gif)      MIME="image/gif"  ;;
  *)        MIME="application/octet-stream" ;;
esac

# ── Build the JSON request body ─────────────────────────────────────────────
# macOS base64 does not wrap lines, but strip any newlines just to be safe.
B64="$(base64 < "$PHOTO" | tr -d '\n')"

REQUEST_BODY="$(mktemp -t dothemagic)"
trap 'rm -f "$REQUEST_BODY"' EXIT
printf '{"image":"%s","mimeType":"%s"}' "$B64" "$MIME" > "$REQUEST_BODY"

ENDPOINT="${API_URL%/}/v1/recognition/recognize"

echo "→ POST $ENDPOINT  ($PHOTO, $MIME, $(wc -c < "$PHOTO" | tr -d ' ') bytes)" >&2

# ── Call the API ────────────────────────────────────────────────────────────
RESPONSE="$(curl -sS -X POST "$ENDPOINT" \
  -H "Content-Type: application/json" \
  -H "X-App-Key: ${APP_KEY}" \
  --data-binary "@${REQUEST_BODY}" \
  -w $'\n%{http_code}')"

HTTP_CODE="${RESPONSE##*$'\n'}"
BODY="${RESPONSE%$'\n'*}"

# ── Pretty-print (jq → python → raw) ────────────────────────────────────────
pretty() {
  if command -v jq >/dev/null 2>&1; then
    echo "$1" | jq .
  elif command -v python3 >/dev/null 2>&1; then
    echo "$1" | python3 -m json.tool
  else
    echo "$1"
  fi
}

echo "← HTTP $HTTP_CODE" >&2
pretty "$BODY"

# Non-2xx → non-zero exit so it composes in pipelines.
[[ "$HTTP_CODE" == 2* ]]
