#!/usr/bin/env bash
# Smoke-test the deployed service: hit /health, /plants/health, /chores/health.
# Resolves the task public IP from ECS when no domain is configured.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

cd "${TF_DIR}"
cluster="$(terraform output -raw ecs_cluster_name)"
service="$(terraform output -raw ecs_service_name)"
service_url="$(terraform output -raw service_url 2>/dev/null || echo '')"

resolve_endpoint() {
  if [[ "${service_url}" == https://* || "${service_url}" == http://* ]]; then
    echo "${service_url}"
    return
  fi
  log "No domain configured — resolving running task public IP via ECS/EC2..."
  local task_arn eni_id ip
  task_arn="$(aws ecs list-tasks --cluster "${cluster}" --service-name "${service}" \
              --desired-status RUNNING --region "${AWS_REGION}" --query 'taskArns[0]' --output text)"
  [[ "${task_arn}" == "None" || -z "${task_arn}" ]] && die "no RUNNING task found in service ${service}"
  eni_id="$(aws ecs describe-tasks --cluster "${cluster}" --tasks "${task_arn}" --region "${AWS_REGION}" \
            --query 'tasks[0].attachments[0].details[?name==`networkInterfaceId`].value' --output text)"
  ip="$(aws ec2 describe-network-interfaces --network-interface-ids "${eni_id}" --region "${AWS_REGION}" \
        --query 'NetworkInterfaces[0].Association.PublicIp' --output text)"
  [[ "${ip}" == "None" || -z "${ip}" ]] && die "task has no public IP"
  echo "http://${ip}"
}

endpoint="$(resolve_endpoint)"
log "Endpoint: ${endpoint}"

check() {
  local path="$1" expect="$2"
  local url="${endpoint}${path}"
  local code
  # curl -w '%{http_code}' always writes a code (000 for connect/DNS/timeout failures).
  # No -f, no `|| echo`: -f hides the body AND mangles the output via ||.
  code="$(curl -sS -m 10 -o /tmp/verify.out -w '%{http_code}' "${url}" 2>/dev/null || true)"
  [[ -z "${code}" ]] && code="000"
  if [[ "${code}" == "${expect}" ]]; then
    log "  OK   ${path} -> ${code}"
    head -c 200 /tmp/verify.out; echo
  else
    warn "  FAIL ${path} -> ${code} (expected ${expect})"
    head -c 400 /tmp/verify.out; echo
    return 1
  fi
}

fail=0
check "/health"        "200" || fail=1
check "/plants/health" "200" || fail=1
check "/chores/health" "200" || fail=1
check "/baking/health" "200" || fail=1

if [[ "${fail}" -ne 0 ]]; then
  warn "One or more checks failed. Recent CloudWatch logs:"
  aws logs tail "/ecs/common-api-${ENVIRONMENT}" --since 5m --region "${AWS_REGION}" | tail -50 || true
  exit 1
fi
log "All checks passed."
