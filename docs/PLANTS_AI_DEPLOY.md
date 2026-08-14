# Deploying the Plants AI endpoints (`/v2/ai/*`)

Step-by-step guide for rolling out the AI layer of `plants-api` (identify /
suggest / care-plan, backed by an OpenAI model). It builds on the base
runbook in [`DEPLOY.md`](./DEPLOY.md) — if the stack has never been deployed,
do that first; this guide only adds what the AI endpoints need.

## What gets added

- **Secrets Manager secret** `common-api/<env>/plants/openai` — the OpenAI
  API key for the plants AI endpoints (separate from the organizer's key so
  the two services can rotate/limit independently). Terraform creates the
  container; the value is populated out-of-band.
- **IAM**: the ECS task role gets `secretsmanager:GetSecretValue` on that one
  secret (`ecs_task_plants_openai_secret`).
- **plants-api container env**: `PLANTS_AI_PROVIDER=openai`,
  `PLANTS_AI_MODEL=<model>`, `PLANTS_AI_API_KEY_SECRET_ID=<secret name>`.
- **nginx**: `client_max_body_size 15m` + `proxy_read_timeout 120s` on
  `/plants/` (base64 photo uploads, slow model calls).
- **CloudFront**: `origin_read_timeout` raised 30 → 60 s (60 is the max
  without an AWS quota increase).

## Step 0 — prerequisites

- Base stack deployed per `DEPLOY.md` (Terraform state, ECR, ECS, Cognito).
- `aws` CLI v2 authenticated, `terraform` >= 1.5, `docker`, `jq`.
- An OpenAI API key with access to the model you'll configure
  (default `gpt-5.4-mini`; needs vision + structured outputs).

## Step 1 — run the tests locally

```bash
cd plants
npm ci
npx jest tests/aiService.test.ts tests/ai-api.test.ts   # network/DB-free
```

(The full `npm test` additionally runs `v2-api.test.ts`, which needs
DynamoDB Local on `localhost:8000` — `docker run -p 8000:8000 amazon/dynamodb-local`.)

## Step 2 — review the model configuration (optional)

Defaults live in `infra/variables.tf`:

```hcl
# infra/terraform.tfvars — override only if you want a different model
plants_ai_model = "gpt-5.4-mini"
```

Other knobs (all optional, plain env on the plants container if you need
them): `PLANTS_AI_REASONING_EFFORT` (default `low`),
`PLANTS_AI_MAX_OUTPUT_TOKENS` (default 8000), `PLANTS_AI_DAILY_LIMIT`
(default 20 calls/user/day), `PLANTS_AI_TIMEOUT_MS` (default 90000).

Voice transcription (`POST /v2/ai/transcribe`) uses the same OpenAI key and
needs no extra vendor, secret or IAM: `PLANTS_AI_STT_MODEL` (default
`gpt-4o-mini-transcribe`), `PLANTS_AI_TRANSCRIBE_NORMALIZE_MODEL` (defaults to
`PLANTS_AI_MODEL`), `PLANTS_AI_TRANSCRIBE_DAILY_SECONDS` (default 900 — the
allowance is counted in **seconds of audio**, not calls) and
`PLANTS_AI_MAX_AUDIO_SECONDS` (default 60).

## Step 3 — apply Terraform

Creates the secret container, IAM policy, container env, and the CloudFront
timeout change:

```bash
cd infra
terraform plan          # expect: plants_secrets module, ecs task-def update,
                        # ecs_task_plants_openai_secret policy, cloudfront update
terraform apply
```

> CloudFront distribution updates take ~5–10 minutes to propagate.

## Step 4 — populate the API key

The secret exists but holds an empty placeholder until you set it:

```bash
OPENAI_API_KEY=sk-... ENVIRONMENT=dev ./scripts/deploy/set-plants-ai-secret.sh
# or interactively (input hidden):
ENVIRONMENT=dev ./scripts/deploy/set-plants-ai-secret.sh
```

The value never enters Terraform state, the repo, or CI logs. **Rotation** is
re-running this script with a new key — the app refreshes its cached key
within ~10 minutes, no redeploy needed.

## Step 5 — build & push the new images, redeploy

The standard image pipeline (builds nginx + all service images, pushes to
ECR, forces a new ECS deployment):

```bash
./scripts/deploy/20-build-and-push.sh
./scripts/deploy/30-deploy.sh
./scripts/deploy/40-verify.sh
```

## Step 6 — smoke-test the AI endpoints

Get a Cognito access token for a test user (same flow the mobile app uses),
then:

```bash
API=https://<api-host>/plants

# 1) health (no auth)
curl -s $API/health

# 2) identify from a text note (cheapest smoke test)
curl -s -X POST "$API/v2/ai/identify" \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{"textNote":"glossy split leaves, indoor plant","locale":"en"}' | jq .

# 3) care plan
curl -s -X POST "$API/v2/ai/care-plan" \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{"plant":{"name":"Monstera","species":"Monstera deliciosa"}}' | jq .
```

Expected: `200` with `candidates` / `plan_summary` + `reminders`. Common
failure modes:

| Symptom | Cause | Fix |
|---|---|---|
| `502 {"error":"AI service unavailable"}` + log "could not be resolved from Secrets Manager" | key never populated (Step 4) | run `set-plants-ai-secret.sh` |
| `502` + provider 401 in logs | wrong/revoked OpenAI key | rotate via Step 4 |
| `502` + provider 404 in logs | model id not available to your key | change `plants_ai_model`, `terraform apply` |
| `429` immediately | daily quota consumed during testing | raise `PLANTS_AI_DAILY_LIMIT` for the env, or wait until UTC midnight |
| `429 {"unit":"seconds"}` on `/v2/ai/transcribe` | the separate 15 min/day audio allowance is spent | raise `PLANTS_AI_TRANSCRIBE_DAILY_SECONDS`, or wait until UTC midnight |
| `400 "Recording is longer than the 60s limit"` | clip over the cap, measured from the file | shorten the recording; the request's `durationSeconds` is not what is checked |
| CloudFront 504 on big photos | model call exceeded the 60 s origin timeout | retry with a smaller photo; consider a lighter model for dev |

## Step 7 — hand the contract to the client

The client-facing API contract is `plants/docs/AI_API.md` — self-contained,
no repo access needed. Pass that file to the mobile-app agent.

## Cost controls in place

- Cognito auth on every AI route (no anonymous calls).
- Shared per-user daily quota across the reasoning endpoints
  (`PLANTS_AI_DAILY_LIMIT`, default 20/day) — the 429 path.
- A separate allowance for `/v2/ai/transcribe`, metered in seconds of audio
  (`PLANTS_AI_TRANSCRIBE_DAILY_SECONDS`, default 900 = 15 min/user/day), plus a
  60 s cap per clip and a 4 MB payload cap. Seconds are measured from the audio
  container rather than taken from the request, and refunded when the recogniser
  fails.
- `PLANTS_AI_MAX_OUTPUT_TOKENS` ceiling per call.
- Token usage + latency logged per call (`Plants AI call completed`) for
  spend monitoring in CloudWatch.
