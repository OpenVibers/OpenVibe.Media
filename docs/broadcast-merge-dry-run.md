# Broadcast merge dry run

The continuity plan says historical parts of one channel less than 30 minutes apart belong to one broadcast, unless
the streamer ended deliberately — but only after a dry run with a report. This is that read-only dry run; it never
merges, mutates or emits anything.

## Rules

- Scans native Live broadcast objects owned by the channel (same `owner_subject`) with `state = 'ended'` and sealed
  parts in the 30-day seal window (configurable `days`, 1-90, as of `now`). Immutable End and seal times bound
  eligibility. A later lifecycle update does not move an unsettled or filtered barrier.
- Each sealed part needs its own calibrated Media UTC witness. The legacy anchor must match the protected Live VOD,
  its canonical recording and source object, its first tick/timebase, and the independently indexed fragment bytes
  in the authority ledger. UTC starts at that part's first captured tick, not at its cumulative broadcast or
  recording offset. Elapsed clocks, object creation, arrival and seal times never prove capture or a join.
  A missing or contradictory anchor is `unresolved_clock` and acts as a barrier. Dedicated sources currently do not
  persist a verified producer UTC capture sample, and no production legacy calibrator is wired; do not turn a missing
  witness into a guessed join. A producer must establish a sample/UTC relationship and persist it before these parts
  become eligible. Stacked, overlapping or reversed capture intervals are rejected rather than overstating media.
- Skipped, unresolved, partless, filtered rows and intentional Ends act as barriers. Ended rows use their immutable
  `ended_at`; unsettled rows use the first committed seal, or object creation when there is no seal, for ordering
  only. Stable barrier evidence that straddles a possible join blocks that join. An accepted historical End receipt is authoritative even if the row still says `grace_expired`. An intentional
  End can complete a chain, but never joins the next broadcast. Filtered rows are counted only, without exposing
  their IDs or private details. A join requires `0 <= gap < gap_minutes` (default 30) between adjacent verified captures,
  the same logical source and compatible visibility/source kind, and at most 256 epochs (abandoned epochs count).
  Lifecycle neighbours that would skip or overlap another verified capture are not joined.
- Every candidate group reports its object ids, verified capture `from_at`/`to_at` (and `capture_from_ms`/
  `capture_to_ms`), ordered sealed parts with elapsed bounds and commit seal times, the per-broadcast summary (media
  duration, elapsed span and internal gaps), and each join's capture gap in milliseconds.
- The scan is bounded (`LIMIT` plus an explicit row cap and a returned-group cap). `counts.groups` and
  `counts.broadcasts_in_groups` are totals across all candidate groups. `limits.groups_returned` and
  `limits.broadcasts_returned` count only the groups and broadcasts in this report, and `truncated` indicates
  omitted groups. Coverage is limited to `media_broadcasts` authority rows; legacy source-kind rows are labeled
  `source_kind: 'legacy'`, and legacy VODs without an authority row are outside the dry run's coverage.

## Use

```bash
node scripts/broadcast-merge-dry-run.js [--days 30] [--gap-minutes 30] [--now <RFC3339>] [--out <report.json>] [--json]
```

The script opens a SELECT-only connection (`REPEATABLE READ READ ONLY` transaction on the serving URL; it never runs
owner migrations or uses the direct migration URL). Its report is written to
`<data>/reports/broadcast-merge-dry-run-<time>.json` (private directory/file, 0700/0600) or `--out`, refusing to
overwrite an existing report; the summary prints the counts and each candidate group, and `--json` prints the full
report as JSON. `--now` must be a timezone-qualified RFC 3339 instant (`Z` or numeric offset) and makes the cutoff and
as-of snapshot reproducible. The script refuses `--apply`: it only reports.

Owners can read the same report for their own broadcasts through `GET /v1/broadcasts/merge-dry-run` (also
`/api/v1/broadcasts/merge-dry-run`, private/no-store) or the read-only MCP tool `media.broadcast.merge_dry_run` on
`/mcp/broadcasts`, with optional `days` and `gap_minutes` arguments. The read service uses its injected database handle
for the dry run, never the process-global one when a handle is supplied. See
[docs/broadcast-owner-reads.md](broadcast-owner-reads.md) for the owner read surface and activation flags.
