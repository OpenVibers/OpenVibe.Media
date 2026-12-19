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
is the same `404 resource.not_found`, and an unavailable or authorization-refusing AI source is `503 transcript.unavailable` (never a missing track). The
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
  resource.not_found`. Responses carry `Cache-Control: private, no-store`.
- **Disable:** set `MEDIA_TRANSCRIPT_API_ENABLED=0`; restore-drill instances never mount the routes.

## Benchmarking speech engines and transcript serving (plan-media-brain item 161)

The speech engines that produce the transcripts Media serves belong to the owning app and
OpenVibe.AI; their benchmark harness and record are in OpenVibe.AI `docs/speech-benchmark.md`
(`POST /v1/audio/transcriptions`, batch and live modes: word error rate, latency, cost per audio
hour and availability, from the run's own numbers only). This page records Media's half: what
the transcript pipeline returns for authorised objects and what it costs to serve.

`server/transcripts/benchmark.js` measures a transcript document and its serialized forms
without inventing a number when a read fails:

| Measure | How it is computed | When absent |
|---|---|---|
| Availability | successful reads / objects requested | `null` with no objects; a refused read is counted with its status, never replaced by an empty transcript |
| Latency | p50 / p95 of the `GET /v1/transcripts/:objectId` read | `null` with no success |
| Words | normalized words in the document (`text` or segments) | 0 only for a document that really has none |
| Speech share | summed speech segment time / `duration_ms`, capped at 1 | `null` without a duration |
| Representation bytes | JSON, WebVTT and SubRip byte sizes of the same document | VTT/SRT `null` when not requested |

Bounds: at most 20 objects per run, 32 MB per representation, every list bounded. A benchmark run
uses real authorised objects across kinds and languages (uploads, clips, joined recordings) and
records the returned JSON unchanged. The recorded numbers from the harness self-check are kept
alongside OpenVibe.AI's record; no production object list or private transcript content is stored
in the record.
