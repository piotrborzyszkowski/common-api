# baking-api

Backend for the **Bread Baking Assistant** app. Exposes the template-rating
submission endpoint: after a bake, the app submits a user rating for each recipe
template version whose values matched the bake.

The service follows the same shape as the other services in this monorepo
(Express + DynamoDB single-table + app-level key auth), is built into the same
ECS task, and is routed by nginx under the `/baking/` prefix.

## Endpoints

### `GET /health`
No auth. Returns `{ "status": "ok", "service": "baking-api", "timestamp": ... }`.

### `POST /v1/template-ratings`
Requires a valid app key (`X-App-Key: <key>` or `Authorization: AppKey <key>`).

**Optional per-user identity.** The app key remains the required gate. When a
request _also_ carries a Cognito access token
(`Authorization: Bearer <jwt>` from users-api), the token is verified and
`req.userId` / `req.tokenClaims` are populated, and the request is gated on the
`baking` entitlement (see [Users API](../docs/USERS_API.md)). A present-but-invalid
token is rejected with `401`. Requests without a Bearer token stay app-scoped
and anonymous, exactly as before — so send the app key as `X-App-Key` alongside
the `Authorization: Bearer` header when you want a user-scoped call.

Request body:

| Field        | Type    | Required | Rules                                            |
| ------------ | ------- | -------- | ------------------------------------------------ |
| `templateId` | string  | yes      | no whitespace, ≤ 100 chars                       |
| `version`    | integer | yes      | ≥ 1                                              |
| `rating`     | integer | yes      | 1–5                                              |
| `comment`    | string  | no       | ≤ `BAKING_MAX_COMMENT_LENGTH` (default 2000)     |
| `bakeId`     | string  | no       | idempotency key; no whitespace, ≤ 256 chars      |

Example:

```bash
curl -X POST http://localhost:3004/v1/template-ratings \
  -H 'X-App-Key: dev-local-key' \
  -H 'Content-Type: application/json' \
  -d '{"templateId":"sourdough-country-loaf","version":1,"rating":4,"comment":"Great crumb","bakeId":"bake-123"}'
```

Success — `201 Created`:

```json
{
  "ratingId": "bake-123",
  "templateId": "sourdough-country-loaf",
  "version": 1,
  "rating": 4,
  "comment": "Great crumb",
  "createdAt": "2026-06-08T10:00:00.000Z",
  "updatedAt": "2026-06-08T10:00:00.000Z"
}
```

Validation failures return `400` with `{ "error": ..., "code": "bad_request" }`.
Missing/invalid app key returns `401` with `code: "unauthorized"`.

The client calls this **once per matching template version**. If multiple
versions match a bake, it submits multiple calls.

## Duplicate handling (upsert / overwrite)

The rating identity is `(templateId, version, ratingId)`, where `ratingId` is
the client-supplied `bakeId` when present. Re-submitting the same `bakeId` for
the same template version **overwrites** the prior rating/comment (the original
`createdAt` is preserved, `updatedAt` advances). When no `bakeId` is supplied a
fresh UUID is minted, so each anonymous submission is its own record.

> **Note on validation scope:** there is no template catalog in this service
> yet, so `templateId`/`version` are validated by *shape* (format + range), not
> *existence*. When a template store lands, add an existence check in
> `src/models/templateRating.ts` and reject unknown pairs with `404`.

## Storage model

DynamoDB single table (`baking_template_ratings`), PAY_PER_REQUEST:

```
PK = TEMPLATE#<templateId>#v<version>
SK = RATING#<ratingId>
```

Every rating for a template version lives under one partition key, so a single
`Query` returns all ratings for that version — ready for later aggregate views
(average rating, count, recent comments) without a scan or GSI.

## Configuration

See `.env.example`. Key vars (all `BAKING_`-prefixed except the shared ones):

- `PORT` (default `3004`)
- `DYNAMODB_RATINGS_TABLE` (default `baking_template_ratings`)
- `DYNAMODB_ENDPOINT` — point at a local DynamoDB for dev/tests; omit in AWS
- `BAKING_APP_KEYS` — CSV of dev/local keys (fallback when SSM is unavailable)
- `BAKING_APP_KEYS_SSM_PARAM` — SSM path holding the real keys (JSON array/CSV)
- `BAKING_MAX_COMMENT_LENGTH` (default `2000`)
- `COGNITO_USER_POOL_ID` / `COGNITO_CLIENT_ID` — shared `common-users-<env>`
  pool; required only to verify user-scoped Bearer tokens (unused for
  app-scoped requests)
- `ENFORCE_ENTITLEMENTS` — when `true`, user-scoped requests without the
  `baking` entitlement get `403`; off by default (see `docs/USERS_API.md`)

## Local development

```bash
npm install

# Start a local DynamoDB (e.g. DynamoDB Local on :8000), then:
DYNAMODB_ENDPOINT=http://localhost:8000 npm run db:create

# Run the service
DYNAMODB_ENDPOINT=http://localhost:8000 BAKING_APP_KEYS=dev-local-key npm run dev
```

## Tests

```bash
# Requires a local DynamoDB on :8000 (DynamoDB Local or dynalite).
npm test
```

## Auth keys in deployed environments

Valid app keys live in SSM Parameter Store (the Terraform stack does not create
the value — it's a secret). Seed/rotate with the shared helper, pointing it at
the baking parameter:

```bash
PARAM_NAME=/common-api/dev/baking/app-keys ./scripts/deploy/set-app-keys.sh
```
