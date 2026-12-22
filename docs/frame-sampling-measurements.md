# Adaptive live-frame measurement

This offline benchmark compares a candidate policy with the fixed, verified-keyframe sampler proposed in
[Media #673](https://github.com/OpenVibers/OpenVibe.Media/pull/673). It does not change Live, the completed-object
frames or sprite jobs, access checks, retained files, exposed scores, feature flags, or ingestion. In particular,
it does not measure production traffic and does not assume the live-preview producer has shipped.

From Media's checkout:

    node scripts/frame-sampling-bench.js
    node scripts/frame-sampling-bench.js --policy-only
    node test/frame-sampling-bench.test.js

The benchmark only generates its own synthetic raw pixels in memory. It produces no media files and makes no
network calls. It runs a 90-second static scene, a moving-image sequence with a recolor and a small on-screen mark
(an 8×5 badge that is the only change at its moment, 40 of 2,304 pixels), and an independently marked chat/audio/viewer
sequence. Each trace supplies observations every second and
uses either one- or four-second eligible keyframes. It does not model the cost or availability of obtaining a
per-second low-resolution scene probe from a real stream.

The fixed baseline attempts a still at the first eligible keyframe and then at least every five seconds, with no
pixel reuse. The candidate chooses 1s when busy, 5s ordinarily and 15–30s during sustained quiet; a requested time
does not invent a keyframe. The score combines image change with synthetic chat, audio and viewer activity
(normalized inputs, not proposed production thresholds). A four-second hold lets a short event reach a later
keyframe. The benchmark tests two candidate thresholds, 0.40 and 0.60, rather than treating one fixture as
calibration. A separate lightweight color/local-change check prevents relying on the gradient hash alone.
Reusing a still's encoding in this experiment does **not** reuse its elapsed timestamp, the source witness,
or any production asset identity or authorization.

The codec pass encodes 640×360 WebP q72 stills and 160×90 sprite tiles from those same WebPs. Like the proposed
producer it groups four elapsed times from the same epoch in a span of at most 42 seconds; a partial batch counts
as recent stills, not a sheet. Compare still bytes and sprite bytes separately and report sample counts, independently
annotated moments reached within four seconds, and the worst delay among the covered moments. A pick reaches a
moment only from the moment's own source (epoch), at or after it and within four seconds. Each visual moment is labelled
with what a still must show (the moved stripe, the recolored background, the badge), and only the pixels the pick
would actually encode count: they must show it and come from that window, so a retained still from before the change,
a still from another epoch or a frame at the right time without the change does not reach it. Wall time is local codec
time, not FFmpeg extraction, ingest overhead, or an isolated throughput guarantee; rerun in the same environment
for comparisons.

Selected policy-only observations from these synthetic fixtures:

| trace and eligible keyframes | Fixed 5s | Adaptive 0.40 | Adaptive 0.60 |
| --- | --- | --- | --- |
| 90s static, 1s | 19 selections / 19 encodes | 6 / 1 | 6 / 1 |
| changing scene, 1s | 12 / 12, 3/3 moments, worst 4s | 23 / 16, 3/3, worst 0s | 23 / 16, 3/3, worst 0s |
| changing scene, 4s | 7 / 7, 1/3 moments | 7 / 5, 3/3, worst 3s | 7 / 5, 3/3, worst 3s |
| chat/audio/viewer, 1s | 16 / 16, 3/3 moments, worst 4s | 23 / 1, 3/3, worst 0s | 16 / 1, 3/3, worst 0s |
| chat/audio/viewer, 4s | 10 / 10, 2/3 moments | 9 / 1, 3/3, worst 3s | 9 / 1, 3/3, worst 3s |

In one local codec pass (Sharp 0.35.6, libwebp 1.6.0), fixed 5s → adaptive 0.60 yielded:

| fixture | Stills | Sprites (sheets) |
| --- | ---: | ---: |
| static, 1s keyframes | 15,960 → 840 bytes | 2,008 → 502 bytes (4 → 1) |
| changing scene, 1s keyframes | 10,392 → 13,162 bytes | 2,080 → 2,896 bytes (3 → 5) |
| changing scene, 4s keyframes | 5,996 → 4,192 bytes | 516 → 524 bytes (1 → 1) |
| chat/audio/viewer, 4s keyframes | 8,400 → 840 bytes | 1,004 → 1,004 bytes (2 → 2) |

The small mark alone scores 0.038, below the 0.08 level that counts as activity, so neither candidate wakes for it:
both reach it only because the ordinary five-second cadence lands on 41s (1s keyframes) or the 44s keyframe (4s). A
mark that appeared between those times would wait for the next cadence step.

Static at four-second keyframes produced no four-tile sheet under either adaptive threshold (fixed: three); its
five sample times are still represented by recent stills. This is the sprite-availability cost of widening the
cadence, not just a byte saving.

Open before adopting any policy: land gated live previews, and obtain an authorized replay or disposable
capture with real keyframe intervals and comparable chat, audio, viewer and visual signals. Measure missed
moments, worst latency, CPU (including scene probes and real extraction), encoded bytes, and resulting sprite
availability per stream. The synthetic cases favor the stricter candidate for the event-only tail and also
show that dense visual coverage can need **more** encodes than the fixed policy. Neither threshold is a
production recommendation on this evidence.
