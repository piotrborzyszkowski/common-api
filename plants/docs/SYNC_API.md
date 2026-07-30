# Cloud Backup & Sync — Mobile Client Handoff

**Audience:** the engineer/agent implementing sync in the Plantera mobile client.
**Service:** `plants-api`, routes under `/v2/sync` (gateway: `/plants/v2/sync/...`).
**Status:** implemented, merged, covered by 60 server tests. Blob endpoints need
`SYNC_BLOB_BUCKET` in the environment — where it is unset they return `503` and
photo sync must be hidden.

This document is the contract. It is deliberately exhaustive: every field, every
response variant, every rule that can corrupt data if broken. Read §1–§3 before
writing code, then use the rest as reference.

| Companion | What it covers |
|---|---|
| [`MOBILE_HANDOFF.md`](./MOBILE_HANDOFF.md) | Base URL, Cognito auth, token lifecycle, the CRUD and AI endpoints |
| [`SYNC_BACKUP_DESIGN.md`](./SYNC_BACKUP_DESIGN.md) | Why the protocol is shaped this way; rejected alternatives; what is still unbuilt server-side |
| [`AI_API.md`](./AI_API.md) | The AI contract, whose output lands on plants as `serverState` |

---

## 1. The model

Each user has one server-owned counter, **`head`**. Every accepted change —
create, edit or delete, on any entity type — stamps the next value of that
counter onto the entity it touched. One number therefore answers both
directions of "what does the other side not have yet", and orders every change
in the account.

Five rules follow. All five are load-bearing; breaking any of them loses data.

1. **The server assigns versions.** You may keep a local edit order, but the
   authoritative numbers arrive in the response. Never invent a version.
2. **`lastSyncedVersion` is the server head you last synced through** — not a
   count of your local edits, not a timestamp. It is the only thing that tells
   the server what you already hold.
3. **A push is accepted only if your `lastSyncedVersion` still equals the
   server's `head`.** If another device moved head first, your push is
   **refused** and the response carries what you are missing instead. Merge,
   then push again. A single-device user never hits this path.
4. **Order by `version`, never by a clock.** No timestamp — yours or ours —
   participates in ordering. `syncedAt` is for display and debugging only.
5. **The feed is compacted.** An entity appears once, at its latest version. Five
   offline edits to one garden arrive on the other device as one garden, not
   five events. There is no event log to replay and no intermediate states.

Deletes are **soft**: a deleted entity keeps its place in the feed with
`deleted: true` and a fresh version, so deletions propagate like any other
change. Pushing the same id later *with* `data` **restores** it.

Conflicts are **last-writer-wins per entity**, where "last" means last accepted
by the server. There is no field-level merge: if two devices edit one plant, one
whole version of that plant wins. See §7.

---

## 2. State the client owns

### 2.1 What must survive process death

| State | Meaning | Consequence of losing it |
|---|---|---|
| `lastSyncedVersion` | Server head at the last **fully applied** sync. Starts at `0`. | Every sync becomes a full re-download (correct, just wasteful) |
| dirty set | Which local entities changed since `lastSyncedVersion`, in local edit order | **Offline edits never reach the server** — the actual data-loss case |
| entity store | The entities: `type`, `id`, `data`, `version`, `deleted`, `serverState` | Full re-download |
| blob upload queue | Photos captured offline that have not been PUT yet | Entities referencing blobs that do not exist |

### 2.2 A concrete local schema

Platform-neutral; map onto SQLite/Room/CoreData as you prefer.

```sql
CREATE TABLE entity (
  type           TEXT NOT NULL,          -- "garden" | "area" | "plant" | your own
  id             TEXT NOT NULL,          -- client-generated UUIDv4
  data           TEXT NOT NULL,          -- JSON envelope, exactly what you send/receive
  server_state   TEXT,                   -- JSON, read-only (§5.5). Never send back.
  version        INTEGER,                -- server version; NULL until first accepted
  schema_version INTEGER,                -- your payload version (§13)
  deleted        INTEGER NOT NULL DEFAULT 0,
  dirty          INTEGER NOT NULL DEFAULT 0,   -- 1 = has local changes to push
  dirty_seq      INTEGER,                -- local edit order, for stable push ordering
  PRIMARY KEY (type, id)
);

CREATE TABLE sync_meta (             -- single row
  last_synced_version INTEGER NOT NULL DEFAULT 0,
  last_success_at     TEXT
);

CREATE TABLE blob_upload (
  blob_id     TEXT PRIMARY KEY,      -- assigned by the server, not by you
  local_path  TEXT NOT NULL,
  state       TEXT NOT NULL,         -- pending | uploaded | failed
  attempts    INTEGER NOT NULL DEFAULT 0
);
```

Two update rules that are not optional:

- Advance `last_synced_version` **only after** a pull has been applied
  *completely* (all pages) and committed. A crash mid-pull must re-run the same
  pull, not skip past it.
- Clear `dirty` **only for entities that came back in `applied`** on a
  successful check-in.

### 2.3 Ids

Client-generated, because entities are created offline. Use **UUIDv4**.

- Allowed: `A-Za-z0-9_.:-`, 1–128 characters. No `#`.
- Uniqueness is per `(type, id)` — the same id under `plant` and `area` is two
  different entities. Don't rely on that; just use UUIDs.
- Ids are permanent. Never renumber an entity after it syncs; that reads as a
  delete plus a create to every other device.

---

## 3. The sync algorithm

### 3.1 Rules of engagement

- **Single-flight.** Exactly one sync may run at a time per device. Two
  overlapping syncs will race on `lastSyncedVersion` and can drop a dirty entry.
  Guard with a mutex/actor and coalesce triggers.
- **Triggers:** app foreground, after a burst of local edits (debounce 2–5 s),
  manual pull-to-refresh, regaining connectivity, and a background task if you
  have one (iOS `BGAppRefreshTask` / Android `WorkManager`). There is no server
  push channel — nothing to subscribe to.
- **Bounded loop.** Cap the merge-and-retry loop (5 iterations is plenty) so a
  pathological race can't spin forever. Leaving work for the next trigger is
  always safe.
- **Backoff** on 5xx/network: 1s, 2s, 4s, 8s, 16s with jitter, then give up
  until the next trigger.

### 3.2 Pseudocode

```
function sync():                       # holds the single-flight lock
    for attempt in 1..5:
        batch = dirtyEntities(limit: maxPushEntities, maxBytes: maxPushBytes)
        response = POST /v2/sync/checkin {
            lastSyncedVersion: meta.lastSyncedVersion,
            deviceId: stableDeviceId,
            changes: batch.map(toWireChange)
        }

        if response.status == 401:  refreshToken(); continue
        if response.status == 403:  markBackupUnavailable(); return
        if response.status == 409 and body.code == "RESEED_REQUIRED":
            reseed()                                   # §8.3
            continue
        if response.status == 413:  splitBatchSmaller(); continue
        if response.status >= 500 or networkError:  backoff(); continue

        # 200 — apply what came back, in one local transaction per page
        applyPage(response.changes)
        cursor = response.nextSince
        while cursor != null:
            page = GET /v2/sync/changes?since={cursor}
            applyPage(page.changes)
            cursor = page.nextSince
            response = page                            # keep the latest head

        transaction:
            meta.lastSyncedVersion = response.head
            if response.pushApplied:
                for a in response.applied:
                    entity(a.type, a.id).version = a.version
                    entity(a.type, a.id).dirty = 0
        commit

        if response.pushApplied and noMoreDirty() : return
        if not response.pushApplied: continue          # we were behind; merged, retry
        # push applied but more dirty remain (chunked) → loop again
    return                                             # try again next trigger
```

`applyPage(changes)` — one local transaction per page:

```
for change in changes:                 # already ordered oldest → newest
    local = entity(change.type, change.id)

    if change.deleted:
        deleteLocally(change)          # or tombstone locally
        continue

    if local != null and local.dirty:
        resolveConflict(local, change) # §7 — pick ONE policy
    else:
        upsert(change.data, change.version, change.schemaVersion, change.serverState)
```

### 3.3 Transaction boundaries that matter

- Apply a page **atomically**. Within a page, a plant may arrive before the area
  it references; tolerate dangling references until the page commits.
- Never commit `lastSyncedVersion` in the same breath as a *partial* page.
- If your store can't do multi-row transactions, write a `pending_page` marker
  first and clear it after, and re-run the pull if the marker survives a crash.

### 3.4 A lost response is safe

If a check-in times out after the server applied it, your retry sends the same
`lastSyncedVersion`, the server is now ahead, and you get **your own change
echoed back** as a normal pulled change. That's expected. Practical tip: when
applying a pulled change for an entity that is dirty locally, compare payloads —
if they are equal, clear `dirty` instead of re-pushing. Without that you'll push
a semantically identical entity again and burn a version (harmless, but noisy).

---

## 4. Wire contract

All routes require `Authorization: Bearer <Cognito access token>` (see
`MOBILE_HANDOFF.md` §2) and the `plants-backup` entitlement (§12.3).
All errors use `{ "error": "<message>" }`, plus `code` where §10 lists one.

### 4.1 `POST /v2/sync/checkin`

The one call a normal cycle makes. Pushes, pulls, or both.

**Request**

| Field | Type | Required | Notes |
|---|---|---|---|
| `lastSyncedVersion` | integer ≥ 0 | **yes** | The head you last synced through. `0` on first run |
| `deviceId` | string ≤ 128 chars | no | Diagnostics/logs only. Not used for identity or routing |
| `changes` | array | no | Your dirty set. Omit or `[]` for a pull-only check-in |

Each element of `changes`:

| Field | Type | Required | Notes |
|---|---|---|---|
| `type` | string | **yes** | `^[a-z][a-z0-9-]{0,31}$`. Reserved names rejected (§5.1) |
| `id` | string | **yes** | `^[A-Za-z0-9_.:-]{1,128}$` |
| `data` | object | yes, unless `deleted` | Your envelope. Max 256 KB serialised, max 30 levels deep |
| `deleted` | boolean | no | `true` = tombstone. `data` may be omitted |
| `schemaVersion` | integer ≥ 0 | no | Your payload version, stored and echoed back verbatim |

```jsonc
{
  "lastSyncedVersion": 41,
  "deviceId": "ipad-3f9c",
  "changes": [
    { "type": "garden", "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "schemaVersion": 3,
      "data": { "name": "Home garden", "notes": "south facing" } },
    { "type": "plant", "id": "b1e2c3d4-0000-4000-8000-000000000001", "deleted": true }
  ]
}
```

**Response A — push accepted** (`200`). You were at head.

```jsonc
{
  "head": 43,
  "pushApplied": true,
  "applied": [
    { "type": "garden", "id": "7c9e6679-…", "version": 42 },
    { "type": "plant",  "id": "b1e2c3d4-…", "version": 43 }
  ],
  "changes": []
}
```

- `applied` is in the same order the server assigned versions, which is the
  order you sent (after duplicate collapsing, §11).
- It is a **list, not a map keyed by id** — ids are only unique per type.
- → set `lastSyncedVersion = head`; record each `version`; clear those `dirty`.

**Response B — you are behind** (`200`). Another device pushed first.

```jsonc
{
  "head": 44,
  "pushApplied": false,
  "reason": "behind",
  "applied": [],
  "changes": [ /* entity objects, version > your lastSyncedVersion, oldest first */ ],
  "nextSince": 43
}
```

- **Your push did not land.** Nothing in `changes` is an acknowledgement.
- `nextSince` present ⇒ more pages remain; keep pulling before you commit.
- Page size is the server's `pullPageSize` (200); `limit` is not honoured here.
- → apply, page to the end, set `lastSyncedVersion`, then check in again with
  the still-pending dirty set.

**Response C — nothing to do** (`200`). Empty push while already at head:
`{ "head": 41, "pushApplied": true, "applied": [], "changes": [] }`.

> Two ways to end up in Response B that are worth knowing: your
> `lastSyncedVersion` was already behind when you called, **or** you were level
> and lost a simultaneous race with another device. They are indistinguishable
> to the client, and the handling is identical.

### 4.2 `GET /v2/sync/changes?since=<int>&limit=<int>`

Pull only. Use for first sync, re-seeds, and background refresh.

| Param | Default | Notes |
|---|---|---|
| `since` | `0` | Integer ≥ 0. `0` = everything (full seed) |
| `limit` | `200` | Integer ≥ 1, **capped** at the server page size (200) |

```jsonc
{ "head": 44, "changes": [ /* … */ ], "nextSince": 43 }
```

Same body as Response B minus `pushApplied` / `reason` / `applied`.
`nextSince` is absent on the last page.

### 4.3 `GET /v2/sync/state`

```jsonc
{
  "head": 44,
  "oldestRetainedVersion": 0,
  "lastCheckinAt": "2026-07-30T10:15:00.000Z",
  "limits": { "maxPushEntities": 99, "maxEntityBytes": 262144, "pullPageSize": 200 }
}
```

Read the limits from here at startup and cache them for the session rather than
hard-coding — they are server-configurable. `oldestRetainedVersion` is the
deletion-history floor (§8.2); a `since` below it earns a `409`.

Useful in a debug screen and in support tickets. Calling it also initialises
sync for a brand-new account (harmless, idempotent).

### 4.4 `POST /v2/sync/blobs` → upload slot

**Request:** `{ "contentType": "image/jpeg", "contentLength": 20481 }`

| Field | Rules |
|---|---|
| `contentType` | One of `image/jpeg`, `image/png`, `image/webp`, `image/heic` |
| `contentLength` | Integer ≥ 1, ≤ 25 MB (`maxBytes` in the response) |

**Response `201`:**

```jsonc
{
  "blobId": "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b",
  "url": "https://<bucket>.s3.amazonaws.com/users/<userId>/blobs/<blobId>?X-Amz-…",
  "requiredHeaders": { "Content-Type": "image/jpeg", "Content-Length": "20481" },
  "expiresAt": "2026-07-30T10:30:00.000Z",
  "maxBytes": 26214400
}
```

`blobId` is **server-generated** — you cannot choose it, which is what stops two
offline devices minting the same id.

### 4.5 `GET /v2/sync/blobs/:blobId` → download URL

`blobId` must be a UUID the server issued (`400` otherwise — the check also
blocks path traversal into another user's prefix).

```jsonc
{
  "blobId": "3f2a1b4c-…",
  "url": "https://…?X-Amz-…",
  "expiresAt": "2026-07-30T10:30:00.000Z",
  "contentType": "image/jpeg",
  "contentLength": 20481
}
```

`404` if the object isn't there (slot issued but never uploaded, most likely).

### 4.6 The entity object (server → client)

| Field | Type | Present | Notes |
|---|---|---|---|
| `type` | string | always | |
| `id` | string | always | |
| `version` | integer | always | **Order by this.** |
| `deleted` | boolean | always | `true` = tombstone |
| `data` | object | live entities only | Absent on tombstones |
| `schemaVersion` | integer | if it was set on the push | |
| `serverState` | object | plants with AI analysis | **Read-only** (§5.5) |
| `syncedAt` | ISO 8601 | always | Server clock. Display/debug only — never ordering |

```jsonc
{
  "type": "plant",
  "id": "b1e2c3d4-…",
  "version": 43,
  "deleted": false,
  "schemaVersion": 3,
  "data": { "nickname": "Basil", "areaId": "a1…", "status": "planted", "isArchived": false },
  "serverState": {
    "state": {
      "condition": "healthy",
      "since": "2026-07-30T10:00:00.000Z",
      "summary": "Looking good",
      "ai": { "updatedAt": "2026-07-30T10:00:00.000Z", "recognitionStatus": "identified",
              "species": [ { "name": "Ocimum basilicum", "confidencePct": 91 } ],
              "actions": [ { "code": "WATER", "label": "Water twice weekly" } ] }
    }
  },
  "syncedAt": "2026-07-30T10:15:00.000Z"
}
```

---

## 5. Entity types and the envelope

### 5.1 Type rules

- Pattern `^[a-z][a-z0-9-]{0,31}$` — lowercase, digits, dashes.
- **Reserved, rejected with `400`:** `profile`, `subscription`, `quota`,
  `pending-ai`, `sync`, `catalog`, `user`, `species`. (Sync items share a
  keyspace with server-owned records; the check is what stops a client from
  writing over its own AI quota counter.)
- Anything else is accepted. New types need **no server deploy** (§5.4).

### 5.2 Known types: fields shared with the CRUD API

For `garden`, `area` and `plant`, an allow-listed set of `data` fields is
mirrored to the top-level attributes the pre-sync endpoints read. Use these
names, with these types, and `/v2/sync` and `/v2/areas` + `/v2/plants` stay
consistent automatically.

| Type | Mirrored `data` fields |
|---|---|
| `garden` | `name`, `description`, `location`, `isArchived` |
| `area` | `name`, `description`, `location`, `soilType`, `phMin`, `phMax`, `lightCondition`, `isArchived` |
| `plant` | `nickname`, `notes`, `speciesId`, `areaId`, `status`, `isArchived`, `plantedAt` |

Field semantics match `MOBILE_HANDOFF.md` §4.1–4.2: `phMin`/`phMax` numbers,
`status` one of `planned` / `planted` / `removed`, `isArchived` boolean,
`plantedAt` ISO 8601.

Two consequences:

- **Types are not validated on sync.** Pushing `phMin: "six"` succeeds and the
  string lands where the CRUD routes expect a number, so `GET /v2/areas` starts
  returning junk. Validate on the client.
- Anything **outside** the list lives only in `data` and is yours alone —
  invisible to the CRUD endpoints, free to change without a server deploy.

### 5.3 Fields the server adds to `data`

Do not be surprised by these on the way back:

- **`isArchived`** is always present for `garden`/`area`/`plant`, defaulting to
  `false` even if you never sent it.
- **`createdAt` / `updatedAt`** appear if the entity was ever written through the
  CRUD routes (which set them server-side). For entities only ever pushed
  through sync, whatever you put in `data` survives untouched.
- For these three types the mirrored fields are the source of truth on read: if
  a CRUD call changed `name`, the value you get back is the CRUD one, not your
  stale envelope. That is the mechanism that keeps both write paths coherent —
  e.g. `POST /v2/plants/:id/mark-planted` shows up in your next pull as
  `data.status: "planted"` with a new version.

### 5.4 Unknown types

Round-trip verbatim: `data` in, identical `data` out, nested objects and arrays
preserved. No projection, no validation beyond the envelope caps. This is the
intended path for anything the server has no opinion about (`watering-log`,
`harvest`, `reminder`, …).

### 5.5 `serverState` is read-only

Server-owned data the client must display but must not own. Today: the AI
analysis on a plant, under `serverState.state` (shape in §4.6, defined by
`AI_API.md`).

- **Never copy it into `data`.** If you do, your next push overwrites the
  server's analysis with a stale snapshot.
- It survives your pushes automatically — entity writes are field-level updates,
  not whole-item replacements.
- When the AI writes a new analysis, the plant gets a **new version** and reaches
  you as an ordinary pulled change with `data` unchanged. Treat "same `data`,
  new `serverState`" as a normal update.

### 5.6 The server does not check referential integrity

`POST /v2/plants` validates that `areaId` and `speciesId` exist. **Sync does
not.** A pushed plant may reference an area that no device has, or a
`speciesId` absent from the catalog, and the push still succeeds. Integrity is
the client's job: create the parent before the child, and when you delete an
area decide explicitly whether its plants are re-pointed, tombstoned, or
orphaned — and push that decision in the same batch.

---

## 6. Batching and ordering

- Push at most `maxPushEntities` (99) and `maxPushBytes` (3 MB) per check-in.
  Over either, you get `413` — split and retry. Each check-in is atomic and
  advances head, so chunking a large dirty set across several round trips is
  safe and resumable.
- Send changes in **local edit order** (`dirty_seq`). The server assigns versions
  in exactly that order, so referential order survives into other devices' feeds.
- If one entity appears more than once in a batch, the server keeps the **latest
  value at the position where the entity first appeared** and collapses the rest
  (§11). Ideally your dirty set already holds one row per entity.
- First sync of a large existing account: pull with `since=0` and follow
  `nextSince` until it's absent. Expect several pages at 200 entities each.

---

## 7. Conflict handling

A conflict is: you pull a change for an entity that is also `dirty` locally.
Pick **one** policy and apply it everywhere. Do not merge field-by-field —
the server's model assumes whole-entity wins and a hand-merged hybrid can
resurrect data the user deleted on another device.

| Policy | Behaviour | When |
|---|---|---|
| **Remote wins** (recommended default) | Take the pulled `data`, drop your dirty flag, discard the local edit | Simplest, matches the server's LWW model. Losses are limited to edits made on two devices at once |
| **Local wins** | Apply the pull to your store but leave `dirty` set, so your next push overwrites the remote version | Use for entities the user is actively editing on screen right now |
| **Ask the user** | Keep both, prompt | Only if product wants it; needs UI you probably don't have yet |

Whatever you choose: a **tombstone always wins over a local edit** unless you
deliberately implement "undelete", in which case push the entity back with
`data` and treat it as a restore (§8.1). Silently keeping a locally-edited
entity that another device deleted is the one behaviour guaranteed to confuse
users.

---

## 8. Deletes, restores, retention

### 8.1 Deleting and restoring

- Delete: push `{ type, id, deleted: true }`. `data` is unnecessary; the server
  keeps the last payload so a restore is possible.
- Apply an incoming tombstone as a delete locally (hard-delete or a local
  tombstone — your choice; the server keeps the record either way).
- Restore: push the same `type` + `id` **with** `data`. The tombstone is cleared,
  the entity gets a new version, and it reappears in the CRUD endpoints too.
- A tombstoned entity is excluded from `GET /v2/areas` and `GET /v2/plants`.

### 8.2 Retention

Tombstones are retained ~90 days (`SYNC_TOMBSTONE_RETENTION_DAYS`). A device
offline longer than that cannot be told what was deleted, so its `since` is
refused with `409 RESEED_REQUIRED`. Server-side pruning is implemented but not
yet scheduled, so this cannot fire in production **yet** — implement the handler
anyway (§8.3), because a support-side restore triggers the same code path.

### 8.3 Re-seeding

On `409 RESEED_REQUIRED`:

```
1. Keep the dirty set aside (do NOT discard local edits).
2. GET /v2/sync/changes?since=0, following nextSince to the last page.
3. Replace the local entity store with the result.
4. lastSyncedVersion = head from the last page.
5. Re-apply the kept dirty entities on top as fresh local edits and push them.
```

You lose only the knowledge of what the server deleted while you were away
longer than retention. Never resolve a re-seed by wiping unsynced local edits.

---

## 9. Blobs (photos)

Binary data never travels inside `data`. Blobs are immutable: a changed photo is
a **new** blob, and the entity pointing at it is what gets a new version.

```
1. POST /v2/sync/blobs { contentType, contentLength }   → 201 { blobId, url, requiredHeaders }
2. PUT <url> with EXACTLY requiredHeaders + the raw bytes
      (Content-Type and Content-Length are signed; a mismatch is rejected by S3)
3. Reference it in the entity: data.photoBlobIds = ["3f2a…"], then check in
4. Display: GET /v2/sync/blobs/<blobId> → fetch url → cache the BYTES, not the URL
```

Rules that prevent broken photos:

- **Upload before the check-in that references the blob.** Otherwise another
  device pulls an entity pointing at an object that does not exist.
- URLs are short-lived (~15 min). Cache decoded bytes on disk keyed by `blobId`;
  re-request a URL when you need to fetch again.
- Downscale before upload (server cap 25 MB, but be kind to phone data plans —
  the AI endpoints already downscale to a 2048 px box, so matching that is
  reasonable).
- Retry a failed PUT by requesting a **new slot**; a used or expired signature is
  not reusable. Drop the abandoned `blobId` — an unreferenced object costs
  nothing and is not visible to users.
- Nothing garbage-collects orphaned blobs yet, so don't rely on delete-cascade
  behaviour that doesn't exist.
- `503 BLOB_STORAGE_DISABLED` = this environment has no bucket. Hide photo sync;
  do not retry.

---

## 10. Errors and retry semantics

| Status | `code` | Meaning | Client action |
|---|---|---|---|
| 400 | — | Validation failure; `error` names the field, e.g. `changes[2].data is required unless deleted is true` | **Do not retry.** It's a client bug — log/report it. Quarantine the offending entity so it can't wedge the queue |
| 400 | — | `Request body is not valid JSON` | Client bug in serialisation |
| 401 | — | Missing/expired token | Refresh (see `MOBILE_HANDOFF.md` §2.4), retry once, then re-login |
| 403 | — | `{ "error": "Not entitled to this product", "required": "plants-backup" }` | Stop syncing, show the upgrade path, **keep local data** |
| 409 | `RESEED_REQUIRED` | Your watermark is ahead of ours (server restored) or older than our deletion history. Body includes `head` | Re-seed (§8.3) |
| 413 | `PUSH_TOO_LARGE` | Too many entities or bytes in one push | Halve the batch, retry |
| 413 | `ENTITY_TOO_LARGE` | One entity's `data` > 256 KB | Move bulk content to a blob. Not retryable as-is |
| 413 | `BLOB_TOO_LARGE` | Declared `contentLength` over the cap | Downscale |
| 413 | — | `Request body too large` (over the 4 MB parser limit) | Same as `PUSH_TOO_LARGE` |
| 404 | — | Blob object missing | Treat the reference as broken; re-upload |
| 503 | `BLOB_STORAGE_DISABLED` | No blob bucket in this environment | Disable photo sync; not an error to retry |
| 500 | — | `Internal server error` | Backoff + retry. **Nothing was applied** unless you got a 200 |
| — | — | Timeout / connection failure | Backoff + retry; the push may or may not have landed (§3.4) |

Branch on `code` where present, on `status` otherwise. Show `error` verbatim in
debug builds only.

---

## 11. Limits (defaults; read live values from `/v2/sync/state`)

| Limit | Value | Why it exists |
|---|---|---|
| Entities per push | 99 | A push is one DynamoDB transaction (100-item ceiling) |
| Bytes per push | 3 MB | Transaction payload ceiling |
| Request body | 4 MB | Parser limit, above the push cap on purpose |
| `data` per entity | 256 KB | Item limit is 400 KB |
| `data` nesting | 30 levels | DynamoDB refuses past 32 |
| Pull page | 200 entities | |
| Blob size | 25 MB | |
| Blob URL TTL | 15 min | |
| Tombstone retention | 90 days | |

### Duplicate collapsing

If a batch contains the same `(type, id)` twice, the server keeps the last
value, positioned where that entity first appeared, and drops the rest. This is
required, not cosmetic — a DynamoDB transaction may not touch one key twice —
but you should not depend on it: keep one dirty row per entity.

---

## 12. Coexisting with what already exists

### 12.1 Existing accounts are adopted automatically

The first time an account touches `/v2/sync` (any of the three data endpoints),
everything it previously created through `/v2/areas` and `/v2/plants` is stamped
with versions, oldest first, and arrives as a normal pull. Nothing to migrate by
hand.

**What this means for an app upgrade:** a user who already has areas and plants
on the server, and a fresh local store, should simply start at
`lastSyncedVersion = 0` and pull. Their existing data arrives as `area` and
`plant` entities with `data` rebuilt from the CRUD fields. Note there are **no
`garden` entities** for such users — `garden` never existed server-side before
sync, so gardens only appear once the client pushes them.

If the app already holds local data that was never on the server, treat it as
the dirty set and push it after the initial pull.

### 12.2 The CRUD endpoints still work, and are versioned

`/v2/areas` and `/v2/plants` writes now allocate versions too, so a REST edit
reaches synced devices instead of drifting. You can migrate incrementally.

**Recommended direction:** go local-first and make `/v2/sync` the only write
path for garden data. Keep using the CRUD/AI routes for the species catalog and
the AI endpoints. Do not write the same entity through both paths in the same
session — it works, but you lose the ability to reason about which side won.

### 12.3 Entitlement

Sync gates on the **`plants-backup`** product, not `plants` — a user entitled to
the app is not automatically entitled to server-side backup. Like the existing
gate it is **inert until the server sets `ENFORCE_ENTITLEMENTS=true`**, so today
every authenticated user can sync. Build for the enforced case now: handle `403`
by parking the dirty set and showing the upgrade path, never by discarding data.

---

## 13. `schemaVersion` and evolving your payload

`schemaVersion` is yours: stored, echoed back, never interpreted. Use it so an
older build can recognise a payload written by a newer one.

- Bump it when you change the meaning of a field, not for additive fields.
- **Always ignore unknown keys in `data`.** A newer client will add them, and an
  older client that drops them on read and then pushes will *delete* them for
  everyone. If you cannot preserve unknown keys, at minimum do not push
  entities whose `schemaVersion` is greater than what you understand.
- The server never rewrites `data`, so round-trip fidelity is entirely on you.

---

## 14. Test plan for the client

Server-side behaviour is already covered by 60 tests
(`plants/tests/sync-api.test.ts`, `syncValidation.test.ts`) — mirror these on
the client:

1. **Cold start, empty account** — pull, get nothing, `head: 0`.
2. **Cold start, existing account** (adoption) — pull `since=0`, expect areas and
   plants, no gardens.
3. **Offline burst** — create a garden, area and plant offline; one check-in
   pushes all three; `applied` versions are contiguous and in your edit order.
4. **Compaction** — edit one entity 5× offline; one entity is pushed; another
   device sees one change.
5. **Two devices, sequential** — device B pulls A's work, edits, pushes; A pulls
   B's change.
6. **Two devices, refused push** — force `pushApplied: false` by checking in with
   a deliberately stale `lastSyncedVersion`; verify you merge and re-push, and
   that nothing is lost.
7. **Delete propagation** — delete on A, verify it disappears on B; restore, and
   verify it comes back.
8. **Crash mid-pull** — kill the app between pages; on restart the same pull
   repeats and nothing is skipped.
9. **Lost response** — drop the response after the server applied it; verify the
   retry converges without duplicating the entity.
10. **`409 RESEED_REQUIRED`** — send `lastSyncedVersion: 999999`; verify the
    re-seed path keeps unsynced local edits.
11. **`413`** — push 150 entities; verify you split and complete.
12. **Blob round-trip** — capture offline, upload on reconnect, reference,
    display on the other device.
13. **`403`** — with `ENFORCE_ENTITLEMENTS=true` on a dev server, verify the
    upgrade path and that local data survives.
14. **Single-flight** — fire 5 sync triggers at once; verify one run and no
    duplicate pushes.

Manual poking with curl (local server on :3002, no `/plants` prefix):

```bash
TOKEN=<access token>
BASE=http://localhost:3002

curl -s -H "Authorization: Bearer $TOKEN" $BASE/v2/sync/state

curl -s -X POST $BASE/v2/sync/checkin \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"lastSyncedVersion":0,"deviceId":"curl","changes":[
        {"type":"garden","id":"11111111-1111-4111-8111-111111111111",
         "data":{"name":"Test garden"}}]}'

curl -s -H "Authorization: Bearer $TOKEN" "$BASE/v2/sync/changes?since=0"
```

---

## 15. Mistakes that will corrupt user data

Ranked by how much damage they do and how easy they are to make.

1. **Advancing `lastSyncedVersion` before the pull is fully applied.** Every
   change in the unapplied remainder is lost on that device, permanently and
   silently. The single worst bug available here.
2. **Clearing `dirty` on anything other than an `applied` entry.** The edit
   never reaches the server; the user's work vanishes on reinstall.
3. **Treating `pushApplied: false` as success.** Same effect as #2.
4. **Two syncs running concurrently.** Interleaved watermark writes drop dirty
   entries.
5. **Ordering by `syncedAt` or a local clock.** Reorders history; with LWW that
   means the wrong version wins.
6. **Echoing `serverState` back inside `data`.** Overwrites the AI analysis with
   a stale copy.
7. **Dropping unknown `data` keys and pushing** (§13). One old client deletes
   fields for every device.
8. **Referencing a blob before uploading it.** Broken images on other devices.
9. **Discarding local edits on `403` or `409`.** Both are recoverable states;
   neither is a reason to lose the user's data.

---

## 16. Telemetry worth emitting

The server currently emits no sync metrics, so client numbers are what we'll
have to reason with:

- Sync duration, and count by outcome: applied / behind / reseed / error.
- **Refused-push rate** (`pushApplied: false`) — the number that tells us whether
  last-writer-wins is hurting real multi-device users, and whether the design
  needs revisiting.
- Dirty-set size and age at sync start (catches stuck queues).
- Pages per pull, entities per sync, bytes pushed.
- Conflict resolutions applied, by policy branch.
- Blob upload failures and retries.

---

## 17. Known gaps and open questions

Server-side, all recorded in `SYNC_BACKUP_DESIGN.md` §8:

1. **No real-time channel.** You poll by checking in. If the product wants live
   multi-device updates, that's a separate build.
2. **No field-level merge** (§7). Decide whether the UI should surface anything
   when a whole-entity overwrite happens.
3. **Tombstone pruning is not scheduled**, so retention isn't actually enforced
   yet.
4. **Orphaned blobs are never collected.**
5. **No downgrade grace period.** A lapsed subscription gets `403` and the data
   simply stays server-side; the "keep 90 days then delete" job isn't built.
6. **Account deletion doesn't purge sync data** — `DELETE /v1/users/me` lives in
   users-api and has no hook here yet.
7. **Entitlements are not enforced** anywhere yet (`ENFORCE_ENTITLEMENTS`), and
   the store backing `custom:entitlements` isn't live — see
   `../../docs/USERS_API.md`.
8. **Blob storage is per-environment.** Confirm which environments have
   `SYNC_BLOB_BUCKET` before building photo-sync UI.
9. **No OpenAPI spec.** These documents are the contract; there is no codegen.

Questions to send back to the backend side if they block you: whether `garden`
should also get CRUD endpoints (today it is sync-only), whether
`speciesId`/`areaId` should be validated on sync push as they are on
`POST /v2/plants`, and whether a client-facing "restore my account to
yesterday" feature is wanted (the design sketches nightly snapshots, nothing is
built).
