# Frames

Media rebuilds frames on demand for any completed video object — a Live VOD, a clip, or an uploaded/native video —
instead of pre-sampling every stream. A frame is addressed by its elapsed object millisecond and follows the
same current access, source policy, generation and revocation rules as playback.

| Request | Answer |
| --- | --- |
| `GET /v1/frames/:objectId?at_ms=N[&format=webp\|jpeg\|avif]` | `media.frames-at-result@1`: the requested `at_ms` and the rebuilt frame's metadata (`frame.width`, `frame.height`, `frame.mime`, generation-bound `frame.url`, `frame.score`, `frame.reasons`, `frame.source`) |
| `GET /v1/frames/:objectId/image?at_ms=N[&format=webp\|jpeg\|avif]` | The frame bytes: WebP quality 72 by default, JPEG quality 82, or AVIF quality 50, at most 640 px on the longest edge |
| `GET /v1/frames/:objectId/assets/:leaf` | Cached same-object frame bytes for an authorized object and current source generation |

`at_ms` is a required nonnegative safe integer; `format` is `webp`, `jpeg`/`jpg` or `avif`. Invalid arguments
answer `400 frames.invalid_request`; an out-of-range or undecodable moment answers `404 frames.not_available`; a
missing source answers `410 frames.vod_gone` unless the retained cached frame still exists; a full rebuild queue
answers `429 frames.busy` with `Retry-After`. Responses are `private, no-store`.

Every metadata, image and asset read rechecks current object access and the current source generation. Assets carry
an opaque generation-bound leaf; a changed source invalidates links from the old generation. Active live timeline
recordings and live DVR asset leaves are served by the timeline frame route instead, so hover previews keep working.
The cache is bounded in memory, disk size and disk entry count, prunes oldest entries first, and coalesces duplicate
rebuild probes; there is no durable pre-sampling job.

The SDK exposes the same surface as `sdk.frames(objectId)` (`at`, `strip`, `search`), and the client, types and
behavior for the deployed route are documented in `docs/on-demand-frames.md`. The wire details, failure outcomes and
cache limits for the current on-demand route live there; this page is the cross-media overview for agents and API
users.
