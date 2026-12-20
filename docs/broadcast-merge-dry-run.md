# Broadcast merge dry run

The continuity plan says historical parts of one channel less than 30 minutes apart belong to one broadcast, unless
the streamer ended deliberately — but only after a dry run with a report. This is that read-only dry run; it never
merges, mutates or emits anything.

## Rules

- Scans safe native Live broadcast objects owned by the channel (same `owner_subject`) with `state = 'ended'` and at
  least one sealed part in the last 30 days (configurable `days`, 1-90, as of `now`). The committed lifecycle time
  (`changed_at`/`ended_at`) bounds the as-of snapshot; capture UTC is optional and is never fabricated from commit or
  seal time (`from_at`/`to_at` are null).
- Timing uses the sealed parts' verified media clocks (`from_ms`/`to_ms`): each broadcast's media duration is the sum
  of its sealed part durations, separate from its elapsed span and known gaps. `sealed_at` is commit time, not capture
  time. Parts with unusable bounds, broadcasts with unsettled `writing`/`fenced` or incomplete parts, broadcasts with
  no sealed parts, and broadcasts not ended are skipped and counted.
- Skipped, unresolved and intentionally ended rows stay in the timeline as barriers: a chain never jumps over a
  skipped/unresolved broadcast, and an intentional End (`creator_end`) breaks it. A broadcast joins a chain only when
  the previous broadcast ended by `grace_expired`, the media-clock gap is `0 <= gap < gap_minutes` (default 30), both
  sides have the same logical source (`source_key`), compatible visibility and the same source kind (`legacy` VODs or
  `dedicated` private source), and the chain stays at or under the authority's 256-epoch limit (all epochs count,
  abandoned included). Overlaps never merge.
- Every candidate group reports its object ids, ordered sealed parts with elapsed bounds and commit seal times, the
  per-broadcast summary (media duration, elapsed span and internal gaps), and each join's media gap in milliseconds.
- The scan is bounded (`LIMIT` plus an explicit row cap and a returned-group cap with `truncated` metadata). Coverage is
  limited to `media_broadcasts` authority rows; legacy source-kind rows are labeled `source_kind: 'legacy'`, and legacy
  VODs without an authority row are outside the dry run's coverage.

## Use

```bash
node scripts/broadcast-merge-dry-run.js [--days 30] [--gap-minutes 30] [--now <RFC3339>] [--out <report.json>] [--json]
```

The script opens a SELECT-only connection (`REPEATABLE READ READ ONLY` transaction on the serving URL; it never runs
owner migrations or uses the direct migration URL). Its report is written to
`<data>/reports/broadcast-merge-dry-run-<time>.json` (private directory/file, 0700/0600) or `--out`, refusing to
overwrite an existing report; the summary prints the counts and each candidate group, and `--json` prints the full
report as JSON. `--now` makes the cutoff and as-of snapshot reproducible. The script refuses `--apply`: it only reports.

Owners can read the same report for their own broadcasts through `GET /v1/broadcasts/merge-dry-run` (also
`/api/v1/broadcasts/merge-dry-run`, private/no-store) or the read-only MCP tool `media.broadcast.merge_dry_run` on
`/mcp/broadcasts`, with optional `days` and `gap_minutes` arguments. The read service uses its injected database handle
for the dry run, never the process-global one when a handle is supplied. See
[docs/broadcast-owner-reads.md](broadcast-owner-reads.md) for the owner read surface and activation flags.
