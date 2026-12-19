# Broadcast merge dry run

The continuity plan says historical parts of one channel less than 30 minutes apart belong to one broadcast, unless
the streamer ended deliberately — but only after a dry run with a report. This is that read-only dry run; it never
merges, mutates or emits anything.

## Rules

- Scans safe native Live broadcast objects owned by the channel (same `owner_subject`) with `state = 'ended'` and at
  least one sealed part in the last 30 days (configurable `days`, 1-90).
- A broadcast's media window is derived from its sealed parts: each part contributes
  `sealed_at - (to_ms - from_ms)` as its start estimate and `sealed_at` as its end; the broadcast spans the earliest
  start to the latest seal. Parts with unusable bounds, broadcasts with unsettled `writing`/`fenced` parts, broadcasts
  with no sealed parts, and broadcasts not ended are skipped and counted.
- Adjacent broadcasts for one owner are joined into one candidate group only when the previous broadcast ended by
  `grace_expired` (not `creator_end`, the deliberate End), their estimated media gap is `0 <= gap < gap_minutes`
  (default 30), both sides use the same source kind (`legacy` VODs or `dedicated` private source), and the chain stays at
  or under the authority's 256-part limit. Overlaps never merge.
- Every candidate group reports its object ids, ordered sealed parts with elapsed bounds and seal times, the
  per-broadcast summary, and each join's gap in milliseconds.

## Use

```bash
node scripts/broadcast-merge-dry-run.js [--days 30] [--gap-minutes 30] [--now <RFC3339>] [--out <report.json>] [--json]
```

The report is written to `<data>/reports/broadcast-merge-dry-run-<time>.json` (or `--out`) and the summary prints the
counts and each candidate group; `--json` prints the full report as JSON. `--now` makes the cutoff reproducible. The
script refuses `--apply`: it only reports.

Owners can read the same report for their own broadcasts through `GET /v1/broadcasts/merge-dry-run` (also
`/api/v1/broadcasts/merge-dry-run`, private/no-store) or the read-only MCP tool `media.broadcast.merge_dry_run` on
`/mcp/broadcasts`, with optional `days` and `gap_minutes` arguments. See
[docs/broadcast-owner-reads.md](broadcast-owner-reads.md) for the owner read surface and activation flags.
