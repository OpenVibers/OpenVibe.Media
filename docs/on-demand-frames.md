# On-demand frames

Every completed Media video object (a Live VOD, a clip or an uploaded/native video) can rebuild a frame at an
elapsed object timestamp without pre-sampling the whole video. Eligible raster still images (PNG, JPEG, WebP, AVIF,
GIF, BMP, TIFF) use the same pipeline with one sample at elapsed `0` and no fabricated duration; any other `at_ms` is
`404 frames.not_available`, and a strip includes that sample only when its half-open window starts at `0`. SVG and
audio-only objects offer no frame:

| Request | Answer |
| --- | --- |
| `GET /v1/frames/:objectId?at_ms=N[&format=webp\|jpeg\|avif]` | 200 JSON `media.frames-at-result@1`: the requested elapsed `at_ms` and the actual rebuilt `frame` |
| `GET /v1/frames/:objectId/image?at_ms=N[&format=webp\|jpeg\|avif]` | 200 image bytes: `image/webp` (default, quality 72), `image/jpeg` (quality 82) or `image/avif` (quality 50), at most 640 px on the longest edge |
| `GET /v1/frames/:objectId/strip?from_ms=N&to_ms=M[&limit=K]` | 200 JSON `media.frames-strip-result@1`: deterministic thinned rebuilt frames in the half-open elapsed window (5 s baseline cadence, default 30 / max 60, at most four hours) as `frames` preview metadata |
| `GET /v1/frames/:objectId/assets/:leaf` | 200 image bytes (`.webp`, `.jpg` or `.avif`) for an authorized same-object cached frame |

`at_ms` is a required nonnegative integer elapsed offset (a wall-clock or fractional value is `400
frames.invalid_request`; `format` must be `webp`, `jpeg`/`jpg` or `avif`, otherwise 400 `frames.invalid_request`). The
frame is extracted from the object's current source with FFmpeg at that timestamp and
encoded with sharp; out-of-range times, audio-only sources and frames that cannot be decoded answer 404
`frames.not_available`. A still image's one sample is metadata-valid with source `sampled` and reason `base`; its
metadata, image bytes and strip reuse the same access, format, generation and retention rules as video frames. An
authorized object whose backing source is gone answers 410 `frames.vod_gone` unless the retained cached asset still
exists; a durable per-object index of built frames keeps an exact previously cached elapsed time and format addressable
on the metadata and image routes after the source disappears or the service restarts, while an uncached time is 410.

Strips validate `from_ms` and `to_ms` as increasing safe integers inside a window of at most four hours, with the
optional `limit` between 1 and 60 (default 30); malformed or out-of-range windows are 400 `frames.invalid_request`,
and a window with no sample inside the playable duration is 404 `frames.not_available`. Frames are sampled from
`from_ms` at the deterministic 5 s baseline spacing (widened only when needed to stay within `limit`), bounded by the
video stream's own duration (not a longer audio/container duration), cached per object/time/source generation, and
returned as `recent` asset entries with the same `frame_url_template`. The probe and rebuilds share one bounded
worker slot and total work deadline; a later timestamp with no decodable picture (for example a video shorter than
its audio track, or a successful seek past the last picture when no stream duration tag exists) keeps the already
valid prefix, while failed work such as a timeout returns 503 rather than a partial `ready` strip. With
`MEDIA_FRAMES_STRIP_PENDING=1` (off by default) the HTTP strip route answers a strip that runs out of its budget
with `202`, `Retry-After: 2` and `private, no-store` instead: the frames it finished as a `ready` strip whose `to_ms`
is cut to the first sample not built yet (after the same access, source and recording recheck as a full strip), or
`frames: { "status": "pending" }` with no URL when none finished or the strip never left the queue. A retry
reuses the finished frames from the cache and answers `200` once the whole window is built. A quick ffmpeg failure
stays 503, and the MCP strip tool keeps the 503. Shared probe and
rebuild waits are bounded by the caller's deadline, and a queue wait cannot outlive the strip budget. An all-warm
strip and warm single frames are served before queueing and never wait behind cold rebuilds or receive 429. The
emitted strip batch is pinned against disk-cache pruning until the response finishes, and before `ready` the route
rechecks that the recording has not reopened and that every advertised asset still exists. A cached in-memory
frame is reused only while its disk asset still exists (otherwise it is rebuilt). Authorization runs before
active-state decisions. These cold routes serve completed video objects only: active live timeline recordings return
the internal `active` fallthrough, but no live timeline frame handler is mounted after them, so active metadata,
image, strip and asset reads stay unavailable; live DVR asset leaves (`[fs]-<40 hex>.webp`) are likewise not answered
and live hover previews are not available on these routes yet. Access uses the canonical Media object policy and the
same source policy as playback: private objects stay with their owner/list, clips inherit their exact `clip_of`
source, and joined recordings check every part. Every metadata, image and asset read rechecks current access; denied
and missing objects answer alike. Assets carry an opaque generation-bound leaf (`f<12 hex>-<32 hex>.webp`): a source
change invalidates old generation links, and a source that disappears keeps only already-retained cached frames.
Responses are `private, no-store`.

Each request format is encoded and cached as its own variant (WebP by default; JPEG and AVIF where a reader needs
them) with the same access, source-generation and revocation rechecks. Frames are cached on disk under
`OBJECTS_PATH/.frames/<app>/<object>/` with a bounded `.frames-index.json` mapping built elapsed times and formats to
their retained leaves/dimensions (a source that is present always wins and rebuilds under its current generation), and
coalesced before probing, with a bounded
in-memory probe cache, bounded concurrent rebuild workers/queue (429 `frames.busy` with Retry-After when full),
bounded memory entries/bytes and bounded disk entries/bytes (oldest frames pruned first). Slow rebuilds and retained
asset reads recheck current access and the current source generation before returning. There is no durable
pre-sampling job. A removed object keeps no frames: every ten minutes `sweepRemoved()` deletes
`OBJECTS_PATH/.frames/<app>/<object>/` when the object is deleted, has no row, or belongs to another tenant (a
failed lookup deletes nothing), and a restored object rebuilds its frames from its source on demand. Each erase rechecks
the object's current row under its row lock, so a restore that lands first keeps its last usable frames; the erase
fences frame work still pending for that object, so a retired result never recreates the cache; and one object whose
erase fails is counted and retried by the next sweep without holding up the others.

Pending work is told apart from finished work when `MEDIA_FRAMES_PENDING_AFTER_MS` is above 0 (off by default; it
must be shorter than the 30 s work deadline to take effect). Then a metadata or image read waits at most that long for
a cold rebuild; if the rebuild is still queued or running, the answer is `202` JSON `{ object_id, at_ms, status:
"pending", code: "frames.pending", detail, retry_after_s }` with `Retry-After` and `private, no-store`, never a frame
URL or bytes. The rebuild goes on under its own deadline, worker slot and removal fence; a retry joins that same
build, and once it ends the next read is a normal 200 from the cache. Only an authorized, non-active object can be
pending: denied and missing objects stay 404, and access and open state are checked again right before a pending
answer, so an object made private, deleted or reopened as a recording during the wait is never answered 202. A build
that fails still answers its error (for example 503 `frames.unavailable`) to the next read. This wait covers only these
two single-frame HTTP routes: strips keep their single work budget (and answer pending only under
`MEDIA_FRAMES_STRIP_PENDING`, above), and search and the MCP frame tools wait as before.

The deployed SDK surface is `sdk.frames(objectId).at()`, `.strip()` and `.search()`; search calls the mounted
`POST /v1/frames/:objectId/search` route documented in `docs/frame-search.md`. The Media MCP server exposes read-only
`media.frame.at`, `media.frame.strip` and `media.frame.search` tools for completed broadcasts. Describe-this-frame,
activity scores and CLIP visual search are not deployed yet.
