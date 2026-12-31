-- phase: expand
-- When a machine last did a job's work (server/jobs/work-machine.js, "no machine has taken a job for 10 min"): set by a
-- claim and by the holder's own way out of running (succeed, fail and its retry, defer, the stop of an owner's cancel),
-- never by an owner's decision or by recovery taking an expired lease over. started_at keeps the first start and
-- updated_at moves with every owner write, so a job a machine put back two minutes ago and its owner then cancelled
-- read as "nobody took a job" (12-30). The jobs queued again after an attempt before this column existed carry that
-- time in updated_at (nothing else writes a queued job), copied here; every other state is still read as before.
ALTER TABLE media_jobs ADD COLUMN IF NOT EXISTS worked_at text COLLATE "C";
UPDATE media_jobs SET worked_at = updated_at
 WHERE status = 'queued' AND started_at IS NOT NULL AND worked_at IS NULL AND COALESCE(error_code, '') <> 'interrupted';
