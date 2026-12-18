# Active DVR hover preview (D15, dark candidate)

The first increment uses already committed, playable H.264 CMAF capture parts.
Neither the recorder nor the DVR playback is re-encoded. Media decodes the
first presentation sample of a verified IDR once in a background worker,
makes a WebP, and builds sprite chips from those same WebPs. A seek or image
GET does no image generation. No encoder is added to the ingest path.

## Binding and clock

- Leave **both** `MEDIA_TIMELINE_ENABLED` and
  `MEDIA_TIMELINE_FRAMES_ENABLED` unset or `0` in production, including after
  deploying this code. The Live counterpart has its own default-off flag.
- The opted-in Live recorder must have requested `timeline_v1_requested`; a
  currently active recorder, exact Media VOD row, canonical recording membership,
  native object ID, and committed epoch(s) are required. Ordinary timeline
  HLS, private playback, and numeric VOD routes are unchanged.
- Live uses the tenant-authenticated detail
  `GET /api/v1/live/vods/:id?fresh=1&frames=1`. The thin answer has
  `x-ov-fresh-read: 1` and `Cache-Control: private, no-store`, and only gives
  `object_id` to a verified, still-active public video, not an audio-only or
  clips-only capture. It does not read view counters, refresh a file, or sign
  playback.
- Read the exact object ID at `/v1/timelines/:objectId`. The physical VOD's
  elapsed zero is its first committed epoch boundary, even if the first
  fragment later becomes unavailable. It never uses the joined broadcast
  elapsed time as the physical DVR clock. The joined recording ID retains
  the elapsed times of all its epochs. The physical preview does not
  advertise a timeline HLS URI or overwrite the shared clip fingerprint.
- The frame extension uses released `media.frames-preview@1`. Off omits it;
  pending/unavailable do not include URLs. The index is ephemeral and can
  change without the media byte revision changing. The same-object relative
  URLs under `/v1/frames/…` (or the `/api/v1` alias) serve a WebP atlas or a
  still. The player uses exact sample times from the index in the still
  URL; the route does not pretend to have an unobserved seek time.

## Bounds and authorization

- Submit at most one real IDR sample per five seconds per recording, plus
  a new epoch's first IDR. Non-IDRs or unverified clocks do not qualify.
  Actual sample spacing is keyframe-dependent; for four-second GOPs,
  typically 0, 8, 16, 24 seconds. Up to four samples form a sheet in one
  currently verified contiguous epoch range. Until that sheet is ready,
  recent stills are advertised individually. The 12-second distance ceiling
  does not permit crossing an unavailable range.
- One decode/compose worker, at most eight queued items of at most 4 MiB
  each, at most 48 MiB retained output under a four-hour *maximum* age.
  Eviction can happen sooner. Each index bounds recent frames to 24 and
  sheets to 64. A sheet byte read checks at most 80 committed fragment rows
  within its bounded epoch range and four exact sample witnesses, not the
  full recording. A still checks one exact sample. Concurrent verification
  of the same immutable witness coalesces after each request's own ACL check.
- The current recording, source, namespace, safety state and share audience
  are rechecked when serving. Only public scopes get browser image URLs or
  bytes; pending, unlisted, private, stale/stopped and missing are not
  silently upgraded. No shared immutable cache, raw path, stored bearer,
  or direct storage redirect. An 18+ age policy for public assets is not
  changed by this candidate.
- This does not serve earlier non-admitted legacy recordings or a
  previously started capture under a flag that was off. The legacy
  seekable snapshot is a rewritten playback artifact with generated PTS,
  without an independently persisted Media epoch/source witness; this
  candidate does not guess its timestamp correspondence or trigger a
  snapshot remux. Active reader state is local to the capturing Media
  process. Completed archive previews, VTT export, search, cursor routes,
  multi-node handoff and generated binary OpenAPI accuracy are separate
  release gates.

## Verification and rollout evidence

`npm test -- --strict utc-live-frames utc-live-timeline utc-timeline-clips`
uses a disposable, loopback-only fixture. With FFmpeg it decodes checked-in
synthetic capture video and verifies real WebP bytes and atlas geometry.
Measure per-stream codec CPU, actual encoded bytes, RAM at production
concurrency, frame/index publish lag, hover-to-first-preview and origin
requests per viewer before any rollout. These result/latency claims are not
established by the Hermetic fixture.
