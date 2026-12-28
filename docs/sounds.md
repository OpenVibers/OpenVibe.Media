# Sounds: renders from ranges

A **sound** is a short recipe over moments of Media objects: "these three moments, crossfade, make it as loud as a
podcast". Media keeps the recipe, renders it on request and caches the file, so the same edit is never encoded twice
and nothing is destroyed: the sources are only read.

Code: `server/sounds/recipe.js` (validate, arithmetic, cache key), `server/sounds/render.js` (recipe → one ffmpeg
graph), `server/jobs/sound-render.js` (job `sound.render`), `server/sounds/routes.js` (HTTP), `migrations/0055_sounds.sql`, `migrations/0056_sound_encodes.sql`, `migrations/0058_sound_render_mark.sql`.

## The recipe (`media.sound-recipe@1`)

```json
{ "v": 1, "parts": [
    { "src": "med_…A", "from_ms": 812300, "to_ms": 819900, "fade_in_ms": 20, "fade_out_ms": 80 },
    { "src": "med_…B", "from_ms": 1000,   "to_ms": 5400,   "join": { "crossfade_ms": 250 } },
    { "src": "med_…A", "from_ms": 905000, "to_ms": 911200, "join": { "gap_ms": 400 } } ],
  "out": { "loudness_lufs": -16, "channels": 1 } }
```

- Times are in the source's own milliseconds, half-open.
- `join` is a crossfade (shorter than both parts, at most 5 s) or a gap of silence (at most 10 s); without it the parts
  follow each other.
- `out.loudness_lufs` is -16 (the default, podcast), -14 (music), -23 (broadcast) or `null` (left as it is).
  `out.channels` is 1 (the default) or 2.
- Length = the parts' lengths − crossfades + gaps. The example is 7600 + 4400 − 250 + 400 + 6200 = 18350 ms.
- **Cuts are always shown.** Each join is a cut `{ at_ms, kind: join|crossfade|gap, from: "med_…:ms" }` in the answer
  and in the render's metadata. A single part with no edits has none.
- **Refused for good** (422 `sound.refused`): pitch or formant shifting, reversing, voice conversion, and any part
  under 250 ms (that is how words get spliced into sentences nobody said).
- **Not yet** (422 `sound.not_yet`): `mute` (bleeps), `take`, `speed`, `bed`, `clean`.
- Limits: 32 KB, 64 parts, 16 sources, 30 min per part, 1 h per sound (4 h when every source is the maker's own).
- **Sources are recordings, not sounds** (422 `media.sound.source_is_sound`): a sound's render, or a job's copy of one,
  is no source. Its checks would see only the maker's file, not the voices in it, so a source made private since would
  still be heard through it; quote the moments it was made from instead. A sound made over one before is refused the
  same way on every read: `failed` with that `error_code`, `/download` and `/s/` answer `404`, nothing is encoded.

## Rendering

- Each part is its own seeked input, resampled to 48 kHz, trimmed (`atrim`/`asetpts`) and faded (`afade`); parts are
  joined with `concat`, `acrossfade` or `apad`, all in one `-filter_complex`.
- Loudness is EBU R128 `loudnorm` in two passes (measure, then a linear gain). Over 20 minutes it takes one pass,
  about 1 LU less exact, so a long render does not decode twice.
- Formats: `m4a` (AAC 96 kb/s mono, 128 kb/s stereo; the playback copy, it plays everywhere including iPhone), `opus`
  (Ogg Opus 64/96 kb/s), `mp3` (VBR V2), `wav` (16-bit) and `flac`. Every file carries the comment
  `Made on OpenVibe from: <moment links>; stitched from N moments`.
- A render is a private `asset` object of the maker, marked by its `render_of_sound` column (written only by the render
  job; metadata is the uploader's, so an ordinary upload naming a `sound_id` and `render_key` is no render), with a
  `derived_from` relationship and a `media_variants` row (`snd-<render id>-<format>`) for **every** source. The variant
  is named by the render's own id, so two makers' identical edits are two renders, each deleted with its sources.
  Migration 0013's trigger therefore deletes it when any source is deleted; restoring brings it back only once every
  source is ready again (`objects/model.js` `restore()`).
- A render is handed out only while its sources may still be quoted, on every path and every read: the objects API
  (`GET /api/v2/:app/objects/:id/download` answers 404 as the sounds download does, also to an app acting for another
  `X-OV-Subject` or app user than the sound's maker) and the signed link itself
  (`GET /o/:id` answers 404 once its sound is gone or a source is not ready, hidden, quarantined, held for review or
  made private to someone else than a person's sound's maker, before the link expires). A listener's link (signed by
  `/s/:snd/audio` for anyone but the maker, its own purpose `hear`) names the sound it was handed out for (`snd`, signed
  with the render's id) and is checked as that listener of that sound: it also stops once the sound or any source is
  private, also when the maker made it so. The render cache answers a maker's sounds of the same edit with one render
  (an edit saved privately, then published), so the link is checked against the sound asked for, not the render's first. A copy of a render on B2/R2 is read by Media and passed
  on, never handed out as a presigned remote URL that would outlive that check. The S3 surface never lists, serves
  or copies a render, nor a job's copy of one (its MP4, also one a hold keeps after the sound was taken back, followed
  by its `derived_from` links; `sounds/schema.js` `notRenderSql`): an access key reads by namespace alone. Nothing is made from it: it is no source of an MP4 copy, a
  timeline, another job or another sound (`derive.isSoundRender`), so no copy outlives that check. Its other formats
  come from the sounds download.
- A render and its job carry the maker's draft: its title, sound id and every cut (source ids and offsets). A caller
  acting for a person (an app's user by `X-OV-User-Id`, or anyone named in `X-OV-Subject`) sees them only when the
  sound is theirs: `GET /api/v2/:app/objects/:id` and `/jobs/:id` answer 404, and `GET /objects` and `/jobs` leave
  them out, for anyone else (`sounds/routes.js` `personOf`). The app or a service acting for nobody sees its namespace.
  A render is never an upload's duplicate (`POST /objects` with a `content_hash`): it is no upload, and naming its
  maker's `user_id` and its hash would otherwise hand out the draft. A listener's file is named for the sound they
  hear (`<snd>.m4a`), never the render's own name (the first sound's id and version, maybe a private draft's).
- A restore drill (`MEDIA_DRILL`) opens its copy without migrations: over one from before sounds (no `media_sounds`,
  no `render_of_sound`; `sounds/schema.js`) the object, job and S3 reads still answer, and a render is known there by
  the marks the render job left (its `sound.render` variant, `derived_from` link or render cache row, as migration 0058
  reads them), never by its metadata: an ordinary asset naming a `render_key` is listed and served as ever.
- Migration 0058 gives a render back its variant only while its sound is active or deleted with a source (a withdrawn,
  maker-deleted or erased sound's renders lost theirs on purpose), and never deletes a held render, nor one whose
  derivative is held (its MP4, which 0013 would delete with it): a hold placed before a withdrawal and a source delete
  leaves the render as it was, and Media boots.
- The job runs in its own `sound` lane (`MEDIA_JOBS_SOUND_CONCURRENCY`, default 1), which keeps running while a
  stream records.

### The cache key

```
render_key = sha256("sound.render@1\n" + RENDERER_VERSION + "\n"
                    + canonical(recipe with each src as { id, generation }) + "\n" + format)
```

The generation changes with the source's bytes (content hash, size, a clip's re-cut), so a changed source renders
again. `media_sound_renders` is keyed by `(app_id, owner_subject, render_key, format)`: two people never share one
output object; a second request for the same key joins the running job or gets the finished file (`deduped: true`).

## HTTP

Auth as the jobs API: the app key (with `X-OV-User-Id` the caller acts for one of its users and may quote only what
that user can see), a Network token with the verb (`media.object.read` to read, `media.object.delete` to `DELETE`,
`media.derivative.create` for the rest), or a project token. `X-OV-Subject` names the maker's user subject. A browser
caller from an allowed origin gets every verb in the preflight, `PATCH` included.

**The maker is a Network subject.** A sound made for an app's user is owned by that person's `usr_…` subject, the id
their account's export and erasure name. Without `X-OV-Subject`, the `X-OV-User-Id` is resolved through Network
(`identity.subject.resolve`, the legacy id map) before anything is stored: an app whose user ids Network does not map
(only Live's are) must send `X-OV-Subject` (`400 media.sound.subject_required`), a user with no account cannot make a
sound (`422 media.sound.subject_unknown`), and a lookup that fails is `503 media.sound.identity_unavailable` with
`Retry-After`, never a sound under an app-local owner that no erasure would find. A sound the previous release stored
under the app-local owner (`app:<app>:user:<id>`) still answers its own `Idempotency-Key` for that user: replayed, or
`409` for another body, never made a second time. Every later check of that maker's sources (the status, a download, an
edit, the render's object) asks as the subject the sound is stored under, so their own objects that name them by that
subject alone stay theirs to quote.

| Route | What |
|---|---|
| `POST /api/v2/:app/sounds` | `{ title?, visibility?, recipe }`, `Idempotency-Key` required → `202 { sound, deduped }`. The same key and body → `200` + `Idempotent-Replayed: true`; another body → `409 media.sound.idempotency_conflict`. |
| `GET /api/v2/:app/sounds/:snd` | `{ sound }`: `status` is `rendering`, `ready`, `failed` or `deleted`; `media_id` is the m4a render once ready. A read of an active sound whose playback render is gone starts it again (below). |
| `PATCH /api/v2/:app/sounds/:snd` | `{ title?, visibility?, recipe?, version? }` → `200 { sound, changed }`. A new recipe is a new version and its playback render starts; the same recipe again is no new version (`changed: false`), so a retry is safe. `version` is the head the edit was made from: another edit first → `409 media.sound.version_conflict`. Visibility is capped by the sources, as when it was made. A withdrawn sound → `409 media.sound.withdrawn`. |
| `DELETE /api/v2/:app/sounds/:snd` | `204`, also the second time. Deleted for good, with its renders. |
| `GET /api/v2/:app/sounds/:snd/versions` | `{ versions }`: every recipe with its length, cuts and moments, newest first; `head` marks the one that plays. |
| `GET /api/v2/:app/sounds?made_from=me` | `{ sounds, next_before }`: the sounds that quote the caller's own objects (in any version), not deleted ones, newest first (`limit` up to 100, `before=<snd>`). Each shows only the caller's own moments, never who made it; a private sound's title is `null` unless it is the caller's. |
| `POST /api/v2/:app/sounds/:snd/withdraw` | `{ reason? }` (`not_consented`, `out_of_context` or `other`) → `200 { sound: { id, status } }`. Only the owner of a quoted object may; to anyone else it is `404`. |
| `GET /api/v2/:app/sounds/:snd/download?format=` | `302` to a signed URL when that format is rendered, otherwise `202 { job }`. Every source is checked again first, as at create, and as the sound's own maker: one made private to someone else, hidden or quarantined since answers `404 media.sound.not_found`, cached or not. |
| `GET /s/:snd` | The sound's page (the `url` of the answer): its player, length and cuts, for anyone who may hear it; `404` otherwise. The person signed in to openvibe.media (the `ov_token` cookie) is that person here and on `/s/:snd/audio`, so a maker opens their private sound; a cookie that does not verify is anonymous. |
| `GET /s/:snd/audio` | `302` to a short signed URL of the playback render, rechecked on every read; `404` for anyone who may not hear it; `503` with `Retry-After` while it is being made (again). A render that failed for the sound itself is not made again by a read: `503 media.sound.failed`, no `Retry-After`. Anyone but the maker gets a listener's link (purpose `hear`, naming this sound): `/o/:id` serves it only while this sound and every source are not private and the render is one this sound plays. |

**Who may hear a sound.** A sound is never more visible than its least visible source: it is created at most as
visible as each source (read again with the source rows locked just before the sound is stored, so a source made
private, hidden or deleted meanwhile is seen, or its change waits and then lowers or deletes the sound), and lowering a source lowers every sound that quotes it (raising never raises it). On every
read of `/s/:snd/audio` each source is checked again for that viewer, and any failure answers 404, the same as a
missing id. The maker's own `GET …/sounds/:snd`, `/download` and the render's object (`/api/v2/:app/objects/:id`) ask
again too: once a source is private to someone else or hidden, the sound reads `failed` (`error_code`
`media.object.not_found`, no `media_id`), `/download` and the object answer 404, and nothing is encoded again until it
is shared again. Sandbox tenants have no public URL (`url`/`audio_url` are null) and `/s/` answers 404.

**Deletion.** Deleting any source deletes the renders (trigger 0013) and marks the sound `deleted` (trigger 0055).
Restoring brings both back once every source of the sound is ready again.

**A deleted account.** The account export carries `sounds.json`: the sounds the person made, each with every version's
recipe. When the account is deleted, its sounds go with their renders (as a `DELETE` does), versions and moments; a held
render stays and is counted as held media. Sounds by others that quote the person's objects are theirs: the deleted
sources mark them `deleted`, as above, and stop naming the person as a source's owner. A sound the previous release
stored under an app-local owner (`app:<app>:user:<id>`), with its renders, is the person's too when Network maps that id
to them: it is exported and erased with the rest. A lookup that fails refuses the export or deletion (it is
redelivered), never answers without those sounds.

**Taking a sound back.** The owner of any moment in a sound can withdraw it (`/withdraw`): it stops playing at once,
its renders are deleted (so an address signed before answers 410), and it cannot be edited or downloaded again. The
maker sees `status: withdrawn` and the reason, never who took it back. It is for good: the first withdrawal is kept,
and restoring a source brings back neither the sound nor its renders (their variant rows are removed). The maker's
own `DELETE` works the same way. Asking again (a retry after a lost reply) changes nothing: the files the sound shared
with a twin went the first time, and what the twin made for itself since stays. A render that is running when its sound is deleted or withdrawn, or one of its
sources is made private or hidden, checks again before it saves, and saves no file. A render under a legal hold stays,
as every held object, and so does one whose MP4 is held (deleting it would delete the MP4 too), but is handed out to nobody.
Its render cache rows go with its sound all the same, so a twin of the same edit renders its own on its next read; a
cached render whose own sound is gone (a row an earlier release left) is no cache hit either (`cachedObject`).

**The render through the objects API.** A render, and any copy a job made of one (a remux, a split part: adopt()'s
`derived_from` chain), is read, downloaded and restored only while its sound is active, every source is ready and not
hidden, and the caller may still quote each source; `GET /o/:id` (and its HLS paths) asks the same of the sound's own
maker on every read, so an address signed before a withdrawal or a source made private stops at once, not at its
expiry. Nor does it redirect to a remote (B2/R2) copy of one, whose presigned storage address would keep serving the
recording for its five minutes: those bytes pass through Media, a byte range forwarded. Withdrawing or deleting the
sound deletes the copies with the render, a restore of either answers `404`, and
the jobs API makes no job on a render (`400 media.job.invalid`): its formats come from `/download`.

**A render made again on read.** The same edit by the same maker is one render, so two sounds can share it (and its
job). Deleting or withdrawing one of them deletes that file too, so no address signed for it keeps working; the
other sound's next read (`GET /api/v2/:app/sounds/:snd` or `/s/:snd/audio`, after its access checks) renders it again
under the day's allowance, and `/s/` answers `503` until it is ready. The same holds for a shared job that failed
because its sound went mid-render, and for a source with a new generation. A job that failed for the sound itself
stays `failed` until an edit or a download asks again.

## Limits

| Thing | Limit | Past it |
|---|---|---|
| Rendered audio | 4 h per maker per day; 12 h when every source is their own, counted on every new encode (a retry of a render that is gone too, the same edit encoded again too): each one is a row of the `media_sound_encodes` ledger | `429 media.sound.daily_limit` with `Retry-After` to the next UTC midnight (`/s/` answers `503` with it) |
| Requests | 10 a minute, 200 an hour (as the jobs API) | `429 rate_limited` |
| Active `sound` jobs | 50 per tenant (the queue's cap) | `429 media.job.too_many` |
| Storage | renders count in the namespace quota | the job fails `quota_exceeded` |

All of them are listed in `/limits.json`.
