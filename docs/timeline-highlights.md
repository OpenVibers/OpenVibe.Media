# Automatic highlight moments

`GET /v1/moments/:objectId` (and `/api/v1/moments/:objectId`) scores bounded, non-overlapping highlight windows for
any authorized Media object, from the same timeline snapshot and transcript document as the existing read routes.
It never re-decides access: missing and private objects answer 404 alike, aliases resolve through the existing
resolver, every answer is `private, no-store`, and anonymous reads carry CORS `*`.

Query parameters: `limit` (1..20, default 3), `window_ms` (5000..300000, default 30000), `min_score` (0..100,
default 1), and optional half-open `from`/`to` elapsed milliseconds (window capped at 30 days).

The answer carries `object_id`, `revision`, `from_ms`, `to_ms`, `bucket_ms`, `window_ms`, `tracks` availability,
and `moments` sorted by start time: stable `hl_<hash>` ids from object id and window, `from_ms`, `to_ms`, integer
`score` 0..100, and coarse `reasons` (`speech N%`, `N sound events`, `N timeline markers`). Speech contributes up
to 55 (mean covered fraction), sound events up to 25 (capped at four per window) and timeline markers up to 20
(capped at two). A disabled/missing/unavailable transcript skips the transcript terms and reports track unavailable;
it never invents zero silence. No transcript words, sound labels, identities, URLs or hidden-source details are
returned. Invalid query values answer 400 `timeline.invalid_query`.
