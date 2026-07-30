# Deploy `common-api` to AWS (dev, single-task Fargate Spot)

This is the one-time deployment runbook. Follow it top-to-bottom from an
empty AWS account; it takes ~20-30 minutes the first time, ~3-5 minutes
for updates afterwards.

## 1. What you're deploying

```mermaid
flowchart LR
    user[Public client] -->|HTTPS :443| cf[CloudFront<br/>api.nobssoftware.eu]
    cf -->|HTTP :80| eni[Fargate task<br/>public ENI<br/>api-dev.nobssoftware.eu]
    subgraph task[Single ECS Fargate Spot task]
        nginx[nginx :80<br/>/plants/* /chores/* /health]
        plants[plants-api :3002<br/>Express + AWS SDK]
        chores[chores-api :3001<br/>Fastify + AWS SDK]
        nginx --> plants
        nginx --> chores
    end
    eni --> nginx
    plants -->|aws-sdk| ddb[(DynamoDB<br/>plants tables)]
    chores -->|aws-sdk| ddbc[(DynamoDB<br/>chores tables)]
    plants -->|JWT verify| cogp[Cognito<br/>plants user pool]
    chores -->|JWT verify| cogc[Cognito<br/>chores user pool]
    eb[EventBridge<br/>ECS Task RUNNING] --> lam[DNS-updater Lambda]
    lam -->|UPSERT A record| r53[Route 53<br/>api-dev.nobssoftware.eu]
```

Key choices:
- **One Fargate task**, three containers (nginx + plants + chores). No ALB —
  the task has a public IP and Route 53 points an A record at it.
- **CloudFront** terminates TLS at `api.<root>` and proxies to the dynamic
  origin record at `api-dev.<root>`. ACM cert is auto-issued and renewed.
- **Fargate Spot** for cheapness; accept that the task can be terminated and
  AWS will replace it, with a few minutes of cold start.
- **DynamoDB on-demand** for both services. Postgres has been removed from
  the codebase.
- **A private S3 bucket** for photo blobs synced by `/v2/sync`. No public
  access and no bucket policy: plants-api hands clients presigned URLs scoped
  to one key under their own prefix. The bucket name is derived from the AWS
  account id and environment by default, so it needs no manual setup; set
  `plants_sync_blob_bucket_name` only if a specific name is required.
- **Cognito** user pools issue JWTs that the apps verify locally
  (`aws-jwt-verify`).
- The **DNS-updater Lambda** watches EventBridge for ECS Task RUNNING events
  and updates the Route 53 A record with the new ENI public IP whenever the
  task restarts. If you skip the domain (`var.domain_name = ""`), this whole
  Lambda/Route 53/EventBridge stack is not created and you reach the
  service via the raw task IP.

## 2. Prerequisites

### AWS account
- Admin credentials (or equivalent) configured for the AWS CLI. The
  Terraform creates IAM roles, VPC, ECS, ECR, DynamoDB, Cognito, Lambda,
  Route 53, EventBridge, CloudWatch — narrower policies are possible but
  out of scope here.
- Region: `us-east-1` (configurable via `var.aws_region`).

### Local tooling
- `aws` CLI v2
- `docker` with buildx (the script forces `--platform linux/amd64`)
- `terraform` >= 1.5
- `jq`
- `git`

### Domain (optional, but recommended for nobssoftware.eu)
- You own `nobssoftware.eu` at a registrar (you mentioned it's not in
  AWS yet — that's fine).
- During deploy, Terraform will create a Route 53 hosted zone and print
  four nameservers. You'll set those at your registrar (one-time, ~10 min
  to propagate).

### Secrets to provision

Two kinds, in two stores, deliberately separate:

- **Organizer OpenAI provider key** — AWS **Secrets Manager**, secret name
  `common-api/<env>/organizer/openai`. Terraform creates the container; populate
  the value out-of-band after `30-deploy.sh`:
  ```bash
  OPENAI_API_KEY=sk-... ENVIRONMENT=dev ./scripts/deploy/set-openai-secret.sh
  ```
  The organizer task fetches it at runtime via its task role
  (`secretsmanager:GetSecretValue`). Not needed if you only run the recognition
  endpoint with the `mock` provider.
- **Plants AI OpenAI provider key** — AWS **Secrets Manager**, secret name
  `common-api/<env>/plants/openai`. Same pattern as the organizer key,
  deliberately a separate secret so the two services rotate independently:
  ```bash
  OPENAI_API_KEY=sk-... ENVIRONMENT=dev ./scripts/deploy/set-plants-ai-secret.sh
  ```
  Powers `/plants/v2/ai/*` (identify / suggest / care-plan). Not needed when
  running with `PLANTS_AI_PROVIDER=mock`. Full rollout guide:
  [`PLANTS_AI_DEPLOY.md`](./PLANTS_AI_DEPLOY.md).
- **Organizer mobile-app keys** — SSM Parameter Store
  `/common-api/<env>/organizer/app-keys` (`SecureString`, JSON array or CSV).
  These gate client access to the endpoint and are distinct from the provider
  key above.

Other config (Cognito pool/client IDs, table names) is non-secret and passed as
plain env vars. For any further third-party keys, prefer Secrets Manager (app
fetches via task role) or SSM `secrets` injection under `/common-api/<env>/*`.

### Cognito email delivery

By default the user pools use Cognito's built-in sender. Verification emails
then arrive from **`no-reply@verificationemail.com`** — a real AWS-owned domain,
but one that looks like phishing to users and carries a hard limit:

| | Cognito default (current) | SES (`cognito_ses_source_arn` set) |
|---|---|---|
| From address | `no-reply@verificationemail.com` | your own domain |
| Daily cap | **50 emails/day per AWS account** | SES quota (thousands+) |
| Deliverability | shared reputation, often spam-foldered | your own reputation |

**The 50/day cap is a production blocker, not a nicety** — past it, sign-ups
silently stop receiving codes. Fine for dev; switch before any real launch.

The message subject and body are branded per pool regardless of sender
(`display_name`, e.g. "Plantera: your verification code"), which is most of the
trust win and costs nothing.

To send from your own domain:

1. **Verify an SES identity** (domain preferred over a single address) in a
   region Cognito supports for SES email — `us-east-1`, `us-west-2` and
   `eu-west-1` are the safe choices. It does **not** have to match the region
   the pools live in, but the ARN must be exact.
2. **Leave the SES sandbox.** In the sandbox SES will only deliver to addresses
   you have separately verified, so real sign-ups fail. Request production
   access in the SES console.
3. **Add DKIM/SPF records** for the domain, or mail will still land in spam.
4. **Set the three Terraform variables** and apply:
   ```hcl
   cognito_ses_source_arn         = "arn:aws:ses:us-east-1:<account>:identity/nobssoftware.eu"
   cognito_from_email_address     = "Plantera <no-reply@nobssoftware.eu>"
   cognito_reply_to_email_address = "support@nobssoftware.eu"   # optional
   ```
   They apply to all three pools (plants, chores, common-users) since one
   verified domain covers them.

Leaving `cognito_ses_source_arn` empty keeps the current behaviour, so this is a
no-op until you opt in.

Gotcha: Cognito needs permission to send as that identity. AWS normally handles
this via its service-linked role, but if `terraform apply` fails with an SES
authorization error, add an identity policy on the SES identity allowing
`ses:SendEmail`/`ses:SendRawEmail` for principal `cognito-idp.amazonaws.com`.

## 3. One-time setup

Clone the repo and edit `terraform.tfvars`:

```bash
git clone git@github.com:piotrborzyszkowski/common-api.git
cd common-api
cp infra/terraform.tfvars.example infra/terraform.tfvars
$EDITOR infra/terraform.tfvars
```

For the first deploy, leave `domain_name = ""` — you'll add the domain
on the second deploy once you've seen everything works. Or, if you
want the full setup right away:

```hcl
aws_region        = "us-east-1"
environment       = "dev"
domain_name       = "nobssoftware.eu"
service_subdomain = "api-dev"          # final URL: http://api-dev.nobssoftware.eu
hosted_zone_id    = ""                 # empty → Terraform creates the zone
```

### Remote state (optional but strongly recommended)
On a solo dev project you can get away with local `.tfstate`. If you
want shared/locked state, uncomment the `backend "s3"` block in
`infra/providers.tf` and pre-create the bucket +
DynamoDB lock table:

```bash
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
BUCKET="common-api-tfstate-${ACCOUNT_ID}"
aws s3api create-bucket --bucket "${BUCKET}" --region us-east-1
aws s3api put-bucket-versioning --bucket "${BUCKET}" --versioning-configuration Status=Enabled
aws dynamodb create-table --table-name common-api-tflock \
  --attribute-definitions AttributeName=LockID,AttributeType=S \
  --key-schema AttributeName=LockID,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST --region us-east-1
```

## 4. Deploy

Run the five scripts in order from the repo root:

```bash
./scripts/deploy/00-prereqs.sh         # ~5s    verify tools and AWS creds
./scripts/deploy/10-bootstrap.sh       # ~30s   creates 4 ECR repos
./scripts/deploy/20-build-and-push.sh  # 3-5min builds + pushes 4 images
./scripts/deploy/30-deploy.sh          # 3-5min terraform apply + wait stable
./scripts/deploy/40-verify.sh          # ~10s   curls /health endpoints
```

Each script is idempotent; safe to re-run.

### What the output looks like at each step

- **`00-prereqs.sh`**: prints AWS account ID, region, env, image tag.
- **`10-bootstrap.sh`**: prints four ECR URIs (saved to Terraform state).
- **`20-build-and-push.sh`**: docker build output (4 images × multi-stage),
  then writes `scripts/deploy/.image-uris`. Expect ~250-350 MB total push.
- **`30-deploy.sh`**: full `terraform apply`, then `aws ecs wait
  services-stable`. Ends with `service_url` and (if domain set)
  `route53_nameservers`. After it completes, populate the OpenAI secret with
  `set-openai-secret.sh` (see "Secrets to provision") unless using the mock
  provider.
- **`40-verify.sh`**: health-check lines like `OK /health -> 200`.

### If you set a domain
After `30-deploy.sh` prints the nameservers, set them at your registrar
(for nobssoftware.eu, this is whatever provider you bought the domain
through). DNS propagation takes 5-30 min. Until then, `40-verify.sh`
will fail on the domain URL; use the task public IP as a workaround
(remove `var.domain_name` temporarily or curl the IP directly — see
the verify script for how it discovers the IP).

## 5. Verification

```bash
./scripts/deploy/40-verify.sh
```

Expected output:
```
[deploy] Endpoint: http://<ip-or-domain>
[deploy]   OK   /health -> 200
{"status":"ok"}
[deploy]   OK   /plants/health -> 200
{"status":"ok","timestamp":"2026-..."}
[deploy]   OK   /chores/health -> 200
{"status":"ok"}
[deploy] All checks passed.
```

To see live logs:
```bash
aws logs tail /ecs/common-api-dev --follow --region us-east-1
```

To eyeball ECS service health:
```bash
aws ecs describe-services \
  --cluster $(cd infra && terraform output -raw ecs_cluster_name) \
  --services $(cd infra && terraform output -raw ecs_service_name) \
  --region us-east-1 \
  --query 'services[0].{Status:status,Running:runningCount,Desired:desiredCount,Events:events[0:3]}'
```

## 6. Update procedure

Code change? Run two scripts:

```bash
./scripts/deploy/20-build-and-push.sh
./scripts/deploy/30-deploy.sh
./scripts/deploy/40-verify.sh
```

`30-deploy.sh` calls `aws ecs update-service --force-new-deployment` so
the task pulls the new image tag, then waits for the new task to be
stable before exiting. ECS does a rolling-style replacement (with
`desired_count = 1` and `deployment_minimum_healthy_percent = 0`,
there's a brief ~1-minute window where the old task is gone before the
new one is up — acceptable for dev).

## 7. Rollback

List previous task definition revisions:
```bash
aws ecs list-task-definitions --family-prefix common-api-dev --status ACTIVE \
  --region us-east-1 --sort DESC
```

Pin the service back to a known-good revision:
```bash
aws ecs update-service \
  --cluster common-api-dev \
  --service common-api-dev \
  --task-definition common-api-dev:<previous-revision-number> \
  --region us-east-1
```

The Terraform `aws_ecs_service.app` resource has
`lifecycle { ignore_changes = [task_definition] }`, so this manual
override sticks until the next `30-deploy.sh`.

## 8. Cost estimate (idle dev usage, us-east-1)

| Item | Notes | $/month |
|---|---|---|
| Fargate Spot, 0.25 vCPU + 0.5 GB, 24/7 | ~70% discount off on-demand | ~$3 |
| Public IPv4 on ENI | $0.005/hr after Feb 2024 | ~$3.60 |
| Route 53 hosted zone | flat $0.50 | $0.50 |
| Route 53 queries | first 1B/mo @ $0.40/M; negligible | <$0.10 |
| DynamoDB on-demand | 6 tables, baseline almost nothing | <$1 |
| S3 (synced photo blobs) | private bucket, pay per GB stored + requests; empty at rest | <$0.50 |
| CloudWatch Logs | 14-day retention, low volume | <$1 |
| ECR storage | 10 images × ~100 MB | <$0.50 |
| DNS-updater Lambda + EventBridge | free tier | $0 |
| ACM cert | free | $0 |
| Cognito | first 50k MAU free | $0 |
| **Total** | | **~$10-12** |

Way under the $40 target. The two biggest line items (Fargate task + public IPv4) are inseparable from the architecture — moving to "scale to zero" would require ALB + container start latency.

## 9. CI/CD: auto-deploy on merge to `master`

This is now implemented — see **[CICD.md](CICD.md)** for the full runbook.

- [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) builds,
  pushes, and deploys on every merge to `master` (reusing the `10`→`40` scripts
  above with `SKIP_NS_WAIT=1`).
- [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs the build gate
  on pull requests.

Two one-time AWS steps are required before the first CI deploy (both covered in
CICD.md):

1. **Shared Terraform state** — `./scripts/deploy/05-bootstrap-state.sh` creates
   the S3 bucket + DynamoDB lock and migrates any local state. The backend is
   wired as a partial `backend "s3"` block in `providers.tf`, configured at
   init time by `lib.sh:tf_init`.
2. **GitHub → AWS OIDC role** — `scripts/deploy/github-oidc/` (a standalone
   `terraform apply`) creates the role the workflow assumes; set its `role_arn`
   as the repo Actions variable `AWS_DEPLOY_ROLE_ARN`. No long-lived AWS keys.

## 10. Troubleshooting

| Symptom | Likely cause | What to check |
|---|---|---|
| `ImagePull` error in ECS events | image tag missing from ECR or built for wrong arch | `aws ecr list-images --repository-name common-api/plants`; rerun `20-build-and-push.sh` (it forces `--platform linux/amd64`) |
| Task starts then stops in a loop | container crashing at boot — usually missing env var or bad DynamoDB perms | `aws logs tail /ecs/common-api-dev --since 10m --follow` |
| `/plants/health` 502 from nginx but `/health` 200 | plants container not listening on 3002 | Check the task definition has `PORT=3002` for `plants-api`; verify Dockerfile build pulled the latest code |
| `cognito-idp` JWKS unreachable | task has no public IP / no internet egress | confirm `assign_public_ip = true` (it is, by default) and that the subnet's route table has the IGW |
| Route 53 record stays at `127.0.0.1` | DNS-updater Lambda not firing | Check `/aws/lambda/plantera-dev-dns-updater` logs; verify the EventBridge rule matches the new cluster ARN |
| Cert pending validation | not used in this stack (no HTTPS yet) | If you add an ALB + ACM later: ensure the DNS validation record was created and propagated |

---

**Open questions / assumptions baked in** (override at any time by editing
`terraform.tfvars` and re-running the relevant script):
- Region: `us-east-1`
- Environment: `dev`
- Domain: empty for first deploy, `nobssoftware.eu` once you're ready
- Single AZ effectively (1 task across 2-subnet VPC, but only one running)
- Fargate Spot (cheap, occasional restarts — fine for dev)
- DynamoDB only (no Postgres anywhere in the codebase)
