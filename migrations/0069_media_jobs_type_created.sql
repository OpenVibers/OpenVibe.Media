-- phase: expand
-- The startup tier counts the hour's object.startup-tier jobs, and the attachment sweep looks up its web-copy jobs,
-- by job type; this index covers both instead of a scan of every job.
CREATE INDEX IF NOT EXISTS idx_media_jobs_type_created ON media_jobs (job_type, created_at);
