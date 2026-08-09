# Plantera Mobile — Backend Handoff

**Audience:** the agent/engineer building the Plantera mobile client.
**Backend:** `plants-api` (this repo, `plants/`), Node + Express + DynamoDB,
authenticated with AWS Cognito.
**Scope:** everything the client needs to connect, register a user, sign in, and
call the API — including the v4 AI contract.

Companion documents:

| Document | What it covers |
|---|---|
| [`AI_API.md`](./AI_API.md) | **Full AI contract (v4).** Read it before implementing identify / suggest / plant-profile / interpret-location / care-plan. |
| [`AI_V4_DESIGN.md`](./AI_V4_DESIGN.md) | Why the AI schema looks the way it does; rejected alternatives; deferred work. |
| [`SYNC_API.md`](./SYNC_API.md) | **Cloud backup & multi-device sync (`/v2/sync`).** Read it before making the app local-first: the version protocol, what to persist, error codes, photo blobs. |
| [`SYNC_BACKUP_DESIGN.md`](./SYNC_BACKUP_DESIGN.md) | Why sync works the way it does; what is deliberately out of scope. |
| [`../../docs/USERS_API.md`](../../docs/USERS_API.md) | The future shared auth service (not deployed — see §3.5). |

---

## 1. Connecting

### 1.1 Base URL

Public traffic goes CloudFront → nginx → the `plants-api` container. nginx
routes by path prefix and **strips it** before proxying:

```
https://<api-host>/plants/v2/plants     →  plants-api  GET /v2/plants
https://<api-host>/plants/v2/ai/identify →  plants-api  POST /v2/ai/identify
```

- Dev host follows the pattern `api-dev.<domain>` (e.g.
  `https://api-dev.nobssoftware.eu`). Confirm the exact host with the backend
  team per environment — it is Terraform-configured, not hard-coded.
- The `/plants` prefix is required on the gateway and **must not** be sent when
  talking to the service directly.
- Local development: `http://localhost:3002/v2/...` (no prefix). Default port
  3002, override with `PORT`.

Make the prefix a single build-time constant. Everything else in this document
uses service-relative paths (`/v2/...`).

### 1.2 Transport conventions

- JSON only, `Content-Type: application/json`, request and response.
- Default body limit is Express' 100 KB; the `/v2/ai` routes allow **15 MB**
  (for base64 photos). Exceeding it → `413 { "error": "Request body too large" }`.
- Malformed JSON → `400 { "error": "Request body is not valid JSON" }`.
- CORS is fully open (no allowlist). Irrelevant for a native client; relevant if
  you ever ship a web build — don't rely on it staying that way.
- No global API version prefix. The plants service versions its own routes
  (`/v2`); the AI response payloads carry their own `schemaVersion`.

### 1.3 Health

`GET /health` (unauthenticated) → `{ "status": "ok", "timestamp": "<iso>" }`.
Useful as a connectivity probe; it does not check DynamoDB or the AI provider.

---

## 2. Authentication

### 2.1 What the API expects

Every protected endpoint requires a **Cognito access token** (not the ID token):

```
Authorization: Bearer <cognito-access-jwt>
```

The server verifies it locally with `aws-jwt-verify` against the configured
user pool, requiring `token_use: "access"` and a matching client id. On success
the user's `sub` becomes the record owner for all reads and writes — there is
no user id in any request body or path.

Failure modes:

| Response | Cause |
|---|---|
| `401 { "error": "Missing or invalid Authorization header" }` | No header, or not `Bearer `-prefixed |
| `401 { "error": "Invalid or expired token" }` | Signature, expiry, `token_use` or client-id mismatch |

### 2.2 Which user pool

**Today the client authenticates directly against Cognito.** `plants-api` has
no login endpoint — it only *verifies* tokens.

The pool is `plantera-<environment>` (Terraform `name_prefix = "plantera"`),
which is **separate** from the `common-users-<environment>` pool intended for
the future shared users service. Point the mobile app at the `plantera-*` pool.

Fetch the two values with the helper script rather than clicking through the
AWS console (requires AWS credentials for the target account):

```bash
./scripts/deploy/get-cognito-params.sh                    # plants, dev
ENVIRONMENT=prod ./scripts/deploy/get-cognito-params.sh
./scripts/deploy/get-cognito-params.sh --env-file plants/.env   # write a local .env
```

It prints:

```
COGNITO_USER_POOL_ID=us-east-1_xxxxxxxxx
COGNITO_CLIENT_ID=xxxxxxxxxxxxxxxxxxxxxxxxxx
```

It reads Terraform outputs when state is reachable and otherwise discovers the
pool by name via the AWS CLI. Neither value is a secret — the app client is
created with `generate_secret = false`, i.e. a **public client**, which is
correct for mobile and means there is no client secret to embed.

### 2.3 Pool configuration the client must match

| Setting | Value |
|---|---|
| Sign-in identifier | **email** (case-insensitive); there is no separate username |
| Email verification | required, auto-sent code on sign-up |
| Password policy | min 8 chars, ≥1 lowercase, ≥1 uppercase, ≥1 number; **symbols not required** |
| Access token lifetime | 1 hour |
| ID token lifetime | 1 hour |
| Refresh token lifetime | 30 days |
| Enabled auth flows | `USER_PASSWORD_AUTH`, `USER_SRP_AUTH`, `REFRESH_TOKEN_AUTH` |
| Account recovery | verified email |
| User-existence errors | suppressed (`prevent_user_existence_errors = ENABLED`) |

Validate the password against that policy **on the device** before calling
Cognito — it is a far better experience than round-tripping an
`InvalidPasswordException`.

Because user-existence errors are suppressed, login and forgot-password
responses deliberately do not reveal whether an email is registered. Do not
build UI that claims "no account with that email".

### 2.4 Token lifecycle

1. Store `accessToken`, `idToken`, `refreshToken` in the platform secure store
   (Keychain / Keystore) — never in plain preferences.
2. Send **`accessToken`** as the bearer on every API call.
3. Refresh proactively — the access token expires after 1 hour. Refresh on a
   timer or on the first `401`, then retry the request once.
4. `REFRESH_TOKEN_AUTH` returns a new access + ID token but **not** a new
   refresh token. Keep using the original until it expires at 30 days, then
   force a full re-login.
5. Global sign-out revokes **every** session for that user, not just the current
   device. Use it for "sign out everywhere", not for the normal sign-out button
   (for that, just discard the local tokens).

---

## 3. Registration and account flows

Implemented client-side against Cognito (AWS Amplify Auth or the Cognito
Identity Provider SDK). No backend endpoint is involved.

### 3.1 Sign-up

1. **`SignUp`** with `email` (as the username) + `password`, plus any optional
   attributes such as `name`. Cognito emails a confirmation code automatically.
2. **`ConfirmSignUp`** with the email + the 6-digit code.
3. **`ResendConfirmationCode`** if the code expired or was lost.
4. **`InitiateAuth`** (`USER_PASSWORD_AUTH`, or SRP if your SDK prefers it) to
   get the token triple.

Signing in before confirming fails with `UserNotConfirmedException` — route
that error straight back to the confirmation screen rather than showing a
generic failure, and offer "resend code" there.

### 3.2 Unconfirmed accounts are a dead end — this flow is mandatory

If a user registers and never enters the code, **every** other route out is
closed to them:

| Attempt | Cognito result |
|---|---|
| Log in | `UserNotConfirmedException` |
| Register again | `UsernameExistsException` |
| Reset password | `InvalidParameterException` — *"no registered/verified email"* |

Password reset **cannot** rescue this state, and no backend change can make it:
the reset code has nowhere to go, because `email_verified` is still false. The
only real recovery is `ResendConfirmationCode` → `ConfirmSignUp`.

So the client must implement this loop, or users will get permanently locked out
of accounts they just created:

1. Login returns `UserNotConfirmedException` → navigate to the confirmation
   screen, pre-filled with that email (do not show a generic "login failed").
2. That screen always offers **Resend code**, calling `ResendConfirmationCode`.
3. On successful `ConfirmSignUp`, log the user straight in with the credentials
   they already entered — don't send them back to a login form.

Also worth handling: if the app abandons registration *before* the confirm
screen (backgrounded, crash, user quits), the account still exists server-side.
Treat "register returned `UsernameExistsException`" as a possible unconfirmed
account and offer the same confirm/resend path rather than only saying
"account already exists — sign in".

For accounts already wedged (dev churn, or a user who hit this before the flow
existed), use the admin escape hatch:

```bash
./scripts/deploy/fix-unconfirmed-user.sh someone@example.com --status
./scripts/deploy/fix-unconfirmed-user.sh someone@example.com            # confirm + verify email
./scripts/deploy/fix-unconfirmed-user.sh someone@example.com --resend   # just re-send the code
./scripts/deploy/fix-unconfirmed-user.sh someone@example.com --delete   # start over
```

The default `confirm` action also sets `email_verified=true`. That matters:
`admin-confirm-sign-up` on its own leaves the email unverified, which keeps
password reset broken for that account forever.

### 3.3 Password reset

`ForgotPassword` (email) → user receives a code → `ConfirmForgotPassword`
(email + code + new password). Same password policy applies.

### 3.4 Error mapping

Handle at minimum:

| Cognito exception | Meaning | Suggested UI |
|---|---|---|
| `UsernameExistsException` | Email already registered | "Account exists — sign in instead" |
| `InvalidPasswordException` | Fails the policy | Inline password-rule hint |
| `CodeMismatchException` / `ExpiredCodeException` | Bad or stale code | Re-enter, offer resend |
| `UserNotConfirmedException` | Never confirmed | Jump to confirmation screen |
| `NotAuthorizedException` | Wrong credentials, or expired refresh token | "Check email and password" / force re-login |
| `LimitExceededException` / `TooManyRequestsException` | Throttled | Back off, ask to retry shortly |

### 3.5 Important: the shared users-api is not live

A `users/` service exists in this repo that wraps all of the above behind a
clean REST API (`POST /v1/auth/register`, `/confirm`, `/login`, `/refresh`,
`/logout`, `/forgot-password`, `GET /v1/users/me`, …), backed by the shared
`common-users-*` pool.

**It is not deployed.** There is no `users-api` container in the ECS task
definition and no `/users/` location in the nginx config, so it is unreachable
in every environment today.

Consequences for the mobile client:

- Build against Cognito directly, as described above.
- Isolate all auth calls behind one interface (`AuthService`) so the eventual
  switch to `users-api` is a single implementation swap.
- Migrating means moving users between two different Cognito pools, which is
  **not** transparent to the client. Confirm the timeline with the backend team
  before committing to a release plan.

---

## 4. Core data endpoints

All paths below are relative to the service (prepend `/plants` on the gateway).
All require the bearer token except where noted. All errors use
`{ "error": "<message>" }`.

Every authenticated route also passes through an entitlement gate for the
`plants` product. It reads the `custom:entitlements` claim and is **inactive by
default** — it only returns `403 { "error": "Not entitled to this product",
"required": "plants" }` when the server sets `ENFORCE_ENTITLEMENTS=true`. Handle
the 403 now; it is cheaper than retrofitting it after it gets switched on.

### 4.1 Areas

| Method | Path | Notes |
|---|---|---|
| `POST` | `/v2/areas` | `name` required → `201` with the created area |
| `GET` | `/v2/areas` | array of the user's areas |
| `GET` | `/v2/areas/:areaId` | `?includePlants=true` embeds a `plants` array (optionally filtered by `&plantStatus=`) |
| `PATCH` | `/v2/areas/:areaId` | partial update, body merged |
| `POST` | `/v2/areas/:areaId/archive` | soft delete — sets `isArchived` |

```typescript
interface AreaItem {
  areaId: string;
  userId: string;
  name: string;                 // required on create
  description?: string;
  location?: string;
  soilType?: string;
  phMin?: number;
  phMax?: number;
  lightCondition?: string;
  isArchived: boolean;
  createdAt: string;            // ISO 8601
  updatedAt: string;
}
```

There is no hard delete. Archiving is the only removal path.

### 4.2 Plants

| Method | Path | Notes |
|---|---|---|
| `POST` | `/v2/plants` | `nickname` required → `201`. `areaId`/`speciesId`, if sent, must exist and belong to the user (else `400`) |
| `GET` | `/v2/plants` | `?status=planned\|planted\|removed` filter |
| `GET` | `/v2/plants/:plantId` | **returns `{ plant, species }`**, not a bare plant — `species` is `null` when unset |
| `PATCH` | `/v2/plants/:plantId` | partial update |
| `POST` | `/v2/plants/:plantId/mark-planted` | idempotent when already `planted`; `400` if the plant is `removed` |

```typescript
interface PlantItem {
  plantId: string;
  userId: string;
  areaId?: string;
  nickname: string;             // required on create
  speciesId?: string;
  notes?: string;
  status: "planned" | "planted" | "removed";   // defaults to "planned"
  isArchived: boolean;
  state?: PlantState;
  plantedAt?: string;
  createdAt: string;
  updatedAt: string;
}
```

Note the asymmetry: list returns `PlantItem[]`, detail returns
`{ plant, species }`. Model them as two separate response types.

### 4.3 Species catalog

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/v2/species` | **none** | `?search=`, `?limit=` (default 20, max 100), `?cursor=` |
| `GET` | `/v2/species/:speciesId` | **none** | `404` when unknown |

Public and cursor-paginated — safe to browse before the user has an account,
and safe to cache aggressively on device.

```typescript
interface CatalogSpeciesItem {
  speciesId: string;
  commonName: string;
  scientificName: string;
  shortDescription?: string;
  soilType?: string;
  phMin?: number;
  phMax?: number;
  lightPreference?: string;
  waterNeeds?: string;
  growthRate?: string;
  matureSize?: string;
  tags?: string[];
}
```

### 4.4 Legacy analysis flow

`POST /v2/plants/:plantId/analyze` and `POST /v2/plants/:plantId/analysis/decision`
still exist and are backed by a **stub** pipeline. They are legacy — build
against `/v2/ai/*` instead.

### 4.5 Cloud backup & sync (`/v2/sync`)

For paying users, garden data (gardens, areas, plants, and any entity type you
invent) backs up to the server and syncs across devices through a per-user
version feed. Full contract in [`SYNC_API.md`](./SYNC_API.md) — read it before
building; the essentials:

| Method | Path | Notes |
|---|---|---|
| POST | `/v2/sync/checkin` | Push local changes and/or pull remote ones in one round trip |
| GET | `/v2/sync/changes?since=&limit=` | Pull only — first sync and background refresh |
| GET | `/v2/sync/state` | Current head plus the live limits; read caps from here, don't hard-code |
| POST | `/v2/sync/blobs` | Presigned upload slot for a photo |
| GET | `/v2/sync/blobs/:blobId` | Presigned download URL |

- Send the server head you last synced through (`lastSyncedVersion`). Equal to
  ours ⇒ your push is accepted and stamped with versions. Behind ⇒ the push is
  **refused** and you get what you're missing; merge, then push again.
- Order everything by `version`. Never by a timestamp — no clock, yours or ours,
  participates in ordering.
- Deletes are soft and versioned, so they sync like any other change.
- These routes gate on the **`plants-backup`** product, not `plants`. Same
  inert-until-`ENFORCE_ENTITLEMENTS` behaviour as §4, but a user entitled to
  `plants` is not automatically entitled to backup.
- The endpoints in §4.1–4.2 keep working and are versioned too, so an account
  that predates sync is adopted into the feed automatically on first check-in.

---

## 5. AI endpoints (contract v4)

Full contract in [`AI_API.md`](./AI_API.md) — read it before implementing. Summary:

| Endpoint | Purpose |
|---|---|
| `POST /v2/ai/identify` | Identify a plant the user **has** (photo / text / voice transcript) |
| `POST /v2/ai/suggest` | Recommend plants for a spot the user **wants** to fill |
| `POST /v2/ai/plant-profile` | **Full** care data for one chosen plant |
| `POST /v2/ai/interpret-location` | Free-text description → structured `conditions` / `placement` |
| `POST /v2/ai/care-plan` | Turn one plant into a ready-to-insert reminder schedule |

### The two-phase shape — plan your screens around this

```
identify / suggest  →  lean candidates  →  user taps one  →  plant-profile  →  full care
                       (card + filters)                      (everything else)
```

List endpoints return only what a card draws and what a filter needs. Watering
cadence, pruning, flowering, container sizing and common problems come from
`plant-profile`, called for the one plant the user picked. So **do not expect
`watering.everyNDays` in a list response** — the list has `wateringNeed`
(`low|moderate|high`) for the icon, nothing more.

**Cache profiles, not lists.** A profile depends only on
*(plant, setting, climate zone)*, never on the user, so caching by
`botanicalName + setting + zone` is correct and saves a lot of the shared daily
quota. List results are per-request; don't cache them.

### What matters most for the client

- **All five endpoints share one daily quota** (default 20/user/day). `429` carries
  `used` and `limit`. Validation errors (400) never consume quota.
- **`outcome` is not an error.** `identify` can return `"uncertain"` or
  `"no_plant_detected"`, and `suggest` can return `"no_matches"` — all with HTTP
  **200**, an empty `candidates` array and a `guidance` string. Render an empty
  state with that guidance, never a failure.
- **Set the HTTP timeout to ≥ 60 s** and show progress. Photos are raw base64 (no
  `data:` prefix) with a `mediaType` from `image/jpeg|png|webp|gif`, max 10 MB.
- **Downsize photos on device to ~2048 px on the long edge.** The server downsizes
  to 2048 anyway, but a raw 4032x3024 photo is ~10 MB against ~1.2 MB — that ~88%
  is the user's upload time and mobile data. Send JPEG. A photo that doesn't decode
  returns `400 "Could not decode image: ..."` and costs no quota.
- **Send `conditions` whenever you have it** — still the single biggest quality
  lever. Without it the model cannot judge hardiness and `hardiness` comes back
  `null`.
- **Don't build a form for `conditions`.** `POST /v2/ai/interpret-location` turns
  one text field into it: *"Kaszuby"*, *"coastal California"*, *"winter min -5C"*
  or *"sunny, windy, east-south slope"*. It answers `resolved` with a ready-to-use
  object, or `needs_refinement` with **at most 3** follow-up questions (usually
  one — the region, which is worth more than temperatures). A `resolved` result is
  validated server-side against the same rules the other endpoints apply, so it
  can be passed straight through. Use `scope: "area"` per spot, describing the
  *difference* ("shady, less wind than the rest") and passing the saved general
  conditions as `generalConditions`.
- **On suggest, the note and mic collect wishes — not a description of the spot.**
  `textNote` and `voiceTranscript` reach the model as *what the user wants growing
  here* ("something colourful the dog can't poison itself on"); the two are
  labelled identically, so one field can accept either. Where it goes comes from
  `areaDescription` + the area's structured `conditions`/`placement`, and the
  photo, which is of the area. Free text about the *place* goes through
  `interpret-location` instead — sent as a wish it duplicates the conditions it
  restates and can provoke needless compromise wording in `headline`. Label the
  field "What do you want here?", not "describe the spot".
- **Show `interpretation` + `assumptions` and let the user correct them.** An
  inferred climate zone drives hardiness advice, so a wrong guess is worth catching
  before it reaches plant recommendations.
- **Everything is structured now — the v3 prose fields are gone.** `headline` (one
  line per card) and the profile's `summary` are the only free text. Icons, filters
  and reminders all come from enums.
- **Two score fields, one per endpoint.** `certainty` on identify
  (`very_high|high|medium`), `match` on suggest (`excellent|good|fair`); the other
  is always `null`. Bands are derived server-side from the score, so a label can
  never contradict its number. Nothing below `medium` certainty is ever returned.
- **`hardiness` is `null` unless outdoor AND perennial.** `null` means *unknown*,
  never "not hardy" — the server refuses to guess a verdict that could kill a
  plant. An annual has no hardiness by definition.
- **`container` is present indoors too** — every houseplant is potted. Only
  `frostProofPotNeeded` is outdoor-only.
- **Duplicates are collapsed for you.** Regional synonyms arrive folded into
  `identity.alsoKnownAs` on a single card ("Ice plant (also: Pigface, Noon
  flower)"), and suggest is capped at one per genus and one per
  family+form+stature group. Surface `alsoKnownAs` — it's how a user recognises a
  plant they know by a local name.
- **Hard constraints are enforced server-side**, so `candidates` may be shorter
  than 5 or empty. An *unknown* value never causes a drop, so if you promise
  "pet-safe" or "winter-hardy" on screen, check the field is non-null yourself.
- **The cadence guarantee holds on both surfaces:** exactly one of
  `everyNDays`/`timesPerWeek` (and of `every_n_weeks`/`times_per_week`) is non-null
  and in range, so the occurrence generator can never get a zero-length step.
  `watering.winterFactor: 0` is the special case — it means *suspend the reminder*,
  not "every 0 days".
- **Two watering fields most clients miss:** `establishmentWeeks` (a newly planted
  specimen needs a denser schedule for its first season) and
  `rainfallSufficientWhenEstablished` (an established hardy shrub outdoors needs no
  routine watering at all — don't schedule one).

### Recommended chaining

Identify or suggest → user picks → `plant-profile` with that candidate's
`identity.botanicalName` → `care-plan` with the **profile inside `plant`**. The
care-plan prompt treats a supplied `watering` block as authoritative and reads
`pruning.seasons`, `establishmentWeeks` and `hardiness` to place reminders in the
right windows, so the reminder the user was shown and the reminder they get stay
identical.

---

## 6. Client implementation checklist

**Networking**
- [ ] Gateway prefix (`/plants`) as one build constant, per environment.
- [ ] 60 s+ timeout for `/v2/ai/*`; shorter default elsewhere.
- [ ] Uniform decoding of `{ "error": "..." }`, plus `used`/`limit` on 429.
- [ ] Unknown JSON keys ignored on decode — the API adds fields additively.

**Auth**
- [ ] Cognito pool + client id per environment, `plantera-*` pool.
- [ ] Tokens in Keychain / Keystore; access token on every request.
- [ ] Refresh on 401 → retry once → fall back to re-login.
- [ ] Device-side password-policy validation before sign-up.
- [ ] `UserNotConfirmedException` routes to the confirmation screen.
- [ ] All auth behind one `AuthService` interface, for the eventual `users-api` swap.
- [ ] Handle `403 Not entitled` even though enforcement is currently off.

**AI**
- [ ] Onboarding uses `interpret-location` (one text field), not a conditions form.
- [ ] Refinement round: render `questions`, resend `description` **plus** `answers`
      (the call is stateless), then persist the resolved `conditions`.
- [ ] `interpretation` / `assumptions` shown for confirmation and editable.
- [ ] `locale` sent as a BCP-47 tag (a malformed one is a 400, not a fallback).
- [ ] Refinement questions with `localized: false` replaced by your own copy,
      keyed on `targetField` — that fallback is English.
- [ ] Location profiles stored as a **list** (N locations × N areas), even if the
      UI only shows indoor + outdoor.
- [ ] Persist and attach `conditions` to every AI call.
- [ ] Two-phase flow: list → `plant-profile` on tap, not a profile per card.
- [ ] Profile cache keyed on `botanicalName + setting + zone`.
- [ ] `outcome` handled as a 200 state: `uncertain` / `no_plant_detected` /
      `no_matches` each render `guidance`, never an error toast.
- [ ] Icons, filters and reminders derived from enums only — there is no prose left.
- [ ] `certainty` vs `match` — read the one your endpoint populates.
- [ ] Null-safe rendering of `hardiness`, `flowering`, `pruning`, `edible`,
      `container.minPot`; `hardiness: null` means unknown, not "not hardy".
- [ ] `identity.alsoKnownAs` surfaced, so local names are recognisable.
- [ ] Quota exhaustion (429) surfaced as its own state.
- [ ] `watering.winterFactor === 0` suspends the reminder rather than scheduling it.
- [ ] `establishmentWeeks` drives a denser first-season schedule.
- [ ] `rainfallSufficientWhenEstablished` suppresses routine outdoor watering.
- [ ] Re-check a hard promise ("pet-safe") client-side: unknown values are not filtered.

**Sync** (full checklist in [`SYNC_API.md`](./SYNC_API.md) §10)
- [ ] `lastSyncedVersion` persisted, advanced only after a pull is applied in full.
- [ ] Dirty set persisted; entries cleared only when they come back in `applied`.
- [ ] `pushApplied: false` triggers merge + re-push, not an error dialog.
- [ ] Ordering by `version` everywhere; `syncedAt` is display-only.
- [ ] `serverState` (AI analysis) stored, rendered, and never echoed back in `data`.
- [ ] Blobs uploaded before the check-in that references them.
- [ ] `409 RESEED_REQUIRED` implemented — it will happen after a support restore.

---

## 7. Known gaps and open questions

1. **No OpenAPI/Swagger spec** for `plants`. These Markdown documents are the
   contract. If you want codegen, one needs to be authored — worth raising.
2. **`users-api` is built but not deployed** (§3.5). Confirm whether the mobile
   release should ship against Cognito directly (assumed here) or wait, and how
   the pool migration will be handled for existing users.
3. **Entitlements are not enforced** yet (`ENFORCE_ENTITLEMENTS` unset). If the
   product plan depends on gating, this needs a decision before launch.
4. **No server-side profile caching yet.** The endpoint is shaped for it and the
   cache key is stable, but the store isn't built — so cache on device for now.
   Highest-value backend follow-up; see `AI_V4_DESIGN.md` §4.
5. **No fertilizing spec** on a profile — fertilizing exists only as a care-plan
   reminder. Add it when reminders are generated straight from a profile.
6. **AI results carry `botanicalName`, not a catalog `speciesId`**, but
   `POST /v2/plants` validates `speciesId` against the catalog. "Add to plan" must
   either omit it or resolve via `GET /v2/species?search=` — and the model's species
   may not be in the catalog at all. Needs a product decision.
7. **CloudFront reaches the origin over plain HTTP** (no ALB/origin cert yet).
   Fine behind CloudFront; never point a client at the origin IP directly.
8. **Sync has no real-time channel** — the client checks in on foreground, after
   local edits and on reconnect. Fine for a gardening app, but if the product
   wants live multi-device updates, that's a separate build.
9. **Sync conflicts are last-writer-wins per entity**, with no field-level
   merge: two devices editing one plant means one version of that plant wins
   whole. Decide whether the UI should say anything when that happens.
10. **Blob storage must be enabled per environment** (`SYNC_BLOB_BUCKET`).
    Where it isn't, `/v2/sync/blobs` answers `503` and photo sync has to be
    hidden — confirm which environments have it before building the UI.
