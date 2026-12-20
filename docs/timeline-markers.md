# Timeline markers

A Media timeline snapshot (`GET /v1/timelines/:objectId`, `media.timeline@1`) carries two kinds of markers in one
time-ordered `markers` array:

- `restart` markers derived from verified capture epochs (existing behavior).
- Stored creator/service markers (`highlight`, `chapter`) in `media_timeline_markers`.

Stored markers are written through the same named-object authority as timeline clips (`media.timeline.clip.create`
for a service token in the object's namespace, or a verified owner session), and every write bumps the object's
timeline `revision` so consumers reconcile with an authorized read:

| Request | Answer |
| --- | --- |
| `PUT /v1/timelines/:objectId/markers/:markerId` with `{ at_ms, kind }` | 201 on create, 200 on update: `{ marker, created, revision }` |
| `DELETE /v1/timelines/:objectId/markers/:markerId` | 200: `{ marker_id, removed, revision }` (deleting a missing marker is idempotent) |

`:markerId` matches `[A-Za-z0-9][A-Za-z0-9_-]{0,127}`; `at_ms` is a nonnegative safe integer offset in the object's
elapsed timeline; `kind` is `highlight`, `chapter` or `restart`. Both `/v1/timelines` and `/api/v1/timelines` are
served. Writes are private/no-store, denied and missing objects answer alike, and marker bodies are validated before
storage. A stored marker with the same id as a derived marker replaces it in the snapshot.

Each committed marker write also queues the internal `media.timeline.marker@1` invalidation event in the same
transaction (subject = the canonical Media object, payload `{ object_id, revision, operation, marker }`). Committed
range changes (new timeline parts, calibration, or a changed availability signature) queue internal
`media.timeline.range@1` with `{ object_id, revision, snapshot_at, live_edge_at, live_edge_ms }`; the edge is the
snapshot's verified playable edge and is reported as null when the transaction cannot verify the bytes. Both the
snapshot and clip-window paths bind that edge to the timeline revision they observed, reloading a late stale view
rather than publishing it under a newer revision. Events carry no signed
URLs, storage paths or user data; consumers reconcile through an authorized timeline snapshot and deduplicate by
envelope event ID. Sandbox tenants and an unconfigured outbox emit nothing.

## All-media recap reel (media brain §2.4, item 167)

`GET /v1/timelines/:objectId/recap?max_ms=&span_ms=&limit=` (also `/api/v1/timelines`) turns the authorized
timeline snapshot's stored markers into a bounded "while you were away" reel for any Media object — no new
tracking and no invented moments:

- `max_ms`: total reel budget, 1000..300000, default 30000 (the 30-second reel).
- `span_ms`: how much each pick plays from its marker, 1000..60000, default 5000.
- `limit`: 1..12 picks, default 6.

Picks prefer `highlight` markers, then `chapter`, then `restart`; each pick runs from the marker's `at_ms` for
`span_ms`, clipped to the object's known duration and the remaining budget (no pick under 1 s, so markers with
less than a second of media left are not eligible). The answer is chronological:
`{ object_id, revision, duration_ms, max_ms, span_ms, picks: [{ marker_id, kind, from_ms, to_ms, duration_ms }],
total_ms, markers, truncated }`; with no usable marker it answers `picks: []`, `reason: "no_markers"`.
Malformed query values answer 400 `timeline.invalid_query`; access/refusals follow the snapshot (404/401/503),
private/no-store, anonymous gets `Access-Control-Allow-Origin: *`. (Timeline CORS preflight for `/recap` is left to open PR #737's `preflight.js`, which this PR does not edit.) Live's per-channel daily reels remain in OpenVibe.Live (#1581); this is the
per-object recap for every media type.
