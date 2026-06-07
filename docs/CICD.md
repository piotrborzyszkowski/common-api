# CI/CD — auto-deploy on merge to `master`

Every push to `master` builds, pushes, and deploys the full stack to AWS via
[`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml). Pull requests
run a build gate via [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

The deploy reuses the exact same `scripts/deploy/*` scripts as a manual deploy
(see [DEPLOY.md](DEPLOY.md)) — nothing about the deploy logic is GitHub-specific.
A CI runner just needs two things a laptop already has: **shared Terraform state**
and **AWS credentials**. Both are one-time setup, below.

```mermaid
flowchart LR
    pr[Pull request] --> ci[ci.yml: build gate]
    merge[Merge to master] --> b[deploy.yml: build gate]
    b --> d[deploy.yml: OIDC → AWS]
    d --> e[10/20/30/40 deploy scripts]
    e --> aws[(AWS: ECR + ECS + …)]
    s3[(S3 remote state + DynamoDB lock)] --- e
```

## One-time setup (do these once, with admin AWS creds)

### 1. Remote Terraform state

CI runners are ephemeral and have no local `.tfstate`. State lives in S3 with a
DynamoDB lock so the runner (and you) share one source of truth.

```bash
./scripts/deploy/05-bootstrap-state.sh
```

This creates `common-api-tfstate-<account-id>` (S3, versioned + encrypted) and
`common-api-tflock` (DynamoDB), then runs `terraform init` against them. If you
already have a local `terraform.tfstate`, it'll prompt to copy it into S3 —
answer **yes**. Idempotent; safe to re-run.

> Backend wiring lives in `plants/infra/terraform/providers.tf` (a *partial*
> `backend "s3"` block) and `scripts/deploy/lib.sh:tf_init`, which supplies the
> bucket/key/region/lock-table at init time. Override names by exporting
> `TF_STATE_BUCKET` / `TF_STATE_LOCK_TABLE` / `TF_STATE_KEY`.

### 2. GitHub → AWS OIDC role

So the workflow assumes a role instead of storing static AWS keys.

```bash
cd scripts/deploy/github-oidc
terraform init
terraform apply        # note the printed role_arn
```

This creates the GitHub OIDC provider (set `-var create_oidc_provider=false` if
your account already has one) and an IAM role trusted only by this repo's
`master` branch / `dev` environment. It attaches `AdministratorAccess` — fine for
a solo account; tighten later if you want least-privilege.

### 3. Wire the repo

In **GitHub → Settings → Secrets and variables → Actions → Variables**, add:

| Variable | Value | Required |
|---|---|---|
| `AWS_DEPLOY_ROLE_ARN` | the `role_arn` from step 2 | **yes** |
| `AWS_REGION` | e.g. `us-east-1` | no (defaults to `us-east-1`) |
| `DEPLOY_DOMAIN` | e.g. `nobssoftware.eu`, or `""` for HTTP-only | no (defaults to `nobssoftware.eu`) |
| `DEPLOY_ENVIRONMENT` | e.g. `dev` | no (defaults to `dev`) |

If you use a GitHub **Environment** (the deploy job references one named after
`DEPLOY_ENVIRONMENT`), create it under Settings → Environments — you can add
required reviewers there to gate production deploys behind a manual approval.

### 4. (recommended) Make the build a required check

Settings → Branches → branch protection for `master` → require the `CI` /
`Build` status checks to pass before merging. That's what actually stops broken
code from reaching `master` (and therefore from deploying).

## What runs on each merge

1. **build** — `npm ci && npm run build` (tsc) for `plants`, `chores`,
   `organizer`. Fails the pipeline before any AWS call if anything doesn't compile.
2. **deploy** — assumes the OIDC role, then runs:
   `10-bootstrap.sh` (ECR + `terraform init`) → `20-build-and-push.sh`
   (4 images, tagged with the commit SHA) → `30-deploy.sh`
   (`terraform apply`, waits for ECS stable; `SKIP_NS_WAIT=1` so it never pauses
   for DNS) → `40-verify.sh` (smoke-tests `/health`, `/plants/health`,
   `/chores/health`).

Concurrency is capped at one deploy at a time (`concurrency: deploy-master`) so
two merges can't race the Terraform state lock.

## Notes & caveats

- **Brief downtime per deploy.** With `desired_count = 1` and
  `deployment_minimum_healthy_percent = 0` there's a ~1-minute gap where the old
  task is gone before the new one is healthy. Fine for dev; revisit before
  production (raise desired count + min-healthy-percent, likely add an ALB).
- **Secrets** (OpenAI key, app keys) are provisioned out-of-band and fetched at
  runtime by the task role — see DEPLOY.md §2. CI does not touch them.
- **Tests aren't in the gate yet** — only the TypeScript build is. Add
  `npm test` steps to `ci.yml` / `deploy.yml` once the suites run cleanly in CI.
- **Rollback** is unchanged — see DEPLOY.md §7.
