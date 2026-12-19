# Timeline signal tracks

`GET /v1/timelines/:objectId/signals` (also `/api/v1/timelines/:objectId/signals`) returns chart-sized buckets for
the authorized object's cheap signals. It reuses the timeline snapshot and transcript document and never re-decides
access: private objects look exactly like missing ones, aliases resolve identically, and every read is `private,
no-store`.

Query parameters:

- `kinds` — comma-separated subset of `speech`, `sound`, `markers` (default all three).
- `from`, `to` (or `from_ms`, `to_ms`) — half-open integer millisecond elapsed bounds; defaults `0` to the known
  timeline/transcript duration. The window is capped at 30 days.
- `bucket_ms` — integer at least 1000; defaults to at most 120 even buckets rounded up to whole seconds, with at most
  600 buckets.

The answer is `{ object_id, revision, from_ms, to_ms, bucket_ms, tracks }`. Each track carries
`{ kind, available, values: [{ from_ms, to_ms, value }] }` (plus `reason` when unavailable):

- `speech` — covered fraction of each bucket (0..1) from transcript segments; no transcript words are returned.
- `sound` — count of sound events beginning in each bucket; no labels are returned.
- `markers` — count of authorized timeline markers in each bucket.

A disabled, missing or unavailable transcript leaves `speech`/`sound` tracks `available: false` with a reason and
does not fabricate zeroes; `markers` still comes from the authorized snapshot. Invalid queries answer 400
`timeline.invalid_query`; missing/private objects answer 404 `resource.not_found`.
