# Cloud Backup & Sync — Client Contract

**Audience:** the engineer/agent building sync into the Plantera mobile client.
**Service:** `plants-api`, routes under `/v2/sync` (gateway: `/plants/v2/sync/...`).
**Status:** implemented and covered by tests; blob endpoints need
`SYNC_BLOB_BUCKET` set in the environment (otherwise they answer `503`).

Companion documents: [`MOBILE_HANDOFF.md`](./MOBILE_HANDOFF.md) (connecting,
auth, core data contracts) · [`SYNC_BACKUP_DESIGN.md`](./SYNC_BACKUP_DESIGN.md)
(why the protocol looks like this, and what was rejected).

---

## 1. The model in one page

Each user has a single, server-owned counter called **`head`**. Every accepted
change — create, edit or delete, to any entity type — stamps the next value of
that counter onto the entity it touched. So "what changed since 41?" is one
question with one answer, and the same number orders every change in the
account.

Four rules follow from that, and the client has to respect all four:

1. **The server assigns versions, never the client.** You may keep a local edit
   order, but the numbers that matter come back in the check-in response.
2. **`lastSyncedVersion` is the head you last synced through** — not a count of
   your local edits. Persist it. It is the only thing that tells the server
   what you already have.
3. **A push is accepted only when your `lastSyncedVersion` still equals the
   server's head.** If another device moved head first, your push is refused
   and the response carries what you are missing instead. Merge, then push
   again. (Single-device users never see this path.)
4. **An entity appears in the feed once, at its latest version.** The feed is
   compacted: if you edited a garden five times while offline, other devices
   receive one garden, not five events.

Deletes are **soft**: a deleted entity keeps its place in the feed with
`deleted: true` and a fresh version, so deletions propagate like any other
change. A later push of the same id with `data` **restores** it.

Conflict policy is **last-writer-wins per entity**, where "last" means last
accepted by the server. There is no field-level merging: if two devices edit the
same plant, one version of that plant wins wholesale.

---

## 2. What the client must persist

| Key | Meaning | Lost if you don't persist it |
|---|---|---|
| `lastSyncedVersion` | Server head at the last **fully applied** sync | Every sync becomes a full re-download |
| dirty set | Entities changed locally since `lastSyncedVersion`, in local edit order | Offline edits silently never reach the server |
| entity store | The entities themselves, each with `type`, `id`, `data` | — |

Two rules about updating them:

- Advance `lastSyncedVersion` **only after** a pull has been applied
  *completely* (all pages) and committed to local storage. A crash mid-pull must
  re-run the same pull, not skip it.
- Clear a dirty entry **only after** it appears in `applied` in a successful
  check-in response.

Ids are **client-generated** (entities are created offline) and must be
unique per type. Use UUIDv4. Allowed characters: `A-Za-z0-9_.:-`, 1–128 chars —
no `#`.

---

## 3. Endpoints

All routes require `Authorization: Bearer <Cognito access token>` and the
`plants-backup` entitlement (see §7).

### 3.1 `POST /v2/sync/checkin` — push and/or pull

The one call the client makes on a normal cycle.

```jsonc
// request
{
  "lastSyncedVersion": 41,          // required, integer >= 0
  "deviceId": "ipad-3f9c",          // optional, diagnostics only
  "changes": [                      // optional; omit or [] for a pull-only check-in
    {
      "type": "garden",             // lowercase [a-z][a-z0-9-]*, max 32 chars
      "id": "7c9e6679-…",           // client-generated
      "schemaVersion": 3,           // optional, your own payload version
      "data": { "name": "Home garden", "…": "anything JSON" }
    },
    { "type": "plant", "id": "b1e2…", "deleted": true }   // tombstone: no data needed
  ]
}
```

**Response A — push accepted** (you were at head):

```jsonc
{
  "head": 44,
  "pushApplied": true,
  "applied": [                        // versions assigned, in the order you sent
    { "type": "garden", "id": "7c9e6679-…", "version": 42 },
    { "type": "plant",  "id": "b1e2…",      "version": 43 }
  ],
  "changes": []
}
```
→ Set `lastSyncedVersion = head`. Clear those dirty entries.

**Response B — you are behind** (another device pushed first):

```jsonc
{
  "head": 44,
  "pushApplied": false,
  "reason": "behind",
  "applied": [],
  "changes": [ /* entities with version > your lastSyncedVersion, oldest first */ ],
  "nextSince": 43                     // present only when more pages remain
}
```
→ Your push did **not** land. Apply `changes`, page to the end, set
`lastSyncedVersion`, then check in again with your still-pending dirty set.

### 3.2 `GET /v2/sync/changes?since=<n>&limit=<n>` — pull only

For first sync and background refresh. Same body as Response B minus the push
fields:

```jsonc
{ "head": 44, "changes": [ … ], "nextSince": 43 }
```

`since` defaults to `0` (full re-seed), `limit` defaults to and is capped at the
server page size (200).

### 3.3 `GET /v2/sync/state` — diagnostics

```jsonc
{
  "head": 44,
  "oldestRetainedVersion": 0,
  "lastCheckinAt": "2026-07-30T10:15:00.000Z",
  "limits": { "maxPushEntities": 99, "maxEntityBytes": 262144, "pullPageSize": 200 }
}
```

Useful in a debug screen and in support tickets. Read the limits from here
rather than hard-coding them.

### 3.4 Entity shape on the wire (server → client)

```jsonc
{
  "type": "plant",
  "id": "b1e2…",
  "version": 43,
  "deleted": false,
  "schemaVersion": 3,
  "data": { "nickname": "Basil", "areaId": "…" },
  "serverState": { "state": { "condition": "healthy", "ai": { … } } },
  "syncedAt": "2026-07-30T10:15:00.000Z"
}
```

- `data` — your envelope, back as you sent it. Absent on tombstones.
- `serverState` — **read-only, server-owned.** Today: the AI analysis on a
  plant (`state`). Never send it back in `data`; it is preserved across your
  pushes automatically, and an AI update arrives as a normal versioned change.
- `syncedAt` — server clock, for display/debug only. **Never order by it.**
  Order by `version`.

---

## 4. The client algorithm

```
function sync():
    loop at most 5 times:
        response = POST /v2/sync/checkin { lastSyncedVersion, changes: dirtySet() }

        if response.status == 409 and body.code == "RESEED_REQUIRED":
            reseed()                       # see §6
            continue

        applyPulledChanges(response.changes)          # transactionally
        while response.nextSince is present:          # finish the pull first
            page = GET /v2/sync/changes?since=response.nextSince
            applyPulledChanges(page.changes)
            response = page

        lastSyncedVersion = response.head
        commit()                                      # persist store + watermark

        if response.pushApplied:
            clearDirty(response.applied)
            return                                     # done
        # else: refused because we were behind — merged now, so push again
    # give up for this cycle; try again on the next trigger
```

`applyPulledChanges` per entity:

- `deleted: true` → delete locally (or mark deleted). Drop it from the dirty
  set **unless** the user has since edited it and you intend to restore it.
- otherwise → upsert `data`; store `version`, `schemaVersion`, `serverState`.
- **Conflict** (the entity is also in your dirty set): the pulled change is the
  one the server accepted. Either take it (plain LWW — simplest, and what the
  server assumes) or keep the local edit and leave it dirty so your next push
  overwrites the remote one. Pick one policy and apply it consistently; do not
  merge field-by-field.

**When to call `sync()`:** on app foreground, after a burst of local edits
(debounce ~2–5 s), on manual pull-to-refresh, and on regaining connectivity.
There is no server push channel — nothing to subscribe to.

**Batching:** at most 99 entities and ~3 MB per push (`maxPushEntities` /
`maxEntityBytes` from §3.3). Split larger dirty sets across consecutive
check-ins; each one advances head, so this is safe and resumable.

---

## 5. Blobs (photos)

Binary data never travels inside `data`. Blobs are immutable: a changed photo is
a **new** blob, and the entity that points at it is what gets a new version.

```
1. POST /v2/sync/blobs { "contentType": "image/jpeg", "contentLength": 20481 }
   → 201 { blobId, url, requiredHeaders, expiresAt, maxBytes }

2. PUT <url> with exactly the requiredHeaders and the raw bytes
   (Content-Type and Content-Length are signed — a mismatch is rejected by S3)

3. Reference it: data.photoBlobIds = [blobId], then check in as usual.

4. To display: GET /v2/sync/blobs/<blobId> → { url, expiresAt, contentType }
   and fetch that URL. Treat URLs as short-lived (~15 min); don't cache them,
   cache the bytes.
```

Allowed content types: `image/jpeg`, `image/png`, `image/webp`, `image/heic`.
Default cap 25 MB per blob. Upload blobs **before** the check-in that
references them, so no device ever sees an entity pointing at a missing photo.

A `503 BLOB_STORAGE_DISABLED` means the environment has no bucket configured —
treat it as "photo sync unavailable here", not as an error to retry.

---

## 6. Errors

| Status | `code` | Meaning | What the client does |
|---|---|---|---|
| 400 | — | Validation failure; `error` says which field | Fix the request; do not retry blindly. Log it — it is a client bug |
| 401 | — | Missing/expired token | Refresh the token (see MOBILE_HANDOFF §3), retry once |
| 403 | — | Not entitled (`required: "plants-backup"`) | Surface the upgrade path; stop syncing |
| 409 | `RESEED_REQUIRED` | Your watermark can't be served: ahead of the server (restored backup) or older than our deletion history | Re-seed (below) |
| 413 | `PUSH_TOO_LARGE` | Too many entities or too many bytes in one push | Split the dirty set, check in again |
| 413 | `ENTITY_TOO_LARGE` | One entity's `data` exceeds 256 KB | Move bulk content to a blob |
| 413 | `BLOB_TOO_LARGE` | Declared `contentLength` over the cap | Downscale before upload |
| 503 | `BLOB_STORAGE_DISABLED` | No blob bucket in this environment | Disable photo sync in the UI |
| 5xx | — | Server/transport failure | Retry with backoff. Nothing was applied unless you got a 200 |

**Re-seeding** (on `RESEED_REQUIRED`): keep your dirty set aside, pull
`GET /v2/sync/changes?since=0` to the last page, replace the local store with
the result, set `lastSyncedVersion = head`, then push the dirty set on top as
new edits. Nothing is lost except the ability to know what the server deleted
while you were away longer than the retention window (90 days).

Every error body has `{ "error": "<human readable>" }`; `code` is present only
where the table above lists one. Branch on `code`, show `error` in debug builds.

---

## 7. Auth, entitlement and rollout

Sync uses the same Cognito access token as the rest of `/v2` (see
`MOBILE_HANDOFF.md` §3). On top of that it passes an entitlement gate for the
**`plants-backup`** product — this is the paid feature.

Like the existing `plants` gate, enforcement is **off** until the server sets
`ENFORCE_ENTITLEMENTS=true`, so in dev today every authenticated user can sync.
Build for the enforced case anyway: handle `403 { required: "plants-backup" }`
by showing the upgrade path and parking the dirty set (local data is never
discarded because sync is unavailable).

---

## 8. Coexistence with the existing CRUD routes

`/v2/areas` and `/v2/plants` still work and are **also versioned**: a REST write
allocates a version and enters the feed, so a device that edits through the old
endpoints stays consistent with a device that syncs. Two consequences worth
knowing:

- **Existing accounts are adopted automatically.** The first time an account
  touches `/v2/sync`, everything it created through the CRUD routes is stamped
  with versions (oldest first) and arrives on the new device as a normal pull.
  Nothing has to be migrated by hand.
- For `area` and `plant`, an allow-listed set of fields (`name`, `nickname`,
  `areaId`, `status`, `isArchived`, …) is mirrored between `data` and the
  top-level attributes the CRUD routes read. Keep using those field names for
  those types and both APIs agree; anything else in `data` is yours alone.

Recommended direction for the app: **go local-first and use `/v2/sync` as the
only write path for garden data.** The CRUD routes remain for the AI flows,
species catalog, and anything not yet local-first.

---

## 9. Worked example (two devices, nothing lost)

| Step | Device | Call | Result |
|---|---|---|---|
| 1 | phone | `checkin { lastSyncedVersion: 0, changes: [garden, area, plant] }` | `head: 3`, `applied: [1, 2, 3]` |
| 2 | tablet (fresh) | `checkin { lastSyncedVersion: 0, changes: [] }` | `pushApplied: false`, 3 changes → store, `lastSyncedVersion = 3` |
| 3 | phone (offline) edits the plant; tablet (offline) deletes the area | — | both dirty |
| 4 | phone | `checkin { lastSyncedVersion: 3, changes: [plant] }` | accepted, plant → v4, `head: 4` |
| 5 | tablet | `checkin { lastSyncedVersion: 3, changes: [area(deleted)] }` | `pushApplied: false` + `[plant@4]` — its delete did **not** land |
| 6 | tablet | applies plant@4, `lastSyncedVersion = 4`, checks in again with the same delete | accepted, area → v5 (tombstone), `head: 5` |
| 7 | phone | `checkin { lastSyncedVersion: 4, changes: [] }` | receives area@5 `deleted: true` |

Neither edit was lost, and neither device needed a clock.

---

## 10. Integration checklist

- [ ] `lastSyncedVersion` persisted, and advanced **only** after a complete,
      committed pull.
- [ ] Dirty set persisted across launches; entries cleared only from `applied`.
- [ ] Pull pages followed to the end (`nextSince`) before committing.
- [ ] Pulled batch applied transactionally; dangling references (plant → area)
      tolerated until the batch completes.
- [ ] `pushApplied: false` triggers merge + re-push, not an error dialog.
- [ ] `RESEED_REQUIRED` implemented end-to-end (it will happen after a support
      restore, if not before).
- [ ] Tombstones applied as deletes; a restored entity re-appears.
- [ ] `serverState` stored and displayed, never echoed back inside `data`.
- [ ] Pushes chunked to `maxPushEntities` / `maxEntityBytes` from `/v2/sync/state`.
- [ ] Blobs uploaded before the check-in that references them; presigned URLs
      not cached.
- [ ] Ordering everywhere by `version`, never by `syncedAt` or a local clock.
- [ ] `403` shows the upgrade path and keeps local data intact.

## 11. Known gaps

- No real-time push: the client polls by checking in. Fine for a gardening app.
- No field-level merge (§1).
- Tombstone pruning exists as a server function but is not yet scheduled, so
  `RESEED_REQUIRED`-from-retention cannot trigger in production yet.
- Orphaned blobs are not garbage-collected yet.
- A downgrade grace period (keep data N days after a subscription lapses) is
  specified in the design doc but not implemented — today a `403` simply stops
  sync and the data stays.
