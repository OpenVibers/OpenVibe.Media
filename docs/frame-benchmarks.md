# Frame sampling benchmarks: coverage, CPU and storage per stream-hour

Plan-frames-1217.md open item: "Measure CPU, storage and frame coverage per stream-hour, and
verify the common capabilities across product origins." `server/frames/benchmarks.js` is the
measuring half: `frameCoverageBenchmark(rows)` and `recordFrameBenchmarks({ rows, at?, })` take
measured per-stream rows and report only what the rows say — no invented cadence or savings.

Rows: `{ origin?, media_ms, expected_frames, kept_frames, bytes, cpu_ms?, deduped_frames? }`.
`media_ms > 0` (a fractional number or numeric string is accepted), `expected_frames > 0`,
`kept_frames <= expected_frames` (a larger value is rejected as skipped, never clamped),
`bytes >= 0`; counts are safe integers, arrays and unsafe integers are rejected as skipped.
`cpu_ms` and `deduped_frames` are optional per row; a measure no row carries is `null`.

Report (overall and per origin, first-seen order, at most 30 origins, 5,000-row bound):
`streams`, `media_hours`, `expected_frames`, `kept_frames`, `expected_frames_per_stream_hour`,
`frames_per_stream_hour`, `coverage` (kept / expected, 4 dp), `coverage_p50` / `coverage_p95`,
`bytes`, `bytes_per_stream_hour`, `cpu_ms_per_frame` (CPU-measured rows' CPU ms over their own
kept frames), `cpu_ms_per_stream_hour` (CPU-measured rows' CPU ms over their own media hours),
`deduped_frames`, `dedupe_ratio` (deduped / (kept + deduped)), and `skipped`.
`recordFrameBenchmarks({ rows, at? })` reports `recorded_at` and `samples`; an `at` that is not
an existing ISO date and time throws TypeError.

## Recorded self-check (2026-12-19)

Fixture rows in `test/frame-benchmarks.test.js` (two streams, 2.0 media hours total — a
measurement self-check, not production traffic; this workstation has no production frame store):

| Origin | Media h | Expected | Kept | Coverage | Kept/stream-h | Bytes/stream-h | CPU ms/frame | Dedupe |
|---|---|---|---|---|---|---|---|---|
| all | 2 | 1440 | 1080 | 0.75 | 540 | 10,800,000 | 100 | 0.25 |
| live | 1 | 720 | 600 | 0.8333 | 600 | 12,000,000 | 100 | — |
| video | 1 | 720 | 480 | 0.6667 | 480 | 9,600,000 | 100 | — |

Overall coverage p50 `0.666667`, p95 `0.833333`; 360 deduped frames of 1440 seen (0.25); 5
malformed rows skipped (invalid duration, kept > expected, negative bytes, non-numeric CPU,
null). `recordFrameBenchmarks` reports `recorded_at` and `samples`.

Related open work: astra's PR `cc/media-frame-sampling-bench` measures a synthetic adaptive
sampling planner; this module records actual measured coverage/CPU/storage rows for any origins
(live, video, MediaHub uploads, attachments) using the same input contract as Media's object
benchmarks (`docs/media-benchmarks.md`).
