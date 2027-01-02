# Object model

Roadmap Wave 4 turns Media from predecessor-shaped VOD/clip/file tables into one canonical object
platform. Every stored blob is a **media object** with an id `med_<ULID>`. The inherited
`vods`, `clips` and `files` rows are typed projections over objects through their
`object_id` columns. Pastes moved to OpenVibe.Community on 2026-09-22. Media does not
read or write its frozen paste tables. Legacy screenshot and avatar objects are found
by `legacy_ref`, and `/p/:slug/screenshot` redirects to `/o/<id>` for ready, nonprivate
objects. New avatars are native objects. New code talks to objects through the
[v2 API](#object-api-v2).

Code: `server/objects/` (`model.js`, `routes.js`, `reconcile.js`, `invariant.js`,
`signing.js`, `verify-job.js`, `copy-report.js`, `multipart.js`, `content-type.js`, `readiness.js`, `namespaces.js`,
`namespace-routes.js`, `popularity.js`, `tier-policy.js`, `tiering.js`) and the job system in
`server/jobs/` (`queue.js`, `worker.js`, `routes.js`, `types.js`, `thumbnail.js`, `invariant-scan.js`,
`derive.js`). Schema: `migrations/0001_initial.sql`. Tests: `test/objects-*.test.js`, `test/jobs*.test.js`,
`test/r2-eviction-drill.test.js`, `test/object-tiering.test.js`.

## Tables

| table | what it holds |
|---|---|
| `media_objects` | `id` (med_…), `app_id` (tenant), `namespace` (a [`media_namespaces`](#namespaces-grants-and-quotas) row: the tenant's root or a child of it), `kind` (`vod` `clip` `file` `thumbnail` `screenshot` `avatar` `asset`), `owner_subject` (usr_… when known), `owner_app` + `owner_user_id` (legacy owner in the app's own user-id space), `visibility` (`public` `unlisted` `private`), `lifecycle_status` (`uploading` `ready` `failed` `archived` `deleted`), `mime_type`, `size_bytes`, `content_hash` (sha256), `canonical_provider` + `canonical_key`, `legacy_ref`, `metadata` (JSON), `created_at` / `updated_at` / `deleted_at` |
| `media_locations` | one row per provider copy (`UNIQUE(object_id, provider)`): `provider` (`local` `b2` `r2`), `bucket`, `key` (absolute path for local, object key for B2/R2), `storage_class` (`hot` local, `cold` B2, `cache` R2), `state`, `checksum`, `provider_checksum` (R2's receipt or B2's SHA-256 metadata backed by validated part SHA-1 checks. R2 takes no SHA-256 on a multipart part (it answered 501 `NotImplemented` to `x-amz-checksum-sha256` on every copy from 12-28 to 12-30), so an R2 receipt is its ETag checked against the MD5s Media computes over the bytes it sends, every part's too: `md5:<hex>` for one PUT, `md5:<hex>-N` for N parts (`server/vod/r2-proof.js`); receipts recorded earlier are R2's SHA-256. An MD5 receipt and a multipart R2 SHA-256 (`…-N`) are no whole-file hash, so a VOD's R2 copy matches its B2 copy by HEAD only as the receipt pair a validated promotion recorded: the R2 receipt is written with the whole-file SHA-256 it was checked against in `checksum`, and a demotion removes the R2 copy only while that equals the B2 receipt; receipts recorded independently by a move or a repair are no pair. A copy stored before receipts, or by a store that names no SHA-256 (B2 through a non-Backblaze S3 endpoint), has none: it is promoted, demoted and verified by its size as before, and a receipt the store gives is recorded from then on. That allowance is for a copy with no receipt at all: a copy whose receipt is on record but whose HEAD names no SHA-256 now has unknown bytes, so a demotion keeps the R2 copy and a promotion copies nothing and leaves the receipt on record. Likewise an R2 receipt recorded beside a B2 copy that names no SHA-256 must still be what R2's HEAD shows: other bytes of the same size there keep the R2 copy. The VOD demotion sweep tries the VODs it tried least recently first, so the ones it cannot demote never hold the rest in R2), `size_bytes`, `verified_at` |
| `media_relationships` | `from_object_id`, `relation`, `to_object_id`, `metadata`. In use: `clip_of` (clip to vod, with start/end), `thumbnail_of` (thumbnail to vod/clip). Reserved: `derived_from`, `screenshot_of` |
| `media_variants` | `object_id`, `variant_name`, `derived_object_id`, `recipe`. In use: `thumbnail` |
| `media_jobs` | derivative/maintenance jobs: `id` (mjob_…), `app_id`, `object_id`, `job_type`, `status`, `idempotency_key`, `params`, `result`, `attempts`/`max_attempts`, `run_after`, `lease_until`, `lease_token`, `checkpoint`, `error`/`error_code`, `cancel_requested`, `created_by`, `decided_by`. See [Jobs](#jobs) |
| `media_uploads`, `media_upload_parts` | multipart upload sessions and the parts received (size, sha256). See [Multipart uploads](#multipart-uploads) |
| `media_holds` | retention holds (with a staff `note`), see [Holds](#retention-holds) |
| `media_namespaces` | every namespace: `namespace`, `app_id` (tenant), `parent`, `owner` (`service:<app>` or `project:<prj_…>`), `policy` (JSON), `quota_bytes`, `quota_objects`, and the usage snapshot `used_bytes`, `used_objects`, `reserved_bytes`, `reserved_objects`, `reconciled_at`. See [Namespaces](#namespaces-grants-and-quotas) |
| `media_quota_reservations` | quota held by an upload in progress: `object_id`, `app_id`, `namespace`, `bytes`, `expires_at` |
| `media_timeline` | the timeline index of segment-native video (F3.1, [media-fabric §3](media-fabric.md#3-video-is-segment-native-cmaf-under-hls)): one row per CMAF segment of one rendition (`object_id`, `rendition`, `seq`: 0 is `init.mp4`), `start_ms`/`end_ms`/`keyframe_ms`, `key` (`<object>/<rendition>/<version>/<name>`, `version` = the sha prefix so a re-cut writes beside the old segment), `local_path`, `durable_provider`, `packed_object_id` + `byte_offset`/`byte_length`, `sha256`, `durability` (`local` `durable`). Written by `object.cmaf`; `object.pack` (F3.3) points packed rows at their ~60 s chunk (`key`/`local_path`/`durable_provider` the chunk's, `packed_object_id` its sha256, `byte_offset`/`byte_length` the segment in it); read by the HLS routes and `timeline.segmentAt` |
| `media_invariant_violations` | public playback objects over the size policy, see [Invariant](#public-object-size-invariant) |

Location `state`:

- `present`: verified. The local file exists; a remote HEAD answered with the right size and, for R2 copies with a recorded provider checksum, the same receipt (its ETag for an `md5:` receipt, its SHA-256 for an older one).
- `missing`: verified absent.
- `pending`: believed there but not verified yet. Every remote copy starts here until reconciliation runs with `--verify` or the [scheduled verification](#scheduled-verification) reaches it.
- `corrupt`: the size or hash does not match.

A copy that reconciliation has verified keeps that state when the row is projected again. The
state resets only when the key changes.

### Ids and legacy refs

Ids come from `openvibe-contracts` `ids.newId('media')`. A projected legacy object takes its ULID time
from the original row's `created_at`, so ids sort by creation time. Projected objects also carry
the transitional `media.media-ref@1` legacy form in `legacy_ref`, which is unique:

| row | `kind` | `legacy_ref` |
|---|---|---|
| `vods.id` | vod | `legacy:<app>:vod:<id>` |
| `clips.id` | clip | `legacy:<app>:clip:<id>` |
| `files.key` | file | `legacy:<app>:file:<key>` |
| screenshot paste | screenshot | `legacy:<app>:paste:<slug>` |
| legacy avatar | avatar | `legacy:<app>:avatar:<slug>` |
| `vods`/`clips.thumbnail_url` (`/t/<name>`) | thumbnail | `legacy:<app>:thumbnail:<name>` |

Legacy screenshot and avatar objects cannot be deleted through the direct v2 delete route
(`DELETE` answers 409 `media.object.legacy_managed`). Account deletion removes them. One narrow
exception is the internal `POST /internal/community/legacy-paste-screenshots/:id/retire` route: it
soft-deletes a `legacy:live:paste:<slug>` screenshot or a `legacy:community:file:<key>` file for the
Community service principal (`svc:community`, capability `media.object.delete`), so Community can
retire the old public object of a screenshot paste it has re-hosted privately
(`server/objects/legacy-paste-retire.js`).

### Avatars a profile points at

An avatar object (`kind avatar`) is a person's picture on a product. Each profile slot records the object it
points at in `media_avatar_refs` (`product` `network` for Network's `users.avatar_url`, `live` for Live's own
copy and a channel banner; `ref` names the slot, e.g. the person's Network id). The internal
`POST /internal/avatar-adopt` and `/internal/avatar-release` routes write it, and `POST /internal/avatar-ingest`
records it in the same call when it is given `product` and `ref`.

`model.softDelete` refuses an avatar with an unreleased reference: `DELETE` answers 409
`media.object.avatar_in_use` naming the product and slot, so a cleanup cannot take the picture out from under a
working profile (incident 2026-11-06). Replacing the picture releases the previous reference in the same
transaction, and account deletion releases the person's references before erasing their objects. An operator path
that has to delete one anyway passes `allowInUse` to `softDelete`; no HTTP route does.

`POST /internal/avatar-ingest` also answers our own objects without fetching them: an `openvibe.media/o/<id>` or
`/p/<slug>/screenshot` source is read from local storage, and an avatar already owned by the subject is reused
(`reused: true`) rather than copied. `shape: 'banner'` stores a 1600×500 crop instead of the 512×512 avatar.

Every v2 route that takes `:id` accepts either form. Native v2 objects have `legacy_ref = NULL`.

### Whether an item is a person's own and open to the link

`POST /internal/objects/lookup` (`server/objects/lookup.js`) answers a first-party service that was handed a photo
(`/o/<id>`) or a clip (`/c/<id>`) by a person: is it that person's own, and may anyone with the link open it?
OpenVibe.Tours' trip diary asks before an item goes on a trip. Loopback only and a Network service token for audience
`openvibe.media` with its own grant, `media.object.lookup` (the same guard as the routes above); no token is 401,
another grant 403, a request through the proxy 404.

```
POST /internal/objects/lookup
{ "refs": [{ "kind": "photo", "id": "med_…", "subject": "usr_…" }, { "kind": "clip", "id": "42", "subject": "usr_…" }] }
→ { "items": [{ "kind": "photo", "id": "med_…", "found": true, "type": "photo", "owner_subject": "usr_…", "audience": "link" },
              { "kind": "clip", "id": "42", "found": false }] }
```

One to 100 refs, each naming the person (`subject`) it must belong to; anything else is 400 `media.lookup.bad_request`.
One item comes back for every ref, in the order asked. `found` is true only when the item is the kind asked (a photo is
an uploaded `file` object with a raster image type, never SVG; a clip is a ready clip), the public routes would serve it
to an anon holding the link (`server/public/read-rules.js`: `objectGate` is GET `/o/:id`'s own rule, `recordAudience`
the one `/v` and `/c` use, the share row first), it is under no hold, and its owner is exactly that subject (a clip's
owner is its object's, which a share transfer moves). `owner_subject` is then the subject that was asked, echoed, and
`audience` is `public` or `link`. Every other ref (unknown, removed, private, shared with specific people, waiting for
or hidden by a review, held, in a developer sandbox, another type, another person's) is `{ kind, id, found: false }`
and nothing more, so the lookup never tells anyone that a closed item exists or who owns it. It never answers a URL,
a title or a date. A lookup Media could not finish (the database, an unreadable share row) is 503
`media.lookup.unavailable`, never a `found: false`.

### How a row maps to its object

`model.sync(kind, id)` derives the object and its locations from the row as it is at that moment
(the per-kind `<kind>Projection(row)` functions). Every write uses the same functions.

- **vod / clip.**
  - Local copy: the file under `VOD_PATH` (vods, resolved by basename as playback does) or the clip's own path.
  - B2 copy (canonical, key `vods/<basename>` or `storage_key`): added when `storage_provider` is `b2`/`r2` or a `storage_key` is set.
  - R2 copy (cache): added when the provider is `r2`.
  - Canonical copy: B2 when one exists, otherwise local.
  - Lifecycle: recording → `uploading`; `corrupt`/`zero_byte`/`missing_file` → `failed`; `ready` otherwise. Clips: `processing` → `uploading`, `failed` → `failed`.
  - Visibility: `visibility`, falling back to `is_public`, the same way playback decides.
  - Clips-only (ephemeral) recordings are never projected.
- **file.** The local file under `FILES_PATH/<app>/<key>`. `visibility = public`, because `/f/:key` serves every file without auth. The row's sha256 becomes both `content_hash` and the location `checksum`.
- **legacy screenshot / avatar.** Their local file is named by a `media_locations` row. Text pastes belong to Community.
- **thumbnail.** One object per vod/clip, reached through the parent's `thumbnail` variant and **updated in place** when the picture is regenerated (live recordings refresh it every couple of minutes). Visibility is `public` when the parent is public and `unlisted` otherwise, because `/t/<name>` serves anyone who has the name. An external `thumbnail_url` is skipped.

The historical projection of imported rows is preserved for tests in `test/helpers/project-rows.js`. It is not a production path.

### Keeping the model current: object-first writes

Every write to a projected row writes its object in the same PostgreSQL transaction
(`model.withObject(kind, ids, write)`; roadmap WS-G task 1; compatibility shim C-75 was retired on 2026-10-10). The row change and the re-projection commit together or
not at all, so a crash or an error between them can no longer leave the object behind its row. A
write whose object cannot be written fails as a whole and changes nothing. Inside
`announce()` the object joins the outcome's transaction, and its object events are queued
after the outcome event.

| path | where |
|---|---|
| vod create (visibility and clips-only in the same insert) | `db.createVod` (`POST /vods`) |
| recording start | `recorder` sets `file_path` (see below) |
| chunk upload, live progress | `POST /vods/:id/chunks`, recorder progress |
| every finalize outcome | `finalize.finalizeVod`, inside the vod.ready / vod.failed transaction |
| title, description, visibility | `PUT /vods/:id`, `PUT /clips/:id`, `db.setVodVisibility` / `setClipVisibility` |
| health, duration repairs, quarantines | `db.updateVodHealth`, `db.repairVodDuration`, health job, duration reconcile, `vod-storage` quarantines |
| clip create | `db.createClip` (API cuts, uploads and auto-clips) |
| clip cut / re-cut result | clips routes and `clip-jobs`, inside the clip.ready / clip.failed transaction |
| file upload | `db.createFile` |
| thumbnail generate / upload | `thumbnail-service`, `POST /thumbnails` |
| screenshot upload / update / censor | none since pastes moved to OpenVibe.Community (2026-09-22): the paste API was retired in T10 step 2 (`/api/v1/:app/pastes` is unmounted) |
| avatar ingest | `avatars/ingest` |
| tier moves | `moveToCold`, `moveToHot`, `promoteToR2`, `demoteFromR2`, sweep: the copy the move verified is marked `present` in the same transaction |

**Deletes need nothing more.** A PostgreSQL trigger (defined in `migrations/`, PL/pgSQL) on `vods`, `clips` and `files` marks the
object `deleted` in the same statement whenever its row is deleted, which covers all of the
inherited delete paths.

**What stays outside the transaction.** The projection stats local files but never reads them:
content hashes come from the content-hash job, and remote copies stay `pending` until a tier move or
reconciliation verifies them. Two writes record something that already happened outside the
database, so they never lose the row to its object: the recorder's start (ffmpeg is running) and the
tier moves (the bytes have moved). If their combined transaction fails, the row is written alone and
re-projected after it (`withObjectOrRow`), with a warning. After a move that removed the local file, a follow-up re-projection re-reads the disk. Columns no
object carries (view counts, `master_file_path`, `cut_attempts`, other app fields) are
written without one. `db.importLegacyRows` is the historical cutover import.

### C-75 retirement

C-75 was retired on 2026-10-10 after production drift was 0 of 3036 rows (vod 736, clip 363, file 29, screenshot 819, avatar 3, thumbnail 1086). Every write makes its media object in the same transaction through `model.withObject`. Operators can still check objects with `scripts/reconcile-objects.js` and `scripts/object-invariant.js`.

## Owner subjects

`owner_subject` names an object's owner as a Network subject (`usr_<ULID>`), so consumers such as
Live's lineage resolver (which reads `owner.subject` on the v2 object) never translate an app's own
user ids. An object gets it in one of three ways:

- **At creation,** when the caller names it: `X-OV-Subject` on `POST /api/v2/:app/objects`. Tools and
  developer-project uploads do this. A derived object (split, remux) copies its source's.
- **From the reconcile job** (`server/objects/owner-subject-job.js`), for every object that names only
  `owner_app` + `owner_user_id`: the projected vods, clips, files, screenshots, avatars and thumbnails,
  and v2 uploads that send only `user_id`. Every `MEDIA_OWNER_SUBJECT_INTERVAL_MIN` minutes (first run
  one minute after boot) it collects the distinct owners that still lack a subject and asks Network's
  `POST /internal/identity/resolve-batch` (`{ system, type: 'user', ids }`, 500 ids per call). It then
  fills their objects. Upload and projection paths never wait on Network. When nothing is missing, a
  run asks Network nothing. An owner Network does not know (a Live account not linked to Network) stays
  `NULL` until a later run finds it.
- **From the one-off backfill** that existed before the job. That script is retired; the job above fills
  what is left of it, so nothing needs running by hand.

Rules for both job and historical backfill:

- A non-null `owner_subject` is never overwritten. Every write is guarded by `owner_subject IS NULL`
  and by the owner it was resolved for.
- A deleted account's subject is never written. That is any subject an `account_data_events` deletion
  names, in `subject` or `outcome.subjects`. So media a deletion kept under a hold keeps no Network id
  for the erased person, and is still found by its user id when the hold is released. The check is in
  the same `UPDATE`, so a deletion recorded while Network was answering still wins. A deletion also
  takes back an id the job wrote on a kept object while the deletion was running, and each job pass and
  the hourly objects sweep take back one that landed after the deletion's record (the previous release's
  job, a job batch that committed after the take-back, a stop between the record and the take-back). That
  covers each kept object the deletion listed with its Live user id. A pass reports these objects as
  `erased`.
- Only the tenants whose user-id space is known are resolved (`SOURCE_SYSTEMS` in
  `server/objects/owner-subject.js`: `live` -> `live`). Others are reported and left alone.
- A re-projection keeps the subject, unless it changes the owner (`owner_app`/`owner_user_id`). Then
  the subject is dropped until the job resolves the new owner.
- Network is asked with a service token only (`OV_OAUTH_CLIENT_ID`/`OV_OAUTH_CLIENT_SECRET`, capability
  `identity.subject.resolve`, audience `openvibe.network`). There is no fallback credential: when Network
  has not granted it, the pass fails and the job retries.

To stop or pace the job: `MEDIA_OWNER_SUBJECT_SYNC=0` turns it off, `MEDIA_OWNER_SUBJECT_INTERVAL_MIN`
(10) sets the interval. There is no rollback command; PostgreSQL's point-in-time recovery (pgBackRest) is
the safety net.

Account export and deletion (`server/account-data.js`) do not wait for the job: an object that still names
only `owner_app` + `owner_user_id` of a `SOURCE_SYSTEMS` tenant is the person's when Network maps that id to
them, through the same resolver. A lookup that fails fails the export or deletion, so it is redelivered.

## Object API v2

All routes live under `/api/v2/:app/objects`.

**Auth.** One of:

- the app's API key;
- a Network service token that holds the route's [verb](#namespaces-grants-and-quotas) for the object's namespace: write `media.object.upload`, read `media.object.read`, list `media.object.list`, delete (and restore) `media.object.delete`. The older ids still grant the newer verbs (read lists, upload deletes), unless the namespace's policy is `strict_verbs`. The tenant's root namespace is `:app`.
- for `:app = prj_<ULID>` (a developer-project tenant, ADR-014): only that project's app tokens, production or sandbox. The token's `env` selects the tenant (`prj_<ULID>` or `prj_<ULID>-sandbox`), and upload URLs always name the project. Sandbox objects never get a `public_url`; `/download` signs them and `/o/:id` needs the signature, whatever their visibility. Retention holds are not available to app tokens. See the README's "Developer-project tenants".

**Owner.**

- `X-OV-Subject: usr_…` (or `user:usr_…`) sets `owner_subject`.
- With an app key, `X-OV-User-Id` acts as one of the app's users. That caller sees public and unlisted objects plus its own, and can only write its own.

**Errors** are RFC 9457 problem bodies (`openvibe-contracts` `http.sendProblem`).

| method | path | notes |
|---|---|---|
| POST | `/` | init. `{ namespace (default the tenant's root; a name below it, full or relative), kind, visibility (default private), mime_type, size_bytes, filename, content_hash (expected sha256), metadata (≤ 16 KB; `metadata.class` declares the object's storage class, see [Tiering of native objects](#tiering-of-native-objects)), user_id, upload_ttl (60-86400 s), multipart, part_size }` returns 201 `{ id, object, upload: { method: 'PUT', url, token, expires_at, max_bytes, content_type, complete_url, multipart_url } }`. `url` is a [presigned PUT URL](#presigned-uploads). With `multipart: true` (required above `MEDIA_OBJECT_MAX_MB`): `method: 'multipart'`, `url: null`, and `upload.multipart` is the new [session](#multipart-uploads). Checks at init: `size_bytes` against `MEDIA_OBJECT_MAX_MB` (single part) or `MEDIA_MULTIPART_MAX_MB` (413), the namespace's policy (422 `media.namespace.policy_denied`, 413 `media.object.too_large`), every quota from the namespace up to the tenant including reservations (413 `media.quota.exceeded` / `media.quota.objects_exceeded`; the declared size is then reserved), the public-size invariant (422) and the [content type](#content-types) for the kind (415 `media.object.unsupported_type`) |
| POST | `/:id/upload-url` | a fresh presigned single-PUT URL for an uploading object (`{ ttl }` 60-86400 s) |
| PUT | `/:id/content` | the bytes, single part. Auth is the upload token (`?token=` from init, or `X-Upload-Token`) or the usual credential. Streams to disk computing sha256. Refuses more than the declared size or the limit (413; an object declared above `MEDIA_OBJECT_MAX_MB` goes multipart), a size mismatch (400), quota overrun (413), a type that does not suit the kind (415) and a PUT while a multipart session is open (409). Stored at `OBJECTS_PATH/<app>/<id>` with a verified local location. Mounted ahead of the JSON body parser, so any Content-Type is taken as raw bytes; the Content-Type becomes `mime_type` when init set none. Can be repeated while the object is `uploading` |
| POST | `/:id/complete` | checks the expected hash (422 `media.object.hash_mismatch`), the invariant, the quota and the bytes against the type (415 `media.object.content_mismatch`). Sets `ready` and queues the `media.object.uploaded` event. Also accepts the upload token |
| POST | `/:id/multipart` | start a [multipart session](#multipart-uploads) `{ part_size, size_bytes (when init declared none) }` → 201 |
| GET | `/:id/multipart/:uploadId` | the session: `parts` received (number, size, sha256), `missing`, `received_bytes`, `expires_at` |
| PUT | `/:id/multipart/:uploadId/parts/:n` | one part, raw bytes of exactly its size; optional `X-Content-SHA256` |
| POST | `/:id/multipart/:uploadId/complete` | `{ content_hash, parts: [{ part_number, sha256 }] }` (both optional): assembles, then the checks of `/complete` |
| DELETE | `/:id/multipart/:uploadId` | abort: parts deleted and the quota reservation released, the object stays `uploading` (a new session or upload URL reserves again) |
| GET | `/:id` | metadata: providers and states of each copy, never paths or keys, and its [readiness](#readiness) |
| GET | `/` | cursor list, newest first. `?limit (≤200)&cursor&namespace (and below)&kind&visibility&status&owner (usr_…)&user_id&include_deleted` returns `{ objects, next_cursor }`. A Network token sees only the namespaces it may list |
| DELETE | `/:id` | soft delete: `lifecycle_status = deleted`, and the bytes are kept for `MEDIA_DELETE_RETENTION_DAYS` (default 30). 409 `media.object.held` under a hold. 409 `media.object.legacy_managed` for projected objects, which are deleted through their v1 route |
| POST | `/:id/restore` | undo a soft delete within the retention period (410 once purged) |
| PUT | `/:id/visibility` | `{ visibility: public \| unlisted \| private }`: open or close a native object. Only the service it belongs to: the tenant's API key, its project's app token, or the principal `svc:<app>` (403 `media.object.forbidden` for another service, even one granted the namespace; acting for a user, only that user's own). Opening meets the rules an upload of that visibility meets (Locker, a named zone, the namespace's `visibilities`, the public-size invariant: 422), and a review's closing stands (409 `media.object.review_closed`); a picture never cleared is `pending` and reviewed before the answer. Closing answers only after Cloudflare was asked to drop `/o/:id` and everything under it (written down first, sent again until confirmed). Each change is one `media.object.visibility_changed`; the same visibility again is answered as it is, with no event. 409 `media.object.legacy_managed` (v1 objects), `media.object.sound_managed` (a sound's render), `media.object.changed` (closed or deleted while asked); 410 when deleted. Test: `test/object-visibility.test.js` |
| GET | `/:id/download` | public or unlisted: 302 to the public location (the inherited URL for projected objects such as `/v/:id`, `/c/:id`, `/f/:key`, `/t/:name`, `/p/:slug/screenshot`; otherwise `/o/:id`). Private: `{ url, expires_at }` signed for `?ttl` seconds (30 to 3600, default `MEDIA_SIGNED_URL_TTL_S` = 300), or a 302 with `?redirect=1`. `?format=json` always answers JSON (with `MEDIA_HLS_ENABLED`, `hls_url` and, when private, `hls_expires_at`; docs/media-fabric.md §3). `?format=mp4`: the faststart `remux` variant as a signed `{ url, expires_at, object_id }`, or `202 { job_id }` while `object.remux` makes it. 410 when deleted |
| GET | `/:id/holds` | active holds (`?all=1` includes released ones), `inherited_holds` (a clip's VOD's) and `held` |
| POST | `/:id/holds` | **app key only.** `{ kind, reason, note, placed_by \| created_by }` |
| DELETE | `/:id/holds/:holdId` | **app key only.** Releases the hold (`released_at`, `released_by`) |

**Public bytes: `GET /o/:id`.**

- Public and unlisted `ready` objects are served openly.
- Private objects need a valid `?exp=&sig=` from `/download`. Without one the answer is 404, so a private object cannot be told apart from a missing one.
- A deleted object answers 410 — after the check above, so a deleted private object is a 404 without a signature.
- A native object [promoted to the R2 cache](#tiering-of-native-objects) redirects 302 to its verified R2 copy (a presigned URL that answers with the type and `Content-Disposition` this route would send) while R2 is available.
- Otherwise a local copy streams with Range support, or the route redirects 302 to a presigned R2 URL, then a presigned B2 URL.
- A GET of a native object counts its viewer for the day, without identifying anyone ([popularity](#popularity)).
- Headers: `X-Content-Type-Options: nosniff` and `X-Robots-Tag: noindex`. Content is `inline` only for images (not SVG), video, audio, PDF and plain text, and `attachment` for everything else.

**Signing.** HMAC-SHA256 keyed with `MEDIA_SIGNING_SECRET` over a purpose and what the link may do:
downloads (`get`) over the object id and expiry; upload tokens (`put2`) over the tenant, the object,
its size and the expiry; multipart sessions (`mpart`) over the tenant, the object, the session, its
total size and the expiry. A signature for one purpose is never valid for another. Without the
secret, a random per-process secret is used and a warning is logged, so links stop working at the
next restart. **Set `MEDIA_SIGNING_SECRET` in production.**

### Presigned uploads

The `url` from init (or `POST /:id/upload-url`) is a presigned single-PUT URL:
`…/objects/<id>/content?token=v2.<exp>.<size>.<mac>`. No other credential is needed, so a browser
can send the bytes straight to Media. The token is scoped:

- to the **tenant** and the **object**: a token for another object or another tenant never verifies,
  and the URL must address the object's tenant;
- to the **size** the object declared (the PUT must be exactly that many bytes). An object created
  without a size gets a size-0 token: any size up to `MEDIA_OBJECT_MAX_MB`;
- in **time**: `upload_ttl` / `ttl` (60 s to 24 h, default `MEDIA_UPLOAD_TOKEN_TTL_S`).

The size is part of the signature, so it cannot be edited. Tokens of the earlier form `<exp>.<mac>`
(object only) are accepted until they expire. These are Media-signed URLs: the bytes land on Media's
disk, not directly in a bucket.

### Multipart uploads

For objects above `MEDIA_OBJECT_MAX_MB` (up to `MEDIA_MULTIPART_MAX_MB`, default 20 GB), or whenever a
client asks with `multipart: true`. Code: `server/objects/multipart.js`.

1. **Initiate** at init (`multipart: true`) or with `POST /:id/multipart`. The object must declare its
   size. `part_size` is `MEDIA_MULTIPART_MIN_PART_MB` (5) to `MEDIA_MULTIPART_MAX_PART_MB` (256) MB,
   default `MEDIA_MULTIPART_PART_MB` (64), and grows if there would be more than 10,000 parts. The
   answer carries `upload_id`, `parts_expected`, and a session `token` (`mp1.…`) already in
   `part_url_template`, `status_url`, `complete_url` and `abort_url`. The quota is checked (the
   declared size is reserved from init), and there must be free disk for twice the size plus
   `MEDIA_UPLOAD_MIN_FREE_MB` (507 `media.storage.insufficient`). A new session replaces an open one.
2. **Upload parts** (`PUT …/parts/<n>`, any order, in parallel). Every part but the last is exactly
   `part_size` bytes and the last is the rest; any other size is refused (400/413). A part is written
   to a temp file and renamed when complete, so a dropped connection leaves nothing half-written.
   Sending a part again replaces it. `X-Content-SHA256` is checked when sent.
3. **Resume** after a drop: `GET` the session and send the parts in `missing`.
4. **Complete**: every part must be there (409 `media.upload.parts_missing` lists `missing`); a
   `parts` list with sha256 values must match what was received. The parts are concatenated into
   `OBJECTS_PATH/<app>/<id>` while hashing, the parts are deleted, and the checks of `/complete`
   follow (expected hash, invariant, quota, content). If one of those fails, the object stays
   `uploading` with its content and can be sent again. Completing a completed session again (a
   retry after a lost answer) returns the object.
5. **Abort** (`DELETE`) deletes the parts; the object stays `uploading`. A single-part PUT is refused
   while a session is open (409 `media.upload.multipart_active`).

Sessions expire after `MEDIA_MULTIPART_TTL_HOURS` (24): the hourly purge deletes their parts and any
part directory no session owns. `media_uploads_open` on `/metrics` counts open sessions, and
reconciliation reports sessions left open past their expiry (`incomplete_multipart`).

### Content types

Code: `server/objects/content-type.js`.

- **The type must suit the kind** (415 `media.object.unsupported_type`, at init or at the PUT when
  init declared none): `vod` video/* or audio/*, `clip` video/*, `thumbnail` / `screenshot` / `avatar`
  image/* but not SVG. `file` and `asset` take any well-formed type.
- **Inline-served bytes must be what their type says** (415 `media.object.content_mismatch` at
  complete): `/o/:id` serves image/*, video/*, audio/* and PDF inline, so for those types (and every
  kind with a rule) the first bytes must match a known signature of that family: JPEG, PNG, GIF, WebP,
  BMP, AVIF/HEIC; Matroska/WebM, MP4/MOV, Ogg, AVI, MPEG-TS; MP3, WAV, FLAC, M4A; PDF.
- Everything else is served as an attachment with `nosniff`, so its declared type is taken as given.
  The declared type wins over the PUT's `Content-Type` (declared at init: the PUT header is ignored).

**Quota.** Per namespace, up to the tenant: see [Namespaces, grants and quotas](#namespaces-grants-and-quotas).

**Purge.** Every hour, the service removes the bytes of native objects whose retention period has
passed and that have no active hold. The object row stays `deleted` with `metadata.purged_at`.
Projected objects are never purged by this job. An object that still has a copy in the R2 cache waits
until the [object tiering](#tiering-of-native-objects) has removed it (it demotes deleted objects), so a
purge never leaves the R2 copy behind.

## Namespaces, grants and quotas

Roadmap WS-G task 2. Code: `server/objects/namespaces.js` (rows, policy, quotas, reservations),
`server/auth.js` (`VERBS`, `tenantAuth({ verb, namespaced })`, `namespaceGrant`),
`server/objects/namespace-routes.js`, `scripts/namespaces.js`. Test: `test/namespaces.test.js`.

**Namespaces are rows.** Every object's `namespace` is a `media_namespaces` row. A tenant has one root:

| tenant | root namespace |
|---|---|
| first-party (`live`, `community`, `tools`, …) | its app id |
| developer project, production (`prj_<ULID>`) | `app.<project_id>` |
| developer project, sandbox (`prj_<ULID>-sandbox`) | `app.<project_id>.sandbox` |

Children sit below a root (`<root>.<segment>`, up to three segments of `a-z 0-9 _ -`). Init creates one
the first time it is named (`{ namespace: "avatars" }` or the full name), at most
`MEDIA_NAMESPACE_MAX_CHILDREN` per tenant (413 `media.quota.namespaces_exceeded`). `owner` is
`service:<app_id>` or `project:<prj_…>`. v1 files, projected rows and job outputs live in the root
(outputs in their source's namespace).

**Grants: five verbs, one capability each, per namespace.** Network issues them (service principals'
`principal_grants`, developer apps' grants) and the token's `ns` names the namespaces.

| verb | capability | also granted by (tokens issued before the split) | routes |
|---|---|---|---|
| read | `media.object.read` | | object metadata, download, holds, a multipart session, a job, one namespace, v1 file meta |
| list | `media.object.list` | `media.object.read` | object list, job list, namespace list, v1 file list |
| write | `media.object.upload` | | init, upload URL, content, complete, multipart, v1 file upload |
| delete | `media.object.delete` | `media.object.upload` | object delete and restore, v1 file delete |
| transform | `media.derivative.create` | `media.object.upload` | job create, approve, cancel (the job's object's namespace; the root for a tenant-wide job) |

A namespace whose policy sets `strict_verbs: true` accepts only the verb's own capability. A grant
of `ns: ["community"]` is the root alone; `community.*` covers its children; a token for one child
(`community.avatars`) reaches the tenant but only that namespace. A developer app token's `ns` entry
equal to its `project_id` (what Network issued before) means `app.<project_id>.*`; Network now issues
both. The app key and upload/session tokens are unrestricted within their tenant or object.

**Policy** (JSON, set by the operator; children inherit it key by key): `kinds`, `visibilities`
(422 `media.namespace.policy_denied` at init), `max_object_bytes` (413 `media.object.too_large`),
`strict_verbs`.

**Quotas.** `quota_bytes` and `quota_objects` limit a namespace's subtree. `quota_bytes` NULL
inherits: the root takes its tenant's `apps.quota_bytes`, a child has no limit of its own; 0 is no
limit. Usage counts ready native objects (in a developer project also soft-deleted ones until their
bytes are purged), the tenant's v1 files (at the root) and reservations:

1. **Init** checks every limit from the namespace up to the root with the declared size and one more
   object, and reserves the declared size (`media_quota_reservations`), in one transaction with the
   object row.
2. **The bytes** (PUT, or a new multipart session or upload URL) are checked again and replace the
   reservation's size.
3. **Complete** checks the real size against everything else and settles the reservation: the ready
   object counts from then on. The snapshot is reconciled.
4. **Abort** of a multipart session (or its expiry) releases the reservation down to bytes still stored.
   Deleting an upload settles it.
5. **Expiry.** A reservation lasts `MEDIA_UPLOAD_RESERVATION_HOURS` (72) after the upload's last step.
   The hourly sweep then marks the upload `failed` (`metadata.failure: upload_expired`), deletes its
   stored bytes and drops the reservation, unless a multipart session is still open.

Refusals are 413 problems: `media.quota.exceeded` (`namespace`, `quota_bytes`, `used_bytes`,
`reserved_bytes`) or `media.quota.objects_exceeded` (`namespace`, `quota_objects`, `used_objects`,
`reserved_objects`). The v1 file upload keeps its JSON shape and adds `code`. Split and remux check
the source namespace's quotas. The `used_*`/`reserved_*` columns are a snapshot: checks always count
from the rows. It is refreshed at complete, delete and restore, when read, and hourly.

**Reads.** `GET /api/v2/:app/namespaces` lists the tenant's namespaces the caller may list, and
`GET /api/v2/:app/namespaces/:namespace` reads one (full or relative name): owner, own and
effective policy, quota (`bytes`, `objects`, `bytes_from: tenant|namespace`) and usage, counted when
read. The operator lists every tenant's namespaces and sets quotas and policy with
`node scripts/namespaces.js [--app <tenant>] [--json]` and
`--set <namespace> [--quota-bytes <n>|inherit] [--quota-objects <n>|none] [--policy '<json>'] [--dry-run]`.

**Backfill** (every open, idempotent; `server/db/database.js` `migrateNamespaces`): a developer
project's objects move from the tenant id (`prj_…`, `prj_…-sandbox`) to `app.<project_id>[.sandbox]`;
every tenant gets its root row and every namespace an object names gets a row. Once
(`media_settings` `namespaces.reservations_seeded`), uploads already in progress get a reservation of
their declared size for the full window from that open.

## Object explorer

Roadmap WS-G task 12. Code: `server/me/` (`routes.js`, `explorer.js`, `ops.js`, `pages.js`, and `client.js`,
served as `/me/app.js`). Test: `test/me-explorer.test.js`.

**Who.** The person signed in to openvibe.media (the Network access token in the `ov_token` cookie, or
a bearer token), identified by its `subject_id` (`usr_…`). The token must name `openvibe.media` in its
audience and be a person's: service and app principals and FedCM assertions are refused. A token
without a subject answers 401 `auth.no_subject` (signing in again issues one).

**What.** The objects whose `owner_subject` is that subject, in every tenant, and nothing else: another
person's object is a 404 like a missing one, and no tenant's quota or namespace policy is shown (a person
owns no tenant). Keys, paths, metadata beyond the file name and title, job error text and a hold's kind,
reason, note and author are left out; a hold shows only as `held`.

| method | path | notes |
|---|---|---|
| GET | `/api/v2/me/objects` | `?cursor&limit (≤100, 25)&status (a lifecycle, or all; default all but deleted)&kind&q (file name, title, type or id)&app` → `{ objects, next_cursor, limit }`, newest first. Each: `id`, `app_id`, `tenant { name, sandbox, project_id }`, `namespace`, `kind`, `filename`, `title`, `mime_type`, `size_bytes`, `visibility`, `lifecycle_status`, `readiness { metadata, bytes_verified, playable, reason }`, `held`, `derivatives` (live objects made from it: its variants and `derived_from` / `thumbnail_of` sources, not clips), `upload` (below), `failure`, `deleted { deleted_at, retention_until, purged }`, `public_url`, `created_at`, `updated_at` |
| GET | `/api/v2/me/objects/:id` | one of them, plus `content_hash`, `locations` (provider, class, state, checked), `derivative_list`, `source` (when that is the person's too) and the last 10 `jobs` (type, status, error code) |
| GET | `/api/v2/me/usage` | objects and bytes per tenant and namespace, by lifecycle: `objects` (not deleted), `stored_bytes` (ready and archived), `by_status` (uploading counts declared sizes; deleted are kept until the purge); `quotas: null` |

`upload` (native objects still `uploading`): `method` (`multipart` or `single`), `waiting_for` (`parts`,
`assembly`, `bytes`, or `complete` when the bytes are stored and the app has not completed it),
`received_bytes` (parts received, the stored PUT, or a PUT still streaming into `OBJECTS_PATH/.tmp`),
`declared_bytes`, `percent`, `parts_received` / `parts_expected`, and `expires_at` (the quota
reservation: unfinished by then, the hourly sweep fails the upload).

**Read-only.** Visibility, delete and restore stay with the apps: the object API takes them from a
tenant credential (app key or Network token) and answers a user JWT 403, so the explorer does not act
for a person.

**Pages.** `GET /me` (and `/me/`) renders the usage table and the first page of objects in the OpenVibe
Frame, with filters as a GET form and "Next page" as a link, so it is complete without JavaScript;
`/me/app.js` (same-origin, no inline code) adds filtering and "Load more" without a reload and polls
uploads in progress every 4 s while the tab is visible. `GET /me/objects/:id` is one object. Signed
out, each is a sign-in prompt (`/auth/login?next=/me`). Every answer is `private, no-store`, `noindex`;
`/me` is disallowed in `robots.txt` and never in the sitemap. `/api/v2/me/…` is mounted ahead of the
tenant routes, so `me` cannot be a tenant id there. A restore drill signs nobody in (503).

### Operator views

For Network staff by the contracts staff map (ADR-022): `staff.site.view` reads, `staff.site.configure`
recomputes. The same report is in the admin routes for an app's own server (app key, scoped to it).

| method | path | notes |
|---|---|---|
| GET | `/api/v2/me/ops`, `/me/ops` | `?app` narrows it to one tenant; `?limit` (≤200, 50) per list |
| POST | `/api/v2/me/ops/recompute`, `/me/ops/recompute` | refresh every namespace's usage snapshot (or one tenant's) from the rows. With the cookie only from this site's own pages (`Sec-Fetch-Site: same-origin`, else `Origin`); the page form redirects back (303) |
| GET / POST | `/api/v1/:app/admin/storage/ops`, `/ops/recompute` | the app key, not acting for a user |
| GET | `/api/v2/me/ops/object`, `/api/v1/:app/admin/storage/ops/object` | one object's stored derivatives: `?object_id` (med_ id or legacy ref), `vod_id` or `clip_id`; `?app` narrows the staff route to one tenant |

The report (`server/me/ops.js`) reads the database only: no provider, file or directory, so it stays
cheap and renders in a drill.

The protected HTML page presents site names and marks from Shared's cached public registry, plain job
names, and permitted recording/file titles. After the existing staff guard, it makes at most one project-list
read using the current person's Network access token and one batched lookup of only the report's exact
tenant/media pairs. It keeps only the labels it can show; a private project name is not cached across
requests because a grant can end, and a recording's current visibility is checked after the project read.
Unknown, private, deleted or unavailable names are generic words. No extra label data is added to the
JSON or app-scoped admin report. IDs and original error messages are available in the native row details
with a copy-ID button. Identical missing-copy observations share a row and retain their count; distinct
diagnostic rows, scope, and figures remain unchanged. The name lookup can fail without preventing the
page from showing its report.

- `jobs`: counts by status; failed jobs of the last 7 days by type and error code; the most recent failures with their error text.
- `missing`: ready objects with no good copy; copies recorded missing or corrupt; copies by provider and state; quarantined VODs; the last verification run.
- `projection`: rows with no object yet; objects whose owner subject is unresolved; whether upload reservations were seeded.
- `tiering`: providers and policy; VODs and clips per provider; objects per canonical copy (native or projected); VODs eligible to offload; `offload`: the VOD sweep's offload mode (`off` | `paused` while the B2 check fails | `failed` with the failure's `at` when the latest pass threw after the last one that finished | from the last pass `usual` | `pressure` | `critical`, and `host`: `sooner` | `wait` when the sweep records the host's headroom answer; null before the first pass of the process) and the uploads it left `waiting` (`back_off` after a failed upload, `rebuild` for seeking first, `host` for the host's headroom, null while its gate is off, `total`; a count the pass did not record is null, never 0, and then `total` is null too, `partial` is true and `missing` names the counts not recorded); R2 decisions of the last 24 h and recent refusals and failures; the sweep's state in this process; and `native_objects`: the [object tiering](#tiering-of-native-objects)'s activation gate and policy, native objects in R2, how many are eligible to promote now, `oversize_blocked` (the native objects with the demand to promote on the daily counts but over `promoteMaxSizeMb`, the same rows the sweep's `oversize_blocked` count reads on the daily counts, counted apart so the eligible count never hides them: their count and bytes (`capped` at 100000 objects), how many need an `object.split` into parts under the bound, an `object.remux` first (length unknown: no declared length, or one that is not a finite positive number or numeric string of at most a year) or cannot be split under it (not video or audio, a sound's render, which neither job takes, or no whole-second segment cuts it into at most 1000 parts under the bound; a part is estimated at the object's average rate over the longest segment the split job cuts, and a shorter segment than the invariant plan's is taken when that one leaves a part over the bound), and per object the work and the latest split or remux job on record; it proposes and queues nothing), `origin_7d` (the measured reads a local or B2 copy served over the last 7 UTC days and their list-price cost: `totals` of every object and the objects with the most misses first, each with `misses`, `bytes` and `usd`, so the two origin thresholds are picked from real figures before either is on; `error: "unreadable"` when the counts cannot be read, never an empty list), its decisions of the last 24 h (dry runs included), the same as `receipts_24h` (decided apart from applied, held apart from refused, and the recent failed moves still in their back-off) and the most recent ones, and its last sweep (with `held` and `skipped_backoff`).
- `namespaces`: every namespace with quota and usage snapshot.

The object report (`server/objects/derivative-state.js`) answers what one recording or clip really has stored, because a
valid tier policy and an empty orphan list say nothing about it. It reads the rows and stats files on this disk; it
writes, queues and repairs nothing and calls no provider:

- `thumbnail`, `preview` (`mp4`, `webm`): `present`, `absent` (the URL's file is gone), `unknown` (a read failed: not
  proof it is gone), `none` (no URL), or for the preview `not_expected` (private, audio only, under 1.5 s).
- `cmaf`: the source timeline: `none`, `no_init`, `files_missing` (a local-only segment's file is gone), `unknown`,
  `short` (the last segment ends more than 10 s, or 2% when that is longer, before the item's duration), `local_only`, or `durable` (every row
  confirmed by its provider). Up to 2000 local files are checked. A materialized clip's own rows are judged the same
  way; a virtual clip or recording with no rows of its own is `not_applicable` (it plays from its source).
- `bytes`: the object's own [readiness](#readiness), reported apart; `stored` sums up the three derivatives.

## Readiness

Code: `server/objects/readiness.js`. Test: `test/readiness.test.js`.

Every object answer (v2 `GET /:id`, the v2 list, the `media.object.uploaded` payload) and the v1 VOD
and clip answers (`GET`, list, update, finalize, upload) carry `readiness`:

```json
{ "metadata": true, "bytes_verified": true, "playable": true, "hash_verified": false, "verified_copies": ["local"], "reason": null }
```

Each fact is read from what the database records, never assumed:

- `metadata`: the object row exists and its metadata is readable. A v1 row with no object yet has `false`
  everywhere and `reason: no_object`.
- `bytes_verified`: at least one copy is `present` with a `verified_at`, which only a check of the bytes
  writes: the local file found at its path (sha256-checked against `content_hash` by the
  [scheduled verification](#scheduled-verification) when the object has one), a B2/R2 HEAD with the
  right size and R2's recorded store checksum when available (a tier move, the scheduled verification,
  `reconcile-objects.js --verify`), or a v2 upload hashed on
  receipt. A copy whose recorded checksum contradicts `content_hash` does not count; neither do
  `pending` (never checked), `missing` or `corrupt` copies. `hash_verified` says whether a verified
  copy's sha256 equals `content_hash`; `verified_copies` names their providers.
- `playable`: `bytes_verified`, a playback kind (`vod`, `clip`) and lifecycle `ready`: the recording is
  finished or the clip cut, nothing failed, nothing deleted.

`reason` says why it is not playable: `no_object`, `deleted`, `metadata_unreadable`, `failed`,
`archived`, `recording`, `processing`, `verification_pending` (only unchecked copies),
`no_verified_copy`, `not_playback_kind`; `null` when it is. The public-size invariant does not gate
`playable`: it refuses oversized public v2 uploads (they never become ready) and only reports
recordings.

**Public players.** The `/v/:id` and `/c/:id` watch pages offer a player (and a download link, video
preview tags and a `VideoObject`) only when `playable`. Otherwise the page says why (still being
recorded, still processing, not available), is `noindex`, and a clip still being cut has a page
instead of a 404. The sitemap lists only playable watch pages. The byte routes (`?raw=1`, `<video>`
requests, `/o/:id`) are unchanged: Live's DVR player reads a recording while it is being written.

**Downloads.** `?download` on `/v/:id` and `/c/:id` answers the bytes as an attachment, so a browser saves them
instead of playing them; `?name` names the file (control, quote and path characters dropped, at most 150 characters,
the real extension added; `vod-<id>`/`clip-<id>` without it). A file on disk carries the header; a copy in B2/R2 is a
presigned URL asking the store for it (`ResponseContentDisposition`, never the shield); a virtual clip is its playlist
remuxed by ffmpeg (stream copy, fragmented MP4) as it is sent, two at once at most (503 with `Retry-After` beyond). A
remux that fails before its first bytes is a 502; one that fails after them (a segment it could not read, which ffmpeg
would otherwise skip, or a remux stopped as stuck) cuts the connection, so the browser shows the download as failed.
A segment answer that breaks off part way counts as unread; the remux's own reads (an `X-OV-Remux` value good only
while it runs) get a B2 copy through Media, whole and checked like an R2 one, never a redirect. Media's HLS routes
watch their answers to those reads: one that is a 4xx/5xx or does not end whole stops the remux, since ffmpeg says
nothing of a reset connection.
Private items need the usual owner credentials or a signed URL (Live's `GET /api/vods/:id/download-url` hands one out).
OpenVibe.Video's Download menu links here.

## Retention holds

`media_holds(object_id, kind, reason, created_by, created_at, released_at, released_by, note)`: one
table for the v2 routes (`/:id/holds`) and the staff routes (`/api/v1/:app/admin/storage/holds`).
`created_by` / `created_at` are who placed the hold and when; the APIs also answer them as `placed_by` /
`placed_at`. `note` is free text for staff. The `kind` is one of `moderation`, `dmca`, `creator_pin`,
`admin`, `evidence`. Test: `test/retention-holds.test.js`.

**Clips follow their VOD.** A clip cut from a held VOD is held too: through its `clip_of` relationship,
or its row's `vod_id` when the clip has no object yet. One SQL rule (`database.js heldSql`) serves the
triggers and `model.isHeld()`. `GET /:id/holds` on a clip lists the VOD's holds under `inherited_holds`.
A hold on a clip does not hold its VOD.

**A deleted account's held media goes after the hold.** Account deletion keeps a held object and counts it
(`retained.held_media`), and its record (`account_data_events.outcome`) lists it under `held`, with the owner it was
found by when that was not a Network id, and its tenant: an app-local owner (`app:<app>:user:<id>`, a sound's render
from before Network ids were resolved) or the Live user id while it had none yet. Every hour (`eraseReleased` in
`server/account-data.js`, the objects sweep) each listed object whose holds are all released is erased the way the
deletion would have erased it, as long as it is still the person's: their Network id (which the owner-subject job may
have filled in since), or that same owner in the same tenant. The row goes before the bytes, so a hold placed in
between keeps both. A failed erase keeps the object listed for the next sweep. What goes is added up in
`after_hold`. A deletion recorded before this has only the count, not which objects: its first sweep takes up every
object of the subject still there, found the way a deletion finds them (Network asked about app-local owners; a failed
lookup waits for the next sweep), erases the released ones and lists the ones still held, so the count is never spent
on another object. The list also keeps the tenant's user id of an object whose Network id the owner-subject job filled
in, so rolling that backfill back does not make it someone else's.

While any hold applies:

- **No delete path works.**
  - v2 `DELETE` answers 409.
  - The v1 deletes for vods, clips and files, and the admin bulk delete, answer 409 or report `held` (the paste API was retired in T10 step 2).
  - Quarantine cleanup and the boot junk sweep skip the object.
  - Finalize never deletes a held recording that turned out empty (no file, or zero bytes): it keeps the row and the file and settles it as failed (`missing_file` / `zero_byte`, quarantined, `vod.failed`).
  - `deleteVodObjects` keeps the bytes.
  - A `BEFORE DELETE` trigger on each projected table, plus a trigger on `media_objects.lifecycle_status`, refuses the change, so paths nobody has hooked are still covered. The triggers are the `_v2` ones (clip-aware); an older database has its first-version guards replaced at start.
- **No tier move.** `moveToCold`, `moveToHot`, `promoteToR2` and `demoteFromR2` return `{ ok: false, held: true }` (the admin moves answer it, R2 moves are logged as `refused`), and the sweep counts these as `skippedHeld` instead of errors. A held native object is never promoted to or demoted from the R2 cache either (logged as `refused`; a hold placed while its bytes were being copied wins, and the unrecorded copy is removed; a hold placed while a demotion checks the canonical copy, or before it locks the rows to remove the R2 copy, wins too, and the R2 copy is kept; one placed after that waits for the demotion). A hold placed while `demoteFromR2` checks (or copies back) the B2 copy, or while `moveToHot` downloads, wins the same way: nothing moves, the R2 copy and the row stay, and no downloaded file is left. A hold freezes an object's placement: `moveToHot` is refused too, because restoring flips the row to local and drops an R2 copy. A clip cut from a held VOD in B2/R2 is cut from the cloud copy instead of fetching the VOD home. Row updates that only record where the bytes already are (the sweep finding a local file gone while B2 has the copy, the legacy-tier migration) still happen: they move nothing.

**Staff routes** (`/api/v1/:app/admin/storage/holds`, the app key like every admin route; a call acting
for one of the app's users, `X-OV-User-Id`, gets 403):

| method | path | notes |
|---|---|---|
| GET | `/holds` | this app's holds, newest first; `?all=1` includes released ones; `?object_id` / `?vod_id` / `?clip_id`; `?limit` (≤ 200) and `?before_id` page |
| POST | `/holds` | `{ object_id (med_… or legacy ref) \| vod_id \| clip_id, reason (required), kind (default admin), note, placed_by }` → 201. A v1 row with no object yet is projected first; a clips-only recording (never published) has none: 409. The answer names the object and, for a VOD, `clips_protected` |
| POST | `/holds/:holdId/release` | `{ released_by }` → the hold with `released_at` / `released_by`; 409 `media.hold.released` when it was released already. `DELETE /holds/:holdId` does the same |

Released holds stay on record. Every placement and release is also logged as an `[Admin]` line (the
admin routes' log), with who, the object, the kind and the reason.

## Reconciliation

```
node scripts/reconcile-objects.js [--verify] [--hash] [--app live] [--json] [--out report.json]
```

**Modes.**

- **Default: read-only.** Checks local files and database consistency, writes nothing and calls no provider.
- `--verify`: also HEADs every B2/R2 location with the storage engine's S3 client, and records what it finds on `media_locations` (`state`, `size_bytes`, `verified_at`). An R2 copy with a recorded `provider_checksum` is judged as the scheduled verification judges it: a HEAD with another receipt (ETag for an `md5:` receipt, SHA-256 otherwise) is `corrupt` (`hash_mismatch`), and one with none leaves the last verdict (*unverifiable*). A verdict is written only while the location still has the key and `provider_checksum` the HEAD was asked for; a copy that replaced it meanwhile counts as *unverifiable*. An unconfigured provider counts as *unverifiable*, never as *missing*.
- `--hash`: computes the sha256 of local files ≤ 512 MB for objects that carry a `content_hash`.

The exit code is 1 when issues were found.

**Issues reported** (each with a count and up to 200 examples):

| issue | meaning |
|---|---|
| `no_canonical_location` | a ready object with no location row for its canonical provider |
| `canonical_missing_replica_present` | the canonical copy is missing, corrupt or stale while another copy is present (for example B2 lost it but R2 has it) |
| `no_present_copy` | a ready object whose every copy is missing, corrupt or stale |
| `missing_local_file` | a ready object's local copy is not on disk |
| `remote_missing` | a ready object's B2/R2 copy answered 404 (`--verify`) |
| `size_mismatch` / `hash_mismatch` | the bytes differ from the object's size or sha256 |
| `stale_copy` | a ready object's present copy whose recorded checksum is not the object's sha256: older bytes, for example a B2/R2 copy left from before a picture turn (same size, so a HEAD cannot tell). A local copy that `--hash` proves is not stale. Reported only, never rewritten |
| `orphan_location` | a location row whose object does not exist |
| `deleted_publicly_reachable` | a deleted object whose inherited row still serves it, or a thumbnail of a deleted object that is still served by name |
| `missing_projection` | an inherited row with no object yet (investigate the write path) |
| `incomplete_multipart` | a multipart session still open past its expiry (the hourly purge should have removed it) |

Bucket keys and local files that no row names are the [storage orphan report](#storage-orphan-report)'s.
`server/objects/reconcile.js` takes a `head` function, so tests run it against a fake provider.

## Storage orphan report

Code: `server/vod/orphans-report.js` (`buildStorageReport`), the job `storage.orphans.scan`
(`server/jobs/storage-orphans.js`), `scripts/vods-orphans-report.js --storage`. Test: `test/storage-orphans.test.js`
(a fake S3 through the real SDK that refuses and counts any write).

It compares what storage holds with what the database names, and **only reports**: it walks the data
directories, lists the B2/R2 buckets (keys and open multipart uploads), reads the database and writes
`<data>/reports/storage-orphans-<time>.json`. It never deletes, moves or changes a file, a bucket object
or a row.

| section | what it lists |
|---|---|
| `unreferenced_local` | files under `VOD_PATH`, `CLIPS_PATH`, `THUMBNAILS_PATH`, `FILES_PATH`, `PASTES_PATH`, `OBJECTS_PATH`, `ASSETS_PATH` that no row names (`media_locations`, `vods` with their sidecars, masters and chunk segments, `clips`, `files`, `assets`, open upload sessions, unfinished jobs). A file whose only row is a deleted object's location counts, unless that object is native and inside its retention period, or held. Largest first, with a hint: a recorder name whose VOD row is gone, bytes of a deleted object, parts of a session that no longer exists, a temp file of an upload that never finished |
| `unreferenced_remote` | B2/R2 keys that no `media_locations` row and no `vods`/`clips` row names; hints for `vods-orphans/` (see below), an R2 copy left behind after its VOD went back to B2, recorder names |
| `missing` | copies the database records for objects that are not deleted, whose bytes are not there: no local file, or a key absent from its bucket's listing |
| `multipart_local` | Media's own multipart sessions still open (`media_uploads` active or completing), with `expired` when past `expires_at` |
| `multipart_remote` | multipart uploads the buckets still hold open (a killed upload leaves its parts stored and billed) |

Totals count everything; each list holds at most `limit` items (2000). Live thumbnails
(`stream-<app>-<id>.jpg`) and upload temps or partial downloads younger than an hour are counted as
`expected`, not listed. A provider that is not configured, or whose listing fails, is marked not listed
and nothing is concluded about its keys.

**When it runs.** The job worker queues `storage.orphans.scan` every `MEDIA_ORPHAN_SCAN_DAYS` (30; `0`
= never). Storage is shared by every tenant, so the job belongs to none: it runs under the system app
`_media` (no apps row, so no API credential reaches it), announces no `media.job.*` event, and
`POST /api/v2/:app/jobs` refuses it with 403 `media.job.forbidden`. The worker does not start in a
restore drill. On demand:

```
node scripts/vods-orphans-report.js --storage [--no-remote] [--limit 2000] [--out report.json] [--json]
```

`--no-remote` lists no bucket. The detailed per-object recommendations for the `vods-orphans/` prefix
stay with the prefix report below (`scripts/vods-orphans-report.js` without `--storage`).

## Scheduled verification

`server/objects/verify-job.js` runs inside the service (started from `server/index.js`, two minutes
after boot, then every `MEDIA_VERIFY_INTERVAL_MIN`). Each run takes the `MEDIA_VERIFY_BATCH` ready
objects verified least recently (never-verified first), so every object is covered over time: with
the defaults, 7,200 objects a day.

For each object it:

1. **Checks every copy**, with the same rules as `reconcile-objects.js --verify`. A local copy is `present` when the file exists, and `corrupt` when the object carries a `content_hash` and the file (≤ `MEDIA_VERIFY_HASH_MAX_MB`) hashes differently. A B2/R2 copy is `missing` on a 404 and `corrupt` when its size differs. A copy with `provider_checksum` also needs matching HEAD checksum metadata; an absent checksum is *unverifiable* and keeps its state. An unconfigured or unreachable provider is likewise *unverifiable*. The verdict goes to `media_locations` (`state`, `size_bytes`, `verified_at`), but only if the location still has the key and `provider_checksum` that were checked; a copy that replaced it during the HEAD keeps its own state, and this run calls it *unverifiable* and does not restore it.
2. **Restores a missing B2/R2 copy** by uploading a verified-good local copy (right size, hash not contradicted) to the same key through the storage engine's `uploadFile`. That call requires matching HEAD checksum and size before marking the copy present; a store that names no SHA-256 is checked by size, as before receipts, and the copy records no `provider_checksum`. The receipt must describe the verified local bytes (their size and SHA-256), else the copy is recorded `corrupt` with the SHA-256 it holds, never `present`. A copy this run could not verify keeps its last verdict and is never restored on it. At most `MEDIA_VERIFY_MAX_REUPLOADS` uploads run per run, and the rest wait for the next one. A `corrupt` remote copy is overwritten only when `MEDIA_VERIFY_REPAIR_CORRUPT=1`.
3. **Records the outcome.** `media_verifications` gets one row per object (`verified_at`, `status` `good` / `no_good_copy` / `unverifiable`, `good_providers`, per-location `detail`). `media_verify_runs` gets one summary row per run.

**It never deletes anything.** No file, remote object or row is removed, and no lifecycle is changed.

**Content hashes.** Most objects were projected without a hash, which left step 1's hash check
inert. The `object.hash` job (`server/jobs/content-hash.js`, light lane, queued per tenant every
`MEDIA_HASH_INTERVAL_MIN`, 15) reads ready objects' present local copies in bounded batches (50
objects, `MEDIA_HASH_BUDGET_MB` 4096 per run; one file up to `MEDIA_HASH_MAX_FILE_MB` 20480) and
records the sha256 on the object (`content_hash`, with `metadata.hash_basis` = the file and size it
read) and on the local location (`checksum`, `verified_at`). It skips a file changed in the last
`MEDIA_HASH_SETTLE_S` (120 s) or while it was read, and a local copy whose size differs from the
object's (another version). A re-projection that finds the local copy at another path or size (a
remux, a re-cut, a regenerated thumbnail) drops a hash this job made, so it never goes stale; a copy
that only moved to B2/R2 keeps it. Test: `test/content-hash.test.js`.

**No good copy.** A ready object has *no good copy* when none of its locations is `present` or
`pending` without a stale checksum (a recorded checksum that is not the object's sha256). The verify job
marks such a copy `stale` in its detail, never counts it good, never re-uploads from it, and a copy it
restores records the checksum of the bytes it got. Stale is what the row records, so a stale copy whose provider
answers an error or is not configured is still no good copy. A local copy the job (or `reconcile-objects.js --verify
--hash`) hashes to the object's sha256 records that sha256, and so does a copy `scripts/h15-repair.js` rebaselines,
resizes or regenerates. This includes ready objects with no location row at all. They show up in three places:

- `media_objects_no_good_copy` on `/metrics`, next to `media_verify_last_run_timestamp_seconds`.
- The optional `object_copies` check in `/api/ready`. It is degraded while the count is above zero and never makes Media not-ready.
- The report, which lists each one for an operator to decide on:

  ```
  node scripts/no-good-copy-report.js [--app live] [--json] [--out report.json]
  ```

  For each object it prints the owner (app, `owner_user_id`, `owner_subject`), `legacy_ref`, the `vods`/`clips`/`files` rows that point at it, its relationships, variants and holds, every location with its state and `verified_at`, and the last verification. The report opens the database read-only. It exits 1 when there are any.

  Retire one of those objects instead of only listing it:

  ```
  node scripts/no-good-copy-report.js --retire <med_id> [--retire <med_id> ...] [--apply]
  ```

  The dry run (no `--apply`) prints what it would do and writes nothing. Only an object that is in the report (no present or pending copy), is not public and is under 1 MiB is retired; anything else — a public v1 row, a native public object, one with a good copy, one of 1 MiB or more, one under a retention hold — is refused with the reason and nothing is changed. For a legacy VOD or clip object the v1 row decides: when its `vods`/`clips` row is not public — `is_public` 0 (the health quarantine leaves `visibility` public), or private/unlisted — the object counts as not public even if its `media_objects` row still says public. The delete is the ordinary soft delete (`model.softDelete`): the bytes stay, `metadata.retention_until` is set, the same `media.object.deleted` event is queued as for any other delete, and `POST /:id/restore` brings the object back inside the retention period. A projected VOD or clip also has its v1 row made private (`visibility private`, `is_public 0`) so `/v/:id` and `/c/:id` stop serving it; the row is kept, not removed, so the retirement stays reversible. A file object is refused because `/f/:key` serves every file without auth. Test: `test/retire-no-good-copy.test.js`.

### Remote-only Inventory art

Public Inventory SVG assets keep their image variants when the ready object moves off local
storage. On a variant cache miss, `/o/:id?w=…&fmt=webp` can read the existing presigned placement
copy, within the normal SVG size/variant queue budget and a short timeout. The original length and
SHA-256 must match the object before its bytes reach the safe rasterizer. The derivative is cached by
object and content hash; it never stores a provider URL or grants access to the source. Raw reads,
private and sandbox signatures, review gating, and other tenants' routing are unchanged.

## Public object-size invariant

This is roadmap W4 deliverable 5, stated as **policy** rather than a copied constant:

| setting | env | default |
|---|---|---|
| max: no public playback object above this | `MEDIA_PUBLIC_OBJECT_MAX_MB` | 500 |
| target | `MEDIA_PUBLIC_OBJECT_TARGET_MB` | 256 |
| warn | `MEDIA_PUBLIC_OBJECT_WARN_MB` | 384 |

A *public playback object* is a `ready` vod or clip whose visibility is `public` or `unlisted`.

- **Validator.** `server/objects/invariant.js` classifies a size as `ok`, `above_target`, `warn` or `violation`. The functions are pure.
- **Upload time.** v2 refuses to init or complete a public playback object above the max (422 `media.invariant.public_object_too_large`). Private objects are not playback objects.
- **Violations table.** Every vod/clip sync records warn and violation levels in `media_invariant_violations`, one row per object. The row is resolved when the object shrinks, becomes private or is deleted.
- **Report.**

  ```
  node scripts/object-invariant.js [--dry-run] [--app live] [--json]
  ```

  Lists every public playback object above target, largest first, records the rows, and resolves rows that no longer apply. `--dry-run` writes nothing.

- **Validator job.** `invariant.scan` (see [Jobs](#jobs)) runs per tenant every
  `MEDIA_INVARIANT_SCAN_HOURS` (24) and on demand. It records the violations and **proposes** one job
  per public playback object above the max: `object.split` into stream-copy parts of about the target
  size when the duration is known, `object.remux` when it is not (the remux writes the duration, so a
  split can be planned next). **Proposals never run by themselves**: they wait in status `proposed`
  until the owner approves or cancels them. A cancelled proposal is not proposed again; a proposal
  whose object stopped violating (made private, deleted) is withdrawn. `scripts/media-jobs.js scan`
  shows what would be proposed without writing anything.

**Nothing is re-encoded, and nothing is made private automatically.** A split makes private parts next
to the unchanged source; the source stays a violation until its owner decides (make the parts public
and the source private, or leave it). The segment-native model (roadmap W4 deliverable 7, capture in
W7) is what will make every new recording fit.

## Jobs

Code: `server/jobs/`. Tests: `test/jobs.test.js`, `test/jobs-invariant.test.js`, `test/vod-finalize-job.test.js`, `test/vod-finalize-merge-retry.test.js`, `test/vod-finalize-merge-keep.test.js`.

**States.** `proposed` (waiting for the owner; the worker never takes it) → `queued` → `running` →
`succeeded` | `failed` | `cancelled`. A failed attempt goes back to `queued` with `run_after` (backoff
30 s, 2 min, 8 min, …, at most 1 h) until `max_attempts`; a handler can mark a failure permanent.

**Events.** Every state change and its `media.job.<transition>` event (`proposed`, `queued`,
`started`, `retrying`, `succeeded`, `failed`, `cancelled`; subject `job <id>`) commit in one PostgreSQL
transaction through Media's outbox, the same rule as the outcome events (`announce()`): no
change without its event, no event for a change that rolled back. Progress events are `low`
priority; outcomes and proposals are `important`. Job events go to OpenVibe.Events.

The payload is the event projection (`queue.jobEvent`, contracts `media.job.<transition>@1`), not
the job as the API answers it:

```json
{ "app_id": "live", "id": "mjob_…", "object_id": "med_…", "type": "object.split",
  "status": "succeeded", "attempts": 1, "max_attempts": 3, "error_code": null,
  "cancel_requested": false, "has_result": true,
  "run_after": null, "decided_at": null, "created_at": "2026-09-23T21:06:24.000Z",
  "updated_at": "…Z", "started_at": "…Z", "finished_at": "…Z" }
```

`object_id` is null for a tenant-wide job (`invariant.scan`). `status` is the job's state after the
change (`retrying` carries `queued`, `started` carries `running`); times are ISO 8601 UTC or null;
`error_code` is the stable code only. The tenant's `params`, the `idempotency_key`, the free-text
`error`, the `result` (a thumbnail URL of a private VOD, for one), `created_by`/`decided_by` and
`owner_user_id` (tenant-local user ids) are left out: events travel beyond the tenant. A consumer
that needs them GETs the job with its own tenant-scoped token (`GET /api/v2/:app/jobs/:id`);
`has_result` says whether there is a result to fetch.

**Idempotency.** `Idempotency-Key` (or `idempotency_key`) is unique per tenant: the same key with the
same request (type, object, params) answers with the job it made (`Idempotent-Replayed: true`); a
different request under a used key is 409 `media.job.idempotency_conflict`. At most 50 jobs per tenant
may be queued or running **in each lane** (429 `media.job.too_many`): the heavy lane waits while a recording runs,
so a backlog of transcodes never stops a thumbnail, a content hash or a clip. A clip whose cut the full clips lane
refuses (create, re-cut or trim) is 429 with `Retry-After`: a new clip is not made, and an existing one is left as it
was, never `processing` with no job to follow.

**Cancellation, by the owner.** A proposed or queued job is cancelled at once. A running job gets
`cancel_requested`; the worker aborts it (its ffmpeg is killed) and it ends `cancelled`. Finished
jobs answer 409. The owner is the tenant (app key, a service token or the project's app token holding
the `transform` [verb](#namespaces-grants-and-quotas) for the job's object's namespace); a caller acting for one of the app's users (`X-OV-User-Id`) sees and decides only the jobs
it created and the jobs on objects it owns.

**Worker.** In-process, polling every `MEDIA_JOBS_POLL_MS`, in three lanes: `light`
(`MEDIA_JOBS_LIGHT_CONCURRENCY`, 2), `heavy` (`MEDIA_JOBS_HEAVY_CONCURRENCY`, 1; waits while a
recording runs unless `MEDIA_JOBS_HEAVY_WHILE_RECORDING=1`, but a job that has waited
`MEDIA_JOBS_HEAVY_MAX_WAIT_MIN` (60) goes anyway, one at a time; and while the host's headroom says defer when
`MEDIA_HEADROOM_CMD` is set) and `finalize`
(`MEDIA_JOBS_FINALIZE_CONCURRENCY`, 1; runs while recording, as the recorder's own finalize does). A running job holds a lease
(`MEDIA_JOBS_LEASE_S`) renewed by a heartbeat; at start, jobs the previous process left `running` are
requeued (or failed when out of attempts). Handlers checkpoint progress and resume from it.
**Work machine away** (server/jobs/work-machine.js). When a tenant's heavy lane is full (50 queued or running, counted as
the cap counts them), or a heavy job has been due for 10 minutes while no heavy job holds a live lease and none started
or finished in that time, the work machine is *away*. A start counts whatever the job's state since (put back for a
retry, deferred, cancelled, finished), and so do an attempt put back and a running job stopped for its owner, whatever
the owner or the return's cleanup did with the job since (`media_jobs.worked_at`, migration 0077: set by each claim and
by the holder's own succeed, fail, retry, defer and stop, never by an owner's decision); a job cancelled before it
started and a lease recovery put back do not. Said once: one log line per change (`[Jobs] work machine away
since …: the heavy job queue is full (live)` or `… no machine has taken a job for 10 min`, then `[Jobs] work machine
back after N min`), and `/api/ready`'s optional `work_machine` check is degraded with "work machine away since …". The
system's own queueing asks nothing for a full tenant (the enrichment's ready path and catch-up, the lazy HLS cuts and
renditions; a recording's or clip's refused queueing is no longer logged per item), the enrichment sweeps wait while no
machine takes a job, and the state is looked at again every 3 minutes while away (every minute otherwise; read from
`media_jobs`, so it holds wherever the worker runs). This server's own holds are not "away": while somebody records the
wait is `MEDIA_JOBS_HEAVY_MAX_WAIT_MIN` longer, and while the host's headroom says defer no-taker is not concluded (the look asks the headroom
first when this server's worker is on, so a cold cache at boot is no false alarm). API
callers are never refused from this state: only the enqueue itself answers 429. A master playlist fetch queues no
startup-tier move for a full tenant either.
**When it comes back**, the heavy lane takes its backlog by need (queue.js `needOrder`, the worker's heavy claim only):
first what somebody waits for (an API caller's job, or one queued by a play or a download: `system:timeline-backfill`,
`system:rendition`, `system:startup-tier`, `system:download`), oldest first, a new recording's among them; then the public recordings and clips made
in the last `MEDIA_ENRICH_NEW_HOURS` (24), newest first, their own work (cut, sizes) before their hover pictures; then
any other system work; then the hover pictures of other live and new objects; the old backfill (`system:enrich-backfill`)
last. A recording counts from its start, so a stream longer than the window goes with the other work. At the return the
system's own queued heavy jobs that serve nobody leave the queue (cancelled, with their `media.job.cancelled` event,
`decided_by` `system:work-machine`, each checked again in its own transaction): those whose object is deleted or gone,
and the hover pictures of a recording or clip that is private now. A private recording's cut and sizes stay (its owner
plays it, and a clip may wait for the cut), and a tenant's own jobs are never touched. One line says it:
`[Jobs] work machine back: N job(s) left the queue (… of a deleted item, … hover pictures of a private recording)`.
**Meanwhile, here** (server/jobs/stand-in.js, `MEDIA_STAND_IN_PICTURES`, on). The poster needs no machine (finalize makes
it on this server). While the last look found no machine taking a job (also when a full lane is the reason said) and the
host's headroom answers `run` (no answer, `MEDIA_HEADROOM_CMD` empty: nothing is made here), this server's worker takes
the queued hover pictures (`object.sprite` of `system:enrich-live` / `system:enrich-new`) of a ready public or unlisted
recording that ended in the last `MEDIA_ENRICH_NEW_HOURS`, with its file on this disk (the bytes, checked at the pick
and again at the run: nothing is read remotely here, and a stale local row is left to the machine) and a known length up to
`MEDIA_STAND_IN_MAX_HOURS` (8), never started, newest first; not a clip, an upload, a cut, a lower size or the old
backfill. One at a time, claimed with `decided_by` `system:stand-in` (never counted as a machine by the look, and a job
it holds still counts as waiting for one, so its own claim never reads as the machine's return), only while the job is
still never started, uncancelled and due under the claim's row lock (one a machine started meanwhile stays the machine's); each
ffmpeg is `ionice -c 3 nice -n 19`, on one thread, and decodes the key frame only (`-skip_frame nokey`); before each
run it waits until its ffmpeg time is at most `MEDIA_STAND_IN_CPU_SHARE` (0.25) of the time since the job began, and
it rests after the job until the same holds (one thread uses at most its run time of one core). Every 5 s it asks
the headroom again and whether a machine took a heavy job: on defer or a machine it stops at once, and the job is put
back exactly as it was (queued, never started, no checkpoint, no attempt counted) with its work directory removed;
only the last seconds, while the sheets are adopted, run to their end (stopped then by the service's stop, a lost
lease or a cancel, the checkpoint naming the sheets already adopted stays, and the next run reuses them). Each look
also checks the recording again: made private, deleted or taken back, it stops and goes back the same way (the
machine's return drops it). The type's own deadline holds as in the worker (3 h for `object.sprite`): a run that hangs
ends and is left to the machine. An owner's cancel is a cancel even when it comes while the run fails or stops: the
put-back reads it under the job's row lock and ends the job cancelled (so do the worker's retry and defer), and a cancel
of a running job asks only while it still runs. The service's stop also ends a look under way: it takes nothing, and a
claim it already made goes back before anything starts, keeping any checkpoint the job already had (sheets an earlier stop left adopted). Pick
reads the queue in pages, so newer too-long or unknown-length recordings never hide an older one it may take.
`MEDIA_STAND_IN_MAX_HOURS=0` makes nothing here. A job made here succeeds (`result.made_here`),
so the machine never makes it again; one that fails here is put back the same way and left to the machine.
What it costs, measured (ffmpeg 6.1, one thread): a key-frame seek on a 1080p 3.2 Mbit/s recording is 0.12 CPU-s
(0.33 for an exact seek); a recording's index is read and parsed at every seek, 3.9 MB and about 0.05 CPU-s per hour
of recording. The 28.7 GB recording of a 20-hour stream (240 pictures) would cost about 280 CPU-s and 19 GB read
(the 77 MB index 240 times, mostly from the page cache), at least 19 min at a quarter core; it waits for the
machine. An 8-hour one: about 130 CPU-s and 8 GB read; a 1-hour one about 40 CPU-s and 1.6 GB.
`node scripts/headroom-load.js` measures that gate offline: the same synthetic jobs with the gate off, then just
inside and just past each host limit (disk, CPU, event loop, alert), then one B2 offload that fails and its retry,
each with CPU, event-loop delay and cost per successful job. Its own temporary database, folders and loopback fake
S3; it refuses `DATABASE_URL`, production and a set `MEDIA_HEADROOM_CMD`, in the environment or named in `./.env`.
**Fencing:** a claim writes a fresh random `lease_token` on the row and hands it to its holder; renewing
the lease, saving a checkpoint and every way out of `running` (succeed, fail, cancel) match the job id
**and** that token. A holder that lost the job (its lease ran out, recovery requeued it, maybe another
claim took it) is refused instead of overwriting: its heartbeat aborts the handler, and its checkpoint
(with whatever it wrote in the same transaction) and its completion are refused, logged as
`[Jobs] refused a stale …` and counted in `media_job_stale_completions_total{action}`. Recovery takes a
job over only with the token it read and, past boot, only while the lease is still expired.
`MEDIA_JOBS_ENABLED=0` stops the worker. Finished thumbnail and `object.hash` jobs are pruned after
`MEDIA_JOBS_RETENTION_DAYS`; other jobs are kept.

| type | lane | what it does |
|---|---|---|
| `thumbnail.regenerate` | light | (Re)generates a vod/clip thumbnail from its media (local file or presigned cloud copy). `params { kind, id }`, or an object that is a projected vod/clip. Result `{ url }`. A recording that is empty (0 bytes, or health `zero_byte`) or gone (`missing_file`, no cloud copy) fails at once as `media_unavailable` (permanent; the v1 route answers 404) instead of running ffmpeg |
| `invariant.scan` | light | The [size-invariant validator](#public-object-size-invariant): records violations, proposes `object.split` / `object.remux`, withdraws moot proposals. It proposes none for an object whose same work is open or done from someone else (`has_work`), checked again under the tenant's enqueue lock so it and `tiering.oversize.scan` at once never both propose. A withdrawal takes back only a proposal still waiting: one the owner approved meanwhile stands. Tenant-wide (no object) |
| `tiering.oversize.scan` | light | Native objects with the demand to promote (the [object tiering](#tiering-of-native-objects) promoter's daily-count rules: viewers in 7 days, recency, viewed days) but over `promoteMaxSizeMb`: proposes an `object.split` into whole-second parts under `min(MEDIA_PUBLIC_OBJECT_TARGET_MB, promoteMaxSizeMb)` at the object's average rate (at most 1000, else `cannot_split`), or an `object.remux` when the length is unknown. Proposals wait for the owner (key `oversize:<object>:<type>`, `params.reason` `promotion_size_bound` with the demand counts); none when a split (or, for a remux, any split or remux) is on record already, other than one the system withdrew, checked again under the tenant's enqueue lock (the invariant scan at once cannot propose the same split); moot proposals, and a remux once the length is known and the split is proposed, are withdrawn unless the list was cut at 1000, and only while still waiting (an owner's approval meanwhile stands). Never scheduled: an operator queues it, or `scripts/media-jobs.js oversize [--apply]`. The policy must be loaded (it never falls back to the defaults). Tenant-wide (no object) |
| `object.split` | heavy | Stream-copies a vod/clip (or a video/audio object) into parts (`params.parts` 2-1000 or `segment_seconds`), each a new **private** object with a `derived_from` relationship (`job_id`, `part`, `start_seconds`, `duration_seconds`). Cuts land on keyframes, so neighbouring parts can overlap slightly. The source is never changed. Checkpointed per part |
| `object.remux` | heavy | Stream-copy remux of the whole source (seek index, duration, MP4 faststart) into one new private object; also the source's `remux` variant |
| `clip.cut` | clips | Cut (or re-cut) a clip row from its VOD: `POST /api/v1/:app/clips`, `/:id/recut` and `/:id/trim` answer 202 with `job_id`, which a UI polls and reattaches to (`GET /api/v2/:app/jobs/:id`). `clip.ready`/`clip.failed` events come from the cut. It retries after 2, 10 and 30 min (from attempt 2 a cloud VOD is fetched home first); a window with no footage fails at once. The `clips` lane (`MEDIA_JOBS_CLIPS_CONCURRENCY`, 2) runs while recording |
| `object.waveform` | heavy | The audio waveform as a PNG (`showwavespic`, 1800×140 by default; `width`, `height`). It is a private `asset` object and the source's `waveform` variant. A remote-only source over `MEDIA_PREVIEW_REMOTE_MAX_MB` (2048) is refused, because it decodes the whole audio track. `no_audio` is permanent |
| `object.sprite` | heavy | Seek-preview (hover picture) sheets: up to 240 frames by default, evenly spaced and never closer than 5 s (`min_gap_s`; an explicit `frames` keeps the old 2 s floor), 10 columns, 160 px tiles, at most 6 rows (60 tiles) a sheet (`sheet_rows`); each sheet the smaller of a JPEG and a WebP, made again smaller once past 400 KB. Sheet 1 is the `sprite` variant, adopted last; the others are its own assets, listed in its metadata as `sprite_sheets: [{ object_id, first, count }]`, and the layout gains `sheet_rows` (tile *i* on sheet ⌊*i*/(columns·sheet_rows)⌋). `GET /v1/timelines/:id` lists every sheet; the one-sheet storyboard VTT is only made for a one-sheet sprite. With `MEDIA_HLS_ENABLED` and a source timeline it is cut from the timeline's rows — each sample time's row decoded from this node's segment or the packed chunk's byte range, checked against the row's sha256 — so a packed long VOD is never decoded end to end; a source without a timeline keeps one fast seek per frame over the source. It is a private `asset` object and the source's `sprite` variant. The layout goes in its metadata as `sprite: { count, interval_seconds, columns, rows, tile_width, tile_height }`: frame *i* covers [*i*·interval, (*i*+1)·interval) at column *i* mod columns, row ⌊*i*/columns⌋. `no_video` is permanent |
| `object.frames` | heavy | The frames at given seconds, full size, as one JPEG sheet: `times` (1 to 12 seconds, sorted and clamped to the duration) and `width` (1280 by default, 160-1920), 4 columns of 16:9 tiles; the layout, with the seconds, is in the object's `frames` metadata and the source's `frames` variant (the seek `sprite` is never replaced). Same paths as the sprite: the timeline's own segments, else one seek per frame. Made for pictures built from a recording's moments (Live's Rundown episode art). |
| `object.hash` | light | sha256 of ready objects' present local copies that have no hash yet, onto the object (`content_hash`, `metadata.hash_basis`) and the local location (`checksum`). Tenant-wide batch (`params { limit (1-500, 50), budget_mb }`) or one object. Scheduled per tenant every `MEDIA_HASH_INTERVAL_MIN`. Result `{ hashed, bytes, skipped, remaining }`. See [Scheduled verification](#scheduled-verification) |
| `vod.duration.reconcile` | heavy | One bounded batch of the tenant's finished VODs: stored duration vs a measurement of the real file, local or the B2/R2 copy (ffprobe over a presigned URL, ranged reads). `params { limit (1-200, 25), after_id?, apply (false), confirm_remote (false) }`; without `after_id` it walks the library from where the last run stopped. Repairs only confirmed, clearly wrong values when `apply`. Result `{ counts, range, next_after_id, report }`. See [Duration reconciliation](#duration-reconciliation) |
| `storage.orphans.scan` | light | The [storage orphan report](#storage-orphan-report), service-wide, under the system app `_media`; report only. `params { limit (1-100000, 2000) }`. Result `{ totals, providers, summary, report }` (the report file under `<data>/reports/`). Scheduled every `MEDIA_ORPHAN_SCAN_DAYS`; tenants cannot enqueue it (403) |
| `object.cmaf` | heavy | Segment-native video (F3.1; only with `MEDIA_HLS_ENABLED`, else `409 media.hls.disabled`): a stream copy of a ready vod/clip/video object into CMAF segments on its own keyframes (`init.mp4` + `NNNNNN.m4s`; `segment_seconds` 1–10, default 4: a segment ends at the first keyframe after it), stored under `OBJECTS_PATH/.timeline/<app>/<object>/source/<version>/` and, with a durable provider, as `<object>/source/<version>/<name>` on the provider the placement router picks (`timeline.durableProvider`: the source's own remote copy first, B2 before R2; `version` = the sha prefix: a re-cut writes beside the old bytes); one `media_timeline` row per segment (times, size, sha256, `durability`), all written in one transaction before the old bytes are deleted. The source is untouched. A rerun reuses rows whose sha256 matches and uploads only what is not durable; a failed upload leaves its row `local` and retries the job; an abort removes staged files and keys. Result `{ source_id, rendition, segments, duration_ms, bytes, durable, local_only, rows: { inserted, updated, unchanged, removed }, uploaded, master_path }`. Served at `/o/:id/master.m3u8` (see [media-fabric §3](media-fabric.md#3-video-is-segment-native-cmaf-under-hls)). A packed row whose bytes it reproduces is kept as it is |
| `object.pack` | heavy | Packing after finalize (F3.3; only with `MEDIA_HLS_ENABLED`): runs of contiguous, durable, unpacked segments of one rendition (`rendition`, default `source`) concatenated into chunks of about `target_seconds` (10–300, 60), each verified on the router's durable provider (sha256 read back) as `<object>/<rendition>/<chunk sha prefix>/p<first seq>.m4s` (and on this node where the segments were); the rows then name the chunk and their byte range in one transaction, and only then are the per-segment files and keys deleted. Never deletes a row; a rerun packs nothing; a held object is retried later (`media.object.held`); a re-cut meanwhile drops the chunk (`media.timeline.changed`). Result `{ source_id, rendition, packs, segments, bytes, provider, rows_packed, already_packed, waiting, removed_segments, left_behind }`. The segment URIs do not change: a packed segment is served as a byte range of its chunk |
| `rendition.create` | heavy | An on-demand rendition (F4 slice 1; only with `MEDIA_HLS_ENABLED` and `MEDIA_RENDITIONS`, else `409 media.hls.disabled`/`media.renditions.disabled`): one extra ladder rung, `params.rendition` (`720p`), a libx264 + AAC re-encode of the source (or its timeline), with the source timeline's segment boundaries forced as keyframes so a switch lands on one. The rows are published exactly as `object.cmaf`'s (content-addressed placement, the router's durable provider, one transaction, then the previous cut's unnamed bytes deleted) and `object.pack` is queued for the rendition; the source is untouched. A source already the rung's height or smaller is skipped (`skipped: true`), as is an object whose rows already exist (`already: true`); a source with no video stream is `no_video` (permanent) and a held object is retried later. Only for a rung an administrator approved for the object (`media_rendition_grants`, objects/rendition-grants.js): otherwise `409 media.rendition.not_approved` when posted, and a queued job whose approval was withdrawn fails the same way when it runs or right before it publishes. Queued lazily by `GET /o/:id/master.m3u8` and `GET …/download?format=json` (objects/hls.js), one job per object, rendition, source cut and approval (idempotency key `rendition.create:<id>:<name>:<srcver>:<grant>`). The master playlist lists a rendition only once its rows exist and while it is approved, and `/o/:id/<rendition>/index.m3u8` + `/o/:id/<rendition>/<name>` serve it (both 404 while unapproved or withdrawn). Result `{ source_id, rendition, target_height, segments, duration_ms, bytes, durable, local_only, rows, uploaded, master_path, skipped, already }` |
| `storage.move.cleanup` | light | Placement moves whose delete keeps failing: an object with three `failed` rows in `media_object_tier_decisions` in the last 7 days (a later `done` resets them) raises one `storage.alert` of kind `move_cleanup_failed`. Service-wide under the system app `_media`; report only. `params {}`. Result `{ scanned, alerted, objects }`. Scheduled every `MEDIA_MOVE_CLEANUP_MINUTES` (60; `0` = never); tenants cannot enqueue it (403) |
| `vod.finalize` | finalize | Finalizes a recording whose finalize failed or never ran. `params { vod_id }`. Queued by the orphan sweep (a row still `is_recording = 1` that no recorder, chunk upload or finalize holds and whose file has been idle for `MEDIA_FINALIZE_ORPHAN_GRACE_S`, 180 s; at boot and every `MEDIA_FINALIZE_SWEEP_S`, 120 s) and by finalize itself when it could not settle a recording (nothing measurable, a chunk segment that did not merge, a stat failure, a throw; first run after 5 min). A recording with an unmerged segment is stored `needs_review`, hidden, at the duration measured from what merged (never the wall clock), and its segments stay on the disk for the retry (the storage sweep, a move to B2 by id and the R2 promotion do not take it off this disk; a finalize never deletes a row whose recording is in B2/R2). Segments merge in recording order: one that does not merge holds the later ones behind it, and a segment folder that cannot be read counts as still waiting. A chunk that arrives after the recording was finished makes the retry wait (`busy`, 5 min) until that session is idle, not skip. Still unsettled: retried (5 min, 15 min, 45 min, 2 h 15, 6 h; 6 attempts), then the VOD stays `needs_review`, hidden. Never stops a live recording. Result `{ outcome: ready \| needs_review \| corrupt \| deleted \| skipped, duration_seconds, duration_source }` |

Split and remux refuse a source that is not ready, a tenant quota the output would exceed, and too
little free disk (the source size plus `MEDIA_UPLOAD_MIN_FREE_MB`; retried after 30 min).

**The v1 thumbnail route runs as a job.** `POST /api/v1/:app/thumbnails/:kind/:id` without an image
queues `thumbnail.regenerate` (joining one already queued or running for the same item, so concurrent
requests share one ffmpeg run), runs it at once and answers `{ url, job_id }` as before; 404 when
there is no media, 500 when no frame came out. `?async=1` answers 202 `{ job }` without waiting.

**API** (`/api/v2/:app/jobs`, same auth as the objects API; writes need `media.object.upload`, reads
`media.object.read`):

| method | path | notes |
|---|---|---|
| GET | `/` | cursor list, newest first: `?status&type&object_id&limit (≤200)&cursor` → `{ jobs, next_cursor }` |
| POST | `/` | `{ type, object_id, params, max_attempts }` + `Idempotency-Key` → 202 `{ job }` (200 on a replay) |
| GET | `/:jobId` | `{ job }` |
| POST | `/:jobId/approve` | a proposal → `queued` (409 `media.job.not_proposed` otherwise) |
| POST | `/:jobId/cancel`, DELETE `/:jobId` | 200 cancelled, 202 while a running job stops, 409 when finished |

**Operator script.**

```
node scripts/media-jobs.js list [--status proposed] [--type object.split] [--app live] [--json]
node scripts/media-jobs.js show <job id>
node scripts/media-jobs.js scan [--app live] [--apply] [--json]   # dry run unless --apply
node scripts/media-jobs.js approve <job id>... [--by <who>]
node scripts/media-jobs.js cancel <job id>... [--by <who>] [--reason <text>]
```

It changes the database directly (the service's worker picks approved jobs up on its next poll) and,
when the service's outbox is on, queues each change's event in the same transaction. It never runs a
job. `media_jobs{type,status}` on `/metrics` counts jobs.

## Duration reconciliation

Code: `server/vod/duration-reconcile.js`, the job `vod.duration.reconcile`, `scripts/vod-duration-reconcile.js`.
Test: `test/duration-reconcile.test.js` (a fake S3 through the real SDK, real ffmpeg files).

Stored VOD durations are compared with a measurement of the real file, in bounded batches walked by
id. A local file is probed where it is; an offloaded one is probed in B2/R2 through a presigned GET
URL (ffprobe reads the index with ranged requests; nothing is downloaded). Verdicts: `ok` (within
2 s), `mismatch` (reported only), `wrong` (more than 60 s **and** 2% off), `missing` (nothing
stored, the file measures), `unmeasurable`, `skipped` (`zero_byte`/`missing_file`). A `wrong` or
`missing` value is repaired only when a second measurement confirms it: for a local file a
stream-copy pass over its packets (when the container disagrees with the packets, the packets are
used, `duration_source = remux`); for a remote copy the container must agree with its own streams'
durations (`--confirm-remote` / `confirm_remote` reads the whole copy instead, which is egress). A
repair writes `duration_seconds`, `probe_duration_seconds` and `duration_source` only while the row
still holds the value that was read, and re-projects the object. Every run writes a JSON report
(`<data>/reports/duration-reconcile-*.json`) listing each VOD with stored and measured values.

```
node scripts/vod-duration-reconcile.js [--app live] [--batch 50] [--after <id>] [--all] [--ids 1,2] [--confirm-remote]   # dry run
node scripts/vod-duration-reconcile.js --apply --backup <file.json> [same selection]   # file = the rollback file (every repair's old values)
node scripts/vod-duration-reconcile.js --rollback <file.json> [--apply]
```

The job is not scheduled unless `MEDIA_DURATION_RECONCILE_HOURS` > 0, and scheduled runs repair only
with `MEDIA_DURATION_RECONCILE_APPLY=1` (batch `MEDIA_DURATION_RECONCILE_BATCH`, 25).

### `vods-orphans/` report

`scripts/vods-orphans-report.js [--prefix vods-orphans/] [--provider b2] [--out file] [--json]`
(`server/vod/orphans-report.js`) lists the B2 prefix where orphaned recordings were parked (hazard
H3), matches each object to a VOD or clip (file name, storage key, or the recorder's
`vod-<app>-<id>-<ms>` name), HEADs that row's canonical copy and checks its local file, and
recommends: `keep_only_copy` (the row exists and this is its only copy: restore it, never delete),
`keep_until_offloaded`, `delete_duplicate` (the canonical copy has the same size),
`review_size_differs`, `delete_row_gone` (the row was deleted; its object says when),
`review_row_mismatch`, `review_unknown`. Totals per recommendation in objects and bytes. It only
lists and HEADs: nothing is deleted, moved or written. `delete_*` rows are for the owner to approve.

## R2 eviction drill

The exit criterion "the canonical B2 object survives R2 eviction", as a repeatable drill with a kept
artifact. Code: `scripts/r2-eviction-drill.js`; test: `test/r2-eviction-drill.test.js` (a fake S3 and
a local Media, through the real storage engine).

```
node scripts/r2-eviction-drill.js (--vod <id> | --pick) [--execute] [--base-url https://openvibe.media]
                                  [--no-http] [--max-mb 512] [--out artifact.json] [--json]
```

- **Dry run by default:** it checks the preconditions and both copies, and writes the artifact. Nothing moves.
- **Preconditions** (else it refuses, exit 2): the VOD is served from R2 (`storage_provider = r2`), is
  not recording, is not held (a hold freezes placement), and is public or unlisted for the HTTP
  checks; B2 and R2 are configured; the B2 and R2 copies have the same size (and the recorded size)
  and the same first MiB. Evicting the cache in front of a corrupt canonical copy would lose the only
  good one. `--pick` takes the smallest eligible VOD up to `--max-mb`.
- **`--execute`**, through the storage engine's own tier moves: (1) `GET <base>/v/<id>?raw=1`
  redirects to R2 and serves the expected first MiB; (2) `demoteFromR2` deletes the R2 copy (after
  checking B2) and flips the row to `b2`; (3) R2 answers 404, and `/v/<id>` redirects to B2 serving the
  same first MiB; (4) `promoteToR2` copies B2 back to R2 (verified by HEAD) and flips the row to `r2`;
  (5) `/v/<id>` redirects to R2 again with the same bytes, and `media_locations` shows B2 and R2 present.
- A failed step stops the drill (exit 1). After the eviction the VOD stays served from B2, which the
  drill has just proven works. `--no-http` checks the playback decision in-process instead of
  `GET /v`, which otherwise counts as one view from the drill's host.
- **Artifact:** JSON (default `data/drills/r2-eviction-<vod>-<time>.json`) with every step, the HEAD
  sizes, the first-MiB sha256 of each copy and of what was served, `media_locations` before, after the
  eviction and after, and the verdict (`pass`, `fail`, `refused`, `dry-run`).

Not run against production yet: it needs the owner's go-ahead.

## Tiering of native objects

Roadmap WS-G task 11. Code: `server/objects/popularity.js`, `server/objects/tier-policy.js`,
`server/objects/tiering.js`. Test: `test/object-tiering.test.js` (a fake S3 through the real SDK).

A native object (uploaded through `/api/v2`, `legacy_ref` NULL) keeps its canonical copy where the upload
put it: local disk (`OBJECTS_PATH`), or B2 for a B2 canonical copy. When it is popular it also gets a copy
in the Cloudflare R2 popularity cache (`storage_class` `cache`, key `objects/<app>/<id>`, or the B2 key),
and that copy becomes its playback source: `GET /o/:id` redirects to it while R2 is available, and the
canonical copy is the fallback. When the object goes idle, or is no longer `ready` (deleted), the R2 copy
is removed again. Projected objects (VODs, clips) keep tiering through `vod-storage.js` as before.

### Popularity

Unique viewers per object per UTC day, with no IP address or subject id stored (ADR-021):

- **Who is a viewer.** The client's network: `req.ip` (see [Client addresses](../README.md#client-addresses)),
  an IPv6 address reduced to its /64. One network is one viewer, whatever its user agent: people behind
  one NAT count once, which errs on the conservative side, and a client cannot inflate a count.
- **What is stored.** `media_object_viewer_days` holds `HMAC-SHA256(salt of the day, network)`, 16 hex
  characters, per object and day; the salt is 32 random bytes per UTC day (`media_object_view_salts`).
  `media_object_views_daily` holds the count (`unique_viewers`, `last_viewed_at`) per object and day.
- **Rotation.** Once a UTC day is over, its hashes and its salt are deleted: by the first view of the next
  day, by the hourly maintenance and at the start of every tiering sweep. After that nothing links a count
  to an address, even with the database and every secret. The daily counts are kept 30 days.
- **The 7-day figure** is the sum of the last seven daily counts (today included): viewer-days. The same
  network on three days counts three times, as in the shared analytics' multi-day uniques.
- **Counted** on `GET /o/:id` of a ready, native object of a non-sandbox tenant, public or signed. **Not
  counted:** `HEAD`, range requests that do not start at byte 0 (a player's seeks), `Sec-GPC: 1` or
  `DNT: 1` (no hash is made at all), crawlers and clients without a user agent
  (`openvibe-shared/analytics` `privacy.optedOut` / `classifyRequest`). A response that Cloudflare serves
  from its cache never reaches Media and is not counted.

### Policy

The namespace `media.object_tier` of `openvibe-shared/config`, beside `media.storage_tier`: revisions with
who and why, validated as a whole, history and rollback through `…/admin/storage/config/media.object_tier`.
Revision 1 sets nothing, so every key is its built-in default until a revision sets it.

| key | default | meaning |
|---|---|---|
| `active` | `false` | **the site-level activation gate.** Off: nothing moves (not through the sweep, not through a direct `promote()`/`demote()`); the sweep records what it would do as `dry_run` decisions |
| `promoteMinUniqueViewers7d` | 500 | unique viewers over the last 7 UTC days to promote (1 to 10⁹) |
| `promoteRecentAccessDays` | 3 | …and viewed within this many days, today included (1-30) |
| `promoteMinDaysViewed` | 1 | …and viewed on at least this many distinct UTC days of those 7 (1-7): days with at least one viewer, from today − 6 through today (a zero count or a row dated after the sweep's day is not a viewed day). Sustained demand: above 1, a one-day burst (a single referrer spike, say) never promotes alone, and with Valkey demand an hour of reads promotes only when the daily counts show these days too. 1 adds nothing to the other thresholds. Each promotion decision records `inputs.days_viewed_7d`, the same counts the sweep chose it on |
| `promoteMinOriginMisses7d` | 0 | …and at least this many reads over the same 7 days that a copy other than R2 served (hot-cache misses, measured on `GET /o/:id` per object, an image variant `?w=` included: drawn from a remote copy it is that provider's miss with the bytes fetched, once per fetch, else a `local` miss with the variant's bytes; UTC hour and origin provider in `media_object_origin_hourly`, kept 8 days; no address, hash, agent or session). 0 is off |
| `promoteMinOriginUsd7d` | 0 | …and at least this measured origin cost in dollars over the 7 days, at list price (`media.cost_tiers`: reads × Class B price + bytes asked × egress price, no free allowance; B2 egress is $0 with `partnerEgressFree`; a local copy costs $0, so a local canonical object never passes). Bytes asked are the Range length, else the whole object (an upper bound for an aborted redirect); a read through the origin shield is a miss with 0 bytes. 0 is off. With either key above 0, each promotion decision records `inputs.origin_7d` (`misses`, `bytes`, `usd`) and the reason names both |
| `promoteScoreByOriginCost` | false | Rank promotions by the measured origin cost instead of the viewer estimate. The value per dollar becomes the 7 days' measured origin dollars (the `promoteMinOriginUsd7d` figure) against what the R2 copy would cost, both over a month: the origin dollars the copy saves per dollar it costs. An object with no measured origin read, or a local copy ($0), scores 0 and goes last (ties by viewers, then reads). It only orders the candidates within each class budget; the thresholds still decide who may move. Each promotion decision records `inputs.value_basis` (`origin_7d`, else `unique_viewers_7d` or `reads_1h`) and `inputs.origin_7d`; demotion keeps the viewer score (an R2 copy has no origin reads to measure). A failed read of the counts fails the sweep, never scores 0 |
| `promoteRequireOriginSavings` | false | With `promoteScoreByOriginCost` on, refuse a promotion whose value per dollar is below 1: the measured origin dollars the R2 copy would save do not cover what it costs. The sweep records a `refused` decision (once a day per object, counted in `constraints.refused.savings`) that names the score and the monthly origin cost; it spends no budget slot, and the candidates list shows it as `blocked_by`. A row with no measured origin figures, or a score that is not a number, is refused too. With `promoteScoreByOriginCost` off it does nothing |
| `promoteMinSizeMb` / `promoteMaxSizeMb` | 16 / 4096 | size bounds: a small object is cheap to serve locally; the upper bound caps the bytes one promotion hashes and reads back. An object in demand above it is never promoted: the operator views count it apart (`oversize_blocked`) with the split or remux it needs |
| `maxPromotionsPerSweep` | 3 | promotions (and dry runs) per sweep (0-100) |
| `demoteIdleDays` | 14 | no viewer for this many days, and in R2 at least that long: demote (1-30) |
| `maxDemotionsPerSweep` | 10 | demotions per sweep (0-500) |

Refused (422 `config.invalid`, nothing changes): a wrong type, an unknown key, a value out of range,
`promoteMinSizeMb` not below `promoteMaxSizeMb`, and `demoteIdleDays` not above `promoteRecentAccessDays`
(an object viewed recently enough to promote would also be idle enough to demote).

### Sweep and moves

The sweep is step 4 of the storage sweep (`vod-storage.js runSweep`, every `sweepIntervalMs`, and
`POST /admin/storage/tiers/sweep`); its result is the storage sweep's `objects`. It is skipped while the
local disk still needs a drain, never starts in a restore drill (and refuses under `MEDIA_DRILL` anyway).
Each pass rotates the popularity counts, then:

1. **Demotes** first (at most `maxDemotionsPerSweep` per class): R2 copies of native objects that are no
   longer `ready` (first), or idle for `demoteIdleDays` and in R2 at least that long, lowest value per dollar
   of keeping the copy first (its viewers over the kept 30 days, as an idle copy has none in the last 7),
   then the largest.
2. **Promotes** (at most `maxPromotionsPerSweep` per class), highest value per dollar first (then most
   viewed): ready native objects of non-sandbox tenants within the thresholds and without a present R2 copy.
   The scan pages through every eligible object (sandbox tenants filtered in the query) and keeps the best
   500, so no class is crowded out of its budget by a most-viewed prefix.
   Budgets and minimum residency are per class (`media.storage_policy`); a refusal or back-off spends no slot.

**Classes.** Every native object is classified into one of the six storage classes (`video`, `image`,
`download`, `game-asset`, `attachment`, `backup`), and each class has its own per-sweep budgets, minimum
residency, hysteresis band and optional monthly R2 storage ceiling in `media.storage_policy`. `kind` and
`mime_type` decide `video` and `image` (video/audio and their kinds, image and its kinds); everything else is
`download` unless the app declared `game-asset`, `attachment` or `backup` for the object in its metadata:
`metadata.class`, or the explicit `media_class` / `placement_class`. A declaration is honoured only when kind
and mime type would say `download`, so content alone decides `video` and `image` (budgets and ceilings are
global per class, so a declaration could otherwise bill a video to another class's); any other name is ignored.
The declared class is what the sweep's eligibility, ranking and budgets read, and the class's
R2 copies are what its ceiling counts, so a ceiling on `game-asset` refuses that class alone.

**Promotion** (`tiering.promote`): refused when the object is held, not ready, a sandbox object, or its
canonical copy is not verified on record (present, checked, not contradicted, and the object has a
sha256: the `object.hash` job supplies it for older objects); then the gate (`dry_run`); then R2 must be
available. The canonical copy is checked again (a local file is hashed and must match the sha256; a B2
copy must answer a HEAD with the right size and, when it shows a SHA-256 upload receipt, one equal to the
object's sha256; a copy that records a receipt must still show it, and only one stored before receipts is
checked by size alone), uploaded (or copied from B2), and the R2 copy is HEADed and
read back: its size and sha256 must match. Only then is the R2 location recorded `present` (with the
checksum), which makes it the playback source. A copy that does not verify is deleted and never recorded
(`failed`); a hold or a delete that arrived during the copy wins (`refused`, the copy removed).

**Demotion** (`tiering.demote`): refused under a hold; then the gate (`dry_run`); then the canonical copy
must check out now (hashed again, or HEAD and receipt for B2, as above). A copy that does not (missing,
changed, same-size other bytes) keeps the R2
copy, which may be the last good one (`refused`). The check rests on the canonical row it was made against
(its key, state and recorded receipt): a row that changed while it was checked (a receipt recorded during the
B2 read-cap wait or the HEAD) is checked again, at most three times, then `refused`. The object row and the
canonical location row (and, for a clip, its source VOD's object row) are then held locked, the object's holds
are read again and the row compared once more while the R2 object is deleted, a HEAD confirms it is gone
(`failed` otherwise, and the location stays) and the location row is removed; a change that got in before the
lock restarts the check, a hold that got in before it refuses (`refused`, `held`: the R2 copy and its row stay),
and a write or a hold placed during it (placing a hold locks the held object's row) waits until the demotion is over.

**Decisions.** Every outcome goes to `media_object_tier_decisions` (`done`, `already`, `refused`,
`failed`, `dry_run`) with the inputs it saw (`unique_viewers_7d`, `last_viewed_day`, size, kind,
visibility, lifecycle, the canonical copy's state, `held`, the R2 copy, `gate_active`, `r2_available`),
the policy in force (each value with its source) and the reason. A refusal or dry run the sweep repeats is
logged once a day per object, and a repeated dry run does not use up the sweep's budget, so over a day the
log shows what successive sweeps would move. An object whose move failed waits 6 hours. They are counted
in `media_tier_decisions_24h{target="object",action,outcome}` on `/metrics` (VOD decisions are
`target="vod"`) and shown in the [operator views](#operator-views).

**Receipts.** The same rows are also read as receipts (`tiering.receipts24h`), so a held or backed-off move is
never lost among refusals: per action, `decided` (a dry run: what the sweep would move), `applied` (a move made),
`already`, `held` (refused because a hold froze placement, including a hold placed during the copy; the row's
`error` is `held`, or for a hold during the copy logged by an earlier release, `changed during the copy` with a
reason saying the object was put under a hold), `refused` (every other refusal) and `failed`. A sweep's refusal is logged once a day per kind,
a hold's or any other, so a hold placed after another refusal that day is still logged and counted as held.
`backoff` is now, not 24 hours: the recent failed moves still within their 6-hour back-off (`hours`), per action,
whose move is still open (a ready object not yet in R2, an R2 copy still on record; a deleted object or a move made
since is not listed), and each one's `failed_at`, `retry_after` (when its back-off ends) and error. It is not a retry
queue: the sweep checks the back-off only for the objects it selects, demand first, so a failed promotion whose demand
has fallen is never tried again. What the sweep actually held back is its result's `skipped_backoff`, which `/me/ops`
shows beside the list ("Failed, in cooldown"). The sweep's result also counts `held` (of its refusals). A hold placed
while a demotion checks the canonical copy refuses the demotion as held and keeps the R2 copy. No other outcome or
move changes. On `/metrics`, for every tenant: `media_tier_object_receipts_24h{action,receipt}` (the six receipts) and
`media_tier_object_moves_waiting_retry{action}` (the `backoff` count), so an alert can watch held and recently failed
moves on their own. Every series is there from the start at 0; a read that fails leaves both out of the scrape
(unknown, never 0), so alert on `absent()` as well.

**Too big to promote.** Each sweep also counts the objects that pass the promotion's demand rules on the
demand source it used (hourly Valkey reads, or the daily counts) but are over `promoteMaxSizeMb`, so no
sweep ever ranks them: `oversize_blocked: { count, bytes, max_bytes, demand_source, capped }` in the
sweep's result (sandbox tenants and objects already in R2 are left out). A count that could not be read is
`count: null` with its `error`, never 0. `/metrics` shows the last sweep's count as
`media_tier_oversize_blocked` (no series before the first sweep or after a failed count) beside
`media_tier_object_sweep_last_run_timestamp_seconds`, so an alert can tell a still count from a stalled
sweep. It only counts: nothing is moved, split or proposed.

**Admin API** (`/api/v1/:app/admin/storage`, the app key, this app's objects only):

| method | path | notes |
|---|---|---|
| GET | `/tiers/objects/policy` | `gate`, each threshold as `{ value, default, source }`, the rules in words, R2's status, `candidates` (what would be promoted now: `object_id`, `unique_viewers_7d`, `last_viewed_day`, `origin_7d` (`misses`, `bytes`, `usd` over the 7 days, whether or not the origin rule is on; null with `origin_7d_error` when unreadable), `blocked_by` when something on record would refuse it; `?limit`), `decisions.last_24h` per action and outcome, `decisions.receipts_24h` (see Receipts above) and the 20 most recent |
| GET | `/tiers/objects/decisions` | `?object_id&action=promote\|demote&outcome=done\|already\|refused\|failed\|dry_run&receipt=decided\|applied\|already\|held\|refused\|failed&limit (≤200)&before_id` → `{ decisions, next_before_id }`, newest first; each decision carries its `receipt` (see Receipts above), and `receipt=held` lists only the refusals a hold made. An unknown receipt answers 400 |
| GET / POST | `/config/media.object_tier`, `…/history`, `…/rollback` | the policy's revisions (`POST …/media.object_tier` `{ values: { active: true }, merge: true, reason }` turns the gate on) |

**With the gate on and then off again,** placement freezes: promoted objects keep playing from R2, and a
deleted object's R2 copy stays (so its purge waits) until the gate is on again.

## Configuration

| env | default | meaning |
|---|---|---|
| `OBJECTS_PATH` | `./data/objects` | native object bytes (`<app>/<id>`, `.tmp/` while uploading) |
| `MEDIA_OBJECT_MAX_MB` | 256 | single-part upload limit |
| `MEDIA_DELETE_RETENTION_DAYS` | 30 | soft-deleted native bytes are kept this long |
| `MEDIA_SIGNING_SECRET` | *(random per process)* | HMAC key for signed URLs and upload tokens |
| `MEDIA_SIGNED_URL_TTL_S` | 300 | default signed download lifetime |
| `MEDIA_UPLOAD_TOKEN_TTL_S` | 3600 | default presigned upload URL lifetime (60 s to 24 h per request) |
| `MEDIA_MULTIPART_MAX_MB` | 20480 | largest object a multipart upload may declare |
| `MEDIA_MULTIPART_MIN_PART_MB` / `_MAX_PART_MB` / `_PART_MB` | 5 / 256 / 64 | part size bounds and default |
| `MEDIA_MULTIPART_TTL_HOURS` | 24 | an unfinished multipart session is purged after this |
| `MEDIA_UPLOAD_MIN_FREE_MB` | 10240 | free disk kept in reserve by multipart uploads and split/remux jobs |
| `MEDIA_UPLOAD_RESERVATION_HOURS` | 72 | an upload's quota reservation lasts this long after its last step; then the hourly sweep fails it and frees its bytes |
| `MEDIA_NAMESPACE_MAX_CHILDREN` | 100 | namespaces a tenant may have below its root |
| `MEDIA_HLS_ENABLED` | off | `1` turns segment-native video on: the `object.cmaf` and `object.pack` jobs and the HLS routes `/o/:id/master.m3u8`, `/o/:id/source/…` (off: the job is refused, the routes 404) |
| `MEDIA_RENDITIONS` | off | `1` (with `MEDIA_HLS_ENABLED`) turns on-demand renditions on: the `rendition.create` job and the extra master-playlist variants `/o/:id/<rendition>/…` (off: no new rendition is cut or queued; one already produced and approved keeps serving). On, a rung is still made and listed only for an object an administrator approved it for (`/api/v1/:app/admin/storage/renditions`); source-only is the default |
| `MEDIA_JOBS_ENABLED` | on | `0` stops the job worker |
| `MEDIA_JOBS_POLL_MS` | 5000 | worker poll interval |
| `MEDIA_JOBS_LIGHT_CONCURRENCY` / `_HEAVY_CONCURRENCY` / `_FINALIZE_CONCURRENCY` | 2 / 1 / 1 | jobs per lane |
| `MEDIA_FINALIZE_ORPHAN_GRACE_S` / `MEDIA_FINALIZE_SWEEP_S` | 180 / 120 | an orphaned recording's file must be idle this long; the orphan sweep runs this often |
| `MEDIA_ENRICH_BACKFILL_MIN` / `_BATCH` / `MEDIA_ENRICH_NEW_HOURS` | 0 / 4 / 24 | the enrichment backfill (`server/jobs/enrich-backfill.js`, off at `0`): this often, queue `object.sprite` for ready videos with no `sprite` yet, live (a stream that ended in the last `NEW_HOURS`) then new then older objects, newest first; never an audio-only recording or clip, nor an object whose `object.sprite` job already waits; a stream counts from its end (created_at + duration); at most `BATCH` queued or running, none counted in a tenant's active-job cap; a job whose object was held or got its sprite since it was queued ends skipped; one job per object ever (key `enrich.sprite:<id>`), so a second run queues nothing; an older object's job is claimed only after other due work of its lane |
| `MEDIA_ENRICH_BACKFILL_PER_HOUR` | 30 | the older (`backfill`) objects' pace, with the backfill on: their order is those with a copy on this disk first, then views per day since made; one of their jobs queued or running at a time, at most this many queued in any hour (counted from `media_jobs`, so a restart keeps it), `0` pauses them; none queued while somebody records (unless `MEDIA_JOBS_HEAVY_WHILE_RECORDING`) or the host's headroom says defer; once today's B2 reads reach `b2BackgroundShare` of the daily cap only objects on this disk, the rest the next UTC day (a seek-path job over a remote copy waits for it too). Their ffmpeg runs at nice 15 on one thread. Every `object.sprite` / `object.frames` result has `read { store_bytes, seconds, uncounted? }` (`uncounted`: ffmpeg also read a presigned link) |
| `MEDIA_ENRICH_ON_READY` | on (since 12-28) | `0` turns it off. Queues the same `object.sprite` step (the hover pictures) the moment a video of at least 20 s is ready (a recording finalized, a clip cut, a v2 upload completed: `enrich-backfill.js` `queueReady`), instead of on the timed run; the same eligibility, key and lanes, read again then; only a live or new object (an older one is the backfill's); never one under review (pending, hidden, quarantined; also the backfill's rule now, and checked again when the job runs); past `MEDIA_ENRICH_BACKFILL_BATCH` live and new jobs queued or running, or when its queueing failed, the worker's catch-up (`sweepReady`, every 5 min while this is on, from the first tick after boot) queues it once room opens, with the same rules and 20 s floor, live and new objects only; a failed queue never fails the finalize, cut or upload |
| `MEDIA_HASH_INTERVAL_MIN` | 15 | queue `object.hash` per tenant this often (`0` = only on demand) |
| `MEDIA_HASH_BUDGET_MB` / `_MAX_FILE_MB` / `_SETTLE_S` | 4096 / 20480 / 120 | bytes read per run; largest file hashed; a file changed this recently waits |
| `MEDIA_ORPHAN_SCAN_DAYS` | 30 | queue the storage orphan report this often (`0` = only on demand) |
| `MEDIA_DURATION_RECONCILE_HOURS` | 0 | schedule `vod.duration.reconcile` per tenant this often (`0` = only on demand) |
| `MEDIA_DURATION_RECONCILE_APPLY` / `_BATCH` | off / 25 | scheduled runs repair (`1`) or only report; VODs per scheduled run |
| `MEDIA_JOBS_HEAVY_WHILE_RECORDING` | off | `1` lets split/remux run while a recording is being written |
| `MEDIA_JOBS_HEAVY_MAX_WAIT_MIN` | 60 | while a recording runs, a heavy job waits at most this long, then runs alone (`0` = until no recording runs) |
| `MEDIA_STAND_IN_PICTURES` / `_MAX_HOURS` / `_CPU_SHARE` | on / 8 / 0.25 | while no work machine takes the heavy jobs and the host's headroom says run, this server makes the hover pictures of new public and unlisted recordings up to `_MAX_HOURS` long itself, one at a time, nice 19, idle disk class, key frames only, at most `_CPU_SHARE` of one core on average; stopped at once on defer or a machine's return, the job put back as it was ([Meanwhile, here](#jobs)). `0` turns it off; `_MAX_HOURS` 0-48, `_CPU_SHARE` 0.05-1 |
| `MEDIA_HEADROOM_CMD` / `_CACHE_S` | empty / 60 | a command (e.g. `ovhost headroom --json`) asked at most once per `_CACHE_S` before batch work: while its `batch` answer is `defer` (or it gives none) the heavy lane claims nothing, the tiering sweep promotes nothing, and the VOD sweep's routine B2 offloads, its R2 promotions and the rebuild for seeking before a move wait (its disk-pressure drain never does, and uploads a fragmented file as it is); the answer is asked again before each move and promotion, so a defer that comes mid-pass holds the rest; its `storage` answer `offload` moves finished recordings to B2 after `criticalMinAgeHours` (2 h) instead of a day, whatever their views. Light, finalize, clips and playback never wait. Empty = never asked |
| `MEDIA_JOBS_LEASE_S` | 120 | running-job lease (renewed by the heartbeat) |
| `MEDIA_INVARIANT_SCAN_HOURS` | 24 | the size-invariant validator's schedule per tenant (`0` = on demand only) |
| `MEDIA_JOBS_RETENTION_DAYS` | 30 | finished thumbnail jobs are pruned after this |
| `MEDIA_PUBLIC_OBJECT_{MAX,TARGET,WARN}_MB` | 500 / 256 / 384 | invariant thresholds |
| `MEDIA_VERIFY_ENABLED` | on | `0` turns the scheduled verification off |
| `MEDIA_VERIFY_INTERVAL_MIN` | 10 | minutes between verification runs |
| `MEDIA_VERIFY_BATCH` | 50 | objects per run |
| `MEDIA_VERIFY_HASH_MAX_MB` | 64 | sha256 local copies up to this size (objects with a `content_hash`) |
| `MEDIA_VERIFY_MAX_REUPLOADS` | 2 | missing remote copies restored per run |
| `MEDIA_VERIFY_REPAIR_CORRUPT` | off | `1` also overwrites a corrupt remote copy from a good local copy |
| `MEDIA_OWNER_SUBJECT_SYNC` | on | `0` turns the owner-subject reconcile job off |
| `MEDIA_OWNER_SUBJECT_INTERVAL_MIN` | 10 | minutes between owner-subject reconcile runs |

## Not in this pass

- Presigned direct-to-bucket uploads. Presigned URLs are Media-signed and native bytes are stored locally.
- Offloading native objects' canonical copy to B2. Popular native objects are cached in R2
  ([Tiering of native objects](#tiering-of-native-objects)); their canonical copy stays local.
- Copy/move aliases, lifecycle rules and an S3-compatible façade.
- Clip cutting and the finalize remux still run inline, not as jobs (thumbnail regeneration was the first
  operation moved onto the job system).
- The segment-native timeline.
- App assets (emotes and sounds, the `assets` table) are not projected yet. The `asset` kind exists for v2 uploads.

## Storage-tier policy as configuration

The tiering thresholds (`DEFAULTS` in `server/vod/vod-storage.js`) are the namespace `media.storage_tier` of `openvibe-shared/config` (`server/vod/tier-config.js`, WS-C task 7).
- **Revisions:** every change is a revision, recording who made it and why. `PUT /api/v1/:app/admin/storage/tiers/settings` merges its keys into one. The whole policy is validated first: types, percentages 1–100, interval floors, and the order the thresholds need (`localLowWaterPct` < `hotDiskPressurePct` ≤ `criticalDiskPct`, `minFreeGb` ≤ `targetFreeGb`). A refused change changes nothing and answers 422 `config.invalid` with the rules broken.
- **Admin routes:** `…/admin/storage/config` lists the namespace, `…/config/media.storage_tier/history` shows the history, and `…/config/media.storage_tier/rollback` rolls back as a new revision.
- **Revision 1** is what `media_settings` held.
- **Mirror:** every activation writes the active revision's explicit keys through to `media_settings` (`storage_tier.*`) and removes the rest, so a release that reads those rows sees the same policy. The rows go in the ADR-028 contract step.
- **Sweep:** a running sweep restarts with the new policy.
- **Native objects** have their own namespace, `media.object_tier` (`server/objects/tier-policy.js`): the
  same revisions and routes, nothing mirrored to `media_settings`. See [Tiering of native objects](#tiering-of-native-objects).


### Daily paid-store read allowance

The service-wide `storage_tier.b2BackgroundShare` is a fraction (default 0.4) of the
`b2DailyReadCapGb` setting. The UTC day's measured bytes, including foreground reads and
unflushed counts from this process, decide whether another background object may begin.
Playback, clips, S3 reads and cache refresh are not refused by the share. Mid-object reads
are counted as they arrive; this is an admission threshold, not a promise to cap the
account's actual egress. The read report identifies paths that aren't counted yet.

A confirmed provider 403 whose reason is "cap exceeded" is recorded for that UTC day,
not interpreted as a missing or corrupt object. Background operations wait; the next
UTC day starts a fresh window. Stored alternate copies remain eligible, after the normal
object/reader checks. This service cannot see the error body of a GET it redirects to
another host, so the refusal is known only once observed by a Media-owned read.

A local-to-B2 upload or metadata-only HEAD check is not a download: storage moves and the
disk drain continue even after a download refusal. Only actual B2 byte reads in background
work are held. Derived jobs whose only source is resting keep their checkpoint and refund
the claim's attempt until the next UTC window; available local/R2 sources still work.

An otherwise authorized recording that has only a resting copy returns 503, no-store,
`Retry-After`, and JSON `code: media.storage_resting`, `retry_at` (ISO UTC),
`retry_after_seconds`. The Shared player companion should render "This older recording
is resting until <local time>" using its existing locale and time formatter. Neither
the visitor error nor its code contains the provider or quota details. Missing and
unauthorized objects retain their previous responses.
