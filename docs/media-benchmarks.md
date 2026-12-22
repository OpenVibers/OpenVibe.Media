# Media pipeline benchmarks (backfill, compute, storage)

Media brain item 165 asks for recorded backfill, compute and storage benchmarks alongside the
unified SDK, events and MCP coverage. `server/objects/benchmarks.js` is the measuring half: it
aggregates only observations a caller hands in, never invents numbers, and returns `null` for any
measure with no successful observation.

Every measurement must be an actual finite JavaScript number (`0` is a measured zero and stays
`0`; `null`/missing optional measures stay `null`). String, array, boolean and other coerced values
are rejected, as are negatives, NaN/Infinity, values above `Number.MAX_SAFE_INTEGER`, and rows that
would overflow an aggregate — those rows are counted as `skipped`, never rounded or invented. A
calculated rate above `Number.MAX_SAFE_INTEGER` is reported as `null` rather than an unbounded number.
Backfill needs `media_ms > 0` and `wall_ms > 0`: a zero wall time cannot produce a finite or
meaningful throughput. Rows sharing an `object_id` (or `media_id`) are one media object; its
duration is counted once per bucket (the largest duration recorded for that object), so compute
stages and storage artifacts do not multiply unique media hours. Compute and storage rows without an id share one
default media series; backfill rows without an id are separate series whose media and wall add up,
so pass an id per object for multi-object runs.

| Function | Rows | Reports |
|---|---|---|
| `backfillBenchmark(rows)` | `{ media_ms, wall_ms, ok?, object_id? }` | attempts, succeeded, failed, skipped; availability (succeeded / (succeeded + failed)); media hours, wall hours; media hours per wall hour; wall ms per media hour; wall p50/p95 per object. A row with `ok: false` counts as a failure and adds no throughput; invalid, coerced, negative, zero-wall or overflowing rows are `skipped`. |
| `computeBenchmark(rows, { stage? })` | `{ media_ms, cpu_ms?, gpu_ms?, wall_ms?, stage?, object_id? }` | per-media-hour CPU, GPU and wall milliseconds overall and per stage (first-seen order, at most 50 stages); each measure is divided by the media duration of the rows that actually carried that measure (unique per object, so stages of one object count its hours once); null for a measure no row carried, 0 for a measured zero. |
| `storageBenchmark(rows)` | `{ media_ms, bytes, kind?, object_id? }` | total bytes, unique media hours, bytes per media hour overall and per kind (first-seen, at most 50 kinds); artifact rows of one object (original, frames, thumbnails, …) share its media duration instead of multiplying it. |
| `recordBenchmarks({ backfill, compute, storage, at? })` | — | `{ recorded_at, backfill, compute, storage, samples }`. `at` is used verbatim when it is a valid RFC 3339 timestamp; an invalid timestamp throws `TypeError` instead of silently recording "now". |

Bounds: 5,000 rows per series, 50 stages and 50 kinds; non-arrays throw `TypeError`, over-bound
arrays throw `RangeError`. All outputs are rounded deterministically (hours 4 dp, ratios 3–4 dp,
byte-per-hour integers).

## Recorded self-check (2026-12-19)

The numbers below come from the fixture rows in `test/object-benchmarks.test.js` (not production
traffic; this workstation has no production Media database or GPU node):

- Backfill fixture (two successful rows of 1.0 h and 0.5 h media, plus one failed row):
  availability `0.6667`, `media_hours_per_wall_hour` `3.6`, `wall_ms_per_media_hour` `1000000`,
  wall p50 `600000` ms / p95 `900000` ms, 2 skipped invalid rows.
- Compute fixture (1.0 unique media hour; `transcribe` + `frames` measure the same media):
  overall CPU `8100000` ms/media-hour, GPU `1800000` ms/media-hour, wall `900000`
  ms/media-hour (wall only over the media duration that measured wall); `transcribe` CPU
  `7200000`, GPU `1800000`, wall `900000`; `frames` CPU `900000`, GPU `0`, wall `null` (not
  measured).
- Storage fixture (1.0 unique media hour; `original` + `frames` are artifacts of the same
  media): total `1084229632` bytes, `1084229632` bytes/media-hour; `original` `1073741824`
  bytes/media-hour; `frames` `10487808` bytes/media-hour.
- `recordBenchmarks` fixture: `samples` 3, timestamp fixed to `2026-12-19T15:00:00.000Z`.

## Open item: real production benchmarks

Real (production-traffic) benchmark numbers stay open until Media captures per-stage CPU and GPU
milliseconds. Today `media_jobs` records wall clock (`created_at`/`finished_at`) and job results
such as duration and bytes, but it does not capture CPU/GPU time per stage; inventing or inferring
those rows would violate the observation-only rule above. When per-stage CPU/GPU capture exists, a
production run passes those measured job/object rows (with `object_id`) into `recordBenchmarks`
and records that JSON unchanged.
