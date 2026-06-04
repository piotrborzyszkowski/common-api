#!/usr/bin/env bash
#
# run-local.sh — one-command local boot for the organizer recognition API.
#
# Automation-first local dev path (ClickUp 869dggv6x). It:
#   1. ensures organizer/.env exists (seeded from .env.example on first run),
#   2. installs node deps if needed,
#   3. (optional) starts a local DynamoDB in Docker and creates the taxonomy
#      table — only when USE_DDB=1 and Docker is available,
#   4. starts the service (npm run dev), defaulting to the network-free `mock`
#      vision provider so it runs with zero secrets out of the box.
#
# This is LOCAL-ONLY. It never touches AWS, SSM, or Secrets Manager — the
# deployed secret-retrieval path (task IAM role → Secrets Manager / SSM) is
# entirely separate and unchanged.
#
# Usage:
#   ./run-local.sh                 # mock provider, no DynamoDB — instant smoke test
#   PROVIDER=openai OPENAI_API_KEY=sk-... ./run-local.sh   # real model
#   USE_DDB=1 ./run-local.sh       # also spin up local DynamoDB + create table
#
# Env knobs:
#   PROVIDER        mock (default) | openai
#   OPENAI_API_KEY  required only when PROVIDER=openai (written into .env)
#   USE_DDB         1 to start local DynamoDB in Docker (default: 0)
#   DDB_PORT        local DynamoDB port (default: 8000)
#   APP_KEY         app key required by the endpoint (default: dev-local-key)
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

log()  { printf '\033[1;34m[local]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n'  "$*" >&2; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

PROVIDER="${PROVIDER:-mock}"
USE_DDB="${USE_DDB:-0}"
DDB_PORT="${DDB_PORT:-8000}"
APP_KEY="${APP_KEY:-dev-local-key}"

# ── 1. .env bootstrap ───────────────────────────────────────────────────────
if [[ ! -f .env ]]; then
  log "No .env found — seeding from .env.example"
  cp .env.example .env
fi

# Helper: set or replace a KEY=VALUE line in .env (portable sed for macOS/Linux).
set_env() {
  local key="$1" val="$2"
  if grep -qE "^${key}=" .env; then
    # Use a temp file to stay portable across BSD/GNU sed.
    grep -vE "^${key}=" .env > .env.tmp && mv .env.tmp .env
  fi
  printf '%s=%s\n' "${key}" "${val}" >> .env
}

set_env ORGANIZER_VISION_PROVIDER "${PROVIDER}"
set_env ORGANIZER_APP_KEYS "${APP_KEY}"

if [[ "${PROVIDER}" == "openai" ]]; then
  if [[ -n "${OPENAI_API_KEY:-}" ]]; then
    set_env ORGANIZER_VISION_API_KEY "${OPENAI_API_KEY}"
  elif ! grep -qE '^ORGANIZER_VISION_API_KEY=.+' .env; then
    die "PROVIDER=openai but no OPENAI_API_KEY given and .env has none. Export OPENAI_API_KEY=sk-... and re-run."
  fi
  log "Vision provider: openai (key sourced from .env — dev-only, never committed)"
else
  log "Vision provider: mock (no network, no API key needed)"
fi

# ── 2. deps ─────────────────────────────────────────────────────────────────
if [[ ! -d node_modules ]]; then
  log "Installing dependencies..."
  npm install
fi

# ── 3. optional local DynamoDB ──────────────────────────────────────────────
if [[ "${USE_DDB}" == "1" ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    warn "USE_DDB=1 but Docker is not installed — skipping. The endpoint still"
    warn "works without DynamoDB (taxonomy reuse just stays empty)."
  elif ! docker info >/dev/null 2>&1; then
    warn "USE_DDB=1 but the Docker daemon isn't running — skipping DynamoDB."
    warn "Start Docker Desktop and re-run, or proceed without (reuse stays empty)."
  else
    if ! docker ps --format '{{.Names}}' | grep -qx organizer-ddb-local; then
      log "Starting local DynamoDB on :${DDB_PORT} (container organizer-ddb-local)..."
      docker run -d --rm -p "${DDB_PORT}:8000" --name organizer-ddb-local \
        amazon/dynamodb-local >/dev/null
      # Give it a moment to accept connections.
      sleep 3
    else
      log "Local DynamoDB already running."
    fi
    set_env DYNAMODB_ENDPOINT "http://localhost:${DDB_PORT}"
    log "Creating taxonomy table (idempotent)..."
    DYNAMODB_ENDPOINT="http://localhost:${DDB_PORT}" npm run --silent db:create || \
      warn "Table creation reported an issue; the endpoint still runs (reuse may be empty)."
  fi
fi

# ── 4. run ──────────────────────────────────────────────────────────────────
PORT_LINE="$(grep -E '^PORT=' .env | head -1 | cut -d= -f2 || true)"
log "Starting organizer-api on :${PORT_LINE:-3003}"
log "Try it:  ../dothemagic.sh ./somephoto.jpg   (APP_KEY=${APP_KEY})"
exec npm run dev
