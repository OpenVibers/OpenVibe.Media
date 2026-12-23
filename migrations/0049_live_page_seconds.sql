-- phase: expand
-- A live viewer's playback seconds in the current page load, so a new page/replay renews watching-now even when
-- watched_seconds still holds a much longer past session. Watching-now still expires 90 s after the last real
-- progress; non-progress repeats and ordinary watch/open events never renew it.
ALTER TABLE content_view_actors ADD COLUMN IF NOT EXISTS live_seconds double precision NOT NULL DEFAULT 0;
