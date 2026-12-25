-- phase: expand
-- A live viewer's playback seconds in the current page load, so a new page/replay renews watching-now even when
-- watched_seconds still holds a much longer past session. Watching-now still expires 90 s after the last real
-- progress; non-progress repeats and ordinary watch/open events never renew it. The Chat audience actor table
-- (0049) is written with the same columns, so it gets the column too; the baseline is read from content_view_actors.
ALTER TABLE content_view_actors ADD COLUMN IF NOT EXISTS live_seconds double precision NOT NULL DEFAULT 0;
ALTER TABLE content_view_audience_actors ADD COLUMN IF NOT EXISTS live_seconds double precision NOT NULL DEFAULT 0;
