# Media pipeline benchmarks (backfill, compute, storage)

Media brain item 165 asks for recorded backfill, compute and storage benchmarks alongside the
unified SDK, events and MCP coverage. `server/objects/benchmarks.js` is the measuring half: it
aggregates only observations a caller hands in, never invents numbers, and returns `null` for any
measure with no successful observation.

| Function | Rows | Reports |
|---|---|---|
| `backfillBenchmark(rows)` | `{ media_ms, wall_ms, ok? }` | attempts, succeeded, failed, skipped; availability (succeeded / (succeeded + failed)); media hours, wall hours; media hours per wall hour; wall ms per media hour; wall p50/p95 per object. A row with `ok: false` counts as a failure and adds no throughput; invalid measures are `skipped`. |
| `computeBenchmark(rows, { stage? })` | `{ media_ms, cpu_ms?, gpu_ms?, wall_ms?, stage? }` | per-media-hour CPU, GPU and wall milliseconds overall and per stage (first-seen order, at most 50 stages); null for a measure no row carried. |
| `storageBenchmark(rows)` | `{ media_ms, bytes, kind? }` | total bytes, media hours, bytes per media hour overall and per kind (first-seen, at most 50 kinds). |
| `recordBenchmarks({ backfill, compute, storage, at? })` | — | `{ recorded_at, backfill, compute, storage, samples }`. |

Bounds: 5,000 rows per series, 50 stages and 50 kinds; non-arrays throw `TypeError`, over-bound
arrays throw `RangeError`. All outputs are rounded deterministically (hours 4 dp, ratios 3–4 dp,
byte-per-hour integers).

## Recorded self-check (2026-12-19)

The numbers below come from the fixture rows in `test/object-benchmarks.test.js` (not production
traffic; this workstation has no production Media database or GPU node):

- Backfill fixture (two successful rows of 1.0 h and 0.5 h media, plus one failed row):
  availability `0.6667`, `media_hours_per_wall_hour` `3.6`, `wall_ms_per_media_hour` `1000000`,
  wall p50 `600000` ms / p95 `900000` ms, 2 skipped invalid rows.
- Compute fixture (2.0 media hours: `transcribe` + `frames`): overall CPU `4050000` ms/media-hour,
  GPU `900000` ms/media-hour, wall `450000` ms/media-hour; `transcribe` CPU `7200000`, GPU
  `1800000`, wall `900000`; `frames` CPU `900000`, GPU `0`, wall `null` (not measured).
- Storage fixture (3.0 media hours): total `1084229632` bytes, `361409877` bytes/media-hour;
  `original` `1073741824` bytes/media-hour; `frames` `5243904` bytes/media-hour.
- `recordBenchmarks` fixture: `samples` 3, timestamp fixed to `2026-12-19T15:00:00.000Z`.

A production run passes rows measured from Media's job/object rows (backfill wall clock per
object, job CPU/GPU milliseconds per stage, object bytes and media duration) into `recordBenchmarks`
and records that JSON unchanged — the same rules as OpenVibe.AI's `docs/speech-benchmark.md`.
