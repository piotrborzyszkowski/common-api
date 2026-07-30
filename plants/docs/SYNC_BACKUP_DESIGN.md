# Cloud Backup & Sync — Design

**Status:** implemented under `/v2/sync` — see
[`SYNC_API.md`](./SYNC_API.md) for the client contract. Three decisions changed
while building; they are recorded in §0 and inline where they apply.
**Scope:** backup + sync of the mobile app's garden data (gardens, areas,
plants, and future entity types) for paying users, on DynamoDB + S3.

---

## 0. What changed between plan and implementation

1. **No GSI. Pull is a strongly consistent partition query filtered on
   `version`.** The plan's `USER#<id>#SYNC` index would have been the cheaper
   read, but a GSI is only *eventually* consistent: an index that lags by one
   item while `head` already counts it lets a client advance its watermark past
   a change it never received — silent, permanent, per-device data loss. A user
   partition is one household's garden, so the filtered read costs a handful of
   RCUs. If partitions ever grow enough to matter, the escape hatch is feed
   *pointer* items (`SYNC#V#<version>`) in the same partition — still strongly
   consistent — not a GSI.
2. **A push is one `TransactWriteItems`: entity writes *and* the head bump,
   atomically.** The plan allowed allocating versions first and writing after,
   relying on the retry path to converge. Doing it atomically removes the window
   where `head` counts changes that are not yet readable, which is what makes
   `head` a watermark clients can trust. Cost: a push is capped at 99 entities
   (DynamoDB's 100-item transaction limit), so large dirty sets are chunked
   across consecutive check-ins.
3. **The pre-sync CRUD routes were retrofitted, not deprecated.** §7.1 offered
   both. Every write in `/v2/areas` and `/v2/plants` now allocates a version
   through the same helper, so the two write paths cannot drift, and existing
   accounts are adopted into the feed on first contact instead of needing a
   migration.

---

## 1. Verdict on the proposed scheme

The core idea — a **per-user, global, monotonically increasing version
number**, stamped on every create/update/soft-delete, with check-in comparing
the client's head version against the server's — is sound. It is a per-user
change feed with last-writer-wins semantics, and it has the right properties:

- No reliance on device clocks (timestamps lie; counters don't).
- One number answers "what do you have that I don't" in both directions.
- Ordered replay (`ORDER BY version`) makes partial transfers resumable.
- Soft deletes with versions mean deletions propagate like any other change.

Three corrections are needed before it's safe to build:

1. **Two devices break the "higher vs. lower" dichotomy.** With one device,
   exactly one side is ahead. With two devices on one account, both can be
   ahead of the server *at the same numbers*: device A and device B both
   assign v5 offline to different edits. The fix (§4) keeps the scheme but
   adds one rule: the server only accepts a push whose versions start
   directly above the server's current head; otherwise the client must pull
   first, merge, **re-stamp** its pending local edits above the new head,
   and push again. Single-device users never hit this path, so the happy
   path stays exactly as proposed.

2. **DynamoDB does not "enforce unique ids" the way the assumption hopes.**
   Uniqueness exists only on the full primary key `(PK, SK)`, and a `PutItem`
   on an existing key silently **overwrites** — it doesn't reject. That is
   actually what we want (upsert semantics for sync), but it means:
   - ids must be **client-generated UUIDs** (entities are created offline,
     so the server can't assign them), relying on UUIDv4 collision odds
     rather than any database constraint;
   - uniqueness is per *(user, entityType, id)* — two users, or two entity
     types, can reuse an id without clashing, which is fine.

3. **The server, not the client, must own the authoritative counter.**
   The client keeps a local counter as a *draft* ordering of its offline
   edits, but the number that goes into the database is confirmed by the
   server at push time under an optimistic-concurrency check (§4.2).
   Otherwise two racing check-ins can both write "v7".

Everything below assumes those three amendments.

---

## 2. Concepts and invariants

| Term | Meaning |
|---|---|
| `version` | Per-user integer, starts at 0, +1 per accepted change to any entity. Never reused, never decreases. Gaps are allowed (failed/partial pushes) and harmless. |
| `head` | The user's highest accepted version on the server. Stored once per user. |
| `lastSyncedVersion` | Client-side: the server head as of the last successful check-in. **Distinct from** the client's local counter — this is the key to multi-device correctness. |
| dirty set | Client-side: local edits made since `lastSyncedVersion`, in local edit order. |
| tombstone | A soft-deleted entity: the item stays in the table with `deleted: true` and a fresh version, so the deletion syncs to other devices. |

Invariants:

- Every synced item carries exactly one `version`; an item's version changes
  on every accepted write (the item appears in the feed **once, at its
  latest state** — the feed is naturally compacted, clients never replay
  intermediate edits).
- `version > head` never exists in the table.
- A pull of "everything above X, ordered by version" at any moment yields a
  state that is consistent *per entity* (each entity is whole); cross-entity
  references (plant → area) may dangle mid-page, so clients apply a pull
  batch transactionally and tolerate dangling references until the pull
  completes.

Conflict policy: **last-writer-wins at entity granularity**, "last" meaning
last accepted by the server. For single-user personal garden data this is
proportionate; field-level merging is explicitly out of scope (noted in §9).

---

## 3. Data model

### 3.1 DynamoDB (main table, same table as today)

Synced entities reuse the existing item layout and gain sync attributes:

```
PK = USER#<userId>
SK = <TYPE>#<entityId>        e.g. GARDEN#<uuid>, AREA#<uuid>, PLANT#<uuid>
version    : number           (per-user global version)
entityType : string           (client-facing type, e.g. "plant")
deleted    : boolean          (tombstone flag; absent = live)
deletedAt  : ISO string       (tombstone only, for GC)
data       : map              (client payload envelope, see below)
schemaVersion : number        (client payload schema, for forward compat)
syncedAt   : ISO string       (server clock, diagnostics only — never ordering)
```

- **Pull** is `Query PK = USER#<id>` with `FilterExpression
  attribute_exists(version)` and `ConsistentRead: true`, sorted by version in
  memory and paged with a version cursor. The filter is what keeps quota,
  profile and pending-AI items out of the feed — they carry no `version`.
  ~~New GSI (`gsi1`)~~ — dropped, see §0.1. No new index exists, so no
  Terraform change to the table was needed beyond what was already there.
- **Head item**: `PK = USER#<id>`, `SK = SYNC#META`, holding `head`
  (number) plus bookkeeping (`lastCheckinAt`, device ids seen). All pushes
  update it with a **condition expression** (§4.2).
- **`garden` is a new entity type** — it exists in the mobile app but not
  on the server today. Rather than hand-modelling every current and future
  client entity, sync items carry the client's JSON in a `data` envelope.
  Known types (area, plant) can additionally keep their existing top-level
  attributes as a *projection* so current server features (legacy AI
  analyze, list endpoints) keep working — decision recorded in §7.2.
- Item limit is 400 KB → cap the per-entity payload (e.g. 256 KB, reject
  with a 413-style sync error); anything big (photos) goes to S3.

### 3.2 S3 (binary blobs)

- Bucket layout: `s3://<bucket>/users/<userId>/blobs/<blobId>`.
- Blobs are **immutable**: a changed photo is a new `blobId`; the entity's
  synced payload references blob ids. This keeps blobs outside the version
  scheme entirely — the version lives on the referencing entity.
- Client uploads/downloads via **pre-signed URLs** issued by the API
  (`POST /v2/sync/blobs` → presigned PUT; presigned GET on demand).
- Orphan cleanup: a periodic job (or S3 lifecycle + reference sweep) deletes
  blobs no live entity references; deferred to phase 3 (§8).

### 3.3 Backup vs. sync (they're different guarantees)

Sync above protects against device loss *once a check-in happened*. For
server-side disaster recovery additionally:

- Enable **DynamoDB point-in-time recovery** on the main table (one flag in
  Terraform, covers operator error / bad deploy corruption).
- Optional later: nightly export of each paying user's partition to S3 as a
  JSON snapshot (cheap, makes "restore my account to yesterday" a product
  feature rather than an ops ticket).

---

## 4. Protocol

### 4.1 Check-in (single round trip, does both directions)

`POST /v2/sync/checkin` (Bearer auth + entitlement gate)

```jsonc
// request
{
  "lastSyncedVersion": 41,        // server head as of my last successful sync
  "deviceId": "…",                // diagnostics only
  "changes": [                    // my dirty set, in local edit order; may be []
    { "type": "garden", "id": "…", "deleted": false,
      "schemaVersion": 3, "data": { …full entity… } },
    { "type": "plant",  "id": "…", "deleted": true }   // tombstone push
  ]
}
```

Server logic:

1. Read head. **If `lastSyncedVersion > head`** → client state is impossible
   (server restore from backup, or account wipe): respond with a distinct
   error telling the client to treat the server as authority and re-seed
   (client keeps unsynced edits as a fresh dirty set on top).
2. **If `lastSyncedVersion == head`**: nobody else moved the world since
   this client last looked. Accept the push: assign versions
   `head+1 … head+n` to the changes *in the order sent*, write them, bump
   head to `head+n` (conditionally, §4.2). Respond with the new head and an
   id→version map. Nothing to pull. *(This is the proposal's "client is
   higher" case, with the numbers confirmed server-side.)*
3. **If `lastSyncedVersion < head`**: someone else pushed since. Respond
   with the changes `version > lastSyncedVersion` (ordered, paginated) and
   the current head — and **do not apply the client's push in the same
   call**. The client merges (LWW per entity; a pulled change beats a local
   dirty edit of the same entity *or* the client surfaces it — client's
   choice of UX), re-stamps its remaining dirty set, and immediately
   checks in again, now hitting case 2. *(This is the proposal's "client is
   lower" case, plus the re-push loop that makes two devices safe.)*

```jsonc
// response (case 2) — as implemented
{ "head": 44, "pushApplied": true, "changes": [],
  "applied": [ { "type": "garden", "id": "…", "version": 42 }, … ] }

// response (case 3) — as implemented
{ "head": 44, "pushApplied": false, "reason": "behind", "applied": [],
  "changes": [ { "type": "area", "id": "…", "version": 42, "deleted": false, "data": {…} }, … ],
  "nextSince": 43                // present when more pages remain
}
```

`applied` is a list rather than the planned `id → version` map: ids are only
unique *per type*, so a map keyed by id alone would collide across types.

Worked example (the one from the proposal, extended to two devices):

- Phone creates garden(v1), edits it(v2), adds plant(v3), edits area(v4);
  checks in with `lastSyncedVersion=0`, 3 dirty entities → server head was
  0 → accepted as garden=v2→re-stamped… server assigns garden=1, plant=2,
  area=3 *(feed is compacted: the garden's two edits arrive as one entity
  at its latest state)* → head=3.
- Tablet (fresh install) checks in with `lastSyncedVersion=0`, no changes →
  case 3 → pulls everything (3 entities) → stores head=3.
- Both edit offline: phone edits the plant, tablet deletes the area.
  Phone checks in first (`lastSyncedVersion=3`) → case 2 → plant=v4, head=4.
  Tablet checks in (`lastSyncedVersion=3`, head is 4) → case 3 → pulls
  plant@v4, merges, re-pushes its area tombstone → area=v5(deleted),
  head=5. No edit was silently lost.

### 4.2 Concurrency & atomicity on the server

- Head bump is an `UpdateItem` on `SYNC#META` with
  `ConditionExpression: head = :expectedHead`. Two racing pushes → one
  wins, the loser gets the conditional failure and is answered as case 3.
  This is the entire concurrency story — no locks.
- Applying a push: **one** `TransactWriteItems` = N entity writes + the
  conditional head update. Not chunked into several transactions (§0.2): head
  must never count a change that is not yet readable, or a second device can
  mark itself synced through a version it never received. The 100-item
  transaction limit therefore caps a push at 99 entities, and oversized dirty
  sets are split across consecutive check-ins by the client (each check-in is
  itself atomic, so this stays resumable).
- Entity writes are `Update`, not `Put`: a `Put` would erase server-owned
  attributes the client does not echo back — the AI analysis on a plant is the
  live example (§7.2, `serverState`).
- Idempotency: retries re-send the same entities; they get *new* versions
  and overwrite themselves — harmless by design (upserts, LWW). Version
  gaps from failed transactions are harmless (clients only ever ask
  "> X").

### 4.3 Pull pagination

Case-3 responses are paginated (e.g. 200 entities or ~1 MB per page,
`nextCursor` = last version of the page — versions make perfect cursors).
The client persists `lastSyncedVersion` only after applying a *complete*
pull (all pages), applied atomically to local storage.

### 4.4 Tombstone retention

Tombstones must outlive the most-stale client. Policy: keep tombstones
≥ 90 days, and record `oldestRetainedVersion` in `SYNC#META` when GC runs. A
client whose `lastSyncedVersion` predates it gets `RESEED_REQUIRED` and does a
full pull — enforced on every check-in and pull.

**Not DynamoDB TTL.** TTL deletes items on its own schedule, outside our code,
so it could drop a tombstone without anything raising
`oldestRetainedVersion` — and stale clients would then keep entities the user
deleted, forever, with no signal. Pruning is instead an explicit
`pruneTombstones(userId, retentionDays)` that deletes and records the new
retention floor in one pass. It is implemented and tested but **not yet
scheduled** (phase 3).

---

## 5. Edge cases (decided here so they don't get improvised later)

| Case | Behaviour |
|---|---|
| Fresh install / new device | `lastSyncedVersion=0`, empty push → full pull. |
| Reinstall over unsynced data | Same; local data is gone by definition — that's the product pitch for backup. |
| User downgrades from paid | Stop accepting check-ins (entitlement gate 403). Keep data for a grace period (e.g. 90 days), then delete; document it. |
| Account deletion (`DELETE /v1/users/me`) | Purge the user's sync partition + S3 prefix. |
| Payload too big | Per-entity cap (256 KB) → `413 ENTITY_TOO_LARGE` naming the offending index; whole-push caps (99 entities / 3 MB) → `413 PUSH_TOO_LARGE`. |
| Deeply nested payload | Rejected at 30 levels — DynamoDB refuses documents nested past 32, and the failure would otherwise surface as an opaque 500. |
| Client type collides with server keyspace | Rejected: `quota`, `profile`, `subscription`, `pending-ai`, `sync`, `catalog`, `user`, `species` are reserved. Without this a client could push `type: "quota"` and rewrite its own AI quota counter. |
| Duplicate id, different type | Allowed — key is (user, type, id). |
| Same entity twice in one push | Collapsed server-side to its latest value, kept at the position where it first appeared so a batch's referential order (area before the plant pointing at it) survives. A transaction may not touch one key twice, so this is required, not cosmetic. |
| Client clock wrong | Irrelevant — no timestamps participate in ordering. |

---

## 6. API surface (sketch)

## 6. API surface (as built)

| Method | Path | Purpose |
|---|---|---|
| POST | `/v2/sync/checkin` | The protocol above (push+pull in one trip). |
| GET | `/v2/sync/changes?since=&limit=` | Pull-only (first sync, background refresh) — same shape as a case-3 response. |
| GET | `/v2/sync/state` | Head, retention floor and the live limits, for diagnostics. |
| POST | `/v2/sync/blobs` | Pre-signed S3 upload URL for a new blob. |
| GET | `/v2/sync/blobs/:blobId` | Pre-signed download URL. |

All behind `cognitoAuthMiddleware` + `requireEntitlement('plants-backup')`
(`SYNC_ENTITLEMENT_PRODUCT`) — this is the first feature that genuinely needs
entitlement enforcement on. Like the existing `plants` gate it stays inert
until `ENFORCE_ENTITLEMENTS=true`, which still needs the entitlement store
from `docs/USERS_API.md` to become real.

---

## 7. Integration decisions in this codebase

### 7.1 Two write paths must not coexist unversioned

Today the mobile app writes through `POST/PATCH /v2/areas`, `/v2/plants`
etc., which know nothing about versions. If those endpoints keep writing
while sync exists, server-side writes would be invisible to the feed and
devices would drift.

**Decided: retrofit** (the plan's second option). Every write in
`createArea`/`updateArea`/`archiveArea`/`createPlant`/`updatePlant`/
`markPlantPlanted`/`applyAiResultToPlant` goes through
`commitVersionedWrite`, which allocates the next version and bumps head in the
same transaction. Two reasons it beat deprecating the routes: the AI flow
writes to plants server-side and needs the same helper anyway, and accounts
that already have CRUD-created data keep working — their first check-in
**adopts** those items into the feed (versions assigned oldest-first) instead
of requiring a migration.

Users who have never synced have no `SYNC#META`, so the retrofitted writes
take the unversioned path and behave exactly as before — no cost imposed on
non-paying users.

The recommendation for the *client* is unchanged: go local-first and treat
`/v2/sync` as the only write path for garden data.

### 7.2 Typed items vs. opaque envelope

Server features (legacy analyze, species linking) read typed `PlantItem`
fields. Top-level typed attributes for `area`/`plant`/`garden` are kept as a
projection *derived from* `data` at write time (allow-listed per type in
`syncTypes.ts`; unknown/new types are stored envelope-only), so adding a
client field never requires a server deploy.

Two details the implementation had to settle:

- **Merge direction on read.** The wire payload is
  `{ ...item.data, ...projectedTopLevelFields }` — the projection wins for
  allow-listed fields. After a sync push the two are identical; after a CRUD
  write only the top level is fresh, so this single rule makes both write
  paths correct without the CRUD routes having to rewrite the envelope.
- **Server-owned fields travel separately.** The AI analysis on a plant is
  returned as read-only `serverState`, never merged into `data`, and entity
  writes use `Update` so a client push cannot erase it.

### 7.3 Per-product counters

The counter is **per user per product** (this design lives in plants-api;
`chores`/`baking`/`organizer` would each get their own `SYNC#META` and
feed if they adopt it). One global cross-app counter would couple deploys
and make one app's chatty writes churn another app's sync — not worth it.

---

## 8. Rollout status

**Done (phases 1–2, plus the blob flow from phase 3):**

- `SYNC#META`, version allocation, the atomic push, and the
  strongly-consistent pull with version cursors and pagination.
- Soft deletes, restore-by-push, `pruneTombstones` + `RESEED_REQUIRED`.
- Entity/push caps, nesting cap, reserved-type rejection, duplicate collapsing.
- Retrofitted CRUD writes and first-contact adoption of pre-sync data.
- Entitlement gate on `plants-backup`; PITR was already enabled on the table.
- S3 blob bucket (Terraform), presigned upload/download, IAM scoped to
  `users/*`.
- Tests: 60 across `tests/sync-api.test.ts` (real DynamoDB Local — the §4.1
  worked example, the two-device race, adoption, pagination, pruning) and
  `tests/syncValidation.test.ts` (pure rules, no AWS).

**Not done:**

- **Scheduling `pruneTombstones`** — the function exists; nothing calls it on a
  timer yet, so retention is not actually enforced in production.
- **Orphaned-blob sweep** — nothing deletes a blob whose entity stopped
  referencing it.
- **Downgrade grace period** — a lapsed subscription gets `403` and the data
  simply stays; the "keep 90 days, then delete" job in §5 is unimplemented.
- **Account-deletion purge** — `DELETE /v1/users/me` lives in users-api and
  does not yet call anything here to drop the sync partition and S3 prefix.
- **Metrics** — check-in count, push sizes and the conflict-retry rate are not
  emitted yet; that last number is what would tell us whether LWW is hurting
  real multi-device users.
- **Nightly per-user S3 snapshot export** (optional, §3.3).

## 9. Explicitly out of scope (for now)

- Field-level / CRDT merging — revisit only if conflict-retry metrics show
  real multi-device contention.
- Real-time push (WebSocket/poll notifications) — check-in on app
  foreground + after local edits is enough for a gardening app.
- Cross-app shared feed (§7.3).
- End-to-end encryption of backups (worth a product decision later; the
  design doesn't preclude it since `data` can be an encrypted blob, but AI
  features that read plant data would break).
