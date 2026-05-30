# organizer-api

Backend for the **organizer recognition** feature in `common-api`: a client
sends a photo of an object, the service returns a structured guess
(`suggestedName`, one `category`, up to 5 `tags`) using a cheap vision model,
and reuses previously-seen categories/tags so the taxonomy stays consistent
over time.

It follows the same shape as the other services in this repo (`plants/`,
`chores/`): a small TypeScript service, its own Dockerfile, fronted by nginx
(`/organizer/*`), deployed as a Fargate container.

## Layout

```
src/
  config/
    index.ts        # all env-driven config (model, limits, table, auth)
    dynamodb.ts     # DynamoDB document client + table name
    logger.ts       # winston logger
  errors.ts         # ApiError + asyncHandler + errorHandler middleware
  models/
    recognition.ts  # request/response DTOs + request validator
  middleware/
    appAuth.ts      # app-level key auth (NOT per-user)
    rateLimit.ts    # per-key sliding-window limiter
    logging.ts      # structured request logs
  services/
    appKeyStore.ts      # loads/caches valid app keys from SSM (+ env fallback)
    imageService.ts     # sharp downscale to <=384px, aspect preserved
    taxonomyService.ts  # category/tag persistence + candidate retrieval
    visionGateway.ts    # provider-agnostic model wrapper (openai | mock)
    recognitionService.ts # orchestration: image -> candidates -> model -> persist
  routes/
    health.ts
    v1/recognition.ts   # POST /v1/recognition/recognize
  app.ts            # express wiring
  server.ts         # entrypoint
```

### Where future organizer endpoints go

Add new recognition-area endpoints to `src/routes/v1/` and mount them from
`src/app.ts`. Endpoints that should be protected reuse `appAuthMiddleware` +
`rateLimitMiddleware` (see `routes/v1/recognition.ts`). Shared logic belongs in
`src/services/`; new request/response shapes go in `src/models/`. The pipeline
in `recognitionService.ts` already has distinct seams for **auth**, **image
preprocessing**, **model invocation**, and **taxonomy lookup** — extend those
rather than reshaping the route.

## API

### `GET /health`
Unauthenticated liveness check.

### `POST /v1/recognition/recognize`
App-authenticated. Body:

```json
{ "image": "<base64 or data:image/...;base64,...>", "mimeType": "image/jpeg" }
```

Response:

```json
{
  "result": {
    "recognized": true,
    "suggestedName": "Phillips screwdriver",
    "category": "tools",
    "tags": ["screwdriver", "hand tool", "phillips"],
    "certainty": 0.82
  },
  "telemetry": {
    "provider": "openai",
    "model": "gpt-5.4-nano",
    "promptTokens": 1234,
    "completionTokens": 56,
    "totalTokens": 1290,
    "estimatedCostUsd": 0.00009,
    "latencyMs": 740,
    "certainty": 0.82,
    "fallback": false
  }
}
```

When the model is uncertain (`certainty < ORGANIZER_MIN_CERTAINTY`), returns
`recognized: false` with null fields — taxonomy is **not** updated. Telemetry is
always present so cost/latency are observable even for non-recognitions.

## Configuration

All config is env-driven (`src/config/index.ts`). See `.env.example`. The model
is fully swappable: set `ORGANIZER_VISION_PROVIDER` / `ORGANIZER_VISION_MODEL`
(and `ORGANIZER_VISION_BASE_URL` for non-OpenAI compatible gateways) without
touching code. Tests default to the `mock` provider so no API key/network is
needed.

## OpenAI provider secret (AWS Secrets Manager)

The OpenAI API key is a **server-side provider credential** and is kept fully
separate from the mobile-app auth keys (below). It is **never** baked into the
image, the task definition env, or the repo.

**Config contract**

| Setting | Meaning |
|---------|---------|
| `ORGANIZER_VISION_API_KEY_SECRET_ID` | Secrets Manager secret id/ARN. When set, the key is fetched at runtime. Default secret name: `common-api/<env>/organizer/openai`. |
| `ORGANIZER_VISION_API_KEY_SECRET_FIELD` | JSON field to read when the secret stores JSON (default `OPENAI_API_KEY`). Raw-string secrets are used as-is. |
| `ORGANIZER_VISION_API_KEY` | **Local-dev only** fallback key. Ignored in favor of the secret when a secret id resolves. |

**Runtime path.** `services/openAiSecret.ts` resolves the key:
1. if `…_SECRET_ID` is set → `GetSecretValue` via the **task IAM role**
   (`secretsmanager:GetSecretValue` on just that secret), cached ~10 min so
   rotations propagate without a redeploy;
2. else → the local-dev env key;
3. else → **fail closed** (throws) rather than calling the provider with an
   empty credential.

The vision gateway calls `getOpenAiApiKey()` to build its client and rebuilds it
if the resolved key changes. **Secret values are never logged** — only the
secret id and error messages are emitted, never the key itself.

**Infra.** `infra/terraform/modules/organizer_secrets` provisions the secret
*container* (Terraform never stores the value — a placeholder is seeded and
value drift is ignored). The task role is granted read access in the `ecs`
module. The mobile-app `secrets` injection was intentionally removed in favor of
this runtime fetch.

**Provisioning / rotation (automation-first).**
```bash
# Create the container + IAM via Terraform, then populate the value out-of-band:
OPENAI_API_KEY=sk-... ENVIRONMENT=dev ./scripts/deploy/set-openai-secret.sh
# Rotate: re-run with a new key; the app picks it up within the cache TTL.
```

**Local development.** No production credentials needed. Either set
`ORGANIZER_VISION_API_KEY=sk-...` in `.env`, or run with
`ORGANIZER_VISION_PROVIDER=mock` (the test default) for a network-free,
deterministic provider.

## Taxonomy storage

Single DynamoDB table `organizer_taxonomy`:

| Attribute       | Notes                                              |
|-----------------|----------------------------------------------------|
| `PK`            | `KIND#category` or `KIND#tag`                       |
| `SK`            | `VALUE#<normalizedKey>`                             |
| `displayValue`  | original casing of the first occurrence            |
| `normalizedKey` | NFKC + lowercase + trimmed + punctuation-stripped  |
| `count`         | how many times the value has been returned         |
| `createdAt`     | first-seen ISO timestamp                           |
| `lastSeenAt`    | most-recent ISO timestamp                          |

Two GSIs over `PK` answer the candidate queries without scans:

- **`byCount`** — range key `count`, used for the *N most common* values.
- **`byRecency`** — range key `createdAt`, used for the *N most recently added*.

`getCandidateSets()` returns the **deduplicated union** of the configured
"most common" + "most recent" sets for categories and tags, which the prompt
then steers the model toward reusing. New unique values insert cleanly via the
`recordValue` upsert (`if_not_exists` for create fields, `+1` on count).

> **Counting semantics:** per the task, counts reflect *what the recognition
> flow returns*, not user-confirmed values. If product later wants to count only
> confirmed picks, change `recordRecognition` to be called from a confirmation
> endpoint instead of inside the pipeline — a follow-up, not a blocker.

### Migration / cleanup notes
The table is self-contained and TTL-free (taxonomy is long-lived). To prune
near-duplicate explosions, scan a `KIND#` partition, re-`normalizeValue` each
`displayValue`, and merge counts into the canonical key. Normalization rules
live in one place (`normalizeValue`) so they can be evolved deliberately.

## App-level authentication

The endpoint is protected at the **mobile-app level, not per end user**. A
client must present a valid app key:

```
X-App-Key: <key>
# or
Authorization: AppKey <key>
```

> **Distinct from the provider secret.** These app keys (client → API auth) live
> in **SSM Parameter Store** and gate who may call the endpoint. The **OpenAI
> provider key** (API → OpenAI) lives in **Secrets Manager** and is server-side
> only — see "OpenAI provider secret" above. The two are deliberately separate
> stores and concerns.

### Threat model / limitations (read this)
- A key embedded in a mobile app **must be treated as extractable.** This gate
  stops casual/anonymous abuse; it is **not** a high-trust authentication
  control and provides no per-user identity.
- Real key material lives **only server-side** in AWS SSM Parameter Store
  (`ORGANIZER_APP_KEYS_SSM_PARAM`, default `/common-api/<env>/organizer/app-keys`),
  loaded by the ECS task role (already granted `ssm:GetParameter` on
  `/common-api/<env>/*`). Keys are **never** committed to the repo or baked into
  images. The `ORGANIZER_APP_KEYS` env CSV is a local-dev fallback only.
- Rate limiting (`rateLimitMiddleware`) is per-key, in-memory, single-task. For
  horizontal scale move it to a shared store; the middleware seam stays.
- **To harden later:** prefer platform app-attestation (Play Integrity / App
  Attest) or a short-lived token exchange over a long-lived embedded key.

### Key lifecycle (create / rotate / invalidate)
Keys are stored as a JSON array (or CSV) in one SSM parameter, so multiple keys
are valid at once — which is what makes zero-downtime rotation possible.

```bash
PARAM=/common-api/dev/organizer/app-keys

# Create: generate a strong key
NEW=$(openssl rand -hex 32)

# Read current keys, append the new one, write back (SecureString)
CURRENT=$(aws ssm get-parameter --name "$PARAM" --with-decryption \
  --query Parameter.Value --output text 2>/dev/null || echo '[]')
UPDATED=$(echo "$CURRENT" | jq -c ". + [\"$NEW\"]")
aws ssm put-parameter --name "$PARAM" --type SecureString \
  --value "$UPDATED" --overwrite

# Rotate: ship $NEW to clients, wait for adoption, then invalidate the old key
OLD=oldkeyvalue
PRUNED=$(echo "$UPDATED" | jq -c "map(select(. != \"$OLD\"))")
aws ssm put-parameter --name "$PARAM" --type SecureString \
  --value "$PRUNED" --overwrite
```

Changes take effect within the in-memory cache TTL (5 min) with no redeploy.
Invalidation = removing the key from the SSM array.

## Running locally

There's a one-command boot script. It's **local-only** and never touches AWS,
SSM, or Secrets Manager — the deployed secret-retrieval path is entirely
separate and unchanged.

```bash
cd organizer

# Fastest path: mock provider, no API key, no DynamoDB needed.
# Seeds .env from .env.example, installs deps, starts the API on :3003.
./run-local.sh

# In another terminal — call the endpoint (default app key: dev-local-key):
../dothemagic.sh ./somephoto.jpg
```

### Local config path

| What | Where | Local value |
|------|-------|-------------|
| Vision provider | `ORGANIZER_VISION_PROVIDER` | `mock` (no network) or `openai` |
| OpenAI key (dev only) | `ORGANIZER_VISION_API_KEY` in `.env` | your `sk-...`, **never committed** |
| App key (client → API) | `ORGANIZER_APP_KEYS` (CSV) in `.env` | `dev-local-key` |
| DynamoDB | `DYNAMODB_ENDPOINT` | unset = no DB; or `http://localhost:8000` |

`.env` is created from `.env.example` on first run and is git-ignored. The
local OpenAI key lives **only** in `.env` (the `ORGANIZER_VISION_API_KEY`
fallback) — deployed environments leave that empty and resolve the key from
Secrets Manager at runtime instead. The two paths never overlap.

### Running with the real model

```bash
PROVIDER=openai OPENAI_API_KEY=sk-... ./run-local.sh
```

### Running with local DynamoDB (taxonomy reuse)

The endpoint works **without** DynamoDB — taxonomy reads/writes are best-effort,
so with no DB you just get no reuse hints (logged as a warning, never a 500).
To exercise the real persistence + candidate-reuse path, start a local DynamoDB
and create the table:

```bash
# Automatic (needs Docker): starts amazon/dynamodb-local + creates the table.
USE_DDB=1 ./run-local.sh

# Or manually, against an already-running local DynamoDB:
DYNAMODB_ENDPOINT=http://localhost:8000 npm run db:create
DYNAMODB_ENDPOINT=http://localhost:8000 npm run dev
```

`npm run db:create` builds the same `organizer_taxonomy` schema (with the
`byCount` / `byRecency` GSIs) that Terraform provisions in AWS. It refuses to
run unless `DYNAMODB_ENDPOINT` is set, so it can never touch a real table.

## Scripts

```bash
npm run dev        # ts-node, reads .env
npm run dev:mock   # dev, forcing the mock provider (no key/network)
npm run db:create  # create organizer_taxonomy in local DynamoDB (needs DYNAMODB_ENDPOINT)
npm test           # jest; uses mock vision provider + DynamoDB Local
npm run build      # tsc -> dist/
```

Tests require a local DynamoDB (`DYNAMODB_ENDPOINT`, default
`http://localhost:8000`), matching the `plants/` test setup.
