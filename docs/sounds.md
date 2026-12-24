# Sounds: renders from ranges

A **sound** is a short recipe over moments of Media objects: "these three moments, crossfade, make it as loud as a
podcast". Media keeps the recipe, renders it on request and caches the file, so the same edit is never encoded twice
and nothing is destroyed: the sources are only read.

Code: `server/sounds/recipe.js` (validate, arithmetic, cache key), `server/sounds/render.js` (recipe → one ffmpeg
graph), `server/jobs/sound-render.js` (job `sound.render`), `server/sounds/routes.js` (HTTP), `migrations/0055_sounds.sql`, `migrations/0056_sound_render_mark.sql`.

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
  on, never handed out as a presigned remote URL that would outlive that check. The S3 surface never lists or
  serves a render (an access key reads by namespace alone). Nothing is made from it: it is no source of an MP4 copy, a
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
  no `render_of_sound`; `sounds/schema.js`) the object, job and S3 reads still answer, and a render is known by its
  metadata there.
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

Every path that may start a render (create, download, a status read, a listener's read) takes the maker's lock before
the render's cache row, so two of them retrying the same failed render cannot deadlock.

Auth as the jobs API: the app key (with `X-OV-User-Id` the caller acts for one of its users and may quote only what
that user can see), a Network token with the verb, or a project token. `X-OV-Subject` names the maker's user subject.

**The maker is a Network subject.** A sound made for an app's user is owned by that person's `usr_…` subject, the id
their account's export and erasure name. Without `X-OV-Subject`, the `X-OV-User-Id` is resolved through Network
(`identity.subject.resolve`, the legacy id map) before anything is stored: an app whose user ids Network does not map
(only Live's are) must send `X-OV-Subject` (`400 media.sound.subject_required`), a user with no account cannot make a
sound (`422 media.sound.subject_unknown`), and a lookup that fails is `503 media.sound.identity_unavailable` with
`Retry-After`, never a sound under an app-local owner that no erasure would find.

| Route | What |
|---|---|
| `POST /api/v2/:app/sounds` | `{ title?, visibility?, recipe }`, `Idempotency-Key` required → `202 { sound, deduped }`. The same key and body → `200` + `Idempotent-Replayed: true`; another body → `409 media.sound.idempotency_conflict`. |
| `GET /api/v2/:app/sounds/:snd` | `{ sound }`: `status` is `rendering`, `ready`, `failed` or `deleted`; `media_id` is the m4a render once ready. A source re-cut or given new bytes since is a new render key: this read starts its render (charged to the maker), so `rendering` names the job that makes it; when it cannot start (the day used up, a full queue) the status is `failed` with that `error_code`. A source hidden, quarantined or held for review starts nothing (nobody could hear it): `failed`, `media.sound.source_unavailable`. A queued render whose source is quarantined before it runs fails with the same code. |
| `GET /api/v2/:app/sounds/:snd/download?format=` | `302` to a signed URL when that format is rendered, otherwise `202 { job }`. Every source is checked again first, as at create: one made private to someone else, hidden or quarantined since answers `404 media.sound.not_found`, cached or not. |
| `GET /s/:snd` | The sound's page (the `url` of the answer): its player, length and cuts, for anyone who may hear it; `404` otherwise. The person signed in to openvibe.media (the `ov_token` cookie) is that person here and on `/s/:snd/audio`, so a maker opens their private sound; a cookie that does not verify is anonymous. |
| `GET /s/:snd/audio` | `302` to a short signed URL of the playback render, rechecked on every read; `404` for anyone who may not hear it. With no render of the sound as it is now (a source re-cut since) it starts one, charged to the maker, and answers `503` + `Retry-After` while it is made; a render that failed is not started again from here (`503 media.sound.failed`, no `Retry-After`). |

**Who may hear a sound.** A sound is never more visible than its least visible source: it is created at most as
visible as each source (read again with the source rows locked just before the sound is stored, so a source made
private, hidden or deleted meanwhile is seen, or its change waits and then lowers or deletes the sound), and lowering a source lowers every sound that quotes it (raising never raises it). On every
read of `/s/:snd/audio` each source is checked again for that viewer, and any failure answers 404, the same as a
missing id. Sandbox tenants have no public URL (`url`/`audio_url` are null) and `/s/` answers 404.

**Deletion.** Deleting any source deletes the renders (trigger 0013) and marks the sound `deleted` (trigger 0055).
Restoring brings both back once every source of the sound is ready again.

**Account data.** A person's export carries `sounds.json` (their sounds, each with its versions' recipes; the renders
are in `objects.json`). Deleting the account removes their sounds with versions, inputs and render cache rows (a render
under a hold is kept and counted), and other people's sounds stop naming them as a source's owner. A render that
finishes after its sound is gone keeps no object and no file; the sounds go before the person's objects are listed, so a
render that finished just before is erased with them.

## Limits

| Thing | Limit | Past it |
|---|---|---|
| Rendered audio | 4 h per maker per day; 12 h when every source is their own, counted under the maker's lock on every path that starts a render (two requests at once do not both pass). Every render job started counts, also one asked for again after its job failed or was cancelled; a cached render or a running job that answers costs nothing | `429 media.sound.daily_limit` with `Retry-After` to the next UTC midnight |
| Requests | 10 a minute, 200 an hour (as the jobs API) | `429 rate_limited` |
| Active `sound` jobs | 50 per tenant (the queue's cap) | `429 media.job.too_many` |
| Storage | renders count in the namespace quota | the job fails `quota_exceeded` |

All of them are listed in `/limits.json`.
