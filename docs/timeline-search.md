# Media timeline search

`GET /v1/timelines/:objectId/search` (and `/api/v1/timelines/:objectId/search`) searches an authorized Media object's
transcript text, sound events and timeline markers. It reuses the same timeline snapshot authorization and transcript
sharing/consent read as the timeline and transcript routes; private/missing objects answer 404 alike, aliases resolve
through the existing resolver, responses are private/no-store, and anonymous reads carry CORS `*`.

Query: `q` (1..120 chars; all whitespace terms must match case-insensitively), `kinds` (`transcript,sound,markers`,
default all), optional half-open `from`/`to` elapsed milliseconds (max 30-day range), and `limit` 1..50 (default 20).
Matches are sorted by time, then kind and text, with transcript/sound snippets bounded to 160 characters; markers
expose only their kind and optional title/label. A disabled, missing or unavailable transcript returns
`tracks.transcript`/`tracks.sound` `available:false` with its reason and never invents matches, while markers still
search. `truncated` reports when more than `limit` matches existed. Invalid query values answer 400
`timeline.invalid_query`.

Access is checked again after every signal read, just before the answer, with the read-only timeline snapshot: an
object made private, deleted or taken back while its transcript was read answers the same 404 as a missing id (a
transcript 404 is never turned into markers under a `transcript_missing` reason), and a recheck that fails answers
503 instead of serving what was read before it. Markers are matched against that current snapshot, so the answer's
`revision` and `snapshot_at` describe the markers it returns, and `searched_at` is when access was last confirmed.
Without `to`, the search ends at the end of that same current snapshot (its ranges, live edge and markers), so a
marker written while the transcript was read is inside the range it answers with.
`tracks` also names `scene` and `vision` as `available:false, reason:"not_indexed"`: this search has no scene or
visual index yet (frame search covers markers only), so an empty answer is never proof that nothing was shown.
Markers left out by `kinds` report `reason:"not_requested"` like the transcript tracks.
