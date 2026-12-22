# Frames

Media rebuilds frames on demand for any completed video object — a Live VOD, a clip, or an uploaded/native video —
instead of pre-sampling every stream. A frame is addressed by its elapsed object millisecond and follows the
same current access, source policy, generation and revocation rules as playback.

| Request | Answer |
| --- | --- |
| `GET /v1/frames/:objectId?at_ms=N[&format=webp\|jpeg\|avif]` | `media.frames-at-result@1`: the requested `at_ms` and the rebuilt frame's metadata (`frame.width`, `frame.height`, `frame.mime`, generation-bound `frame.url`, `frame.score`, `frame.reasons`, `frame.source`) |
| `GET /v1/frames/:objectId/image?at_ms=N[&format=webp\|jpeg\|avif]` | The frame bytes: WebP quality 72 by default, JPEG quality 82, or AVIF quality 50, at most 640 px on the longest edge |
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

The SDK's deployed frame surface is `sdk.frames(objectId).at()`, `.strip()` and `.search()` (the routes above),
documented in `docs/on-demand-frames.md` and `docs/frame-search.md`. The Media MCP server also exposes read-only
`media.frame.at`, `media.frame.strip` and `media.frame.search` tools for completed broadcasts and other completed
Media video/still objects owned by the caller, with the same access and active-recording rules as these cold routes. Describe-this-frame, activity scores, CLIP visual search and scene
webhooks are not deployed, so clients should not build against them. The wire details, failure outcomes and cache limits for the
current on-demand route live in those pages; this page is the cross-media overview for agents and API users.
