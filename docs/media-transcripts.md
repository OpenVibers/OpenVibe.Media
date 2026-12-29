# Transcripts API

Every public media object with a transcript can be read through the Media API (plan-media-brain §3):

| Request | Answer |
|---|---|
| `GET /v1/transcripts/:objectId` | JSON: `segments` (`start_ms`, `end_ms`, `text`, `speaker`), `text`, `sound_events` (`start_ms`, `end_ms`, `label`, `confidence`), `duration_ms`, `language` |
| `GET /v1/transcripts/:objectId.vtt` | WebVTT captions (speech cues and `[sound]` descriptions) |
| `GET /v1/transcripts/:objectId.srt` | SubRip captions |
| `GET /v1/audio-events/:objectId` | JSON sound descriptions only: `object_id`, `app_id`, `kind`, `duration_ms`, `language`, `sound_events` (`start_ms`, `end_ms`, `label`, `confidence`) |
| `GET /v1/transcripts/:objectId/translations/:lang` | JSON translated caption track: `object_id`, `app_id`, `kind`, `duration_ms`, `language`, `source_language`, `segments` (`start_ms`, `end_ms`, `text`, optional `source_text`, `speaker`), `text` |
| `GET /v1/transcripts/:objectId/translations/:lang.vtt` | WebVTT captions for the stored translation (`?format=vtt`, `.srt` / `?format=srt` for SubRip) |

`:objectId` is a canonical Media object id (`med_…`). The `/api/v1/transcripts` and `/api/v1/audio-events` aliases work
the same way. `GET /v1/audio-events/:objectId` uses the same access, source rechecks and clip/recording windows as the
transcript document and returns only its `sound_events`. Translations read the stored caption track OpenVibe.AI holds
for that canonical object and target language (AI's `/v1/audio/captions`); `:lang` is an Intl-canonical language tag
such as `es`, `pt-BR` or `zh-Hant-TW` (an invalid tag is `400 input.invalid`), a missing track or inaccessible object
is the same `404 resource.not_found`, and an unavailable or authorization-refusing AI source is `503 transcript.unavailable` (never a missing track). Operational database or sharing-store failures are retryable `503 transcript.unavailable`, never a fabricated 404; 404 is reserved for confirmed missing, withdrawn or stale content. The
response is normalized to the transcript document's milliseconds and target-language `text` (with the original
`source_text` when it differs). Access uses the same canonical object policy, current sharing decision, exact clip or
recording source plan and post-read revalidation as `GET /v1/transcripts/:objectId`, and responses are
`Cache-Control: private, no-store`. A track is served only when its captured source captions (timing and original
wording) exactly match the current authorised source plan, so a pre-trim clip translation or one from a changed joined
recording is suppressed as missing until a fresh track exists; speaker attribution from the stored track is not
verified against the owning app's current source revision and is returned as `null`. Media calls AI with its dedicated caption-read grant
(`ai.run.read` scoped to namespace `media.captions` only), the exact authorised object, and the verified viewer (owner, listed
invitee or delegated service viewer); AI's narrow internal read contract accepts that only for stored translated
captions, never stored audio descriptions or another caller.

- **Where the words come from:** the owning app owns the transcript. For a recording Media asks the owning app's
  transcript source; for a clip cut from that recording the transcript is cut to the clip window in clip time; for a
  joined recording its parts' transcripts are concatenated in recording time.
- **Access:** the same canonical object policy as `/v1/timelines/:objectId` (`media.timeline.read` for service callers,
  a verified person token for private objects and their owner, anonymous for public and unlisted objects), with the
  current sharing decision of the requested item and of every source it reads: the exact `clip_of` source of a clip and
  each joined recording part are checked like playback (`public`/`link` open, `people` to its owner or listed people,
  `private` only to its owner). Access is rechecked after the owning app's transcript is read and before any bytes are
  returned — and the exact source, window and ordered part plan must still match what was fetched — so a private or
  withdrawn item, or one edited during the read, looks exactly like a missing one. The owning app's physical-part
  batch source is called with the caller's forwarded `Authorization` (Live authorizes a private VOD for its owner or
  staff); each returned part must carry the expected immutable Media object id and its segments must lie inside that
  part's duration bounds. Media exposes a side-effect-free generic object-access decision at
  `POST /api/v1/objects/access` (also aliased at `/api/v1/transcripts/access`; up to 200 exact
  `object_id`/`legacy_ref` items, private no-store) for the forwarded viewer's current decision and physical object id;
  it validates object policy and source mapping without requiring a transcript plan, so native uploads work too. A
  service token asks as a person only with the explicit `X-OV-Viewer-Subject` delegation header, and both the service
  token's capability + namespace scope and the viewer's current Media access must allow the exact object.
  `GET /v1/transcripts/:objectId` keeps that same verified viewer context on the private service path. AI uses the
  generic object-access decision for screenshots, frames and transcription alike.
- **Unavailable source:** `503` with problem code `transcript.unavailable`; a missing or unreadable object is `404
  resource.not_found`. The stored translation answer is bounded at 4 MiB and 10000 segments, so an oversized AI response
  is an unavailable source rather than a full read or segment iteration. Responses carry `Cache-Control: private, no-store`.
- **Disable:** set `MEDIA_TRANSCRIPT_API_ENABLED=0`; restore-drill instances never mount the routes.

## Durable transcript indexing (media brain §4, item 169)

Search holds exactly the transcripts anyone can read **without a link**. A successful **anonymous** transcript
read (`GET /v1/transcripts/:objectId`, `.vtt`, `.srt` or `?format=`) whose every part is shared with Everyone
sends one plain-text Search document through Media's `media.index_document.upserted` event (`owner: "media"`,
`type: "transcript"`, `id: <objectId>`, `visibility: "public"`, `canonical_url:
<publicUrl>/api/v1/transcripts/<objectId>`, title `Transcript (<lang>)`, summary ≤400 chars, body ≤40,000
chars, facets `{ app, duration_seconds }`, `language` when a valid BCP 47 tag, `publication_state:
"published"`, `indexability.decision: "index"`) so OpenVibe.Search keeps the words after the source transcript
goes away. Signed-in and service reads never index, and the transcript response never fails because indexing did.

Public means the narrowest audience of the read is `public`: the requested object's visibility, its VOD/clip
share row (else its column), every source part's row and object, and a clip's recording source
(`service.get`'s non-enumerable `audience`; the JSON answer is unchanged). A **link-only** (unlisted) transcript
answers anonymous readers that have the link but is never sent; `people`, private, hidden, sandbox and deleted
ones are refused before that. Right before each send, under the push row's lock, Media asks again
(`service.indexAudience`, the current anonymous decision without reading words); a failed recheck sends nothing.
When the read's words differ from what Search holds, the words sent are read again under that lock as an
anonymous reader gets them now (`service.get`): a read that began before a correction and finished after it
cannot send the superseded words as a newer revision. If that recheck finds the transcript refused to anonymous
readers (made private, people, hidden or deleted while the read's indexing waited), the read answers 404 without
the words it captured, the same as a missing transcript, and a document Search held is tombstoned. A source or
access check that fails under the lock sends nothing and is not a refusal.

The refusal does not depend on indexing: whatever the indexer did (sent, unchanged, off, nothing held to
retract, failed), the route asks the current anonymous decision (`service.indexAudience`) once more right before
the words go out. `none` (refused) or `people` (a people-only share never admits an anonymous reader) is a 404;
`link`, `public` and the conservative index-only `private` of a private column under an intentional link share
answer the words (that one is still never sent to Search); a lookup that fails is a 503 without the words,
neither a refusal nor a permission. `private` is only ever that classification of a readable item: a source
confirmed gone since the plan was authorised (the legacy row, a part's VOD row or object, a clip's recording
source missing, remapped, deleted, hidden or quarantined) is `none`, a refusal, never a readable `private`.

A transcript Search holds that stops being public (made link-only, people or private, hidden, deleted, a
source withdrawn) gets a `media.index_document.deleted` tombstone (`{ type: "transcript", id, revision }`):
on its next anonymous read (a 404, or a link-only answer), after every object visibility change or deletion
(`events.recordObjectChanges` schedules a sweep), and every 10 minutes (the sweep rechecks each held transcript;
`MEDIA_TRANSCRIPT_INDEX=off` stops the sweep). A recheck that fails is never taken as gone.

`transcript_index_pushes` (migration `0064_transcript_index_pushes.sql`) keeps each object's content hash
(excluding the read timestamp), monotonic revision and whether the last send was a tombstone. The revision is
computed inside the transaction that holds the row (a placeholder row is created first for a new object), so
two reads at once send one document; an unchanged transcript sends nothing, a changed one or one public again
after a tombstone bumps the revision once, and a refused outbox record leaves no push row. Off when Media's
events outbox is off (`/events` disabled), so no document is sent outside the normal relay.
