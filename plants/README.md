# plants-api

Plantera backend: Areas, Plants, Species catalog, and the AI endpoints
(identify / suggest / plant-profile / interpret-location / care-plan).
Express + DynamoDB + Cognito JWT auth, served behind the shared nginx router
under the `/plants/*` prefix.

## Endpoints

| Area | Routes |
|---|---|
| Health/metrics | `GET /health`, `GET /metrics` (no auth) |
| Areas | `POST/GET /v2/areas`, `GET/PATCH /v2/areas/:id`, `POST /v2/areas/:id/archive` |
| Plants | `POST/GET /v2/plants`, `GET/PATCH /v2/plants/:id`, `POST /v2/plants/:id/mark-planted` |
| Species | `GET /v2/species`, `GET /v2/species/:id` (public catalog) |
| AI (F1–F5) | `POST /v2/ai/identify`, `POST /v2/ai/suggest`, `POST /v2/ai/plant-profile`, `POST /v2/ai/interpret-location`, `POST /v2/ai/care-plan` |
| AI (legacy) | `POST /v2/plants/:id/analyze`, `POST /v2/plants/:id/analysis/decision` |
| Sync | `POST /v2/sync/checkin`, `GET /v2/sync/changes`, `GET /v2/sync/state`, `POST /v2/sync/blobs`, `GET /v2/sync/blobs/:blobId` |

## Documentation

| Document | Contents |
|---|---|
| [`docs/MOBILE_HANDOFF.md`](./docs/MOBILE_HANDOFF.md) | **Start here for client work.** Connecting, Cognito auth + registration, core data contracts, AI summary, integration checklist. |
| [`docs/AI_API.md`](./docs/AI_API.md) | Full AI client contract (v4): endpoints, request/response schemas, server guarantees, v3 migration. |
| [`docs/AI_V4_DESIGN.md`](./docs/AI_V4_DESIGN.md) | Design rationale behind the v4 schema, rejected alternatives, deferred work. |
| [`docs/AI_V3_DESIGN.md`](./docs/AI_V3_DESIGN.md) | Superseded — kept for history. |
| [`docs/SYNC_API.md`](./docs/SYNC_API.md) | **Client contract for cloud backup & sync.** Read it before implementing `/v2/sync` in the app: protocol, client algorithm, error codes, blob flow, checklist. |
| [`docs/SYNC_BACKUP_DESIGN.md`](./docs/SYNC_BACKUP_DESIGN.md) | Design rationale for sync: the version model, why the pull is not a GSI, rejected alternatives, what is still unbuilt. |
| [`../docs/PLANTS_AI_DEPLOY.md`](../docs/PLANTS_AI_DEPLOY.md) | Deployment runbook. |

## AI architecture

- `src/routes/v2/ai.ts` — validation, per-user daily quota, error mapping
  (`400/401/413/422/429/502`, envelope always `{ "error": "..." }`).
- `src/services/aiService.ts` — provider-agnostic gateway. Providers:
  `openai` (chat completions, vision via data-URL image parts, strict
  structured outputs) and `mock` (deterministic, network-free; default under
  `NODE_ENV=test`). Detects `finish_reason === 'length'` and raises an explicit
  truncation error — with strict outputs a truncated response is invalid JSON,
  and this is the symptom to watch when the schema grows.
- `src/services/aiNormalize.ts` — the **trust boundary**. Pure and
  provider-free. Bands derived from scores (so a label can never contradict its
  number), cadence clamps (`everyNDays` 1–60, `times_per_week` 1–7 — a zero step
  would freeze the client's occurrence generator), conditional-block gating
  (hardiness needs outdoor + perennial; indoor light needs indoor), branch repair
  (cover vs. overwintering are mutually exclusive), hard-constraint filtering and
  `outcome` derivation. Unrepairable values become `null` rather than a guess.
- `src/llm/taxonomy.ts` — botanical-name normalisation and near-duplicate
  collapsing (one per genus and per family+form+stature on suggest; species-only
  on identify), which is what stops three regional names for one succulent
  groundcover occupying three slots.
- `src/llm/` — prompts, structured-output JSON schemas, request validators, and
  domain types (field-for-field copies of the mobile app's models).
- `src/services/imageService.ts` — downsizes photos with `sharp` (EXIF
  orientation applied, aspect preserved, never upscaled, re-encoded as JPEG)
  before they reach the model. Runs in the route *before* the quota gate, so an
  undecodable photo costs a 400 rather than a daily call. A 4032x3024 phone
  photo drops ~88% in bytes at the default 2048 edge, which is the main
  per-call cost lever since vision models bill by image tiles.
- `src/services/openAiSecret.ts` — resolves the OpenAI key from AWS Secrets
  Manager via the task role (10-min cache), falling back to env for local dev.

## Sync architecture

Cloud backup for paying users: a per-user, monotonically increasing `head`
counter stamped onto every change, so one number answers "what changed since?"
in both directions. Client contract in [`docs/SYNC_API.md`](./docs/SYNC_API.md),
rationale in [`docs/SYNC_BACKUP_DESIGN.md`](./docs/SYNC_BACKUP_DESIGN.md).

- `src/services/syncService.ts` — the feed. Two invariants carry the design:
  **head only moves inside the transaction that writes the entities** (so head
  is a watermark clients can trust), and **a push is accepted only when the
  client's `lastSyncedVersion` equals head** (so two devices can never claim the
  same versions — the loser pulls, re-stamps and retries). Reads are a strongly
  consistent partition query filtered on `version`, deliberately not a GSI: an
  index that lags by one item while head already counts it would let a device
  skip that change forever.
- `src/services/syncTypes.ts` — the **keyspace trust boundary**. A sync item's
  sort key is `<TYPE>#<id>`, shared with profiles, quotas and the catalog, so
  reserved prefixes are rejected — without that check a client could push
  `type: "quota"` and rewrite its own AI quota. Also holds the per-type
  projections that keep the pre-sync CRUD routes and the AI flow working.
- `src/services/syncValidation.ts` — pure request rules: caps, nesting depth
  (DynamoDB refuses past 32 levels), and duplicate collapsing (a transaction may
  not touch one key twice).
- `src/services/blobService.ts` — presigned S3 PUT/GET for photos. Keys are
  derived from the token's user id, never from client input.
- `src/services/dynamoService.ts` — the pre-sync CRUD writes now allocate a
  version through `commitVersionedWrite`, so REST edits and synced devices
  cannot drift apart. Accounts created before sync are adopted into the feed on
  first check-in.

## Configuration

Core: `PORT` (3002), `AWS_REGION`, `DYNAMODB_MAIN_TABLE`,
`DYNAMODB_AI_PENDING_TABLE`, `DYNAMODB_ENDPOINT` (local),
`COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`.

AI (`src/config/ai.ts`):

| Env | Default | Meaning |
|---|---|---|
| `PLANTS_AI_PROVIDER` | `openai` (`mock` under test) | provider selection |
| `PLANTS_AI_MODEL` | `gpt-5.4-mini` | OpenAI-compatible model id (vision + structured outputs) |
| `PLANTS_AI_API_KEY_SECRET_ID` | — | Secrets Manager secret (deployed) |
| `PLANTS_AI_API_KEY` / `OPENAI_API_KEY` | — | local-dev key fallback |
| `PLANTS_AI_REASONING_EFFORT` | `low` | reasoning effort for gpt-5.x models |
| `PLANTS_AI_MAX_OUTPUT_TOKENS` | `8000` | output-token ceiling per call |
| `PLANTS_AI_TIMEOUT_MS` | `90000` | upstream request timeout |
| `PLANTS_AI_DAILY_LIMIT` | `20` | shared per-user daily quota for /v2/ai |
| `PLANTS_AI_MAX_PHOTO_B64_BYTES` | 10 MB | max accepted photo payload |
| `PLANTS_AI_MAX_IMAGE_EDGE` | `2048` | photos are downsized to fit this box before the model call (clamped 256–4096) |
| `PLANTS_AI_IMAGE_QUALITY` | `80` | JPEG quality when re-encoding a downsized photo (clamped 40–100) |
| `AI_ANALYSIS_DAILY_LIMIT` | `10` | legacy analyze-flow quota |

Sync (`src/config/sync.ts`):

| Env | Default | Meaning |
|---|---|---|
| `SYNC_ENTITLEMENT_PRODUCT` | `plants-backup` | entitlement required for `/v2/sync` (inert unless `ENFORCE_ENTITLEMENTS=true`) |
| `SYNC_BLOB_BUCKET` | — | S3 bucket for photo blobs; unset ⇒ blob endpoints answer `503` |
| `SYNC_MAX_PUSH_ENTITIES` | `99` | entities per check-in (hard ceiling: a push is one 100-item DynamoDB transaction) |
| `SYNC_MAX_ENTITY_BYTES` | 256 KB | per-entity payload cap (item limit is 400 KB) |
| `SYNC_MAX_PUSH_BYTES` | 3 MB | whole-push cap (transaction payload ceiling is 4 MB) |
| `SYNC_PULL_PAGE_SIZE` | `200` | entities per pull page |
| `SYNC_TOMBSTONE_RETENTION_DAYS` | `90` | how long a delete stays replayable before a client must re-seed |
| `SYNC_BLOB_URL_TTL_SECONDS` | `900` | lifetime of a presigned blob URL |
| `SYNC_MAX_BLOB_BYTES` | 25 MB | max blob size accepted by a presigned upload |

## Development

```bash
npm ci
npm run dev                                            # ts-node, port 3002
npx jest --testPathIgnorePatterns=v2-api          # network/DB-free suites
npm test                                               # full suite — needs DynamoDB Local:
                                                       #   docker run -p 8000:8000 amazon/dynamodb-local
```

To hit the real model locally: `PLANTS_AI_PROVIDER=openai OPENAI_API_KEY=sk-... npm run dev`.
