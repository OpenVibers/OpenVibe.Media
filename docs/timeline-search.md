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
