# Media timeline runtime: dark candidate

The wire contract is OpenVibe.Contracts 0.470.0. Keep
`MEDIA_TIMELINE_ENABLED` unset or `0`; leave the Live and player rollout
switches unchanged. This branch does not turn on ingestion, writes, preview
jobs, archive transfer or edge caching in any deployed service.

## What this candidate does

- The existing Live recorder request chooses one stream-copy CMAF mux for an
  eligible H.264 MP4, not a second encoder. The old DVR path and eligibility
  remain available. The capture poller publishes only complete `moof+mdat`
  parts with verified sample timing, a real IDR at the start of a GOP, and an
  unchanged file generation. Recording bytes and their parent directory are
  flushed before the PostgreSQL coverage commit.
- The binding belongs to the tenant's real stream and current source owner.
  The first verified part creates the canonical `med_…` recording. Later
  physical VODs append an epoch to that same ID; old grouping calls cannot
  remove or reassign it. A restart marks a discontinuity without guessing
  the time lost between uncalibrated sources. Retain source files until their
  replacement tier is independently verified.
- `/v1/timelines/:objectId` and its `/api/v1` alias expose committed
  elapsed coverage, including available sources and gaps. A Live stream's
  numeric id (also `live:<id>` or `stream:<id>`) resolves through the
  broadcast alias table, else the Live recording group key, to the canonical
  recording object before current access is checked. Only a verified
  source/sample calibration introduces UTC; neither wall-clock recorder
  startup nor a file timestamp is an anchor. HLS sends program date time
  only for such an epoch. The playlist carries 1 s parts and roughly 4 s
  segments for the tested source. It does not advertise preload, skip or
  blocking reload that is not implemented.
- Every read, playlist and byte request loads current object and contributing
  source access. Private/unlisted projections do not return browser-direct
  asset URLs. Public assets have CORS for existing players, but every timeline
  asset leaf stays `private, no-store`: visibility and source policy can be
  revoked after an edge cache warms, and Media has no verified permanently
  public class. Fallback assembled `seg` keys (which also have no content
  revision across repack), invalid ranges, snapshots, playlists and sprites
  likewise stay `private, no-store`; the cacheable hook is reserved for a
  verified immutable permanent-public class. RAM is a best-effort 4-hour cache capped at
  40 GB and bounded by free memory above the 256 MB floor (tmpfs/cgroup
  admission), with exact size/hash fallback to disk. Eviction is LRU by
  last byte-read access, weighted by current demand (recent byte reads
  count for a 60 s window and decay; `ring.touch(..., viewers)` sets a
  current viewer count that can rise or fall); playlist `has()` checks do
  not refresh recency. Existing files surviving a restart are recovered off
  the publish path (during recovery, and after a failed measurement, writes
  fall back to the disk DVR while accounting is untrusted); crash-left
  temporary files are cleaned up and accounted so they cannot consume RAM
  outside the cap. Each known file size is counted before hashing, and a file
  that cannot be read keeps accounting untrusted for a retry. Free space is
  remeasured after every eviction (an unlink
  that has not freed tmpfs pages never over-admits). Retention still prunes
  by part age. The same code handles no-cache admission and eviction; ingest
  is not gated by cache success.
- The timeline clip endpoints accept exactly one elapsed or verified UTC
  window. They recheck the current source and reject an unavailable seam or
  keyframe widening, keep creation atomic and idempotent, and publish
  independently verified clip references as private. Legacy clip paths
  and semantics are preserved.

## Verification and remaining release gates

Run `npm test -- --strict utc-live-timeline utc-timeline-clips dvr-playlist dvr-shape-periods recordings`
in a disposable environment. The PG lane is the same suite with
`MEDIA_TEST_STORE=pg` and loopback-only fixture database URLs. Tests generate
H.264 locally and use a synthetic signing key, not a live identity issuer.
The longer Live integration also tests native PostgreSQL, a signed cross-service
request, two physical captures on one canonical ID, and the N−1 disk DVR.

This candidate's live durable fallback is the existing fsynced recording
file; the independent fragment journal/crash proof, archive/HEAD parity,
NGINX private X-Accel rollout, and frame/WebP export integration are separate
release gates. Do not assume a restart or tier move can recover unverified
bytes. While the current file is absent or replaced, unavailable coverage
is not playable even if index rows remain. No new archive tier or browser-direct
private URL is advertised. Live producer clock calibration, cross-node behavior,
and CPU, RAM per hour per Mbps, live-edge lag, seek first frame and origin
requests per viewer under realistic host load are not established by the
loopback fixture. Keep all rollout switches off until those gates are reviewed.
