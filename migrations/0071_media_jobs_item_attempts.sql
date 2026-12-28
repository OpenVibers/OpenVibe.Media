-- phase: expand
-- An item's latest preview or thumbnail job: the backfills ask "the newest preview.make / thumbnail.regenerate job of
-- this vod or clip" for every item of their window, every few minutes (server/jobs/attempts.js, and thumbnail.js's
-- dark redo). Production, 11-18 to 12-28: 2.1 million such reads at 22 ms each (13 hours), each one reading every job
-- of the tenant and type, because nothing indexed the item inside params. The expressions are the ones the queries
-- write, character for character (params::jsonb ->> 'kind' / 'id'); the order is theirs, so the newest job is the
-- first entry. Only the two job types that are looked up this way are indexed: their params are always the JSON
-- object the queue writes, and the rest of media_jobs is not cast on every insert.
CREATE INDEX IF NOT EXISTS idx_media_jobs_item_attempts
    ON media_jobs (app_id, job_type, (params::jsonb ->> 'kind'), (params::jsonb ->> 'id'), created_at DESC, id DESC)
    WHERE job_type IN ('preview.make', 'thumbnail.regenerate');
