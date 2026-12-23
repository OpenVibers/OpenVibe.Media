# Frames

Media rebuilds frames on demand for any completed video object — a Live VOD, a clip, or an uploaded/native video —
instead of pre-sampling every stream. A frame is addressed by its elapsed object millisecond and follows the
same current access, source policy, generation and revocation rules as playback.

| Request | Answer |
| --- | --- |
| `GET /v1/frames/:objectId?at_ms=N[&format=webp\|jpeg\|avif]` | `media.frames-at-result@1`: the requested `at_ms` and the rebuilt frame's metadata (`frame.width`, `frame.height`, `frame.mime`, generation-bound `frame.url`, `frame.score`, `frame.reasons`, `frame.source`) |
| `GET /v1/frames/:objectId/image?at_ms=N[&format=webp\|jpeg\|avif][&crop=x,y,w,h][&w=160..1920]` | The frame bytes: WebP quality 72 by default, JPEG quality 82, or AVIF quality 50, at most 640 px on the longest edge, or the `w` you ask for (see Crops below) |
| `POST /v1/frames/:objectId/batch` with `{ times_ms, crop?, width?, format? }` | `media.frames-batch-result@1`: up to 60 frames at the times you choose, with one crop and width, from the same cache, inside the strip's 15 s budget |
| `POST /v1/frames/:objectId/keep` with `{ at_ms, crop?, width? }` | `media.frame-kept@1`: the frame as a real image object you can place in a `figure` block (owner only) |
| `GET /v1/frames/:objectId/strip?from_ms=N&to_ms=M[&limit=K]` | `media.frames-strip-result@1`: deterministic thinned rebuilt frames in the half-open elapsed window (5 s baseline cadence, default 30 / max 60 frames, at most four hours) as `frames` preview metadata |
| `GET /v1/frames/:objectId/assets/:leaf` | Cached same-object frame bytes for an authorized object and current source generation |
| `POST /v1/frames/:objectId/search` with `{ from_ms, to_ms, query, limit?, cursor? }` | `media.frames-search-result@1`: marker-evidence search (`timeline-markers@1`, partial coverage) with rebuilt frame metadata for each match and an access-bound cursor ([docs/frame-search.md](frame-search.md)) |

`at_ms` is a required nonnegative safe integer; `format` is `webp`, `jpeg`/`jpg` or `avif`. Invalid arguments
answer `400 frames.invalid_request`; an out-of-range or undecodable moment answers `404 frames.not_available`; a
missing source answers `410 frames.vod_gone` unless the exact retained cached frame still exists (the durable index keeps built elapsed times addressable after source removal/restart); a full rebuild queue
answers `429 frames.busy` with `Retry-After`. Responses are `private, no-store`.

Every metadata, image, strip and asset read rechecks current object access and the current source generation. Assets
carry an opaque generation-bound leaf; a changed source invalidates links from the old generation. These cold routes
serve completed video objects only: active live timeline recordings return the internal `active` fallthrough, but no
live timeline frame handler is mounted after them, and live DVR asset leaves (`[fs]-<40 hex>.webp`) are likewise not
answered; live hover previews are not available on these routes yet. The cache is bounded in memory, disk size and
disk entry count, prunes oldest entries first, and coalesces duplicate rebuild probes; there is no durable
pre-sampling job. Every ten minutes the service erases the cached frames, variants and retained index of each object
that is deleted, has no row, or sits under the wrong tenant; a restored object rebuilds its frames on demand.

## Crops, widths and batches

`crop` is four fractions of the picture, left, top, width and height, each from 0 to 1 with at most 4 decimals
(`crop=0.62,0.05,0.36,0.30` in a query, `{ "x": 0.62, "y": 0.05, "w": 0.36, "h": 0.30 }` in a body); the crop must stay
inside the picture. `w` (`width` in a body) is the longest edge, 160 to 1920 px. Pixels are never upscaled: the edge is
the smaller of what you ask for and the crop's real pixels. With neither, the frame is today's 640 px default. The crop
and width are part of every cache key and of the asset leaf hash, so each shape has its own cached asset, and a repeat
read is served from the cache. The metadata route and `media.frame.at` describe frames of at most 640 px (the
`media.frames-at-result@1` limit); larger frames come from `/image` and `/batch`.

```http
POST /v1/frames/med_01JFA…/batch
{ "times_ms": [812300, 815000, 819900], "crop": { "x": 0.62, "y": 0.05, "w": 0.36, "h": 0.30 }, "width": 640, "format": "webp" }
```
```json
{ "schema": "media.frames-batch-result@1", "object_id": "med_01JFA…",
  "frames": [ { "at_ms": 812300, "actual_ms": 812300, "width": 640, "height": 300, "mime": "image/webp", "cached": false,
                "url": "/v1/frames/med_01JFA…/assets/f3a9c…-8e1….webp" } ],
  "missing_ms": [], "budget_ms_used": 2140 }
```

A batch takes 1 to 60 times (61 is `400 frames.invalid_request`); repeated times are answered once, in time order.
A time with no picture (past the end, or not 0 on a still image) is listed in `missing_ms`; when no time has one the
answer is `404 frames.not_available`, and a batch that cannot finish inside 15 s is `503 frames.unavailable`.
`actual_ms` is the requested time: the decoder returns the first picture at or after it. `cached` says the frame came
from the in-memory cache. A batch is a read with the same access rules as `/strip`: anonymous callers see public and
unlisted objects, private objects answer 404 to anyone but their owner.

**Keep a frame.** `POST /:objectId/keep` needs a verified owner (a Network user token for the owner, or the owning
app's service token with `media.derivative.create` and `media.object.upload`); without a token it is `401
token.invalid`, and anyone who is not the owner gets `404`, also on public objects. It stores the frame as a JPEG
`asset` object: private, in the source's tenant and namespace, owned like the source, with a `derived_from`
relationship and a variant row, so it is deleted with its source (migration `0013`) and restored with it. It counts
against the storage quota (`413 media.quota.exceeded`). Keeping the same time and shape again answers `200` with the
object already kept; a new one answers `201`. The source is read again under its row lock in the transaction that
writes the kept frame: a source deleted, hidden by review or given to another owner while the keep waited answers `404`
and keeps nothing.

```json
{ "schema": "media.frame-kept@1", "object_id": "med_01JFB…", "source_id": "med_01JFA…", "at_ms": 812300,
  "width": 640, "height": 300, "mime": "image/jpeg", "created": true }
```

The SDK's deployed frame surface is `sdk.frames(objectId).at()`, `.strip()` and `.search()` (the routes above),
documented in `docs/on-demand-frames.md` and `docs/frame-search.md`. The Media MCP server also exposes read-only
`media.frame.at` (with an optional `crop` and a `width` up to 640), `media.frame.strip`, `media.frame.search` and
`media.frame.batch` (up to 60 times, one `crop`, `width` up to 1920) tools for completed broadcasts and other completed
Media video/still objects owned by the caller, with the same access and active-recording rules as these cold routes. Describe-this-frame, activity scores, CLIP visual search and scene
webhooks are not deployed, so clients should not build against them. The wire details, failure outcomes and cache limits for the
current on-demand route live in those pages; this page is the cross-media overview for agents and API users.
