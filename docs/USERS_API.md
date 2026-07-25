# Common Users API — design

One user account across every app in this repo, managed in one place,
with AWS Cognito under the hood.

## Why

Today each app owns its own Cognito user pool (`plantera-<env>`,
`chores-<env>`) and every mobile client re-implements signup/login against
Cognito directly. That means duplicated auth flows, no shared identity
("the same person" is a different user in every app), and no place to hang
cross-app concerns like entitlements or account deletion.

## Architecture

```
mobile clients ──────► users-api (/users/*)        account management
      │                    │
      │                    ▼
      │              Cognito pool: common-users-<env>   (single shared pool)
      │                    │  issues JWTs
      ▼                    ▼
 product APIs (plants, chores, …) ── verify JWT locally (aws-jwt-verify)
                                  ── requireEntitlement('<product>')
```

Three principles:

1. **One shared user pool** (`common-users-<env>`, Terraform module
   `common_users_cognito`). A user registers once and uses every app.
   The per-app pools stay until their users are migrated (see below).
2. **users-api is the only account-management surface.** Clients call it for
   register/confirm/login/refresh/logout/password-reset/profile/delete; it
   wraps the Cognito APIs (`SignUp`, `InitiateAuth`, `GetUser`, …). Clients
   never talk to Cognito directly, so the identity provider can evolve
   behind a stable API.
3. **Product APIs stay stateless about identity.** They verify the access
   token locally with `aws-jwt-verify` (JWKS, no network call to users-api
   on the hot path) and take `userId` from the `sub` claim — exactly what
   plants already does.

## Token contract

- Clients send the Cognito **access token**: `Authorization: Bearer <token>`.
- Product APIs verify signature, expiry, `token_use == "access"`, and client
  id against `COGNITO_USER_POOL_ID` / `COGNITO_CLIENT_ID` env vars.
- `userId` = `sub` claim (stable Cognito UUID). All per-user data in product
  APIs is keyed by it.
- Access/id tokens live 1 h, refresh tokens 30 d (pool client settings).

## users-api surface (v1)

Routed as `/users/*` by nginx (prefix stripped), container port 3005.

| Method | Path | Auth | Cognito call |
| --- | --- | --- | --- |
| POST | `/v1/auth/register` | — | `SignUp` |
| POST | `/v1/auth/confirm` | — | `ConfirmSignUp` |
| POST | `/v1/auth/resend-confirmation` | — | `ResendConfirmationCode` |
| POST | `/v1/auth/login` | — | `InitiateAuth` (USER_PASSWORD_AUTH) |
| POST | `/v1/auth/refresh` | — | `InitiateAuth` (REFRESH_TOKEN_AUTH) |
| POST | `/v1/auth/logout` | Bearer | `GlobalSignOut` |
| POST | `/v1/auth/forgot-password` | — | `ForgotPassword` |
| POST | `/v1/auth/confirm-forgot-password` | — | `ConfirmForgotPassword` |
| GET | `/v1/users/me` | Bearer | `GetUser` |
| PATCH | `/v1/users/me` | Bearer | `UpdateUserAttributes` |
| DELETE | `/v1/users/me` | Bearer | `DeleteUser` |
| GET | `/v1/users/me/entitlements` | Bearer | (entitlement store — stub) |

Cognito exceptions map to stable HTTP codes + a `code` field
(`users/src/routes/v1/errors.ts`): duplicate email → 409, bad/expired code →
400, bad credentials → 401, unconfirmed account → 403, throttling → 429.
MFA/challenge flows are not supported yet (501).

## Entitlements (scaffolded, not yet enforced)

With one shared pool, "has a valid token" no longer implies "may use this
app". Entitlements close that gap: a per-user list of products, e.g.
`["plants", "chores"]`.

**Target state**

- Store: DynamoDB table `userId → [products]`, owned by users-api, with
  admin grant/revoke endpoints (e.g. granted on subscription/purchase).
- Distribution: a Cognito **pre-token-generation trigger** mirrors the list
  into a `custom:entitlements` claim, so product APIs enforce from the token
  alone — still no network call on the hot path. Changes propagate at token
  refresh (≤ 1 h), which is acceptable; revocation-critical paths can also
  check users-api directly.

**What exists now (the scaffold)**

- users-api: `GET /v1/users/me/entitlements` backed by
  `entitlementService.getEntitlements()` — returns `[]` until the store
  exists (the `TODO(entitlements)` marker).
- plants: every authed v2 router runs
  `requireEntitlement('plants')` after `cognitoAuthMiddleware`
  (`plants/src/middleware/entitlement.ts`). It parses
  `custom:entitlements` onto `req.entitlements`, and:
  - default: **allows everyone** (logs at debug when the claim is missing);
  - with `ENFORCE_ENTITLEMENTS=true`: 403 `{ error, required: "plants" }`
    for tokens without the `plants` entitlement.

Flipping enforcement on is then just: build the store + trigger, set the
env var. Other product APIs adopt the same middleware with their own
product id.

## Migration of existing apps

Plants (and later chores) move to the shared pool by pointing their
existing `COGNITO_USER_POOL_ID` / `COGNITO_CLIENT_ID` env vars (set in
`infra/modules/ecs`) at `common_users_cognito` outputs — no code change,
the verifier is env-driven. Existing users either re-register (fine for
dev) or are moved with a Cognito `UserMigration` trigger that validates
credentials against the old pool on first login.

## Deploy wiring — remaining steps

The service builds in CI (`users` is in both workflow matrices) and the
shared pool is in Terraform, but users-api is intentionally **not deployed
yet**. To ship it:

1. `infra/modules/ecr/main.tf`: add `"users"` to the repo list (+ output).
2. `scripts/deploy/20-build-and-push.sh`: build/push `users` like the others.
3. `infra/modules/ecs`: add a `users-api` container (port 3005) with
   `COGNITO_USER_POOL_ID` / `COGNITO_CLIENT_ID` from
   `module.common_users_cognito`, and a `users_container_image` variable
   threaded through `infra/main.tf` and `scripts/deploy/30-deploy.sh`.
4. `nginx/nginx.conf`: `location /users/ { … proxy_pass http://localhost:3005; }`
   plus a `dependsOn` entry for nginx in the task definition.
