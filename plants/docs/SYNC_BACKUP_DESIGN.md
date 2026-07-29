# Cloud Backup & Sync — Design Plan

**Status:** proposal / plan only — nothing implemented.
**Scope:** backup + sync of the mobile app's garden data (gardens, areas,
plants, and future entity types) for paying users, on DynamoDB + S3.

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
version   : number            (per-user global version)
deleted   : boolean           (tombstone flag; absent = live)
deletedAt : ISO string        (tombstone only, for GC)
data      : map               (client payload envelope, see below)
schemaVersion : number        (client payload schema, for forward compat)
gsi1pk    : USER#<userId>#SYNC
gsi1sk    : version           (number)
```

- **New GSI** (`gsi1`): partition `USER#<id>#SYNC`, sort key `version`.
  Pull = `Query gsi1 WHERE gsi1pk = ... AND gsi1sk > :since`, ascending,
  paginated. The index is *sparse*: quota items, profile, pending-AI etc.
  never get `gsi1pk`, so they never appear in the feed.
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
// response (case 2)
{ "head": 44, "applied": { "<id>": 42, "<id2>": 43, "<id3>": 44 }, "changes": [] }

// response (case 3)
{ "head": 44, "applied": {},
  "changes": [ { "type": "area", "id": "…", "version": 42, "deleted": false, "data": {…} }, … ],
  "nextCursor": "…"              // present when more pages remain
}
```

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
- Applying a push: `TransactWriteItems` = N entity puts + the conditional
  head update (≤100 items/transaction → chunk large pushes, each chunk
  advancing head with its own condition; a crash between chunks leaves a
  correct prefix applied and the client resumes on retry).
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
≥ 90 days (TTL attribute), and record `oldestRetainedVersion` in
`SYNC#META` when GC runs. A client whose `lastSyncedVersion` predates it
gets the "re-seed" error from §4.1-step-1's family and does a full pull.

---

## 5. Edge cases (decided here so they don't get improvised later)

| Case | Behaviour |
|---|---|
| Fresh install / new device | `lastSyncedVersion=0`, empty push → full pull. |
| Reinstall over unsynced data | Same; local data is gone by definition — that's the product pitch for backup. |
| User downgrades from paid | Stop accepting check-ins (entitlement gate 403). Keep data for a grace period (e.g. 90 days), then delete; document it. |
| Account deletion (`DELETE /v1/users/me`) | Purge the user's sync partition + S3 prefix. |
| Payload too big | Per-entity cap; reject the *entity* with a per-item error, not the whole batch. |
| Duplicate id, different type | Allowed — key is (user, type, id). |
| Same entity twice in one push | Last occurrence wins; earlier ones are dead weight — validate & collapse server-side. |
| Client clock wrong | Irrelevant — no timestamps participate in ordering. |

---

## 6. API surface (sketch)

| Method | Path | Purpose |
|---|---|---|
| POST | `/v2/sync/checkin` | The protocol above (push+pull in one trip). |
| GET | `/v2/sync/changes?since=&cursor=` | Pull-only (first sync, background refresh) — same shape as a case-3 response. |
| POST | `/v2/sync/blobs` | Pre-signed S3 upload URL for a new blob. |
| GET | `/v2/sync/blobs/:blobId` | Pre-signed download URL. |

All behind `cognitoAuthMiddleware` + `requireEntitlement(…)` — this is the
first feature that genuinely needs entitlement enforcement on (a `backup`
or `plants` product string; needs the entitlement store from
`docs/USERS_API.md` to become real, or an interim claim).

---

## 7. Integration decisions in this codebase

### 7.1 Two write paths must not coexist unversioned

Today the mobile app writes through `POST/PATCH /v2/areas`, `/v2/plants`
etc., which know nothing about versions. If those endpoints keep writing
while sync exists, server-side writes would be invisible to the feed and
devices would drift. Decide one of:

- **(Recommended)** The app goes local-first: sync becomes the *only* write
  path for garden data from the client; existing CRUD write endpoints are
  deprecated for the mobile client (kept for admin/tests). Server-initiated
  mutations that remain (e.g. legacy `analysis/decision` applying AI state
  onto a plant) are routed through the same "assign next version + bump
  head" helper so they enter the feed like any other change.
- Or: every existing CRUD write is retrofitted to stamp versions. More
  churn, same helper, keeps REST semantics — only worth it if the web/API
  surface must stay writable.

### 7.2 Typed items vs. opaque envelope

Server features (legacy analyze, species linking) read typed `PlantItem`
fields. Plan: keep top-level typed attributes for `area`/`plant` as a
projection *derived from* `data` at write time (server-side mapper per
known type; unknown/new types are stored envelope-only). The `data`
envelope is authoritative for sync round-trips, so adding a client field
never requires a server deploy.

### 7.3 Per-product counters

The counter is **per user per product** (this design lives in plants-api;
`chores`/`baking`/`organizer` would each get their own `SYNC#META` and
feed if they adopt it). One global cross-app counter would couple deploys
and make one app's chatty writes churn another app's sync — not worth it.

---

## 8. Rollout phases

1. **Foundation:** GSI + `SYNC#META` + version-assignment helper;
   `checkin` with push (case 2) and pull (case 3) unpaginated; entity cap;
   tombstones; PITR flag in Terraform. Mock-free integration tests against
   local Dynamo (two simulated devices, the §4.1 worked example verbatim,
   race on the conditional head).
2. **Hardening:** pagination + cursors, tombstone TTL/GC + re-seed error,
   entitlement enforcement, metrics (check-ins, push sizes, conflict-retry
   rate — that last one tells us if LWW is actually hurting anyone).
3. **Blobs & extras:** S3 pre-signed blob flow, orphan sweep, optional
   nightly S3 snapshot export, downgrade grace-period job.

## 9. Explicitly out of scope (for now)

- Field-level / CRDT merging — revisit only if conflict-retry metrics show
  real multi-device contention.
- Real-time push (WebSocket/poll notifications) — check-in on app
  foreground + after local edits is enough for a gardening app.
- Cross-app shared feed (§7.3).
- End-to-end encryption of backups (worth a product decision later; the
  design doesn't preclude it since `data` can be an encrypted blob, but AI
  features that read plant data would break).
