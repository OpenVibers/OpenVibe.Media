# Frame search

`POST /v1/frames/:objectId/search` searches one completed Media video object's retained timeline-marker evidence
in a half-open elapsed window and returns the rebuilt frame at each matching marker. It implements the
`media.frames.search` capability (`media.frames-search-request@1` / `media.frames-search-result@1`) and is what
`sdk.frames(objectId).search({ query, from_ms, to_ms, limit, cursor })` calls.

The local index model is `timeline-markers@1`: stored creator/service markers (`highlight`, `chapter`, `restart`)
from `media_timeline_markers`, matched by lower-cased Unicode letter/number tokens from the marker id and kind.
Each marker's id and kind tokens are compared against the query tokens; `similarity` is the fraction of query tokens
matched (0 to 1). Matches are ordered by similarity descending, then elapsed time ascending, then marker id.
Because this index covers marker evidence only, `coverage` is `partial` (and `none` when the object has no timeline
head yet); a missing match is never proof that no frame shows what the query describes.

| Field | Meaning |
| --- | --- |
| `from_ms`, `to_ms` | Increasing nonnegative safe integers; window at most 24 hours; half-open `[from_ms, to_ms)` |
| `query` | 1 to 400 Unicode code points; kept in the JSON body, never in the URL |
| `limit` | Optional integer 1 to 30 (default 10) |
| `cursor` | Optional opaque cursor from a previous answer's `next_cursor`, bound to object, window, query and timeline revision |
| `index_model` | `timeline-markers@1` |
| `index_revision` | `tl_<timeline revision>`, changing when a marker write bumps the timeline revision |
| `coverage` | `partial` for a served marker index; `none` when there is no timeline head |
| `matches` | Up to `limit` `{ frame, similarity }` entries; `frame` follows `media.frame.v1.json` and its asset URL is access-checked on every fetch |
| `next_cursor` | Opaque cursor for the next page, or `null` |

The timeline revision and marker rows are read from one consistent snapshot (the head row is locked `FOR SHARE`
while the markers are read), and a cursor embeds that revision: after a marker write changes the index revision, an
older cursor answers `400 frames.invalid_request` before any marker query runs, instead of repeating or shifting
rows. Each page bounds successful frames (`limit`), frame attempts (at most 60, including markers with no decodable
picture) and elapsed work (15 s, returning `503 frames.unavailable` when exceeded; a timed-out search removes its
queued rebuild before it can start later). The marker query itself is bounded independently of the window size: an
index-ordered query reads at most 1,001 markers (`SEARCH_MAX_MARKERS` = 1,000 plus a probe row, no `OFFSET`), and the
bounded candidate set is scored and sorted with the original case folding and ID tie order; a marker window with more
than 1,000 markers answers `503 frames.unavailable` asking the caller to narrow `from_ms`/`to_ms` rather than scanning
or sorting the full window. Emitted frames are built against one source generation and pinned
until the response finishes, then rechecked for current access, generation and asset existence before `next_cursor`
is issued.

The route rechecks current canonical object access and clip/recording source policy like every other frame route;
private objects answer `404 resource.not_found` anonymously and are searchable by their verified owner. Active live
recordings return the internal `active` fallthrough to the live timeline handler after authorization. Markers whose
elapsed time has no decodable picture (for example outside the playable duration) are skipped without failing the
page. Invalid bodies, fields, bounds, query lengths, limits, cursors or extra fields answer
`400 frames.invalid_request`. Responses are `private, no-store`, with `Access-Control-Allow-Origin: *` for anonymous
public searches. Both `/v1/frames/:objectId/search` and `/api/v1/frames/:objectId/search` answer a route-scoped
`OPTIONS` preflight (`204`, `Allow: OPTIONS, POST`, allowed `Authorization`/`Content-Type` headers). Anonymous public
callers also receive `Access-Control-Allow-Origin: *` on stale-cursor 400 and retryable 429/503 responses; private
denials stay without CORS headers.

The marker index is the first local evidence index behind the typed frame-search contract; visual/CLIP frame search
and scene webhooks are not deployed yet, so clients should treat `coverage: "partial"` as sparse marker evidence.
